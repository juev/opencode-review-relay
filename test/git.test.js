import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beginGit } from "../src/git.js"

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "relay-test-"))
  t.after(() => rmSync(cwd, { recursive: true }))
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd()
  const write = (name, value) => writeFileSync(join(cwd, name), value + "\n")
  git("init", "-q", "-b", "main")
  git("config", "user.name", "Relay")
  git("config", "user.email", "relay@example.invalid")
  git("config", "commit.gpgsign", "false")
  write("owned", "before")
  write("user", "before")
  git("add", "owned", "user")
  git("commit", "-qm", "base")
  return { cwd, git, write }
}

test("step commits isolate parallel edits and squash without disturbing staged or unstaged work", async t => {
  const { cwd, git, write } = fixture(t)
  const base = git("rev-parse", "HEAD")
  write("user", "staged")
  git("add", "user")
  write("user", "unstaged")
  write("notes", "personal")
  const before = git("status", "--porcelain")
  const run = await beginGit(cwd)
  write("owned", "after")
  write("new [1]", "added")
  await assert.rejects(run.review(["user"]), /Existing user/)
  await assert.rejects(run.review(["notes"]), /Existing user/)
  const first = await run.record(await run.review(["owned"]), "First")
  assert.equal(git("diff", "--name-only", base, first), "owned")
  const next = await run.review(["new [1]"])
  assert.match(next.diff, /\+added/)
  const second = await run.record(next, "Second")
  assert.equal(git("rev-parse", "HEAD^"), first)
  const combined = await run.review()
  assert.match(combined.diff, /\+added/)
  assert.match(combined.diff, /\+after/)
  assert.doesNotMatch(combined.diff, /personal|staged/)
  await run.record(combined, "Both")
  assert.equal(git("rev-parse", "HEAD^"), base)
  assert.equal(git("diff", second, "HEAD"), "")
  assert.equal(git("show", ":user"), "staged")
  assert.equal(git("status", "--porcelain"), before)
})

test("a stale review or an intervening commit cannot authorize a write", async t => {
  const { cwd, git, write } = fixture(t)
  const run = await beginGit(cwd)
  write("owned", "change")
  const review = await run.review(["owned"])
  write("owned", "new change")
  await assert.rejects(run.record(review, "No"), /since review/)
  await run.record(await run.review(["owned"]), "One")
  write("owned", "third change")
  await run.record(await run.review(["owned"]), "Two")
  const integration = await run.review()
  git("commit", "--allow-empty", "-qm", "external")
  await assert.rejects(run.record(integration, "No"), /outside Relay/)
  assert.equal(git("log", "-3", "--format=%s"), "external\nTwo\nOne")
})

test("recover a committed step or squash from the last pre-write checkpoint without replay", async t => {
  const { cwd, git, write } = fixture(t)
  let run = await beginGit(cwd)
  const base = git("rev-parse", "HEAD")
  for (const file of ["owned", "new"]) {
    write(file, "changed")
    const saved = run.checkpoint(new Map([[file, file]]))
    let intent
    await run.record({ ...await run.review([file]), step: file }, file, op => { intent = op })
    run = await beginGit(cwd, undefined, saved, intent)
    assert.equal(run.recovered, "commit")
    assert.equal(run.checkpoint(new Map()).commits.at(-1).step, file)
  }
  const saved = run.checkpoint(new Map())
  let intent
  await run.record(await run.review(), "finish", op => { intent = op })
  assert.equal((await beginGit(cwd, undefined, saved, intent)).recovered, "finish")
  assert.equal(git("rev-parse", "HEAD^"), base)
})
