/**
 * OpenCode V2 adapter. Everything host-specific lives here: sessions, prompts,
 * permissions, stateless generation, synthetic messages and Git process calls.
 */

import { isDeepStrictEqual } from "node:util"
import { runChecks } from "../core/checks.js"
import { diffTrees, worktreeTree } from "../core/git.js"
import { capturedRulesBlock, CAPTURED_RULES_KEY } from "./opencode-rules.js"
import { forgetRoleStage, registerRoleStage } from "./opencode-stage.js"
import {
  fixerPrompt,
  reviewerPrompt,
  workerPrompt,
} from "../core/prompts.js"
import { RelayError } from "../errors.js"

/**
 * Role profiles add denials only. Session rules are appended after the agent's
 * rules and the last match wins, so an `allow` here would override an operator
 * deny (for example a denied `read` of a secret path) and widen the policy.
 * Denials always narrow: the session keeps the operator's agent rules for
 * everything they already restrict, and the host's default applies elsewhere.
 *
 * The stage hook also checks native file paths. It cannot confine processes
 * launched by workers and fixers through shell.
 */
export const WRITER_PERMISSIONS = Object.freeze([
  { action: "cd", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "artifact_publish", resource: "*", effect: "deny" },
  { action: "question", resource: "*", effect: "deny" },
  { action: "external_directory", resource: "*", effect: "deny" },
])

export const REVIEWER_PERMISSIONS = Object.freeze([
  ...WRITER_PERMISSIONS,
  { action: "edit", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "deny" },
  { action: "bash", resource: "*", effect: "deny" },
  { action: "execute", resource: "*", effect: "deny" },
  { action: "webfetch", resource: "*", effect: "deny" },
  { action: "websearch", resource: "*", effect: "deny" },
])

const ROLE_SYSTEM = {
  worker: "You are the Relay worker. Implement the approved step and any requested repairs within its scope.",
  reviewer: "You are the independent Relay reviewer. Inspect the candidate without editing it and return the requested JSON verdict.",
  fixer: "You are the Relay fixer. Resolve the specified blockers without changing the approved scope or acceptance criteria.",
}

function rolePermissions(role) {
  return role === "reviewer" ? REVIEWER_PERMISSIONS : WRITER_PERMISSIONS
}

export function registerRoleAgents(editor, defaultID) {
  const base = editor.get(defaultID)
  if (!base) return
  for (const [role, system] of Object.entries(ROLE_SYSTEM)) {
    const id = `relay-${role}`
    if (editor.get(id)) continue
    editor.update(id, (agent) => {
      agent.mode = "primary"
      agent.hidden = true
      agent.system = system
      agent.permissions = [...base.permissions, ...rolePermissions(role)]
    })
  }
}

// OpenCode loads a separate module per directory in one JS realm. Profiles alone do not prove hooks are active.
const active = Symbol.for("opencode-review-relay.activeLocations")
export const ACTIVE_LOCATIONS = globalThis[active] ??= new Map()

// The stage receives the idle hook; the parent is waiting in a different plugin instance.
const turns = Symbol.for("opencode-review-relay.roleTurns")
const roleTurns = globalThis[turns] ??= new Map()

export async function observeRoleIdle({ sessionID, background }) {
  const turn = roleTurns.get(sessionID)
  if (!turn) return
  turn.observed = true
  // Only jobs owned by this session wake it for another model response.
  if (background.some(job => job.sessionID === sessionID)) {
    turn.pending ??= Promise.withResolvers()
  } else {
    turn.pending?.resolve()
    turn.pending = null
  }
}

