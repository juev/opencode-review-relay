/** Private review stages and a single native squash merge of the approved Git tree. */
import { execFile, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { constants, createReadStream, createWriteStream } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import zlib from "node:zlib"
import { promisify } from "node:util"
import { RelayError } from "../errors.js"

const SCRATCH_PREFIX = "relay-workspace-"
const runFile = promisify(execFile)
const DARWIN = process.platform === "darwin"
const DARWIN_HELPER = fileURLToPath(new URL("./workspace-darwin.py", import.meta.url))
// Linux x86-64/arm64 ext-family inode flags; only layout flags are ordinary.
// The isolated stdlib probe is read-only and never runs during staging.
const METADATA_PROBE = String.raw`
import array, errno, fcntl, os, stat, sys

def check_at(file, parent):
    before = os.stat(file, dir_fd=parent, follow_symlinks=False)
    mode = before.st_mode
    symlink = stat.S_ISLNK(mode)
    if not (symlink or stat.S_ISREG(mode) or stat.S_ISDIR(mode)):
        return False
    fd = None if symlink else os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    try:
        if fd is None:
            # Python's xattr APIs have no dir_fd. Use the pinned directory
            # as cwd only in this isolated, read-only probe subprocess.
            os.fchdir(parent)
        else:
            opened = os.fstat(fd)
            if (opened.st_dev, opened.st_ino, opened.st_ctime_ns) != (before.st_dev, before.st_ino, before.st_ctime_ns):
                return False
        obj = file if symlink else fd
        opts = {'follow_symlinks': False} if symlink else {}
        if os.listxattr(obj, **opts):
            return False
        # ext symlinks have no POSIX ACL; explicitly query ACLs on other inodes.
        names = ['security.capability', 'security.selinux', 'security.SMACK64',
                 'security.SMACK64EXEC', 'security.SMACK64MMAP', 'security.ima', 'security.evm']
        if not symlink:
            names += ['system.posix_acl_access', 'system.posix_acl_default']
        for name in names:
            try:
                os.getxattr(obj, name, **opts)
            except OSError as error:
                if error.errno != errno.ENODATA:
                    raise
            else:
                return False
        if fd is not None:
            flags = array.array('i', [0])
            fcntl.ioctl(fd, 0x80086601, flags, True)  # FS_IOC_GETFLAGS
            if flags[0] & ~0x81000:  # EXTENTS | INDEX
                return False
        after = os.stat(file, dir_fd=parent, follow_symlinks=False)
        return not mode & 0o7000 and (after.st_dev, after.st_ino, after.st_ctime_ns) == (before.st_dev, before.st_ino, before.st_ctime_ns)
    finally:
        if fd is not None:
            os.close(fd)

def check(file):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parts = file[1:].split('/') if file != '/' else ['.']
    parent = os.open('/', flags)
    try:
        for name in parts[:-1]:
            child = os.open(name, flags, dir_fd=parent)
            os.close(parent)
            parent = child
        return check_at(parts[-1], parent)
    finally:
        os.close(parent)

for file in sys.argv[1:]:
    try:
        print('plain' if check(file) else 'special')
    except OSError:
        print('unknown')
`

async function assertPlainMetadata(paths) {
  // Bounded argv and output; one process per batch rather than per path.
  for (let start = 0; start < paths.length; start += 64) {
    const batch = paths.slice(start, start + 64)
    let result
    try {
      const probe = DARWIN ? [DARWIN_HELPER] : ["-c", METADATA_PROBE]
      result = await runFile("python3", ["-I", "-S", ...probe, ...batch], {
        cwd: "/", timeout: 10_000, maxBuffer: 16_384,
      })
    } catch {
      fail("metadata_unavailable", `automatic apply requires a working ${DARWIN ? "macOS APFS" : "Linux"} python3 access-metadata probe`)
    }
    const statuses = result.stdout.trim().split("\n")
    if (statuses.length !== batch.length) fail("metadata_unavailable", "access-metadata probe returned incomplete results")
    for (const [index, status] of statuses.entries()) {
      if (status === "special") fail("unsupported_metadata", `ACLs, extended attributes or special inode metadata on ${batch[index]}`)
      if (status !== "plain") fail("metadata_unavailable", `cannot verify access metadata on ${batch[index]}`)
    }
  }
}

const DEFAULT_DIFF_BYTES = 120_000
const DEFAULT_MAX_FILES = 20_000
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024
const DEFAULT_MAX_FILE_BYTES = 128 * 1024 * 1024
const GIT_OUTPUT_LIMIT = 64 * 1024 * 1024
const FILE_MODE = "100644"
const EXEC_MODE = "100755"
const LINK_MODE = "120000"
const GITLINK_MODE = "160000"

const GIT_ENV_DENY = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_QUARANTINE_PATH",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_TEMPLATE_DIR",
  "GIT_ATTR_SOURCE",
  "GIT_SHALLOW_FILE",
  "GIT_REPLACE_REF_BASE",
]

const GIT_IDENTITY = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  GIT_AUTHOR_NAME: "Relay Workspace",
  GIT_AUTHOR_EMAIL: "relay@localhost",
  GIT_COMMITTER_NAME: "Relay Workspace",
  GIT_COMMITTER_EMAIL: "relay@localhost",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  LC_ALL: "C",
  LANG: "C",
}

/** @param {string} code @param {string} message @param {unknown} [detail] */
function fail(code, message, detail = undefined) {
  throw new RelayError(code, message, detail)
}

/**
 * Environment for read-only inspection of the user's repository. Global and
 * system Git configuration is preserved so ignore rules match what the user
 * sees, but stray Git directory variables from the caller are removed.
 *
 * @param {Record<string, string>} [extra]
 * @returns {NodeJS.ProcessEnv}
 */
function sourceEnv(extra = {}) {
  const env = { ...process.env }
  for (const key of GIT_ENV_DENY) delete env[key]
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) delete env[key]
  }
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "file", LC_ALL: "C", LANG: "C",
  })
  return { ...env, ...extra }
}

/**
 * Environment for the private scratch repository. Identity and dates are
 * fixed so repeated snapshots of identical content produce identical commits.
 *
 * @param {Record<string, string>} [extra]
 * @returns {NodeJS.ProcessEnv}
 */
function gitEnv(extra = {}) {
  const env = sourceEnv()
  Object.assign(env, GIT_IDENTITY)
  return { ...env, ...extra }
}

/**
 * Run Git and capture both streams. Never throws for a non-zero exit; a
 * missing binary is reported through `missing`.
 *
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, input?: Buffer | import("node:stream").Readable, maxBuffer?: number }} [options]
 * @returns {Promise<{ code: number | null, stdout: Buffer, stderr: string, missing: boolean, maxBufferExceeded: boolean }>}
 */
