import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { openWorkspace } from "../src/core/workspace.js"
import { runWorkspaceRelay } from "../src/core/workspace-relay.js"
import { detectChecks } from "../src/core/auto-checks.js"

Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" })
const git = (root, ...args) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
const write = (root, name, data) => fs.writeFile(path.join(root, name), data)
const read = (root, name) => fs.readFile(path.join(root, name), "utf8")

async function fixture(t, initialize = true, format = "sha1") {
  const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "relay-git-test-")))
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }))
  const root = path.join(tmpRoot, "source")
  await fs.mkdir(root)
  if (initialize) {
    git(root, "init", "-q", "-b", "main", `--object-format=${format}`)
    git(root, "config", "user.name", "Relay Test")
    git(root, "config", "user.email", "relay@example.com")
    await write(root, "a.txt", "one\n")
    await write(root, "b.txt", "two\n")
    await write(root, ".gitignore", "ignored/\n")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "baseline")
  }
  return { root, tmpRoot, async open(directory = root) {
    const workspace = await openWorkspace(directory, { tmpRoot })
    t.after(() => workspace.dispose())
    return workspace
  } }
}

test("snapshot accepts a 128 MiB file and still enforces both size limits", async (t) => {
  const { open } = await fixture(t)
  const stage = await (await open()).stage()
  const limit = 128 * 1024 * 1024
  const resize = (name, bytes) => fs.truncate(path.join(stage.root, name), bytes)
  await resize("a.txt", limit)
  await stage.tree()
  await resize("a.txt", limit + 1)
  await assert.rejects(stage.tree(), /file a.txt exceeds 134217728 bytes/)
  await resize("a.txt", limit)
  await resize("b.txt", limit)
  await assert.rejects(stage.tree(), /snapshot exceeds 268435456 bytes/)
})

async function candidate(workspace, edit = (root) => write(root, "a.txt", "reviewed\n")) {
  const stage = await workspace.stage()
  try {
    await edit(stage.root)
    return await stage.tree()
  } finally {
    await stage.dispose()
  }
}

function sourceState(root) {
  return {
    head: git(root, "rev-parse", "HEAD"),
    branch: git(root, "symbolic-ref", "HEAD"),
    refs: git(root, "for-each-ref", "--format=%(refname) %(objectname)"),
    index: git(root, "ls-files", "--stage"),
    status: git(root, "status", "--porcelain", "--untracked-files=all"),
  }
}

async function recover(workspace, tree, claim, parent) {
  const error = await workspace.apply(tree).then(() => assert.fail("expected refusal"), (error) => error)
  assert.match(error.message, claim)
  const { objectStore, commit } = error.detail
  assert.match(commit, /^[0-9a-f]{40}$/)
  assert.ok(error.message.includes(commit) && error.message.includes(objectStore))
  await workspace.dispose()
  const scratchGit = (...args) => git(workspace.root, `--git-dir=${objectStore}`, ...args)
  assert.equal(scratchGit("rev-parse", "refs/relay/approved"), commit)
  assert.equal(scratchGit("rev-parse", `${commit}^{tree}`), tree)
  assert.equal(scratchGit("show", `${commit}:a.txt`), "reviewed")
  if (parent) assert.equal(scratchGit("rev-parse", `${commit}^`), parent)
  return commit
}

