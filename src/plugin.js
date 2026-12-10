/**
 * Native Plan → relay handoff.
 *
 * The built-in Plan agent stays the planner. A Plan-only context hook appends
 * the machine-readable plan contract. When the user leaves Plan, the plugin
 * offers an approval form bound to the exact last usable Plan response and the
 * working-tree snapshot. Only an explicit form reply starts the relay; merely
 * switching agents never does. The relay runs in separate role sessions, and
 * the parent session is locked down for the duration so the newly selected
 * Build agent cannot act on the tree concurrently.
 */

import { createOpencodeHost } from "./adapter/opencode.js"
import { parseConfig } from "./config.js"
import { nativePlanInstructions, parseNativePlan, planHash } from "./core/plan.js"
import { approvalMessages } from "./core/relay.js"
import { RelayError, RelayStop } from "./errors.js"

export const PLUGIN_ID = "review-relay"
export const PLAN_AGENT = "plan"
const STORAGE_LIMIT = 1500
const ASSISTANT_TEXT_LIMIT = 400_000
const PLAN_FENCE = /```relay-plan[ \t]*\r?\n/

/** Deny every tool while a relay owns the parent session. */
export const DENY_ALL_PERMISSIONS = Object.freeze([{ action: "*", resource: "*", effect: "deny" }])

/** @type {Set<string>} */
const activeRuns = new Set()

/**
 * @param {string} directory
 */
async function defaultOpenWorkspace(directory) {
  const { openWorkspace } = await import("./core/workspace.js")
  return await openWorkspace(directory)
}

/**
 * @param {object} input
 */
async function defaultRunWorkspaceRelay(input) {
  const { runWorkspaceRelay } = await import("./core/workspace-relay.js")
  return await runWorkspaceRelay(input)
}

/**
 * @param {unknown} text
 * @returns {string}
 */
function clipped(text) {
  const value = String(text ?? "")
  return value.length > STORAGE_LIMIT ? `${value.slice(0, STORAGE_LIMIT)}…` : value
}

/**
 * @param {any} ctx
 * @param {string} sessionID
 * @param {string} text
 */
async function notify(ctx, sessionID, text) {
  // resume:false is deliberate. A resuming synthetic message would wake the
  // newly selected Build agent and let it execute while the relay runs.
  try {
    await ctx.session.synthetic({ sessionID, text: clipped(text), description: "review relay", resume: false })
  } catch (error) {
    console.warn(`relay: could not post status to the parent session: ${error?.message ?? error}`)
  }
}

/**
 * @param {any} message
 * @returns {string | null}
 */
function assistantText(message) {
  if (!message || message.type !== "assistant" || !Array.isArray(message.content)) return null
  if (message.error) return null
  if (message.finish !== undefined && message.finish !== "stop") return null
  const text = message.content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim()
  if (!text) return null
  return text.slice(0, ASSISTANT_TEXT_LIMIT)
}

/**
 * The task bound to a plan is the user message that asked for it, never the
 * model's echo inside the block.
 * @param {any[]} messages
 * @param {number} index
 * @param {string} fallback
 */
function taskBefore(messages, index, fallback) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const message = messages[cursor]
    if (message?.type === "user" && typeof message.text === "string" && message.text.trim()) {
      return message.text.trim()
    }
  }
  return fallback
}

/**
 * Pick the last usable structured Plan response. A message without a fence is
 * post-plan chatter and is skipped; a message whose fence is present but not a
 * unique, final, valid plan invalidates the handoff instead of falling back to
 * an older plan.
 *
 * @param {any[]} messages
 * @param {{ maxSteps?: number, fallbackTask?: string }} [options]
 * @returns {{ messageID: string, text: string, task: string, plan: any, planHash: string } | null}
 */
export function selectNativePlan(messages, options = {}) {
  const maxSteps = options.maxSteps ?? 12
  const fallbackTask = options.fallbackTask ?? ""
  if (!Array.isArray(messages)) return null
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = assistantText(messages[index])
    if (!text || !PLAN_FENCE.test(text)) continue
    const task = taskBefore(messages, index, fallbackTask)
    let plan
    try {
      plan = parseNativePlan(text, { task, maxSteps })
    } catch (error) {
      const invalid = new RelayError("invalid_plan", `the latest relay-plan block is not usable: ${error.message}`)
      throw invalid
    }
    return { messageID: messages[index].id, text, task, plan, planHash: planHash(plan) }
  }
  return null
}

/**
 * A session is busy while its latest busy timestamp is newer than its idle one.
 * @param {any} info
 */
export function isBusy(info) {
  const busy = info?.time?.busy
  const idle = info?.time?.idle
  return typeof busy === "number" && (typeof idle !== "number" || busy > idle)
}

/**
 * Compare the live source with the snapshot captured when Plan was entered.
 * `workspace.baseline` is the exact snapshot tree, dirty or clean.
 * @param {{ baseline: string, verifySource: () => Promise<void> }} workspace
 */
export async function sourceSnapshot(workspace) {
  try {
    await workspace.verifySource()
    return { ok: true, tree: workspace.baseline }
  } catch (error) {
    if (error instanceof RelayError) {
      return { ok: false, tree: workspace.baseline, error: error.message, detail: error.detail }
    }
    throw error
  }
}

/** @param {unknown} error */
function errorLine(error) {
  if (error instanceof RelayError) return `relay: failed (${error.code}) — ${error.message}`
  if (error instanceof Error) return `relay: failed — ${error.message}`
  return `relay: failed — ${String(error)}`
}

/**
 * @param {{
 *   openWorkspace?: (directory: string) => Promise<any>,
 *   runWorkspaceRelay?: (input: object) => Promise<any>,
 * }} [dependencies]
 */
export function createDefinition(dependencies = {}) {
  const openWorkspace = dependencies.openWorkspace ?? defaultOpenWorkspace
  const runWorkspaceRelay = dependencies.runWorkspaceRelay ?? defaultRunWorkspaceRelay

  return {
    id: PLUGIN_ID,
    async setup(ctx) {
      let config = null
      let configError = null
      try {
        config = parseConfig(ctx.options)
      } catch (error) {
        configError = error
      }

      /** @type {Map<string, any>} */
      const sessions = new Map()
      const abort = new AbortController()
      let disposed = false
      let chain = Promise.resolve()
      /** @type {{ dispose: () => Promise<void> | void } | undefined} */
      let hookRegistration
      let subscription = null

      const log = (message, error) => console.error(`relay: ${message}`, error)

      /**
       * @param {string} sessionID
       * @param {string} directory
       */
      const stateFor = (sessionID, directory) => {
        let state = sessions.get(sessionID)
        if (!state) {
          state = {
            sessionID,
            directory,
            currentAgent: undefined,
            inPlan: false,
            deferred: false,
            workspace: null,
            baseline: null,
            pending: null,
            running: false,
          }
          sessions.set(sessionID, state)
        } else if (directory) {
          state.directory = directory
        }
        return state
      }

      /** @param {any} state */
      const disposeWorkspace = async (state) => {
        const workspace = state.workspace
        state.workspace = null
        state.baseline = null
        if (workspace && typeof workspace.dispose === "function") {
          try {
            await workspace.dispose()
          } catch (error) {
            console.warn(`relay: could not dispose workspace: ${error?.message ?? error}`)
          }
        }
      }

      /** @param {any} state */
      const ensureWorkspace = async (state) => {
        if (state.workspace) return state.workspace
        const workspace = await openWorkspace(state.directory)
        if (!workspace?.root || typeof workspace?.baseline !== "string" || !workspace.baseline) {
          throw new RelayError("invalid_workspace", "the workspace adapter returned no root or baseline tree")
        }
        state.workspace = workspace
        state.baseline = workspace.baseline
        return workspace
      }

      /**
       * @param {any} state
       * @param {string} formID
       * @param {string} message
       */
      const cancelForm = async (state, formID, message) => {
        if (!formID) return
        try {
          await ctx.session.form.cancel({ sessionID: state.sessionID, formID, message })
        } catch (error) {
          // The form may already be answered or cancelled in the host UI.
          console.warn(`relay: could not cancel form ${formID}: ${error?.message ?? error}`)
        }
      }

      /** @param {any} state */
      const clearPending = async (state, message) => {
        const pending = state.pending
        state.pending = null
        if (pending?.formID) await cancelForm(state, pending.formID, message)
      }

      /** @param {any} state */
      const enterPlan = async (state) => {
        await clearPending(state, "Plan was reopened")
        state.deferred = false
        state.inPlan = true
        await disposeWorkspace(state)
        let workspace
        try {
          workspace = await ensureWorkspace(state)
        } catch (error) {
          await notify(ctx, state.sessionID, errorLine(error))
          return
        }
        let snapshot
        try {
          snapshot = await sourceSnapshot(workspace)
        } catch (error) {
          await notify(ctx, state.sessionID, errorLine(error))
          return
        }
        if (!snapshot.ok) {
          await notify(
            ctx,
            state.sessionID,
            `relay: source changed while Plan opened (${snapshot.error}); re-enter Plan or stop editing before confirming a relay plan.`,
          )
        }
      }

      /**
       * @param {any} state
       */
      const offerApproval = async (state) => {
        if (disposed || state.pending || state.running) return
        if (configError) {
          await notify(ctx, state.sessionID, errorLine(configError))
          return
        }

        let workspace
        try {
          workspace = await ensureWorkspace(state)
        } catch (error) {
          await notify(ctx, state.sessionID, errorLine(error))
          return
        }

        let snapshot
        try {
          snapshot = await sourceSnapshot(workspace)
        } catch (error) {
          await notify(ctx, state.sessionID, errorLine(error))
          return
        }
        if (!snapshot.ok) {
          await notify(
            ctx,
            state.sessionID,
            [
              `relay: cannot offer execution — the source changed since Plan was entered (${snapshot.error}).`,
              "Revert the changes and ask Plan for a fresh plan.",
            ].join("\n"),
          )
          await disposeWorkspace(state)
          return
        }

        let messages
        try {
          messages = await ctx.session.context({ sessionID: state.sessionID })
        } catch (error) {
          await notify(ctx, state.sessionID, errorLine(error))
          return
        }

        let selected
        try {
          selected = selectNativePlan(messages, { maxSteps: config.maxSteps })
        } catch (error) {
          await notify(ctx, state.sessionID, errorLine(error))
          await disposeWorkspace(state)
          return
        }
        if (!selected) {
          await notify(
            ctx,
            state.sessionID,
            "relay: no complete machine-readable plan found. Ask Plan for a plan that ends with the ```relay-plan block, then switch away.",
          )
          await disposeWorkspace(state)
          return
        }

        let form
        try {
          form = await ctx.session.form.create({
            sessionID: state.sessionID,
            title: `Run relay plan ${selected.planHash.slice(0, 12)}?`,
            metadata: {
              relay: {
                kind: "plan-approval",
                sessionID: state.sessionID,
                planHash: selected.planHash,
                messageID: selected.messageID,
                baselineTree: state.baseline,
              },
            },
            fields: [
              {
                key: "decision",
                title: `Execute ${selected.plan.steps.length} approved step(s)`,
                description:
                  `Plan ${selected.planHash.slice(0, 12)} on baseline tree ${state.baseline.slice(0, 12)}. ` +
                  "The relay runs in isolated role sessions and leaves the result uncommitted.",
                type: "string",
                required: true,
                default: "cancel",
                options: [
                  { value: "run", label: "Run relay" },
                  { value: "cancel", label: "Cancel" },
                ],
              },
            ],
          })
        } catch (error) {
          await notify(ctx, state.sessionID, `relay: could not create the approval form — ${error?.message ?? error}`)
          await disposeWorkspace(state)
          return
        }
        if (!form?.id) {
          await notify(ctx, state.sessionID, "relay: the host returned no approval form id")
          await disposeWorkspace(state)
          return
        }

        state.pending = {
          formID: form.id,
          messageID: selected.messageID,
          text: selected.text,
          task: selected.task,
          plan: selected.plan,
          planHash: selected.planHash,
          baseline: state.baseline,
          directory: state.directory,
        }
        await notify(
          ctx,
          state.sessionID,
          `relay: plan ${selected.planHash.slice(0, 12)} ready — confirm the form to execute or cancel. Nothing has run.`,
        )
      }

      /**
       * @param {any} state
       */
      const leavePlan = async (state) => {
        state.inPlan = false
        if (disposed || state.pending || state.running || state.deferred) return
        let info
        try {
          info = await ctx.session.get({ sessionID: state.sessionID })
        } catch {
          info = null
        }
        if (isBusy(info)) {
          // A Build turn is already running after the switch. Stop it before it
          // can touch the planned baseline; the form is offered once idle.
          state.deferred = true
          let interrupted = true
          try {
            const result = await ctx.session.interrupt({ sessionID: state.sessionID, resume: false })
            interrupted = result?.interrupted !== false
          } catch (error) {
            console.warn(`relay: could not interrupt the busy parent session: ${error?.message ?? error}`)
            interrupted = false
          }
          // Hosts that report the session as already idle do not emit another
          // idle event, so offer the form now instead of waiting forever.
          if (!interrupted) {
            state.deferred = false
            await offerApproval(state)
          }
          return
        }
        await offerApproval(state)
      }

      /**
       * @param {any} state
       * @param {any} pending
       */
      const executePending = async (state, pending) => {
        state.pending = null
        if (disposed) return
        if (configError) {
          await notify(ctx, state.sessionID, errorLine(configError))
          return
        }

        let workspace
        try {
          workspace = await ensureWorkspace(state)
        } catch (error) {
          await notify(ctx, state.sessionID, errorLine(error))
          return
        }
        if (activeRuns.has(workspace.root)) {
          await notify(ctx, state.sessionID, "relay: a run is already active in this working tree")
          return
        }

        let snapshot
        try {
          snapshot = await sourceSnapshot(workspace)
        } catch (error) {
          await notify(ctx, state.sessionID, errorLine(error))
          return
        }
        if (!snapshot.ok) {
          await notify(
            ctx,
            state.sessionID,
            [
              `relay: refusing to start — the source changed after the plan was approved (${snapshot.error}).`,
              "Revert the changes and ask Plan for a fresh plan.",
            ].join("\n"),
          )
          await disposeWorkspace(state)
          return
        }

        // Re-read the transcript at confirmation time. A newer plan, a changed
        // block, or a missing message invalidates the offered form.
        let selected
        try {
          const messages = await ctx.session.context({ sessionID: state.sessionID })
          selected = selectNativePlan(messages, { maxSteps: config.maxSteps })
        } catch (error) {
          await notify(ctx, state.sessionID, errorLine(error))
          await disposeWorkspace(state)
          return
        }
        if (
          !selected ||
          selected.messageID !== pending.messageID ||
          selected.planHash !== pending.planHash ||
          selected.text !== pending.text
        ) {
          await notify(
            ctx,
            state.sessionID,
            "relay: the plan changed after the approval form opened; nothing was run. Ask Plan for the final plan and switch away again.",
          )
          await disposeWorkspace(state)
          return
        }

        let info = null
        try {
          info = await ctx.session.get({ sessionID: state.sessionID })
        } catch {
          info = null
        }

        const previousPermissions = info?.permissions
        activeRuns.add(workspace.root)
        state.running = true
        let locked = false
        try {
          // If a Build turn is in flight, stop it before claiming the session.
          if (isBusy(info)) {
            try {
              await ctx.session.interrupt({ sessionID: state.sessionID, resume: false })
            } catch (error) {
              console.warn(`relay: could not interrupt the busy parent session: ${error?.message ?? error}`)
            }
            snapshot = await sourceSnapshot(workspace)
            if (!snapshot.ok) {
              await notify(
                ctx,
                state.sessionID,
                `relay: refusing to start — the interrupted Build turn changed the source (${snapshot.error}).`,
              )
              return
            }
          }

          try {
            await ctx.session.update({ sessionID: state.sessionID, permissions: DENY_ALL_PERMISSIONS })
            locked = true
          } catch (error) {
            await notify(
              ctx,
              state.sessionID,
              `relay: refusing to start — could not lock the parent session against Build (${error?.message ?? error})`,
            )
            return
          }

          await notify(
            ctx,
            state.sessionID,
            `relay: run started — ${pending.plan.steps.length} step(s), baseline tree ${pending.baseline.slice(0, 12)}`,
          )
          const result = await runWorkspaceRelay({
            workspace,
            plan: pending.plan,
            config,
            createHost: (root) =>
              createOpencodeHost({ ctx, config, parentSessionID: state.sessionID, repoRoot: root }),
            note: (text) => notify(ctx, state.sessionID, text),
          })
          for (const message of approvalMessages(result)) await notify(ctx, state.sessionID, message)
        } catch (error) {
          if (error instanceof RelayStop) {
            await notify(ctx, state.sessionID, `relay: stopped — ${error.reason}`)
          } else {
            log("run failed", error)
            await notify(ctx, state.sessionID, errorLine(error))
          }
        } finally {
          state.running = false
          activeRuns.delete(workspace.root)
          if (locked) {
            try {
              await ctx.session.update({ sessionID: state.sessionID, permissions: previousPermissions ?? [] })
            } catch (error) {
              console.warn(`relay: could not restore parent permissions: ${error?.message ?? error}`)
            }
          }
          await disposeWorkspace(state)
        }
      }

      /**
       * Recover the previous agent when the host omits `previous` (2.5.1
       * declares it optional). Only called for a possible Plan exit.
       * @param {string} sessionID
       * @param {string} agent
       */
      const priorAgent = async (sessionID, agent) => {
        try {
          const messages = await ctx.session.context({ sessionID })
          for (let index = messages.length - 1; index >= 0; index -= 1) {
            const message = messages[index]
            if (message?.type !== "agent-switched" || typeof message.agent !== "string") continue
            if (message.agent === agent && typeof message.previous === "string") return message.previous
            return message.agent
          }
        } catch {
          /* transcript inspection is best effort */
        }
        return undefined
      }

      /** @param {any} event */
      const handleAgentSelected = async (event) => {
        const data = event?.data ?? {}
        const sessionID = data.sessionID
        if (!sessionID || !data.agent) return
        let info = null
        try {
          info = await ctx.session.get({ sessionID })
        } catch {
          info = null
        }
        // Relay role sessions are never parents: ignore their agent events so a
        // child report can never leak into the parent. Role sessions are linked
        // by metadata, not by a native parentID.
        if (info?.parentID || info?.metadata?.relay?.parentSessionID) return

        const directory = event?.location?.directory ?? info?.location?.directory ?? ctx.location.directory
        const state = stateFor(sessionID, directory)
        let previous = data.previous ?? state.currentAgent
        if (previous === undefined && data.agent !== PLAN_AGENT) {
          previous = await priorAgent(sessionID, data.agent)
        }
        if (data.agent === state.currentAgent && data.previous === undefined) return
        state.currentAgent = data.agent

        if (data.agent === PLAN_AGENT) {
          if (previous === PLAN_AGENT || state.inPlan) return
          await enterPlan(state)
          return
        }
        if (previous === PLAN_AGENT || state.inPlan) await leavePlan(state)
      }

      /** @param {any} event */
      const handleIdle = async (event) => {
        const sessionID = event?.data?.sessionID
        if (!sessionID) return
        const state = sessions.get(sessionID)
        if (!state?.deferred || state.inPlan || state.pending || state.running) return
        state.deferred = false
        await offerApproval(state)
      }

      /** @param {any} event */
      const handleFormReply = async (event) => {
        const data = event?.data ?? {}
        const state = sessions.get(data.sessionID)
        if (!state?.pending || state.pending.formID !== data.id) return
        const pending = state.pending
        const decision = data.answer?.decision
        if (decision !== "run") {
          state.pending = null
          await notify(ctx, state.sessionID, "relay: plan discarded; nothing was run.")
          await disposeWorkspace(state)
          return
        }
        await executePending(state, pending)
      }

      /** @param {any} event */
      const handleFormCancelled = async (event) => {
        const data = event?.data ?? {}
        const state = sessions.get(data.sessionID)
        if (!state?.pending || state.pending.formID !== data.id) return
        state.pending = null
        await notify(ctx, state.sessionID, "relay: plan discarded; nothing was run.")
        await disposeWorkspace(state)
      }

      /** @param {any} event */
      const handleSessionDeleted = async (event) => {
        const sessionID = event?.data?.sessionID
        if (!sessionID) return
        const state = sessions.get(sessionID)
        if (!state || state.running) return
        sessions.delete(sessionID)
        await disposeWorkspace(state)
      }

      /** @param {any} event */
      const handleEvent = async (event) => {
        switch (event?.type) {
          case "session.agent.selected":
            return await handleAgentSelected(event)
          case "session.idle":
            return await handleIdle(event)
          case "form.replied":
            return await handleFormReply(event)
          case "form.cancelled":
            return await handleFormCancelled(event)
          case "session.deleted":
            return await handleSessionDeleted(event)
          default:
            return
        }
      }

      const enqueue = (task) => {
        chain = chain.then(task).catch((error) => log("event handling failed", error))
      }

      // Register the Plan-only contract before subscribing: the next Plan turn
      // must already see it.
      if (!configError && typeof ctx.session?.hook !== "function") {
        configError = new RelayError(
          "host_hook_unavailable",
          "this OpenCode host exposes no session context hook; the relay cannot require the relay-plan block",
        )
        log(configError.message)
      }
      if (!configError && typeof ctx.session?.hook === "function") {
        try {
          hookRegistration = await ctx.session.hook("context", (input) => {
            if (input?.agent !== PLAN_AGENT || !Array.isArray(input.system)) return
            const instruction = nativePlanInstructions(config.maxSteps)
            const already = input.system.some(
              (part) => part?.type === "text" && typeof part.text === "string" && part.text.includes("```relay-plan"),
            )
            if (already) return
            const part = { type: "text", text: instruction }
            try {
              input.system = [...input.system, part]
            } catch {
              input.system.push(part)
            }
          })
        } catch (error) {
          log("could not register the Plan instruction hook", error)
          configError = new RelayError("host_hook_unavailable", `cannot register the Plan instruction hook: ${error?.message ?? error}`)
        }
      }

      if (typeof ctx.event?.subscribe !== "function") {
        configError = new RelayError(
          "host_events_unavailable",
          "this OpenCode host exposes no event subscription; native Plan handoff is unavailable",
        )
        log(configError.message)
      } else {
        subscription = ctx.event.subscribe({
          types: ["session.agent.selected", "session.idle", "form.replied", "form.cancelled", "session.deleted"],
          signal: abort.signal,
        })
        ;(async () => {
          try {
            for await (const event of subscription) {
              if (abort.signal.aborted) break
              enqueue(() => handleEvent(event))
            }
          } catch (error) {
            if (!abort.signal.aborted) log("event subscription ended", error)
          }
        })()
      }

      return async () => {
        disposed = true
        abort.abort()
        await chain.catch(() => {})
        if (hookRegistration) {
          try {
            await hookRegistration.dispose()
          } catch (error) {
            console.warn(`relay: could not dispose the Plan instruction hook: ${error?.message ?? error}`)
          }
        }
        for (const state of sessions.values()) {
          if (state.pending?.formID) await cancelForm(state, state.pending.formID, "Relay plugin stopped")
          state.pending = null
          if (!state.running) await disposeWorkspace(state)
        }
      }
    },
  }
}

export const definition = createDefinition()
