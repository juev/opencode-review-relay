import test from "node:test"
import assert from "node:assert/strict"

import { approvalMessages, runRelay } from "../src/core/relay.js"

const plan = {
  format: "relay.plan.v1",
  task: "Add a --json flag",
  steps: [
    { id: "S1", title: "Add the flag", scope: "src/cli.js", acceptance: ["prints JSON"] },
    { id: "S2", title: "Add a test", scope: "test/cli.test.js", acceptance: ["test covers JSON"] },
  ],
}
const singlePlan = { ...plan, steps: [plan.steps[0]] }
const baseline = { commit: "c".repeat(40), tree: "tree0" }

test("all 20 advisories fit in bounded receipts tied to the accepted candidate", () => {
  const advisories = Array.from({ length: 20 }, (_, i) => ({
    id: `F${i + 1}`, severity: "low", file: "a".repeat(500), summary: "b\n".repeat(900),
  }))
  const messages = approvalMessages({ steps: [{ id: "S1" }], fixRounds: 0, candidateTree: "c".repeat(40), advisories })
  assert.ok(messages.every((message) => message.length < 1500 && message.includes("c".repeat(12))))
  assert.deepEqual(messages.join("\n").match(/\[F\d+\]/g), advisories.map(({ id }) => `[${id}]`))
})
const config = { maxFixRounds: 3, fixer: true }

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

test("two clean steps run in deterministic plan order", async () => {
  const ref = { tree: baseline.tree }
  const workCalls = []
  const notes = []
  const reviews = []
  const result = await runRelay({
    plan,
    baseline,
    config,
    env: envFor(ref),
    ports: {
      work: async (input) => {
        workCalls.push({ kind: input.kind, step: input.step.id, candidateTree: input.candidateTree })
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
  assert.deepEqual(workCalls.map((call) => call.step), ["S1", "S2"])
  assert.equal(reviews.length, 4)
  assert.deepEqual(
    result.steps.map((step) => step.status),
    ["done", "done"],
  )
  assert.equal(result.fixRounds, 0)
  assert.equal(result.checks[0].ok, true)
  assert.match(result.candidateTree, /^tree2$/)
  assert.ok(notes.some((note) => note.includes("S1 done")))

  assert.deepEqual(workCalls.map((input) => [input.kind, input.step, input.candidateTree]), [
    ["step", "S1", "tree0"],
    ["step", "S2", "tree1"],
  ])
  // The reviewer sees the cumulative diff, not a transcript.
  assert.match(reviews[0].diff, /diff --git/)
  assert.equal(reviews[0].plan.task, plan.task)
  assert.deepEqual(reviews.map((review) => review.steps.map((step) => step.id)), [["S1"], ["S1"], ["S1", "S2"], ["S1", "S2"]])
})

test("parallel reviews deduplicate findings, repair only high and above, then re-review", async () => {
  const ref = { tree: "tree0" }
  const seen = []
  const result = await runRelay({
    plan: singlePlan, baseline, config, env: envFor(ref),
    ports: {
      work: async ({ kind, findings }) => {
        if (kind === "fix") {
          assert.deepEqual(findings.map((item) => item.summary), ["missing", "corrupt", "wrong"])
          assert.equal(new Set(findings.map((item) => item.id)).size, 3)
          ref.tree = "fixed"
        } else ref.tree = "changed"
      },
      review: async ({ focus }) => {
        seen.push([ref.tree, focus])
        const findings = [{ severity: "low", summary: "optional" }, { severity: "medium", summary: "follow up" }]
        const blocked = ref.tree === "changed" && focus === "code"
        if (blocked) findings.push({ severity: "high", summary: "missing" }, { severity: "blocker", summary: "corrupt" },
          { severity: "critical", summary: "wrong" })
        else if (ref.tree === "changed") findings.push({ severity: "low", summary: "missing" })
        return JSON.stringify({ verdict: blocked ? "changes_requested" : "approve", findings })
      },
    },
  })
  assert.deepEqual(seen, [["changed", "requirements"], ["changed", "code"], ["fixed", "requirements"], ["fixed", "code"]])
  assert.deepEqual(result.advisories.map((item) => item.severity), ["low", "medium"])
})

test("advisory findings are preserved but do not trigger a fix or block", async () => {
  const ref = { tree: baseline.tree }
  const workCalls = []
  const result = await runRelay({
    plan: singlePlan,
    baseline,
    config,
    env: envFor(ref),
    ports: {
      work: async (input) => {
        workCalls.push(input.kind)
        ref.tree = "tree1"
      },
      review: async () =>
        JSON.stringify({
          verdict: "approve",
          findings: [
            { severity: "minor", summary: "optional test would help", file: "src/cli.js" },
            { severity: "nit", summary: "trailing whitespace" },
          ],
        }),
    },
  })

  assert.equal(result.status, "approved")
  assert.deepEqual(workCalls, ["step"])
  assert.equal(result.fixRounds, 0)
  assert.equal(result.candidateTree, "tree1")
  assert.deepEqual(result.advisories.map((finding) => finding.severity), ["minor"])
  assert.equal(result.receipts[0].advisories, 1)
  assert.equal(result.receipts[0].blocking, 0)
})

test("a blocking finding triggers one bounded fix and a new review", async () => {
  const ref = { tree: baseline.tree }
  const workCalls = []
  let reviewCount = 0
  let fixInput

  const result = await runRelay({
    plan: singlePlan,
    baseline,
    config,
    env: envFor(ref),
    ports: {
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
            findings: [{ severity: "blocking", summary: "the flag is ignored", file: "src/cli.js", instruction: "parse it" }],
          })
        }
        return JSON.stringify({ verdict: "approve", findings: [{ severity: "nit", summary: "small polish" }] })
      },
    },
  })

  assert.equal(result.status, "approved")
  assert.deepEqual(workCalls, ["step", "fix"])
  assert.equal(reviewCount, 4)
  assert.equal(result.fixRounds, 1)
  assert.equal(result.steps[0].fixes, 1)
  assert.deepEqual(result.advisories, [])
  assert.equal(result.receipts[0].advisories, 0)

  assert.equal(fixInput.findings[0].id, "F1")
  assert.match(fixInput.findings[0].instruction, /parse it/)
  assert.equal(fixInput.candidateTree, "tree1")
})

