import test from "node:test"
import assert from "node:assert/strict"

import { runRelay } from "../src/core/relay.js"
import { RelayStop } from "../src/errors.js"

const plan = {
  format: "relay.plan.v1",
  task: "Add a --json flag",
  steps: [
    { id: "S1", title: "Add the flag", scope: "src/cli.js", acceptance: ["prints JSON"] },
    { id: "S2", title: "Add a test", scope: "test/cli.test.js", acceptance: ["test covers JSON"] },
  ],
}
const baseline = { commit: "c".repeat(40), tree: "tree0" }
const config = { maxFixRounds: 3, maxDiffBytes: 100_000, fixer: true }

function envFor(ref, { checks, diff } = {}) {
  return {
    tree: async () => ref.tree,
    snapshot: async () => ({
      tree: ref.tree,
      diff: (diff ?? (() => ({ text: "diff --git a/x b/x\n+change", truncated: false, files: [] })))(),
    }),
    checks: async () => (checks ?? (() => [{ name: "unit", ok: true, tail: "" }]))(),
  }
}

test("two clean steps end with an approval gate", async () => {
  const ref = { tree: baseline.tree }
  const workCalls = []
  const notes = []
  const decisions = []
  const reviews = []
  const result = await runRelay({
    plan,
    baseline,
    config,
    env: envFor(ref),
    ports: {
      decide: async (input) => {
        decisions.push(input)
        return JSON.stringify({ action: "run-step", stepId: input.allowedSteps[0] })
      },
      work: async (input) => {
        workCalls.push(input.kind)
        ref.tree = `tree${workCalls.length}`
      },
      review: async (input) => {
        reviews.push(input)
        return JSON.stringify({ verdict: "approve", findings: [] })
      },
      note: (text) => notes.push(text),
    },
  })

  assert.equal(result.status, "approved")
  assert.deepEqual(workCalls, ["step", "step"])
  assert.equal(reviews.length, 2)
  assert.deepEqual(
    result.steps.map((step) => step.status),
    ["done", "done"],
  )
  assert.equal(result.fixRounds, 0)
  assert.equal(result.checks[0].ok, true)
  assert.match(result.candidateTree, /^tree2$/)
  assert.ok(notes.some((note) => note.includes("S1 done")))

  // The orchestrator sees plan IDs and short receipts only, never diffs or logs.
  const seen = JSON.stringify(decisions)
  assert.doesNotMatch(seen, /diff --git/)
  assert.match(seen, /"receipts"/)
  assert.match(decisions[1].receipts[0].tree, /^tree1$/)
  assert.equal(decisions[0].allowedSteps.join(","), "S1,S2")
  assert.equal(decisions[1].allowedSteps.join(","), "S2")

  // The reviewer sees the cumulative diff, not a transcript.
  assert.match(reviews[0].diff, /diff --git/)
  assert.equal(reviews[0].plan.task, plan.task)
  assert.deepEqual(reviews.map((review) => review.steps.map((step) => step.id)), [["S1"], ["S1", "S2"]])
})

test("a finding triggers a bounded fix and a fresh reviewer", async () => {
  const ref = { tree: baseline.tree }
  const workCalls = []
  let reviewCount = 0
  let fixInput

  const result = await runRelay({
    plan,
    baseline,
    config,
    env: envFor(ref),
    ports: {
      decide: async (input) => {
        if (input.phase === "step") return JSON.stringify({ action: "run-step", stepId: input.allowedSteps[0] })
        return JSON.stringify({ action: "fix", findingIds: ["F1"] })
      },
      work: async (input) => {
        workCalls.push(input.kind)
        if (input.kind === "fix") fixInput = input
        ref.tree = `tree${workCalls.length}`
      },
      review: async () => {
        reviewCount += 1
        if (reviewCount === 1) {
          return JSON.stringify({
            verdict: "changes_requested",
            findings: [{ summary: "the flag is ignored", file: "src/cli.js", instruction: "parse it" }],
          })
        }
        return JSON.stringify({ verdict: "approve", findings: [] })
      },
    },
  })

  assert.equal(result.status, "approved")
  assert.deepEqual(workCalls, ["step", "fix", "step"])
  assert.equal(reviewCount, 3)
  assert.equal(result.fixRounds, 1)
  assert.equal(fixInput.findings[0].id, "F1")
  assert.match(fixInput.findings[0].instruction, /parse it/)
  assert.equal(result.steps[0].fixes, 1)
})

test("checks gate the final candidate, not an intermediate step", async () => {
  const ref = { tree: baseline.tree }
  let steps = 0
  const result = await runRelay({
    plan,
    baseline,
    config,
    env: envFor(ref, {
      checks: () => [{ name: "unit", ok: ref.tree === "tree2", tail: ref.tree === "tree2" ? "" : "partial" }],
    }),
    ports: {
      decide: async (input) => JSON.stringify({ action: "run-step", stepId: input.allowedSteps[0] }),
      work: async () => {
        steps += 1
        ref.tree = `tree${steps}`
      },
      review: async () => JSON.stringify({ verdict: "approve", findings: [] }),
    },
  })
  assert.equal(result.status, "approved")
  assert.equal(steps, 2)
  assert.equal(result.checks[0].ok, true)
  assert.equal(result.fixRounds, 0)
})

test("a worker that changes nothing fails closed", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config,
      env: envFor(ref),
      ports: {
        decide: async (input) => JSON.stringify({ action: "run-step", stepId: input.allowedSteps[0] }),
        work: async () => {},
        review: async () => JSON.stringify({ verdict: "approve", findings: [] }),
      },
    }),
    (error) => error.code === "no_progress" && /S1/.test(error.message),
  )
})