async function sessionPermissions(ctx, location, id, role, custom) {
  // A new worktree can report an empty registry until its plugins finish loading.
  const deadline = Date.now() + 15_000
  do {
    const { data } = await ctx.agent.list({ location })
    const agent = data.find((item) => item.id === id)
    if (agent && ACTIVE_LOCATIONS.has(location.directory)) {
      const limits = rolePermissions(role)
      const stage = custom ? agent.permissions : data[0].permissions
      if (!custom && (!agent.hidden || agent.mode !== "primary" || agent.system !== ROLE_SYSTEM[role] ||
          !isDeepStrictEqual(agent.permissions, [...stage, ...limits]))) break
      // Ignored project rules may be absent in the stage. Never replay allows over its policy.
      const original = (await ctx.agent.list({})).data
      const source = custom ? original.find((item) => item.id === id)?.permissions : original[0]?.permissions
      if (!source) break
      const extra = []
      let index = 0
      for (const rule of source) {
        if (isDeepStrictEqual(rule, stage[index])) index++
        else extra.push(rule)
      }
      if (index !== stage.length || extra.some((rule) => rule.effect !== "deny")) break
      return [...extra, ...limits]
    }
    await sleep(50)
  } while (Date.now() < deadline)
  throw new RelayError(
    "agent_mismatch",
    `Cannot verify ${id} or its permissions in the worktree. Check for conflicting profiles and rules; configure Relay globally or in a tracked project config.`,
  )
}

const MAX_ASSISTANT_TEXT = 200_000
// Session instruction entries are stored per session; 2.5.1 rejects values over
// 256 KiB. Refuse an oversized rule set instead of silently dropping rules.
const MAX_RULES_BYTES = 200_000

/**
 * @param {{
 *   ctx: any,
 *   config: import("../config.js").RelayConfig & {checks: import("../config.js").Check[]},
 *   parentSessionID: string,
 *   repoRoot: string,
 *   rules?: string,
 *   stepIDs?: string[],
 * }} input
 */
