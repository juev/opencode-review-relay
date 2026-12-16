import test from "node:test"
import assert from "node:assert/strict"
import { approvedPlan, decision } from "../src/plugin.js"
import { parseConfig } from "../src/config.js"
import { guardWrite, reserve } from "../src/roles.js"

const question = {
  header: "RFC approval",
  options: ["Implement", "Discuss", "Cancel"].map(label => ({ label })),
}
function answer(answer, prompt = question) {
  const output = { answers: [[answer]] }
  const choice = decision({
    agent: "plan", messageID: "proposal", id: "Q", input: { questions: [prompt] },
    status: "completed", result: { output },
  })
  const messages = [{
    id: "proposal", agent: "plan", type: "assistant", content: [
      { type: "text", text: "## Plan\nImplement X" },
      { type: "tool", name: "question", id: "Q", state: { status: "completed", metadata: output } },
    ],
  }]
  return { choice, messages }
}

test("only the user's decision on the visible proposal can start the run", () => {
  const { choice, messages } = answer("Implement")
  assert.equal(approvedPlan(choice, messages), "## Plan\nImplement X")
  assert.equal(approvedPlan(choice, [...messages, { type: "user", text: "Wait" }]), undefined)
  assert.equal(approvedPlan(choice, [...messages, { type: "agent-switched" }]), undefined)
  assert.equal(approvedPlan(choice, answer("Cancel").messages), undefined)
  messages[0].content.shift()
  assert.equal(approvedPlan(choice, messages), undefined)
})

test("interview and negative answers cannot be overridden by the model", () => {
  const ack = { type: "assistant", content: [{ type: "text", text: "RFC approved." }] }
  for (const { choice, messages } of [
    answer("Implement", { ...question, header: "What next?" }), answer("Discuss"), answer("Cancel"),
    answer("Implement", { ...question, multiple: true }),
  ]) assert.equal(approvedPlan(choice, [...messages, ack]), undefined)
  const { choice, messages } = answer("Да, реализуй")
  assert.equal(approvedPlan(choice, messages), undefined)
  assert.equal(approvedPlan(choice, [...messages, ack]), "## Plan\nImplement X")
})

function fixture() {
  const run = { git: { available() {}, key: file => file.toLowerCase() }, active: new Set(), attempts: new Map(), owners: new Map() }
  const config = parseConfig()
  const launch = (step, file, agent = "relay-worker") => reserve(run, {
    description: `${step}: edit`, prompt: `Write: ${file}`, agent,
  }, config)
  return { run, launch }
}

test("parallel slots reject overlaps, out-of-scope moves and excess writers", () => {
  const { run, launch } = fixture()
  const job = launch("S1", "a")
  job.run = run
  assert.throws(() => launch("S2", "a"), /Concurrent/)
  assert.throws(() => launch("S2", "A"), /Ambiguous/)
  assert.throws(() => launch("S2", "../outside"), /relative/)
  launch("S2", "b")
  assert.throws(() => launch("S3", "c"), /slot/)
  const patch = patchText => guardWrite(job, { tool: "patch", input: { patchText } }, "/root", "/root")
  patch("*** Update File: a")
  assert.throws(() => patch("*** Update File: a\n*** Move to: b"), /outside/)
})

test("five repairs per step and five more at integration, including re-dispatches", () => {
  const { run, launch } = fixture()
  run.active.delete(launch("S1", "a"))
  for (const step of ["S1", "Final"]) {
    const file = step === "S1" ? "a" : "b"
    for (let i = 0; i < 5; i++) run.active.delete(launch(step, file, "relay-fixer"))
    assert.throws(() => launch(step, file), /limit/)
  }
})

test("legacy checks never execute; roles can inherit models or override them", () => {
  const config = parseConfig({ roles: { worker: { provider: "test", model: "one" } }, checks: "auto" })
  assert.deepEqual(config.ignored, ["checks"])
  assert.deepEqual(config.profiles.fixer.model, { providerID: "test", id: "one" })
  assert.equal(config.orchestrator, undefined)
  assert.throws(() => parseConfig({ maxParallel: 0 }), /maxParallel/)
  assert.throws(() => parseConfig({ maxFixRounds: -1 }), /maxFixRounds/)
  assert.throws(() => parseConfig({ roles: { reviewer: { model: "x" } } }), /provider/)
})