test("an out-of-band change before a step fails as stale", async () => {
  const ref = { tree: baseline.tree }
  let runs = 0
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config,
      env: envFor(ref),
      ports: {
        decide: async (input) => {
          if (input.phase === "step") {
            runs += 1
            if (runs === 2) ref.tree = "sneaky-edit"
            return JSON.stringify({ action: "run-step", stepId: input.allowedSteps[0] })
          }
          return JSON.stringify({ action: "fix", findingIds: ["F1"] })
        },
        work: async () => {
          ref.tree = `tree${runs}`
        },
        review: async () => JSON.stringify({ verdict: "approve", findings: [] }),
      },
    }),
    (error) => error.code === "stale_tree",
  )
})

test("malformed orchestrator output fails closed", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config,
      env: envFor(ref),
      ports: {
        decide: async () => "I would start with S1, probably.",
        work: async () => {
          ref.tree = "tree1"
        },
        review: async () => JSON.stringify({ verdict: "approve", findings: [] }),
      },
    }),
    (error) => error.code === "malformed_decision",
  )
})

test("the orchestrator cannot pick a step outside the pending set", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config,
      env: envFor(ref),
      ports: {
        decide: async () => JSON.stringify({ action: "run-step", stepId: "S9" }),
        work: async () => {},
        review: async () => JSON.stringify({ verdict: "approve", findings: [] }),
      },
    }),
    (error) => error.code === "malformed_decision" && /not pending/.test(error.message),
  )
})

test("an approving reviewer with findings is rejected", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config,
      env: envFor(ref),
      ports: {
        decide: async (input) => JSON.stringify({ action: "run-step", stepId: input.allowedSteps[0] }),
        work: async () => {
          ref.tree = "tree1"
        },
        review: async () => JSON.stringify({ verdict: "approve", findings: [{ summary: "still broken" }] }),
      },
    }),
    (error) => error.code === "malformed_review",
  )
})

test("findings without a fixer stop the run before approval", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config: { ...config, fixer: false },
      env: envFor(ref),
      ports: {
        decide: async (input) => JSON.stringify({ action: "run-step", stepId: input.allowedSteps[0] }),
        work: async () => {
          ref.tree = "tree1"
        },
        review: async () => JSON.stringify({ verdict: "changes_requested", findings: [{ summary: "nope" }] }),
      },
    }),
    (error) => error.code === "fixer_not_configured",
  )
})

test("the fix budget is bounded", async () => {
  const ref = { tree: baseline.tree }
  let reviews = 0
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config: { ...config, maxFixRounds: 1 },
      env: envFor(ref),
      ports: {
        decide: async (input) => {
          if (input.phase === "step") return JSON.stringify({ action: "run-step", stepId: input.allowedSteps[0] })
          return JSON.stringify({ action: "fix", findingIds: ["F1"] })
        },
        work: async (input) => {
          ref.tree = `tree-${input.kind === "fix" ? "fix" : "step"}-${(ref.n = (ref.n ?? 0) + 1)}`
        },
        review: async () => {
          reviews += 1
          return JSON.stringify({ verdict: "changes_requested", findings: [{ summary: `still broken ${reviews}` }] })
        },
      },
    }),
    (error) => error.code === "fix_exhausted",
  )
})

test("a failing check becomes a blocker and cannot be approved", async () => {
  const ref = { tree: baseline.tree }
  let fixCount = 0
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config: { ...config, maxFixRounds: 1 },
      env: envFor(ref, { checks: () => [{ name: "unit", ok: false, tail: "1 failing" }] }),
      ports: {
        decide: async (input) => {
          if (input.phase === "step") return JSON.stringify({ action: "run-step", stepId: input.allowedSteps[0] })
          assert.deepEqual(input.blockers.map((blocker) => blocker.id), ["C1"])
          return JSON.stringify({ action: "fix", findingIds: ["C1"] })
        },
        work: async (input) => {
          if (input.kind === "fix") fixCount += 1
          ref.n = (ref.n ?? 0) + 1
          ref.tree = `tree-${ref.n}-${input.kind}`
        },
        review: async () => JSON.stringify({ verdict: "approve", findings: [] }),
      },
    }),
    (error) => error.code === "fix_exhausted",
  )
  assert.equal(fixCount, 1)
})

test("a truncated diff is a blocker and blocks approval", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config: { ...config, maxFixRounds: 0 },
      env: envFor(ref, { diff: () => ({ text: "cut", truncated: true, files: [] }) }),
      ports: {
        decide: async (input) => {
          if (input.phase === "step") return JSON.stringify({ action: "run-step", stepId: input.allowedSteps[0] })
          throw new Error("no fix should be requested when the budget is zero")
        },
        work: async () => {
          ref.tree = "tree1"
        },
        review: async () => JSON.stringify({ verdict: "approve", findings: [] }),
      },
    }),
    (error) => error.code === "fix_exhausted",
  )
})

test("stop ends the run without approving", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config,
      env: envFor(ref),
      ports: {
        decide: async () => JSON.stringify({ action: "stop", reason: "task is ambiguous" }),
        work: async () => {},
        review: async () => JSON.stringify({ verdict: "approve", findings: [] }),
      },
    }),
    (error) => error instanceof RelayStop && error.reason === "task is ambiguous",
  )
})

test("a baseline mismatch before dispatch fails closed", async () => {
  const ref = { tree: "something-else" }
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config,
      env: envFor(ref),
      ports: {
        decide: async () => JSON.stringify({ action: "run-step", stepId: "S1" }),
        work: async () => {},
        review: async () => JSON.stringify({ verdict: "approve", findings: [] }),
      },
    }),
    (error) => error.code === "stale_baseline",
  )
})
