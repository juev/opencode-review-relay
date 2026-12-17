import { parseConfig } from "./config.js"
import { beginGit } from "./git.js"
import { claim, continuation, park, restore, sameModel } from "./reload.js"
import { guardWrite, registerRoles, reserve, skills } from "./roles.js"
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
    action: { type: "string", enum: ["start", "review", "commit", "finish", "stop"] },
    files: { type: "array", items: { type: "string" }, description: "Exact changed paths for a step; omit for integration" },
    message: { type: "string", description: "Commit message for commit or finish" },
    reason: { type: "string", description: "Required for stop: what prevents the next approved action?" },
    localOnly: { type: "boolean", description: "For finish: set true when the user wants only a local result" },
  },
  required: ["action"], additionalProperties: false,
}

const busy = info => info.time.busy > (info.time.idle ?? 0)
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
  return { sessionID, controller, signal: controller.signal, phase: "starting",
    prompts: new Set(), active: new Set(), attempts: new Map(), owners: new Map() }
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
      for (const [key, job] of pending) if (run.active.has(job)) pending.delete(key)
      const active = [...children].filter(([, job]) => job.run === run)
      await Promise.allSettled(active.map(([sessionID]) => ctx.session.interrupt({ sessionID, resume: false })))
      for (const [id] of active) children.delete(id)
      const root = run.git?.root ?? run.reservedRoot
      if (activeRoots.get(root) === run) activeRoots.delete(root)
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
      const text = run.signal.reason.message + (run.created ? `\nWorktree: ${run.created}` : "")
      await ctx.session.synthetic({ sessionID, resume: false, description: "Relay stopped", text })
        .catch(() => console.warn("Relay stopped:", text))
    }

    async function start({ sessionID, prompt, delivery }) {
      if (unloading) throw new Error("Relay is reloading")
      if (sessions.has(sessionID) || moves.has(sessionID)) throw new Error("An RFC is already active in this session")
      const run = newRun(sessionID)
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
        throw new Error("The session changed during approval. Start a fresh /rfc.")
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
      run.signal.throwIfAborted()
      run.phase = "switching"
      await ctx.session.switchAgent({ sessionID, agent: "build" })
      if (!intent) return resume(run, plan)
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

    async function resume(run, plan) {
      const { sessionID } = run
      if (run.tree) await verifyWorktree(ctx, run)
      const build = await checkSession(run, "build")
      run.plan = plan
      run.limits = { maxParallel: config.maxParallel, maxFixRounds: config.maxFixRounds }
      run.selected = config.orchestrator
      if (config.orchestrator) {
        // A session that uses the default model may have no explicit selection.
        run.previousModel = build.model ?? run.planningModel
        run.modelChange = ctx.session.switchModel({ sessionID, model: config.orchestrator })
        await run.modelChange
        await checkSession(run, "build")
      }
      run.signal.throwIfAborted()
      run.phase = "build"
      await ctx.session.synthetic({
        sessionID, resume: true, description: "Relay · Approved RFC",
        text: `The user approved this RFC. Orchestrate its implementation now.\n\n${plan}`,
      })
    }

    function receive(run, plan) {
      sessions.set(run.sessionID, run)
      return resume(run, plan).catch(error => fail(run, error.message))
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
          activeRoots.set(root, run)
        }
        await restore(ctx, ticket, run)
        await checkRecovery(run, ticket.updated)
        for (const key of ["maxParallel", "maxFixRounds"]) run.limits[key] = Math.min(run.limits[key], config[key])
        run.phase = "build"
        run.recovering = true
        await ctx.session.synthetic({
          sessionID, resume: true, description: "Relay · Resume RFC", text: continuation(run),
        })
      } catch (error) {
        await fail(run, error.message)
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
        await Promise.all(active.map(async ([sessionID]) => {
          await ctx.session.interrupt({ sessionID, resume: false })
          await ctx.session.wait({ sessionID })
          settle(sessionID, false)
        }))
        const updated = await checkRecovery(run)
        await park(ctx, location, run, activeRoots, updated)
        sessions.delete(run.sessionID)
        run.controller.abort(new Error("Relay reloaded"))
      } catch (error) {
        await fail(run, error.message)
      }
    }

    async function gitAction({ action, files, message, reason, localOnly }, call) {
      const { sessionID, agent } = call
      const run = sessions.get(sessionID)
      if (agent !== "build" || call.codemode || run?.phase !== "build") throw new Error("No approved RFC")
      if (unloading) throw new Error("Relay is reloading")
      if (run.busy || run.active.size) throw new Error("Wait for all active Relay work to finish")
      if (run.recovering && !["start", "stop"].includes(action)) throw new Error("Verify recovery with relay_git start")
      const done = Promise.withResolvers()
      run.busy = done.promise
      try {
        if (action === "stop") {
          if (typeof reason !== "string" || !reason.trim()) {
            throw new Error("stop requires a reason. The RFC is still active. Continue checks and review unless blocked.")
          }
          const content = `Stopped. Reason: ${reason.trim()}\nWorktree: ${run.git?.root ?? run.created ?? directory}`
          await close(run, content)
          return { content }
        }
        run.call = call
        if (action === "start" && !run.git) {
          if (run.recovering) await checkRecovery(run)
          const git = await beginGit(directory, async args => {
            await ctx.permission.assert({
              sessionID, agent, action: "shell", resources: [`git ${args.join(" ")}`],
              source: { type: "tool", messageID: run.call.messageID, id: run.call.id },
            })
            if (sessions.get(sessionID) !== run || run.call.signal.aborted) throw new Error("RFC interrupted")
          }, run.saved)
          if (run.tree && !run.saved) {
            await verifyWorktree(ctx, run)
            const info = await ctx.session.get({ sessionID })
            if (destination(info.projectID, info.location.directory) !== here || git.root !== directory) {
              throw new Error("The session left the approved worktree")
            }
          }
          if (run.recovering) await checkRecovery(run)
          run.signal.throwIfAborted()
          if (activeRoots.has(git.root) && activeRoots.get(git.root) !== run) {
            throw new Error("Another RFC is running in this checkout")
          }
          activeRoots.set(git.root, run)
          run.git = git
          run.recovering = false
          run.saved = undefined
          run.retry = undefined
        }
        if (!run.git) throw new Error("Call start before dispatch")
        if (action === "start") return { content: `Root: ${run.git.root}\nExisting edits: ${JSON.stringify(run.git.initial)}` }
        if (action === "review") {
          run.review = undefined
          const step = files ? run.owners.get(files[0]) : "final"
          if (!step || files?.some(file => run.owners.get(file) !== step)) {
            throw new Error("Review only paths assigned to one step")
          }
          run.review = await run.git.review(files)
          run.review.step = step
          return { content: "Diff prepared. Launch relay-reviewer with the acceptance criteria." }
        }
        if (!run.review?.inspected || (action === "commit") !== Boolean(run.review.files)) {
          throw new Error("Complete the corresponding independent review first")
        }
        const commit = await run.git.record(run.review, message)
        for (const [file, owner] of run.owners) if (owner === run.review.step) run.owners.delete(file)
        run.review = undefined
        if (action !== "finish") return { content: `commit: ${commit}` }
        run.signal.throwIfAborted()
        await close(run)
        call.signal.throwIfAborted()
        const next = localOnly
          ? "Keep this commit local. Report the result and checks without pushing or publishing."
          : "Continue delivery as Build under the project rules and the user's instructions. Honor any local-only request. RFC approval alone does not authorize pushing or publishing."
        return { content: `finish: ${commit}\nRelay finished. ${next}` }
      } catch (error) {
        if (action === "start") await fail(run, error.message)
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
      name: "relay_git", description: "Manage reviewed steps in the approved RFC. Use only as its orchestrator.",
      input: gitInput, options: { codemode: false }, execute: gitAction,
    })))
    registrations.push(await ctx.session.hook("prompt", async ({ sessionID, messageID }) => {
      const move = moves.get(sessionID)
      const run = move?.run ?? sessions.get(sessionID)
      const turn = stopped.get(sessionID) ?? run
      turn?.prompts.add(messageID)
      if (run?.phase === "checking" || run?.phase === "switching") {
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
      if (!executing) delete input.tools.relay_git
      if (input.agent === "plan" && run?.phase === "plan") {
        run.planningModel = input.model
        input.system.push({ type: "text", text: skills["relay-grill-me"].content })
      } else if (executing) {
        input.system.push({ type: "text", text: `${skills["relay-orchestrator"].content}
At most ${run.limits.maxParallel} concurrent children. Up to ${run.limits.maxFixRounds} repairs per step and separately for Final.` })
      } else if (input.agent === "relay-reviewer") {
        const info = await ctx.session.get({ sessionID: input.sessionID })
        const review = sessions.get(info.parentID)?.review
        if (review) attachReviewDiff(input.messages, review.diff)
      }
    }))

    registrations.push(await ctx.tool.hook("execute.before", event => {
      if (stopped.has(event.sessionID) || lateTargets.get(event.sessionID)?.has(here)) {
        throw new Error("Relay stopped. Report the failure without further tools.")
      }
      const run = sessions.get(event.sessionID)
      if (unloading && (run || children.has(event.sessionID))) throw new Error("Relay is reloading")
      if (run?.phase === "restoring" || (run?.recovering && event.tool !== "relay_git")) {
        throw new Error("Verify recovery with relay_git start")
      }
      if (moves.has(event.sessionID) || run?.phase === "switching") throw new Error("RFC handoff in progress")
      if (event.tool === "subagent") {
        if (run?.phase === "build") {
          pending.set(callKey(event), reserve(run, event.input, run.limits))
        } else if (event.input.agent?.startsWith("relay-") && event.input.agent.slice(6) in config.profiles) {
          throw new Error("Relay roles require an approved /rfc")
        }
      }
      const job = children.get(event.sessionID)
      if (!job && ["relay-worker", "relay-fixer"].includes(event.agent) && ["write", "edit", "patch"].includes(event.tool)) {
        throw new Error("No active Relay assignment")
      }
      if (job) guardWrite(job, event, directory, job.run.git.root)
    }))
    registrations.push(await ctx.tool.hook("execute.after", async event => {
      const run = sessions.get(event.sessionID)
      if (run?.phase === "plan" && event.tool === "question") {
        run.choice = decision(event)
        if (run.choice?.answer === "Cancel") await close(run, "RFC cancelled")
      }
      if (run?.phase !== "build" || event.tool !== "subagent") return
      const key = callKey(event)
      const job = pending.get(key)
      if (!job) return
      pending.delete(key)
      const id = event.result?.output?.sessionID
      if (!id) run.active.delete(job)
      else {
        job.run = run
        children.set(id, job)
      }
    }))

    function settle(id, success) {
      const job = children.get(id)
      if (!job) return
      if (job.review) job.review.inspected = success
      job.run.active.delete(job)
      children.delete(id)
    }
    registrations.push(await ctx.session.hook("experimental.idle", ({ sessionID, background }) => {
      // session.wait can return while a background shell is still running.
      const owner = sessions.get(sessionID) ?? children.get(sessionID)
      if (owner) owner.background = background.some(job => job.kind !== "subagent" && job.sessionID === sessionID)
      if (!background.length) settle(sessionID, true)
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
        if (type !== "session.execution.succeeded" && type !== "session.agent.selected") settle(sessionID, false)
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
        if (type === "session.execution.succeeded") {
          // Keep consuming interrupts and moves while native operations await.
          if (run.phase === "plan" && run.choice) {
            void handoff(run).catch(error => fail(run, error.message))
          }
          continue
        }
        if (type === "session.agent.selected") {
          const expected = ["plan", "checking"].includes(run.phase) ? "plan" : "build"
          if (data.agent === expected) continue
        }
        stop(run, `RFC interrupted: ${type}`)
      }
    }
    const observer = observe().catch(error => {
      if (!abort.signal.aborted) console.warn("Relay event subscription stopped:", error.message)
    })
    registrations.push(await ctx.command.transform(editor => editor.add({
      name: "rfc", description: "Plan, review and implement a change with native subagents", execute: start,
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