for (const during of ["step", "final"]) {
  test(`failed ${during} review retains recoverable drafts without touching the source`, async t => {
    const { root, open } = await fixture(t)
    const before = sourceState(root)
    const workspace = await open()
    const steps = ["S1", "S2"].map(id => ({ id, dependsOn: [] }))
    const error = await runWorkspaceRelay({
      workspace, plan: { steps }, config: { maxFixRounds: 1, fixer: true },
      createHost: directory => ({
        async work({ kind, step }) {
          const file = step?.id === "S2" ? "b.txt" : "a.txt"
          await write(directory, file, kind === "step" ? "worker\n" : "repair\n")
        },
        async review({ focus, steps }) {
          const block = during === "step" ? steps[0].id === "S1" && focus === "code" : focus === "integration"
          return block ? '{"verdict":"changes_requested","findings":[{"summary":"still broken"}]}' : '{"verdict":"approve"}'
        },
        env: { checks: async () => [{ name: "test", ok: true }] },
      }),
    }).then(() => assert.fail("unexpected approval"), e => e)
    await workspace.dispose()
    assert.deepEqual(sourceState(root), before)
    assert.equal(error.code, "fix_exhausted")
    assert.match(error.message, /still broken/)
    const { objectStore, draftRef } = error.detail
    const saved = (...args) => git(root, `--git-dir=${objectStore}`, ...args)
    assert.equal(saved("show", `${draftRef}:a.txt`), "repair")
    assert.equal(saved("rev-parse", "refs/relay/base"), before.head)
    const refs = saved("for-each-ref", "--format=%(refname)", "refs/relay/drafts").split("\n")
    assert.ok(refs.some(ref => saved("show", `${ref}:a.txt`) === "worker"))
    assert.ok(refs.some(ref => saved("show", `${ref}:b.txt`) === "worker"))
    assert.equal(saved("for-each-ref", "refs/relay/approved"), "")
    assert.match(error.message, /git .*diff --binary refs\/relay\/base refs\/relay\/drafts\//)
  })
}

test("review receives a patch larger than the old Git capture buffer intact", async t => {
  const { open } = await fixture(t)
  const workspace = await open()
  const text = "x".repeat(8 * 1024 * 1024) + "конец\n"
  const tree = await candidate(workspace, stage => write(stage, "a.txt", text))
  const diff = await workspace.diff(workspace.baseline, tree)
  assert.ok(diff.text.endsWith(`+${text}`))
})

test("a reviewer context error retains both steps after one complete integration request", async t => {
  const { root, open } = await fixture(t)
  const workspace = await open()
  const before = sourceState(root)
  const text = "change".repeat(11_000)
  const requests = []
  const error = await runWorkspaceRelay({
    workspace, plan: { steps: ["a", "b"].map(id => ({ id, dependsOn: [] })) },
    config: { maxFixRounds: 3, fixer: true },
    createHost: directory => ({
      work: ({ step }) => write(directory, `${step.id}.txt`, `${text}${step.id}\n`),
      review: async ({ focus, diff }) => {
        if (focus === "integration") {
          requests.push(diff)
          throw new Error("context length exceeded")
        }
        return '{"verdict":"approve"}'
      },
      env: { checks: async () => [{ name: "test", ok: true }] },
    }),
  }).then(() => assert.fail("unexpected approval"), e => e)
  await workspace.dispose()
  assert.equal(requests.length, 1)
  assert.match(error.message, /context length exceeded/)
  assert.deepEqual(sourceState(root), before)
  const { objectStore, draftRef } = error.detail
  for (const id of ["a", "b"]) {
    assert.ok(requests[0].includes(`+${text}${id}\n`))
    assert.equal(git(root, `--git-dir=${objectStore}`, "show", `${draftRef}:${id}.txt`), text + id)
  }
})

test("automatic checks read committed blobs, not ignored files, later edits or symlinks", async (t) => {
  const f = await fixture(t)
  await write(f.root, ".gitignore", "Makefile\n")
  await write(f.root, "Makefile", "test:\n\tfalse\n")
  await write(f.root, "package.json", '{"scripts":{"test":"node --test"}}')
  await fs.symlink("a.txt", path.join(f.root, "package-lock.json"))
  git(f.root, "add", ".gitignore", "package.json", "package-lock.json")
  git(f.root, "commit", "-qm", "npm project")
  const workspace = await f.open()
  await write(f.root, "package.json", "{}")
  await fs.unlink(path.join(f.root, "package-lock.json"))
  await assert.rejects(detectChecks(workspace), /package-lock.json is not a regular file/)
})

test("Plan entry requires a Git worktree with an attached branch and a commit", async (t) => {
  const plain = await fixture(t, false)
  await assert.rejects(plain.open, /Git worktree.*(open|start)|open.*Git worktree/i)
  git(plain.root, "init", "-q", "-b", "main")
  await assert.rejects(plain.open, /commit/i)
  const repo = await fixture(t)
  git(repo.root, "checkout", "--quiet", "--detach")
  await assert.rejects(repo.open, /attach|switch.*branch/i)
})

const dirty = {
  staged: async (root) => { await write(root, "a.txt", "user\n"); git(root, "add", "a.txt") },
  unstaged: (root) => write(root, "a.txt", "user\n"),
  untracked: (root) => write(root, "unrelated.txt", "user\n"),
}
for (const [kind, edit] of Object.entries(dirty)) {
  test(`Plan entry refuses ${kind} changes without allocating scratch`, async (t) => {
    const f = await fixture(t)
    await edit(f.root)
    const before = sourceState(f.root)
    await assert.rejects(f.open, /clean.*(commit|remove|resolve)/i)
    assert.deepEqual(sourceState(f.root), before)
    assert.deepEqual(await fs.readdir(f.tmpRoot), ["source"])
  })
  test(`dispatch recheck refuses ${kind} changes`, async (t) => {
    const f = await fixture(t)
    const workspace = await f.open()
    await edit(f.root)
    await assert.rejects(workspace.verifySource(), /clean/i)
  })
  test(`apply refuses ${kind} changes and retains the exact reviewed commit`, async (t) => {
    const f = await fixture(t)
    const workspace = await f.open()
    const tree = await candidate(workspace)
    await edit(f.root)
    const before = sourceState(f.root)
    const commit = await recover(workspace, tree, /clean/i, before.head)
    assert.deepEqual(sourceState(f.root), before)
    assert.throws(() => git(f.root, "cat-file", "-e", commit), /Command failed/)
  })
}

test("staging preserves refs, stashes, hooks and ignored files", async (t) => {
  const { root, open } = await fixture(t)
  git(root, "branch", "other")
  git(root, "tag", "untouched")
  await write(root, "b.txt", "unrelated stash\n")
  git(root, "stash", "push", "-qm", "saved before Relay")
  const stashLog = git(root, "stash", "list")
  const gitDir = git(root, "rev-parse", "--absolute-git-dir")
  await write(gitDir, "FETCH_HEAD", "prior fetch marker\n")
  await fs.mkdir(path.join(root, "ignored"))
  await write(root, "ignored/secret", "unrelated and ignored\n")
  git(root, "config", "merge.autostash", "true")
  for (const hook of ["reference-transaction", "post-merge", "post-index-change"]) {
    await fs.writeFile(path.join(gitDir, "hooks", hook), "#!/bin/sh\ntouch relay-hook-was-run\n", { mode: 0o755 })
  }
  const before = sourceState(root)
  const workspace = await open()
  assert.equal(workspace.git, true)
  assert.equal(workspace.baseline, git(root, "rev-parse", "HEAD^{tree}"))
  const executable = 0o777 & ~process.umask()
  const tree = await candidate(workspace, async (stage) => {
    await write(stage, "a.txt", "reviewed\n")
    await fs.chmod(path.join(stage, "b.txt"), executable)
    await fs.symlink("not-there", path.join(stage, "dangling"))
    await fs.mkdir(path.join(stage, "docs"))
    await write(stage, "docs/new.txt", "hello\n")
  })
  assert.deepEqual(sourceState(root), before)
  const { commit, changed, candidateTree } = await workspace.apply(tree)
  assert.equal(changed, true)
  assert.equal(candidateTree, tree)
  assert.equal(commit, before.head)
  assert.equal(git(root, "write-tree"), tree)
  const after = sourceState(root)
  assert.equal(git(root, "diff"), "")
  assert.equal(after.head, before.head)
  assert.equal(after.branch, before.branch)
  assert.equal(after.refs, before.refs)
  assert.equal(git(root, "stash", "list"), stashLog)
  assert.equal(await read(gitDir, "FETCH_HEAD"), "prior fetch marker\n")
  assert.equal(await read(root, "a.txt"), "reviewed\n")
  assert.equal(await read(root, "ignored/secret"), "unrelated and ignored\n")
  assert.equal(await fs.readlink(path.join(root, "dangling")), "not-there")
  assert.equal((await fs.stat(path.join(root, "b.txt"))).mode & 0o777, executable)
  assert.equal(await read(root, "docs/new.txt"), "hello\n")
  await assert.rejects(fs.access(path.join(root, "relay-hook-was-run")), { code: "ENOENT" })
  await workspace.dispose()
  await assert.rejects(fs.access(workspace.scratch), { code: "ENOENT" })
})

test("linked source worktree stages changes only in its own index", async (t) => {
  const { root, tmpRoot, open } = await fixture(t)
  const linked = path.join(tmpRoot, "linked worktree")
  git(root, "worktree", "add", "-q", "-b", "linked", linked)
  const workspace = await open(linked)
  const original = git(root, "rev-parse", "HEAD")
  const tree = await candidate(workspace)
  const { commit } = await workspace.apply(tree)
  assert.equal(git(root, "rev-parse", "HEAD"), original)
  assert.equal(commit, original)
  assert.equal(git(linked, "rev-parse", "HEAD"), original)
  assert.equal(git(linked, "write-tree"), tree)
  assert.equal(await read(root, "a.txt"), "one\n")
  assert.equal(await read(linked, "a.txt"), "reviewed\n")
})

test("the scratch candidate uses the source Git object format", async (t) => {
  const { root, open } = await fixture(t, true, "sha256")
  const original = git(root, "rev-parse", "HEAD")
  const workspace = await open()
  const tree = await candidate(workspace)
  const { commit } = await workspace.apply(tree)
  assert.match(commit, /^[0-9a-f]{64}$/)
  assert.equal(commit, original)
  assert.equal(git(root, "rev-parse", "HEAD"), original)
  assert.equal(git(root, "write-tree"), tree)
})

test("no-change approval has no artificial commit and still checks the source", async (t) => {
  const f = await fixture(t)
  const workspace = await f.open()
  const before = sourceState(f.root)
  assert.deepEqual(await workspace.apply(workspace.baseline), { candidateTree: workspace.baseline, commit: before.head, changed: false })
  assert.deepEqual(sourceState(f.root), before)
  await dirty.unstaged(f.root)
  await assert.rejects(workspace.apply(workspace.baseline), /clean/i)
})

for (const [kind, advance] of Object.entries({
  branch: (root) => git(root, "switch", "-qc", "other"),
  HEAD: (root) => git(root, "commit", "--allow-empty", "-qm", "same tree, new HEAD"),
})) {
  test(`changed ${kind} with an identical tree fails dispatch and apply`, async (t) => {
    const { root, open } = await fixture(t)
    const workspace = await open()
    const original = git(root, "rev-parse", "HEAD")
    const tree = await candidate(workspace)
    advance(root)
    await assert.rejects(workspace.verifySource(), /branch or HEAD changed/i)
    const before = sourceState(root)
    await recover(workspace, tree, /branch or HEAD changed/i, original)
    assert.deepEqual(sourceState(root), before)
  })
}

for (const collision of [true, false]) {
  test(`native merge ${collision ? "refuses an ignored collision" : "can add a previously absent ignored path"}`, async (t) => {
    const { root, open } = await fixture(t)
    await fs.mkdir(path.join(root, "ignored"))
    await write(root, "ignored/secret", "keep me\n")
    const workspace = await open()
    const target = collision ? "ignored/secret" : "ignored/allowed"
    const tree = await candidate(workspace, async (stage) => {
      await write(stage, "a.txt", "reviewed\n")
      await fs.mkdir(path.join(stage, "ignored"))
      await write(stage, target, "approved\n")
      git(stage, "add", "-f", target)
    })
    const before = sourceState(root)
    if (collision) {
      await recover(workspace, tree, /merge.*overwritten/i)
      assert.deepEqual(sourceState(root), before)
      assert.equal(await read(root, "a.txt"), "one\n")
    } else {
      await workspace.apply(tree)
      assert.equal(await read(root, target), "approved\n")
    }
    assert.equal(await read(root, "ignored/secret"), "keep me\n")
  })
}

test("working-tree stages the exact reviewed tree without moving HEAD or refs", async (t) => {
  const { root, open } = await fixture(t)
  const workspace = await open()
  const before = sourceState(root)
  const tree = await candidate(workspace, async (stage) => {
    await write(stage, "a.txt", "changed\n")
    await fs.unlink(path.join(stage, "b.txt"))
    await write(stage, "new", Buffer.from([0, 3, 255]))
  })
  const result = await workspace.apply(tree)
  assert.equal(result.staged, true)
  assert.equal(sourceState(root).refs, before.refs)
  assert.equal(sourceState(root).head, before.head)
  assert.equal(git(root, "write-tree"), tree)
  assert.equal(git(root, "diff"), "")
  assert.equal(await read(root, "a.txt"), "changed\n")
  await assert.rejects(read(root, "b.txt"), { code: "ENOENT" })
})

test("working-tree rejects ignored collisions and stale edits without overwriting either", async (t) => {
  const { root, open } = await fixture(t)
  const workspace = await open()
  const tree = await candidate(workspace, async (stage) => {
    await fs.mkdir(path.join(stage, "ignored"))
    await write(stage, "ignored/local", "replacement")
    git(stage, "add", "-f", "ignored/local")
  })
  await fs.mkdir(path.join(root, "ignored"))
  await write(root, "ignored/local", "private")
  const before = sourceState(root)
  await assert.rejects(workspace.apply(tree), /overwritten/i)
  assert.equal(await read(root, "ignored/local"), "private")
  assert.deepEqual(sourceState(root), before)
  await write(root, "a.txt", "operator edit")
  await assert.rejects(workspace.apply(tree), /clean/i)
  assert.equal(await read(root, "a.txt"), "operator edit")
})

test("staging preserves an existing squash message and retains the candidate", async (t) => {
  const { root, open } = await fixture(t)
  const workspace = await open()
  const tree = await candidate(workspace)
  const before = sourceState(root)
  await write(root, ".git/SQUASH_MSG", "prior message\n")
  await recover(workspace, tree, /SQUASH_MSG/)
  assert.equal(await read(root, ".git/SQUASH_MSG"), "prior message\n")
  assert.deepEqual(sourceState(root), before)
})

test("locked index preserves the source and a recoverable candidate", async (t) => {
  const { root, open } = await fixture(t)
  const workspace = await open()
  const tree = await candidate(workspace)
  const before = sourceState(root)
  await write(root, ".git/index.lock", "operator lock\n")
  await recover(workspace, tree, /merge.*index.lock/i)
  assert.deepEqual(sourceState(root), before)
  assert.equal(await read(root, ".git/index.lock"), "operator lock\n")
  assert.equal(await read(root, "a.txt"), "one\n")
})

test("a directory-to-file transition does not overwrite ignored contents", async (t) => {
  const { root, open } = await fixture(t)
  await fs.mkdir(path.join(root, "pkg"))
  await write(root, "pkg/base", "tracked\n")
  await write(root, ".git/info/exclude", "pkg/secret\n")
  await write(root, "pkg/secret", "keep me\n")
  git(root, "add", "pkg/base")
  git(root, "commit", "-qm", "package")
  const workspace = await open()
  const tree = await candidate(workspace, async (stage) => {
    await write(stage, "a.txt", "reviewed\n")
    await fs.rm(path.join(stage, "pkg"), { recursive: true })
    await write(stage, "pkg", "replacement\n")
  })
  const before = sourceState(root)
  await recover(workspace, tree, /merge.*(lose|overwrite)/i)
  assert.deepEqual(sourceState(root), before)
  assert.equal(await read(root, "pkg/secret"), "keep me\n")
  assert.equal(await read(root, "pkg/base"), "tracked\n")
})

test("Plan refuses an in-progress Git operation even with clean status", async (t) => {
  const f = await fixture(t)
  await write(f.root, ".git/MERGE_HEAD", `${git(f.root, "rev-parse", "HEAD")}\n`)
  assert.equal(git(f.root, "status", "--porcelain"), "")
  await assert.rejects(f.open, /Git operation.*MERGE_HEAD/i)
})

test("private scratch is not created inside the source checkout", async (t) => {
  const { root } = await fixture(t)
  const inside = path.join(root, "ignored")
  await fs.mkdir(inside)
  await assert.rejects(openWorkspace(root, { tmpRoot: inside }), /scratch.*outside/i)
  assert.deepEqual(await fs.readdir(inside), [])
})

for (const remove of [false, true]) {
  test(`private mode is refused before Git can ${remove ? "remove" : "replace"} the file`, async (t) => {
    const { root, open } = await fixture(t)
    const privatePath = remove ? "b.txt" : "a.txt"
    const workspace = await open()
    const tree = await candidate(workspace, async (stage) => {
      await write(stage, "a.txt", "reviewed\n")
      if (remove) await fs.rm(path.join(stage, privatePath))
    })
    const mode = (0o666 & ~process.umask()) === 0o600 ? 0o400 : 0o600
    await fs.chmod(path.join(root, privatePath), mode)
    const commit = await recover(workspace, tree, /mode|permissions/i)
    assert.throws(() => git(root, "cat-file", "-e", commit), /Command failed/)
    assert.equal((await fs.stat(path.join(root, privatePath))).mode & 0o777, mode)
    assert.equal(await read(root, "a.txt"), "one\n")
  })
}

for (const bit of ["skip-worktree", "assume-unchanged"]) {
  test(`Plan entry refuses ${bit} index entries`, async (t) => {
    const f = await fixture(t)
    git(f.root, "update-index", `--${bit}`, "a.txt")
    await assert.rejects(f.open, /index.*(flags|bits)/i)
  })
}

test("raw tracked mode must agree with HEAD even if Git status ignores it", async (t) => {
  const f = await fixture(t)
  git(f.root, "config", "core.filemode", "false")
  await fs.chmod(path.join(f.root, "a.txt"), 0o755)
  assert.equal(git(f.root, "status", "--porcelain"), "")
  await assert.rejects(f.open, /raw|mode/i)
})

test("core.autocrlf=input stages the exact reviewed bytes without changing Git config", async (t) => {
  const { root, open } = await fixture(t)
  git(root, "config", "core.autocrlf", "input")
  const head = git(root, "rev-parse", "HEAD")
  const workspace = await open()
  const tree = await candidate(workspace, (stage) => write(stage, "a.txt", "reviewed\r\n"))
  await workspace.apply(tree)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "config", "--get", "core.autocrlf"), "input")
  assert.equal(git(root, "write-tree"), tree)
  assert.equal(await read(root, "a.txt"), "reviewed\r\n")
})

