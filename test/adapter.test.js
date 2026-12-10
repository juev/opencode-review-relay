import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"

import { READ_ONLY_PERMISSIONS, createOpencodeHost, extractFinalAssistant } from "../src/adapter/opencode.js"
import { parseConfig } from "../src/config.js"
import { definition, commandArgs, planMessage } from "../src/plugin.js"

const options = {
  roles: {
    planner: { provider: "astra", model: "astra-reasoner" },
    orchestrator: { provider: "sol", model: "sol-1" },
    worker: { provider: "flash", model: "flash-2" },
    fixer: { provider: "flash", model: "flash-2-fix" },
    reviewer: { provider: "sol", model: "sol-1" },
  },
  checks: [{ name: "unit", command: "true" }],
}

const planText = JSON.stringify({
  steps: [{ id: "S1", title: "Do it", scope: "src/x.js", acceptance: ["works"] }],
})

const stepBrief = {
  action: "proceed",
  objective: "Do the step",
  approach: ["edit the file"],
  guardrails: ["do not touch other files"],
  verification: ["run the test"],
}

function fakeCtx(replyFor = () => "ok") {
  const created = []
  const prompts = []
  const synthetics = []
  const generated = []
  const removed = []
  const sessions = new Map()
  let seq = 0

  const ctx = {
    location: { directory: os.tmpdir() },
    session: {
      async create(input) {
        seq += 1
        const id = `ses_${seq}`
        sessions.set(id, { input, promptID: null })
        created.push({ id, ...input })
        return { id }
      },
      async prompt(input) {
        prompts.push(input)
        const session = sessions.get(input.sessionID)
        session.promptID = `msg_${input.sessionID}`
        return { id: session.promptID, sessionID: input.sessionID, type: "user" }
      },
      async wait() {},
      async context({ sessionID }) {
        const session = sessions.get(sessionID)
        return [
          { id: session.promptID ?? "msg_boot", sessionID, type: "user" },
          {
            id: `asst_${sessionID}`,
            sessionID,
            type: "assistant",
            finish: "stop",
            content: [{ type: "text", text: replyFor(session.input) }],
          },
        ]
      },
      async synthetic(input) {
        synthetics.push(input)
      },
      async interrupt() {},
      async remove(input) {
        removed.push(input)
      },
    },
    experimental: {
      generate: {
        async text(input) {
          generated.push(input)
          return { text: JSON.stringify(stepBrief) }
        },
      },
    },
  }
  return { ctx, created, prompts, synthetics, generated, removed }
}

test("each role uses its configured provider and model", async () => {
  const config = parseConfig(options)
  const fake = fakeCtx((input) => (input.metadata?.relay?.phase === "plan" ? planText : "ok"))
  const host = createOpencodeHost({ ctx: fake.ctx, config, parentSessionID: "parent", repoRoot: os.tmpdir() })

  await host.plan({ task: "add a flag" })
  await host.work({
    kind: "step",
    step: { id: "S1", title: "Do it", scope: "src/x.js", acceptance: ["works"] },
    plan: { task: "t", steps: [] },
    brief: stepBrief,
    candidateTree: "tree-id",
  })
  await host.work({
    kind: "fix",
    step: { id: "S1", title: "Do it", scope: "src/x.js", acceptance: ["works"] },
    plan: { task: "t", steps: [] },
    findings: [],
    brief: stepBrief,
    candidateTree: "tree-id",
  })
  await host.review({ plan: { task: "t", steps: [] }, steps: [], diff: "diff", truncated: false, files: [] })
  await host.brief({
    phase: "step",
    plan: { task: "t", steps: [] },
    step: { id: "S1", title: "Do it", scope: "src/x.js", acceptance: ["works"] },
    index: 1,
    total: 1,
    receipts: [],
    candidateTree: "tree-id",
  })

  assert.deepEqual(fake.created[0].model, { providerID: "astra", id: "astra-reasoner" })
  assert.deepEqual(fake.created[1].model, { providerID: "flash", id: "flash-2" })
  assert.deepEqual(fake.created[2].model, { providerID: "flash", id: "flash-2-fix" })
  assert.deepEqual(fake.created[3].model, { providerID: "sol", id: "sol-1" })

  // Planner and reviewer are read-only; workers and fixers are not narrowed here.
  assert.deepEqual(fake.created[0].permissions, READ_ONLY_PERMISSIONS)
  assert.deepEqual(fake.created[3].permissions, READ_ONLY_PERMISSIONS)
  assert.equal(fake.created[1].permissions, undefined)
  assert.equal(fake.created[2].permissions, undefined)

  // The orchestrator never gets a session: one stateless generation call only.
  assert.equal(fake.generated.length, 1)
  assert.deepEqual(fake.generated[0].model, { providerID: "sol", id: "sol-1" })
  assert.match(fake.generated[0].prompt, /structured implementation brief/)
  assert.match(fake.generated[0].prompt, /Current working tree ID \(exact\): tree-id/)
  assert.doesNotMatch(fake.generated[0].prompt, /diff --git|RAW_TEST_COMMAND_OUTPUT/)
  assert.equal(fake.created.length, 4)
  for (const session of fake.created) {
    assert.equal(session.parentID, undefined)
    assert.equal(session.metadata.relay.parentSessionID, "parent")
  }
})

