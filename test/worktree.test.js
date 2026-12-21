import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { definition } from "../src/plugin.js"
import { digest, lockCheckout } from "../src/reload.js"
import { worktreeIntent } from "../src/worktree.js"

const branch = "macos/chat-corrections"
const directive = `Relay worktree: \`${branch}\` from \`main\``
const plan = `${directive}\n\n## Plan\nCorrect chat`
const listExample = `- \`\`\`text\n  example\n  \`\`\`\n\n\`\`\`\n${directive}\n\`\`\``
const nestedExample = "<details>\n<summary>Checkout</summary>\n```text\nRelay&nbsp;worktree: `fix/chat` from `origin/main`\n```\n</details>"

test("only a standalone directive on the first nonblank line selects a branch and starting ref", () => {
  assert.equal(worktreeIntent("## Plan\nUse this checkout."), undefined)
  assert.equal(worktreeIntent("Explain the Relay worktree feature."), undefined)
  assert.equal(worktreeIntent("Explain the **Relay worktree** feature."), undefined)
  assert.equal(worktreeIntent("## Research &amp; development\n\nUse this checkout."), undefined)
  assert.equal(worktreeIntent("## Plan\n\nRemove `debug` from `config`."), undefined)
  assert.equal(worktreeIntent("## Plan\n\nImport: `parse` from `config`"), undefined)
  assert.equal(worktreeIntent("## Plan\n\n```sh\ngit worktree list\n```"), undefined)
  assert.equal(worktreeIntent("<details>\n<summary>Checks</summary>\nRun tests.\n</details>"), undefined)
  assert.equal(worktreeIntent(nestedExample.replace("Relay&nbsp;worktree", "Import")), undefined)
  assert.deepEqual(worktreeIntent(plan), { branch, base: "main" })
  assert.deepEqual(worktreeIntent(directive), { branch, base: "main" })
  assert.deepEqual(worktreeIntent(`\r\n \t\r\n${directive.replace("main", "origin/main")}\r\n \t\r\nVerify`),
    { branch, base: "origin/main" })
  for (const invalid of [
    `## Plan\n\n${directive}`, `${directive}\nVerify`, `${directive}\n---`, `${directive} `, listExample,
    `${plan}\n${directive}`, `${plan}\nRelay worktree: broken`, `> ${directive}`, `    ${directive}`,
    "**Relay worktree**: `feature` from `main`", "> `Relay` **worktree**: `feature` from `main`",
    "“Relay worktree” feature from main", "- __Relay__ _worktree_ = feature from main",
    `${plan}\nUse **Relay** **worktree**: other from main`,
    `\`\`\`\n${directive}\n\`\`\``, `<!--\n${directive}\n-->`, "Relay worktree: feature",
    "Relay worktree: `../feature` from `main`", "Relay worktree: `-C` from `main`",
    "Relay worktree: `a` from `--help`", "Relay worktree: `a` from `main~2`", "Relay worktree: `a` from `main; run`",
    "Relay worktree: __feature/chat__ from `main`", "Relay worktree: `feature/chat` from __main__",
    "Relay worktree: ``feature/chat`` from `main`", "Relay worktree: `feature/chat` from `main",
    directive.replace("Relay ", "Relay&#x20;"), directive.replace("R", "&#82;"),
    directive.replace("worktree:", "work&#116;ree&colon;"),
    directive.replace("Relay ", "[Relay](https://example.org) "), directive.replace("Relay ", "Relay\n"),
    `${plan}\n${directive.replace("Relay ", "Relay&nbsp;")}`,
    `${plan}\n${directive.replace("Relay", "Re\u2060lay")}`,
    `${plan}\n\n${nestedExample}`,
    "````md\n```text\n[Relay](README.md)&#32;worktree: `fix/chat` from `main`\n```\n````",
    "``Relay&nbsp;worktree: `fix/chat` from `main` ``",
  ]) assert.throws(() => worktreeIntent(invalid), /Relay worktree/, invalid)
})

for (const fence of ["```", "~~~"]) {
  test(`a directive inside or after a ${fence} example cannot authorize a worktree`, () => {
    const example = `${fence}markdown\n`
    for (const line of [fence, `  ${fence}${fence[0]} \t`, `${fence}text`, `    ${fence}`, "~~~", "```"]) {
      assert.throws(() => worktreeIntent(`${example}${line}\n${directive}\n\n${fence}`), /Relay worktree/)
    }
    assert.throws(() => worktreeIntent(`${fence[0]}${example}${fence}\n${directive}`), /Relay worktree/)
  })
}

// Each location loads a separate Relay instance. Only the OpenCode calls are
// simulated: Git sees real, disposable repositories and linked checkouts.
async function fixture(t, options = {}) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "relay-worktree-")))
  const canonical = join(tmp, "source")
  const linked = join(tmp, "linked")
  const directory = options.linked ? join(linked, "nested") : canonical
  const target = join(tmp, "created")
  const git = (...args) => execFileSync("git", args, { cwd: tmp, encoding: "utf8" }).trimEnd()
  const commit = (root, message) => git("-C", root, "commit", "-qm", message, "--allow-empty")
  git("init", "-q", "-b", "main", canonical)
  git("-C", canonical, "config", "user.name", "Relay")
  git("-C", canonical, "config", "user.email", "relay@example.invalid")
  git("-C", canonical, "config", "commit.gpgsign", "false")
  commit(canonical, "base")
  const instances = []
  t.after(async () => {
    for (const instance of instances) await instance.dispose()
    rmSync(tmp, { recursive: true })
  })
  if (options.linked) {
    git("-C", canonical, "worktree", "add", "-q", "-b", "topic", linked)
    commit(linked, "topic only")
    mkdirSync(directory)
  }
  const sessionID = tmp
  const projectID = `project:${tmp}`
  const model = { providerID: "test", id: "original" }
  const sessions = new Map()
  function state(id) {
    if (!sessions.has(id)) sessions.set(id, {
      info: { id, projectID, location: { directory }, agent: "build", model, time: { updated: 1 } }, messages: [],
    })
    return sessions.get(id)
  }
  const { info, messages } = state(sessionID)
  const notifications = []
  const storage = new Map()
  const interrupts = []
  const created = []
  const prompts = []
  let planAnswers = 0
  let blockCalls = 0
  const moved = Promise.withResolvers()
  const notified = Promise.withResolvers()
  const emit = (type, data) => {
    for (const instance of instances) instance.events?.enqueue({ type, data: { sessionID, ...data } })
  }
  const session = {
    async get({ sessionID }) {
      await options.beforeGet?.(sessionID)
      if (options.getError) throw options.getError
      return state(sessionID).info
    },
    async context({ sessionID }) { return state(sessionID).messages },
    async prompt(input) { prompts.push(input); await options.prompts?.(input) },
    async wait(input) { await options.wait?.(input) },
    async interrupt(input) {
      interrupts.push(input)
      const error = options.interruptError?.(input)
      if (error) throw error
      if (options.interruptResult?.(input) === false) return { interrupted: false }
      const emitInterrupt = reason => emit("session.execution.interrupted", {
        sessionID: input.sessionID, ...(reason !== undefined ? { reason } : {}),
      })
      if (options.deferInterrupt?.(input, emitInterrupt)) return { interrupted: true }
      emitInterrupt(options.interruptReason)
      return { interrupted: true }
    },
    async switchModel(input) { state(input.sessionID).info.model = input.model },
    async switchAgent({ sessionID, agent }) {
      state(sessionID).info.agent = agent
      emit("session.agent.selected", { sessionID, agent })
    },
    async move(input, request) {
      if (options.rejectMove) throw new Error("move rejected")
      if (options.move) return options.move(input, request, applyMove)
      applyMove(input)
    },
  }
  function applyMove(input) {
    const { info } = state(input.sessionID)
    info.location = { directory: input.directory }
    emit("session.moved", { sessionID: input.sessionID, projectID, location: info.location })
    moved.resolve(input)
  }
  const worktree = {
    async create(input) {
      created.push(input)
      git("-C", input.from ?? canonical, "worktree", "add", "-q", "--detach", target, input.branch)
      return { directory: target }
    },
  }
  const permission = { async assert() {} }
  async function load(path) {
    const hooks = {}
    const hook = async (name, callback) => {
      hooks[name] = callback
      return { dispose() {} }
    }
    const transform = async fn => {
      fn({ add(item) { hooks[item.name] = item.execute } })
      return { dispose() {} }
    }
    const noop = async () => ({ dispose() {} })
    const instance = {}
    const dispose = await definition.setup({
      location: { directory: path, project: { id: projectID } },
      storage: {
        async get(key) { return storage.get(key) },
        async set(key, value) { storage.set(key, value) },
        async remove(key) { storage.delete(key) },
      },
      options: { maxFixRounds: options.maxFixRounds,
        roles: { orchestrator: { provider: "test", model: "custom", variant: "high" }, ...(options.roles ?? {}) } },
      command: { transform }, skill: { transform: noop }, agent: { transform: noop },
      session: { ...session, hook, async synthetic(input) {
        notifications.push({ ...input, path })
        options.notify?.(notifications.at(-1))
        notified.resolve(notifications.at(-1))
      } },
      event: { subscribe({ signal }) {
        return new ReadableStream({ start(controller) {
          instance.events = controller
          signal.addEventListener("abort", () => {
            instance.events = undefined
            controller.close()
          })
        } })
      } },
      tool: { hook, transform }, permission, worktree, plugin: options.plugin,
    })
    let unloading
    instance.dispose = () => unloading ??= dispose()
    instances.push(instance)
    const call = { agent: "build", sessionID, signal: new AbortController().signal }
    return {
      hooks, dispose: instance.dispose,
      async control(text, id = sessionID) {
        const before = notifications.length
        await hooks.rfc({ sessionID: id, prompt: { text } })
        return notifications.slice(before).find(item => item.sessionID === id)
      },
      async pause(question = "User decision required") {
        await hooks["execute.after"]({ ...call, tool: "question", input: { questions: [{ header: "RFC blocked", question }] } })
      },
      git: (action, input) => hooks.relay_git({ action, ...input }, call),
      async child(agent, step, file, running = false, prompt, settings = {}) {
        const id = settings.id ?? settings.sessionID ?? `${agent}-${step}`
        if (!settings.sessionID) {
          const childInfo = state(id).info
          const parentInfo = state(sessionID).info
          childInfo.id = id
          childInfo.parentID = sessionID
          childInfo.agent = agent
          childInfo.projectID = projectID
          childInfo.location = { ...parentInfo.location }
          childInfo.model = parentInfo.model
          childInfo.revert = false
          childInfo.time = { updated: 1 }
        }
        const input = { agent, description: settings.description ?? `${step}: task`,
          prompt: prompt ?? `Write: ${file}`, ...(settings.sessionID ? { sessionID: settings.sessionID } : {}) }
        const event = { ...call, tool: "subagent", id, input }
        await hooks["execute.before"](event)
        if (settings.failed) {
          await hooks["execute.after"]({ ...event, status: "error", error: { message: "failed" } })
          return
        }
        const result = settings.resultID ?? id
        await hooks["execute.after"]({ ...event, result: { output: { sessionID: result } } })
        if (!running) await hooks["experimental.idle"]({ sessionID: result, background: [] })
      },
      before: (tool, input = {}) => hooks["execute.before"]({ ...call, tool, input }),
      async context(agent = "build") {
        const input = { ...call, agent, tools: { relay_git: {}, question: {}, subagent: {} }, system: [] }
        await hooks.context(input)
        return input
      },
      async answerPlan(text, settings = {}) {
        const id = settings.id ?? sessionID
        const number = ++planAnswers
        const messageID = settings.messageID ?? `plan-answer-${number}`
        const questionId = settings.questionId ?? `ask-${number}`
        const answer = settings.answer ?? "Implement"
        const question = { header: "RFC approval", options: ["Implement", "Discuss", "Cancel"].map(label => ({ label })) }
        const output = { answers: [[answer]] }
        const { messages } = state(id)
        if (!settings.keepMessage) {
          messages.push({ type: "assistant", id: messageID, agent: "plan", content: [
            { type: "text", text },
            { type: "tool", name: "question", id: questionId, state: { status: "completed", metadata: output } },
          ] })
        }
        await hooks["execute.after"]({ sessionID: id, agent: "plan", messageID, tool: "question",
          id: questionId, input: { questions: [settings.question ?? question] }, status: "completed", result: { output } })
        if (answer !== "Implement" && settings.ack) {
          messages.push({ type: "assistant", content: [{ type: "text", text: settings.ack }] })
        }
        emit("session.execution.succeeded", { sessionID: id })
        await setImmediate()
      },
      async block(question, answer, settings = {}) {
        const id = settings.id ?? sessionID
        const callId = settings.callId ?? `block-${++blockCalls}`
        const event = {
          sessionID: id, agent: settings.agent ?? "build", codemode: settings.codemode ?? false,
          tool: "question", id: callId,
          input: { questions: [{
            header: "RFC blocked", question, multiple: settings.multiple ?? false,
            options: (settings.options ?? ["Revise", "Pause"]).map(label => ({ label })),
          }] },
          status: settings.status ?? "completed",
          result: { output: { answers: [[answer]] } },
        }
        await hooks["execute.after"](event)
        await setImmediate()
      },
    }
  }
  const source = await load(directory)
  async function approve(text = plan, answer = "Implement", id = sessionID) {
    const { messages } = state(id)
    await source.hooks.rfc({ sessionID: id, prompt: { text: "Fix chat" } })
    const question = { header: "RFC approval", options: ["Implement", "Discuss", "Cancel"].map(label => ({ label })) }
    const output = { answers: [[answer]] }
    messages.push({ type: "assistant", id: "plan", agent: "plan", content: [
      { type: "text", text },
      { type: "tool", name: "question", id: "ask", state: { status: "completed", metadata: output } },
    ] })
    await source.hooks["execute.after"]({ sessionID: id, agent: "plan", messageID: "plan", tool: "question",
      id: "ask", input: { questions: [question] }, status: "completed", result: { output } })
    if (answer !== "Implement") messages.push({ type: "assistant", content: [{ type: "text", text: "RFC approved." }] })
    emit("session.execution.succeeded", { sessionID: id })
  }
  return { source, target, directory, load, approve, info, state, emit, model, created, worktree, permission, messages, storage,
    notifications, interrupts, prompts, move: session.move, moved: moved.promise, notified: notified.promise,
    sessionID, projectID, git }
}

