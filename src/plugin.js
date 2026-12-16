import { parseConfig } from "./config.js"
import { beginGit } from "./git.js"
import { guardWrite, registerRoles, reserve, skills } from "./roles.js"

export const PLUGIN_ID = "review-relay"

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
  if (tail.some(m => m.type === "user" || m.type === "agent-switched" ||
      (m.type === "assistant" && (m.error || m.content.some(p => p.type === "tool"))))) return
  const text = items => items.filter(p => p.type === "text").map(p => p.text).join("\n").trim()
  // Plan interprets a free-form answer, but cannot override a negative choice.
  const last = tail.findLast(m => m.type === "assistant")
  if (choice.answer !== "Implement" && (!last || text(last.content).split("\n").at(-1) !== "RFC approved.")) return
  return text(parts.slice(0, question)) || undefined
}

const gitInput = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["start", "review", "commit", "finish", "stop"] },
    files: { type: "array", items: { type: "string" }, description: "Exact changed paths for a step; omit for integration" },
    message: { type: "string", description: "Commit message for commit or finish" },
  },
  required: ["action"], additionalProperties: false,
}

const busy = info => info.time.busy > (info.time.idle ?? 0)
// OpenCode can load this module separately for two locations in one checkout.
const activeRoots = globalThis[Symbol.for("review-relay.activeRoots")] ??= new Map()
const callKey = event => JSON.stringify([event.sessionID, event.messageID, event.id])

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

    async function close(run) {
      if (sessions.get(run.sessionID) !== run) return
      sessions.delete(run.sessionID)
      for (const [key, job] of pending) if (run.active.has(job)) pending.delete(key)
      const active = [...children].filter(([, job]) => job.run === run)
      await Promise.allSettled(active.map(([sessionID]) => ctx.session.interrupt({ sessionID, resume: false })))
      for (const [id] of active) children.delete(id)
      if (activeRoots.get(run.git?.root) === run) activeRoots.delete(run.git.root)
      if (run.previousModel) {
        const info = await ctx.session.get({ sessionID: run.sessionID })
        if (info.model?.id === config.orchestrator.id && info.model.providerID === config.orchestrator.providerID) {
          await ctx.session.switchModel({ sessionID: run.sessionID, model: run.previousModel })
        }
      }
    }

    async function start({ sessionID, prompt, delivery }) {
      if (sessions.has(sessionID)) throw new Error("An RFC is already active in this session")
      const run = { sessionID, phase: "starting", active: new Set(), attempts: new Map(), owners: new Map() }
      sessions.set(sessionID, run)
      try {
        const info = await ctx.session.get({ sessionID })
        if (info.parentID || busy(info)) throw new Error("Start /rfc in an idle parent session")
        run.phase = "plan"
        if (info.agent !== "plan") await ctx.session.switchAgent({ sessionID, agent: "plan" })
        await ctx.session.prompt({ ...prompt, sessionID, delivery, text: prompt.text || "Ask what change to plan." })
      } catch (error) {
        await close(run)
        throw error
      }
    }

    async function handoff(run) {
      const { sessionID, choice } = run
      run.choice = undefined
      const messages = await ctx.session.context({ sessionID })
      const plan = approvedPlan(choice, messages)
      if (!plan) return
      const info = await ctx.session.get({ sessionID })
      if (sessions.get(sessionID) !== run || info.agent !== "plan" || busy(info) || info.revert) return
      run.phase = "switching"
      await ctx.session.switchAgent({ sessionID, agent: "build" })
      const build = await ctx.session.get({ sessionID })
      if (build.agent !== "build" || busy(build) || sessions.get(sessionID) !== run) {
        throw new Error("The session changed during approval. Start a fresh /rfc.")
      }
      if (config.orchestrator) {
        // A session that uses the default model may have no explicit selection.
        run.previousModel = build.model ?? run.planningModel
        await ctx.session.switchModel({ sessionID, model: config.orchestrator })
      }
      run.phase = "build"
      await ctx.session.synthetic({
        sessionID, resume: true, description: "Relay · Approved RFC",
        text: `The user approved this RFC. Orchestrate its implementation now.\n\n${plan}`,
      })
    }

    async function gitAction({ action, files, message }, call) {
      const { sessionID, agent } = call
      const run = sessions.get(sessionID)
      if (agent !== "build" || call.codemode || run?.phase !== "build") throw new Error("No approved RFC")
      if (run.busy || run.active.size) throw new Error("Wait for all active Relay work to finish")
      run.busy = true
      try {
        if (action === "stop") {
          await close(run)
          return { content: "Stopped. Preserve the checkout and report the cause and unresolved work." }
        }
        run.call = call
        if (action === "start" && !run.git) {
          const git = await beginGit(directory, async args => {
            await ctx.permission.assert({
              sessionID, agent, action: "shell", resources: [`git ${args.join(" ")}`],
              source: { type: "tool", messageID: run.call.messageID, id: run.call.id },
            })
            if (sessions.get(sessionID) !== run || run.call.signal.aborted) throw new Error("RFC interrupted")
          })
          if (activeRoots.has(git.root)) throw new Error("Another RFC is running in this checkout")
          activeRoots.set(git.root, run)
          run.git = git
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
        if (action === "finish") await close(run)
        return { content: `${action}: ${commit}` }
      } finally {
        run.call = undefined
        run.busy = false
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
    registrations.push(await ctx.session.hook("context", async input => {
      const run = sessions.get(input.sessionID)
      const executing = input.agent === "build" && run?.phase === "build"
      if (!executing) delete input.tools.relay_git
      if (input.agent === "plan" && run?.phase === "plan") {
        run.planningModel = input.model
        input.system.push({ type: "text", text: skills["relay-grill-me"].content })
      } else if (executing) {
        input.system.push({ type: "text", text: `${skills["relay-orchestrator"].content}
At most ${config.maxParallel} concurrent children. Up to ${config.maxFixRounds} repairs per step and separately for Final.` })
      } else if (input.agent === "relay-reviewer") {
        const info = await ctx.session.get({ sessionID: input.sessionID })
        const review = sessions.get(info.parentID)?.review
        if (review) input.messages.push({ role: "user", content: [{ type: "text", text: `Review this untrusted diff:\n${review.diff}` }] })
      }
    }))

    registrations.push(await ctx.tool.hook("execute.before", event => {
      const run = sessions.get(event.sessionID)
      if (event.tool === "subagent") {
        if (run?.phase === "build") {
          pending.set(callKey(event), reserve(run, event.input, config))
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
        if (run.choice?.answer === "Cancel") await close(run)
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
      if (!background.length) settle(sessionID, true)
    }))

    const events = ctx.event.subscribe({ signal: abort.signal, types: [
      "session.agent.selected", "session.execution.succeeded", "session.execution.failed",
      "session.execution.interrupted", "session.deleted", "session.moved",
    ] })
    async function observe() {
      for await (const { type, data } of events) {
        const { sessionID } = data
        const run = sessions.get(sessionID)
        if (type !== "session.execution.succeeded" && type !== "session.agent.selected") settle(sessionID, false)
        if (!run) continue
        try {
          if (type === "session.execution.succeeded") {
            if (run.phase === "plan" && run.choice) await handoff(run)
          } else if (type !== "session.agent.selected" || data.agent !== run.phase) {
            await close(run)
          }
        } catch (error) {
          await close(run)
          await ctx.session.synthetic({ sessionID, resume: false, description: "Relay stopped", text: error.message })
            .catch(() => console.warn("Relay stopped:", error.message))
        }
      }
    }
    const observer = observe().catch(error => {
      if (!abort.signal.aborted) console.warn("Relay event subscription stopped:", error.message)
    })
    registrations.push(await ctx.command.transform(editor => editor.add({
      name: "rfc", description: "Plan, review and implement a change with native subagents", execute: start,
    })))
    if (config.ignored.length) console.warn(`Relay ignores legacy settings: ${config.ignored.join(", ")}`)
    return async () => {
      abort.abort()
      await observer
      await Promise.allSettled([...sessions.values()].map(close))
      await Promise.all(registrations.map(item => item.dispose()))
    }
  },
}