export function createOpencodeHost({ ctx, config, parentSessionID, repoRoot, rules = "", stepIDs = [] }) {
  let sessionRound = 0
  let author
  /**
   * Bind the captured rules to a role session before its first request. This is
   * server-side session state, so every plugin instance that serves the role's
   * stage sees the same instruction block.
   * @param {string} sessionID
   */
  const bindRules = async (sessionID) => {
    const block = capturedRulesBlock(rules)
    if (Buffer.byteLength(block, "utf8") > MAX_RULES_BYTES) {
      throw new RelayError(
        "rules_too_large",
        `the captured Plan rules are larger than ${MAX_RULES_BYTES} bytes and cannot be attached to a role session`,
      )
    }
    const entry = ctx.session?.instructions?.entry
    if (!entry || typeof entry.put !== "function") {
      throw new RelayError(
        "host_instructions_unavailable",
        "this OpenCode host cannot attach session instructions; the relay will not run role sessions without the approved Plan rules",
      )
    }
    // Always bind the entry, even when the captured rules are empty: its
    // presence is what marks a role session for the context-hook filter.
    await entry.put({ sessionID, key: CAPTURED_RULES_KEY, value: block })
  }

  const modelFor = (role, roleConfig = config[role]) => {
    if (!roleConfig || typeof roleConfig !== "object" || !roleConfig.provider) {
      throw new RelayError("invalid_config", `role ${role} is not configured`)
    }
    return { providerID: roleConfig.provider, id: roleConfig.model }
  }

  /**
   * @param {string} text
   * @returns {Promise<void>}
   */
  const notify = async (text) => {
    try {
      await ctx.session.synthetic({ sessionID: parentSessionID, text, description: "Relay · Status", resume: false })
    } catch (error) {
      console.warn(`relay: could not post status to the parent session: ${error?.message ?? error}`)
    }
  }

  async function removeSession(session) {
    if (config.keepSessions !== false) return
    try {
      await ctx.session.remove({ sessionID: session.id })
    } catch (error) {
      console.warn(`relay: could not remove session ${session.id}: ${error?.message ?? error}`)
    }
  }

  /**
   * @param {{
   *   role: "worker" | "fixer" | "reviewer",
   *   title: string,
   *   prompt: string,
   *   metadata?: Record<string, unknown>,
   * }} input
   * @returns {Promise<string>}
   */
  const runSession = async ({ role, title, prompt, metadata }) => {
    // Each stage sees a one-step plan. Use the original order even for parallel work.
    const position = stepIDs.indexOf(metadata?.step) + 1
    if (position) metadata = { ...metadata, position, total: stepIDs.length }
    const resume = role === "fixer" && metadata?.step && author?.step === metadata.step
    const sessionRole = resume ? "worker" : role
    const profile = config[sessionRole]
    const agent = profile.agent ?? `relay-${sessionRole}`
    const location = { directory: repoRoot }
    const permissions = await sessionPermissions(ctx, location, agent, sessionRole, !!profile.agent)
    sessionRound += 1
    const session = resume ? await ctx.session.get({ sessionID: author.session.id }) : await ctx.session.create({
      // A native parentID forwards the whole final answer and wakes the parent.
      title,
      agent,
      model: modelFor(role, profile),
      // Role sessions must run in the actual checkout (or stage worktree), not
      // in the parent's metadata only. This anchors review scope and tools.
      location,
      permissions,
      metadata: { relay: { role, parentSessionID, round: sessionRound, ...metadata } },
    })
    if (session.agent !== agent || (resume && !isDeepStrictEqual(session.permissions, permissions))) {
      if (!resume) await removeSession(session)
      throw new RelayError("agent_mismatch", `OpenCode did not retain ${agent} and its permissions for ${role}`)
    }
    // The context hook strips the stage's own instruction files for this
    // session; the entry above supplies the approved Plan rules once.
    if (resume) author = undefined
    else await bindRules(session.id)
    // The stage root is the authority for every native path this session's
    // tools may touch; register it before the first request can emit a tool
    // call. `execute.before` consults this map.
    registerRoleStage(session.id, repoRoot, sessionRole)
    const turn = { observed: false, pending: null }
    roleTurns.set(session.id, turn)
    let completed = false
    try {
      // Tag this turn, not the session: repairs reuse authors and retained sessions accept manual prompts.
      const inbox = await ctx.session.prompt({
        sessionID: session.id, text: prompt, delivery: "queue", metadata: { relay: metadata },
      })
      await waitForIdle(session.id, turn)
      const messages = await ctx.session.context({ sessionID: session.id })
      const text = await readFinalAssistant(messages, inbox?.id, session.id)
      completed = true
      return text
    } finally {
      roleTurns.delete(session.id)
      // Tool calls are over once the session settled; a timed-out session keeps
      // its stage registration so a late call still cannot escape the stage.
      if (completed) forgetRoleStage(session.id)
      if (completed && role === "worker") {
        author = { step: metadata.step, session }
      } else if (completed) await removeSession(session)
    }
  }

  const waitForIdle = async (sessionID, turn) => {
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new RelayError("session_timeout", `session did not finish within ${config.sessionTimeoutMs} ms`)),
        config.sessionTimeoutMs,
      )
    })
    try {
      while (true) {
        await Promise.race([ctx.session.wait({ sessionID }), timeout])
        if (!turn.observed) throw new RelayError("incomplete_result", "role stopped without a normal idle event")
        if (!turn.pending) return
        // The hook runs *before* idle. Wait again after the continuation to
        // let OpenCode commit the response and finish any newly admitted work.
        await Promise.race([turn.pending.promise, timeout])
      }
    } catch (error) {
      await ctx.session.interrupt({ sessionID, resume: false }).catch(() => {})
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Read the last assistant message produced after the prompt. Waits briefly for
   * a final message when `wait` returns before the transcript is committed.
   * @param {any[]} messages
   * @param {string | undefined} promptID
   * @param {string} sessionID
   * @returns {Promise<string>}
   */
  const readFinalAssistant = async (messages, promptID, sessionID) => {
    const deadline = Date.now() + Math.min(config.sessionTimeoutMs, 15_000)
    let current = messages
    while (true) {
      const result = extractFinalAssistant(current, promptID)
      if (result) return result
      if (Date.now() > deadline) {
        throw new RelayError("empty_result", "the session produced no final assistant message")
      }
      await sleep(200)
      current = await ctx.session.context({ sessionID })
    }
  }

  return {
    parentSessionID,
    repoRoot,
    notify,
    async dispose() {
      if (author) await removeSession(author.session)
      author = undefined
    },

    /** @param {object} input */
    async work({ kind, step, plan, findings, candidateTree }) {
      if (kind === "fix") {
        if (!config.fixer) throw new RelayError("fixer_not_configured", "no fixer role is configured")
        return await runSession({
          role: "fixer",
          title: `relay · ${step?.id ?? "final"} fix`,
          prompt: fixerPrompt({ task: plan.task, step, steps: plan.steps, findings, candidateTree }),
          metadata: { phase: "fix", step: step?.id ?? null },
        })
      }
      return await runSession({
        role: "worker",
        title: `relay · ${step.id} worker`,
        prompt: workerPrompt({
          task: plan.task,
          step,
          index: stepIDs.length ? stepIDs.indexOf(step.id) + 1 : plan.steps.findIndex((item) => item.id === step.id) + 1,
          total: stepIDs.length || plan.steps.length,
          candidateTree,
        }),
        metadata: { phase: "work", step: step.id },
      })
    },

    /** @param {object} input */
    async review({ plan, steps, diff, truncated, files, focus }) {
      return await runSession({
        role: "reviewer",
        title: `relay · ${focus} review`,
        prompt: reviewerPrompt({ task: plan.task, steps, diff, truncated, files, focus }),
        metadata: { phase: "review", focus, step: focus === "integration" ? null : steps[0]?.id ?? null },
      })
    },

    env: {
      /** @returns {Promise<string>} */
      tree: async (baseTree) => await worktreeTree(repoRoot, { baseTree }),
      /**
       * @param {{ baseTree: string, maxBytes: number }} input
       */
      snapshot: async ({ baseTree, maxBytes }) => {
        const tree = await worktreeTree(repoRoot, { baseTree })
        const diff = await diffTrees(repoRoot, baseTree, tree, { maxBytes })
        return { tree, diff }
      },
      /** @returns {Promise<Array<{ name: string, ok: boolean, tail: string }>>} */
      checks: async (checks = config.checks) => await runChecks({ root: repoRoot, checks, checkLog: config.checkLog }),
    },
  }
}

