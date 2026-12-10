/**
 * Sequential relay state machine. Host-neutral: it only reads a tree, asks for
 * a diff, runs checks, and calls role ports that return text.
 *
 * Step order is deterministic: the next pending plan step is chosen in code.
 * The tool-free orchestrator model authors a bounded guidance brief for every
 * implementation and repair; it never chooses IDs that control the gate.
 */

import { RelayError, RelayStop, fail } from "../errors.js"
import { parseBrief } from "./brief.js"
import { evaluateGate } from "./gate.js"
import { advisoryFindings, blockingFindings, parseReview } from "./review.js"

/**
 * @typedef {{ id: string, title: string, scope: string, acceptance: string[], status: string, fixes: number }} RelayStep
 * @typedef {{ id: string, kind: string, summary: string, file?: string, tail?: string, instruction?: string }} Blocker
 * @typedef {{ step: string, status: string, tree: string, checks: string, blocking: number, advisories: number, fixes: number }} Receipt
 */

/**
 * @param {{
 *   plan: { task: string, steps: Array<{ id: string, title: string, scope: string, acceptance: string[] }> },
 *   baseline: { commit: string, tree: string },
 *   initialCandidate?: string,
 *   checksRequired?: boolean,
 *   claimFix?: () => boolean,
 *   config: { maxFixRounds: number, maxDiffBytes: number, fixer: boolean },
 *   env: {
 *     tree(baseTree: string): Promise<string>,
 *     snapshot(input: { baseTree: string, maxBytes: number }): Promise<{ tree: string, diff: { text: string, truncated: boolean, files: Array<{ status: string, path: string }> } }>,
 *     checks(): Promise<Array<{ name: string, ok: boolean, tail: string }>>,
 *   },
 *   ports: {
 *     brief(input: object): Promise<string>,
 *     work(input: object): Promise<void>,
 *     review(input: object): Promise<string>,
 *     note?(text: string): void,
 *   },
 * }} input
 */
