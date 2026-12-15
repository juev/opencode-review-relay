import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { diffTrees, headInfo, inspectBaseline, statusPorcelain, worktreeTree } from "../src/core/git.js"

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: gitEnv }).trim()
}

async function makeRepo(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "relay-git-"))
  t.after(async () => await rm(root, { recursive: true, force: true }))
  git(root, "init", "-b", "main")
  git(root, "config", "user.email", "relay@example.com")
  git(root, "config", "user.name", "Relay Test")
  await writeFile(path.join(root, "a.txt"), "one\n")
  await writeFile(path.join(root, "b.txt"), "two\n")
  await writeFile(path.join(root, ".gitignore"), "ignored/\n")
  git(root, "add", "-A")
  git(root, "commit", "-m", "baseline")
  return root
}

test("clean worktree tree equals HEAD tree", async (t) => {
  const root = await makeRepo(t)
  const head = await headInfo(root)
  assert.match(head.commit, /^[0-9a-f]{40}$/)
  assert.equal(head.branch, "main")
  assert.equal(await statusPorcelain(root), "")
  assert.equal(await worktreeTree(root), head.tree)
  assert.equal(await worktreeTree(root, { baseTree: head.tree }), head.tree)
  assert.deepEqual(await inspectBaseline(root, head.tree), { ok: true, status: "", tree: head.tree })
})

test("candidate tree covers tracked edits, untracked files and deletions but not ignored files", async (t) => {
  const root = await makeRepo(t)
  const head = await headInfo(root)

  await writeFile(path.join(root, "a.txt"), "one changed\n")
  await writeFile(path.join(root, "new.txt"), "brand new\n")
  await rm(path.join(root, "b.txt"))
  await mkdir(path.join(root, "ignored"))
  await writeFile(path.join(root, "ignored", "secret.txt"), "do not track\n")

  const status = await statusPorcelain(root)
  assert.match(status, /a\.txt/)
  assert.match(status, /new\.txt/)
  assert.doesNotMatch(status, /secret\.txt/)

  const candidate = await worktreeTree(root, { baseTree: head.tree })
  assert.notEqual(candidate, head.tree)
  assert.equal(candidate, await worktreeTree(root))

  const diff = await diffTrees(root, head.tree, candidate)
  assert.equal(diff.truncated, false)
  assert.match(diff.text, /diff --git a\/a\.txt b\/a\.txt/)
  assert.match(diff.text, /\+one changed/)
  assert.match(diff.text, /diff --git a\/new\.txt b\/new\.txt/)
  assert.match(diff.text, /deleted file mode/)
  assert.doesNotMatch(diff.text, /secret\.txt/)
  assert.deepEqual(
    diff.files.map((file) => `${file.status} ${file.path}`).sort(),
    ["A new.txt", "D b.txt", "M a.txt"],
  )
})

test("ignored files alone leave the tree unchanged (documented blind spot)", async (t) => {
  const root = await makeRepo(t)
  const head = await headInfo(root)
  await mkdir(path.join(root, "ignored"))
  await writeFile(path.join(root, "ignored", "build.bin"), "noise")
  assert.equal(await worktreeTree(root, { baseTree: head.tree }), head.tree)
  assert.equal(await statusPorcelain(root), "")
})

test("the user index is never modified, including staged content", async (t) => {
  const root = await makeRepo(t)
  const head = await headInfo(root)

  await writeFile(path.join(root, "a.txt"), "staged change\n")
  git(root, "add", "a.txt")
  const indexBefore = git(root, "ls-files", "-s")
  const statusBefore = git(root, "status", "--porcelain")
  assert.match(statusBefore, /^M  a\.txt/m)

  const candidate = await worktreeTree(root, { baseTree: head.tree })
  const diff = await diffTrees(root, head.tree, candidate)

  assert.equal(git(root, "ls-files", "-s"), indexBefore)
  assert.equal(git(root, "status", "--porcelain"), statusBefore)
  assert.equal(git(root, "diff", "--cached", "--name-only"), "a.txt")
  assert.match(diff.text, /\+staged change/)

  // A staged-only change is still dirt: status must reject it even when the
  // worktree content is back at HEAD.
  await writeFile(path.join(root, "a.txt"), "one\n")
  const stagedOnly = await inspectBaseline(root, head.tree)
  assert.equal(stagedOnly.ok, false)
  assert.match(stagedOnly.status, /^M. a\.txt/m)
})

test("the temporary index directory is removed after fingerprinting", async (t) => {
  const root = await makeRepo(t)
  const head = await headInfo(root)
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "relay-tmp-"))
  t.after(async () => await rm(tmpRoot, { recursive: true, force: true }))

  await worktreeTree(root, { baseTree: head.tree, tmpRoot })
  assert.deepEqual(await readdir(tmpRoot), [])
})

test("review includes the complete patch and more than 500 changed paths", async (t) => {
  const root = await makeRepo(t)
  const head = await headInfo(root)
  await Promise.all(Array.from({ length: 500 }, (_, i) => writeFile(path.join(root, `file-${i}`), "new\n")))
  const last = "строка".repeat(11_000)
  await writeFile(path.join(root, "z.txt"), `${last}\n`)
  const candidate = await worktreeTree(root, { baseTree: head.tree })
  const diff = await diffTrees(root, head.tree, candidate)
  assert.equal(diff.files.length, 501)
  assert.deepEqual(diff.files.at(-1), { status: "A", path: "z.txt" })
  assert.ok(diff.text.endsWith(`+${last}\n`))
})
