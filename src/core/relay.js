/**
 * Sequential relay state machine. Host-neutral: it only reads a tree, asks for
 * a diff, runs checks, and calls role ports that return text.
 */

import { RelayError, RelayStop, fail } from "../errors.js"
import { parseDecision } from "./decision.js"
import { evaluateGate } from "./gate.js"
import { parseReview } from "./review.js"

/**
 * @typedef {{ id: string, title: string, scope: string, acceptance: string[], status: string, fixes: number }} RelayStep
 * @typedef {{ id: string, kind: string, summary: string, file?: string, tail?: string, instruction?: string }} Blocker
 * @typedef {{ step: string, status: string, tree: string, checks: string, findings: number, fixes: number }} Receipt
 */

/**
 * @param {{
 *   plan: { task: string, steps: Array<{ id: string, title: string, scope: string, acceptance: string[] }> },
 *   baseline: { commit: string, tree: string },
 *   config: { maxFixRounds: number, maxDiffBytes: number, fixer: boolean },
 *   env: {
 *     tree(baseTree: string): Promise<string>,
 *     snapshot(input: { baseTree: string, maxBytes: number }): Promise<{ tree: string, diff: { text: string, truncated: boolean, files: Array<{ status: string, path: string }> } }>,
 *     checks(): Promise<Array<{ name: string, ok: boolean, tail: string }>>,
 *   },
 *   ports: {
 *     decide(input: object): Promise<string>,
 *     work(input: object): Promise<void>,
 *     review(input: object): Promise<string>,
 *     note?(text: string): void,
 *   },
 * }} input
 */
