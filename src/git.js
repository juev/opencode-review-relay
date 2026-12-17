import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { lstatSync } from "node:fs"
import { lstat } from "node:fs/promises"
import { join, posix } from "node:path"

const exec = promisify(execFile)
const digest = text => createHash("sha256").update(text).digest("hex")

export function filePath(path) {
  if (typeof path !== "string" || !path || path === "." || path.startsWith("/") ||
      path.endsWith("/") || posix.normalize(path) !== path || path.split("/").includes("..") ||
      path.toLowerCase().split("/").includes(".git") || /[\0\r\n\\]/.test(path)) {
    throw new Error(`Expected an exact repository-relative file path: ${path}`)
  }
  return path
}

// Keep a list of the paths we must leave alone, not a copy of the user's tree.
// The commit chain begins at execution, never while the user is planning.
export async function beginGit(directory, authorize = async () => {}, saved, intent) {
  let cwd = directory
  let marker
  const git = async (...args) => {
    await authorize(args)
    const env = marker ? { ...process.env, GIT_REFLOG_ACTION: marker } : process.env
    return (await exec("git", ["--literal-pathspecs", ...args], { cwd, env, maxBuffer: 32 * 1024 * 1024 })).stdout
  }
  cwd = (await git("rev-parse", "--show-toplevel")).trimEnd()
  const head = async () => (await git("rev-parse", "--verify", "HEAD")).trim()
  const branch = async () => (await git("rev-parse", "--symbolic-full-name", "HEAD")).trim()
  const common = (await git("rev-parse", "--path-format=absolute", "--git-common-dir")).trimEnd()
  let tip = await head()
  const ref = await branch()
  const base = saved?.base ?? tip
  const commits = saved?.commits.slice() ?? []
  let recovered

  async function changes() {
    const raw = await git("status", "--porcelain=v1", "--no-renames", "-z", "--untracked-files=all")
    return new Map(raw.split("\0").filter(Boolean).map(row => [row.slice(3), row.slice(0, 2)]))
  }
  const status = await changes()
  const initial = saved ? new Set(saved.initial) : new Set(status.keys())
  const ignoreCase = (await git("config", "--type=bool", "--default=false", "core.ignorecase")).trim() === "true"
  const key = file => ignoreCase ? file.normalize("NFC").toLowerCase() : file
  const protectedPaths = new Set([...initial].map(key))
  const checkTip = async () => {
    if (await branch() !== ref || await head() !== tip) {
      throw new Error("The checkout changed outside Relay. Keep the step commits and inspect the history.")
    }
  }
  const available = file => {
    filePath(file)
    if (protectedPaths.has(key(file))) throw new Error(`Existing user changes in ${file}; cannot isolate this step`)
    let path = cwd
    for (const component of file.split("/")) {
      path = join(path, component)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) break
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) {
        throw new Error(`Cannot isolate linked path: ${file}`)
      }
    }
  }
  const flags = ["--no-ext-diff", "--no-textconv", "--binary", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"]

  // Detect replacements, deletions and edits during the handoff, including
  // new files that are not in Git yet. Never follow a link supplied by a writer.
  function fingerprint(file) {
    available(file)
    const stat = lstatSync(join(cwd, file), { throwIfNoEntry: false, bigint: true })
    if (!stat) return null
    if (!stat.isFile()) throw new Error(`Expected a regular file: ${file}`)
    return [stat.dev, stat.ino, stat.mode, stat.size, stat.ctimeNs, stat.mtimeNs].join(":")
  }
  function checkpoint(owners) {
    const pending = [...owners.keys()].map(file => [file, fingerprint(file)])
    return { root: cwd, common, ref, base, commits: commits.slice(), initial: [...initial], pending }
  }
  if (saved) {
    const before = commits.at(-1)?.sha ?? base
    if (cwd !== saved.root || common !== saved.common || ref !== saved.ref) {
      throw new Error("Checkout, branch or HEAD changed during Relay reload")
    }
    if (intent && intent.tip !== before) throw new Error("Invalid pending Git operation")
    if (intent?.replacement === tip) {
      if ((await git("show", "-s", "--format=%P", tip)).trim() !== base ||
          await git("diff", ...flags, before, tip, "--")) throw new Error("Unexpected squash result")
      recovered = "finish"
    } else if (tip !== before) {
      if (!intent?.files || (await git("show", "-s", "--format=%P", tip)).trim() !== before ||
          !(await git("reflog", "-1", "--format=%gs", "HEAD")).startsWith(`${intent.marker}: `)) {
        throw new Error("Checkout, branch or HEAD changed during Relay reload")
      }
      const paths = (await git("diff", "--name-only", "--no-renames", "-z", before, tip, "--")).split("\0").filter(Boolean)
      let patch = ""
      for (const file of intent.files) patch += await git("diff", ...flags, before, tip, "--", filePath(file))
      if (paths.length !== intent.files.length || paths.some(file => !intent.files.includes(file)) ||
          digest(patch) !== intent.hash) throw new Error("Unexpected interrupted commit")
      commits.push({ step: intent.step, sha: tip })
      recovered = "commit"
    }
    if (commits.length) {
      const history = await git("rev-list", "--reverse", "--parents", `${base}..${commits.at(-1).sha}`, "--")
      const expected = commits.map(({ sha }, i) => `${sha} ${commits[i - 1]?.sha ?? base}\n`).join("")
      if (history !== expected) throw new Error("Relay step history changed during reload")
    }
    const pending = new Map(saved.pending)
    for (const [file, state] of status) {
      if (!initial.has(file) && (!pending.has(file) || (state !== "??" && state[0] !== " "))) {
        throw new Error(`Cannot isolate change after Relay reload: ${file}`)
      }
    }
    for (const [file, before] of pending) {
      if (fingerprint(file) !== before) throw new Error(`File changed during Relay reload: ${file}`)
    }
    await checkTip()
  }

  async function review(files) {
    await checkTip()
    const status = await changes()
    if (!files) {
      if (!commits.length) throw new Error("No reviewed commits for integration")
      for (const file of status.keys()) {
        if (!initial.has(file)) throw new Error(`Uncommitted change before integration: ${file}`)
      }
      return { tip, diff: await git("diff", ...flags, base, tip, "--") }
    }
    if (!files.length || new Set(files).size !== files.length) throw new Error("Specify distinct changed files")
    const added = []
    let diff = ""
    for (const file of files) {
      available(file)
      const state = status.get(file)
      if (!state) throw new Error(`No change at ${file}`)
      if (state === "??") {
        if (!(await lstat(join(cwd, file))).isFile()) throw new Error(`Expected a regular new file: ${file}`)
        added.push(file)
        try {
          await git("diff", ...flags, "--no-index", "--", "/dev/null", file)
        } catch (error) {
          // --no-index returns 1 for an ordinary difference.
          if (error.code !== 1 || !error.stdout) throw error
          diff += error.stdout
        }
      } else {
        if (state[0] !== " ") throw new Error(`Unexpected staged change in ${file}`)
        diff += await git("diff", ...flags, tip, "--", file)
      }
    }
    if (!diff) throw new Error("No patch to review")
    return { files, added, tip, diff }
  }

  async function record(candidate, message, journal = async () => {}) {
    if (!message?.trim()) throw new Error("Supply a commit message")
    const { files, added, diff } = await review(candidate.files)
    if (candidate.tip !== tip || candidate.diff !== diff) throw new Error("Changes since review; request a fresh review")
    if (files) {
      marker = `relay-${randomUUID()}`
      await journal({ tip, step: candidate.step, files, marker, hash: digest(diff) })
      await checkTip()
      if (added.length) await git("add", "--intent-to-add", "--", ...added)
      // --only excludes even unrelated changes already in the real index.
      await git("commit", "--only", "-m", message, "--", ...files)
      const actual = await head()
      const paths = (await git("diff", "--name-only", "--no-renames", "-z", tip, actual, "--")).split("\0").filter(Boolean)
      if ((await git("show", "-s", "--format=%P", actual)).trim() !== tip ||
          paths.length !== files.length || paths.some(file => !files.includes(file))) {
        throw new Error("The commit includes unexpected history or paths; inspect it before continuing")
      }
      tip = actual
      commits.push({ step: candidate.step, sha: tip })
    } else if (commits.length > 1) {
      // The tree is identical. A conditional ref update preserves the real
      // index and worktree, and cannot squash an intervening commit.
      const replacement = (await git("commit-tree", `${tip}^{tree}`, "-p", base, "-m", message)).trim()
      await journal({ tip, replacement })
      await checkTip()
      await git("update-ref", "-m", "Relay: squash reviewed RFC", ref, replacement, tip)
      tip = replacement
    }
    return tip
  }
  return { root: cwd, initial: [...initial], key, available, review, record, checkpoint, recovered, tip }
}
