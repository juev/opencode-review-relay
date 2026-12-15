import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"

import { REVIEWER_PERMISSIONS, WRITER_PERMISSIONS, createOpencodeHost, extractFinalAssistant } from "../src/adapter/opencode.js"
import { parseConfig } from "../src/config.js"

const options = {
  roles: {
    worker: { provider: "flash", model: "flash-2" },
    fixer: { provider: "flash", model: "flash-2-fix" },
    reviewer: { provider: "sol", model: "sol-1" },
  },
  checks: [{ name: "unit", command: "true" }],
}

const step = { id: "S1", title: "Do it", scope: "src/x.js", acceptance: ["works"] }

function fakeCtx() {
  const created = []
  const prompts = []
  const synthetics = []
  const removed = []
  const entries = []
  const sessions = new Map()
  let seq = 0

  const ctx = {
    location: { directory: os.tmpdir() },
    session: {
      instructions: {
        entry: {
          async put(input) {
            entries.push(input)
          },
        },
      },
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
            content: [{ type: "text", text: "ok" }],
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
  }
  return { ctx, created, prompts, synthetics, removed, entries }
}

test("role sessions use their models and the real checkout directory, never a parent link", async () => {
  const fake = fakeCtx()
  const root = os.tmpdir()
  const host = createOpencodeHost({ ctx: fake.ctx, config: parseConfig(options), parentSessionID: "parent", repoRoot: root })

  await host.work({ kind: "step", step, plan: { task: "t", steps: [step] }, candidateTree: "tree-id" })
  await host.work({
    kind: "fix",
    step: null,
    plan: { task: "t", steps: [step] },
    findings: [],
    candidateTree: "tree-id",
  })
  await host.review({ plan: { task: "t", steps: [] }, steps: [], diff: "diff", truncated: false, files: [] })
  assert.deepEqual(fake.created[0].model, { providerID: "flash", id: "flash-2" })
  assert.deepEqual(fake.created[1].model, { providerID: "flash", id: "flash-2-fix" })
  assert.deepEqual(fake.created[2].model, { providerID: "sol", id: "sol-1" })

  // Reviewers lose writes and shell; workers and fixers lose shell but keep writes.
  assert.deepEqual(fake.created[2].permissions, REVIEWER_PERMISSIONS)
  assert.deepEqual(fake.created[0].permissions, WRITER_PERMISSIONS)
  assert.deepEqual(fake.created[1].permissions, WRITER_PERMISSIONS)

  for (const session of fake.created) {
    assert.deepEqual(session.location, { directory: root })
    // No native parentID: child reports must never be forwarded to the parent.
    assert.equal(session.parentID, undefined)
    assert.equal(session.metadata.relay.parentSessionID, "parent")
  }

  assert.equal(fake.created.length, 3)
})

test("only the first step repair reuses its author; later and final fixes use fresh sessions", async () => {
  const fake = fakeCtx()
  const config = parseConfig({ ...options, keepSessions: false })
  const host = createOpencodeHost({ ctx: fake.ctx, config, parentSessionID: "parent", repoRoot: os.tmpdir(), rules: "original rules" })
  const input = { step, plan: { task: "t", steps: [step] }, candidateTree: "tree", findings: [] }
  await host.work({ ...input, kind: "step" })
  assert.equal(fake.removed.length, 0)
  await host.work({ ...input, kind: "fix" })
  await host.work({ ...input, kind: "fix" })
  await host.work({ ...input, kind: "fix", step: null })
  await host.dispose()
  assert.deepEqual(fake.prompts.map((p) => p.metadata?.relay?.phase), ["work", "fix", "fix", "fix"])
  assert.deepEqual(fake.prompts.map((p) => p.sessionID), ["ses_1", "ses_1", "ses_2", "ses_3"])
  assert.deepEqual(fake.entries.map((e) => e.sessionID), ["ses_1", "ses_2", "ses_3"])
  assert.deepEqual(fake.removed.map((s) => s.sessionID), ["ses_1", "ses_2", "ses_3"])
})

test("parallel reviews retain the step, integration is not attributed to the last step", async () => {
  const fake = fakeCtx()
  const host = createOpencodeHost({ ctx: fake.ctx, config: parseConfig(options), parentSessionID: "parent", repoRoot: os.tmpdir() })
  for (const focus of ["requirements", "code", "integration"]) {
    await host.review({ focus, plan: { task: "t" }, steps: [step], diff: "", files: [] })
  }
  assert.deepEqual(fake.prompts.map((p) => p.metadata?.relay?.step), ["S1", "S1", null])
})

test("role profiles only deny, so operator denials are never overridden", () => {
  for (const profile of [REVIEWER_PERMISSIONS, WRITER_PERMISSIONS]) {
    assert.ok(profile.every((rule) => rule.effect === "deny"), "no allow rule may be appended after the agent's rules")
    assert.ok(
      !profile.some((rule) => rule.action === "*" && rule.resource === "*"),
      "no wildcard rule: it would also override narrower operator rules",
    )
    assert.ok(
      profile.some((rule) => rule.action === "external_directory" && rule.effect === "deny"),
      "reads and writes stay in the stage",
    )
  }
  assert.ok(REVIEWER_PERMISSIONS.some((rule) => rule.action === "edit" && rule.effect === "deny"))
  assert.ok(!WRITER_PERMISSIONS.some((rule) => rule.action === "edit"), "writers keep edit")
  for (const profile of [REVIEWER_PERMISSIONS, WRITER_PERMISSIONS]) {
    for (const action of ["shell", "subagent", "webfetch", "websearch", "artifact_publish", "question"]) {
      assert.ok(profile.some((rule) => rule.action === action && rule.effect === "deny"), `${action} is denied`)
    }
  }
})

test("worker and fixer prompts carry the trusted contract, exact tree", async () => {
  const fake = fakeCtx()
  const host = createOpencodeHost({
    ctx: fake.ctx,
    config: parseConfig(options),
    parentSessionID: "parent",
    repoRoot: os.tmpdir(),
  })

  await host.work({ kind: "step", step, plan: { task: "t", steps: [step] }, candidateTree: "tree-id" })
  const worker = fake.prompts[0].text
  assert.match(worker, /Approved step contract/)
  assert.match(worker, /Scope: src\/x\.js/)
  assert.match(worker, /Acceptance criteria:\n- works/)
  assert.match(worker, /Current working tree ID \(exact\): tree-id/)

  await host.work({
    kind: "fix",
    step,
    plan: { task: "t", steps: [step] },
    candidateTree: "tree-id",
    findings: [{ id: "C1", kind: "check", summary: 'configured check "unit" failed', tail: "SCOPED_CHECK_TAIL" }],
  })
  const fixer = fake.prompts[1].text
  assert.match(fixer, /Approved step contract/)
  assert.match(fixer, /Current working tree ID \(exact\): tree-id/)
  assert.match(fixer, /check output tail:\n {4}SCOPED_CHECK_TAIL/)

  await host.work({
    kind: "fix",
    step: null,
    plan: { task: "t", steps: [step, { ...step, id: "S2", scope: "src/y.js", acceptance: ["combined behavior"] }] },
    candidateTree: "tree-id",
    findings: [],
  })
  assert.match(fake.prompts[2].text, /Approved plan for the final candidate/)
  assert.match(fake.prompts[2].text, /src\/x\.js/)
  assert.match(fake.prompts[2].text, /src\/y\.js[\s\S]+combined behavior/)
})

test("captured rules reach role sessions once as a session instruction entry", async () => {
  const fake = fakeCtx()
  const host = createOpencodeHost({
    ctx: fake.ctx,
    config: parseConfig(options),
    parentSessionID: "parent",
    repoRoot: os.tmpdir(),
    rules: "GLOBAL_RULE\n\nPROJECT_RULE",
  })
  await host.work({ kind: "step", step, plan: { task: "t", steps: [step] }, candidateTree: "tree-id" })
  assert.equal(fake.entries.length, 1, "one instruction entry per role session")
  assert.equal(fake.entries[0].sessionID, "ses_1")
  assert.equal(fake.entries[0].key, "relay-plan-rules")
  assert.match(fake.entries[0].value, /GLOBAL_RULE\n\nPROJECT_RULE/)
  assert.match(fake.entries[0].value, /approved Plan/, "the block names its provenance")
  assert.doesNotMatch(fake.prompts[0].text, /GLOBAL_RULE|PROJECT_RULE/, "rules are system state, not duplicated in the prompt")
})

test("an empty rule set still marks the role session for the context filter", async () => {
  const fake = fakeCtx()
  const host = createOpencodeHost({
    ctx: fake.ctx,
    config: parseConfig(options),
    parentSessionID: "parent",
    repoRoot: os.tmpdir(),
    rules: "",
  })
  await host.work({ kind: "step", step, plan: { task: "t", steps: [step] }, candidateTree: "tree-id" })
  assert.equal(fake.entries.length, 1)
  assert.equal(fake.entries[0].key, "relay-plan-rules")
  assert.equal(fake.entries[0].value, "", "empty rules still mark the session")
})

test("a host without session instructions fails the run instead of running without rules", async () => {
  const fake = fakeCtx()
  delete fake.ctx.session.instructions
  const host = createOpencodeHost({
    ctx: fake.ctx,
    config: parseConfig(options),
    parentSessionID: "parent",
    repoRoot: os.tmpdir(),
    rules: "PROJECT_RULE",
  })
  await assert.rejects(
    host.work({ kind: "step", step, plan: { task: "t", steps: [step] }, candidateTree: "tree-id" }),
    (error) => error.code === "host_instructions_unavailable",
  )
  assert.equal(fake.prompts.length, 0, "no model request runs without the approved rules")
})

test("sessions are kept by default and removed when configured", async () => {
  const fake = fakeCtx()
  const host = createOpencodeHost({
    ctx: fake.ctx,
    config: parseConfig(options),
    parentSessionID: "parent",
    repoRoot: os.tmpdir(),
  })
  await host.work({ kind: "step", step, plan: { task: "t", steps: [step] }, candidateTree: "tree-id" })
  assert.equal(fake.removed.length, 0)

  const fake2 = fakeCtx()
  const host2 = createOpencodeHost({
    ctx: fake2.ctx,
    config: parseConfig({ ...options, keepSessions: false }),
    parentSessionID: "parent",
    repoRoot: os.tmpdir(),
  })
  await host2.work({ kind: "step", step, plan: { task: "t", steps: [step] }, candidateTree: "tree-id" })
  await host2.dispose()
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
