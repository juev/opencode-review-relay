import test from "node:test"
import assert from "node:assert/strict"
import { blockerDecision } from "../src/plugin.js"
import { parseConfig } from "../src/config.js"
import { parseExtraRepairs, parsePlan, splitRevision, validateRevision } from "../src/revision.js"
import { reserve } from "../src/roles.js"

function step(number, options = {}) {
  const {
    title = `Work ${number}`, depends = "none", decisions = "D1", invariants = "I1",
    acceptance = "AC1", worker, skip, scope = [`file-${number}`],
  } = options
  return [
    `### S${number}. ${title}`,
    "",
    `**Depends on:** ${depends}`,
    `**Decisions:** ${decisions}`,
    `**Invariants:** ${invariants}`,
    `**Acceptance:** ${acceptance}`,
    ...(worker ? [`**Worker model:** ${worker}`] : []),
    ...(skip === undefined ? [] : [`**Skip:** ${skip}`]),
    "",
    "#### Context",
    `Edit file-${number}.`,
    "#### Write scope",
    ...scope.map(path => `- ${path}`),
    "#### Changes",
    "1. Update the file.",
    "#### Edge cases",
    "- Keep existing content.",
    "#### Verification",
    `- Check file-${number}.`,
  ].join("\n")
}

function planText(steps, header = "") {
  return `${header}# RFC: Test change

## Summary
Change outputs.

## Problem
Outputs differ.

## Scope
### Included
- Output files

### Excluded
- Unrelated files

## Decisions
- D1. Use plain text.

## Invariants
- I1. Keep the newline.

## Acceptance criteria
- AC1. Outputs match.

## Execution plan
${steps.join("\n\n")}

## Integration verification
- Check all outputs.

## Delivery
Follow project rules.`
}

function proposal(plan, delta = "- Changed the plan.") {
  return `${plan}\n\n## Revision\n${delta}`
}

const config = parseConfig({ maxFixRounds: 2 })
const oldPlan = planText([step(1), step(2), step(3)])

test("a revised Markdown document requires one final Revision section after Delivery", () => {
  const { plan, delta } = splitRevision(proposal(oldPlan, "- Added S4."))
  assert.equal(plan, oldPlan)
  assert.equal(delta, "- Added S4.")
  assert.throws(() => splitRevision(oldPlan), /## Revision/)
  assert.throws(() => splitRevision(`${oldPlan}\n\n## Revision\n\n`), /visible delta/)
  assert.throws(() => splitRevision(planText([step(1)]).replace("## Delivery", "## Revision\n- x\n\n## Delivery")),
    /after ## Delivery/)
  assert.throws(() => splitRevision(`${proposal(oldPlan)}\n\n## Revision\n- duplicate`), /one top-level/)
  assert.throws(() => splitRevision(`${proposal(oldPlan)}\n\n## Notes\nExtra section`), /final section/)
  const fenced = `${oldPlan}\n\n## Delivery\nFollow project rules.\n\n## Revision\n- x\n\`\`\`\n## Revision\n- fenced\n\`\`\``
  assert.match(splitRevision(fenced).delta, /fenced/)
})

test("revision validation keeps completed steps immutable and accepts appended corrective steps", () => {
  const revised = planText([
    step(1), step(2, { title: "Changed S2", scope: ["file-2", "extra"] }),
    step(3), step(4, { depends: "S2", scope: ["file-4"] }),
  ])
  const result = validateRevision({
    oldPlan, proposal: proposal(revised, "- Added S4."), config,
    completed: ["s1"], pendingOwners: [["file-2", "s2"]], edition: 1,
  })
  assert.equal(result.plan, revised)
  assert.equal(result.edition, 2)
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.extras, {})
  assert.deepEqual(result.routing.modes, {})

  const changedCompleted = planText([step(1, { title: "Changed S1" }), step(2), step(3)])
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(changedCompleted), config, completed: ["s1"],
    pendingOwners: [["file-2", "s2"]],
  }), /Completed step S1 is immutable/)
  const dropped = planText([step(1), step(2)])
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(dropped), config, completed: ["s1"],
    pendingOwners: [["file-2", "s2"]],
  }), /cannot drop existing RFC steps/)
  const gap = planText([step(1), step(3)])
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(gap), config, completed: ["s1"],
    pendingOwners: [["file-2", "s2"]],
  }), /consecutively|cannot drop existing/)
})

test("a parenthetical note after an inline code path keeps a pending file in scope", () => {
  const file = "app/src/foliate/assets/LICENSE"
  const revised = planText([step(1, {
    scope: [`\`${file}\` (новый отслеживаемый файл)`, "notes (draft).md"],
  }), step(2), step(3)])
  assert.deepEqual(parsePlan(revised).steps[0].scopes, [file, "notes (draft).md"])
  assert.equal(validateRevision({
    oldPlan, proposal: proposal(revised), config, pendingOwners: [[file, "s1"]],
  }).edition, 2)

  const onlyMentioned = planText([step(1, { scope: [`\`other\` (see \`${file}\`)`] }), step(2), step(3)])
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(onlyMentioned), config, pendingOwners: [[file, "s1"]],
  }), /cannot drop pending file/)
})

