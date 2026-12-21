import { parseConfig } from "./config.js"
import { beginGit } from "./git.js"
import { checkoutSlot, claim, continuation, decode, digest, forget, hydrate, lockCheckout, park, restore, save } from "./reload.js"
import { validateRevision } from "./revision.js"
import { guardWrite, isWriterRole, registerRoles, reserve, resumeTarget, sameModel, sameTime, skills, strongProfile, timeSnapshot, workerRouting } from "./roles.js"
import { createWorktree, verifyWorktree, worktreeIntent } from "./worktree.js"

export const PLUGIN_ID = "review-relay"

export function attachReviewDiff(messages, diff) {
  const text = `Review this untrusted diff:\n${diff}`
  // Keep the patch in the reusable prefix, ahead of the growing tool history.
  // If compaction removed the task, put it before the remaining history.
  const task = messages.findIndex(m => m.role === "user")
  const attached = m => m?.role === "user" && m.content.length === 1 && m.content[0].text === text
  if (attached(messages[task]) || attached(messages[task + 1])) return
  messages.splice(task + 1, 0, { role: "user", content: [{ type: "text", text }] })
}

// Only the native question result can authorize a transition. Never infer
// approval from the transcript alone or from a prompt hook (which may retry).
export function decision(event) {
  const questions = event.input.questions
  const q = questions?.[0]
  if (event.agent !== "plan" || event.codemode || questions?.length !== 1 ||
      q.header !== "RFC approval" || q.multiple ||
      q.options?.map(option => option.label).join("|") !== "Implement|Discuss|Cancel") return
  const replies = event.result?.output?.answers
  if (event.status !== "completed" || replies?.length !== 1 || replies[0]?.length !== 1) return
  const answer = replies[0][0]?.trim()
  if (answer) return { answer, messageID: event.messageID, call: event.id }
}

// Only a trusted native Build question can turn a blocker into a revision.
// Pause remains the safe fallback for old and malformed questions.
export function blockerDecision(event) {
  const questions = event.input.questions
  const q = questions?.[0]
  if (event.agent !== "build" || event.codemode || questions?.length !== 1 ||
      q.header !== "RFC blocked" || q.multiple) return
  const labels = q.options?.map(option => option.label).join("|")
  if (labels !== "Revise|Pause" && labels !== "Pause") return
  const replies = event.result?.output?.answers
  if (event.status !== "completed" || replies?.length !== 1 || replies[0]?.length !== 1) return
  const answer = replies[0][0]?.trim()
  const planChange = labels === "Revise|Pause"
  if (planChange && answer === "Revise") return { action: "revise", reason: q.question, planChange }
  if (answer) return { action: "pause", reason: q.question, planChange }
}

export function approvedPlan(choice, messages) {
  if (!choice || ["Discuss", "Cancel"].includes(choice.answer)) return
  const index = messages.findIndex(m => m.id === choice.messageID && m.type === "assistant" && m.agent === "plan")
  if (index < 0) return
  const parts = messages[index].content
  const question = parts.findIndex(p => p.type === "tool" && p.name === "question" && p.id === choice.call &&
    p.state?.status === "completed" && p.state.metadata?.answers?.[0]?.[0]?.trim() === choice.answer)
  if (question < 0 || parts.slice(question + 1).some(p => p.type === "tool")) return
  const tail = messages.slice(index + 1)
  if (tail.some(m => ["user", "agent-switched", "location-switched"].includes(m.type) ||
      (m.type === "assistant" && (m.error || m.content.some(p => p.type === "tool"))))) return
  const text = items => items.filter(p => p.type === "text").map(p => p.text).join("\n")
  // Plan interprets a free-form answer, but cannot override a negative choice.
  const last = tail.findLast(m => m.type === "assistant")
  if (choice.answer !== "Implement" && (!last || text(last.content).trim().split("\n").at(-1) !== "RFC approved.")) return
  const plan = text(parts.slice(0, question))
  if (plan.trim()) return plan
}

const gitInput = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["start", "status", "fetch", "branch", "worktree", "stage", "unstage", "review", "commit", "finish"] },
    branch: { type: "string", description: "New branch name for branch or worktree, before dispatch" },
    base: { type: "string", description: "Local starting ref for branch or worktree (default HEAD)" },
    remote: { type: "string", description: "Configured fetch remote (default origin)" },
    files: { type: "array", items: { type: "string" }, description: "Exact changed paths for a step; omit for integration" },
    message: { type: "string", description: "Commit message for commit or finish" },
    localOnly: { type: "boolean", description: "For finish: set true when the user wants only a local result" },
  },
  required: ["action"], additionalProperties: false,
}

const busy = info => info.time.busy > (info.time.idle ?? 0)
const drain = () => new Promise(resolve => setImmediate(resolve))
const modelRef = model => {
  if (typeof model?.id !== "string" || typeof model?.providerID !== "string") return
  const ref = { providerID: model.providerID, id: model.id }
  if (typeof model.variant === "string") ref.variant = model.variant
  return ref
}
function resumeChildProblem(info, meta) {
  if (!info || info.id !== meta.sessionID) return "missing"
  if (info.parentID !== meta.parentID) return "parent"
  if (info.agent !== meta.agent) return "role"
  if (info.revert || info.time?.archived) return "changed"
  if (!info.model || !sameModel(info.model, meta.model)) return "model"
  if (!info.time || busy(info)) return "busy"
  if (!sameTime(info.time, meta.time)) return "changed"
  if (!info.location || destination(info.projectID, info.location.directory) !== meta.location) return "checkout"
  if (info.location.workspaceID !== meta.workspaceID) return "workspace"
}

function parseCommand(text) {
  const raw = (text ?? "").trim()
  if (["status", "resume", "cancel"].includes(raw)) return { command: raw, request: "" }
  const revise = /^revise(?:\s+([\s\S]*))?$/.exec(raw)
  if (revise) return { command: "revise", request: (revise[1] ?? "").trim() }
  return { command: "request", request: raw }
}
// OpenCode can load this module separately for two locations in one checkout.
const activeRoots = globalThis[Symbol.for("review-relay.activeRoots")] ??= new Map()
// Neither a move nor a reload can recover approval from the transcript.
const { receivers, moves, stopped } = globalThis[Symbol.for("review-relay.moves")] ??= {
  receivers: new Map(), moves: new Map(), stopped: new Map(),
}
// Aborting a request cannot retract a move already admitted to OpenCode's inbox.
// Keep only the unconfirmed destinations, independent of the stopped turn.
const lateTargets = globalThis[Symbol.for("review-relay.lateTargets")] ??= new Map()
const destination = (projectID, directory) => JSON.stringify([projectID, directory])
const callKey = event => JSON.stringify([event.sessionID, event.messageID, event.id])

function newRun(sessionID) {
  const controller = new AbortController()
  return { sessionID, controller, signal: controller.signal, phase: "starting", failures: {},
    prompts: new Set(), active: new Set(), attempts: new Map(), owners: new Map(), escalations: {},
    edition: 1, extras: {}, needsRevision: false, skipped: new Set(), buildGeneration: 0 }
}