test("core.autocrlf=input cannot hide CRLF bytes behind a clean status", async (t) => {
  const { root, open } = await fixture(t)
  git(root, "config", "core.autocrlf", "input")
  await write(root, "a.txt", "one\r\n")
  git(root, "add", "a.txt")
  assert.equal(git(root, "status", "--porcelain"), "")
  await assert.rejects(open, /raw working-tree bytes/)
  assert.equal(await read(root, "a.txt"), "one\r\n")
})

test("apply rechecks core.autocrlf and refuses checkout conversion", async (t) => {
  const { root, open } = await fixture(t)
  git(root, "config", "core.autocrlf", "input")
  const workspace = await open()
  const tree = await candidate(workspace)
  git(root, "config", "core.autocrlf", "true")
  const before = sourceState(root)
  await recover(workspace, tree, /core\.autocrlf/)
  assert.deepEqual(sourceState(root), before)
  assert.equal(await read(root, "a.txt"), "one\n")
})

test("source filters are refused without running them", async (t) => {
  const f = await fixture(t)
  git(f.root, "config", "filter.test.clean", "touch filter-ran; cat")
  await write(f.root, ".git/info/attributes", "*.txt filter=test\n")
  await assert.rejects(f.open, /filter/i)
  await assert.rejects(fs.access(path.join(f.root, "filter-ran")), { code: "ENOENT" })
})

