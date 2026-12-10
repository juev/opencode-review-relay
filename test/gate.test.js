import test from "node:test"
import assert from "node:assert/strict"

import { evaluateGate } from "../src/core/gate.js"

const good = {
  baselineTree: "base",
  candidateTree: "cand",
  steps: [{ id: "S1", status: "done" }],
  checks: [{ name: "unit", ok: true }],
  review: { verdict: "approve", findings: [] },
  diffTruncated: false,
}

test("the gate approves only a complete, checked, clean candidate", () => {
  assert.deepEqual(evaluateGate(good), { approved: true, blockers: [] })
})

test("the gate reports every blocker instead of the first", () => {
  const result = evaluateGate({
    ...good,
    candidateTree: "base",
    steps: [{ id: "S1", status: "done" }, { id: "S2", status: "working" }],
    checks: [{ name: "unit", ok: false }],
    review: { verdict: "changes_requested", findings: [{ id: "F1" }] },
    diffTruncated: true,
  })
  assert.equal(result.approved, false)
  assert.deepEqual(result.blockers.map((blocker) => blocker.code).sort(), [
    "checks_failed",
    "diff_truncated",
    "empty_candidate",
    "review_not_approved",
    "steps_incomplete",
  ])
})

test("missing checks cannot approve", () => {
  const result = evaluateGate({ ...good, checks: [] })
  assert.equal(result.approved, false)
  assert.equal(result.blockers[0].code, "checks_missing")
})

test("advisory findings do not block, blocking findings do", () => {
  const advisory = evaluateGate({
    ...good,
    review: {
      verdict: "approve",
      findings: [{ id: "F1", severity: "minor", summary: "optional polish" }],
    },
  })
  assert.deepEqual(advisory, { approved: true, blockers: [] })

  const blocking = evaluateGate({
    ...good,
    review: { verdict: "approve", findings: [{ id: "F1", severity: "blocking", summary: "broken" }] },
  })
  assert.equal(blocking.approved, false)
  assert.ok(blocking.blockers.some((blocker) => blocker.code === "review_not_approved"))
})

test("missing findings or an unknown severity cannot approve", () => {
  for (const findings of [undefined, [{ severity: "unknown" }]]) {
    assert.equal(evaluateGate({ ...good, review: { verdict: "approve", findings } }).approved, false)
  }
})