test("Build can fetch and select the agreed branch on resume before dispatch", async t => {
  const f = await fixture(t)
  const git = (...args) => f.git("-C", f.directory, ...args)
  git("remote", "add", "origin", f.directory)
  await f.approve("## Plan\nUse branch ticket from origin/main")
  await f.notified
  await f.source.git("start")
  await f.source.pause()
  await f.source.control("resume")
  await f.source.git("start")
  await assert.rejects(f.source.git("fetch", { remote: "--all" }), /configured/)
  await f.source.git("fetch")
  await assert.rejects(f.source.git("branch", { branch: "-f" }), /literal/)
  await f.source.git("branch", { branch: "ticket", base: "origin/main" })
  await f.source.pause()
  await f.source.control("resume")
  await f.source.git("start")
  const state = JSON.parse((await f.source.git("status")).content)
  assert.equal(state.branch, "ticket")
  assert.equal(state.head, git("rev-parse", "origin/main"))
  await f.source.child("relay-worker", "S1", "output")
  await assert.rejects(f.source.git("worktree", { branch: "late" }), /before the first/)
})

test("an explicit worktree action moves the approved Build only after its turn ends", async t => {
  const resumed = Promise.withResolvers()
  const f = await fixture(t, { notify(item) {
    if (item.path === f.target) resumed.resolve(item)
  } })
  const target = await f.load(f.target)
  await f.approve("## Plan\nUse a new worktree on ticket from main")
  await f.notified
  await f.source.git("start")
  await f.source.git("worktree", { branch: "ticket", base: "main" })
  assert.equal(f.created.length, 0)
  assert.deepEqual((await f.source.context()).tools, {})
  f.emit("session.execution.succeeded")
  assert.equal((await resumed.promise).path, f.target)
  await target.git("start")
  assert.equal(f.git("-C", f.target, "branch", "--show-current"), "ticket")
  assert.equal(f.git("-C", f.directory, "branch", "--show-current"), "main")
  assert.equal(f.storage.size, 1)
  await assert.rejects(f.source.git("start"), /No approved/)
})

test("parallel writers serialize scoped staging; fixer can unstage but cannot commit", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nGenerate outputs")
  await f.notified
  await f.source.git("start")
  const hooks = f.source.hooks
  const call = (step, agent = "relay-worker") => ({ sessionID: `${agent}-${step}`, agent, signal: new AbortController().signal })
  const stage = (step, file) => hooks.relay_git({ action: "stage", files: [file] }, call(step))
  for (const step of ["S1", "S2"]) {
    await f.source.child("relay-worker", step, step, true)
    writeFileSync(join(f.directory, step), step)
  }
  await assert.rejects(stage("S1", "S2"), /Write scope/)
  await Promise.all([stage("S1", "S1"), stage("S2", "S2")])
  assert.equal(f.git("-C", f.directory, "diff", "--cached", "--name-only"), "S1\nS2")
  for (const step of ["S1", "S2"]) await hooks["experimental.idle"]({ ...call(step), background: [] })
  await assert.rejects(stage("S1", "S1"), /No approved/)
  await f.source.child("relay-fixer", "S1", "S1", true)
  const fixer = call("S1", "relay-fixer")
  for (const action of ["branch", "worktree", "fetch", "commit", "finish", "review", "status"]) {
    await assert.rejects(hooks.relay_git({ action }, fixer), /Writers/)
  }
  await hooks.relay_git({ action: "unstage", files: ["S1"] }, fixer)
  await hooks["experimental.idle"]({ ...fixer, background: [] })
  assert.equal(f.git("-C", f.directory, "diff", "--cached", "--name-only"), "S2")
  await f.source.git("stage", { files: ["S1"] })
  await assert.rejects(f.source.git("commit", { message: "skip" }), /independent review/)
})

test("direct commands preserve pending edits and only the original session can resume", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output")
  writeFileSync(join(f.directory, "output"), "partial")
  f.emit("session.execution.interrupted")
  await setImmediate()
  await f.source.dispose()
  assert.equal(JSON.parse([...f.storage.values()][0]).version, 1)
  const next = await f.load(f.directory)
  const status = await next.control("status")
  assert.equal(status.resume, false)
  assert.match(status.text, /Paused:.*interrupted/)
  assert.match(status.text, /Pending: output/)
  assert.match(status.text, /Plan edition: 1/)
  assert.match(status.text, new RegExp(`Original session: ${f.sessionID}`))
  assert.doesNotMatch(status.text, /cancel and repeat|start over/i)
  const conflict = await next.control("Fix something else")
  assert.equal(conflict.resume, false)
  assert.match(conflict.text, /\/rfc revise/)
  assert.match(conflict.text, /Original session/)
  const denied = await next.control("resume", "new")
  assert.equal(denied.resume, false)
  assert.match(denied.text, /original RFC session/)
  await assert.rejects(next.git("start"), /No approved/)
  await Promise.all([next.control("resume"), next.control("resume")])
  const resumed = f.notifications.filter(n => n.description === "Relay · Resume RFC")
  assert.equal(resumed.length, 1)
  assert.equal(resumed[0].sessionID, f.sessionID)
  assert.ok(resumed[0].text.includes("output"))
  await next.hooks.relay_git({ action: "start" }, { agent: "build", sessionID: resumed[0].sessionID, signal: new AbortController().signal })
  assert.match((await next.control("resume")).text, /already running/)
  assert.equal(f.storage.size, 1)
  assert.match((await next.control("cancel")).text, /RFC cancelled/)
  assert.equal(f.storage.size, 0)
  assert.match((await next.control("resume")).text, /No unfinished/)
  assert.equal(f.git("-C", f.directory, "status", "--porcelain"), "?? output")
})

test("a delayed cancel command cannot remove a replacement run or its lock", async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let delay = false
  const f = await fixture(t, { beforeGet(id) {
    if (delay && id === f.sessionID) {
      delay = false
      entered.resolve()
      return release.promise
    }
  } })
  await f.approve("## Plan\nFirst")
  await f.notified
  delay = true
  const stale = f.source.control("cancel")
  await entered.promise
  assert.throws(() => lockCheckout(f.directory), /claim checkout/)
  await f.source.control("cancel")
  await f.approve("## Plan\nSecond", "Implement", "second")
  await setImmediate()
  release.resolve()
  await stale
  assert.match(f.notifications.at(-1).text, /RFC changed/)
  assert.equal(f.storage.size, 1)
  assert.ok([...f.storage.values()][0].includes("Second"))
  assert.throws(() => lockCheckout(f.directory), /claim checkout/)
  await f.source.control("cancel", "second")
  assert.equal(f.storage.size, 0)
})

test("an unreadable checkpoint reports the error in chat and only cancel clears it", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nFirst")
  await f.notified
  await f.source.pause()
  f.storage.set([...f.storage.keys()][0], "{}")
  assert.match((await f.source.control("resume")).text, /Unreadable/)
  assert.match((await f.source.control("status")).text, /Unreadable/)
  assert.equal(f.storage.size, 1)
  await f.source.control("cancel")
  assert.equal(f.storage.size, 0)
  await assert.rejects(f.source.git("start"), /No approved/)
})

test("a child admitted after cancellation is interrupted and cannot restore the checkpoint", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  const event = { sessionID: f.sessionID, tool: "subagent", id: "launch", agent: "build",
    input: { agent: "relay-worker", description: "S1: write", prompt: "Write: output" } }
  await f.source.hooks["execute.before"](event)
  await f.source.control("cancel")
  await f.source.hooks["execute.after"]({ ...event, result: { output: { sessionID: "late" } } })
  assert.deepEqual(f.interrupts.at(-1), { sessionID: "late", resume: false })
  assert.equal(f.storage.size, 0)
})

test("a failed worker can retry without consuming repairs and a failed reviewer cannot authorize a commit", async t => {
  const f = await fixture(t, { maxFixRounds: 0 })
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output", true)
  f.emit("session.execution.failed", { sessionID: "relay-worker-S1" })
  await setImmediate()
  await f.source.child("relay-worker", "S1", "output")
  writeFileSync(join(f.directory, "output"), "fixed")
  await f.source.git("review", { files: ["output"] })
  await f.source.child("relay-reviewer", "S1", undefined, true)
  f.emit("session.execution.failed", { sessionID: "relay-reviewer-S1" })
  await setImmediate()
  await assert.rejects(f.source.git("commit", { message: "S1" }), /independent review/)
  await f.source.child("relay-reviewer", "S1")
  await f.source.control("cancel")
})

test("transient provider failures back off; a manual interrupt cancels a queued retry", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nWrite output")
  await f.notified
  t.mock.timers.enable({ apis: ["setTimeout"] })
  f.emit("session.execution.failed", { error: { status: 429, retryAfterMs: 2000 } })
  await setImmediate()
  t.mock.timers.tick(1999)
  await setImmediate()
  assert.equal(f.notifications.length, 1)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(f.notifications.at(-1).description, "Relay · Continue RFC")
  f.emit("session.execution.failed", { error: { status: 503 } })
  f.emit("session.execution.interrupted")
  await setImmediate()
  t.mock.timers.tick(30000)
  await setImmediate()
  assert.equal(f.notifications.at(-1).description, "Relay paused")
  assert.equal(f.notifications.length, 3)
})

test("reload in a worktree keeps the step chain, expires review and drains a concurrent finish", async t => {
  const f = await fixture(t)
  const first = await f.load(f.target)
  await f.approve()
  await f.notified
  const git = (...args) => f.git("-C", f.target, ...args)
  const base = git("rev-parse", "HEAD")
  await first.git("start")
  for (const step of ["S1", "S2", "S3", "S4", "S5"]) {
    await first.child("relay-worker", step, step)
    writeFileSync(join(f.target, step), step)
    await first.git("review", { files: [step] })
    await first.child("relay-reviewer", step)
    await first.git("commit", { message: step })
  }
  const tip = git("rev-parse", "HEAD")
  await first.git("review")
  await first.child("relay-reviewer", "Final")
  await first.dispose()
  assert.equal(f.storage.size, 1)
  const next = await f.load(f.target)
  assert.equal(f.storage.size, 1)
  assert.equal(f.created.length, 1)
  assert.equal(f.notifications.length, 2)
  assert.ok(f.notifications[1].text.includes(tip))
  assert.ok(f.notifications[1].text.endsWith(plan))
  assert.deepEqual(Object.keys((await next.context()).tools), ["relay_git"])
  await assert.rejects(first.git("finish"), /No approved/)
  await assert.rejects(next.git("finish"), /Verify recovery/)
  await next.git("start")
  await assert.rejects(next.git("finish"), /independent review/)
  await next.git("review")
  await next.child("relay-reviewer", "Final")
  const finish = next.git("finish", { message: "All", localOnly: true })
  await next.dispose()
  assert.match((await finish).content, /Keep this commit local/)
  assert.equal(f.storage.size, 0)
  assert.deepEqual(f.info.model, f.model)
  assert.equal(git("rev-parse", "HEAD^"), base)
  assert.equal(git("diff", tip, "HEAD"), "")
  const last = await f.load(f.target)
  await assert.rejects(last.git("start"), /No approved/)
  assert.equal(f.notifications.length, 2)
})

test("reload waits for the writer and retains pending ownership, repair limits and initial paths", async t => {
  const waiting = Promise.withResolvers()
  const done = Promise.withResolvers()
  const f = await fixture(t, { maxFixRounds: 0, wait(input) { waiting.resolve(input); return done.promise } })
  await f.approve("## Plan\nWrite output")
  await f.notified
  writeFileSync(join(f.directory, "personal"), "user")
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output", true)
  const unloading = f.source.dispose()
  assert.deepEqual(await waiting.promise, { sessionID: "relay-worker-S1" })
  assert.deepEqual(f.interrupts, [{ sessionID: "relay-worker-S1", resume: false }])
  assert.equal(f.storage.size, 1)
  writeFileSync(join(f.directory, "output"), "partial")
  done.resolve()
  await unloading
  const next = await f.load(f.directory)
  assert.throws(() => next.before("shell"), /Verify recovery/)
  assert.match((await next.git("start")).content, /Existing edits: \["personal"\]/)
  await assert.rejects(next.child("relay-worker", "S2", "personal"), /Existing user/)
  await assert.rejects(next.child("relay-worker", "S2", "output"), /Concurrent write/)
  await next.git("review", { files: ["output"] })
  await assert.rejects(next.child("relay-fixer", "S1", "output"), /Repair limit/)
  assert.match(f.notifications.at(-1).text, /Repair limit/)
  await next.dispose()
  const last = await f.load(f.directory)
  await assert.rejects(last.git("start"), /No approved/)
})