test("a repair receives every open blocker", async () => {
  const ref = { tree: baseline.tree }
  let fixInput
  let reviewCount = 0
  const result = await runRelay({
    plan: singlePlan,
    baseline,
    config,
    env: envFor(ref),
    ports: {
      work: async (input) => {
        if (input.kind === "fix") fixInput = input
        ref.tree = `tree-${(ref.n = (ref.n ?? 0) + 1)}`
      },
      review: async () => {
        reviewCount += 1
        if (reviewCount === 1) {
          return JSON.stringify({
            verdict: "changes_requested",
            findings: [
              { severity: "blocking", summary: "first defect" },
              { severity: "blocking", summary: "second defect" },
            ],
          })
        }
        return JSON.stringify({ verdict: "approve", findings: [] })
      },
    },
  })

  assert.equal(result.status, "approved")
  assert.deepEqual(fixInput.findings.map((finding) => finding.id), ["F1", "F2"])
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
        work: async () => {},
        review: async () => JSON.stringify({ verdict: "approve", findings: [] }),
      },
    }),
    (error) => error.code === "no_progress" && /S1/.test(error.message),
  )
})

test("an out-of-band change during review fails as stale", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan,
      baseline,
      config,
      env: envFor(ref),
      ports: {
        work: async () => { ref.tree = "changed" },
        review: async () => {
          ref.tree = "sneaky-edit"
          return JSON.stringify({ verdict: "approve", findings: [] })
        },
      },
    }),
    (error) => error.code === "stale_tree",
  )
})

test("an approving reviewer with a blocking finding is rejected", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan: singlePlan,
      baseline,
      config,
      env: envFor(ref),
      ports: {
        work: async () => {
          ref.tree = "tree1"
        },
        review: async () => JSON.stringify({ verdict: "approve", findings: [{ severity: "blocking", summary: "still broken" }] }),
      },
    }),
    (error) => error.code === "malformed_review",
  )
})

test("changes_requested with only advisories is rejected", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan: singlePlan,
      baseline,
      config,
      env: envFor(ref),
      ports: {
        work: async () => {
          ref.tree = "tree1"
        },
        review: async () =>
          JSON.stringify({ verdict: "changes_requested", findings: [{ severity: "minor", summary: "polish only" }] }),
      },
    }),
    (error) => error.code === "malformed_review",
  )
})

test("blocking findings without a fixer stop the run before approval", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan: singlePlan,
      baseline,
      config: { ...config, fixer: false },
      env: envFor(ref),
      ports: {
        work: async () => {
          ref.tree = "tree1"
        },
        review: async () => JSON.stringify({ verdict: "changes_requested", findings: [{ severity: "blocking", summary: "nope" }] }),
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
      plan: singlePlan,
      baseline,
      config: { ...config, maxFixRounds: 1 },
      env: envFor(ref),
      ports: {
        work: async (input) => {
          ref.tree = `tree-${input.kind === "fix" ? "fix" : "step"}-${(ref.n = (ref.n ?? 0) + 1)}`
        },
        review: async () => {
          reviews += 1
          return JSON.stringify({
            verdict: "changes_requested",
            findings: [{ severity: "blocking", summary: `still broken ${reviews}` }],
          })
        },
      },
    }),
    (error) => error.code === "fix_exhausted",
  )
})

test("a failing check becomes a blocker with output for the fixer", async () => {
  const ref = { tree: baseline.tree }
  let fixCount = 0
  await assert.rejects(
    runRelay({
      plan: singlePlan,
      baseline,
      config: { ...config, maxFixRounds: 1 },
      env: envFor(ref, { checks: () => [{ name: "unit", ok: false, tail: "RAW_TEST_COMMAND_OUTPUT" }] }),
      ports: {
        work: async (input) => {
          if (input.kind === "fix") {
            fixCount += 1
            assert.equal(input.findings[0].id, "C1")
            assert.equal(input.findings[0].tail, "RAW_TEST_COMMAND_OUTPUT")
          }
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

test("a truncated diff stops before review or repair, with the size and failed checks", async () => {
  const ref = { tree: baseline.tree }
  await assert.rejects(
    runRelay({
      plan: singlePlan,
      baseline,
      config,
      env: envFor(ref, {
        diff: () => ({ text: "cut", truncated: true, files: [], bytes: 122719 }),
        checks: () => [{ name: "test", ok: false, tail: "private" }],
      }),
      ports: {
        work: async ({ kind }) => {
          assert.equal(kind, "step")
          ref.tree = "tree1"
        },
        review: async () => assert.fail("incomplete diff was sent for review"),
      },
    }),
    error => error.code === "diff_truncated" && /122719.*test/.test(error.message) &&
      !error.message.includes("private"),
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
        work: async () => {},
        review: async () => JSON.stringify({ verdict: "approve", findings: [] }),
      },
    }),
    (error) => error.code === "stale_baseline",
  )
})
