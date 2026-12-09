import test from "node:test"
import assert from "node:assert/strict"

import { parseDecision } from "../src/core/decision.js"
import { parseReview } from "../src/core/review.js"

test("step decisions accept only pending IDs", () => {
  assert.deepEqual(parseDecision('{"action":"run-step","stepId":"S2"}', { phase: "step", allowedSteps: ["S2"] }), {
    action: "run-step",
    stepId: "S2",
    reason: undefined,
  })
  assert.throws(
    () => parseDecision('{"action":"run-step","stepId":"S9"}', { phase: "step", allowedSteps: ["S2"] }),
    /not pending/,
  )
  assert.throws(() => parseDecision('{"action":"fix","findingIds":["F1"]}', { phase: "step", allowedSteps: ["S2"] }), /not valid/)
  assert.throws(() => parseDecision("not json", { phase: "step", allowedSteps: ["S2"] }), /did not return JSON/)
})

test("fix decisions are bound to open blocker IDs", () => {
  const allowedFindings = ["F1", "C1"]
  assert.deepEqual(parseDecision('{"action":"fix","findingIds":["F1","F1"]}', { phase: "fix", allowedFindings }), {
    action: "fix",
    findingIds: ["F1"],
    reason: undefined,
  })
  assert.throws(
    () => parseDecision('{"action":"fix","findingIds":["F9"]}', { phase: "fix", allowedFindings }),
    /not an open blocker/,
  )
  assert.throws(() => parseDecision('{"action":"fix","findingIds":[]}', { phase: "fix", allowedFindings }), /non-empty/)
  assert.throws(
    () => parseDecision('{"action":"run-step","stepId":"S1"}', { phase: "fix", allowedFindings }),
    /not valid/,
  )
})

test("stop is accepted in both phases only with an action", () => {
  assert.deepEqual(parseDecision('{"action":"stop","reason":"need a human"}', { phase: "step", allowedSteps: ["S1"] }), {
    action: "stop",
    reason: "need a human",
  })
  assert.throws(() => parseDecision('{"action":"finish"}', { phase: "step", allowedSteps: ["S1"] }), /unknown decision action/)
})

test("review parsing normalises findings and refuses contradictions", () => {
  const review = parseReview(
    '```json\n{"verdict":"changes_requested","findings":[{"summary":"off by one","file":"a.js","severity":"minor"},{"summary":"no test"}]}\n```',
  )
  assert.equal(review.verdict, "changes_requested")
  assert.deepEqual(review.findings.map((finding) => finding.id), ["F1", "F2"])
  assert.equal(review.findings[0].severity, "minor")
  assert.equal(review.findings[1].severity, "blocking")

  assert.deepEqual(parseReview('{"verdict":"approve","findings":[]}'), { verdict: "approve", findings: [] })
  assert.deepEqual(parseReview('{"verdict":"approve"}'), { verdict: "approve", findings: [] })

  assert.throws(() => parseReview('{"verdict":"approve","findings":[{"summary":"but wait"}]}'), /approved while reporting/)
  assert.throws(() => parseReview('{"verdict":"changes_requested","findings":[]}'), /without findings/)
  assert.throws(() => parseReview('{"verdict":"lgtm"}'), /unknown review verdict/)
  assert.throws(() => parseReview('{"verdict":"changes_requested","findings":[{}]}'), /needs a summary/)
})