test("reload cannot claim a saved plan twice or revive a cancelled recovery", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.dispose()
  const saved = [...f.storage]
  const [a, b] = await Promise.all([f.load(f.directory), f.load(f.directory)])
  assert.equal(f.notifications.filter(n => n.description === "Relay · Resume RFC").length, 1)
  f.emit("session.execution.interrupted")
  await setImmediate()
  for (const instance of [a, b]) await assert.rejects(instance.git("start"), /No approved/)
  for (const [key, value] of saved) f.storage.set(key, value)
  const last = await f.load(f.directory)
  await assert.rejects(last.git("start"), /No approved/)
  assert.deepEqual(f.info.model, f.model)
  assert.equal(f.notifications.at(-1).resume, false)
})

test("reload expires an unclaimed handoff at five minutes without reawakening Build", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await f.source.dispose()
  t.mock.timers.tick(299_999)
  await setImmediate()
  assert.equal(f.notifications.length, 1)
  assert.notDeepEqual(f.info.model, f.model)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(f.storage.size, 1)
  assert.deepEqual(f.info.model, f.model)
  assert.match(f.notifications.at(-1).text, /within 5 minutes/)
  assert.equal(f.notifications.at(-1).resume, false)
  const next = await f.load(f.directory)
  await assert.rejects(next.git("start"), /No approved/)
})

test("reload stops when a writer is idle with an outstanding shell", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output", true)
  const sessionID = "relay-worker-S1"
  await f.source.hooks["experimental.idle"]({ sessionID, background: [{ kind: "shell", sessionID }] })
  await f.source.dispose()
  assert.equal(f.storage.size, 1)
  assert.match(f.notifications.at(-1).text, /background work/)
  const next = await f.load(f.directory)
  await assert.rejects(next.git("start"), /No approved/)
})

for (const change of ["external commit", "branch", "assigned file", "unassigned file", "session", "turn", "checkpoint"]) {
  test(`reload refuses a changed ${change} without rewriting Git`, async t => {
    const f = await fixture(t)
    await f.approve("## Plan\nWrite output")
    await f.notified
    await f.source.git("start")
    await f.source.child("relay-worker", "S1", "output")
    writeFileSync(join(f.directory, "output"), "partial")
    await f.source.dispose()
    const git = (...args) => f.git("-C", f.directory, ...args)
    if (change === "external commit") git("-c", "user.name=Relay", "-c", "user.email=relay@example.invalid",
      "commit", "--no-gpg-sign", "-qm", "external", "--allow-empty")
    if (change === "branch") git("switch", "-qc", "other")
    if (change === "assigned file") writeFileSync(join(f.directory, "output"), "different")
    if (change === "unassigned file") writeFileSync(join(f.directory, "user"), "unrelated")
    if (change === "session") f.info.agent = "plan"
    if (change === "turn") f.info.time.updated++
    if (change === "checkpoint") f.storage.set([...f.storage.keys()][0], "{}")
    const head = git("rev-parse", "HEAD")
    const status = git("status", "--porcelain")
    const next = await f.load(f.directory)
    await assert.rejects(next.git("start"), /changed|Cannot isolate|No approved/)
    assert.equal(f.notifications.at(-1).resume, false)
    assert.deepEqual((await next.context()).tools, {})
    assert.equal(git("rev-parse", "HEAD"), head)
    assert.equal(git("status", "--porcelain"), status)
    assert.equal(f.storage.size, 1)
  })
}

async function reloadedWorker(t, options = {}) {
  const f = await fixture(t, options)
  await f.approve(options.plan ?? "## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output", true)
  writeFileSync(join(f.directory, "output"), "partial\n")
  await f.source.dispose()
  const next = await f.load(f.directory)
  await next.git("start")
  return { f, next }
}

test("reload resumes a stopped worker in the same native child and keeps ownership", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output", true)
  writeFileSync(join(f.directory, "output"), "partial\n")
  await f.source.dispose()
  const saved = stored(f)
  assert.equal(saved.raw.version, 1)
  assert.deepEqual(saved.body.failures.s1.resume, {
    runID: saved.body.id, edition: 1, parentID: f.sessionID, sessionID: "relay-worker-S1",
    step: "s1", agent: "relay-worker", model: f.state("relay-worker-S1").info.model, time: { updated: 1 },
    files: ["output"], location: JSON.stringify([f.projectID, f.directory]),
  })
  const next = await f.load(f.directory)
  const live = f.notifications.at(-1)
  assert.equal(live.description, "Relay · Resume RFC")
  assert.equal(live.resume, true)
  assert.match(live.text, /Authorized resumable writer sessions/)
  assert.ok(live.text.includes('"sessionID":"relay-worker-S1"'))
  await assert.rejects(next.child("relay-worker", "S1", "output", false, undefined,
    { sessionID: "relay-worker-S1" }), /Verify recovery/)
  await next.git("start")
  await next.child("relay-worker", "S1", "output", true, undefined, { sessionID: "relay-worker-S1" })
  assert.equal(stored(f).body.failures.s1, undefined)
  assert.deepEqual(stored(f).body.owners, [["output", "s1"]])
  const childCall = { sessionID: "relay-worker-S1", agent: "relay-worker" }
  await next.hooks["execute.before"]({ ...childCall, tool: "write", input: { path: "output" } })
  assert.throws(() => next.hooks["execute.before"]({ ...childCall, tool: "write", input: { path: "other" } }), /outside/)
  await next.hooks["experimental.idle"]({ sessionID: "relay-worker-S1", background: [] })
  assert.equal(Object.fromEntries(stored(f).body.attempts).s1, 0)
  await assert.rejects(next.child("relay-worker", "S1", "output", false, undefined,
    { sessionID: "relay-worker-S1" }), /not authorized|fresh/i)
  await next.control("cancel")
})

test("reload can resume a fixer just before five minutes without spending another repair round", async t => {
  const f = await fixture(t, { maxFixRounds: 1 })
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output")
  await f.source.child("relay-fixer", "S1", "output", true)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await f.source.dispose()
  assert.equal(Object.fromEntries(stored(f).body.attempts).s1, 1)
  assert.equal(stored(f).body.failures.s1.resume.sessionID, "relay-fixer-S1")
  t.mock.timers.tick(299_999)
  await setImmediate()
  const next = await f.load(f.directory)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(f.notifications.at(-1).description, "Relay · Resume RFC")
  assert.ok(f.notifications.at(-1).text.includes('"sessionID":"relay-fixer-S1"'))
  await next.git("start")
  await next.child("relay-fixer", "S1", "output", true, undefined, { sessionID: "relay-fixer-S1" })
  assert.equal(Object.fromEntries(stored(f).body.attempts).s1, 1)
  await next.hooks["experimental.idle"]({ sessionID: "relay-fixer-S1", background: [] })
  assert.equal(Object.fromEntries(stored(f).body.attempts).s1, 1)
  await assert.rejects(next.child("relay-fixer", "S1", "output"), /Repair limit/)
  await until(() => f.notifications.findLast(item => item.description === "Relay paused" && /Repair limit/.test(item.text)),
    "repair limit after resume")
  await next.control("cancel")
})

