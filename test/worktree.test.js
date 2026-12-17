import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { definition } from "../src/plugin.js"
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
      info: { id, projectID, location: { directory }, agent: "build", model, time: {} }, messages: [],
    })
    return sessions.get(id)
  }
  const { info, messages } = state(sessionID)
  const notifications = []
  const interrupts = []
  const created = []
  const moved = Promise.withResolvers()
  const notified = Promise.withResolvers()
  const emit = (type, data) => {
    for (const instance of instances) instance.events.enqueue({ type, data: { sessionID, ...data } })
  }
  const session = {
    async get({ sessionID }) {
      if (options.getError) throw options.getError
      return state(sessionID).info
    },
    async context({ sessionID }) { return state(sessionID).messages },
    async prompt() {},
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
      options: { roles: { orchestrator: { provider: "test", model: "custom", variant: "high" } } },
      command: { transform }, skill: { transform: noop }, agent: { transform: noop },
      session: { ...session, hook, async synthetic(input) {
        notifications.push({ ...input, path })
        notified.resolve(notifications.at(-1))
      } },
      event: { subscribe({ signal }) {
        return new ReadableStream({ start(controller) {
          instance.events = controller
          signal.addEventListener("abort", () => controller.close())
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
      git: action => hooks.relay_git({ action }, call),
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
  return { source, target, directory, load, approve, info, emit, model, created, worktree, permission, messages,
    notifications, interrupts, move: session.move, moved: moved.promise, notified: notified.promise, sessionID, projectID, git }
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
  assert.ok((await target.git("stop")).content.includes(f.target))
  assert.deepEqual(f.info.model, f.model)
  assert.throws(() => target.before("question"), /stopped/)
})

test("stop preserves a manual variant change on the same orchestrator model", async t => {
  const f = await fixture(t)
  await f.approve("## Plan\nCorrect chat")
  await f.notified
  const selected = { providerID: "test", id: "custom", variant: "medium" }
  f.info.model = selected
  await f.source.git("stop")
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
  await f.source.git("stop")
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
  assert.equal(f.notifications.length, 1)
})

for (const timing of ["during Build", "while reporting stop"]) {
  test(`a manual move ${timing} interrupts the parent even without Relay at the destination`, async t => {
    const f = await fixture(t)
    const target = await f.load(f.target)
    await f.approve()
    assert.equal((await f.notified).resume, true)
    await target.context()
    if (timing === "while reporting stop") {
      assert.ok((await target.git("stop")).content.includes(f.target))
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
      assert.equal(f.notifications[1].text, `RFC interrupted: session.moved\nWorktree: ${f.target}`)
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
    await f.source.git("stop")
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
    await f.approve("## Plan\nFix chat")
    assert.equal((await f.notified).resume, true)
    await f.approve(plan, "Implement", creating)
    await started.promise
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
