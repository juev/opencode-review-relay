import test from "node:test"
import assert from "node:assert/strict"

import { advisoryFindings, blockingFindings, parseReview } from "../src/core/review.js"

test("review severity separates blocking defects from advisory polish", () => {
  const review = parseReview(
    JSON.stringify({
      verdict: "changes_requested",
      findings: [
        { severity: "minor", summary: "naming could be clearer", file: "a.js" },
        { severity: "nit", summary: "extra blank line" },
        { summary: "the flag is ignored", instruction: "parse it" },
        { severity: "medium", summary: "add coverage" },
        { severity: "low", summary: "clarify docs" },
      ],
    }),
  )
  assert.deepEqual(
    blockingFindings(review).map((finding) => finding.id),
    ["F3"],
  )
  assert.deepEqual(
    advisoryFindings(review).map((finding) => finding.id),
    ["F1", "F4", "F5"],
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
  assert.equal(review.findings[1].severity, "nit")
  assert.deepEqual(advisoryFindings(review), [review.findings[0]])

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