test("reload resumes a strong worker only for its recorded role and model", async t => {
  const roles = {
    worker: { provider: "test", model: "standard" },
    workerStrong: { provider: "test", model: "strong", variant: "high" },
  }
  const strongPlan = "## Execution plan\n\n### S1. Work\n\n**Worker model:** strong\n\n#### Context\nWrite output."
  const f = await fixture(t, { roles })
  await f.approve(strongPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker-strong", "S1", "output", true)
  f.state("relay-worker-strong-S1").info.model = { providerID: "test", id: "strong", variant: "high" }
  writeFileSync(join(f.directory, "output"), "partial\n")
  await f.source.dispose()
  const next = await f.load(f.directory)
  assert.ok(f.notifications.at(-1).text.includes('"sessionID":"relay-worker-strong-S1"'))
  await next.git("start")
  await assert.rejects(next.child("relay-worker", "S1", "output", false, undefined,
    { sessionID: "relay-worker-strong-S1" }), /strong|approved model|not authorized/i)
  await next.child("relay-worker-strong", "S1", "output", true, undefined,
    { sessionID: "relay-worker-strong-S1" })
  await next.hooks["experimental.idle"]({ sessionID: "relay-worker-strong-S1", background: [] })
  await next.control("cancel")
})

const resumeChecks = [
  ["missing child", f => { f.state("relay-worker-S1").info.id = "missing-session" }],
  ["different parent", f => { f.state("relay-worker-S1").info.parentID = "other-parent" }],
  ["different role", f => { f.state("relay-worker-S1").info.agent = "relay-fixer" }],
  ["changed model", f => { f.state("relay-worker-S1").info.model = { providerID: "test", id: "different" } }],
  ["moved checkout", f => {
    f.state("relay-worker-S1").info.location = { ...f.state("relay-worker-S1").info.location, directory: f.target }
  }],
  ["changed workspace", f => {
    f.state("relay-worker-S1").info.location = { ...f.state("relay-worker-S1").info.location, workspaceID: "other" }
  }],
  ["busy child", f => { f.state("relay-worker-S1").info.time = { updated: 1, busy: 2, idle: 1 } }],
  ["changed idle child", f => { f.state("relay-worker-S1").info.time = { updated: 2 } }],
  ["reverted child", f => { f.state("relay-worker-S1").info.revert = true }],
  ["different ID", (f, next) => next.child("relay-worker", "S1", "output", false, undefined, { sessionID: "other-session" })],
  ["different agent", (f, next) => next.child("relay-fixer", "S1", "output", false, undefined,
    { sessionID: "relay-worker-S1" })],
  ["different step", (f, next) => next.child("relay-worker", "S2", "output", false, undefined,
    { sessionID: "relay-worker-S1" })],
  ["different paths", (f, next) => next.child("relay-worker", "S1", "other", false, undefined,
    { sessionID: "relay-worker-S1" })],
  ["extra paths", (f, next) => next.child("relay-worker", "S1", "output", false,
    "Write: output\nWrite: other", { sessionID: "relay-worker-S1" })],
]

for (const [name, change] of resumeChecks) {
  test(`a recorded child is rejected for ${name} and falls back to a fresh writer`, async t => {
    const { f, next } = await reloadedWorker(t)
    const result = change(f, next)
    if (result) await assert.rejects(result, /not authorized|cannot be resumed|fresh|recorded/i)
    else await assert.rejects(next.child("relay-worker", "S1", "output", false, undefined,
      { sessionID: "relay-worker-S1" }), /not authorized|cannot be resumed|fresh|recorded/i)
    await next.child("relay-worker", "S1", "output")
    assert.equal(Object.fromEntries(stored(f).body.attempts).s1, 0)
    assert.deepEqual(stored(f).body.owners, [["output", "s1"]])
    await next.control("cancel")
  })
}

test("a child that finished before reload receives no continuation or free repair", async t => {
  const { f, next } = await reloadedWorker(t, { maxFixRounds: 0, interruptResult: () => false })
  assert.equal(stored(f).body.failures.s1, undefined)
  assert.doesNotMatch(f.notifications.at(-1).text, /Authorized resumable writer sessions/)
  await assert.rejects(next.child("relay-worker", "S1", "output", false, undefined,
    { sessionID: "relay-worker-S1" }), /not authorized|fresh/i)
  await assert.rejects(next.child("relay-worker", "S1", "output"), /Repair limit/)
  assert.equal(Object.fromEntries(stored(f).body.attempts).s1, 0)
  assert.deepEqual(stored(f).body.owners, [["output", "s1"]])
  await next.control("cancel")
})

test("explicit /rfc resume from an expired reload checkpoint reuses the recorded child", async t => {
  const f = await fixture(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output", true)
  writeFileSync(join(f.directory, "output"), "partial\n")
  await f.source.dispose()
  assert.equal(stored(f).body.failures.s1.resume.sessionID, "relay-worker-S1")
  t.mock.timers.tick(300_000)
  await setImmediate()
  await setImmediate()
  const next = await f.load(f.directory)
  const live = await next.control("resume")
  assert.equal(live.description, "Relay · Resume RFC")
  assert.equal(live.resume, true)
  assert.match(live.text, /Authorized resumable writer sessions/)
  assert.ok(live.text.includes('"sessionID":"relay-worker-S1"'))
  await next.git("start")
  await next.child("relay-worker", "S1", "output", true, undefined, { sessionID: "relay-worker-S1" })
  assert.equal(stored(f).body.failures.s1, undefined)
  assert.deepEqual(stored(f).body.owners, [["output", "s1"]])
  await next.hooks["experimental.idle"]({ sessionID: "relay-worker-S1", background: [] })
  assert.equal(Object.fromEntries(stored(f).body.attempts).s1, 0)
  await next.control("cancel")
})

test("a duplicate or mismatched resumed launch cannot gain authority", async t => {
  const { f, next } = await reloadedWorker(t)
  const input = { agent: "relay-worker", description: "S1: task", prompt: "Write: output", sessionID: "relay-worker-S1" }
  const event = id => ({ sessionID: f.sessionID, messageID: "duplicate", id, agent: "build",
    signal: new AbortController().signal, tool: "subagent", input })
  const first = next.hooks["execute.before"](event("dup-1"))
  const second = next.hooks["execute.before"](event("dup-2"))
  const rejected = assert.rejects(second, /not authorized|Wait for the current step/)
  await first
  await rejected
  await next.hooks["execute.after"]({ ...event("dup-1"), result: { output: { sessionID: "relay-worker-S1" } } })
  const childCall = { sessionID: "relay-worker-S1", agent: "relay-worker" }
  await next.hooks["execute.before"]({ ...childCall, tool: "write", input: { path: "output" } })
  assert.throws(() => next.hooks["execute.before"]({ ...childCall, tool: "write", input: { path: "other" } }), /outside/)
  await next.hooks["experimental.idle"]({ sessionID: "relay-worker-S1", background: [] })
  await next.control("cancel")
})

for (const [name, settings, interrupt] of [
  ["failed launch", { failed: true }, undefined],
  ["wrong returned session", { resultID: "wrong-child" }, "wrong-child"],
]) {
  test(`a ${name} for a recorded child cannot gain authority`, async t => {
    const { f, next } = await reloadedWorker(t)
    await next.child("relay-worker", "S1", "output", true, undefined,
      { sessionID: "relay-worker-S1", ...settings })
    await until(() => stored(f).body.failures.s1, "failed assignment saved")
    if (interrupt) {
      assert.ok(f.interrupts.some(item => item.sessionID === interrupt))
      assert.throws(() => next.hooks["execute.before"]({
        sessionID: interrupt, agent: "relay-worker", tool: "write", input: { path: "output" },
      }), /No active Relay assignment/)
    }
    assert.equal(stored(f).body.failures.s1.resume, undefined)
    await assert.rejects(next.child("relay-worker", "S1", "output", false, undefined,
      { sessionID: "relay-worker-S1" }), /not authorized|fresh/i)
    await next.child("relay-worker", "S1", "output")
    assert.equal(Object.fromEntries(stored(f).body.attempts).s1, 0)
    await next.control("cancel")
  })
}

test("a wrong returned session releases its reservation when interrupt fails", async t => {
  const f = await fixture(t, { interruptError: input =>
    input.sessionID === "wrong-child" ? new Error("Cannot stop wrong child") : undefined })
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output", true)
  writeFileSync(join(f.directory, "output"), "partial\n")
  await f.source.dispose()
  const next = await f.load(f.directory)
  await next.git("start")
  await assert.rejects(next.child("relay-worker", "S1", "output", true, undefined,
    { sessionID: "relay-worker-S1", resultID: "wrong-child" }), /Cannot stop wrong child/)
  await until(() => stored(f).body.failures.s1, "failed assignment saved")
  assert.equal(stored(f).body.failures.s1.resume, undefined)
  await next.child("relay-worker", "S1", "output")
  assert.equal(Object.fromEntries(stored(f).body.attempts).s1, 0)
  await next.control("cancel")
})

test("reviewers stay fresh across reload and a fresh verdict is still required", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output")
  writeFileSync(join(f.directory, "output"), "done\n")
  await f.source.git("review", { files: ["output"] })
  await f.source.child("relay-reviewer", "S1", undefined, true)
  await f.source.dispose()
  assert.deepEqual(stored(f).body.failures, {})
  const next = await f.load(f.directory)
  assert.doesNotMatch(f.notifications.at(-1).text, /Authorized resumable writer sessions/)
  await next.git("start")
  await assert.rejects(next.child("relay-reviewer", "S1", undefined, false, undefined,
    { sessionID: "relay-reviewer-S1" }), /fresh Relay subagent/)
  await assert.rejects(next.git("commit", { message: "S1" }), /independent review/)
  await next.git("review", { files: ["output"] })
  await next.child("relay-reviewer", "S1")
  await next.git("commit", { message: "S1" })
  await next.control("cancel")
})

test("old checkpoints and ordinary failed children do not authorize a recorded session", async t => {
  const f = await fixture(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output", true)
  await f.source.dispose()
  const body = stored(f).body
  assert.ok(body.failures.s1.resume)
  delete body.failures.s1.resume
  rewriteStored(f, body, 1)
  t.mock.timers.tick(300_000)
  await setImmediate()
  await setImmediate()
  const next = await f.load(f.directory)
  const live = await next.control("resume")
  assert.equal(live.description, "Relay · Resume RFC")
  assert.doesNotMatch(live.text, /Authorized resumable writer sessions/)
  await next.git("start")
  await assert.rejects(next.child("relay-worker", "S1", "output", false, undefined,
    { sessionID: "relay-worker-S1" }), /not authorized|fresh/i)
  await next.child("relay-worker", "S1", "output")
  await next.control("cancel")

  const g = await fixture(t)
  await g.approve("## Plan\nWrite output")
  await g.notified
  await g.source.git("start")
  await g.source.child("relay-worker", "S1", "output", true)
  g.emit("session.execution.failed", { sessionID: "relay-worker-S1" })
  await until(() => stored(g).body.failures.s1, "ordinary failed assignment")
  assert.equal(stored(g).body.failures.s1.resume, undefined)
  await g.source.dispose()
  const failedNext = await g.load(g.directory)
  assert.doesNotMatch(g.notifications.at(-1).text, /Authorized resumable writer sessions/)
  await failedNext.git("start")
  await assert.rejects(failedNext.child("relay-worker", "S1", "output", false, undefined,
    { sessionID: "relay-worker-S1" }), /not authorized|fresh/i)
  await failedNext.child("relay-worker", "S1", "output")
  await failedNext.control("cancel")
})

test("a plan revision cannot authorize a recorded child from the previous edition", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["output"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output", true)
  writeFileSync(join(f.directory, "output"), "partial\n")
  await f.source.dispose()
  const next = await f.load(f.directory)
  assert.match(f.notifications.at(-1).text, /Authorized resumable writer sessions/)
  await next.git("start")
  await next.control("revise Add second output")
  const revised = revisionPlan([revisionStep(1, { scope: ["output"] }), revisionStep(2, { scope: ["second"] })])
  await next.answerPlan(revisionProposal(revised, "- Added S2."), { messageID: "resume-edition" })
  const notice = await until(() => f.notifications.findLast(item => item.description === "Relay · Revised RFC"),
    "revised edition")
  assert.doesNotMatch(notice.text, /Authorized resumable writer sessions/)
  assert.equal(stored(f).body.edition, 2)
  await next.git("start")
  await assert.rejects(next.child("relay-worker", "S1", "output", false, undefined,
    { sessionID: "relay-worker-S1" }), /not authorized|fresh/i)
  await next.child("relay-worker", "S1", "output")
  assert.equal(Object.fromEntries(stored(f).body.attempts).s1, 0)
  await next.control("cancel")
})

test("move once, await target readiness, use only its checkout and restore the model on stop", async t => {
  const f = await fixture(t)
  writeFileSync(join(f.directory, "dirty"), "user edits")
  await f.approve()
  f.emit("session.execution.succeeded")
  assert.deepEqual(await f.moved, { sessionID: f.sessionID, directory: f.target })
  assert.deepEqual(f.created, [{ projectID: f.projectID, from: f.directory, branch: "main", name: "macos-chat-corrections" }])
  assert.deepEqual(f.notifications, [])
  const target = await f.load(f.target)
  const result = await f.notified
  assert.equal(result.resume, true)
  assert.equal(result.path, f.target)
  assert.ok(result.text.endsWith(plan))
  f.emit("session.moved", { projectID: f.projectID, location: f.info.location })
  f.emit("session.agent.selected", { agent: "build" })
  f.emit("session.execution.succeeded")
  await setImmediate()
  assert.equal(f.notifications.length, 1)
  assert.deepEqual(f.interrupts, [])
  assert.deepEqual(f.info.model, { providerID: "test", id: "custom", variant: "high" })
  await assert.rejects(f.source.git("start"), /No approved/)
  assert.equal((await target.git("start")).content, `Root: ${f.target}\nExisting edits: []`)
  assert.equal(f.git("-C", f.target, "branch", "--show-current"), branch)
  assert.equal(f.git("-C", f.directory, "branch", "--show-current"), "main")
  assert.equal(f.git("-C", f.directory, "status", "--porcelain"), "?? dirty")
  await target.pause("Missing prerequisite")
  assert.ok(f.notifications.at(-1).text.includes(f.target))
  assert.deepEqual(f.info.model, f.model)
  assert.throws(() => target.before("question"), /stopped/)
})

test("Build cannot stop an RFC; a blocker pauses it and preserves edits", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nCorrect chat")
  await f.notified
  await f.source.git("start")
  await assert.rejects(f.source.git("stop", { reason: "done" }), /Unknown Relay action/)
  await f.source.child("relay-worker", "S1", "output")
  writeFileSync(join(f.directory, "output"), "partial")
  const reason = "S1 needs a schema change outside the approved scope"
  await f.source.pause(reason)
  const { text: content } = f.notifications.at(-1)
  assert.ok(content.includes(reason))
  assert.ok(content.includes(f.directory))
  assert.equal(f.git("-C", f.directory, "status", "--porcelain"), "?? output")
  assert.deepEqual((await f.source.context()).tools, {})
})

test("stop preserves a manual variant change on the same orchestrator model", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nCorrect chat")
  await f.notified
  const selected = { providerID: "test", id: "custom", variant: "medium" }
  f.info.model = selected
  await f.source.control("cancel")
  assert.deepEqual(f.info.model, selected)
})

test("the approved Markdown code spans select literal Git refs including paired underscores", async t => {
  const f = await fixture(t)
  f.git("-C", f.directory, "branch", "__base__")
  await f.load(f.target)
  await f.approve("Relay worktree: `__feature/chat__` from `__base__`\n\n## Plan\nCorrect chat")
  const result = await f.notified
  assert.equal(result.resume, true, result.text)
  assert.equal(f.created[0].branch, "__base__")
  assert.equal(f.git("-C", f.target, "branch", "--show-current"), "__feature/chat__")
})

test("a session in a linked checkout subdirectory creates from its own HEAD, not canonical HEAD", async t => {
  const f = await fixture(t, { linked: true })
  const head = f.git("-C", f.directory, "rev-parse", "HEAD")
  assert.notEqual(head, f.git("-C", f.directory, "rev-parse", "main"))
  await f.load(f.target)
  await f.approve(plan.replace("`main`", "`HEAD`"))
  const result = await f.notified
  assert.equal(result.resume, true, result.text)
  assert.equal(f.created[0].from, f.git("-C", f.directory, "rev-parse", "--show-toplevel"))
  assert.equal(f.git("-C", f.target, "rev-parse", "HEAD"), head)
  assert.equal(f.git("-C", f.target, "branch", "--show-current"), branch)
})

test("an in-place free-text approval keeps the old workflow but stop blocks every tool until new user input", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nFix chat", "Yes, proceed")
  assert.equal((await f.notified).path, f.directory)
  assert.deepEqual(f.created, [])
  await f.source.control("cancel")
  f.emit("session.execution.succeeded")
  f.emit("session.agent.selected", { agent: "build" })
  await setImmediate()
  for (const tool of ["shell", "execute", "question", "subagent", "relay_git"]) {
    assert.throws(() => f.source.before(tool, { agent: "general" }), /stopped/)
  }
  const report = await f.source.context()
  assert.deepEqual(report.tools, {})
  assert.match(report.system[0].text, /final explanation/)
  await f.source.hooks.prompt({ sessionID: f.sessionID, messageID: "next" })
  assert.deepEqual((await f.source.context()).tools, {})
  f.messages.push({ type: "user", id: "next" })
  assert.deepEqual((await f.source.context()).tools, { question: {}, subagent: {} })
  f.source.before("subagent", { agent: "general" })
  assert.match(f.notifications.at(-1).description, /RFC cancelled\. Edits and commits preserved\./)
})

for (const timing of ["during Build", "while reporting stop"]) {
  test(`a manual move ${timing} interrupts the parent even without Relay at the destination`, async t => {
    const f = await fixture(t)
    const target = await f.load(f.target)
    await f.approve()
    assert.equal((await f.notified).resume, true)
    await target.context()
    if (timing === "while reporting stop") {
      await target.pause()
      assert.deepEqual((await target.context()).tools, {})
    }
    assert.deepEqual(f.interrupts, [])
    await f.move({ sessionID: f.sessionID, directory: join(f.directory, "..") })
    await setImmediate()
    assert.deepEqual(f.interrupts, [{ sessionID: f.sessionID, resume: false }])
    assert.deepEqual(f.info.model, f.model)
    assert.throws(() => target.before("subagent", { agent: "general" }), /stopped/)
    if (timing === "during Build") {
      assert.equal(f.notifications.length, 2)
      assert.equal(f.notifications[1].resume, false)
      assert.ok(f.notifications[1].text.startsWith(`RFC interrupted: session.moved\nWorktree: ${f.target}`))
    }
  })
}

