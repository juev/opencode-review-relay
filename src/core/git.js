/**
 * Read-only Git inspection with an isolated temporary index.
 *
 * Nothing here writes the user's index, working tree, refs, or stash. The
 * candidate tree is produced by staging the working tree into a throwaway
 * index seeded from the baseline tree, then reading `git write-tree`.
 */

import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { RelayError } from "../errors.js"

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024

/**
 * @param {string} root
 * @param {string[]} args
 * @param {{ env?: Record<string, string>, maxBuffer?: number }} [options]
 */
async function execGit(root, args, options = {}) {
  const env = options.env ? { ...process.env, ...options.env } : process.env
  return await new Promise((resolve) => {
    execFile(
      "git",
      ["-C", root, ...args],
      { env, maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER, encoding: "utf8", windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "", maxBufferExceeded: false })
          return
        }
        if (error.code === "ENOENT") {
          resolve({ code: null, stdout: "", stderr: "git executable not found", missing: true, maxBufferExceeded: false })
          return
        }
        resolve({
          code: typeof error.code === "number" ? error.code : null,
          stdout: stdout ?? "",
          stderr: stderr || error.message,
          maxBufferExceeded: error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        })
      },
    )
  })
}

/**
 * @param {string} root
 * @param {string[]} args
 * @param {{ env?: Record<string, string>, maxBuffer?: number }} [options]
 */
async function gitOrFail(root, args, options = {}) {
  const result = await execGit(root, args, options)
  if (result.missing) throw new RelayError("git_missing", "git executable not found on PATH")
  if (result.maxBufferExceeded) {
    throw new RelayError("git_output_too_large", `git ${args[0]} produced too much output`)
  }
  if (result.code !== 0) {
    throw new RelayError("git_failed", `git ${args[0]} failed: ${result.stderr.trim().split("\n")[0] || "unknown error"}`, {
      args,
    })
  }
  return result.stdout
}

/**
 * Resolve the repository top level for a directory. The relay covers the whole
 * repository, not just the directory OpenCode was started in.
 * @param {string} directory
 * @returns {Promise<string>}
 */
export async function resolveRepoRoot(directory) {
  const result = await execGit(directory, ["rev-parse", "--show-toplevel"])
  if (result.missing) throw new RelayError("git_missing", "git executable not found on PATH")
  if (result.code !== 0) {
    throw new RelayError("not_a_git_repository", `not a git repository: ${directory}`)
  }
  const root = result.stdout.trim()
  if (!root) throw new RelayError("not_a_git_repository", `not a git repository: ${directory}`)
  return root
}

/**
 * @param {string} root
 * @returns {Promise<{ commit: string, tree: string, branch: string | null }>}
 */
export async function headInfo(root) {
  const commit = (await gitOrFail(root, ["rev-parse", "--verify", "HEAD"])).trim()
  if (!commit) throw new RelayError("no_baseline_commit", "the repository has no HEAD commit")
  const tree = (await gitOrFail(root, ["rev-parse", "--verify", "HEAD^{tree}"])).trim()
  const branchResult = await execGit(root, ["symbolic-ref", "--short", "-q", "HEAD"])
  const branch = branchResult.code === 0 ? branchResult.stdout.trim() || null : null
  return { commit, tree, branch }
}

/**
 * @param {string} root
 * @returns {Promise<string>} porcelain output, empty when clean
 */
export async function statusPorcelain(root) {
  return await gitOrFail(root, ["status", "--porcelain=v1", "--untracked-files=normal"])
}

/**
 * Compute the tree SHA of the working tree (tracked + untracked, ignored
 * excluded) using a throwaway index. With `baseTree`, unchanged baseline files
 * are carried forward; without it, the tree describes the whole working tree.
 *
 * @param {string} root
 * @param {{ baseTree?: string, tmpRoot?: string }} [options]
 * @returns {Promise<string>}
 */
export async function worktreeTree(root, options = {}) {
  const tmpDir = await mkdtemp(path.join(options.tmpRoot ?? os.tmpdir(), "relay-index-"))
  const indexPath = path.join(tmpDir, "index")
  const env = { GIT_INDEX_FILE: indexPath }
  try {
    if (options.baseTree) {
      await gitOrFail(root, ["read-tree", options.baseTree], { env })
    } else {
      await gitOrFail(root, ["read-tree", "--empty"], { env })
    }
    // Stages tracked changes, deletions and untracked non-ignored files. The
    // real index is untouched because GIT_INDEX_FILE points at the temp file.
    await gitOrFail(root, ["add", "-A", "--", "."], { env })
    const tree = (await gitOrFail(root, ["write-tree"], { env })).trim()
    if (!tree) throw new RelayError("fingerprint_failed", "git write-tree returned no tree")
    return tree
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
}

/**
 * @param {string} root
 * @param {string} baseTree
 * @param {string} candidateTree
 * @param {{ maxBytes?: number }} [options]
 */
export async function diffTrees(root, baseTree, candidateTree, options = {}) {
  const maxBytes = options.maxBytes ?? 120_000
  if (!baseTree || !candidateTree) throw new RelayError("diff_failed", "missing tree for diff")
  const patchResult = await execGit(
    root,
    [
      "diff-tree",
      "-r",
      "-p",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--full-index",
      "--no-commit-id",
      baseTree,
      candidateTree,
    ],
    { maxBuffer: Math.max(maxBytes * 8, DEFAULT_MAX_BUFFER) },
  )
  if (patchResult.missing) throw new RelayError("git_missing", "git executable not found on PATH")
  if (patchResult.code !== 0) {
    throw new RelayError("diff_failed", `git diff-tree failed: ${patchResult.stderr.trim().split("\n")[0]}`)
  }

  const nameStatus = await execGit(root, [
    "diff-tree",
    "-r",
    "--no-renames",
    "--name-status",
    baseTree,
    candidateTree,
  ])
  const files = []
  if (nameStatus.code === 0) {
    for (const line of nameStatus.stdout.split("\n")) {
      if (!line.trim()) continue
      const [status, ...rest] = line.split("\t")
      if (!status || rest.length === 0) continue
      files.push({ status: status.trim(), path: rest.join("\t") })
      if (files.length >= 500) break
    }
  }

  if (patchResult.maxBufferExceeded) {
    return {
      text: "",
      files,
      truncated: true,
      bytes: null,
      omitted: true,
      note: "diff exceeded the capture limit",
    }
  }

  const full = patchResult.stdout
  const bytes = Buffer.byteLength(full, "utf8")
  if (bytes <= maxBytes) {
    return { text: full, files, truncated: false, bytes, omitted: false }
  }
  const cut = Buffer.from(full, "utf8").subarray(0, maxBytes).toString("utf8")
  return {
    text: `${cut}\n\n[diff truncated: ${bytes - maxBytes} of ${bytes} bytes omitted]\n`,
    files,
    truncated: true,
    bytes,
    omitted: false,
  }
}

/**
 * Baseline acceptance check: clean status and a working tree identical to the
 * recorded baseline tree.
 * @param {string} root
 * @param {string} expectedTree
 * @returns {Promise<{ ok: boolean, status: string, tree: string }>}
 */
export async function inspectBaseline(root, expectedTree) {
  const status = await statusPorcelain(root)
  const tree = await worktreeTree(root)
  return { ok: status.trim() === "" && tree === expectedTree, status, tree }
}
