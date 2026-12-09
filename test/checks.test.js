import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"

import { runChecks } from "../src/core/checks.js"

const root = os.tmpdir()

test("checks report pass, fail and output tails", async () => {
  const results = await runChecks({
    root,
    checks: [
      { name: "ok", command: "printf 'hello'" },
      { name: "bad", command: "printf 'boom' >&2; exit 7" },
    ],
    maxTailChars: 40,
  })
  assert.equal(results.length, 2)
  assert.equal(results[0].name, "ok")
  assert.equal(results[0].ok, true)
  assert.equal(results[0].exitCode, 0)
  assert.match(results[0].tail, /hello/)
  assert.equal(results[1].ok, false)
  assert.equal(results[1].exitCode, 7)
  assert.match(results[1].tail, /boom/)
})

test("checks time out and are killed", async () => {
  const started = Date.now()
  const [result] = await runChecks({
    root,
    checks: [{ name: "slow", command: "sleep 5", timeoutMs: 150 }],
  })
  assert.equal(result.ok, false)
  assert.equal(result.timedOut, true)
  assert.ok(Date.now() - started < 3000)
})

test("checks run sequentially", async () => {
  const order = []
  const [first, second] = await runChecks({
    root,
    checks: [
      { name: "one", command: "printf one", timeoutMs: 2000 },
      { name: "two", command: "printf two", timeoutMs: 2000 },
    ],
  })
  order.push(first.name, second.name)
  assert.deepEqual(order, ["one", "two"])
})