for (const [before, after] of [[1, 0], [2, 0], [0, 2], [1, 1]]) {
  test(`first delivered input restores ordinary tools with ${before} queued before stop and ${after} after`, async t => {
    const f = await fixture(t)
    await f.approve("## Plan\nFix chat")
    await f.notified
    const prompt = messageID => f.source.hooks.prompt({ sessionID: f.sessionID, messageID, delivery: "queue" })
    await prompt("already-delivered")
    f.messages.push({ type: "user", id: "already-delivered" })
    assert.ok((await f.source.context()).tools.relay_git)
    for (let i = 0; i < before; i++) await prompt(`queued-${i}`)
    if (before > 1) assert.ok((await f.source.context()).tools.relay_git)
    await f.source.pause()
    for (let i = before; i < before + after; i++) await prompt(`queued-${i}`)
    f.messages.push({ type: "synthetic", id: "notice", text: "Ordinary Build" })
    assert.deepEqual((await f.source.context()).tools, {})
    assert.throws(() => f.source.before("question"), /stopped/)
    f.messages.push({ type: "user", id: "queued-0" })
    assert.deepEqual((await f.source.context()).tools, { question: {}, subagent: {} })
    f.source.before("subagent", { agent: "general" })
    await assert.rejects(f.source.git("start"), /No approved/)
    await f.move({ sessionID: f.sessionID, directory: join(f.directory, "..") })
    await setImmediate()
    assert.deepEqual(f.interrupts, [])
  })
}

for (const invalid of [
  `${plan}\n${directive}`, "**Relay worktree**: `feature` from `main`", listExample,
  `${nestedExample}\n\n## Plan\nCorrect chat. Verify with npm test.`,
  "Relay worktree: __feature/chat__ from main",
  directive.replace("Relay ", "Relay&#32;"), directive.replace("Relay ", "Relay&nbsp;"),
  directive.replace("Relay worktree:", "**[Relay](README.md) worktree:**"),
  directive.replace("Relay worktree:", "**Relay\nworktree:**"),
  directive.replace("Relay worktree:", "[Re**lay**](README.md) work&#116;ree&colon;"),
  directive.replace("Relay ", "Relay\u200B "), directive.replace("Relay ", "Relay&#8203; "),
  "```markdown\n**Relay** worktree: `feature/chat` from `origin/main`\n\n## Plan\nCorrect chat\n```",
  "~~~md\n**[Relay](README.md) worktree:** `feature/chat` from `main`\n~~~",
  "    Re**lay** work&#116;ree: `feature/chat` from `main`",
  "<details>\n<summary><strong>Relay</strong> worktree: <code>feature/chat</code> from <code>main</code></summary>\n\n## Plan\nCorrect chat.\n\n</details>",
  "<div><b>Re&#108;ay</b>&nbsp;worktree: <code>feature/chat</code> from <code>main</code></div>",
  `${plan}\n\n<details><summary><b>Relay</b> worktree: other from main</summary></details>`,
]) {
  test(`malformed intent never falls back to in-place execution: ${invalid.split("\n").at(-1)}`, async t => {
    const f = await fixture(t)
    await f.approve(invalid)
    assert.equal((await f.notified).resume, false)
    assert.equal(f.info.agent, "plan")
    assert.deepEqual(f.created, [])
    assert.throws(() => f.source.before("question"), /stopped/)
  })
}

test("cancel is terminal even with a late affirmative acknowledgment", async t => {
  const f = await fixture(t)
  await f.approve(plan, "Cancel")
  f.emit("session.execution.succeeded")
  await setImmediate()
  assert.deepEqual(f.notifications, [])
  assert.deepEqual(f.created, [])
  assert.throws(() => f.source.before("subagent", { agent: "general" }), /stopped/)
})

test("an existing branch is never reused, even if it points to the approved base", async t => {
  const f = await fixture(t)
  f.git("-C", f.directory, "branch", branch)
  await f.approve()
  assert.match((await f.notified).text, /already exists/)
  assert.deepEqual(f.created, [])
})

test("returning the main checkout from create cannot switch its branch", async t => {
  const f = await fixture(t)
  f.worktree.create = async () => ({ directory: f.directory })
  await f.approve()
  assert.match((await f.notified).text, /existing checkout/)
  assert.equal(f.git("-C", f.directory, "branch", "--show-current"), "main")
})

test("denied branch creation preserves the native checkout and reports its path", async t => {
  const f = await fixture(t)
  f.permission.assert = async ({ resources }) => {
    if (resources.includes(`git switch -c ${branch}`)) throw new Error("denied")
  }
  await f.approve()
  const result = await f.notified
  assert.equal(result.resume, false)
  assert.equal(result.text, `denied\nWorktree: ${f.target}`)
  assert.equal(f.git("-C", f.target, "branch", "--show-current"), "")
  assert.equal(f.info.location.directory, f.directory)
})

test("an interrupt delivered as worktree permission resolves prevents native creation", async t => {
  const f = await fixture(t)
  f.permission.assert = async ({ action }) => {
    if (action === "worktree_create") queueMicrotask(() => f.emit("session.execution.interrupted"))
  }
  await f.approve()
  assert.equal((await f.notified).resume, false)
  assert.deepEqual(f.created, [])
})

test("an interrupt during native creation revokes authority before create returns", async t => {
  const f = await fixture(t)
  const pending = Promise.withResolvers()
  const created = Promise.withResolvers()
  const create = f.worktree.create
  f.worktree.create = async input => {
    created.resolve(await create(input))
    return pending.promise
  }
  await f.approve()
  const result = await created.promise
  f.emit("session.execution.interrupted")
  await setImmediate()
  assert.throws(() => f.source.before("question"), /stopped/)
  pending.resolve(result)
  assert.equal((await f.notified).text, `RFC interrupted: session.execution.interrupted\nWorktree: ${f.target}`)
  assert.equal(f.git("-C", f.target, "branch", "--show-current"), "")
  assert.equal(f.info.location.directory, f.directory)
})

for (const event of ["session.execution.interrupted", "session.moved"]) {
  test(`${event} during a blocked create cannot delay another session's interrupt`, async t => {
    const f = await fixture(t)
    const creating = `${f.sessionID}:creating`
    const started = Promise.withResolvers()
    const pending = Promise.withResolvers()
    f.worktree.create = async () => {
      started.resolve()
      return pending.promise
    }
    await f.approve(plan, "Implement", creating)
    await started.promise
    await f.approve("## Plan\nFix chat")
    assert.equal((await f.notified).resume, true)
    try {
      f.emit(event, { sessionID: creating, projectID: f.projectID, location: { directory: f.target } })
      f.emit("session.execution.interrupted")
      await setImmediate()
      assert.throws(() => f.source.before("shell"), /stopped/)
      await assert.rejects(f.source.git("start"), /No approved/)
      assert.deepEqual(f.info.model, f.model)
      assert.equal(f.notifications[1].sessionID, f.sessionID)
      assert.equal(f.notifications[1].resume, false)
      const unloading = f.source.dispose()
      assert.equal(await Promise.race([unloading.then(() => "unloaded"), setImmediate("pending")]), "pending")
    } finally {
      pending.resolve({ directory: f.target })
    }
    await f.source.dispose()
    assert.equal(f.notifications.length, 3)
    assert.equal(f.notifications[2].sessionID, creating)
    assert.equal(f.notifications[2].text, `RFC interrupted: ${event}\nWorktree: ${f.target}`)
  })
}

test("a rejected move cannot hand the plan to an already loaded target", async t => {
  const f = await fixture(t, { rejectMove: true })
  const target = await f.load(f.target)
  await f.approve()
  assert.equal((await f.notified).text, `move rejected\nWorktree: ${f.target}`)
  assert.equal(f.info.location.directory, f.directory)
  await assert.rejects(target.git("start"), /No approved/)
})

test("a timeout loading Relay after a move aborts the request and a late receiver cannot resume", async t => {
  const loading = Promise.withResolvers()
  const f = await fixture(t, { plugin: { async list({ location }, { signal }) {
    loading.resolve({ location, signal })
  } } })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await f.approve()
  const { location, signal } = await loading.promise
  assert.deepEqual(location, { directory: f.target })
  assert.equal(f.info.location.directory, f.target)
  assert.equal(signal.aborted, false)
  t.mock.timers.tick(10001)
  assert.match((await f.notified).text, /Timed out/)
  assert.equal(signal.aborted, true)
  const target = await f.load(f.target)
  await setImmediate()
  await assert.rejects(target.git("start"), /No approved/)
  assert.throws(() => target.before("shell"), /stopped/)
  assert.equal(f.notifications.length, 1)
})

test("a cold target can activate only after move submission and a queued move must arrive before resume", async t => {
  const loading = Promise.withResolvers()
  const queued = Promise.withResolvers()
  const f = await fixture(t, {
    plugin: { async list({ location }) { loading.resolve(location) } },
    async move(input, request, apply) { queued.resolve(() => apply(input)) },
  })
  await f.approve()
  const deliver = await Promise.race([queued.promise, loading.promise])
  assert.equal(typeof deliver, "function", "target activation cannot be required before move submission")
  assert.deepEqual(await loading.promise, { directory: f.target })
  await f.load(f.target)
  await setImmediate()
  assert.deepEqual(f.notifications, [])
  deliver()
  assert.equal((await f.notified).resume, true)
  assert.equal(f.info.location.directory, f.target)
})

async function ordinaryBuild(f, instance, messageID) {
  await instance.hooks.prompt({ sessionID: f.sessionID, messageID })
  f.messages.push({ type: "user", id: messageID })
  assert.deepEqual((await instance.context()).tools, { question: {}, subagent: {} })
  instance.before("shell")
}

for (const reason of ["timeout", "session.execution.interrupted"]) {
  test(`a pending move is cancelled on ${reason} before ordinary Build resumes at source`, async t => {
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const f = await fixture(t, { async move(input, request, apply) {
      started.resolve()
      await release.promise
      request?.signal?.throwIfAborted()
      apply(input)
    } })
    await f.load(f.target)
    t.mock.timers.enable({ apis: ["setTimeout"] })
    await f.approve()
    await started.promise
    if (reason === "timeout") t.mock.timers.tick(10001)
    else f.emit(reason)
    assert.equal((await f.notified).resume, false)
    await ordinaryBuild(f, f.source, "source")
    release.resolve()
    await setImmediate()
    assert.equal(f.info.location.directory, f.directory)
    assert.deepEqual(f.interrupts, [])
    assert.equal(f.notifications.length, 1)
    f.source.before("shell")
  })
}

for (const reason of ["timeout", "read-back failure"]) {
  test(`an already queued move after ${reason} interrupts ordinary Build and blocks tools at target`, async t => {
    const queued = Promise.withResolvers()
    const options = { async move(input, request, apply) {
      if (reason !== "timeout") options.getError = new Error(reason)
      queued.resolve(() => apply(input))
    } }
    const f = await fixture(t, options)
    const target = await f.load(f.target)
    t.mock.timers.enable({ apis: ["setTimeout"] })
    await f.approve()
    const deliver = await queued.promise
    await setImmediate()
    t.mock.timers.tick(10001)
    assert.match((await f.notified).text, reason === "timeout" ? /Timed out/ : /read-back failure/)
    delete options.getError
    await ordinaryBuild(f, f.source, "source")
    deliver()
    assert.throws(() => target.before("shell"), /stopped/)
    await setImmediate()
    assert.deepEqual(f.interrupts, [{ sessionID: f.sessionID, resume: false }])
    assert.deepEqual((await target.context()).tools, {})
    assert.throws(() => target.before("shell"), /stopped/)
    assert.equal(f.notifications.length, 2)
    assert.equal(f.notifications.at(-1).resume, false)
    assert.ok(f.notifications.at(-1).text.includes(f.target))
    await ordinaryBuild(f, target, "target")
  })
}

test("a moved event alone cannot authorize a session from another project", async t => {
  const f = await fixture(t)
  await f.approve()
  await f.moved
  f.info.projectID = "unrelated"
  await f.load(f.target)
  const result = await f.notified
  assert.equal(result.resume, false)
  assert.match(result.text, /session changed/)
  assert.ok(result.text.includes(f.target))
})

test("git start rechecks the approved branch even after a successful transfer", async t => {
  const f = await fixture(t)
  const target = await f.load(f.target)
  await f.approve()
  assert.equal((await f.notified).resume, true)
  f.git("-C", f.target, "branch", "-m", "unapproved")
  await assert.rejects(target.git("start"), /approved worktree branch/)
  assert.throws(() => target.before("question"), /stopped/)
  assert.deepEqual(f.info.model, f.model)
})

for (const reason of ["session.moved", "session.execution.interrupted", "timeout"]) {
  test(`a late target cannot revive a transfer after ${reason}`, async t => {
    const f = await fixture(t)
    if (reason === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] })
    await f.approve()
    await f.moved
    if (reason === "timeout") t.mock.timers.tick(10001)
    else f.emit(reason, { projectID: f.projectID, location: { directory: f.directory } })
    const result = await f.notified
    assert.equal(result.resume, false)
    assert.ok(result.text.includes(f.target))
    const target = await f.load(f.target)
    f.emit("session.moved", { projectID: f.projectID, location: f.info.location })
    f.emit("session.execution.succeeded")
    await setImmediate()
    assert.equal(f.notifications.length, 1)
    await assert.rejects(target.git("start"), /No approved/)
    assert.throws(() => target.before("subagent", { agent: "general" }), /stopped/)
  })
}

