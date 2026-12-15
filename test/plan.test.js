import test from "node:test"
import assert from "node:assert/strict"

import { canonicalJson, extractJson } from "../src/core/json.js"
import { parsePlan, pendingRecord, planHash, verifyPending } from "../src/core/plan.js"
import { hidePlanBlock } from "../src/plan-block.js"
import { planStatus } from "../src/run-command.js"

const task = "Add a --json flag to the CLI"

function plannerOutput(overrides = {}) {
  return JSON.stringify({
    steps: [
      {
        id: "S1",
        title: "Add the flag",
        scope: "src/cli.js argument parsing",
        acceptance: ["--json prints JSON", "existing output stays the same"],
      },
      {
        id: "S2",
        title: "Cover it with a test",
        scope: "test/cli.test.js",
        acceptance: ["a test asserts the JSON shape"],
      },
    ],
    ...overrides,
  })
}

test("rendered Markdown hides the Relay payload during streaming and after completion, but source keeps it", () => {
  const raw = "```relay-plan\n" + plannerOutput() + "\n```"
  const block = { raw, closed: true }
  assert.equal(hidePlanBlock({ raw: raw.slice(0, 25), closed: false }, { conceal: true }), true)
  assert.equal(hidePlanBlock(block, { conceal: true }), true)
  assert.equal(hidePlanBlock(block, { conceal: false }), false)
  assert.equal(block.raw, raw)
})

test("ordinary JSON and malformed plan examples stay visible", () => {
  for (const raw of ["```json\n" + plannerOutput() + "\n```", "```relay-plan\nbad\n```", '```relay-plan\n{"steps":[]}\n```']) {
    assert.equal(hidePlanBlock({ raw, closed: true }, { conceal: true }), false)
  }
})

test("the Relay hint follows the current answer and waits for both completion and idle", () => {
  const info = { id: "session", agent: "plan" }
  const part = { type: "text", text: "Описание\n```relay-plan\n{\"steps\":[" }
  const answer = { id: "a", type: "assistant", agent: "plan", content: [part] }
  const messages = [{ type: "user", text: task }, answer]
  const hint = status => planStatus(info, status, messages)
  assert.equal(hint("running"), "Формирую план Relay…")
  assert.equal(hint("idle"), undefined)
  part.text = "Описание\n```relay-plan\n" + plannerOutput() + "\n```"
  assert.equal(hint("idle"), undefined)
  Object.assign(answer, { finish: "stop", time: { completed: 42 } })
  assert.equal(hint("running"), "Формирую план Relay…")
  assert.match(hint("idle"), /\/relay-run/)
  for (const change of [{ agent: "build" }, { parentID: "parent" }, { fork: {} }, { revert: {} }]) {
    assert.equal(planStatus({ ...info, ...change }, "idle", messages), undefined)
  }
  for (const next of [{ type: "user" }, { type: "agent-switched" }, { ...answer, error: "cancelled" }]) {
    assert.equal(planStatus(info, "idle", [...messages, next]), undefined)
  }
  part.text = "```relay-plan\nbad\n```"
  assert.equal(hint("idle"), undefined)
})

test("canonicalJson sorts keys and drops undefined", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3] } }), '{"a":{"c":[3],"d":2},"b":1}')
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}')
  assert.throws(() => canonicalJson({ a: Number.NaN }), /non-finite/)
})

test("extractJson accepts plain, fenced and embedded objects", () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 })
  assert.deepEqual(extractJson('Here you go:\n```json\n{"a":1}\n```\nthanks'), { a: 1 })
  assert.deepEqual(extractJson('prefix {"a":{"b":2}} suffix'), { a: { b: 2 } })
  assert.throws(() => extractJson("no json here"), /no JSON/)
})

test("parsePlan binds the user task, not the planner echo", () => {
  const plan = parsePlan(plannerOutput(), { task, maxSteps: 5 })
  assert.equal(plan.format, "relay.plan.v1")
  assert.equal(plan.task, task)
  assert.equal(plan.steps.length, 2)
  assert.deepEqual(plan.steps[0].acceptance, ["--json prints JSON", "existing output stays the same"])
})

test("parsePlan rejects malformed plans", () => {
  assert.throws(() => parsePlan("not json", { task }), /did not return JSON/)
  assert.throws(() => parsePlan('{"steps":[]}', { task }), /at least one step/)
  assert.throws(
    () =>
      parsePlan(
        JSON.stringify({ steps: [{ id: "S1", title: "a", scope: "b", acceptance: ["c"] }, { id: "S1", title: "d", scope: "e", acceptance: ["f"] }] }),
        { task },
      ),
    /duplicate/,
  )
  assert.throws(() => parsePlan(JSON.stringify({ steps: [{ id: "1", title: "a", scope: "b", acceptance: ["c"] }] }), { task }), /invalid id/)
  assert.throws(() => parsePlan(JSON.stringify({ steps: [{ id: "S1", title: "a", scope: "b" }] }), { task }), /acceptance/)
  assert.throws(
    () => parsePlan(plannerOutput(), { task, maxSteps: 1 }),
    /more than 1 steps/,
  )
})

test("planHash is order-independent and sensitive to step changes", () => {
  const plan = parsePlan(plannerOutput(), { task })
  const reordered = {
    steps: plan.steps.map((step) => ({
      dependsOn: step.dependsOn,
      acceptance: step.acceptance,
      scope: step.scope,
      title: step.title,
      id: step.id,
    })),
    task: plan.task,
    format: plan.format,
  }
  assert.equal(planHash(plan), planHash(reordered))

  const changed = structuredClone(plan)
  changed.steps[1].scope = "somewhere else"
  assert.notEqual(planHash(plan), planHash(changed))
})

test("pending records verify bytes, hash, directory and session", () => {
  const plan = parsePlan(plannerOutput(), { task })
  const baseline = { commit: "a".repeat(40), tree: "b".repeat(40), branch: "main" }
  const record = pendingRecord(plan, baseline, "/repo", 1_700_000_000_000)

  const verified = verifyPending(record, { sessionID: "ses_1", directory: "/repo" })
  assert.equal(verified.plan.task, task)
  assert.equal(verified.baseline.commit, baseline.commit)

  const tampered = structuredClone(record)
  tampered.plan.steps[0].title = "sneaky"
  assert.throws(() => verifyPending(tampered, { sessionID: "ses_1", directory: "/repo" }), /bytes changed|hash does not match/)

  assert.throws(() => verifyPending(record, { sessionID: "ses_1", directory: "/other" }), /another directory/)
  assert.throws(() => verifyPending({ ...record, format: "nope" }, { sessionID: "ses_1", directory: "/repo" }), /unknown format/)
})