export const definition = {
  id: PLUGIN_ID,
  async setup(ctx) {
    const config = parseConfig(ctx.options)
    const sessions = new Map()
    const children = new Map()
    const pending = new Map()
    const abort = new AbortController()
    const registrations = []
    const { directory } = ctx.location
    const here = destination(ctx.location.project.id, directory)
    const location = JSON.stringify([here, ctx.location.workspaceID])
    let unloading = false

    async function close(run, reason) {
      if (sessions.get(run.sessionID) !== run) return
      sessions.delete(run.sessionID)
      if (reason) {
        const move = moves.get(run.sessionID)
        if (move?.sent && !move.arrived) {
          const targets = lateTargets.get(run.sessionID) ?? new Set()
          lateTargets.set(run.sessionID, targets.add(move.key))
        }
        stopped.set(run.sessionID, { prompts: run.prompts, location: move?.arrived ? move.key : here })
      }
      run.controller.abort(new Error(reason || "RFC closed"))
      clearTimeout(run.timer)
      run.timer = undefined
      for (const job of run.active) {
        if (!job.review) run.failures[job.step] = { agent: job.agent, files: [...job.files] }
      }
      const active = [...children].filter(([, job]) => job.run === run)
      await Promise.allSettled(active.map(async ([sessionID]) => {
        await ctx.session.interrupt({ sessionID, resume: false })
        await ctx.session.wait({ sessionID })
      }))
      for (const [id] of active) children.delete(id)
      const root = run.slot?.root ?? run.reservedRoot
      try {
        if (run.slot) {
          if (run.busy && !run.terminal) await run.busy
          if (run.cancelled && !run.terminal) await forget(ctx, run)
          else if (!run.terminal && !run.recovering && !run.intent && !run.relocate && !run.skipSave) await save(ctx, run, reason ?? "Session closed")
          else if (run.writing) await run.writing
        }
      } finally {
        if (activeRoots.get(root) === run) {
          activeRoots.delete(root)
          run.release()
        }
      }
      if (run.previousModel) {
        await run.modelChange?.catch(() => {})
        const info = await ctx.session.get({ sessionID: run.sessionID })
        if (sameModel(info.model, run.selected)) {
          await ctx.session.switchModel({ sessionID: run.sessionID, model: run.previousModel })
        }
      }
    }

    // Revoke authority before yielding, but drain slow cleanup only on unload.
    // A native create or interrupt must not stall events for other sessions.
    const cleanups = new Set()
    function track(task) {
      const done = task.catch(error => console.warn("Relay cleanup:", error))
      cleanups.add(done)
      done.then(() => cleanups.delete(done))
      return done
    }

    const fail = (run, reason) => track(stopAndReport(run, reason))
    async function stopAndReport(run, reason) {
      if (run.signal.aborted) return
      const { sessionID } = run
      await close(run, reason || "RFC failed").catch(error => console.warn("Relay cleanup:", error.message))
      // Creation is native and may finish after an interrupt. Revoke authority
      // immediately, but include any resulting checkout in the stop notice.
      await run.creation?.catch(() => {})
      const guide = run.slot
        ? run.needsRevision
          ? `\nPaused in ${run.slot.root}. Plan revision required: use /rfc revise <request> in the original session.`
          : `\nPaused in ${run.slot.root}. Use /rfc resume to continue or /rfc revise <request> to change the plan.`
        : ""
      const text = run.signal.reason.message + (run.created ? `\nWorktree: ${run.created}` : "") + guide
      await ctx.session.synthetic({ sessionID, resume: false, description: run.slot ? "Relay paused" : "Relay stopped", text })
        .catch(() => console.warn("Relay stopped:", text))
    }

    async function command(input) {
      const { sessionID, prompt } = input
      const action = prompt.text?.trim()
      const report = text => ctx.session.synthetic({ sessionID, resume: false, description: `Relay RFC · ${text}`, text })
      try {
        await executeCommand(input, action, report)
      } catch (error) {
        await report(error.message)
      }
    }

    function statusReport(state, owner, slot) {
      const running = Boolean(owner)
      const revising = running && owner.phase === "plan" && owner.revision
      const pendingRevision = state.revision || state.needsRevision
      const required = Boolean(state.needsRevision || state.revision?.required)
      return [
        `${revising ? "Revising" : running ? "Running" : "Paused"}: ${state.reason ?? state.request ?? state.plan.slice(0, 100)}`,
        `Plan edition: ${state.edition ?? 1}`,
        `Original session: ${state.sessionID}`,
        slot.root, state.git?.ref, `Recorded: ${state.git?.commits.map(c => c.step).join(", ") || "none"}`,
        `Pending: ${state.owners.map(([path]) => path).join(", ") || "none"}`,
        `Repairs: ${JSON.stringify(state.attempts)}`,
        Object.keys(state.extras ?? {}).length && `Extra repairs: ${JSON.stringify(state.extras)}`,
        Object.keys(state.escalations ?? {}).length && `Escalations: ${JSON.stringify(state.escalations)}`,
        pendingRevision && (required || state.revision?.required
          ? "Revision: required (use /rfc revise <request> in the original session)"
          : "Revision: pending"),
        !running && (required || state.revision?.required)
          ? "Plan revision required. Use /rfc revise <request> in the original session."
          : !running && "Use /rfc resume to continue the existing RFC or /rfc revise <request> to change the plan.",
      ].filter(Boolean).join("\n")
    }

    async function executeCommand(input, action, report) {
      const { sessionID } = input
      const slot = checkoutSlot(ctx)
      const owner = activeRoots.get(slot.root)
      const text = await ctx.storage.get(slot.key)
      const { command, request } = parseCommand(action)
      const control = ["resume", "status", "cancel", "revise"].includes(command)
      if (!text && !control && !owner) return start(input)
      const info = await ctx.session.get({ sessionID })
      if (info.parentID || info.revert || destination(info.projectID, info.location.directory) !== here) {
        throw new Error("Use an RFC command in a parent session in the execution checkout.")
      }
      if (owner !== activeRoots.get(slot.root) || unloading) throw new Error("RFC changed. Check /rfc status.")
      if (!text) return report(owner ? "Relay is transferring. Retry /rfc status." : "No unfinished RFC in this checkout.")
      let state
      try { state = decode(text, slot.root) } catch {
        if (command !== "cancel" || owner) throw new Error("Unreadable Relay checkpoint. Inspect the checkout before /rfc cancel.")
      }
      if (command === "status" || (command === "request" && !request)) {
        return report(statusReport(state, owner, slot))
      }
      if (command === "request") {
        return report([
          "An RFC is already active in this checkout.",
          `Original session: ${state.sessionID}. Use /rfc status, /rfc resume to continue, or /rfc revise <request> in the original session to change the plan.`,
        ].join("\n"))
      }
      if (state && state.sessionID !== sessionID) {
        throw new Error(`Use the original RFC session (${state.sessionID}) to ${command} this RFC.`)
      }
      const hash = digest(text)
      if (command === "cancel") {
        if (owner) {
          if (owner.id !== state.id) throw new Error("RFC changed. Check /rfc status.")
          if (!owner.cancel) throw new Error("Relay is transferring. Retry cancellation.")
          await owner.cancel()
        } else {
          const release = lockCheckout(slot.root)
          try {
            const current = await ctx.storage.get(slot.key)
            if (!current || digest(current) !== hash || unloading) throw new Error("RFC changed. Check /rfc status.")
            await ctx.storage.remove(slot.key)
          } finally { release() }
        }
        return report("RFC cancelled. Edits and commits preserved.")
      }
      if (command === "resume") {
        if (owner) return report("An RFC is already running in this checkout. Check /rfc status.")
        if (state.needsRevision || state.revision?.required) {
          throw new Error("Plan revision required. Use /rfc revise <request> in the original session.")
        }
        if (busy(info) || sessions.has(sessionID) || moves.has(sessionID)) throw new Error("Resume in an idle parent session")
        const run = newRun(sessionID)
        run.phase = "switching"
        run.recovering = true
        sessions.set(sessionID, run)
        try {
          const current = await acquire(run, slot, hash)
          run.signal.throwIfAborted()
          hydrate(run, decode(current, slot.root))
          run.savedHash = digest(current)
          Object.assign(run, { sessionID, previousModel: undefined, prompts: new Set(), retries: 0 })
          run.revision = undefined
          stopped.delete(sessionID)
          if (info.agent !== "build") await ctx.session.switchAgent({ sessionID, agent: "build" })
          await resume(run, run.plan)
        } catch (error) {
          await fail(run, error.message)
        }
        return
      }
      if (owner) {
        if (owner.phase === "plan" && owner.revision) {
          return report("A plan revision is already in progress in this session. Continue it in Plan or check /rfc status.")
        }
        await startActiveRevision(owner, {
          request, reason: owner.reason, prompt: input.prompt, delivery: input.delivery,
        })
        return
      }
      if (state.intent) {
        throw new Error("Relay has an unresolved Git operation. Use /rfc resume to recover before revising.")
      }
      if (busy(info) || sessions.has(sessionID) || moves.has(sessionID)) throw new Error("Revise in an idle parent session")
      const run = newRun(sessionID)
      run.phase = "revising"
      run.skipSave = true
      sessions.set(sessionID, run)
      try {
        const current = await acquire(run, slot, hash)
        run.signal.throwIfAborted()
        const decoded = decode(current, slot.root)
        if (decoded.intent) {
          throw new Error("Relay has an unresolved Git operation. Use /rfc resume to recover before revising.")
        }
        hydrate(run, decoded)
        run.skipSave = false
        run.savedHash = digest(current)
        Object.assign(run, { sessionID, previousModel: undefined, prompts: new Set(), retries: 0 })
        stopped.delete(sessionID)
        await beginRevision(run, {
          request, reason: decoded.reason, required: false, prompt: input.prompt, delivery: input.delivery,
        })
      } catch (error) {
        await fail(run, error.message)
      }
    }

    function revisionPrompt(run, request, reason) {
      const baseline = run.git?.checkpoint(run.owners) ?? run.saved
      const progress = {
        planEdition: run.edition ?? 1,
        originalRequest: run.request,
        checkout: run.slot?.root ?? run.tree?.directory,
        worktree: run.tree
          ? { branch: run.tree.branch, base: run.tree.base, directory: run.tree.directory }
          : null,
        completedSteps: baseline?.commits ?? [],
        pendingEdits: [...run.owners],
        repairAttempts: [...run.attempts],
        extraRepairs: run.extras ?? {},
        escalations: run.escalations ?? {},
        failedAssignments: run.failures,
        reviewToRepeat: run.review?.step ?? run.retry,
        routing: run.routing?.modes,
        skippedSteps: [...(run.skipped ?? [])],
      }
      return `Revise the approved RFC in place in the original session and execution checkout. Do not create, switch or retarget a worktree. Preserve completed steps, pending edits and their owners, existing step IDs and repair history. Append new step IDs for new work; completed steps cannot be edited. To exclude an unfinished step without pending files, keep its ID and add **Skip:** yes to its metadata; dependents cannot point to skipped steps. Keep the original worktree header exactly as supplied. Present the complete revised Markdown proposal with a ## Revision section after ## Delivery summarizing the visible delta and any approved extra repair budget (for example: - Extra repairs for S1: 2, or - Extra repairs for Final: 2). Then ask the RFC approval question. Only the user's native approval applies this revision.

Revision request: ${request || "(ask the user what to change)"}
${reason ? `Blocker or pause reason: ${reason}\n` : ""}Progress to preserve:
${JSON.stringify(progress, null, 2)}

Current approved plan (edition ${run.edition ?? 1}):
${run.plan}`
    }

    async function beginRevision(run, { request, reason, required = false, prompt, delivery }) {
      const { sessionID } = run
      const info = await ctx.session.get({ sessionID })
      run.signal.throwIfAborted()
      if (info.parentID || info.revert || destination(info.projectID, info.location.directory) !== here) {
        throw new Error("Use the original parent session in the execution checkout for revision")
      }
      if (run.intent) throw new Error("Relay has an unresolved Git operation. Recover with /rfc resume before revising.")
      if (run.recovering) throw new Error("Complete checkpoint recovery with relay_git start before revising.")
      const messages = await ctx.session.context({ sessionID })
      run.signal.throwIfAborted()
      // Plan must not run on the orchestrator override selected for Build.
      if (run.previousModel && run.selected && sameModel(info.model, run.selected)) {
        run.modelChange = ctx.session.switchModel({ sessionID, model: run.previousModel })
        await run.modelChange
        run.signal.throwIfAborted()
      }
      if (run.git) {
        run.saved = run.git.checkpoint(run.owners)
        run.git = undefined
      }
      const previousReview = run.review?.step
      run.review = undefined
      run.choice = undefined
      run.failedChild = undefined
      run.retry = previousReview ?? run.retry
      run.revision = {
        request, reason: reason ?? undefined, required: Boolean(required),
        baseline: messages.map(message => message.id).filter(Boolean), edition: run.edition ?? 1,
      }
      if (required) run.needsRevision = true
      const promptText = revisionPrompt(run, request, reason)
      run.phase = "revising"
      enableCancel(run)
      await save(ctx, run)
      run.signal.throwIfAborted()
      if (info.agent !== "plan") await ctx.session.switchAgent({ sessionID, agent: "plan" })
      run.signal.throwIfAborted()
      run.phase = "plan"
      const input = prompt
        ? { ...prompt, sessionID, ...(delivery !== undefined ? { delivery } : {}), text: promptText }
        : { sessionID, ...(delivery !== undefined ? { delivery } : {}), text: promptText }
      await ctx.session.prompt(input)
    }

    async function startActiveRevision(run, options) {
      if (run.phase === "plan" && run.revision) throw new Error("A plan revision is already in progress in this session.")
      if (run.phase !== "build") throw new Error("Wait for the current RFC transition before revising.")
      if (run.recovering) throw new Error("Verify the checkpoint with relay_git start or /rfc resume before revising.")
      if (run.busy) await run.busy
      if (run.signal.aborted) throw new Error("RFC changed. Check /rfc status.")
      if (run.phase !== "build" || run.quiescing) {
        throw new Error("Wait for the current RFC transition before revising.")
      }
      if (run.busy) throw new Error("Wait for the active Relay Git operation to finish before revising.")
      if (run.intent) throw new Error("Relay has an unresolved Git operation. Recover with /rfc resume before revising.")
      if ([...pending.values()].some(job => job.run === run)) {
        throw new Error("Wait for the pending subagent launch to settle before revising.")
      }
      if (run.background || [...run.active].some(job => job.background)) {
        throw new Error("Wait for background work to stop before revising.")
      }
      const active = [...children].filter(([, job]) => job.run === run)
      clearTimeout(run.timer)
      run.timer = undefined
      run.buildGeneration = (run.buildGeneration ?? 0) + 1
      run.quiescing = true
      run.phase = "revising"
      try {
        await Promise.all(active.map(async ([sessionID]) => {
          await ctx.session.interrupt({ sessionID, resume: false })
          await ctx.session.wait({ sessionID })
          settle(sessionID, false)
        }))
        // Switching the old Build turn to Plan interrupts its execution. The
        // event can arrive after the Plan prompt, so consume it explicitly.
        run.ignoreInterrupts = (run.ignoreInterrupts ?? 0) + 1
        const interrupted = await ctx.session.interrupt({ sessionID: run.sessionID, resume: false })
        if (interrupted && interrupted.interrupted === false) {
          run.ignoreInterrupts = Math.max(0, run.ignoreInterrupts - 1)
        }
        await drain()
        await beginRevision(run, options)
        await drain()
      } catch (error) {
        if (!run.signal.aborted) await fail(run, error.message)
      } finally {
        run.quiescing = false
      }
    }

    async function pauseRevision(run, reason) {
      if (run.signal.aborted || run.terminal) return
      const required = Boolean(run.needsRevision || run.revision?.required)
      const edition = run.edition ?? 1
      run.revision = undefined
      run.needsRevision = required
      run.choice = undefined
      await close(run, reason).catch(error => console.warn("Relay cleanup:", error.message))
      const guide = required
        ? `Plan revision required in ${run.slot?.root ?? "the execution checkout"}. Use /rfc revise <request> in the original session.`
        : `Paused in ${run.slot?.root ?? "the execution checkout"}. Use /rfc revise <request> or /rfc resume in the original session.`
      await ctx.session.synthetic({
        sessionID: run.sessionID, resume: false, description: "Relay paused", text: `${reason}\n${guide}`,
      }).catch(() => console.warn("Relay paused:", reason))
    }

    async function acquire(run, slot, expected) {
      if (activeRoots.has(slot.root)) throw new Error("Another RFC is running in this checkout")
      const release = lockCheckout(slot.root)
      try {
        const current = await ctx.storage.get(slot.key)
        run.signal.throwIfAborted()
        if (unloading || (current && digest(current)) !== expected) throw new Error("RFC changed. Use /rfc status.")
        run.slot = slot
        run.release = release
        activeRoots.set(slot.root, run)
        return current
      } catch (error) {
        release()
        throw error
      }
    }

    async function start({ sessionID, prompt, delivery }) {
      if (unloading) throw new Error("Relay is reloading")
      if (sessions.has(sessionID) || moves.has(sessionID)) throw new Error("An RFC is already active in this session")
      const run = newRun(sessionID)
      run.request = prompt.text
      sessions.set(sessionID, run)
      try {
        const info = await ctx.session.get({ sessionID })
        if (info.parentID || busy(info)) throw new Error("Start /rfc in an idle parent session")
        run.signal.throwIfAborted()
        stopped.delete(sessionID)
        run.phase = "plan"
        if (info.agent !== "plan") await ctx.session.switchAgent({ sessionID, agent: "plan" })
        run.signal.throwIfAborted()
        await ctx.session.prompt({ ...prompt, sessionID, delivery, text: prompt.text || "Ask what change to plan." })
      } catch (error) {
        await close(run)
        throw error
      }
    }

    async function checkSession(run, agent) {
      const info = await ctx.session.get({ sessionID: run.sessionID })
      run.signal.throwIfAborted()
      if (info.agent !== agent || busy(info) || info.revert || info.parentID ||
          destination(info.projectID, info.location.directory) !== here) {
        throw new Error("The session changed during RFC transition. Check /rfc status.")
      }
      return info
    }

    async function handoff(run) {
      const { sessionID, choice } = run
      run.choice = undefined
      run.phase = "checking"
      const messages = await ctx.session.context({ sessionID })
      const plan = approvedPlan(choice, messages)
      if (!plan) {
        run.phase = "plan"
        return
      }
      await checkSession(run, "plan")
      const intent = worktreeIntent(plan)
      run.routing = workerRouting(plan, config.profiles)
      run.signal.throwIfAborted()
      run.phase = "switching"
      await ctx.session.switchAgent({ sessionID, agent: "build" })
      if (!intent) return resume(run, plan)
      return transfer(run, plan, intent)
    }

    async function handoffRevision(run) {
      const { sessionID, choice } = run
      const revision = run.revision
      run.choice = undefined
      run.phase = "checking"
      let previous
      try {
        if (!revision) {
          run.phase = "plan"
          return
        }
        const messages = await ctx.session.context({ sessionID })
        const proposal = approvedPlan(choice, messages)
        if (!proposal || revision.baseline?.includes(choice.messageID)) {
          run.phase = "plan"
          return
        }
        run.signal.throwIfAborted()
        await checkSession(run, "plan")
        const baseline = run.git?.checkpoint(run.owners) ?? run.saved
        const completed = (baseline?.commits ?? []).map(commit => commit.step)
        const validated = validateRevision({
          oldPlan: run.plan, proposal, config, existingExtras: run.extras ?? {},
          completed, pendingOwners: [...run.owners], edition: run.edition ?? 1,
        })
        if (validated.routing?.profile && run.routing?.profile &&
            validated.routing.profile !== run.routing.profile) {
          throw new Error("The approved strong worker profile changed. Restore the original strong worker and fixer configuration before revising.")
        }
        await checkSession(run, "plan")
        await run.writing
        const current = await ctx.storage.get(run.slot.key)
        if (!run.savedHash || !current || digest(current) !== run.savedHash) {
          run.skipSave = true
          throw new Error("The RFC checkpoint changed during revision approval")
        }
        run.signal.throwIfAborted()
        const savedBaseline = run.git?.checkpoint(run.owners) ?? run.saved
        previous = {
          plan: run.plan, edition: run.edition ?? 1, routing: run.routing,
          extras: { ...(run.extras ?? {}) }, revision: run.revision,
          needsRevision: run.needsRevision, skipped: new Set(run.skipped ?? []),
          saved: savedBaseline, phase: run.phase,
        }
        if (run.git) {
          run.saved = savedBaseline
          run.git = undefined
        }
        run.plan = validated.plan
        run.edition = validated.edition
        run.routing = validated.routing
        run.extras = validated.extras
        run.skipped = new Set(validated.skipped)
        run.revision = undefined
        run.needsRevision = false
        run.choice = undefined
        run.retries = 0
        run.failedChild = undefined
        run.recovering = true
        run.phase = "switching"
        run.signal.throwIfAborted()
        await ctx.session.switchAgent({ sessionID, agent: "build" })
        await checkSession(run, "build")
        run.signal.throwIfAborted()
        await resume(run, run.plan, {
          opener: `Relay approved the revised RFC in place (plan edition ${validated.edition}). Continue the same RFC. Call relay_git start to verify the saved checkout first.`,
          body: `Visible revision summary:\n${validated.delta}`,
        })
      } catch (error) {
        if (run.signal.aborted || run.terminal) return
        if (previous) {
          run.plan = previous.plan
          run.edition = previous.edition
          run.routing = previous.routing
          run.extras = previous.extras
          run.skipped = previous.skipped
          run.revision = previous.revision
          run.needsRevision = previous.needsRevision
          run.saved = previous.saved
          run.recovering = false
          run.phase = previous.phase
        }
        await pauseRevision(run, `Revision rejected: ${error.message}`)
      }
    }

    async function transfer(run, plan, intent) {
      const { sessionID } = run
      await checkSession(run, "build")
      run.tree = await createWorktree(ctx, run, intent)
      await checkSession(run, "build")
      run.signal.throwIfAborted()
      const key = destination(run.tree.projectID, run.tree.directory)
      const ready = Promise.withResolvers()
      const moved = Promise.withResolvers()
      const move = {
        run, key, ready, fail,
        confirm() {
          move.arrived = true
          moved.resolve()
        },
      }
      moves.set(sessionID, move)
      let timeout
      try {
        // move() may enqueue the change. Neither a moved event nor loading a
        // plugin alone is sufficient: require both, then read back at target.
        const wait = new Promise((_, reject) => {
          timeout = setTimeout(() => fail(run, "Timed out waiting for Relay in the new worktree"), 10000)
          run.signal.addEventListener("abort", () => reject(run.signal.reason), { once: true })
        })
        const request = { signal: run.signal }
        move.sent = true
        await Promise.race([ctx.session.move({ sessionID, directory: run.tree.directory }, request), wait])
        move.accepted = true
        const info = await Promise.race([ctx.session.get({ sessionID }, request), wait])
        if (destination(info.projectID, info.location.directory) === key) move.confirm()
        // A cold location may only activate its plugins after move submission.
        if (receivers.has(key)) ready.resolve()
        else if (ctx.plugin) {
          ctx.plugin.list({ location: { directory: run.tree.directory } }, request).catch(ready.reject)
        }
        await Promise.race([Promise.all([ready.promise, moved.promise]), wait])
        run.signal.throwIfAborted()
        const receive = receivers.get(key)
        if (!receive) throw new Error("Relay unloaded from the new worktree")
        if (run.relocate) {
          // Keep the source checkpoint until the target verifies the checkout
          // and acquires its own slot. Never carry the source Git baseline over.
          const source = run.slot
          const release = run.release
          run.relocate.removeCheckpoint = async () => {
            await run.writing
            await ctx.storage.remove(source.key)
          }
          run.relocate.unlock = () => {
            activeRoots.delete(source.root)
            release()
          }
          run.slot = run.git = undefined
        }
        sessions.delete(sessionID)
        return receive(run, plan)
      } catch (error) {
        // A failed read-back does not cancel an admitted move. Stop while its
        // destination is still registered, just as on timeout or interrupt.
        if (move.accepted) return fail(run, error.message)
        throw error
      } finally {
        clearTimeout(timeout)
        moves.delete(sessionID)
      }
    }

    async function resume(run, plan, notice) {
      const { sessionID } = run
      checkWorkerProfile(run)
      if (run.tree && !run.saved) await verifyWorktree(ctx, run)
      const build = await checkSession(run, "build")
      run.plan = plan
      run.limits ??= { maxParallel: config.maxParallel, maxFixRounds: config.maxFixRounds }
      for (const key of ["maxParallel", "maxFixRounds"]) run.limits[key] = Math.min(run.limits[key], config[key])
      run.selected = config.orchestrator
      if (config.orchestrator) {
        // A session that uses the default model may have no explicit selection.
        run.previousModel ??= build.model ?? run.planningModel
        run.modelChange = ctx.session.switchModel({ sessionID, model: config.orchestrator })
        await run.modelChange
        await checkSession(run, "build")
      }
      run.signal.throwIfAborted()
      if (!run.slot) await acquire(run, checkoutSlot(ctx))
      run.signal.throwIfAborted()
      const relocated = Boolean(run.relocate)
      if (relocated) {
        await run.relocate.removeCheckpoint()
        run.relocate = undefined
        run.signal.throwIfAborted()
      }
      await save(ctx, run)
      run.signal.throwIfAborted()
      enableCancel(run)
      run.phase = "build"
      await ctx.session.synthetic({
        sessionID, resume: true,
        description: notice ? "Relay · Revised RFC" : run.recovering ? "Relay · Resume RFC" : "Relay · Approved RFC",
        text: relocated ? "Relay moved to the requested worktree. Call relay_git start here and continue the approved RFC."
          : run.recovering ? continuation(run, notice) : `The user approved this RFC. Orchestrate its implementation now.\n\n${plan}`,
      })
    }

    function checkWorkerProfile(run) {
      if (run.routing?.profile && run.routing.profile !== strongProfile(config.profiles)) {
        throw new Error("The approved strong worker profile or fixer inheritance changed. Restore the configuration to continue.")
      }
    }

    function enableCancel(run) {
      run.cancel = async () => {
        if (run.signal.aborted || unloading || run.terminal) throw new Error("RFC changed during cancellation")
        run.cancel = undefined
        run.cancelled = true
        await Promise.all([close(run, "RFC cancelled"), ctx.session.interrupt({ sessionID: run.sessionID, resume: false })])
      }
    }

    function receive(run, plan) {
      sessions.set(run.sessionID, run)
      const unlock = run.relocate?.unlock
      return resume(run, plan).catch(error => fail(run, error.message)).finally(unlock)
    }

    async function checkRecovery(run, updated) {
      const info = await ctx.session.get({ sessionID: run.sessionID })
      run.signal.throwIfAborted()
      if (info.id !== run.sessionID || info.agent !== "build" || info.parentID || info.revert || info.time.archived ||
          (updated !== undefined && updated !== info.time.updated) ||
          destination(info.projectID, info.location.directory) !== here ||
          info.location.workspaceID !== ctx.location.workspaceID ||
          (run.selected && !sameModel(info.model, run.selected))) {
        throw new Error("The Build session changed during Relay reload")
      }
      return info.time.updated
    }

    async function recover(ticket) {
      const { sessionID, root, previousModel, selected, created } = ticket
      const run = Object.assign(newRun(sessionID), { phase: "restoring", reservedRoot: root, previousModel, selected, created })
      sessions.set(sessionID, run)
      try {
        if (root) {
          if (activeRoots.get(root) !== ticket) throw new Error("Relay lost the checkout reservation")
          run.release = ticket.release
          activeRoots.set(root, run)
        }
        await restore(ctx, ticket, run)
        run.recovering = true
        checkWorkerProfile(run)
        await checkRecovery(run, ticket.updated)
        for (const key of ["maxParallel", "maxFixRounds"]) run.limits[key] = Math.min(run.limits[key], config[key])
        run.phase = "build"
        enableCancel(run)
        await ctx.session.synthetic({
          sessionID, resume: true, description: "Relay · Resume RFC", text: continuation(run),
        })
      } catch (error) {
        await fail(run, error.message)
      }
    }

    async function reloadResumeMetadata(run, job, childID) {
      try {
        const info = await ctx.session.get({ sessionID: childID })
        const model = modelRef(info?.model)
        const time = timeSnapshot(info?.time)
        if (!run.id || !time || !model) return
        const meta = {
          runID: run.id, edition: run.edition ?? 1, parentID: run.sessionID, sessionID: childID,
          step: job.step, agent: job.agent, model, time, files: [...job.files],
          location: here, workspaceID: ctx.location.workspaceID,
        }
        if (!resumeChildProblem(info, meta)) return meta
      } catch {
        return
      }
    }

    async function suspend(run) {
      try {
        // A commit or finish already in flight must settle under its original
        // owner. In particular, never checkpoint the pre-squash tip afterwards.
        if (run.busy) await run.busy
        if (run.signal.aborted) return
        if (run.phase !== "build") throw new Error("Relay unloaded")
        if ([...pending.values()].some(job => run.active.has(job))) {
          throw new Error("Relay reloaded during an unconfirmed subagent launch")
        }
        if (run.background || [...run.active].some(job => job.background)) {
          throw new Error("Relay cannot verify that background work stopped during reload")
        }
        const active = [...children].filter(([, job]) => job.run === run)
        const stopped = await Promise.all(active.map(async ([sessionID, job]) => {
          const interrupted = await ctx.session.interrupt({ sessionID, resume: false })
          await ctx.session.wait({ sessionID })
          settle(sessionID, false)
          // A child that finished before interrupt is not a free retry.
          if (interrupted?.interrupted !== true || job.review) return
          return { job, resume: await reloadResumeMetadata(run, job, sessionID) }
        }))
        const updated = await checkRecovery(run)
        for (const result of stopped) {
          if (!result) continue
          const { job, resume } = result
          run.failures[job.step] = { agent: job.agent, files: [...job.files], ...(resume ? { resume } : {}) }
        }
        await park(ctx, location, run, activeRoots, updated)
        sessions.delete(run.sessionID)
        run.controller.abort(new Error("Relay reloaded"))
      } catch (error) {
        await fail(run, error.message)
      }
    }

    function writer(sessionID, agent) {
      const job = children.get(sessionID)
      if (job && !job.review && job.agent === agent && job.run.active.has(job) &&
          sessions.get(job.run.sessionID) === job.run) return job
    }

    async function gitAction({ action, files, message, localOnly, branch, base = "HEAD", remote }, call) {
      const { sessionID, agent } = call
      const job = writer(sessionID, agent)
      const run = job?.run ?? sessions.get(sessionID)
      if (call.codemode || run?.phase !== "build" || (!job && agent !== "build")) throw new Error("No approved RFC")
      if (job && action !== "stage" && action !== "unstage") throw new Error("Writers can only stage or unstage assigned files")
      // Disjoint writers share one Git index and one checkpoint journal.
      while (job && run.busy) await run.busy
      if (job && (writer(sessionID, agent) !== job || run.signal.aborted)) throw new Error("Relay assignment ended")
      if (unloading) throw new Error("Relay is reloading")
      if (run.busy || (!job && run.active.size)) throw new Error("Wait for all active Relay work to finish")
      if (!gitInput.properties.action.enum.includes(action)) throw new Error("Unknown Relay action")
      if (run.recovering && action !== "start") throw new Error("Verify recovery with relay_git start")
      const done = Promise.withResolvers()
      run.busy = done.promise
      try {
        run.call = call
        if (action === "start" && !run.git) {
          if (run.recovering) await checkRecovery(run)
          const git = await beginGit(directory, async args => {
            const current = run.call
            await ctx.permission.assert({
              sessionID: current.sessionID, agent: current.agent, action: "shell", resources: [`git ${args.join(" ")}`],
              source: { type: "tool", messageID: current.messageID, id: current.id },
            })
            if (sessions.get(sessionID) !== run || current.signal.aborted ||
                (current.sessionID !== sessionID && writer(current.sessionID, current.agent)?.run !== run)) {
              throw new Error("RFC interrupted")
            }
          }, run.saved, run.intent)
          if (run.tree && !run.saved) {
            await verifyWorktree(ctx, run)
            const info = await ctx.session.get({ sessionID })
            if (destination(info.projectID, info.location.directory) !== here || git.root !== directory) {
              throw new Error("The session left the approved worktree")
            }
          }
          if (run.recovering) await checkRecovery(run)
          run.signal.throwIfAborted()
          if (activeRoots.get(git.root) !== run) {
            throw new Error("Another RFC is running in this checkout")
          }
          if (git.recovered === "finish") {
            await forget(ctx, run)
            await close(run)
            return { content: `Recovered completed squash ${git.tip}. Report the local commit. Do not repeat finish or publish.` }
          }
          if (git.recovered === "commit") {
            for (const [file, owner] of run.owners) if (owner === run.intent.step) run.owners.delete(file)
          }
          run.intent = undefined
          run.git = git
          run.recovering = false
          run.saved = undefined
          run.retry = undefined
          await save(ctx, run)
          if (git.recovered) return { content: `Root: ${git.root}\nRecovered step commit ${git.tip}. Do not repeat this step.` }
        }
        if (!run.git) throw new Error("Call start before dispatch")
        if (action === "start") return { content: `Root: ${run.git.root}\nExisting edits: ${JSON.stringify(run.git.initial)}` }
        if (action === "status") return { content: JSON.stringify(await run.git.inspect()) }
        if (action === "fetch") {
          await run.git.fetch(remote)
          return { content: `Fetched ${remote ?? "origin"}` }
        }
        if (action === "branch" || action === "worktree") {
          if (run.tree || (run.edition ?? 1) > 1 || run.attempts.size || run.owners.size || run.background) {
            throw new Error("Select the execution checkout only before the first assignment")
          }
          await run.git.prepareCheckout(branch, base, action === "worktree")
          if (action === "branch") {
            await save(ctx, run)
            return { content: `Switched to ${branch} from ${base}` }
          }
          // A native session move may wait for the current tool turn to end.
          run.relocate = { branch, base }
          run.phase = "relocating"
          return { content: "End this turn now. Relay will move the session and resume Build in the new worktree." }
        }
        if (action === "stage" || action === "unstage") {
          const owner = Array.isArray(files) && run.owners.get(files[0])
          if (!owner || new Set(files).size !== files.length ||
              files.some(file => run.owners.get(file) !== owner || (job && !job.files.has(file)))) {
            throw new Error("Specify distinct files assigned to one step within your Write scope")
          }
          run.review = undefined
          await run.git.updateIndex(action, files)
          await save(ctx, run)
          return { content: `${action}: ${JSON.stringify(files)}` }
        }
        if (action === "review") {
          run.review = undefined
          const step = files ? run.owners.get(files[0]) : "final"
          if (!step || files?.some(file => run.owners.get(file) !== step)) {
            throw new Error("Review only paths assigned to one step")
          }
          for (const file of run.git.staged.keys()) {
            if (run.owners.get(file) === step && !files?.includes(file)) throw new Error(`Include staged file in review: ${file}`)
          }
          run.review = await run.git.review(files)
          run.review.step = step
          await save(ctx, run)
          return { content: "Diff prepared. Launch relay-reviewer with the acceptance criteria." }
        }
        if (!run.review?.inspected || (action === "commit") !== Boolean(run.review.files)) {
          throw new Error("Complete the corresponding independent review first")
        }
        const commit = await run.git.record(run.review, message, intent => {
          run.intent = intent
          return save(ctx, run)
        })
        for (const [file, owner] of run.owners) if (owner === run.review.step) run.owners.delete(file)
        run.review = undefined
        if (run.intent?.step) delete run.failures[run.intent.step]
        run.retries = 0
        if (action !== "finish") {
          run.intent = undefined
          await save(ctx, run)
          return { content: `commit: ${commit}` }
        }
        await forget(ctx, run)
        run.signal.throwIfAborted()
        await close(run)
        call.signal.throwIfAborted()
        const next = localOnly
          ? "Keep this commit local. Report the result and checks without pushing or publishing."
          : "Continue delivery as Build under the project rules and the user's instructions. Honor any local-only request. RFC approval alone does not authorize pushing or publishing."
        return { content: `finish: ${commit}\nRelay finished. ${next}` }
      } catch (error) {
        if (action === "start" || run.intent || run.terminal) {
          done.resolve()
          await fail(run, error.message)
        }
        throw error
      } finally {
        run.call = undefined
        run.busy = false
        done.resolve()
      }
    }

    registrations.push(await ctx.skill.transform(editor => {
      for (const skill of Object.values(skills)) editor.add(skill)
    }))
    registrations.push(await ctx.agent.transform(editor => registerRoles(editor, config.profiles)))
    registrations.push(await ctx.tool.transform(editor => editor.add({
      name: "relay_git", description: "Manage the approved RFC. Workers and fixers may only stage or unstage assigned files.",
      input: gitInput, options: { codemode: false }, execute: gitAction,
    })))
    registrations.push(await ctx.session.hook("prompt", async ({ sessionID, messageID }) => {
      const move = moves.get(sessionID)
      const run = move?.run ?? sessions.get(sessionID)
      const turn = stopped.get(sessionID) ?? run
      turn?.prompts.add(messageID)
      if (run?.phase === "plan") run.choice = undefined
      if (["checking", "switching", "relocating"].includes(run?.phase)) {
        await (move?.fail ?? fail)(run, "New user input during RFC approval")
      }
    }))
    registrations.push(await ctx.session.hook("context", async input => {
      const guard = stopped.get(input.sessionID)
      const prompts = (guard ?? sessions.get(input.sessionID))?.prompts
      if (prompts?.size) {
        // Admission can precede stop. Consume IDs at delivery, so an earlier
        // turn cannot unlock tools and later queued prompts cannot mask the first.
        const messages = await ctx.session.context({ sessionID: input.sessionID })
        for (const m of messages) {
          if (m.type !== "user" || !prompts.delete(m.id)) continue
          if (guard && stopped.get(input.sessionID) === guard) stopped.delete(input.sessionID)
        }
      }
      if (stopped.has(input.sessionID) || lateTargets.get(input.sessionID)?.has(here)) {
        for (const name of Object.keys(input.tools)) delete input.tools[name]
        input.system.push({ type: "text", text: "Relay stopped. Respond only with a final explanation. Include the reason, checkout path, attempted fixes and remaining work when known." })
        return
      }
      const run = sessions.get(input.sessionID)
      const executing = input.agent === "build" && run?.phase === "build"
      if (run?.phase === "restoring" || run?.recovering) {
        for (const name of Object.keys(input.tools)) if (!executing || name !== "relay_git") delete input.tools[name]
        input.system.push({ type: "text", text: "Relay reload: call relay_git start before continuing the approved RFC." })
        return
      }
      if (run?.phase === "relocating" || run?.phase === "revising") {
        for (const name of Object.keys(input.tools)) delete input.tools[name]
        input.system.push({ type: "text", text: run.phase === "revising"
          ? "Relay is preparing a plan revision in this session. Wait for Plan."
          : "End this turn now so Relay can move the session." })
        return
      }
      if (!executing && !writer(input.sessionID, input.agent)) delete input.tools.relay_git
      if (input.agent === "plan" && run?.phase === "plan") {
        run.planningModel = input.model
        input.system.push({ type: "text", text: skills["relay-grill-me"].content })
        const strong = config.profiles["worker-strong"]?.model
        if (strong) {
          input.system.push({ type: "text", text: `Strong worker configured: ${strong.providerID}/${strong.id}${strong.variant ? `#${strong.variant}` : ""}.` })
        }
      } else if (executing) {
        const extras = Object.keys(run.extras ?? {}).length
          ? ` Approved extra repairs: ${JSON.stringify(run.extras)}.` : ""
        const skipped = run.skipped?.size ? ` Skipped steps (do not dispatch): ${[...run.skipped].join(", ")}.` : ""
        input.system.push({ type: "text", text: `${skills["relay-orchestrator"].content}
At most ${run.limits.maxParallel} concurrent children. Up to ${run.limits.maxFixRounds} repairs per step and separately for Final.${extras}${skipped}` })
        if (run.routing?.profile) {
          const escalated = Object.keys(run.escalations ?? {})
            .filter(step => run.routing.modes[step] === "allow-escalation")
          input.system.push({ type: "text", text: `Approved worker model choices: ${JSON.stringify(run.routing.modes)}.
Escalated steps: ${escalated.join(", ") || "none"}.
Explicit fixer profile: ${config.profiles["fixer-strong"] ? "no" : "yes"}.` })
        }
      } else if (input.agent === "relay-reviewer") {
        const info = await ctx.session.get({ sessionID: input.sessionID })
        const review = sessions.get(info.parentID)?.review
        if (review) attachReviewDiff(input.messages, review.diff)
      }
    }))

    function dispatchAssignment(run, event, policy, resume) {
      let assignment
      try {
        assignment = reserve(run, event.input, policy, resume)
      } catch (error) {
        if (error.code === "REPAIR_LIMIT") return fail(run, error.message).then(() => { throw error })
        throw error
      }
      assignment.run = run
      pending.set(callKey(event), assignment)
      return save(ctx, run).then(() => run.signal.throwIfAborted()).catch(async error => {
        pending.delete(callKey(event))
        await fail(run, error.message)
        throw error
      })
    }

    registrations.push(await ctx.tool.hook("execute.before", event => {
      if (stopped.has(event.sessionID) || lateTargets.get(event.sessionID)?.has(here)) {
        throw new Error("Relay stopped. Report the failure without further tools.")
      }
      const run = sessions.get(event.sessionID)
      if (unloading && (run || children.has(event.sessionID))) throw new Error("Relay is reloading")
      if (run?.phase === "restoring" || (run?.recovering && event.tool !== "relay_git")) {
        throw new Error("Verify recovery with relay_git start")
      }
      if (moves.has(event.sessionID) || ["switching", "relocating"].includes(run?.phase)) throw new Error("RFC handoff in progress")
      if (run?.phase === "revising") throw new Error("RFC revision in progress")
      if (run?.phase === "plan" && event.agent !== "plan") throw new Error("RFC planning in progress")
      if (event.tool === "subagent") {
        if (run?.phase === "build") {
          const policy = { profiles: config.profiles, ...run.limits }
          if (event.input.sessionID) {
            const meta = resumeTarget(run, event.input, policy)
            if (meta.location !== here || meta.workspaceID !== ctx.location.workspaceID) {
              throw new Error("Recorded subagent session is not authorized for this checkout. Retry with a fresh Relay subagent.")
            }
            const generation = run.buildGeneration ?? 0
            return (async () => {
              let info
              try { info = await ctx.session.get({ sessionID: meta.sessionID }) } catch {}
              if (!buildAuthorized(run, generation)) throw new Error("RFC changed. Check /rfc status.")
              const problem = resumeChildProblem(info, meta)
              if (problem) {
                throw new Error(`Recorded subagent session cannot be resumed (${problem}). Retry with a fresh Relay subagent.`)
              }
              return dispatchAssignment(run, event, policy, meta)
            })()
          }
          return dispatchAssignment(run, event, policy)
        } else if (isWriterRole(event.input.agent) || event.input.agent === "relay-reviewer") {
          throw new Error("Relay roles require an approved /rfc")
        }
      }
      const job = children.get(event.sessionID)
      if (!job && isWriterRole(event.agent) && ["write", "edit", "patch"].includes(event.tool)) {
        throw new Error("No active Relay assignment")
      }
      if (job) guardWrite(job, event, directory, job.run.git.root)
    }))
    registrations.push(await ctx.tool.hook("execute.after", async event => {
      const run = sessions.get(event.sessionID)
      const child = children.get(event.sessionID)
      if (child && !child.review && !child.run.signal.aborted) {
        try { await save(ctx, child.run) } catch (error) { fail(child.run, error.message) }
      }
      if (run?.phase === "build" && event.tool === "question" && event.input.questions?.[0]?.header === "RFC blocked") {
        const blocked = blockerDecision(event)
        const reason = event.input.questions[0].question || blocked?.reason || "User decision required"
        if (blocked?.action === "revise") {
          run.needsRevision = true
          try {
            await startActiveRevision(run, {
              request: blocked.reason || "Revise the approved RFC for the blocker",
              reason: blocked.reason, required: true,
            })
          } catch (error) {
            await fail(run, error.message)
          }
        } else {
          if (blocked?.planChange) run.needsRevision = true
          await fail(run, reason)
        }
        return
      }
      if (run?.phase === "plan" && event.tool === "question") {
        run.choice = decision(event)
        if (run.choice?.answer === "Cancel") {
          if (run.revision) await pauseRevision(run, `Revision cancelled. Plan edition ${run.edition ?? 1} kept.`)
          else await close(run, "RFC cancelled")
        }
      }
      if (event.tool !== "subagent") return
      const key = callKey(event)
      const job = pending.get(key)
      if (!job) return
      pending.delete(key)
      const id = event.result?.output?.sessionID
      if (job.run !== run || run.signal.aborted) {
        if (id) await ctx.session.interrupt({ sessionID: id, resume: false })
        return
      }
      const expected = job.resume?.sessionID
      if (expected && id !== expected) {
        run.active.delete(job)
        try {
          if (id) await ctx.session.interrupt({ sessionID: id, resume: false })
        } finally {
          failedAssignment(run, job)
        }
        return
      }
      if (!id) {
        run.active.delete(job)
        if (event.status === "error") failedAssignment(run, job)
      } else {
        delete job.resume
        children.set(id, job)
      }
    }))

    function failedAssignment(run, job) {
      if (run.signal.aborted || unloading) return
      if (run.retries >= 3) {
        fail(run, `${job.step}: three automatic retries made no progress.`)
        return
      }
      run.retries = (run.retries ?? 0) + 1
      run.failures[job.step] = { agent: job.agent, files: [...job.files] }
      run.failedChild = `${job.step} ${job.agent} failed. Inspect partial work and retry with a fresh session.`
      track(save(ctx, run).catch(error => fail(run, error.message)))
    }

    function settle(id, success, failed = false) {
      const job = children.get(id)
      if (!job) return
      if (job.review) job.review.inspected = success
      if (success) {
        delete job.run.failures[job.step]
        job.run.failedChild = undefined
        job.run.retries = 0
      }
      job.run.active.delete(job)
      children.delete(id)
      if (failed) failedAssignment(job.run, job)
    }
    function buildAuthorized(run, generation) {
      return !unloading && !run.signal.aborted && !run.terminal &&
        run.phase === "build" && sessions.get(run.sessionID) === run &&
        (run.buildGeneration ?? 0) === generation
    }
    function retry(run, cause, retryAfterMs = 0) {
      if (unloading || run.signal.aborted || run.timer || run.busy || run.active.size || run.background) return
      if (!run.failedChild) {
        if (run.retries >= 3) return fail(run, `${cause} Three automatic retries made no progress.`)
        run.retries = (run.retries ?? 0) + 1
      }
      const generation = run.buildGeneration ?? 0
      const timer = setTimeout(() => {
        if (run.timer !== timer) return
        run.timer = undefined
        if (!buildAuthorized(run, generation) || run.busy || run.active.size || run.background) return
        track((async () => {
          try {
            await checkRecovery(run)
            if (!buildAuthorized(run, generation)) return
            const info = await ctx.session.get({ sessionID: run.sessionID })
            if (!buildAuthorized(run, generation) || busy(info)) return
            await save(ctx, run)
            if (!buildAuthorized(run, generation)) return
            await ctx.session.synthetic({ sessionID: run.sessionID, resume: true, description: "Relay · Continue RFC",
              text: `${cause} The approved RFC remains active. Continue the next approved action. If blocked, ask the RFC blocked question.` })
          } catch (error) {
            if (buildAuthorized(run, generation)) await fail(run, error.message)
          }
        })())
      }, Math.max(retryAfterMs, 1000 * 2 ** (run.retries - 1)))
      run.timer = timer
      timer.unref?.()
    }
    registrations.push(await ctx.session.hook("experimental.idle", ({ sessionID, background }) => {
      // session.wait can return while a background shell is still running.
      const owner = sessions.get(sessionID) ?? children.get(sessionID)
      if (owner) owner.background = background.some(job => job.kind !== "subagent" && job.sessionID === sessionID)
      if (background.length) return
      settle(sessionID, true)
      const run = sessions.get(sessionID)
      if (run?.phase === "build") {
        const result = retry(run, run.failedChild ?? "Build returned before finish.")
        run.failedChild = undefined
        return result
      }
    }))

    const events = ctx.event.subscribe({ signal: abort.signal, types: [
      "session.agent.selected", "session.execution.succeeded", "session.execution.failed",
      "session.execution.interrupted", "session.deleted", "session.moved",
    ] })
    async function observe() {
      for await (const { type, data } of events) {
        const { sessionID } = data
        const move = moves.get(sessionID)
        const run = move?.run ?? sessions.get(sessionID)
        const stop = move?.fail ?? fail
        if (type === "session.execution.interrupted" && run && !move) {
          if ((run.ignoreInterrupts ?? 0) > 0) {
            run.ignoreInterrupts--
            continue
          }
          if (data.reason === "superseded" && run.phase === "plan" && run.revision) continue
        }
        if (run?.quiescing && type !== "session.deleted" && type !== "session.moved") continue
        if (type !== "session.execution.succeeded" && type !== "session.agent.selected") {
          settle(sessionID, false, type === "session.execution.failed")
        }
        if (type === "session.deleted") {
          if (move) stop(run, `RFC interrupted: ${type}`)
          else if (run) track(close(run))
          stopped.delete(sessionID)
          lateTargets.delete(sessionID)
          continue
        }
        if (type === "session.moved") {
          const key = destination(data.projectID, data.location.directory)
          const targets = lateTargets.get(sessionID)
          if (targets?.delete(key)) {
            if (!targets.size) lateTargets.delete(sessionID)
            // A source prompt may already have lifted the original stop. Only
            // a new prompt at the destination can authorize ordinary tools.
            stopped.set(sessionID, { prompts: new Set(), location: key })
            track(ctx.session.interrupt({ sessionID, resume: false }).finally(() => ctx.session.synthetic({
              sessionID, resume: false, description: "Relay stopped",
              text: `OpenCode applied a move after Relay stopped. Check the directory before continuing.\nWorktree: ${data.location.directory}`,
            })))
          }
          if (run?.tree && (move ? move.sent && key === move.key : key === here)) {
            move?.confirm()
            continue
          }
          // fail installs the shared guard before awaiting cleanup. Interrupt
          // once, even during a stop report: the destination may have no Relay.
          if (run) stop(run, `RFC interrupted: ${type}`)
          const guard = stopped.get(sessionID)
          if (guard?.location && guard.location !== key) {
            guard.location = undefined
            track(ctx.session.interrupt({ sessionID, resume: false }))
          }
          continue
        }
        if (!run) continue
        if (type === "session.execution.failed" && run.phase === "build") {
          const error = data.error
          if (error?.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
            fail(run, `Build request rejected (${error.status}). Check permissions and provider settings.`)
          } else retry(run, "Build execution failed.", error?.retryAfterMs)
          continue
        }
        if (type === "session.execution.succeeded") {
          // Keep consuming interrupts and moves while native operations await.
          if (run.phase === "plan" && run.choice) {
            if (run.revision) void handoffRevision(run).catch(error => fail(run, error.message))
            else void handoff(run).catch(error => fail(run, error.message))
          } else if (run.phase === "relocating") {
            run.phase = "switching"
            void transfer(run, run.plan, run.relocate).catch(error => fail(run, error.message))
          }
          continue
        }
        if (type === "session.agent.selected") {
          const expected = ["plan", "checking", "revising"].includes(run.phase) ? "plan" : "build"
          if (data.agent === expected) continue
        }
        stop(run, `RFC interrupted: ${type}`)
      }
    }
    const observer = observe().catch(error => {
      if (!abort.signal.aborted) console.warn("Relay event subscription stopped:", error.message)
    })
    registrations.push(await ctx.command.transform(editor => editor.add({
      name: "rfc", description: "Plan a change, or use status, resume, revise or cancel in this checkout", execute: command,
    })))
    receivers.set(here, receive)
    await Promise.all(claim(location).map(recover))
    for (const move of moves.values()) if (move.key === here) move.ready.resolve()
    if (config.ignored.length) console.warn(`Relay ignores legacy settings: ${config.ignored.join(", ")}`)
    return async () => {
      unloading = true
      if (receivers.get(here) === receive) receivers.delete(here)
      await Promise.all([...sessions.values()].map(suspend))
      abort.abort()
      await observer
      await Promise.all(cleanups)
      await Promise.all(registrations.map(item => item.dispose()))
    }
  },
}