const strongRoutingPlan = [
  "# RFC: Strong routing",
  "",
  "## Execution plan",
  "",
  "### S1. Produce output",
  "",
  "**Worker model:** strong",
  "",
  "#### Context",
  "Write output.",
].join("\n")
const escalationRoutingPlan = [
  "# RFC: Escalation routing",
  "",
  "## Execution plan",
  "",
  "### S1. Produce output",
  "",
  "**Worker model:** allow-escalation",
  "",
  "#### Context",
  "Write output.",
].join("\n")

test("approval refuses strong metadata without a configured strong profile before Build", async t => {
  const f = await fixture(t, { roles: { worker: { provider: "test", model: "standard" } } })
  await f.approve(strongRoutingPlan)
  const result = await f.notified
  assert.equal(result.resume, false)
  assert.match(result.text, /requires roles\.workerStrong/)
  assert.equal(f.info.agent, "plan")
})

test("allow-escalation upgrades once, stays strong on retry and /rfc resume, and rejects a repeated reason", async t => {
  const roles = {
    worker: { provider: "test", model: "standard" },
    workerStrong: { provider: "test", model: "strong", variant: "high" },
  }
  const f = await fixture(t, { roles })
  await f.approve(escalationRoutingPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output")
  const why = "standard worker needs stronger reasoning"
  const reason = `Escalation: ${why}`
  const prompt = `Write: output\n${reason}`
  await assert.rejects(f.source.child("relay-worker-strong", "S1", "output", false, "Write: output\nEscalation:"),
    /Escalation/i)
  await f.source.child("relay-worker-strong", "S1", "output", true, prompt)
  f.emit("session.execution.failed", { sessionID: "relay-worker-strong-S1" })
  await setImmediate()
  await f.source.child("relay-worker-strong", "S1", "output")
  await assert.rejects(f.source.child("relay-worker-strong", "S1", "output", false, prompt),
    /escalat|repeat|already|used/i)
  await assert.rejects(f.source.child("relay-worker", "S1", "output"), /strong/i)
  await f.source.dispose()
  assert.equal(JSON.parse([...f.storage.values()][0]).version, 2)
  const next = await f.load(f.directory)
  const live = f.notifications.at(-1)
  assert.equal(live.description, "Relay · Resume RFC")
  assert.equal(live.resume, true)
  await next.git("start")
  await assert.rejects(next.child("relay-worker-strong", "S1", "output", false, prompt),
    /escalat|repeat|already|used/i)
  await next.child("relay-worker-strong", "S1", "output")
  await next.pause("Explicit checkpoint pause")
  const paused = await next.control("status")
  assert.match(paused.text, /Paused:/)
  assert.match(paused.text, /Escalations:/)
  assert.ok(paused.text.includes(why))
  const resumed = await next.control("resume")
  assert.equal(resumed.description, "Relay · Resume RFC")
  assert.equal(resumed.resume, true)
  await next.git("start")
  await assert.rejects(next.child("relay-worker", "S1", "output"), /strong/i)
  await next.child("relay-worker-strong", "S1", "output")
  const running = await next.control("status")
  assert.match(running.text, /Running:/)
  assert.match(running.text, /Escalations:/)
  assert.ok(running.text.includes(why))
  await next.control("cancel")
})

for (const change of ["different model", "unavailable profile"]) {
  test(`a checkpoint rejects strong routes with the original profile only (${change})`, async t => {
    const roles = {
      worker: { provider: "test", model: "standard" },
      workerStrong: { provider: "test", model: "strong-a", variant: "high" },
    }
    const f = await fixture(t, { roles })
    await f.approve(strongRoutingPlan)
    await f.notified
    await f.source.git("start")
    await f.source.child("relay-worker-strong", "S1", "output")
    await f.source.dispose()
    if (change === "unavailable profile") delete roles.workerStrong
    else roles.workerStrong = { ...roles.workerStrong, model: "strong-b" }
    const next = await f.load(f.directory)
    const stopped = f.notifications.at(-1)
    assert.equal(stopped.resume, false)
    assert.match(stopped.text, change === "unavailable profile"
      ? /requires roles\.workerStrong/
      : /strong worker profile or fixer inheritance changed/)
    await assert.rejects(next.git("start"), /No approved/)
    await next.control("cancel")
  })
}

function revisionStep(number, options = {}) {
  const {
    title = `Work ${number}`, depends = "none", decisions = "D1", invariants = "I1",
    acceptance = "AC1", worker, skip, scope = [`file-${number}`],
  } = options
  return [
    `### S${number}. ${title}`, "",
    `**Depends on:** ${depends}`,
    `**Decisions:** ${decisions}`,
    `**Invariants:** ${invariants}`,
    `**Acceptance:** ${acceptance}`,
    ...(worker ? [`**Worker model:** ${worker}`] : []),
    ...(skip === undefined ? [] : [`**Skip:** ${skip}`]),
    "",
    "#### Context", `Edit file-${number}.`,
    "#### Write scope", ...scope.map(path => `- ${path}`),
    "#### Changes", "1. Update the file.",
    "#### Edge cases", "- Keep existing content.",
    "#### Verification", `- Check file-${number}.`,
  ].join("\n")
}

function revisionPlan(steps, header = "") {
  return `${header}# RFC: Test change

## Summary
Change outputs.

## Problem
Outputs differ.

## Scope
### Included
- Output files

### Excluded
- Unrelated files

## Decisions
- D1. Use plain text.

## Invariants
- I1. Keep the newline.

## Acceptance criteria
- AC1. Outputs match.

## Execution plan
${steps.join("\n\n")}

## Integration verification
- Check all outputs.

## Delivery
Follow project rules.`
}

function revisionProposal(plan, delta = "- Changed the plan.") {
  return `${plan}\n\n## Revision\n${delta}`
}

function stored(f) {
  const text = [...f.storage.values()][0]
  const raw = JSON.parse(text)
  const body = JSON.parse(raw.body)
  return { text, raw, body }
}

function rewriteStored(f, body, version) {
  const text = JSON.stringify({ version, body: JSON.stringify(body), hash: digest(JSON.stringify(body)) })
  f.storage.set([...f.storage.keys()][0], text)
}

async function until(check, name = "condition") {
  for (let i = 0; i < 200; i++) {
    const value = check()
    if (value) return value
    await setImmediate()
  }
  throw new Error(`Timed out: ${name}`)
}

test("paused revision keeps the run, commit, pending edits and applies only the approved plan", async t => {
  const f = await fixture(t, { maxFixRounds: 1 })
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] }), revisionStep(2, { scope: ["b"] })])
  await f.approve(oldPlan)
  await f.notified
  writeFileSync(join(f.directory, "personal"), "user\n")
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "a")
  writeFileSync(join(f.directory, "a"), "done\n")
  await f.source.git("review", { files: ["a"] })
  await f.source.child("relay-reviewer", "S1")
  await f.source.git("commit", { message: "S1" })
  const sha = f.git("-C", f.directory, "rev-parse", "HEAD")
  await f.source.child("relay-worker", "S2", "b")
  writeFileSync(join(f.directory, "b"), "partial\n")
  await f.source.pause("S2 needs a new output")
  const paused = await f.source.control("status")
  assert.match(paused.text, /Paused:/)
  assert.match(paused.text, /Plan edition: 1/)
  assert.match(paused.text, new RegExp(`Original session: ${f.sessionID}`))
  assert.doesNotMatch(paused.text, /cancel and repeat|start over/i)

  const before = stored(f).body
  const denied = await f.source.control("revise S2 must also create c", "other")
  assert.match(denied.text, /original RFC session/)
  await f.source.control("revise S2 must also create c")
  const requested = f.prompts.at(-1)
  assert.match(requested.text, /Revise the approved RFC in place/)
  assert.match(requested.text, /S2 must also create c/)
  assert.match(requested.text, /"pendingEdits"/)
  assert.match(requested.text, /"completedSteps"/)
  assert.ok(requested.text.includes(sha))
  const during = stored(f)
  assert.equal(during.raw.version, 3)
  assert.equal(during.body.id, before.id)
  assert.equal(during.body.sessionID, f.sessionID)
  assert.equal(during.body.edition, 1)
  assert.equal(during.body.plan, oldPlan)
  assert.equal(during.body.revision.required, false)
  assert.deepEqual(during.body.owners, [["b", "s2"]])
  assert.deepEqual(during.body.git.commits, [{ step: "s1", sha }])

  const revised = revisionPlan([
    revisionStep(1, { scope: ["a"] }),
    revisionStep(2, { title: "Extend S2", depends: "S1", scope: ["b", "c"] }),
    revisionStep(3, { title: "Create c", depends: "S2", scope: ["c"] }),
  ])
  await f.source.answerPlan(revisionProposal(revised, "- Added S3 to create c.\n- Extra repairs for S2: 2"), {
    messageID: "plan-revision-1",
  })
  const notice = await until(() => f.notifications.find(item => item.description === "Relay · Revised RFC"), "revised RFC")
  assert.equal(notice.sessionID, f.sessionID)
  assert.match(notice.text, /plan edition 2/)
  assert.match(notice.text, /Visible revision summary/)
  assert.ok(notice.text.endsWith(revised))
  const after = stored(f)
  assert.equal(after.raw.version, 3)
  assert.equal(after.body.id, before.id)
  assert.equal(after.body.sessionID, f.sessionID)
  assert.equal(after.body.edition, 2)
  assert.equal(after.body.plan, revised)
  assert.doesNotMatch(after.body.plan, /## Revision/)
  assert.deepEqual(after.body.extras, { s2: 2 })
  assert.deepEqual(after.body.owners, [["b", "s2"]])
  assert.deepEqual(after.body.git.commits, [{ step: "s1", sha }])
  assert.equal(Object.fromEntries(after.body.attempts).s2, 0)
  assert.equal(readFileSync(join(f.directory, "a"), "utf8"), "done\n")
  assert.equal(readFileSync(join(f.directory, "b"), "utf8"), "partial\n")
  assert.equal(readFileSync(join(f.directory, "personal"), "utf8"), "user\n")
  assert.equal(f.info.location.directory, f.directory)
  assert.deepEqual(f.created, [])
  assert.deepEqual(Object.keys((await f.source.context("build")).tools), ["relay_git"])
  await assert.rejects(f.source.child("relay-worker", "S3", "c"), /Verify recovery/)
  assert.match((await f.source.git("start")).content, /Existing edits: \["personal"\]/)
  assert.equal(f.git("-C", f.directory, "rev-parse", "HEAD"), sha)
  assert.equal(readFileSync(join(f.directory, "personal"), "utf8"), "user\n")
  await f.source.child("relay-worker", "S3", "c")
  const status = await f.source.control("status")
  assert.match(status.text, /Running:/)
  assert.match(status.text, /Plan edition: 2/)
  assert.match(status.text, /Extra repairs: \{"s2":2\}/)
  assert.match((await f.source.control("cancel")).text, /RFC cancelled/)
  assert.equal(readFileSync(join(f.directory, "personal"), "utf8"), "user\n")
  assert.equal(readFileSync(join(f.directory, "b"), "utf8"), "partial\n")
  assert.equal(f.git("-C", f.directory, "rev-parse", "HEAD"), sha)
})

test("active revision quiesces writers and Cancel discards the draft but keeps the old checkpoint", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "a", true)
  writeFileSync(join(f.directory, "a"), "partial\n")
  const before = stored(f).body
  await f.source.control("revise Adjust S1")
  assert.equal(f.info.model, f.model)
  assert.match(f.prompts.at(-1).text, /Revise the approved RFC in place/)
  assert.match(f.prompts.at(-1).text, /Adjust S1/)
  assert.ok(f.interrupts.some(item => item.sessionID === "relay-worker-S1"))
  assert.ok(f.interrupts.some(item => item.sessionID === f.sessionID))
  const during = stored(f)
  assert.equal(during.raw.version, 3)
  assert.equal(during.body.id, before.id)
  assert.equal(during.body.plan, oldPlan)
  assert.equal(during.body.edition, 1)
  assert.equal(during.body.revision.request, "Adjust S1")
  assert.deepEqual(during.body.owners, [["a", "s1"]])
  const status = await f.source.control("status")
  assert.match(status.text, /Revising:/)
  assert.match(status.text, /Plan edition: 1/)
  assert.match(status.text, /Revision: pending/)

  await f.source.answerPlan("", { answer: "Cancel", messageID: "plan-cancel" })
  const paused = await until(() => f.notifications.find(item => item.description === "Relay paused"), "paused after cancel")
  assert.match(paused.text, /Revision cancelled/)
  assert.match(paused.text, /Plan edition 1 kept/)
  const kept = stored(f)
  assert.equal(kept.body.plan, oldPlan)
  assert.equal(kept.body.edition, 1)
  assert.equal(kept.body.revision, undefined)
  assert.equal(kept.body.needsRevision, false)
  assert.deepEqual(kept.body.owners, [["a", "s1"]])
  assert.equal(readFileSync(join(f.directory, "a"), "utf8"), "partial\n")
  assert.match((await f.source.control("status")).text, /Paused:/)
  await f.source.control("resume")
  const resumed = await until(() => f.notifications.findLast(item => item.description === "Relay · Resume RFC"), "resume old plan")
  assert.ok(resumed.text.includes(oldPlan))
  await f.source.git("start")
  assert.deepEqual((await f.source.context("build")).tools.relay_git, {})
  await f.source.control("cancel")
  assert.equal(readFileSync(join(f.directory, "a"), "utf8"), "partial\n")
})