test("revision validation rejects dropping pending files, references or the approved checkout", () => {
  const noPendingScope = planText([step(1), step(2, { scope: ["other"] }), step(3)])
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(noPendingScope), config, completed: ["s1"],
    pendingOwners: [["file-2", "s2"]],
  }), /pending file file-2/)
  const finalPending = planText([step(1), step(2, { skip: "yes", scope: ["other"] }), step(3)])
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(finalPending), config, completed: ["s1"],
    pendingOwners: [["file-2", "final"]],
  }), /pending file file-2 owned by Final/)

  const badDependency = planText([step(1), step(2, { depends: "S2" }), step(3)])
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(badDependency), config, completed: ["s1"],
    pendingOwners: [["file-2", "s2"]],
  }), /must point to an earlier step/)
  const unknownRef = planText([step(1), step(2, { decisions: "D9" }), step(3)])
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(unknownRef), config, completed: ["s1"],
    pendingOwners: [["file-2", "s2"]],
  }), /Unknown Decisions|unknown Decisions/i)
  const changedDefinition = planText([step(1), step(2), step(3)]).replace("D1. Use plain text.", "D1. Use JSON.")
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(changedDefinition), config, completed: ["s1"],
    pendingOwners: [["file-2", "s2"]],
  }), /changed D1/)

  const header = "Relay worktree: `topic` from `main`\n\n"
  const oldTree = planText([step(1), step(2)], header)
  const sameTree = planText([step(1), step(2, { title: "Updated" })], header)
  assert.equal(validateRevision({
    oldPlan: oldTree, proposal: proposal(sameTree), config, completed: ["s1"],
    pendingOwners: [["file-2", "s2"]],
  }).edition, 2)
  const moved = planText([step(1), step(2)], "Relay worktree: `other` from `main`\n\n")
  assert.throws(() => validateRevision({
    oldPlan: oldTree, proposal: proposal(moved), config, completed: ["s1"],
  }), /worktree or checkout/)
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(planText([step(1), step(2)], header)), config, completed: ["s1"],
  }), /worktree or checkout/)
})

test("a revision may skip an unfinished step with stable IDs but never a completed or pending one", () => {
  const skipped = planText([step(1), step(2, { skip: "yes" }), step(3)])
  const parsed = parsePlan(skipped)
  assert.equal(parsed.steps[1].skipped, true)
  const result = validateRevision({
    oldPlan, proposal: proposal(skipped, "- Skip S2."), config, completed: ["s1"],
    pendingOwners: [["file-3", "s3"]],
  })
  assert.deepEqual(result.skipped, ["s2"])

  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(planText([step(1, { skip: "yes" }), step(2), step(3)])),
    config, completed: ["s1"], pendingOwners: [["file-3", "s3"]],
  }), /Completed step S1 cannot be marked Skip/)
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(planText([step(1), step(2, { skip: "yes" }), step(3)])),
    config, completed: ["s1"], pendingOwners: [["file-2", "s2"]],
  }), /pending files and cannot be marked Skip/)
  const dependent = planText([step(1), step(2, { skip: "yes" }), step(3, { depends: "S2" })])
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(dependent), config, completed: ["s1"],
    pendingOwners: [["file-3", "s3"]],
  }), /dependency S2 is skipped/)
  assert.throws(() => parsePlan(planText([step(1, { skip: "no" })])), /Skip must be yes/)
})

test("repair budget directives use exact step or Final syntax and accumulate safely", () => {
  const delta = [
    "- Added S4.",
    "- Extra repairs for S2: 2",
    "- Extra repairs for Final: 1",
    "```md",
    "- Extra repairs for S9: 4",
    "```",
  ].join("\n")
  assert.deepEqual(parseExtraRepairs(delta, new Set(["s1", "s2", "final"]), new Set(["s1"])),
    { s2: 2, final: 1 })
  for (const invalid of [
    "- Extra repairs for S2: 0", "- Extra repairs for S2: -1", "- Extra repairs for S2: two",
    "- Extra repairs for S2: 2 extra", "- Extra repairs for S9: 2", "- Extra repairs for S2: 1\n- Extra repairs for S2: 1",
    "- Extra repairs for S1: 1", "Extra repairs for S2: 1", "* Extra repairs for S2: 1",
    "- Extra repairs for final: 1", "- Extra repairs for S02: 1",
  ]) {
    assert.throws(() => parseExtraRepairs(invalid, new Set(["s1", "s2", "final"]), new Set(["s1"])),
      /extra repairs/i, invalid)
  }
  const revised = planText([step(1), step(2), step(3)])
  const validated = validateRevision({
    oldPlan, proposal: proposal(revised, delta), config, completed: ["s1"],
    pendingOwners: [["file-2", "s2"]], existingExtras: { s2: 1, s3: 2 },
  })
  assert.deepEqual(validated.extras, { s2: 3, s3: 2, final: 1 })
  const huge = `- Extra repairs for S2: ${Number.MAX_SAFE_INTEGER}`
  assert.throws(() => validateRevision({
    oldPlan, proposal: proposal(revised, huge), config, completed: ["s1"],
    pendingOwners: [["file-2", "s2"]], existingExtras: { s2: 1 },
  }), /repair budget/)
})