test("Plan entry requires the live attribute view even with a valid attr.tree setting", async (t) => {
  const { root, tmpRoot, open } = await fixture(t)
  git(root, "config", "attr.tree", "HEAD")
  await assert.rejects(open, /unsupported.*attr\.tree|attr\.tree.*live/i)
  assert.equal(git(root, "config", "--get", "attr.tree"), "HEAD")
  assert.deepEqual(await fs.readdir(tmpRoot), ["source"])
})

test("apply retains approval when a local attribute file is outside the reviewed tree", async (t) => {
  const { root, open } = await fixture(t)
  await write(root, ".git/info/exclude", "/.gitattributes\n")
  const local = "# Local notes only\n"
  await write(root, ".gitattributes", local)
  const workspace = await open()
  const tree = await candidate(workspace)
  const before = sourceState(root)
  const commit = await recover(workspace, tree, /untracked.*\.gitattributes/i, before.head)
  assert.throws(() => git(root, "cat-file", "-e", commit), /Command failed/)
  assert.deepEqual(sourceState(root), before)
  assert.equal(await read(root, ".gitattributes"), local)
  assert.equal(await read(root, "a.txt"), "one\n")
})

test("staging accepts ordinary merge preferences without changing the config", async (t) => {
  const { root, open } = await fixture(t)
  const branch = "topic/review=ready"
  git(root, "switch", "-qc", branch)
  const settings = [[`branch.${branch}.mergeOptions`, "--no-stat"], ["pull.twohead", "resolve"]]
  for (const [key, value] of settings) git(root, "config", key, value)
  const original = git(root, "rev-parse", "HEAD")
  const workspace = await open()
  const tree = await candidate(workspace)
  const { commit } = await workspace.apply(tree)
  assert.equal(commit, original)
  assert.equal(git(root, "rev-parse", "HEAD"), original)
  assert.equal(git(root, "symbolic-ref", "--short", "HEAD"), branch)
  for (const [key, value] of settings) assert.equal(git(root, "config", "--get", key), value)
})