function runGit(args, options = {}) {
  const maxBuffer = options.maxBuffer ?? GIT_OUTPUT_LIMIT
  return new Promise((resolve) => {
    let child
    try {
      child = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
        "-c", "core.untrackedCache=false", "-c", "advice.graftFileDeprecated=false",
        "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], {
        cwd: options.cwd,
        env: options.env ?? gitEnv(),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
    } catch (error) {
      resolve({ code: null, stdout: Buffer.alloc(0), stderr: error.message, missing: true, maxBufferExceeded: false })
      return
    }

    const chunks = []
    let total = 0
    let stderr = ""
    let maxBufferExceeded = false
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    child.on("error", (error) => {
      finish({
        code: null,
        stdout: Buffer.alloc(0),
        stderr: error.message,
        missing: error.code === "ENOENT",
        maxBufferExceeded: false,
      })
    })
    child.stdout.on("data", (chunk) => {
      total += chunk.length
      if (total > maxBuffer) {
        maxBufferExceeded = true
        child.kill("SIGKILL")
        return
      }
      chunks.push(chunk)
    })
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 1_000_000) stderr += chunk.toString("utf8")
    })
    child.stdin.on("error", () => {
      /* the child may exit before consuming all input (for example a diff limit) */
    })
    child.on("close", (code) => {
      finish({
        code,
        stdout: Buffer.concat(chunks),
        stderr,
        missing: false,
        maxBufferExceeded,
      })
    })

    try {
      if (options.input instanceof Buffer || options.input === undefined) child.stdin.end(options.input)
      else {
        options.input.once("error", () => child.kill())
        options.input.pipe(child.stdin)
        child.once("close", () => options.input.destroy())
      }
    } catch {
      /* the child may already have exited */
    }
  })
}

/**
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, input?: Buffer | import("node:stream").Readable, maxBuffer?: number, what?: string }} [options]
 * @returns {Promise<Buffer>}
 */
async function gitOk(args, options = {}) {
  const result = await runGit(args, options)
  const label = options.what ?? args.find((arg) => !arg.startsWith("-")) ?? "git"
  if (result.missing) fail("git_missing", "git executable not found on PATH")
  if (result.maxBufferExceeded) fail("git_output_too_large", `git ${label} produced too much output`)
  if (result.code !== 0) {
    const lines = result.stderr.trim().split("\n")
    const first = lines.find((line) => /^(fatal|error):/.test(line)) || lines[0] || "unknown error"
    fail("git_failed", `git ${label} failed: ${first}`, { args })
  }
  return result.stdout
}

/** @param {Buffer} buffer */
function splitNul(buffer) {
  const text = buffer.toString("utf8")
  if (!text) return []
  const parts = text.split("\0")
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop()
  return parts
}

/**
 * @param {Record<string, string>} [extra]
 * @returns {NodeJS.ProcessEnv}
 */
function storeEnv(store, extra = {}) {
  return gitEnv({ GIT_DIR: store.gitDir, ...extra })
}

/** Reject any path that could escape the workspace root. */
function assertSafePath(relative) {
  if (!relative || relative.startsWith("/") || path.isAbsolute(relative)) {
    fail("unsafe_path", `unsupported path in snapshot: ${JSON.stringify(relative)}`)
  }
  if (relative.includes("\uFFFD")) {
    fail("unsupported_entry", "file names must be valid UTF-8")
  }
  const parts = relative.split("/")
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      fail("unsafe_path", `unsupported path in snapshot: ${JSON.stringify(relative)}`)
    }
    if (part === ".git") fail("nested_repository", `nested .git entry at ${JSON.stringify(relative)}`)
  }
}

/**
 * Record one filesystem entry. Symbolic links store their target, and the
 * walk never follows them.
 *
 * @param {string} abs
 * @param {string} relative
 * @param {import("node:fs").Stats} stat
 * @param {{ maxFiles: number, maxBytes: number, maxFileBytes: number }} limits
 * @param {{ files: number, bytes: number }} counter
 */
async function entryFromStat(abs, relative, stat, limits, counter) {
  assertSafePath(relative)
  if (stat.isDirectory()) {
    fail("unsupported_entry", `a snapshot path is a directory in the working tree: ${relative}`)
  }
  let type
  if (stat.isSymbolicLink()) type = "symlink"
  else if (stat.isFile()) type = "file"
  else fail("unsupported_entry", `unsupported filesystem entry: ${relative}`)

  let size = stat.size
  if (type === "symlink") {
    size = (await fs.readlink(abs, { encoding: "buffer" })).length
  }

  counter.files += 1
  counter.bytes += size
  if (counter.files > limits.maxFiles) {
    fail("snapshot_too_large", `snapshot exceeds ${limits.maxFiles} files`)
  }
  if (size > limits.maxFileBytes) {
    fail("snapshot_too_large", `file ${relative} exceeds ${limits.maxFileBytes} bytes`)
  }
  if (counter.bytes > limits.maxBytes) {
    fail("snapshot_too_large", `snapshot exceeds ${limits.maxBytes} bytes`)
  }

  const mode = type === "symlink" ? LINK_MODE : (stat.mode & 0o100) !== 0 ? EXEC_MODE : FILE_MODE
  return { abs, path: relative, type, mode, size }
}

/**
 * Paths Git considers part of the working tree: tracked paths plus untracked
 * non-ignored paths. Unmerged index entries and gitlinks fail closed.
 *
 * @param {string} root
 * @param {{ maxFiles: number, maxBytes: number, maxFileBytes: number }} limits
 * @returns {Promise<Array<{ abs: string, path: string, type: string, mode: string, size: number }>>}
 */