export async function runRelay(input) {
  const { plan, baseline, config, env, ports } = input
  const note = ports.note ?? (() => {})

  /** @type {RelayStep[]} */
  const steps = plan.steps.map((step) => ({ ...step, status: "pending", fixes: 0 }))
  /** @type {Receipt[]} */
  const receipts = []

  const tree = () => env.tree(baseline.tree)
  let candidate = await tree()
  if (candidate !== baseline.tree) {
    throw new RelayError("stale_baseline", "the working tree no longer matches the approved baseline")
  }

  let fixRounds = 0
  /** @type {{ review: ReturnType<typeof parseReview>, checks: Array<{ name: string, ok: boolean, tail: string }>, truncated: boolean } | null} */
  let last = null

  const assertTree = async (expected, when) => {
    const actual = await tree()
    if (actual !== expected) {
      throw new RelayError("stale_tree", `the working tree changed ${when}`)
    }
    return actual
  }

  const runChecks = async () => {
    const results = await env.checks()
    const after = await tree()
    if (after !== candidate) {
      throw new RelayError("stale_tree", "the working tree changed while checks were running")
    }
    return results
  }

  const runReview = async () => {
    await assertTree(candidate, "before review")
    const snapshot = await env.snapshot({ baseTree: baseline.tree, maxBytes: config.maxDiffBytes })
    if (snapshot.tree !== candidate) {
      throw new RelayError("stale_tree", "the candidate changed before the reviewer ran")
    }
    const text = await ports.review({
      plan,
      steps: steps.filter((step) => step.status !== "pending"),
      diff: snapshot.diff.text,
      truncated: snapshot.diff.truncated,
      files: snapshot.diff.files,
    })
    let review
    try {
      review = parseReview(text)
    } catch (error) {
      if (error instanceof TypeError) fail("malformed_review", `reviewer result rejected: ${error.message}`)
      throw error
    }
    await assertTree(candidate, "while the reviewer ran")
    return { review, truncated: snapshot.diff.truncated }
  }

  const observe = async () => {
    const checks = await runChecks()
    const { review, truncated } = await runReview()
    return { checks, review, truncated }
  }

  const blockersFor = (review, checks, truncated, includeChecks) => {
    /** @type {Blocker[]} */
    const blockers = review.findings.map((finding) => ({
      id: finding.id,
      kind: "review",
      summary: finding.summary,
      file: finding.file,
      instruction: finding.instruction,
    }))
    if (includeChecks) {
      checks
        .filter((check) => !check.ok)
        .forEach((check, index) => {
          blockers.push({
            id: `C${index + 1}`,
            kind: "check",
            summary: `configured check "${check.name}" failed`,
            tail: check.tail,
          })
        })
    }
    if (truncated) {
      blockers.push({
        id: "D1",
        kind: "diff",
        summary: "the cumulative diff exceeds maxDiffBytes and was truncated",
      })
    }
    return blockers
  }

  const decide = async (input, phase, allowed) => {
    const text = await ports.decide(input)
    try {
      return phase === "step"
        ? parseDecision(text, { phase, allowedSteps: allowed })
        : parseDecision(text, { phase, allowedFindings: allowed })
    } catch (error) {
      if (error instanceof TypeError) fail("malformed_decision", `orchestrator result rejected: ${error.message}`)
      throw error
    }
  }

  const repair = async (step, { includeChecks = true } = {}) => {
    const label = step?.id ?? "final"
    let outcome = await observe()
    while (true) {
      const blockers = blockersFor(outcome.review, outcome.checks, outcome.truncated, includeChecks)
      if (blockers.length === 0) return outcome
      note(`relay: ${label} review found ${blockers.length} blocker(s)`)
      if (!config.fixer) {
        fail("fixer_not_configured", `${label}: ${blockers.length} blocker(s) but no fixer role is configured`)
      }
      if (fixRounds >= config.maxFixRounds) {
        fail("fix_exhausted", `${label}: fix budget of ${config.maxFixRounds} exhausted`, {
          blockers: blockers.map((blocker) => blocker.id),
        })
      }
      const allowedFindings = blockers.map((blocker) => blocker.id)
      const decision = await decide(
        { phase: "fix", plan, receipts, blockers, allowedFindings },
        "fix",
        allowedFindings,
      )
      if (decision.action === "stop") throw new RelayStop(decision.reason)
      const selected = blockers.filter((blocker) => decision.findingIds.includes(blocker.id))
      const before = await assertTree(candidate, "before the fixer ran")
      await ports.work({ kind: "fix", step, plan, findings: selected, checks: outcome.checks })
      const after = await tree()
      if (after === before) {
        fail("no_progress", `${label}: fix for ${selected.map((item) => item.id).join(", ")} changed nothing`)
      }
      candidate = after
      fixRounds += 1
      if (step) step.fixes += 1
      note(`relay: ${label} fix ${step ? step.fixes : fixRounds} applied`)
      outcome = await observe()
    }
  }

  while (true) {
    const pending = steps.filter((step) => step.status === "pending")
    if (pending.length === 0) break
    const allowedSteps = pending.map((step) => step.id)
    const decision = await decide({ phase: "step", plan, receipts, allowedSteps }, "step", allowedSteps)
    if (decision.action === "stop") throw new RelayStop(decision.reason)

    const step = steps.find((item) => item.id === decision.stepId)
    if (!step) fail("malformed_decision", `orchestrator chose unknown step ${decision.stepId}`)

    step.status = "working"
    await assertTree(candidate, `before step ${step.id}`)
    const before = candidate
    await ports.work({ kind: "step", step, plan })
    const after = await tree()
    if (after === before) fail("no_progress", `${step.id}: the worker changed nothing`)
    candidate = after
    note(`relay: ${step.id} worker finished (tree ${short(candidate)})`)

    const outcome = await repair(step, { includeChecks: pending.length === 1 })
    step.status = "done"
    last = outcome
    const receipt = {
      step: step.id,
      status: "done",
      tree: short(candidate),
      checks: outcome.checks.every((check) => check.ok) ? "pass" : "fail",
      findings: outcome.review.findings.length,
      fixes: step.fixes,
    }
    receipts.push(receipt)
    note(
      `relay: ${step.id} done — checks ${receipt.checks}, findings ${receipt.findings}, fixes ${receipt.fixes}`,
    )
  }

  await assertTree(candidate, "before approval")
  const gate = evaluateGate({
    baselineTree: baseline.tree,
    candidateTree: candidate,
    steps,
    checks: last?.checks ?? [],
    review: last?.review ?? null,
    diffTruncated: last?.truncated ?? true,
  })
  if (!gate.approved) {
    fail("gate_blocked", gate.blockers.map((blocker) => blocker.message).join("; "), { blockers: gate.blockers })
  }

  return {
    status: "approved",
    candidateTree: candidate,
    baselineTree: baseline.tree,
    steps: steps.map((step) => ({ id: step.id, status: step.status, fixes: step.fixes })),
    receipts,
    checks: last?.checks ?? [],
    review: last?.review ?? null,
    fixRounds,
    diffTruncated: last?.truncated ?? false,
  }
}

/**
 * @param {string} tree
 */
function short(tree) {
  return tree.slice(0, 12)
}
