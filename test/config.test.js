import test from "node:test"
import assert from "node:assert/strict"

import { parseConfig } from "../src/config.js"

const base = {
  roles: {
    worker: { provider: "flash", model: "flash-2" },
    reviewer: { provider: "sol", model: "sol-1" },
  },
  checks: [{ name: "unit", command: "npm test" }],
}

test("minimal valid options get documented defaults", () => {
  const config = parseConfig(base)
  assert.equal(config.approval, "command")
  assert.throws(() => parseConfig({ ...base, approval: "form" }), /approval.*command/)
  assert.throws(() => parseConfig({ ...base, approval: "auto" }), /approval/)
  assert.equal(config.planner, undefined)
  assert.deepEqual(config.fixer, { provider: "flash", model: "flash-2" })
  assert.equal(config.maxFixRounds, 3)
  assert.equal(config.maxDiffBytes, 120_000)
  assert.equal(config.maxSteps, 12)
  assert.equal(config.maxParallel, 2)
  assert.equal(config.sessionTimeoutMs, 1_800_000)
  assert.equal(config.keepSessions, true)
  assert.deepEqual(config.checks, [{ name: "unit", command: "npm test" }])
})

test("only final checks opt into automatic discovery", () => {
  assert.equal(parseConfig({ ...base, checks: "auto" }).checks, "auto")
  for (const checks of [undefined, null, "AUTO", true]) {
    assert.throws(() => parseConfig({ ...base, checks }), /options.checks/)
  }
  for (const key of ["prepare", "generate", "stepChecks"]) {
    assert.throws(() => parseConfig({ ...base, [key]: "auto" }), /non-empty array/)
  }
})

test("roles may share a model; the fixer defaults to the worker", () => {
  const shared = parseConfig({
    ...base,
    roles: {
      ...base.roles,
      reviewer: { provider: "flash", model: "flash-2" },
      worker: { provider: "flash", model: "flash-2" },
    },
  })
  assert.deepEqual(shared.reviewer, { provider: "flash", model: "flash-2" })
  assert.deepEqual(shared.fixer, { provider: "flash", model: "flash-2" })

  const explicit = parseConfig({ ...base, roles: { ...base.roles, fixer: { provider: "flash", model: "flash-2-fix" } } })
  assert.deepEqual(explicit.fixer, { provider: "flash", model: "flash-2-fix" })
})

test("invalid options fail closed", () => {
  assert.throws(() => parseConfig(undefined), /must be an object/)
  assert.throws(() => parseConfig({ ...base, roles: { ...base.roles, worker: { provider: " ", model: "x" } } }), /provider/)
  assert.throws(() => parseConfig({ ...base, checks: [] }), /non-empty array/)
  assert.throws(() => parseConfig({ ...base, checks: [{ name: "a", command: "true" }, { name: "a", command: "true" }] }), /duplicate/)
  assert.throws(() => parseConfig({ ...base, maxFixRounds: 99 }), /maxFixRounds/)
  assert.throws(() => parseConfig({ ...base, maxDiffBytes: 100 }), /maxDiffBytes/)
  assert.throws(() => parseConfig({ ...base, maxParallel: 5 }), /maxParallel/)
  for (const invalid of [
    { roles: { ...base.roles, reviewer: { ...base.roles.reviewer, agent: "" } } }, { checkLog: "./check-log.mjs" },
    { stepChecks: [{ name: "test", command: "" }] },
  ]) assert.throws(() => parseConfig({ ...base, ...invalid }))
})