async function collectGitEntries(root, limits) {
  // Obtain the byte spellings, not a normalized view of directory entries.
  const nameOptions = DARWIN ? ["-c", "core.precomposeUnicode=false"] : []
  const listed = splitNul(
    await gitOk(["-C", root, ...nameOptions, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { env: sourceEnv() }),
  )
  const indexRecords = splitNul(await gitOk(["-C", root, ...nameOptions, "ls-files", "-z", "-s"], { env: sourceEnv() }))
  const indexModes = new Map()
  for (const record of indexRecords) {
    const tab = record.indexOf("\t")
    if (tab < 0) continue
    const [mode, , stage] = record.slice(0, tab).split(" ")
    const file = record.slice(tab + 1)
    if (stage !== undefined && stage !== "0") {
      fail("ambiguous_source", `the index has unmerged entries: ${file}`)
    }
    if (indexModes.has(file)) fail("ambiguous_source", `the index lists ${file} more than once`)
    indexModes.set(file, mode)
  }

  const unique = [...new Set(listed)].filter(Boolean).sort(comparePaths)
  const listedSet = new Set(unique)
  // Every directory implied by a listed path. Sorted neighbours are not enough:
  // "pkg-notes" sorts between "pkg" and "pkg/tool.js".
  const listedDirs = new Set()
  for (const listedPath of unique) {
    let parent = path.posix.dirname(listedPath)
    while (parent && parent !== ".") {
      listedDirs.add(parent)
      parent = path.posix.dirname(parent)
    }
  }
  const entries = []
  const counter = { files: 0, bytes: 0 }
  const spellings = new Map()
  const checkedDirs = new Set()
  for (const relative of unique) {
    if (relative.endsWith("/")) {
      fail("nested_repository", `nested repository in the working tree: ${relative}`)
    }
    if (indexModes.get(relative) === GITLINK_MODE) {
      fail("unsupported_gitlink", `gitlinks are not supported: ${relative}`)
    }
    const abs = path.join(root, relative)
    let stat
    try {
      stat = await lstatTreePath(root, relative, spellings, checkedDirs)
    } catch (error) {
      if (error.code === "ENOENT") continue // tracked but deleted from the working tree
      // A tracked path below a file that replaced an ancestor directory.
      if (error.code === "ENOTDIR" && hasListedAncestor(relative, listedSet)) continue
      throw error
    }
    // A tracked file that was replaced by a directory. The directory's own
    // covered entries are listed separately, so only skip it when at least one
    // of them is part of the snapshot; an empty or fully ignored directory
    // still fails closed instead of being reported as a deletion.
    if (stat.isDirectory() && listedDirs.has(relative)) continue
    entries.push(await entryFromStat(abs, relative, stat, limits, counter))
  }
  return entries
}

/** @param {string} relative @param {Set<string>} listedSet */
function hasListedAncestor(relative, listedSet) {
  let parent = path.posix.dirname(relative)
  while (parent && parent !== ".") {
    if (listedSet.has(parent)) return true
    parent = path.posix.dirname(parent)
  }
  return false
}

async function assertDarwinSpelling(absolute, listings = new Map()) {
  const parent = path.dirname(absolute)
  if (parent === absolute) return
  let names = listings.get(parent)
  if (!names) {
    names = new Set((await fs.readdir(parent, { encoding: "buffer" })).map((name) => name.toString("latin1")))
    listings.set(parent, names)
  }
  if (!names.has(Buffer.from(path.basename(absolute)).toString("latin1"))) {
    fail("path_alias", `macOS lookup used a different directory-entry spelling: ${absolute}`)
  }
}

async function lstatTreePath(root, relative, listings, checkedDirs) {
  assertSafePath(relative)
  const parts = relative.split("/")
  let absolute = root
  for (const [index, part] of parts.entries()) {
    absolute = path.join(absolute, part)
    const leaf = index === parts.length - 1
    if (!leaf && checkedDirs.has(absolute)) continue
    const stat = await fs.lstat(absolute)
    if (DARWIN) await assertDarwinSpelling(absolute, listings)
    if (leaf) return stat
    if (stat.isSymbolicLink()) fail("path_alias", `a tree path traverses a symbolic link: ${absolute}`)
    if (stat.isDirectory()) checkedDirs.add(absolute)
  }
}

function comparePaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Hash and write one Git blob straight into the scratch object database.
 * The file is streamed, so large snapshots do not sit in memory. A size that
 * changes while reading means the snapshot is ambiguous and fails closed.
 *
 * @param {string} abs
 * @param {number} expectedSize
 * @param {{ objectsDir: string, tmpDir: string, objectFormat: string }} store
 * @returns {Promise<string>} blob object ID
 */
async function writeFileBlob(abs, expectedSize, store) {
  const header = Buffer.from(`blob ${expectedSize}\0`)
  const hash = createHash(store.objectFormat).update(header)
  const tmp = path.join(store.tmpDir, `blob-${randomUUID()}`)
  const deflate = zlib.createDeflate()
  deflate.write(header)
  let seen = 0
  try {
    await pipeline(
      createReadStream(abs, { flags: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK }),
      async function* (source) {
        for await (const chunk of source) {
          seen += chunk.length
          hash.update(chunk)
          yield chunk
        }
      },
      deflate,
      createWriteStream(tmp),
    )
  } catch (error) {
    await fs.rm(tmp, { force: true })
    throw error
  }
  if (seen !== expectedSize) {
    await fs.rm(tmp, { force: true })
    fail("ambiguous_snapshot", `file changed while it was snapshotted: ${abs}`)
  }
  return await installBlob(tmp, hash.digest("hex"), store)
}

/**
 * @param {Buffer} content
 * @param {{ objectsDir: string, tmpDir: string, objectFormat: string }} store
 * @returns {Promise<string>}
 */
async function writeBufferBlob(content, store) {
  const header = Buffer.from(`blob ${content.length}\0`)
  const sha = createHash(store.objectFormat).update(header).update(content).digest("hex")
  const tmp = path.join(store.tmpDir, `blob-${randomUUID()}`)
  await fs.writeFile(tmp, zlib.deflateSync(Buffer.concat([header, content])))
  return await installBlob(tmp, sha, store)
}

/**
 * @param {string} tmp
 * @param {string} sha
 * @param {{ objectsDir: string }} store
 * @returns {Promise<string>}
 */
async function installBlob(tmp, sha, store) {
  const destination = path.join(store.objectsDir, sha.slice(0, 2), sha.slice(2))
  await fs.mkdir(path.dirname(destination), { recursive: true })
  try {
    await fs.rename(tmp, destination)
  } catch (error) {
    // A concurrent identical blob, or a platform that refuses to replace an
    // existing object: either way the content is already addressable.
    await fs.rm(tmp, { force: true })
    try {
      await fs.access(destination)
    } catch {
      throw error
    }
  }
  return sha
}

/**
 * Write all blobs for the entries, then let Git assemble the tree from
 * `update-index` input so tree ordering and path rules stay canonical.
 *
 * @param {Array<{ abs: string, path: string, type: string, mode: string, size: number }>} entries
 * @param {{ objectsDir: string, tmpDir: string, objectFormat: string }} store
 * @returns {Promise<string>} tree sha
 */
async function buildSnapshotTree(entries, store) {
  const limit = 8
  const records = new Array(entries.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < entries.length) {
      const index = cursor
      cursor += 1
      const entry = entries[index]
      let sha
      if (entry.type === "symlink") {
        sha = await writeBufferBlob(await fs.readlink(entry.abs, { encoding: "buffer" }), store)
      } else {
        sha = await writeFileBlob(entry.abs, entry.size, store)
      }
      records[index] = { mode: entry.mode, sha, path: entry.path }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, entries.length || 1) }, worker))

  const indexPath = path.join(store.tmpDir, `index-${randomUUID()}`)
  const env = storeEnv(store, { GIT_INDEX_FILE: indexPath })
  try {
    await gitOk(["read-tree", "--empty"], { env, what: "read-tree" })
    if (records.length > 0) {
      const input = Buffer.concat(records.map((record) => Buffer.from(`${record.mode} ${record.sha}\t${record.path}\0`, "utf8")))
      await gitOk(["update-index", "-z", "--index-info"], { env, input, what: "update-index" })
    }
    return (await gitOk(["write-tree"], { env, what: "write-tree" })).toString("utf8").trim()
  } finally {
    await fs.rm(indexPath, { force: true })
  }
}

/**
 * @param {string} tree
 * @param {{ gitDir: string, objectsDir: string, tmpDir: string }} store
 * @returns {Promise<string>} commit sha
 */
async function commitSnapshot(tree, store) {
  const output = await gitOk(["commit-tree", tree, "-m", `relay snapshot ${tree.slice(0, 12)}`], {
    env: storeEnv(store),
    what: "commit-tree",
  })
  return output.toString("utf8").trim()
}