export async function runRelay(input) {
  const { plan, baseline, config, env, ports, initialCandidate, checksRequired = true, claimFix } = input
  const note = ports.note ?? (() => {})

  /** @type {RelayStep[]} */
  const steps = plan.steps.map((step) => ({ ...step, status: initialCandidate ? "done" : "pending", fixes: 0 }))
  /** @type {Receipt[]} */
  const receipts = []

  const tree = () => env.tree(baseline.tree)
  let candidate = await tree()
  if (candidate !== (initialCandidate ?? baseline.tree)) {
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
    const checks = checksRequired ? await runChecks() : []
    const { review, truncated } = await runReview()
    return { checks, review, truncated }
  }

  const blockersFor = (review, checks, truncated, includeChecks) => {
    /** @type {Blocker[]} */
    const blockers = blockingFindings(review).map((finding) => ({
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

  const brief = async (input, phase, allowedFindings) => {
    const text = await ports.brief(input)
    try {
      return parseBrief(text, { phase, allowedFindings })
    } catch (error) {
      if (error instanceof TypeError) fail("malformed_brief", `brief rejected: ${error.message}`)
      throw error
    }
  }

  const repair = async (step, { includeChecks = true } = {}) => {
    const label = step?.id ?? "final"
    let outcome = await observe()
    while (true) {
      const blockers = blockersFor(outcome.review, outcome.checks, outcome.truncated, includeChecks)
      if (blockers.length === 0) return outcome
      const advisoryCount = advisoryFindings(outcome.review).length
      note(
        `relay: ${label} review found ${blockers.length} blocking issue(s)` +
          (advisoryCount > 0 ? ` and ${advisoryCount} advisory finding(s)` : ""),
      )
      if (!config.fixer) {
        fail("fixer_not_configured", `${label}: ${blockers.length} blocker(s) but no fixer role is configured`)
      }
      if (fixRounds >= config.maxFixRounds) {
        fail("fix_exhausted", `${label}: fix budget of ${config.maxFixRounds} exhausted`, {
          blockers: blockers.map((blocker) => blocker.id),
        })
      }
      const allowedFindings = blockers.map((blocker) => blocker.id)
      // The brief author sees authoritative summaries and IDs, never raw check
      // logs or diff text. The fixer still receives the scoped output tail.
      const guidance = await brief(
        {
          phase: "fix",
          plan,
          step,
          receipts,
          candidateTree: candidate,
          blockers: blockers.map(({ id, kind, summary, file }) => ({ id, kind, summary, file })),
          allowedFindings,
        },
        "fix",
        allowedFindings,
      )
      if (guidance.action === "stop") throw new RelayStop(guidance.reason)
      const selected = blockers.filter((blocker) => guidance.findingIds.includes(blocker.id))
      const before = await assertTree(candidate, "before the fixer ran")
      if (claimFix && !claimFix()) fail("fix_exhausted", "the relay used all available fix rounds")
      await ports.work({
        kind: "fix",
        step,
        plan,
        findings: selected,
        brief: guidance,
        candidateTree: candidate,
      })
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

  if (initialCandidate) last = await repair(null, { includeChecks: checksRequired })
  while (true) {
    const pending = steps.filter((step) => step.status === "pending")
    if (pending.length === 0) break

    // Deterministic order: the next approved step is always the first pending.
    const step = pending[0]
    step.status = "working"
    await assertTree(candidate, `before step ${step.id}`)
    const guidance = await brief(
      {
        phase: "step",
        plan,
        step,
        index: steps.findIndex((item) => item.id === step.id) + 1,
        total: steps.length,
        receipts,
        candidateTree: candidate,
      },
      "step",
    )
    if (guidance.action === "stop") throw new RelayStop(guidance.reason)
    // The brief call must not hide an external tree change.
    await assertTree(candidate, `before step ${step.id}`)
    const before = candidate
    await ports.work({ kind: "step", step, plan, brief: guidance, candidateTree: candidate })
    const after = await tree()
    if (after === before) fail("no_progress", `${step.id}: the worker changed nothing`)
    candidate = after
    note(`relay: ${step.id} worker finished (tree ${short(candidate)})`)

    const outcome = await repair(step, { includeChecks: checksRequired && pending.length === 1 })
    step.status = "done"
    last = outcome
    const advisoryCount = advisoryFindings(outcome.review).length
    const blockingCount = blockingFindings(outcome.review).length
    const receipt = {
      step: step.id,
      status: "done",
      tree: short(candidate),
      checks: !checksRequired ? "deferred" : outcome.checks.every((check) => check.ok) ? "pass" : "fail",
      blocking: blockingCount,
      advisories: advisoryCount,
      fixes: step.fixes,
    }
    receipts.push(receipt)
    note(
      `relay: ${step.id} done — checks ${receipt.checks}, blocking ${receipt.blocking}, advisories ${receipt.advisories}, fixes ${receipt.fixes}`,
    )
  }

  await assertTree(candidate, "before approval")
  const gate = evaluateGate({
    baselineTree: baseline.tree,
    candidateTree: candidate,
    steps,
    checks: last?.checks ?? [],
    checksRequired,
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
    // Advisory evidence is bound to the exact accepted candidate above.
    advisories: advisoryFindings(last?.review ?? null),
    fixRounds,
    diffTruncated: last?.truncated ?? false,
  }
}

/** @param {Awaited<ReturnType<typeof runRelay>>} result */
export function approvalMessages(result) {
  const tree = short(result.candidateTree)
  const messages = [[
    `relay: approved — ${result.steps.length} step(s), ${result.fixRounds} fix round(s)`,
    `candidate tree ${tree}; checks passed; reviewer approved with no blocking findings.`,
  ].join("\n")]
  // Stay under both hosts' receipt caps without silently dropping findings.
  for (let offset = 0; offset < result.advisories.length; offset += 4) {
    const lines = result.advisories.slice(offset, offset + 4).map((finding) => {
      const where = finding.file ? ` (${oneLine(finding.file, 80)})` : ""
      return `- [${finding.id}] ${finding.severity}${where}: ${oneLine(finding.summary, 150)}`
    })
    messages.push([`Advisory findings (not blocking) for candidate ${tree}:`, ...lines].join("\n"))
  }
  return messages
}

function oneLine(value, limit) {
  const line = value.replace(/\s+/g, " ").trim()
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}

/**
 * @param {string} tree
 */
function short(tree) {
  return tree.slice(0, 12)
}