test("read-only permissions deny everything then allow the three reading tools", () => {
  assert.deepEqual(READ_ONLY_PERMISSIONS, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
  ])
})

test("worker and fixer prompts carry the trusted contract, exact tree and brief", async () => {
  const fake = fakeCtx()
  const host = createOpencodeHost({
    ctx: fake.ctx,
    config: parseConfig(options),
    parentSessionID: "parent",
    repoRoot: os.tmpdir(),
  })
  const step = { id: "S1", title: "Do it", scope: "src/x.js", acceptance: ["works"] }

  await host.work({ kind: "step", step, plan: { task: "t", steps: [step] }, brief: stepBrief, candidateTree: "tree-id" })
  const worker = fake.prompts[0].text
  assert.match(worker, /Approved step contract/)
  assert.match(worker, /Scope: src\/x\.js/)
  assert.match(worker, /Acceptance criteria:\n- works/)
  assert.match(worker, /Current working tree ID \(exact\): tree-id/)
  assert.match(worker, /Objective: Do the step/)

  await host.work({
    kind: "fix",
    step,
    plan: { task: "t", steps: [step] },
    brief: stepBrief,
    candidateTree: "tree-id",
    findings: [{ id: "C1", kind: "check", summary: 'configured check "unit" failed', tail: "SCOPED_CHECK_TAIL" }],
  })
  const fixer = fake.prompts[1].text
  assert.match(fixer, /Approved step contract/)
  assert.match(fixer, /Current working tree ID \(exact\): tree-id/)
  assert.match(fixer, /check output tail:\n {4}SCOPED_CHECK_TAIL/)
})

test("sessions are kept by default and removed when configured", async () => {
  const fake = fakeCtx()
  const host = createOpencodeHost({
    ctx: fake.ctx,
    config: parseConfig(options),
    parentSessionID: "parent",
    repoRoot: os.tmpdir(),
  })
  await host.plan({ task: "x" })
  assert.equal(fake.removed.length, 0)

  const fake2 = fakeCtx()
  const host2 = createOpencodeHost({
    ctx: fake2.ctx,
    config: parseConfig({ ...options, keepSessions: false }),
    parentSessionID: "parent",
    repoRoot: os.tmpdir(),
  })
  await host2.plan({ task: "x" })
  assert.equal(fake2.removed.length, 1)
})

test("status receipts are synthetic parent messages, not prompts", async () => {
  const fake = fakeCtx()
  const host = createOpencodeHost({
    ctx: fake.ctx,
    config: parseConfig(options),
    parentSessionID: "parent",
    repoRoot: os.tmpdir(),
  })
  await host.notify("relay: hello")
  assert.equal(fake.synthetics.length, 1)
  assert.equal(fake.synthetics[0].sessionID, "parent")
  assert.equal(fake.synthetics[0].resume, false)
  assert.match(fake.synthetics[0].text, /relay: hello/)
  assert.equal(fake.prompts.length, 0)
})