test("staging can install and remove tracked non-transforming attributes", async (t) => {
  const { root, open } = await fixture(t)
  const attributes = "*.txt -text\n"
  await write(root, ".gitattributes", attributes)
  git(root, "add", ".gitattributes")
  git(root, "commit", "-qm", "literal text bytes")
  await fs.mkdir(path.join(root, "ignored"))
  await write(root, "ignored/.gitattributes", "*.txt diff\n")
  const workspace = await open()
  const tree = await candidate(workspace, async (stage) => {
    await fs.rm(path.join(stage, ".gitattributes"))
    await fs.mkdir(path.join(stage, "docs"))
    await write(stage, "docs/.gitattributes", attributes)
    await write(stage, "docs/new.txt", "new\n")
    await write(stage, "a.txt", "reviewed\n")
  })
  await workspace.apply(tree)
  assert.equal(git(root, "write-tree"), tree)
  assert.equal(git(root, "diff"), "")
  assert.equal(await read(root, "docs/.gitattributes"), attributes)
  assert.equal(await read(root, "docs/new.txt"), "new\n")
  assert.equal(await read(root, "ignored/.gitattributes"), "*.txt diff\n")
  await assert.rejects(fs.access(path.join(root, ".gitattributes")), { code: "ENOENT" })
})

