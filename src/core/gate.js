/** Approval gate. The only place that can produce `approved`. */

/**
 * @param {{
 *   baselineTree: string,
 *   candidateTree: string,
 *   steps: Array<{ id: string, status: string }>,
 *   checks: Array<{ name: string, ok: boolean }>,
 *   review: { verdict: string, findings: Array<unknown> } | null,
 *   diffTruncated: boolean,
 *   fixExhausted?: boolean,
 * }} input
 * @returns {{ approved: boolean, blockers: Array<{ code: string, message: string }> }}
 */
export function evaluateGate(input) {
  const blockers = []

  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    blockers.push({ code: "steps_missing", message: "the plan has no steps" })
  } else if (input.steps.some((step) => step.status !== "done")) {
    blockers.push({ code: "steps_incomplete", message: "not every plan step is done" })
  }

  if (!input.candidateTree || input.candidateTree === input.baselineTree) {
    blockers.push({ code: "empty_candidate", message: "the candidate tree equals the baseline tree" })
  }

  if (input.diffTruncated) {
    blockers.push({ code: "diff_truncated", message: "the cumulative diff was truncated" })
  }

  if (!Array.isArray(input.checks) || input.checks.length === 0) {
    blockers.push({ code: "checks_missing", message: "no operator-configured checks ran" })
  } else {
    const failed = input.checks.filter((check) => !check.ok)
    if (failed.length > 0) {
      blockers.push({
        code: "checks_failed",
        message: `checks failed: ${failed.map((check) => check.name).join(", ")}`,
      })
    }
  }

  if (!input.review || input.review.verdict !== "approve" || input.review.findings.length > 0) {
    blockers.push({ code: "review_not_approved", message: "the reviewer did not approve a clean candidate" })
  }

  if (input.fixExhausted) {
    blockers.push({ code: "fix_exhausted", message: "the fix budget was exhausted" })
  }

  return { approved: blockers.length === 0, blockers }
}
