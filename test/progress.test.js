import test from "node:test"
import assert from "node:assert/strict"
import { activeRoles, syncRole } from "../src/progress.js"

function role(id, phase, focus, step = "S1") {
  return { id, time: { busy: 1234 }, model: { id: "sol" },
    metadata: { relay: { parentSessionID: "parent", phase, focus, step } } }
}

function running(list) {
  return {
    list: () => list,
    status: id => id === "old" ? "idle" : "running",
    input: { has: () => false },
    message: { list: id => [{ type: "user", metadata: list.find(info => info.id === id).metadata }] },
  }
}

test("cold attach reads older pages only for this parent, stopping at the turn boundary", async () => {
  const worker = role("a", "work")
  const session = running([worker])
  const messages = Array.from({ length: 20 }, () => ({ type: "assistant" }))
  session.get = () => worker
  let pages = 0
  session.message = {
    list: () => messages,
    more: () => true,
    async sync() {},
    async loadMore() {
      pages++
      if (pages === 1) return messages.unshift({ type: "assistant" })
      messages.unshift({ type: "user", metadata: worker.metadata })
    },
  }
  await syncRole(session, "a", "elsewhere")
  assert.equal(pages, 0)
  await syncRole(session, "a", "parent")
  assert.equal(pages, 2)
  assert.equal(activeRoles(session, "parent")[0].label, "S1 Worker")
  await syncRole(session, "a", "parent")
  messages[0] = { type: "idle" }
  await syncRole(session, "a", "parent")
  assert.equal(pages, 2)
  assert.deepEqual(activeRoles(session, "parent"), [])
})

test("manual follow-ups are not Relay work; the repair uses its turn, not the old worker label", () => {
  const worker = role("a", "work")
  const session = running([worker])
  const messages = session.message.list("a")
  session.message.list = () => messages
  messages.push({ type: "idle" }, { type: "user" })
  assert.deepEqual(activeRoles(session, "parent"), [])
  messages.push({ type: "user", metadata: role("a", "fix").metadata })
  assert.equal(activeRoles(session, "parent")[0].label, "S1 Fixer")
  messages.push({ id: "queued", type: "user" })
  session.input.has = (_, id) => id === "queued"
  assert.equal(activeRoles(session, "parent")[0].label, "S1 Fixer")
  for (const outcome of ["interrupted", "failed", "succeeded"]) {
    messages.push({ type: "idle", outcome })
    assert.deepEqual(activeRoles(session, "parent"), [])
    messages.pop()
  }
})

test("only this parent's running roles, with both reviewers and the repair", () => {
  const other = role("other", "work")
  other.metadata.relay.parentSessionID = "elsewhere"
  const list = [
    other, { id: "unrelated" }, role("old", "work"),
    { ...role("child", "work"), parentID: "a" },
    { ...role("copy", "work"), fork: { sessionID: "a" } },
    role("b", "review", "code"), role("a", "review", "requirements"), role("c", "fix", null, "S2"),
  ]
  const session = running(list)
  assert.deepEqual(activeRoles(session, "parent"), [
    { id: "a", label: "S1 Requirements", activity: "Working", model: "sol", start: 1234 },
    { id: "b", label: "S1 Code review", activity: "Working", model: "sol", start: 1234 },
    { id: "c", label: "S2 Fixer", activity: "Working", model: "sol", start: 1234 },
  ])
  session.status = () => "idle"
  assert.deepEqual(activeRoles(session, "parent"), [])
})

test("final review and worker labels use bounded fields only", () => {
  const worker = role("a", "work")
  worker.title = "private task"
  worker.model.id = "bad\nmodel"
  const bad = role("bad", "review", "input: secret")
  const session = running([worker, bad, role("b", "review", "integration", null)])
  assert.deepEqual(activeRoles(session, "parent"), [
    { id: "a", label: "S1 Worker", activity: "Working", model: "—", start: 1234 },
    { id: "b", label: "Integration review", activity: "Working", model: "sol", start: 1234 },
  ])
})

test("activity counts only this turn and never renders raw tool names, inputs or outputs", () => {
  const worker = role("a", "work", null, "docs")
  const session = running([worker])
  const tool = (name, status) => ({ type: "tool", name, state: { status, input: "private", content: "private" } })
  const active = tool("patch", "streaming")
  const messages = [
    { type: "assistant", content: [tool("shell", "completed")] },
    { type: "idle" },
    { type: "user", metadata: { relay: { phase: "fix", step: "docs", position: 2, total: 3 } } },
    { type: "assistant", content: [tool("read", "completed"), active] },
  ]
  session.message.list = () => messages
  const row = () => activeRoles(session, "parent")[0]
  assert.equal(row().label, "2/3  docs Fixer")
  assert.equal(row().activity, "Patching · 2 tool calls")
  active.name = "private-service"
  active.state.status = "running"
  assert.equal(row().activity, "Using tool · 2 tool calls")
  assert.doesNotMatch(JSON.stringify(row()), /private/)
  active.state.status = "completed"
  assert.equal(row().activity, "Working · 2 tool calls")
})

test("the same step stays visible across a background shell and its continuation", () => {
  const session = running([role("a", "work")])
  const messages = session.message.list("a")
  session.message.list = () => messages
  messages.push({ type: "idle", outcome: "succeeded" })
  session.status = () => "idle"
  const job = { sessionID: "child", status: "running", command: "secret" }
  const rows = previous => activeRoles(session, "parent", { list: () => [job] }, previous)
  assert.deepEqual(rows(), [])
  job.sessionID = "a"
  assert.equal(rows()[0].activity, "Waiting for background work")
  const visible = rows()
  session.message.list = () => []
  assert.deepEqual(rows(visible), visible)
  job.status = "completed"
  assert.deepEqual(rows(visible), [])
  session.message.list = () => messages
  messages.push({ type: "synthetic", metadata: { jobID: "secret" } })
  session.status = () => "running"
  assert.equal(rows()[0].label, "S1 Worker")
  assert.doesNotMatch(JSON.stringify(rows()), /secret/)
  messages.push({ type: "idle", outcome: "succeeded" })
  assert.deepEqual(rows(), [])
})