test("assistant extraction uses only the final message after the prompt", () => {
  const transcript = [
    { id: "old", type: "user" },
    { id: "old-a", type: "assistant", finish: "stop", content: [{ type: "text", text: "old answer" }] },
    { id: "msg_1", type: "user" },
    {
      id: "a1",
      type: "assistant",
      finish: "tool-calls",
      content: [{ type: "text", text: "working" }, { type: "tool", id: "t1" }],
    },
    {
      id: "a2",
      type: "assistant",
      finish: "stop",
      content: [{ type: "text", text: "first" }, { type: "text", text: "second" }],
    },
  ]
  assert.equal(extractFinalAssistant(transcript, "msg_1"), "first\nsecond")
})

test("assistant extraction rejects errors, length stops and empty results", () => {
  assert.throws(
    () => extractFinalAssistant([{ type: "user" }, { type: "assistant", finish: "length", content: [{ type: "text", text: "x" }] }], undefined),
    (error) => error.code === "incomplete_result",
  )
  assert.throws(
    () =>
      extractFinalAssistant(
        [{ type: "user" }, { type: "assistant", finish: "stop", error: { message: "bad key" }, content: [] }],
        undefined,
      ),
    (error) => error.code === "session_error" && /bad key/.test(error.message),
  )
  assert.equal(extractFinalAssistant([{ type: "user" }], undefined), null)
  assert.equal(extractFinalAssistant([], undefined), null)
})

test("command arguments survive both raw and pre-split prompt text", () => {
  assert.equal(commandArgs("/relay-plan add a --json flag", "relay-plan"), "add a --json flag")
  assert.equal(commandArgs("add a --json flag", "relay-plan"), "add a --json flag")
  assert.equal(commandArgs("/relay-run", "relay-run"), "")
  assert.equal(commandArgs("/relay-run extra", "relay-run"), "extra")
})

test("the plan receipt is short and points at the approval step", () => {
  const message = planMessage(
    { steps: [{ id: "S1", title: "one" }, { id: "S2", title: "two" }] },
    { commit: "a".repeat(40), tree: "b".repeat(40) },
    "c".repeat(64),
  )
  assert.match(message, /2 step/)
  assert.match(message, /S1 — one/)
  assert.match(message, /\/relay-run/)
  assert.ok(message.length < 600)
})

function commandCtx(storage = new Map(), synthetics = []) {
  const commands = []
  return {
    commands,
    ctx: {
      location: { directory: os.tmpdir() },
      options: {},
      command: { transform: async (callback) => callback({ add: (definition) => commands.push(definition) }) },
      storage: {
        get: async (key) => storage.get(key),
        set: async (key, value) => storage.set(key, value),
        remove: async (key) => storage.delete(key),
      },
      session: {
        synthetic: async (input) => synthetics.push(input),
      },
    },
  }
}

test("setup registers both commands and reports invalid options without running", async () => {
  const { ctx, commands } = commandCtx()
  await definition.setup(ctx)
  assert.deepEqual(commands.map((command) => command.name), ["relay-plan", "relay-run"])

  const synthetics = []
  const bad = commandCtx(new Map(), synthetics)
  bad.ctx.options = {}
  await definition.setup(bad.ctx)
  await bad.commands[0].execute({ sessionID: "parent", prompt: { text: "/relay-plan do it" } })
  assert.equal(synthetics.length, 1)
  assert.match(synthetics[0].text, /invalid_config/)
})

test("planning outside a git repository fails without storing a plan", async () => {
  const storage = new Map()
  const synthetics = []
  const { ctx, commands } = commandCtx(storage, synthetics)
  ctx.options = options
  await definition.setup(ctx)
  await commands[0].execute({ sessionID: "parent", prompt: { text: "/relay-plan do it" } })
  assert.equal(storage.size, 0)
  assert.ok(synthetics.some((message) => /not_a_git_repository/.test(message.text)))
})