for (const attribute of ["eol=crlf", "-working-tree-encoding", "working-tree-encoding=unspecified"]) {
  test(`reviewed checkout attribute ${attribute} is refused without modifying the source`, async (t) => {
    const { root, open } = await fixture(t)
    const workspace = await open()
    const tree = await candidate(workspace, async (stage) => {
      await write(stage, "a.txt", "reviewed\n")
      await write(stage, ".gitattributes", `a.txt ${attribute}\n`)
    })
    const before = sourceState(root)
    await recover(workspace, tree, /checkout attribute/i, before.head)
    assert.deepEqual(sourceState(root), before)
    assert.equal(await read(root, "a.txt"), "one\n")
    await assert.rejects(fs.access(path.join(root, ".gitattributes")), { code: "ENOENT" })
  })
}

test("gitlinks are refused even with no checked-out submodule", async (t) => {
  const f = await fixture(t)
  git(f.root, "update-index", "--add", "--cacheinfo", `160000,${git(f.root, "rev-parse", "HEAD")},sub`)
  git(f.root, "commit", "-qm", "gitlink")
  await assert.rejects(f.open, /submodule|gitlink/i)
})

test("parallel stages compose disjoint edits and reject incompatible overlaps", async (t) => {
  const { root, open } = await fixture(t)
  const workspace = await open()
  const [a, b, overlap] = await Promise.all([
    candidate(workspace), candidate(workspace, (stage) => write(stage, "b.txt", "parallel\n")),
    candidate(workspace, (stage) => write(stage, "a.txt", "conflict\n")),
  ])
  const combined = await workspace.integrate(workspace.baseline, [a, b])
  assert.equal(combined, await workspace.integrate(workspace.baseline, [b, a, a]))
  await assert.rejects(workspace.integrate(workspace.baseline, [a, overlap]), /same path differently/i)
  const stage = await workspace.stage(combined)
  await write(stage.root, "c.txt", "dependent\n")
  const reviewed = await stage.tree()
  await stage.dispose()
  const diff = await workspace.diff(workspace.baseline, reviewed)
  assert.match(diff.text, /\+dependent/)
  assert.deepEqual(diff.files.map(({ path }) => path), ["a.txt", "b.txt", "c.txt"])
  await workspace.apply(reviewed)
  assert.equal(await read(root, "a.txt"), "reviewed\n")
  assert.equal(await read(root, "b.txt"), "parallel\n")
  assert.equal(await read(root, "c.txt"), "dependent\n")
})