test("trusted Revise starts Plan in the same session; late quiesce interrupts do not pause it", async t => {
  let hold = false
  let heldInterrupt
  const f = await fixture(t, { deferInterrupt(input, emit) {
    if (hold) {
      heldInterrupt = () => emit("user")
      return true
    }
  } })
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] }), revisionStep(2, { scope: ["b"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "a")
  writeFileSync(join(f.directory, "a"), "done\n")
  await f.source.git("review", { files: ["a"] })
  await f.source.child("relay-reviewer", "S1")
  await f.source.git("commit", { message: "S1" })
  const sha = f.git("-C", f.directory, "rev-parse", "HEAD")
  await f.source.child("relay-worker", "S2", "b")
  writeFileSync(join(f.directory, "b"), "partial\n")
  const before = stored(f).body
  hold = true
  await f.source.block("S2 must also create c", "Revise")
  assert.equal(typeof heldInterrupt, "function")
  assert.match(f.prompts.at(-1).text, /Revise the approved RFC in place/)
  const during = stored(f)
  assert.equal(during.raw.version, 3)
  assert.equal(during.body.id, before.id)
  assert.equal(during.body.sessionID, f.sessionID)
  assert.equal(during.body.plan, oldPlan)
  assert.equal(during.body.edition, 1)
  assert.equal(during.body.needsRevision, true)
  assert.equal(during.body.revision.required, true)
  assert.deepEqual(during.body.owners, [["b", "s2"]])
  assert.equal(during.body.git.commits[0].sha, sha)
  assert.ok(!f.notifications.some(item => item.description === "Relay paused"))

  hold = false
  heldInterrupt()
  await setImmediate()
  await setImmediate()
  assert.ok(!f.notifications.some(item => item.description === "Relay paused"))
  assert.ok(stored(f).body.revision)
  const status = await f.source.control("status")
  assert.match(status.text, /Revising:/)
  assert.match(status.text, /Plan edition: 1/)
  assert.doesNotMatch(status.text, /cancel and repeat|start over/i)

  const revised = revisionPlan([
    revisionStep(1, { scope: ["a"] }),
    revisionStep(2, { scope: ["b"] }),
    revisionStep(3, { depends: "S2", scope: ["c"], title: "Create c" }),
  ])
  await f.source.answerPlan(revisionProposal(revised, "- Added S3."), { messageID: "blocker-revision" })
  const notice = await until(() => f.notifications.find(item => item.description === "Relay · Revised RFC"), "blocker revised")
  assert.equal(notice.sessionID, f.sessionID)
  const after = stored(f)
  assert.equal(after.raw.version, 3)
  assert.equal(after.body.id, before.id)
  assert.equal(after.body.edition, 2)
  assert.equal(after.body.plan, revised)
  assert.equal(after.body.needsRevision, false)
  assert.equal(after.body.revision, undefined)
  assert.deepEqual(after.body.owners, [["b", "s2"]])
  assert.equal(after.body.git.commits[0].sha, sha)
  await f.source.git("start")
  await f.source.child("relay-worker", "S3", "c")
  await f.source.control("cancel")
})

test("Pause and untrusted blocker questions pause with the old plan and no revision", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] }), revisionStep(2, { scope: ["b"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S2", "b")
  writeFileSync(join(f.directory, "b"), "partial\n")
  const prompts = f.prompts.length
  await f.source.block("Technical blocker", "Revise", { codemode: true })
  await until(() => f.notifications.find(item => item.description === "Relay paused"), "untrusted pause")
  assert.equal(f.prompts.length, prompts)
  let state = stored(f).body
  assert.equal(state.plan, oldPlan)
  assert.equal(state.revision, undefined)
  assert.equal(state.needsRevision, false)
  const resumed = await f.source.control("resume")
  assert.equal(resumed.description, "Relay · Resume RFC")
  await f.source.git("start")
  await f.source.control("cancel")
  const denied = await f.source.control("revise other")
  assert.match(denied.text, /No unfinished/)

  const g = await fixture(t)
  await g.approve(oldPlan)
  await g.notified
  await g.source.git("start")
  await g.source.child("relay-worker", "S2", "b")
  writeFileSync(join(g.directory, "b"), "partial\n")
  await g.source.block("Technical only", "Pause", { options: ["Pause"] })
  await until(() => g.notifications.find(item => item.description === "Relay paused"), "legacy pause")
  state = stored(g).body
  assert.equal(state.plan, oldPlan)
  assert.equal(state.revision, undefined)
  assert.equal(state.needsRevision, false)
  const resumedPause = await g.source.control("resume")
  assert.equal(resumedPause.description, "Relay · Resume RFC")
  await g.source.git("start")
  await g.source.control("cancel")
})

test("invalid, stale and repeated revision approvals keep the old plan and consume once", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] }), revisionStep(2, { scope: ["b"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S2", "b")
  writeFileSync(join(f.directory, "b"), "partial\n")
  await f.source.control("revise Adjust S2")
  // A stale answer reusing the initial approval message is ignored.
  await f.source.answerPlan("", { keepMessage: true, messageID: "plan", questionId: "ask" })
  await setImmediate()
  let state = stored(f).body
  assert.equal(state.plan, oldPlan)
  assert.equal(state.edition, 1)
  assert.ok(state.revision)
  assert.ok(!f.notifications.some(item => item.description === "Relay paused"))

  // Steering messages during revision stay in Plan and are not approval.
  await f.source.hooks.prompt({ sessionID: f.sessionID, messageID: "steer-revision" })
  f.messages.push({ type: "user", id: "steer-revision", text: "Also cover the edge case" })
  const steer = await f.source.context("plan")
  assert.ok(steer.system.some(item => item.text.includes("Stay in Plan")))
  assert.ok(steer.tools.subagent)
  assert.equal(stored(f).body.edition, 1)

  // An invalid revised proposal is rejected and preserves the old plan.
  const invalid = revisionProposal(revisionPlan([revisionStep(1, { scope: ["a"] }), revisionStep(2, { scope: ["b"], title: "Changed" })]))
  await f.source.answerPlan(invalid.replace("## Revision", "## Not-revision"), { messageID: "plan-invalid" })
  const rejected = await until(() => f.notifications.find(item => item.description === "Relay paused"), "rejected revision")
  assert.match(rejected.text, /Revision rejected/)
  assert.match(rejected.text, /## Revision/)
  state = stored(f).body
  assert.equal(state.plan, oldPlan)
  assert.equal(state.edition, 1)
  assert.equal(state.revision, undefined)
  assert.equal(state.needsRevision, false)
  assert.deepEqual(state.owners, [["b", "s2"]])
  assert.equal(readFileSync(join(f.directory, "b"), "utf8"), "partial\n")

  // The old plan is paused and can still be resumed explicitly.
  const resumed = await f.source.control("resume")
  assert.equal(resumed.description, "Relay · Resume RFC")
  await f.source.git("start")
  await f.source.control("cancel")
})

test("revision restart persists pending state, never auto-authorizes, and old checkpoints upgrade", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "a")
  writeFileSync(join(f.directory, "a"), "partial\n")
  await f.source.pause("Need change")
  await f.source.control("revise Adjust S1")
  assert.equal(stored(f).raw.version, 3)
  await f.source.dispose()
  // An older checkpoint without revision fields still loads as edition 1.
  const legacy = stored(f).body
  delete legacy.edition
  delete legacy.extras
  delete legacy.skipped
  delete legacy.needsRevision
  delete legacy.revision
  rewriteStored(f, legacy, 1)
  const next = await f.load(f.directory)
  const loaded = await next.control("status")
  assert.match(loaded.text, /Paused:/)
  assert.match(loaded.text, /Plan edition: 1/)
  assert.match(loaded.text, new RegExp(`Original session: ${f.sessionID}`))
  assert.ok(!f.notifications.some(item => item.description === "Relay · Revised RFC"))
  const resumed = await next.control("resume")
  assert.equal(resumed.description, "Relay · Resume RFC")
  assert.equal(resumed.sessionID, f.sessionID)
  await next.git("start")
  await next.control("cancel")

  // A required revision cannot be bypassed with /rfc resume after restart.
  const g = await fixture(t)
  await g.approve(oldPlan)
  await g.notified
  await g.source.git("start")
  await g.source.child("relay-worker", "S1", "a")
  writeFileSync(join(g.directory, "a"), "partial\n")
  await g.source.block("Plan change required", "Revise")
  assert.equal(stored(g).raw.version, 3)
  await g.source.dispose()
  const restarted = await g.load(g.directory)
  assert.ok(!g.notifications.some(item => item.description === "Relay · Revised RFC"))
  const status = await restarted.control("status")
  assert.match(status.text, /Revision required|Revision: required/)
  const denied = await restarted.control("resume")
  assert.match(denied.text, /Plan revision required/)
  assert.equal(stored(g).body.plan, oldPlan)
  await restarted.control("revise Apply required change")
  const revised = revisionProposal(revisionPlan([revisionStep(1, { scope: ["a"] }), revisionStep(2, { scope: ["b"] })]), "- Added S2.")
  await restarted.answerPlan(revised, { messageID: "restart-revision" })
  await until(() => g.notifications.find(item => item.description === "Relay · Revised RFC"), "restarted revision")
  const after = stored(g)
  assert.equal(after.raw.version, 3)
  assert.equal(after.body.edition, 2)
  assert.equal(after.body.needsRevision, false)
  assert.equal(after.body.plan, revisionPlan([revisionStep(1, { scope: ["a"] }), revisionStep(2, { scope: ["b"] })]))
  await restarted.control("cancel")
})

test("approved extra repairs apply cumulatively without resetting attempts", async t => {
  const f = await fixture(t, { maxFixRounds: 0 })
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "a")
  await f.source.pause("Need more repair rounds")
  await f.source.control("revise Allow two more S1 repairs")
  await f.source.answerPlan(revisionProposal(oldPlan, "- Extra repairs for S1: 2"), { messageID: "extra-1" })
  await until(() => f.notifications.find(item => item.description === "Relay · Revised RFC"), "extra repairs revised")
  assert.deepEqual(stored(f).body.extras, { s1: 2 })
  await f.source.git("start")
  await f.source.child("relay-fixer", "S1", "a")
  await f.source.child("relay-fixer", "S1", "a")
  await assert.rejects(f.source.child("relay-fixer", "S1", "a"), /Repair limit/)
  const paused = await until(() => f.notifications.findLast(item =>
    item.description === "Relay paused" && /Repair limit/.test(item.text)), "repair pause")
  assert.match(paused.text, /Repair limit/)
  const state = stored(f).body
  assert.equal(Object.fromEntries(state.attempts).s1, 2)
  assert.deepEqual(state.extras, { s1: 2 })
  await f.source.control("cancel")
})

test("background work prevents revision in Plan, and a revised worktree header is rejected", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "a", true)
  const childID = "relay-worker-S1"
  await f.source.hooks["experimental.idle"]({ sessionID: childID, background: [{ kind: "shell", sessionID: childID }] })
  const prompts = f.prompts.length
  const blocked = await f.source.control("revise Too early")
  assert.match(blocked.text, /background/)
  assert.equal(f.prompts.length, prompts)
  assert.match((await f.source.control("status")).text, /Running:/)
  await f.source.control("cancel")

  const g = await fixture(t)
  const directive = `Relay worktree: \`${branch}\` from \`main\``
  const treePlan = revisionPlan([revisionStep(1, { scope: ["a"] })], `${directive}\n\n`)
  const target = await g.load(g.target)
  await g.approve(treePlan)
  assert.equal((await g.notified).resume, true)
  await target.git("start")
  await target.pause("Need plan change")
  await target.control("revise Update tree plan")
  const moved = revisionProposal(revisionPlan([revisionStep(1, { scope: ["a"] }), revisionStep(2, { scope: ["b"] })],
    "Relay worktree: `other-branch` from `main`\n\n"), "- Added S2.")
  await target.answerPlan(moved, { messageID: "worktree-reject" })
  const rejected = await until(() => g.notifications.findLast(item =>
    item.description === "Relay paused" && /Revision rejected/.test(item.text)), "worktree rejected")
  assert.match(rejected.text, /worktree or checkout/)
  assert.match(rejected.text, /Revision rejected/)
  assert.equal(stored(g).body.plan, treePlan)
  assert.equal(stored(g).body.edition, 1)
  assert.equal(g.created.length, 1)
  assert.equal(g.info.location.directory, g.target)
  await target.control("cancel")
})

