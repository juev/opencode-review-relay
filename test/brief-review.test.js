import test from "node:test"
import assert from "node:assert/strict"

import { parseBrief } from "../src/core/brief.js"
import { advisoryFindings, blockingFindings, parseReview } from "../src/core/review.js"

const stepBrief = {
  action: "proceed",
  objective: "Implement the JSON flag",
  approach: ["Parse the flag", "Thread it through output"],
  guardrails: ["Leave existing output unchanged"],
  verification: ["Run the CLI test"],
}

test("a step brief carries bounded guidance and no scope or acceptance", () => {
  const brief = parseBrief(JSON.stringify(stepBrief), { phase: "step" })
  assert.deepEqual(brief, stepBrief)
  assert.equal(brief.findingIds, undefined)
})

test("brief fields other than the allowed ones fail closed", () => {
  for (const field of ["scope", "acceptance", "steps", "verdict", "task", "approved"]) {
    assert.throws(
      () => parseBrief(JSON.stringify({ ...stepBrief, [field]: "model supplied" }), { phase: "step" }),
      new RegExp(`brief field "${field}" is not allowed`),
    )
  }
  assert.throws(
    () => parseBrief(JSON.stringify({ ...stepBrief, findingIds: ["F1"] }), { phase: "step" }),
    /findingIds.*not allowed/,
  )
})

test("a brief needs a concrete objective, approach, guardrails and verification", () => {
  assert.throws(() => parseBrief(JSON.stringify({ ...stepBrief, objective: "  " }), { phase: "step" }), /non-empty/)
  assert.throws(() => parseBrief(JSON.stringify({ ...stepBrief, approach: [] }), { phase: "step" }), /at least 1/)
  assert.throws(() => parseBrief(JSON.stringify({ ...stepBrief, guardrails: [] }), { phase: "step" }), /at least 1/)
  assert.throws(() => parseBrief(JSON.stringify({ ...stepBrief, verification: [] }), { phase: "step" }), /at least 1/)
  assert.throws(
    () => parseBrief(JSON.stringify({ ...stepBrief, approach: Array(7).fill("x") }), { phase: "step" }),
    /more than 6/,
  )
  assert.throws(
    () => parseBrief(JSON.stringify({ ...stepBrief, objective: "x".repeat(601) }), { phase: "step" }),
    /longer than 600/,
  )
})

test("a stop brief is a safe stop with a reason and nothing else", () => {
  assert.deepEqual(parseBrief('{"action":"stop","reason":"the task is ambiguous"}', { phase: "step" }), {
    action: "stop",
    reason: "the task is ambiguous",
  })
  assert.throws(() => parseBrief('{"action":"stop"}', { phase: "fix", allowedFindings: ["F1"] }), /expected string/)
  assert.throws(
    () => parseBrief(JSON.stringify({ ...stepBrief, action: "stop", reason: "stop" }), { phase: "step" }),
    /not allowed/,
  )
  assert.throws(() => parseBrief('{"action":"finish"}', { phase: "step" }), /unknown brief action/)
  assert.throws(() => parseBrief("not json", { phase: "step" }), /did not return JSON/)
})

test("a fix brief may select only a bounded subset of open blockers", () => {
  const fixBrief = { ...stepBrief, findingIds: ["F2", "F1", "F2"] }
  const parsed = parseBrief(JSON.stringify(fixBrief), { phase: "fix", allowedFindings: ["F1", "F2"] })
  assert.deepEqual(parsed.findingIds, ["F2", "F1"])

  const all = parseBrief(JSON.stringify({ ...stepBrief }), { phase: "fix", allowedFindings: ["F1", "F2"] })
  assert.deepEqual(all.findingIds, ["F1", "F2"])

  for (const findingIds of [["F9"], [], "F1", ["F1", "F2", "F3"]]) {
    assert.throws(
      () => parseBrief(JSON.stringify({ ...stepBrief, findingIds }), { phase: "fix", allowedFindings: ["F1", "F2"] }),
      /findingIds/,
    )
  }
  assert.throws(() => parseBrief(JSON.stringify(stepBrief), { phase: "fix", allowedFindings: [] }), /without open blockers/)
})

test("review severity separates blocking defects from advisory polish", () => {
  const review = parseReview(
    JSON.stringify({
      verdict: "changes_requested",
      findings: [
        { severity: "minor", summary: "naming could be clearer", file: "a.js" },
        { severity: "nit", summary: "extra blank line" },
        { summary: "the flag is ignored", instruction: "parse it" },
      ],
    }),
  )
  assert.deepEqual(
    blockingFindings(review).map((finding) => finding.id),
    ["F3"],
  )
  assert.deepEqual(
    advisoryFindings(review).map((finding) => finding.id),
    ["F1", "F2"],
  )
})

test("approve may carry advisory findings only", () => {
  const review = parseReview(
    JSON.stringify({
      verdict: "approve",
      findings: [
        { severity: "minor", summary: "optional test would help" },
        { severity: "nit", file: "a.js", summary: "trailing whitespace" },
      ],
    }),
  )
  assert.equal(review.verdict, "approve")
  assert.equal(review.findings.length, 2)

  assert.throws(
    () => parseReview(JSON.stringify({ verdict: "approve", findings: [{ severity: "blocking", summary: "broken" }] })),
    /approved with a blocking finding/,
  )
  assert.throws(
    () => parseReview(JSON.stringify({ verdict: "approve", findings: [{ summary: "defaults to blocking" }] })),
    /approved with a blocking finding/,
  )
})

test("changes_requested must carry at least one blocking finding", () => {
  assert.throws(
    () =>
      parseReview(
        JSON.stringify({ verdict: "changes_requested", findings: [{ severity: "minor", summary: "polish only" }] }),
      ),
    /without a blocking finding/,
  )
  assert.throws(() => parseReview('{"verdict":"changes_requested","findings":[]}'), /without a blocking finding/)
  assert.throws(() => parseReview('{"verdict":"lgtm"}'), /unknown review verdict/)
  assert.throws(
    () => parseReview('{"verdict":"changes_requested","findings":[{"severity":"urgent","summary":"x"}]}'),
    /unknown severity/,
  )
})