/**
 * @param {string} root
 * @param {{ limits: { maxFiles: number, maxBytes: number, maxFileBytes: number }, store: object }} options
 */
async function snapshotTree(root, options) {
  let tree
  try {
    const entries = await collectGitEntries(root, options.limits)
    tree = await buildSnapshotTree(entries, options.store)
  } catch (error) {
    if (error instanceof RelayError) throw error
    fail("snapshot_failed", `could not read the snapshot source: ${error.message}`)
  }
  if (!tree) fail("fingerprint_failed", "could not compute a snapshot tree")
  const commit = await commitSnapshot(tree, options.store)
  return { tree, commit }
}

/**
 * @param {string} tree
 * @param {{ gitDir: string }} store
 * @returns {Promise<Map<string, { mode: string, type: string, sha: string }>>}
 */
async function readTree(tree, store) {
  const output = await gitOk(["ls-tree", "-r", "-z", tree], { env: storeEnv(store), what: "ls-tree" })
  const map = new Map()
  for (const record of splitNul(output)) {
    const tab = record.indexOf("\t")
    if (tab < 0) continue
    const [mode, type, sha] = record.slice(0, tab).split(" ")
    const file = record.slice(tab + 1)
    map.set(file, { mode, type, sha })
  }
  return map
}

/**
 * @param {string} base
 * @param {string} candidate
 * @param {{ gitDir: string }} store
 * @param {number} [limit]
 * @returns {Promise<Array<{ status: string, path: string }>>}
 */
async function readChanges(base, candidate, store, limit = Infinity) {
  const output = await gitOk(
    ["diff-tree", "-r", "-z", "--no-renames", "--name-status", base, candidate],
    { env: storeEnv(store), what: "diff-tree" },
  )
  const parts = splitNul(output)
  const changes = []
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const status = parts[index]
    const file = parts[index + 1]
    if (!status || !file) continue
    changes.push({ status, path: file })
    if (changes.length >= limit) break
  }
  return changes
}

function sameEntry(a, b) {
  if (!a || !b) return a === b
  return a.mode === b.mode && a.sha === b.sha
}

/**
 * @param {string} abs
 * @param {import("node:fs").Stats} stat
 * @param {{ mode: string, sha: string }} entry
 */
async function matchesEntry(abs, stat, entry, objectFormat) {
  if (entry.mode === LINK_MODE) {
    if (!stat.isSymbolicLink()) return false
    const content = await fs.readlink(abs, { encoding: "buffer" })
    const header = Buffer.from(`blob ${content.length}\0`)
    return createHash(objectFormat).update(header).update(content).digest("hex") === entry.sha
  }
  if (!stat.isFile()) return false
  const executable = Boolean(stat.mode & 0o100)
  if ((entry.mode === EXEC_MODE) !== executable) return false
  const size = Number(stat.size)
  const header = Buffer.from(`blob ${size}\0`)
  const hash = createHash(objectFormat).update(header)
  let seen = 0
  for await (const chunk of createReadStream(abs, { flags: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK })) {
    seen += chunk.length
    if (seen > size) return false
    hash.update(chunk)
  }
  if (seen !== size) return false
  return hash.digest("hex") === entry.sha
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const recoveryRef = "refs/relay/approved"
const checkoutAttrs = ["filter", "text", "eol", "crlf", "ident", "working-tree-encoding"]
const gitPath = async (root, ...args) => (await gitOk(["-C", root, ...args], { env: sourceEnv() }))
  .toString("utf8").replace(/\n$/, "")

async function sourceIdentity(root) {
  const ref = await runGit(["-C", root, "symbolic-ref", "--quiet", "--no-recurse", "HEAD"], { env: sourceEnv() })
  const branch = ref.stdout.toString("utf8").replace(/\n$/, "")
  if (ref.code !== 0 || !branch.startsWith("refs/heads/") || branch.includes("\uFFFD") || branch !== await gitPath(root, "symbolic-ref", "HEAD")) {
    fail("unsupported_source", "Relay requires an attached local branch; switch to the intended branch and reopen Plan")
  }
  const head = await runGit(["-C", root, "rev-parse", "--verify", "HEAD^{commit}"], { env: sourceEnv() })
  if (head.code !== 0) fail("unsupported_source", "Relay requires an existing HEAD commit; make an initial commit before reopening Plan")
  const commit = head.stdout.toString("utf8").trim()
  if (!oid.test(commit)) fail("unsupported_source", "Relay could not identify the local HEAD commit")
  return { branch, head: commit, gitDir: await gitPath(root, "rev-parse", "--absolute-git-dir") }
}

async function assertSourceReady(root, gitDir) {
  const env = sourceEnv()
  for (const marker of ["MERGE_HEAD", "MERGE_AUTOSTASH", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer", "BISECT_START"]) {
    if (await lstatOrNull(path.join(gitDir, marker))) {
      fail("unsupported_source", `Git operation in progress (${marker}); finish or abort it before reopening Plan`)
    }
  }
  // Status itself may execute a configured clean filter. Refuse drivers
  // before status, and separately inspect effective checkout attributes.
  const filters = await runGit(["-C", root, "config", "--name-only", "--get-regexp", "^filter\\.|^extensions\\.partialclone$|^remote\\..*\\.promisor$"], { env })
  if (filters.code !== 1) fail("unsupported_source", "Relay requires a complete checkout without Git filter drivers or promisor remotes")
  const attributeTree = await runGit(["-C", root, "config", "--get", "attr.tree"], { env })
  if (attributeTree.code !== 1) fail("unsupported_source", "Unsupported attr.tree setting: Relay requires the live Git attribute view; unset it before reopening Plan")
  for (const [key, wanted] of [["core.sparseCheckout", "false"], ["core.autocrlf", "false"],
    ["core.symlinks", "true"], ["core.ignoreStat", "false"], ["core.sharedRepository", "false"]]) {
    // input converts on add, not checkout. assertSourceTree still checks raw bytes.
    const type = key === "core.autocrlf" ? "--type=bool-or-str" : "--bool"
    const setting = await runGit(["-C", root, "config", type, "--get", key], { env })
    if (setting.code === 1) continue
    const value = setting.stdout.toString().replace(/\n$/, "").toLowerCase()
    const inputOnly = key === "core.autocrlf" && value === "input"
    if (setting.code !== 0 || (value !== wanted && !inputOnly)) {
      fail("unsupported_source", `Relay cannot verify this ${key} setting; use a full checkout without checkout transformations`)
    }
  }
  // Do not run status in a configured submodule or trust hidden index bits.
  const index = await readSourceIndex(root)
  await assertCleanStatus(root)
  return index
}

async function assertCleanStatus(root) {
  const status = await gitOk(["-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], { env: sourceEnv(), what: "status" })
  if (status.length) {
    fail("source_dirty", "Relay requires a clean Git worktree; run git status, commit or otherwise resolve staged and unstaged changes, and remove or commit non-ignored untracked files before reopening Plan")
  }
}

async function assertCheckoutAttrs(root, files, attrSource, env = sourceEnv()) {
  if (!files.length && !attrSource) return
  // --all omits absent attributes but includes a literal value of "unspecified".
  const args = ["-C", root, ...(attrSource ? [attrSource] : []), "check-attr", "--all", "-z", "--stdin"]
  const input = Buffer.from(files.length ? `${files.join("\0")}\0` : "")
  const results = splitNul(await gitOk(args, { env, input, what: "check-attr" }))
  if (results.length % 3) fail("unsupported_source", "could not verify Git checkout attributes")
  for (let i = 0; i < results.length; i += 3) {
    const [file, attr, value] = results.slice(i, i + 3)
    // Git rejects both boolean values for working-tree-encoding.
    if (checkoutAttrs.includes(attr) && (attr === "working-tree-encoding" || value !== "unset")) {
      fail("unsupported_source", `Git checkout attribute ${attr} on ${file} can transform reviewed bytes or prevent checkout; use an unfiltered checkout`)
    }
  }
}

async function assertLocalAttrFiles(root, files, base, candidate) {
  const dirs = new Set(), spellings = new Map(), checkedDirs = new Set()
  for (const file of files) {
    assertSafePath(file)
    for (let dir = path.posix.dirname(file); !dirs.has(dir); dir = path.posix.dirname(dir)) {
      dirs.add(dir)
      const attributes = path.posix.join(dir, ".gitattributes")
      const stat = await lstatTreePath(root, attributes, spellings, checkedDirs).catch((error) => {
        if (["ENOENT", "ENOTDIR"].includes(error.code)) return null
        throw error
      })
      if (stat && !base.has(attributes)) {
        fail("unsupported_source", `untracked ${attributes} could change effective Git attributes; remove it or track it before reopening Plan`)
      }
      if ((stat && !stat.isFile()) || candidate.get(attributes)?.mode === LINK_MODE) {
        fail("unsupported_source", `Relay requires a regular Git attribute file at ${attributes}`)
      }
    }
  }
}

async function readSourceIndex(root) {
  const nameOptions = DARWIN ? ["-c", "core.precomposeUnicode=false"] : []
  const index = splitNul(await gitOk(["-C", root, ...nameOptions, "ls-files", "-v", "--stage", "-z"], { env: sourceEnv() }))
  return index.map((row) => {
    const tab = row.indexOf("\t")
    const file = row.slice(tab + 1)
    const [tag, mode, sha, stage] = row.slice(0, tab).split(" ")
    if (mode === GITLINK_MODE) fail("unsupported_gitlink", `submodules (gitlinks) are not supported: ${file}`)
    if (stage !== "0") fail("source_dirty", `Relay requires a clean Git worktree; resolve the unmerged index entry ${file} before reopening Plan`)
    if (tag !== "H") fail("unsupported_source", `unsupported Git index flags on ${file}; clear skip-worktree or assume-unchanged bits before reopening Plan`)
    return { file, mode, sha }
  })
}

async function assertSourceTree(root, index, expected, limits, objectFormat) {
  if (index.length !== expected.size) fail("source_changed", "Git index no longer matches the approved tree")
  const paths = new Set()
  for (const { file, mode, sha } of index) {
    const entry = expected.get(file)
    if (paths.has(file) || !entry || mode !== entry.mode || sha !== entry.sha) {
      fail("source_changed", `Git index no longer matches the approved tree: ${file}`)
    }
    paths.add(file)
  }
  await assertCheckoutAttrs(root, [...paths])
  const counter = { files: 0, bytes: 0 }
  // Hash raw bytes instead of trusting Git stat-cache or clean conversions.
  const spellings = new Map(), checkedDirs = new Set()
  const start = paths.values()
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (const file of start) {
      let stat
      const absolute = path.join(root, file)
      try { stat = await lstatTreePath(root, file, spellings, checkedDirs) }
      catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error }
      if (stat) await entryFromStat(absolute, file, stat, limits, counter)
      if (!stat || !(await matchesEntry(absolute, stat, expected.get(file), objectFormat))) {
        fail("source_changed", `raw working-tree bytes or Git mode differ from the approved tree: ${file}; restore a clean checkout and reopen Plan`)
      }
    }
  }))
}

