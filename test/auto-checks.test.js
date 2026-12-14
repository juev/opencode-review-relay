import assert from "node:assert/strict"
import test from "node:test"
import { detectChecks } from "../src/core/auto-checks.js"

const go = { "go.mod": "module example.com/demo\n" }
const npm = { "package.json": JSON.stringify({ scripts: { test: "node --test" } }) }
const detect = (files) => detectChecks({
  hasBaselineFile: (name) => Object.hasOwn(files, name),
  readBaselineFile: async (name) => files[name],
})

test("Makefile test wins over language markers and includes only literal targets in order", async () => {
  const Makefile = ".PHONY: test lint check\ncheck: test\nlint :\ntest: dep\nlint:\nrelease:\n"
  assert.deepEqual(await detect({ ...go, ...npm, Makefile }), [
    { name: "lint", kind: "lint", command: "make -f Makefile lint" },
    { name: "test", kind: "test", command: "make -f Makefile test" },
    { name: "check", kind: "check", command: "make -f Makefile check" },
  ])
  const onlyTest = await detect({ Makefile: "test::\n\tlint:\n# check:\n" })
  assert.deepEqual(onlyTest.map((c) => c.name), ["test"])
})

test("without a test rule Go and npm select fixed commands, with npm ci only for a lockfile", async () => {
  const Makefile = "lint:\ncheck:\n.PHONY: test\n# test:\n\ttest:\ntest := nope\ntest-other:\n"
  assert.deepEqual(await detect({ ...go, Makefile }), [{ name: "test", kind: "test", command: "go test ./..." }])
  assert.deepEqual(await detect({ ...npm, Makefile }), [{ name: "test", kind: "test", command: "npm test" }])
  assert.deepEqual(await detect({ ...npm, "package-lock.json": "{}" }), [
    { name: "test", kind: "test", command: "npm ci --ignore-scripts && npm test" },
  ])
})

test("ambiguous projects, invalid manifests and missing tests require explicit checks", async () => {
  for (const files of [
    {}, { ...go, ...npm }, { "sub/go.mod": "" }, { Makefile: "check: lint\nlint:" },
    { "package.json": "{" }, { "package.json": "{}" }, { "package.json": '{"scripts":{"test":"  "}}' },
    { "package.json": '{"scripts":{"test":true}}' },
  ]) {
    await assert.rejects(detect(files), { code: "checks_missing", message: /Set options.checks explicitly/ })
  }
})