test("a revised standard step ignores historical escalation metadata for routing and prompts", async t => {
  const roles = {
    worker: { provider: "test", model: "standard" },
    workerStrong: { provider: "test", model: "strong", variant: "high" },
  }
  const f = await fixture(t, { roles })
  const oldPlan = revisionPlan([
    revisionStep(1, { scope: ["output"], worker: "allow-escalation" }),
    revisionStep(2, { scope: ["second"], worker: "strong" }),
  ])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "output")
  await f.source.child("relay-worker-strong", "S1", "output", false,
    "Write: output\nEscalation: needs stronger reasoning")
  assert.deepEqual(stored(f).body.escalations, { s1: "needs stronger reasoning" })
  await f.source.pause("Keep standard worker")
  await f.source.control("revise Restore standard routing for S1")
  const revised = revisionPlan([
    revisionStep(1, { scope: ["output"] }),
    revisionStep(2, { scope: ["second"], worker: "strong" }),
  ])
  await f.source.answerPlan(revisionProposal(revised, "- S1 uses the standard worker."), { messageID: "reroute" })
  await until(() => f.notifications.findLast(item => item.description === "Relay · Revised RFC"), "rerouted revision")
  const state = stored(f).body
  assert.deepEqual(state.escalations, { s1: "needs stronger reasoning" })
  assert.deepEqual(state.routing.modes, { s2: "strong" })
  await f.source.git("start")
  const context = await f.source.context("build")
  const system = context.system.map(item => item.text).join("\n")
  assert.match(system, /Approved worker model choices: \{"s2":"strong"\}/)
  assert.match(system, /Escalated steps: none\./)
  assert.doesNotMatch(system, /Escalated steps: s1/)
  const worker = await f.source.child("relay-worker", "S1", "output")
  assert.equal(worker, undefined)
  await assert.rejects(f.source.child("relay-worker-strong", "S1", "output"), /approved model|strong/i)
  await f.source.control("cancel")
})

test("revision approval is applied once and duplicate completion events cannot apply twice", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "a")
  writeFileSync(join(f.directory, "a"), "partial\n")
  await f.source.pause("Need change")
  await f.source.control("revise Add S2")
  const revised = revisionProposal(revisionPlan([
    revisionStep(1, { scope: ["a"] }),
    revisionStep(2, { scope: ["b"] }),
  ]), "- Added S2.")
  await f.source.answerPlan(revised, { messageID: "once" })
  await until(() => f.notifications.find(item => item.description === "Relay · Revised RFC"), "once revised")
  const before = stored(f).text
  f.emit("session.execution.succeeded")
  f.emit("session.execution.succeeded")
  await setImmediate()
  await setImmediate()
  assert.equal(f.notifications.filter(item => item.description === "Relay · Revised RFC").length, 1)
  assert.equal(stored(f).text, before)
  assert.equal(stored(f).body.edition, 2)
  await f.source.control("cancel")
})

test("revision refuses pending subagent launches and unresolved Git intent", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  const call = { sessionID: f.sessionID, agent: "build", signal: new AbortController().signal }
  await f.source.hooks["execute.before"]({ ...call, tool: "subagent", id: "pending", input: {
    agent: "relay-worker", description: "S1: task", prompt: "Write: a",
  } })
  const prompts = f.prompts.length
  const pending = await f.source.control("revise Too early")
  assert.match(pending.text, /pending subagent launch/)
  assert.equal(f.prompts.length, prompts)
  assert.match((await f.source.control("status")).text, /Running:/)
  await f.source.control("cancel")

  const g = await fixture(t)
  await g.approve(oldPlan)
  await g.notified
  await g.source.git("start")
  await g.source.child("relay-worker", "S1", "a")
  writeFileSync(join(g.directory, "a"), "partial\n")
  await g.source.pause("Need change")
  const body = stored(g).body
  body.intent = { tip: g.git("-C", g.directory, "rev-parse", "HEAD"), step: "s1", files: ["a"], marker: "relay-x", hash: "bad" }
  rewriteStored(g, body, 1)
  const denied = await g.source.control("revise Recover first")
  assert.match(denied.text, /unresolved Git operation/)
  assert.equal(stored(g).body.plan, oldPlan)
  await g.source.control("cancel")
  assert.equal(g.storage.size, 0)
})

test("revision approval with a changed checkpoint leaves the external storage untouched", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "a")
  writeFileSync(join(f.directory, "a"), "partial\n")
  await f.source.pause("Need change")
  await f.source.control("revise Adjust S1")
  const external = JSON.stringify({ changed: "external checkpoint", version: 3 })
  f.storage.set([...f.storage.keys()][0], external)
  const revised = revisionProposal(revisionPlan([
    revisionStep(1, { scope: ["a"] }),
    revisionStep(2, { scope: ["b"] }),
  ]), "- Added S2.")
  await f.source.answerPlan(revised, { messageID: "stale-checkpoint" })
  const rejected = await until(() => f.notifications.findLast(item =>
    item.description === "Relay paused" && /checkpoint changed/.test(item.text)), "checkpoint mismatch")
  assert.match(rejected.text, /checkpoint changed during revision approval/)
  assert.equal([...f.storage.values()][0], external)
  assert.ok(!f.notifications.some(item => item.description === "Relay · Revised RFC"))
  const release = lockCheckout(f.directory)
  release()
})

test("trusted Pause on a plan-change blocker keeps resume blocked until revision", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] }), revisionStep(2, { scope: ["b"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S2", "b")
  writeFileSync(join(f.directory, "b"), "partial\n")
  await f.source.block("Plan change needed", "Pause")
  const paused = await until(() => f.notifications.findLast(item =>
    item.description === "Relay paused" && /Plan change needed/.test(item.text)), "plan-change pause")
  assert.match(paused.text, /Plan revision required/)
  const state = stored(f).body
  assert.equal(state.plan, oldPlan)
  assert.equal(state.needsRevision, true)
  assert.equal(state.revision, undefined)
  assert.equal(stored(f).raw.version, 3)
  assert.match((await f.source.control("status")).text, /Plan revision required/)
  const denied = await f.source.control("resume")
  assert.match(denied.text, /Plan revision required/)
  assert.equal(stored(f).body.plan, oldPlan)
  await f.source.control("revise Update S2")
  assert.match(f.prompts.at(-1).text, /Revise the approved RFC in place/)
  assert.equal(stored(f).body.plan, oldPlan)
  await f.source.control("cancel")
  assert.equal(f.storage.size, 0)
})

test("active revision cancels scheduled Build retries across transition and return to Build", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  f.emit("session.execution.failed", { error: { status: 503, retryAfterMs: 1000 } })
  await setImmediate()
  const before = f.notifications.length
  await f.source.control("revise Add S2")
  assert.match(f.prompts.at(-1).text, /Revise the approved RFC in place/)
  t.mock.timers.tick(10000)
  await setImmediate()
  await setImmediate()
  const during = f.notifications.slice(before)
  assert.ok(!during.some(item => item.description === "Relay · Continue RFC"))
  assert.ok(!during.some(item => item.description === "Relay paused"))
  assert.ok(stored(f).body.revision)
  assert.equal(stored(f).body.edition, 1)

  const revised = revisionPlan([revisionStep(1, { scope: ["a"] }), revisionStep(2, { scope: ["b"] })])
  await f.source.answerPlan(revisionProposal(revised, "- Added S2."), { messageID: "after-retry" })
  await until(() => f.notifications.find(item => item.description === "Relay · Revised RFC"), "revised after retry")
  const count = f.notifications.length
  t.mock.timers.tick(30000)
  await setImmediate()
  await setImmediate()
  assert.ok(!f.notifications.slice(count).some(item => item.description === "Relay · Continue RFC"))
  assert.equal(stored(f).body.edition, 2)
  await f.source.control("cancel")
})

test("an in-flight Build retry stops when revision starts during its await", async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let delay = false
  const f = await fixture(t, { beforeGet(id) {
    if (delay && id === f.sessionID) {
      delay = false
      entered.resolve()
      return release.promise
    }
  } })
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  f.emit("session.execution.failed", { error: { status: 503, retryAfterMs: 1000 } })
  await setImmediate()
  delay = true
  t.mock.timers.tick(1000)
  await entered.promise
  const before = f.notifications.length
  await f.source.control("revise Add S2")
  assert.match(f.prompts.at(-1).text, /Revise the approved RFC in place/)
  release.resolve()
  await setImmediate()
  await setImmediate()
  const after = f.notifications.slice(before)
  assert.ok(!after.some(item => item.description === "Relay · Continue RFC"))
  assert.ok(!after.some(item => item.description === "Relay paused"))
  assert.ok(stored(f).body.revision)
  assert.equal(stored(f).body.edition, 1)
  await f.source.control("cancel")
})

test("approved revision cannot silently rebind a pinned strong profile after config change", async t => {
  const roles = {
    worker: { provider: "test", model: "standard" },
    workerStrong: { provider: "test", model: "strong-a", variant: "high" },
  }
  const f = await fixture(t, { roles })
  const oldPlan = revisionPlan([
    revisionStep(1, { scope: ["a"], worker: "allow-escalation" }),
    revisionStep(2, { scope: ["b"] }),
  ])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "a")
  writeFileSync(join(f.directory, "a"), "partial\n")
  await f.source.pause("Adjust S2")
  const original = stored(f).body
  assert.ok(original.routing.profile)
  await f.source.dispose()
  roles.workerStrong = { ...roles.workerStrong, model: "strong-b" }
  const next = await f.load(f.directory)
  await next.control("revise Adjust S2 title")
  const retained = revisionPlan([
    revisionStep(1, { scope: ["a"], worker: "allow-escalation" }),
    revisionStep(2, { scope: ["b"], title: "Changed S2" }),
  ])
  await next.answerPlan(revisionProposal(retained, "- Clarified S2."), { messageID: "pinned-mismatch" })
  const rejected = await until(() => f.notifications.findLast(item =>
    item.description === "Relay paused" && /strong worker profile changed/.test(item.text)), "pinned mismatch")
  assert.match(rejected.text, /strong worker profile changed/)
  let state = stored(f).body
  assert.equal(state.plan, oldPlan)
  assert.equal(state.edition, 1)
  assert.equal(state.routing.profile, original.routing.profile)
  assert.equal(state.revision, undefined)
  assert.equal(state.needsRevision, false)
  assert.ok(!f.notifications.some(item => item.description === "Relay · Revised RFC"))

  await next.control("revise Drop strong routing")
  const dropped = revisionPlan([
    revisionStep(1, { scope: ["a"] }),
    revisionStep(2, { scope: ["b"], title: "Changed S2" }),
  ])
  await next.answerPlan(revisionProposal(dropped, "- Use standard workers only."), { messageID: "drop-strong" })
  await until(() => f.notifications.findLast(item => item.description === "Relay · Revised RFC"), "drop strong revised")
  state = stored(f).body
  assert.equal(state.edition, 2)
  assert.equal(state.routing.profile, undefined)
  assert.deepEqual(state.routing.modes, {})
  assert.equal(state.plan, dropped)
  await next.git("start")
  await next.control("cancel")
})

test("a brand-new strong route uses the configured profile when no prior profile was pinned", async t => {
  const roles = {
    worker: { provider: "test", model: "standard" },
    workerStrong: { provider: "test", model: "strong-b", variant: "high" },
  }
  const f = await fixture(t, { roles })
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.child("relay-worker", "S1", "a")
  await f.source.pause("Add a strong step")
  assert.equal(stored(f).body.routing.profile, undefined)
  await f.source.control("revise Add strong S2")
  const planContext = await f.source.context("plan")
  assert.match(planContext.system.map(item => item.text).join("\n"),
    /Strong worker configured: test\/strong-b#high/)
  const revised = revisionPlan([
    revisionStep(1, { scope: ["a"] }),
    revisionStep(2, { scope: ["b"], worker: "strong" }),
  ])
  await f.source.answerPlan(revisionProposal(revised, "- Added strong S2."), { messageID: "new-profile" })
  await until(() => f.notifications.findLast(item => item.description === "Relay · Revised RFC"), "new profile")
  const state = stored(f).body
  assert.equal(state.edition, 2)
  assert.ok(state.routing.profile)
  assert.deepEqual(state.routing.modes, { s2: "strong" })
  await f.source.git("start")
  const context = await f.source.context("build")
  assert.match(context.system.map(item => item.text).join("\n"),
    /Approved worker model choices: \{"s2":"strong"\}/)
  await f.source.control("cancel")
})

test("approved revision keeps the execution checkout when no assignment exists yet", async t => {
  const f = await fixture(t)
  const oldPlan = revisionPlan([revisionStep(1, { scope: ["a"] })])
  await f.approve(oldPlan)
  await f.notified
  await f.source.git("start")
  await f.source.pause("Revise before the first assignment")
  await f.source.control("revise Add S2")
  const revised = revisionPlan([revisionStep(1, { scope: ["a"] }), revisionStep(2, { scope: ["b"] })])
  await f.source.answerPlan(revisionProposal(revised, "- Added S2."), { messageID: "edition-guard" })
  await until(() => f.notifications.findLast(item => item.description === "Relay · Revised RFC"), "edition guard")
  await f.source.git("start")
  await assert.rejects(f.source.git("branch", { branch: "late", base: "main" }), /before the first/)
  await assert.rejects(f.source.git("worktree", { branch: "late", base: "main" }), /before the first/)
  assert.equal(f.created.length, 0)
  await f.source.control("cancel")
})