test("code, comments and quoted examples cannot change an approved budget or skip a step", () => {
  const examples = [
    "    - Extra repairs for S2: 2",
    "<!--\n- Extra repairs for S2: 2\n-->",
    "> - Extra repairs for S2: 2",
    "- Example:\n  - Extra repairs for S2: 2",
  ]
  for (const delta of examples) {
    const revised = validateRevision({ oldPlan, proposal: proposal(oldPlan, delta), config })
    assert.deepEqual(revised.extras, {}, delta)
  }
  for (const snippet of [
    "\n<!--\n**Skip:** yes\n-->\n",
    "\n    **Skip:** yes\n",
    "\n> **Skip:** yes\n",
  ]) {
    const plan = planText([step(1), step(2).replace("\n#### Context", `${snippet}\n#### Context`), step(3)])
    const revised = validateRevision({
      oldPlan, proposal: proposal(plan), config, pendingOwners: [["file-2", "s2"]],
    })
    assert.deepEqual(revised.skipped, [], snippet)
  }
})

test("skipped steps and approved extra repairs apply to dispatch without resetting attempts", () => {
  const config = parseConfig({ maxFixRounds: 0 })
  const run = {
    git: { available() {}, key: path => path }, active: new Set(), owners: new Map(),
    attempts: new Map(), escalations: {}, failures: {}, extras: { s1: 2 }, skipped: new Set(["s2"]),
    routing: { modes: {} },
  }
  const launch = (step, agent = "relay-fixer", file = "a") => {
    const job = reserve(run, { description: `${step}: edit`, prompt: `Write: ${file}`, agent }, config)
    run.active.delete(job)
    return job
  }
  assert.throws(() => launch("S2", "relay-worker", "b"), /skipped/)
  launch("S1", "relay-worker")
  assert.equal(run.attempts.get("s1"), 0)
  launch("S1", "relay-fixer")
  assert.equal(run.attempts.get("s1"), 1)
  launch("S1", "relay-fixer")
  assert.equal(run.attempts.get("s1"), 2)
  assert.throws(() => launch("S1", "relay-fixer"), /limit/)
  run.extras.s1 = 3
  launch("S1", "relay-fixer")
  assert.equal(run.attempts.get("s1"), 3)
  run.extras.s1 = 0.5
  assert.throws(() => launch("S1", "relay-fixer"), /Invalid approved repair budget/)
})

test("blocked question decisions are trusted only from native Build questions", () => {
  const event = (options = {}) => ({
    agent: "build", codemode: false, status: "completed", id: "call",
    input: { questions: [{
      header: "RFC blocked", question: "S2 needs a new output",
      options: ["Revise", "Pause"].map(label => ({ label })),
    }] },
    result: { output: { answers: [["Revise"]] } }, ...options,
  })
  assert.deepEqual(blockerDecision(event()),
    { action: "revise", reason: "S2 needs a new output", planChange: true })
  assert.deepEqual(blockerDecision(event({ result: { output: { answers: [["Pause"]] } } })),
    { action: "pause", reason: "S2 needs a new output", planChange: true })
  const oldPause = event({ result: { output: { answers: [["Pause"]] } } })
  oldPause.input.questions[0].options = [{ label: "Pause" }]
  assert.deepEqual(blockerDecision(oldPause), { action: "pause", reason: "S2 needs a new output", planChange: false })
  for (const untrusted of [
    event({ agent: "plan" }), event({ codemode: true }), event({ status: "failed" }),
    event({ input: { questions: [{ header: "RFC blocked", question: "x", options: [{ label: "Revise" }] }] } }),
    event({ input: { questions: [{ header: "RFC blocked", question: "x", multiple: true, options: [{ label: "Revise" }, { label: "Pause" }] }] } }),
    event({ result: {} }),
  ]) assert.equal(blockerDecision(untrusted), undefined)
  assert.deepEqual(blockerDecision(event({ result: { output: { answers: [["revise"]] } } })),
    { action: "pause", reason: "S2 needs a new output", planChange: true })
})