test("file-to-directory transition composes; an incompatible parallel descendant does not", async (t) => {
  const { root, open } = await fixture(t)
  const workspace = await open()
  const [transition, b, leaf, child] = await Promise.all([
    candidate(workspace, async (stage) => {
      await fs.rm(path.join(stage, "a.txt"))
      await fs.mkdir(path.join(stage, "a.txt"))
      await write(stage, "a.txt/child", "reviewed\n")
    }),
    candidate(workspace, (stage) => write(stage, "b.txt", "parallel\n")),
    candidate(workspace, (stage) => write(stage, "new", "leaf\n")),
    candidate(workspace, async (stage) => {
      await fs.mkdir(path.join(stage, "new"))
      await write(stage, "new/child", "child\n")
    }),
  ])
  await assert.rejects(workspace.integrate(workspace.baseline, [leaf, child]), /file and a child path/i)
  const combined = await workspace.integrate(workspace.baseline, [transition, b])
  const stage = await workspace.stage(combined)
  assert.equal(await stage.tree(), combined)
  await stage.dispose()
  await workspace.apply(combined)
  assert.equal(await read(root, "a.txt/child"), "reviewed\n")
})

const linux = { skip: process.platform !== "linux" }
function python(code, file) { execFileSync("python3", ["-I", "-S", "-c", code, file]) }