async function lstatOrNull(absolute) {
  try { return await fs.lstat(absolute) }
  catch (error) { if (error.code === "ENOENT") return null; throw error }
}

async function assertGitMetadata(root, changes, base, candidate) {
  const rootStat = await fs.lstat(root)
  if (!DARWIN && (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch) ||
    (await fs.statfs(root).catch(() => null))?.type !== 0xef53)) {
    fail("metadata_unavailable", "automatic apply requires Linux x86-64/arm64 and an ext-family filesystem")
  }
  const mask = process.umask()
  const dirMode = 0o777 & ~mask
  // Git can replace an inode even for a mode-only change. Admit only modes
  // Git can reproduce under this umask; a reviewed change to Git's x bit
  // deliberately changes the executable class, not arbitrary mode bits.
  const canonicalMode = (mode) => (mode === EXEC_MODE ? 0o777 : 0o666) & ~mask
  const spellings = new Map(), checked = new Map()
  async function inspect(absolute, stat, mode, gid = process.getegid()) {
    if (checked.has(absolute)) return
    if (DARWIN && absolute !== root) await assertDarwinSpelling(absolute, spellings)
    if (stat.dev !== rootStat.dev || stat.uid !== process.geteuid() || stat.gid !== gid ||
      (stat.mode & 0o7000) || (mode !== null && (stat.mode & 0o777) !== mode) ||
      (!stat.isDirectory() && stat.nlink !== 1)) {
      fail("unsupported_metadata", `Git cannot safely recreate the mode, ownership or link metadata of ${absolute}`)
    }
    checked.set(absolute, stat)
  }
  if (!rootStat.isDirectory()) fail("metadata_unavailable", "the Git worktree root is not a real directory")
  await inspect(root, rootStat, null, DARWIN ? rootStat.gid : undefined)
  for (const { path: file } of changes) {
    assertSafePath(file)
    const next = candidate.get(file)
    if (next && (![FILE_MODE, EXEC_MODE, LINK_MODE].includes(next.mode) || next.type !== "blob" ||
      (next.mode === EXEC_MODE && !(canonicalMode(next.mode) & 0o100)))) {
      fail("unsupported_metadata", `Git cannot materialize the exact reviewed mode of ${file} under the current umask`)
    }
    let relative = "", parent = rootStat
    for (const part of file.split("/")) {
      relative = relative ? `${relative}/${part}` : part
      const absolute = path.join(root, relative)
      const stat = checked.get(absolute) ?? await lstatOrNull(absolute)
      if (!stat) break
      const gid = DARWIN ? parent.gid : undefined
      if (stat.isDirectory()) {
        // A private/nonstandard subdirectory can hide otherwise ordinary
        // entries. Do not move or delete its content with Git's default modes.
        await inspect(absolute, stat, dirMode, gid)
        parent = stat
      } else {
        const entry = base.get(relative)
        if (entry) {
          const link = entry.mode === LINK_MODE
          if (!(link ? stat.isSymbolicLink() : stat.isFile())) fail("source_changed", `source path changed type: ${relative}`)
          await inspect(absolute, stat, link ? (DARWIN ? dirMode : 0o777) : canonicalMode(entry.mode), gid)
        } else if (DARWIN) await assertDarwinSpelling(absolute, spellings)
        // Native --no-overwrite-ignore handles an untracked leaf. Do not
        // follow symlink parents, including tracked file/directory transitions.
        break
      }
    }
  }
  await assertPlainMetadata([...checked.keys()])
}

