import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { parseNativePlan, planHash } from "../src/core/plan.js"
import { runWorkspaceRelay } from "../src/core/workspace-relay.js"

const steps = [
  { id: "S1", title: "A", scope: "file a", acceptance: ["add a"], dependsOn: [] },
  { id: "S2", title: "B", scope: "file b", acceptance: ["add b"], dependsOn: [] },
  { id: "S3", title: "C", scope: "file c", acceptance: ["add c"], dependsOn: ["S1", "S2"] },
]
const plan = { task: "add files", steps }
const fenced = (steps) => `Proposed plan:\n\n\`\`\`relay-plan\n${JSON.stringify({ steps })}\n\`\`\``
const config = { maxParallel: 2, maxFixRounds: 1, maxDiffBytes: 4000, fixer: true }

const commit = "a".repeat(40)

function fixture({ conflict = false, failCheck = false, stale = false, dirty = false } = {}) {
  const stages = new Map(), reviewed = [], worked = []
  let running = 0, peak = 0, applied, verifies = 0, checks = 0, integrated = 0
  const workspace = {
    git: true,
    baseline: "base",
    async stage(tree) {
      const root = String(stages.size)
      const stage = {
        root, current: tree, disposed: false,
        async tree() { return this.current },
        async diff(base, candidate) { return { text: `${base} -> ${candidate}`, files: [], truncated: false } },
        async dispose() { this.disposed = true },
      }
      stages.set(root, stage)
      return stage
    },
    async integrate(base, candidates) {
      integrated++
      if (conflict) throw new Error("overlap")
      return base + candidates.map((candidate) => candidate.slice(base.length)).join("")
    },
    async verifySource() {
      verifies++
      if (dirty) throw new Error("source is not clean")
    },
    async apply(tree) {
      // The final stale check is apply's own (it snapshots before mutating).
      if (stale) throw new Error("source changed")
      applied = tree
      return { candidateTree: tree, commit, changed: true }
    },
  }
  return {
    workspace, stages, reviewed, worked,
    stats: () => ({ peak, applied, verifies, checks, integrated }),
    createHost(root) {
      return {
        async brief() { return JSON.stringify({ action: "proceed", objective: "do work", approach: ["edit"], guardrails: ["stay in scope"], verification: ["check output"] }) },
        async work({ step, kind, candidateTree }) {
          const stage = stages.get(root)
          assert.equal(stage.current, candidateTree)
          if (kind === "fix") {
            stage.current += "F"
            return
          }
          worked.push([step.id, candidateTree, root])
          peak = Math.max(peak, ++running)
          await wait(10)
          stage.current += step.id
          --running
        },
        async review({ steps, diff }) {
          reviewed.push([root, steps.map((step) => step.id), diff])
          return '{"verdict":"approve","findings":[]}'
        },
        env: { checks: async () => { checks++; return [{ name: "test", ok: !failCheck }] } },
      }
    },
  }
}

test("native plan must contain a single final block and backward dependencies", () => {
  const options = { task: "user task" }
  const parsed = parseNativePlan(fenced(steps), options)
  assert.equal(parsed.task, "user task")
  const without = steps.map(({ dependsOn, ...step }) => step)
  assert.deepEqual(parseNativePlan(fenced(without), options).steps.map(({ dependsOn }) => dependsOn), [[], ["S1"], ["S2"]])
  assert.notEqual(planHash(parsed), planHash(parseNativePlan(fenced(without), options)))
  assert.throws(() => parseNativePlan(fenced(steps) + "\nnot the final block", options), /final part/)
  assert.throws(() => parseNativePlan(fenced(steps) + "\n" + fenced(steps), options), /unique/)
  for (const dependsOn of [["S3"], ["S2"], ["S1", "S1"], "S1"]) {
    assert.throws(() => parseNativePlan(fenced([steps[0], { ...steps[1], dependsOn }]), options), /earlier step IDs/)
  }
})

test("independent Git stages are isolated and merged before required checks and final review", async () => {
  const f = fixture()
  const notes = []
  const result = await runWorkspaceRelay({ ...f, plan, config, note: (text) => notes.push(text) })
  assert.equal(result.status, "approved")
  assert.deepEqual(f.worked.map(([id, base]) => [id, base]), [["S1", "base"], ["S2", "base"], ["S3", "baseS1S2"]])
  assert.equal(new Set(f.worked.map(([, , root]) => root)).size, 3)
  assert.deepEqual(f.reviewed.map(([, steps, diff]) => [steps, diff]), [
    [["S1"], "base -> baseS1"], [["S2"], "base -> baseS2"],
    [["S3"], "baseS1S2 -> baseS1S2S3"], [["S1", "S2", "S3"], "base -> baseS1S2S3"],
  ])
  assert.deepEqual(f.stats(), { peak: 2, applied: "baseS1S2S3", verifies: 1, checks: 1, integrated: 1 })
  assert.equal(result.applyReceipt.commit, commit)
  assert.ok(notes.some((text) => text.includes(commit)))
  assert.ok([...f.stages.values()].every(({ disposed }) => disposed))
})

test("unverified source stops before stage or agent dispatch", async () => {
  const f = fixture({ dirty: true })
  await assert.rejects(runWorkspaceRelay({ ...f, plan, config, createHost: () => assert.fail("dispatched host") }), /not clean/)
  assert.equal(f.stages.size, 0)
  assert.equal(f.stats().applied, undefined)
})

test("conflict, stale source, and failing final checks never apply a candidate", async () => {
  for (const [options, expected] of [[{ conflict: true }, /overlap/], [{ stale: true }, /source changed/], [{ failCheck: true }, /fix budget/]]) {
    const f = fixture(options)
    await assert.rejects(runWorkspaceRelay({ ...f, plan, config: { ...config, maxFixRounds: 0 } }), expected)
    assert.equal(f.stats().applied, undefined)
    assert.ok([...f.stages.values()].every(({ disposed }) => disposed))
  }
})
