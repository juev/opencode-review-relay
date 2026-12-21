import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { definition } from "../src/plugin.js"
import { lockCheckout } from "../src/reload.js"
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
  const commit = (root, message) => git("-C", root, "-c", "user.name=Relay", "-c", "user.email=relay@example.invalid",
    "commit", "--no-gpg-sign", "-qm", message, "--allow-empty")
  git("init", "-q", "-b", "main", canonical)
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
      emit("session.execution.interrupted", { sessionID: input.sessionID })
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
      async child(agent, step, file, running = false, prompt) {
        const id = `${agent}-${step}`
        const input = { agent, description: `${step}: task`, prompt: prompt ?? `Write: ${file}` }
        const event = { ...call, tool: "subagent", id, input }
        await hooks["execute.before"](event)
        await hooks["execute.after"]({ ...event, result: { output: { sessionID: id } } })
        if (!running) await hooks["experimental.idle"]({ sessionID: id, background: [] })
      },
      before: (tool, input = {}) => hooks["execute.before"]({ ...call, tool, input }),
      async context() {
        const input = { ...call, tools: { relay_git: {}, question: {}, subagent: {} }, system: [] }
        await hooks.context(input)
        return input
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
  return { source, target, directory, load, approve, info, emit, model, created, worktree, permission, messages, storage,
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

test("direct commands preserve pending edits and only one session can resume", async t => {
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
  const conflict = await next.control("Fix something else")
  assert.equal(conflict.resume, false)
  assert.match(conflict.text, /\/rfc resume.*\/rfc cancel/s)
  await assert.rejects(next.git("start"), /No approved/)
  await Promise.all([next.control("resume"), next.control("resume", "new")])
  const resumed = f.notifications.filter(n => n.description === "Relay · Resume RFC")
  assert.equal(resumed.length, 1)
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
  const f = await fixture(t, { beforeGet(id) {
    if (id === "slow") {
      entered.resolve()
      return release.promise
    }
  } })
  await f.approve("## Plan\nFirst")
  await f.notified
  const stale = f.source.control("cancel", "slow")
  await entered.promise
  assert.throws(() => lockCheckout(f.directory), /claim checkout/)
  await f.source.control("cancel")
  await f.approve("## Plan\nSecond", "Implement", "second")
  await setImmediate()
  release.resolve()
  assert.match((await stale).text, /RFC changed/)
  assert.equal(f.storage.size, 1)
  assert.ok([...f.storage.values()][0].includes("Second"))
  assert.throws(() => lockCheckout(f.directory), /claim checkout/)
  await f.source.control("cancel")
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
  git("config", "user.name", "Relay")
  git("config", "user.email", "relay@example.invalid")
  git("config", "commit.gpgsign", "false")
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

test("reload expires an unclaimed handoff and restores Build without reawakening it", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nWrite output")
  await f.notified
  await f.source.git("start")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await f.source.dispose()
  t.mock.timers.tick(30_001)
  await setImmediate()
  assert.equal(f.storage.size, 1)
  assert.deepEqual(f.info.model, f.model)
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