test("Linux xattrs on a tracked replacement are refused", linux, async (t) => {
  const { root, open } = await fixture(t)
  const workspace = await open()
  const tree = await candidate(workspace)
  const file = path.join(root, "a.txt")
  python("import os, sys; os.setxattr(sys.argv[1], 'user.relay-test', b'keep')", file)
  await recover(workspace, tree, /extended attributes/i)
  python("import os, sys; assert os.getxattr(sys.argv[1], 'user.relay-test') == b'keep'", file)
})

test("Linux default ACL on a destination parent is refused", linux, async (t) => {
  const { root, open } = await fixture(t)
  const workspace = await open()
  const tree = await candidate(workspace)
  python(`import os, struct, sys
entries = [(1, 7, 0xffffffff), (2, 4, 65534), (4, 5, 0xffffffff), (16, 5, 0xffffffff), (32, 5, 0xffffffff)]
os.setxattr(sys.argv[1], 'system.posix_acl_default', struct.pack('<I', 2) + b''.join(struct.pack('<HHI', *entry) for entry in entries))`, root)
  await recover(workspace, tree, /ACL/i)
  assert.equal(await read(root, "a.txt"), "one\n")
})

test("Apple Silicon APFS refuses a changed path with an xattr before Git writes", {
  skip: process.platform !== "darwin" || process.arch !== "arm64",
}, async (t) => {
  const { root, open } = await fixture(t)
  const workspace = await open()
  const tree = await candidate(workspace)
  const file = path.join(root, "a.txt")
  execFileSync("xattr", ["-w", "user.relay-test", "keep", file])
  await recover(workspace, tree, /extended attributes/i)
  assert.equal(execFileSync("xattr", ["-p", "user.relay-test", file], { encoding: "utf8" }).trim(), "keep")
})