/**
 * Last assistant message after the prompt must be a completed stop.
 * @param {any[]} messages
 * @param {string | undefined} promptID
 * @returns {string | null}
 */
export function extractFinalAssistant(messages, promptID) {
  if (!Array.isArray(messages) || messages.length === 0) return null
  let start = -1
  if (promptID) {
    start = messages.findIndex((message) => message?.id === promptID)
  }
  if (start === -1) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.type === "user") {
        start = index
        break
      }
    }
  }
  if (start === -1) return null

  const assistants = messages.slice(start + 1).filter((message) => message?.type === "assistant")
  if (assistants.length === 0) return null
  const last = assistants[assistants.length - 1]
  if (last.error) {
    throw new RelayError("session_error", `the model reported an error: ${summarizeError(last.error)}`)
  }
  if (last.finish === undefined || last.finish === null) return null
  if (last.finish !== "stop") {
    throw new RelayError("incomplete_result", `the model finished with ${JSON.stringify(last.finish)}`)
  }
  const text = (Array.isArray(last.content) ? last.content : [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim()
  if (!text) return null
  return text.slice(0, MAX_ASSISTANT_TEXT)
}

/**
 * @param {unknown} error
 */
function summarizeError(error) {
  if (!error || typeof error !== "object") return String(error)
  const record = /** @type {Record<string, unknown>} */ (error)
  const message = typeof record.message === "string" ? record.message : JSON.stringify(record)
  return message.slice(0, 500)
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
