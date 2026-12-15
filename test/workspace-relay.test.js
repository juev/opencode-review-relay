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
const config = { maxParallel: 2, maxFixRounds: 1, fixer: true }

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
  const labels = []
  const result = await runWorkspaceRelay({ ...f, plan, config, note: (text, label) => {
    notes.push(text)
    labels.push(label)
  } })
  assert.equal(labels[0], "Starting S1, S2")
  assert.ok(labels.includes("S3 · Review passed"))
  assert.equal(labels.at(-1), "Changes staged")
  assert.equal(result.status, "approved")
  assert.deepEqual(f.worked.map(([id, base]) => [id, base]), [["S1", "base"], ["S2", "base"], ["S3", "baseS1S2"]])
  assert.equal(new Set(f.worked.map(([, , root]) => root)).size, 3)
  assert.deepEqual(f.reviewed.map(([, steps, diff]) => [steps, diff]), [
    [["S1"], "base -> baseS1"], [["S2"], "base -> baseS2"],
    [["S3"], "baseS1S2 -> baseS1S2S3"], [["S1", "S2", "S3"], "base -> baseS1S2S3"],
  ].flatMap((entry, index) => index < 3 ? [entry, entry] : [entry]))
  assert.deepEqual(f.stats(), { peak: 2, applied: "baseS1S2S3", verifies: 1, checks: 1, integrated: 1 })
  assert.equal(result.applyReceipt.commit, commit)
  assert.ok(notes.some((text) => text.includes(commit)))
  assert.ok([...f.stages.values()].every(({ disposed }) => disposed))
})

test("check log receipts can be collected separately from progress", async () => {
  const f = fixture()
  const logs = []
  await runWorkspaceRelay({ ...f, plan, config, onCheckLog: text => logs.push(text), createHost(root) {
    const host = f.createHost(root)
    host.env.checks = async () => [{ name: "test", ok: true, logPath: "/checks/test.log" }]
    return host
  } })
  assert.deepEqual(logs, ["relay: final test: pass; log /checks/test.log"])
})

test("unverified source stops before stage or agent dispatch", async () => {
  const f = fixture({ dirty: true })
  await assert.rejects(runWorkspaceRelay({ ...f, plan, config, createHost: () => assert.fail("dispatched host") }), /not clean/)
  assert.equal(f.stages.size, 0)
  assert.equal(f.stats().applied, undefined)
})

test("plan research is hash-bound and reaches only its own step and direct dependents", async () => {
  const f = fixture()
  const parsed = parseNativePlan(fenced([{ ...steps[0], context: "symbol at a:42" }, ...steps.slice(1)]), { task: "test" })
  assert.notEqual(planHash(parsed), planHash(parseNativePlan(fenced(steps), { task: "test" })))
  assert.throws(() => parseNativePlan(fenced([{ ...steps[0], context: "a".repeat(801) }]), { task: "test" }), /800/)
  const observed = {}
  await runWorkspaceRelay({ ...f, plan: parsed, config, createHost(root) {
    const host = f.createHost(root)
    return { ...host, work(input) {
      observed[input.step.id] = input.step.context
      return host.work(input)
    } }
  } })
  assert.deepEqual(observed, { S1: "symbol at a:42", S2: undefined, S3: "S1: symbol at a:42" })
})

test("step checks include generated changes, repair failures and rerun before final verification", async () => {
  const f = fixture()
  const calls = []
  const specs = (name) => [{ name, command: "true" }]
  const options = { ...config, prepare: specs("setup"), generate: specs("generate"),
    stepChecks: specs("step"), checks: specs("final") }
  const result = await runWorkspaceRelay({ ...f, plan: { ...plan, steps: steps.slice(0, 1) }, config: options, createHost(root) {
    const host = f.createHost(root)
    const stage = f.stages.get(root)
    host.env.checks = async ([{ name }]) => {
      calls.push(name)
      if (name === "generate") stage.current += "G"
      return [{ name, ok: name !== "step" || stage.current.includes("F") }]
    }
    return host
  } })
  assert.equal(result.candidateTree, "baseS1GFG")
  assert.deepEqual(calls, ["setup", "generate", "step", "generate", "step", "setup", "final"])
  assert.equal(f.reviewed[0][2], "base -> baseS1G")
  assert.equal(result.fixRounds, 1)
})

test("parallel steps, a dependent step and final review have independent repair budgets", async () => {
  const f = fixture()
  const result = await runWorkspaceRelay({ ...f, plan, config, createHost(root) {
    let fixed = false
    const host = f.createHost(root)
    return {
      ...host,
      async work(input) {
        if (input.kind === "fix") fixed = true
        return host.work(input)
      },
      async review() {
        return fixed ? '{"verdict":"approve"}' :
          '{"verdict":"changes_requested","findings":[{"severity":"high","summary":"needs repair"}]}'
      },
    }
  } })
  assert.deepEqual(result.steps.map(step => step.fixes), [1, 1, 1])
  assert.equal(result.fixRounds, 4)
  assert.equal(f.stats().applied, "baseS1FS2FS3FF")
})

test("a missing or malformed reviewer verdict stops delivery after all siblings settle", async () => {
  for (const thrown of [true, false]) {
    const f = fixture()
    let completed = false
    await assert.rejects(runWorkspaceRelay({ ...f, plan: { ...plan, steps: steps.slice(0, 1) }, config,
      createHost(root) {
        return { ...f.createHost(root), async review({ focus }) {
          if (focus === "requirements") {
            if (thrown) throw new Error("review interrupted")
            return "invalid"
          }
          await wait(10)
          assert.equal(f.stages.get(root).disposed, false)
          completed = true
          return '{"verdict":"approve"}'
        } }
      },
    }), /review interrupted|reviewer result rejected/)
    assert.ok(completed)
    assert.equal(f.stats().applied, undefined)
  }
})

test("setup edits, generator failure and changes made during a check block delivery", async () => {
  for (const phase of ["prepare", "generate", "stepChecks"]) {
    const f = fixture()
    const options = { ...config, [phase]: [{ name: phase, command: "true" }] }
    await assert.rejects(runWorkspaceRelay({ ...f, plan, config: options, createHost(root) {
      const host = f.createHost(root)
      host.env.checks = async () => {
        f.stages.get(root).current += "unexpected"
        return [{ name: phase, ok: phase !== "generate" }]
      }
      return host
    } }), /approved baseline|generate|while checks were running/)
    assert.equal(f.stats().applied, undefined)
    assert.ok([...f.stages.values()].every(({ disposed }) => disposed))
  }
})

test("conflict, stale source, and failing final checks never apply a candidate", async () => {
  for (const [options, expected] of [[{ conflict: true }, /overlap/], [{ stale: true }, /source changed/], [{ failCheck: true }, /fix budget/]]) {
    const f = fixture(options)
    await assert.rejects(runWorkspaceRelay({ ...f, plan, config: { ...config, maxFixRounds: 0 } }), expected)
    assert.equal(f.stats().applied, undefined)
    assert.ok([...f.stages.values()].every(({ disposed }) => disposed))
  }
})
