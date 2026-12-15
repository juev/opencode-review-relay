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
    { id: "a", label: "S1 Requirements", model: "sol", start: 1234 },
    { id: "b", label: "S1 Code review", model: "sol", start: 1234 },
    { id: "c", label: "S2 Fixer", model: "sol", start: 1234 },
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
    { id: "a", label: "S1 Worker", model: "—", start: 1234 },
    { id: "b", label: "Integration review", model: "sol", start: 1234 },
  ])
})