/** Open a clean, attached Git worktree and bind its exact branch, HEAD and tree. */
export async function openWorkspace(directory, options = {}) {
  if (typeof directory !== "string" || !directory.trim()) fail("invalid_directory", "workspace directory must be a non-empty string")
  const cwd = await fs.realpath(directory).catch(() => null)
  if (!cwd || !(await fs.stat(cwd)).isDirectory()) fail("not_a_directory", `cannot open workspace directory: ${directory}`)
  const probe = await runGit(["-C", cwd, "rev-parse", "--show-toplevel"], { env: sourceEnv() })
  if (probe.missing) fail("git_missing", "git executable not found on PATH")
  if (probe.code !== 0) fail("unsupported_source", "open a Git worktree (not a bare repository or plain directory) before starting Relay Plan")
  const root = await fs.realpath(probe.stdout.toString("utf8").replace(/\n$/, ""))
  const { branch, head, gitDir } = await sourceIdentity(root)
  await assertSourceReady(root, gitDir)
  const baseline = await gitPath(root, "rev-parse", `${head}^{tree}`)
  const limits = {
    maxFiles: positive(options.maxFiles, DEFAULT_MAX_FILES),
    maxBytes: positive(options.maxBytes, DEFAULT_MAX_BYTES),
    maxFileBytes: positive(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES),
  }
  const tmpRoot = await fs.realpath(options.tmpRoot ?? os.tmpdir())
  if (tmpRoot === root || tmpRoot.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) {
    fail("unsupported_source", "Relay requires a private scratch directory outside the source checkout; set TMPDIR before reopening Plan")
  }
  const scratch = await fs.mkdtemp(path.join(tmpRoot, SCRATCH_PREFIX))
  const store = {
    objectFormat: head.length === 64 ? "sha256" : "sha1",
    gitDir: path.join(scratch, "store.git"),
    objectsDir: path.join(scratch, "store.git", "objects"),
    tmpDir: path.join(scratch, "tmp"),
  }
  let baseEntries
  try {
    // mkdtemp's 0700 alone does not prove an APFS directory has no inherited ACL.
    if (DARWIN) await assertPlainMetadata([scratch])
    await fs.mkdir(store.tmpDir)
    await gitOk(["init", "--quiet", "--bare", `--object-format=${store.objectFormat}`, store.gitDir])
    for (const [key, value] of [["core.autocrlf", "false"], ["core.fileMode", "true"], ["core.symlinks", "true"],
      ["core.attributesFile", "/dev/null"],
      ...(DARWIN ? [["core.precomposeUnicode", "false"]] : [])]) {
      await gitOk(["config", key, value], { env: storeEnv(store) })
    }
    // A one-deep local import makes the original commit and its whole tree
    // independently recoverable even if the operator later moves the branch.
    await gitOk(["fetch", "--quiet", "--depth=1", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules",
      "--no-auto-gc", "--no-write-commit-graph", pathToFileURL(root).href, `${head}:refs/relay/base`],
    { env: storeEnv(store), what: "fetch local approved base" })
    baseEntries = await readTree(baseline, store)
    await verifyState(head, baseEntries)
  } catch (error) {
    await fs.rm(scratch, { recursive: true, force: true }).catch(() => {})
    throw error
  }

  const trees = new Map([[baseline, { commit: head, base: null }]])
  const materialized = new Set([baseline])
  const stages = new Set()
  let stageCounter = 0
  let disposed = false
  let retainScratch = false

  /** Serialize operations that mutate the scratch repository's worktree metadata. */
  let storeQueue = Promise.resolve()
  function withStoreLock(task) {
    const run = storeQueue.then(task, task)
    storeQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function ensureOpen() {
    if (disposed) fail("workspace_disposed", "the workspace has already been disposed")
  }

  function hasBaselineFile(file) {
    ensureOpen()
    const entry = baseEntries.get(file)
    if (!entry) return false
    if (entry.mode !== "100644" && entry.mode !== "100755") {
      fail("checks_missing", `${file} is not a regular file. Set options.checks explicitly.`)
    }
    return true
  }

  async function readBaselineFile(file) {
    if (!hasBaselineFile(file)) return undefined
    const bytes = await gitOk(["cat-file", "blob", baseEntries.get(file).sha], {
      env: storeEnv(store), maxBuffer: 1024 * 1024, what: `read ${file} for automatic checks`,
    })
    return bytes.toString("utf8")
  }

  /**
   * @param {number | { maxBytes?: number }} [maxBytes]
   */
  function resolveMaxBytes(maxBytes) {
    if (typeof maxBytes === "number") return positive(maxBytes, DEFAULT_DIFF_BYTES)
    if (maxBytes && typeof maxBytes === "object") return positive(maxBytes.maxBytes, DEFAULT_DIFF_BYTES)
    return DEFAULT_DIFF_BYTES
  }

  /**
   * @param {string} baseTree
   * @param {string} candidateTree
   * @param {number | { maxBytes?: number }} [maxBytes]
   */
  async function diff(baseTree, candidateTree, maxBytes) {
    ensureOpen()
    if (!trees.has(baseTree) || !trees.has(candidateTree)) {
      fail("unknown_tree", "diff requested for a tree that does not belong to this workspace")
    }
    const limit = resolveMaxBytes(maxBytes)
    const patch = await runGit(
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
      {
        env: storeEnv(store),
        maxBuffer: Math.max(limit * 8, 8 * 1024 * 1024),
      },
    )
    if (patch.missing) fail("git_missing", "git executable not found on PATH")
    if (patch.maxBufferExceeded) {
      return {
        text: "",
        truncated: true,
        files: await readChanges(baseTree, candidateTree, store, 500),
        bytes: null,
        omitted: true,
        note: "diff exceeded the capture limit",
      }
    }
    if (patch.code !== 0) {
      const first = patch.stderr.trim().split("\n")[0] || "unknown error"
      fail("diff_failed", `git diff-tree failed: ${first}`)
    }
    const files = await readChanges(baseTree, candidateTree, store, 500)
    const bytes = patch.stdout.length
    if (bytes <= limit) {
      return { text: patch.stdout.toString("utf8"), truncated: false, files, bytes, omitted: false }
    }
    const cut = patch.stdout.subarray(0, limit).toString("utf8")
    return {
      text: `${cut}\n\n[diff truncated: ${bytes - limit} of ${bytes} bytes omitted]\n`,
      truncated: true,
      files,
      bytes,
      omitted: false,
    }
  }

  /**
   * @param {string} treeId
   */
  async function stage(treeId = baseline) {
    ensureOpen()
    const baseTree = treeId ?? baseline
    const record = trees.get(baseTree)
    if (!record) fail("unknown_tree", "stage requested for a tree that does not belong to this workspace")
    const directory = path.join(scratch, "stages", `stage-${++stageCounter}-${randomUUID().slice(0, 8)}`)

    try {
      await withStoreLock(async () => {
        await fs.mkdir(path.dirname(directory), { recursive: true })
        await gitOk(["worktree", "add", "--detach", directory, record.commit], {
          env: storeEnv(store),
          what: "worktree",
        })
        if (DARWIN) {
          // Git can succeed despite APFS name aliases. Verify the expected
          // spelling and type of every path without rehashing the checkout.
          const spellings = new Map()
          const checkedDirs = new Set()
          for (const [file, entry] of await readTree(baseTree, store)) {
            const stat = await lstatTreePath(directory, file, spellings, checkedDirs).catch((error) => {
              if (error.code === "ENOENT" || error.code === "ENOTDIR") return null
              throw error
            })
            if (!(entry.mode === LINK_MODE ? stat?.isSymbolicLink() : stat?.isFile())) {
              fail("path_alias", `Git could not materialize a stage path with its expected spelling and type: ${file}`)
            }
          }
        }
      })
    } catch (error) {
      await withStoreLock(() => runGit(["worktree", "remove", "--force", directory], { env: storeEnv(store) }))
      await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
      throw error
    }

    let handleDisposed = false
    const handle = {
      root: directory,
      async tree() {
        ensureOpen()
        if (handleDisposed) fail("stage_disposed", "this stage has already been disposed")
        const snapshot = await snapshotTree(directory, { store, limits })
        if (!trees.has(snapshot.tree)) trees.set(snapshot.tree, { commit: snapshot.commit, base: baseTree })
        materialized.add(snapshot.tree)
        return snapshot.tree
      },
      diff,
      async dispose() {
        if (handleDisposed) return
        handleDisposed = true
        stages.delete(handle)
        await withStoreLock(async () => {
          const removed = await runGit(["worktree", "remove", "--force", directory], { env: storeEnv(store) })
          if (removed.code !== 0) {
            await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
            await runGit(["worktree", "prune"], { env: storeEnv(store) })
          }
        }).catch(() => {})
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
      },
    }

    stages.add(handle)
    return handle
  }

  /**
   * @param {string} baseTree
   * @param {string[]} candidates
   * @returns {Promise<string>}
   */
  async function integrate(baseTree = baseline, candidates = []) {
    ensureOpen()
    if (!trees.has(baseTree)) fail("unknown_tree", "integrate requested for an unknown base tree")
    if (!Array.isArray(candidates)) fail("invalid_arguments", "integrate expects an array of candidate trees")
    const unique = [...new Set(candidates)].filter((tree) => tree !== baseTree).sort(comparePaths)
    if (unique.length === 0) return baseTree

    /** @type {Map<string, { mode: string, sha: string } | null>} */
    const outcomes = new Map()
    /** @type {Map<string, string[]>} */
    const owners = new Map()

    for (const candidate of unique) {
      const record = trees.get(candidate)
      if (!record) fail("unknown_tree", "integrate received a tree that does not belong to this workspace")
      if (record.base !== baseTree) {
        fail("base_mismatch", "a candidate was staged from a different base tree", {
          candidate,
          expected: baseTree,
          actual: record.base,
        })
      }
      if (candidate === baseTree) continue
      const candidateTree = await readTree(candidate, store)
      const changes = await readChanges(baseTree, candidate, store)
      for (const change of changes) {
        const outcome = change.status === "D" ? null : candidateTree.get(change.path) ?? null
        if (change.status !== "D" && !outcome) {
          fail("ambiguous_snapshot", `candidate is missing ${change.path}`)
        }
        const entry = outcome ? { mode: outcome.mode, sha: outcome.sha } : null
        if (outcomes.has(change.path)) {
          if (!sameEntry(outcomes.get(change.path), entry)) {
            fail("stage_conflict", `stages change the same path differently: ${change.path}`, {
              path: change.path,
              candidates: [...(owners.get(change.path) ?? []), candidate],
            })
          }
        } else {
          outcomes.set(change.path, entry)
          owners.set(change.path, [candidate])
        }
      }
    }

    if (outcomes.size === 0) return baseTree

    // `git update-index` silently replaces `file` with `file/child` (or the
    // reverse) when both records are fed to it. That would drop one accepted
    // change, so a composed file path may never be an ancestor or a descendant
    // of another composed file path. A file/directory transition within one
    // stage is still fine: the deleted old path has no outcome here.
    const composed = [...outcomes]
      .filter(([, entry]) => entry !== null)
      .map(([file]) => file)
      .sort(comparePaths)
    const composedPaths = new Set(composed)
    for (const file of composed) {
      let parent = path.posix.dirname(file)
      while (parent && parent !== ".") {
        if (composedPaths.has(parent)) {
          fail("stage_conflict", `stages compose a file and a child path: ${parent} and ${file}`, {
            paths: [parent, file],
            candidates: [...(owners.get(parent) ?? []), ...(owners.get(file) ?? [])],
          })
        }
        parent = path.posix.dirname(parent)
      }
    }

    const indexPath = path.join(store.tmpDir, `index-${randomUUID()}`)
    const env = storeEnv(store, { GIT_INDEX_FILE: indexPath })
    try {
      await gitOk(["read-tree", baseTree], { env, what: "read-tree" })
      const additions = []
      const removals = []
      for (const [file, entry] of outcomes) {
        if (entry) additions.push({ ...entry, path: file })
        else removals.push(file)
      }
      // Deletions go first. `update-index --force-remove` needs a work tree,
      // and a file/directory transition has to free the old path before the
      // new one is added. A mode-0 record removes an index entry without one.
      if (removals.length > 0) {
        const input = Buffer.concat(
          removals.map((file) => Buffer.from(`0 ${"0".repeat(head.length)}\t${file}\0`, "utf8")),
        )
        await gitOk(["update-index", "-z", "--index-info"], { env, input, what: "update-index" })
      }
      if (additions.length > 0) {
        const input = Buffer.concat(
          additions.map((entry) => Buffer.from(`${entry.mode} ${entry.sha}\t${entry.path}\0`, "utf8")),
        )
        await gitOk(["update-index", "-z", "--index-info"], { env, input, what: "update-index" })
      }
      const tree = (await gitOk(["write-tree"], { env, what: "write-tree" })).toString("utf8").trim()
      // Verify the assembled tree really contains every accepted outcome and
      // nothing else; index assembly must never silently drop a change.
      const expected = await readTree(baseTree, store)
      for (const [file, entry] of outcomes) {
        if (entry) expected.set(file, entry)
        else expected.delete(file)
      }
      const actual = await readTree(tree, store)
      const mismatched = []
      for (const [file, entry] of expected) {
        const found = actual.get(file)
        if (!found || found.mode !== entry.mode || found.sha !== entry.sha) mismatched.push(file)
      }
      for (const file of actual.keys()) {
        if (!expected.has(file)) mismatched.push(file)
      }
      if (mismatched.length > 0) {
        fail("integrate_verification_failed", "the composed tree does not match the accepted changes", {
          paths: mismatched.slice(0, 10),
          expected: expected.size,
          found: actual.size,
        })
      }
      if (!trees.has(tree)) {
        const commit = await commitSnapshot(tree, store)
        trees.set(tree, { commit, base: baseTree })
      }
      return tree
    } finally {
      await fs.rm(indexPath, { force: true })
    }
  }

  async function verifyIdentity(expectedHead) {
    const actual = await sourceIdentity(root).catch(() => null)
    if (!actual || actual.branch !== branch || actual.head !== expectedHead || actual.gitDir !== gitDir) {
      fail("source_changed", `the Git branch or HEAD changed; return to ${branch} at ${expectedHead} or reopen Plan on the intended branch`)
    }
  }

  async function verifyState(expectedHead, entries) {
    await verifyIdentity(expectedHead)
    const index = await assertSourceReady(root, gitDir)
    await assertSourceTree(root, index, entries, limits, store.objectFormat)
    await assertCleanStatus(root)
    await verifyIdentity(expectedHead)
  }

  async function verifySource() {
    ensureOpen()
    await verifyState(head, baseEntries)
  }

  async function applyCandidate(candidateTree) {
    ensureOpen()
    if (!trees.has(candidateTree)) fail("unknown_tree", "apply requested for a tree that does not belong to this workspace")
    if (candidateTree === baseline) {
      await verifySource()
      return { candidateTree, commit: head, changed: false }
    }

    // Once approved, keep the private store on any failure, including an
    // uncertain native Git result. Never reset or otherwise roll back Git.
    const alreadyRetained = retainScratch
    retainScratch = true
    let commit = null
    let startedMerge = false
    try {
      const env = storeEnv(store)
      const commitEnv = { ...env }
      delete commitEnv.GIT_AUTHOR_DATE
      delete commitEnv.GIT_COMMITTER_DATE
      commit = (await gitOk(["commit-tree", candidateTree, "-p", head, "-m", "Apply reviewed Relay plan"], { env: commitEnv })).toString().trim()
      await gitOk(["update-ref", recoveryRef, commit], { env })
      const ancestry = await gitPath(store.gitDir, "rev-list", "--parents", "--max-count=1", commit)
      if (ancestry !== `${commit} ${head}` || await gitPath(store.gitDir, "rev-parse", `${commit}^{tree}`) !== candidateTree) {
        fail("candidate_mismatch", "the candidate commit does not match the approved tree and original parent")
      }
      await verifySource()
      const candidate = await readTree(candidateTree, store)
      const changes = await readChanges(baseline, candidateTree, store)
      const attrPaths = [...new Set([...baseEntries.keys(), ...candidate.keys()])]
      const attrSource = `--attr-source=${candidateTree}`
      async function verifyCheckoutAttrs(sourceObjects) {
        // An ignored local file can survive the merge and combine with new
        // tracked rules. Validate both views without admitting that mixture.
        await assertLocalAttrFiles(root, attrPaths, baseEntries, candidate)
        await assertCheckoutAttrs(root, attrPaths)
        await assertCheckoutAttrs(root, attrPaths, attrSource, sourceObjects)
      }
      await verifyCheckoutAttrs(sourceEnv({ GIT_OBJECT_DIRECTORY: store.objectsDir }))
      if (DARWIN && changes.some(({ status }) => status === "A") &&
        (!materialized.has(candidateTree) || (await fs.stat(scratch)).dev !== (await fs.stat(root)).dev)) {
        // APFS volumes may have different case/normalization behavior.
        fail("path_alias", "cannot verify candidate spelling on the source APFS volume; stage the candidate with TMPDIR outside the worktree on the same volume")
      }
      // Enumerate only objects introduced by the reviewed commit. Import the
      // non-thin pack with Git plumbing, without fetch, refs or remote config.
      const prefix = path.join(store.tmpDir, `approved-${randomUUID()}`)
      const pack = (await gitOk(["pack-objects", "--revs", prefix], {
        env, input: Buffer.from(`${commit}\n^${head}\n`),
      })).toString().trim()
      if (pack.length !== head.length || !oid.test(pack)) fail("candidate_mismatch", "could not identify the reviewed Git object pack")
      await assertGitMetadata(root, changes, baseEntries, candidate)
      await gitOk(["-C", root, "index-pack", "--stdin"], {
        env: sourceEnv(), input: createReadStream(`${prefix}-${pack}.pack`), what: "import reviewed objects",
      })
      await verifySource()
      await assertGitMetadata(root, changes, baseEntries, candidate)
      await assertSourceReady(root, gitDir)
      await verifyCheckoutAttrs(sourceEnv())
      await verifyIdentity(head)
      if (await lstatOrNull(path.join(gitDir, "SQUASH_MSG"))) {
        fail("unsupported_source", "review the existing SQUASH_MSG before staging another change")
      }
      // Use --no-overwrite-ignore. read-tree -u can
      // silently replace ignored files when materializing a new tracked path.
      const mergeOptions = `branch.${branch.slice("refs/heads/".length)}.mergeOptions`
      startedMerge = true
      await gitOk(["-C", root, attrSource, `--config-env=${mergeOptions}=RELAY_EMPTY_MERGE_OPTIONS`,
        "merge", "--strategy=ort", "--ff-only", "--squash",
        "--no-autostash", "--no-overwrite-ignore", "--", commit], {
        env: sourceEnv({ RELAY_EMPTY_MERGE_OPTIONS: "" }), what: "merge --ff-only",
      })
      await verifyIdentity(head)
      await assertSourceTree(root, await readSourceIndex(root), candidate, limits, store.objectFormat)
      if (splitNul(await gitOk(["-C", root, "ls-files", "-z", "--others", "--exclude-standard"], { env: sourceEnv() })).length) {
        fail("source_changed", "new untracked files appeared during apply")
      }
      await verifyIdentity(head)
      retainScratch = alreadyRetained
      return { candidateTree, commit: head, changed: true, staged: true }
    } catch (error) {
      const uncertainty = startedMerge ? "; inspect git status and HEAD before retrying (no automatic rollback was attempted)" : ""
      const recovery = commit ? `commit ${commit}` : `tree ${candidateTree}`
      fail(error instanceof RelayError ? error.code : "apply_failed",
        `${error.message}${uncertainty}; reviewed ${recovery} retained in ${store.gitDir}`, {
          ...error.detail, candidateTree, commit, objectStore: store.gitDir, recoveryRef, retainedScratch: true,
        })
    }
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    for (const handle of [...stages]) await handle.dispose().catch(() => {})
    await storeQueue
    if (!retainScratch) await fs.rm(scratch, { recursive: true, force: true })
  }

  return {
    root, git: true, baseline, scratch, stage, diff, integrate, verifySource, dispose,
    identity: Object.freeze({ branch, head, gitDir }),
    hasBaselineFile, readBaselineFile,
    apply: (candidateTree) => withStoreLock(() => applyCandidate(candidateTree)),
  }
}

function positive(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}
