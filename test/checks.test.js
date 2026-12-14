import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"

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

test("logged checks keep complete output on disk and expose only a bounded failure tail", async (t) => {
  const dir = await mkdtemp(path.join(root, "relay-check-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const checkLog = path.join(dir, "record.mjs")
  await writeFile(checkLog, `
    import { writeFileSync, mkdtempSync } from 'node:fs'
    if (process.env.OPENCODE_SESSION_ID) throw Error('parent session leaked')
    const [action, ...args] = process.argv.slice(2)
    if (action === 'create') {
      const log = mkdtempSync(process.cwd() + '/check-') + '/log'
      writeFileSync(log, '')
      writeFileSync(log + '.args', JSON.stringify(args))
      console.log(log)
    } else if (action === 'record') writeFileSync(args[2] + '.rc', args.slice(0, 2).join(':'))
    else process.exit(1)
  `)
  const command = "printf 'complete log'; printf ' failure' >&2; exit 17"
  const [success, failure] = await runChecks({
    root: dir, checkLog, maxTailChars: 7, env: { ...process.env, OPENCODE_SESSION_ID: "parent" },
    checks: [{ name: "ok", command: "printf 'verbose success'" }, { name: "bad", command, kind: "test" }],
  })
  assert.equal(success.tail, "")
  assert.equal(await readFile(success.logPath, "utf8"), "verbose success")
  assert.equal(failure.ok, false)
  assert.equal(failure.tail, "failure")
  assert.equal(await readFile(failure.logPath, "utf8"), "complete log failure")
  assert.equal(await readFile(failure.logPath + ".rc", "utf8"), "test:17")
  assert.deepEqual(JSON.parse(await readFile(failure.logPath + ".args", "utf8")), ["--", "/bin/sh", "-c", command])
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
