import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { insideStage, registerRoleStage, resolveForStage, stageViolation, ROLE_STAGES } from "../src/adapter/opencode-stage.js"

async function fixture(t) {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), "relay-stage-"))
  t.after(async () => await rm(base, { recursive: true, force: true }))
  const stage = path.join(base, "stage")
  const outside = path.join(base, "outside")
  await mkdir(stage)
  await mkdir(outside)
  await writeFile(path.join(stage, "inside.txt"), "inside\n")
  await writeFile(path.join(outside, "secret.txt"), "secret\n")
  await symlink(outside, path.join(stage, "escape"))
  return { base, stage, outside }
}

test("native write and read paths stay inside the stage after symlink resolution", async (t) => {
  const { stage } = await fixture(t)
  assert.equal(stageViolation({ tool: "write", input: { path: "inside.txt" } }, stage), null)
  assert.equal(stageViolation({ tool: "write", input: { path: "new/nested.txt" } }, stage), null)
  assert.match(stageViolation({ tool: "write", input: { path: "escape/pwned.txt" } }, stage), /outside the stage/)
  assert.match(stageViolation({ tool: "write", input: { path: "/etc/passwd" } }, stage), /outside the stage/)
  assert.match(stageViolation({ tool: "edit", input: { path: "escape/secret.txt" } }, stage), /outside the stage/)
  assert.match(stageViolation({ tool: "read", input: { path: "escape/secret.txt" } }, stage), /outside the stage/)
  assert.match(stageViolation({ tool: "read", input: { path: "../outside/secret.txt" } }, stage), /outside the stage/)
  assert.equal(stageViolation({ tool: "read", input: { path: "inside.txt" } }, stage), null)
  // The read tool's internal skill URIs are not filesystem paths.
  assert.equal(stageViolation({ tool: "read", input: { path: "skill://review" } }, stage), null)
})

test("patch headers are validated one by one, including moves", async (t) => {
  const { stage } = await fixture(t)
  const inside = "*** Begin Patch\n*** Update File: inside.txt\n@@\n-old\n+new\n*** End Patch"
  assert.equal(stageViolation({ tool: "patch", input: { patchText: inside } }, stage), null)
  for (const header of [
    "*** Update File: escape/secret.txt",
    "*** Add File: escape/added.txt",
    "*** Delete File: escape/secret.txt",
    "*** Update File: inside.txt\n*** Move to: escape/moved.txt",
  ]) {
    const text = `*** Begin Patch\n${header}\n@@\n-a\n+b\n*** End Patch`
    assert.match(stageViolation({ tool: "patch", input: { patchText: text } }, stage), /outside the stage/, header)
  }
})

test("unidentified roles cannot change the resolution base or run code", async (t) => {
  const { stage } = await fixture(t)
  for (const tool of ["cd", "execute", "shell", "bash"]) {
    assert.match(stageViolation({ tool, input: { path: "inside.txt" } }, stage), /can leave or extend the stage/)
  }
})

test("search paths are confined too", async (t) => {
  const { stage } = await fixture(t)
  assert.equal(stageViolation({ tool: "grep", input: { path: "." } }, stage), null)
  assert.match(stageViolation({ tool: "grep", input: { path: "../outside" } }, stage), /outside the stage/)
  assert.match(stageViolation({ tool: "glob", input: { path: "escape" } }, stage), /outside the stage/)
})

test("resolveForStage follows existing symlinks and appends missing components", async (t) => {
  const { stage, outside } = await fixture(t)
  assert.equal(insideStage(resolveForStage("inside.txt", stage), stage), true)
  assert.equal(resolveForStage("escape/missing/added.txt", stage), path.join(outside, "missing", "added.txt"))
  assert.equal(insideStage(resolveForStage("escape/missing/added.txt", stage), stage), false)
})

test("a dangling symlink cannot be used to create an outside file", async (t) => {
  const { stage, outside } = await fixture(t)
  await symlink(path.join(outside, "missing.txt"), path.join(stage, "dangling"))
  assert.match(stageViolation({ tool: "write", input: { path: "dangling" } }, stage), /outside the stage/)
  assert.match(stageViolation({ tool: "read", input: { path: "dangling" } }, stage), /outside the stage/)
})

test("role stage registration keeps the role and root together per session", () => {
  registerRoleStage("session-a", "/tmp/stage-a", "worker")
  assert.deepEqual(ROLE_STAGES.get("session-a"), { root: "/tmp/stage-a", role: "worker" })
  registerRoleStage("__proto__", "/tmp/stage-proto", "reviewer")
  assert.deepEqual(ROLE_STAGES.get("__proto__"), { root: "/tmp/stage-proto", role: "reviewer" })
})
