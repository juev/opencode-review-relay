/**
 * Native tool path confinement for relay role sessions.
 *
 * OpenCode 2.5.1 classifies `external_directory` lexically, then the built-in
 * write/read tools follow symlinks. A symlink inside a stage can therefore
 * point outside it while the host believes the path is inside. The public
 * `tool.execute.before` hook is the supported, pre-execution enforcement point:
 * a thrown error rejects the call before the tool runs. We resolve every path
 * argument against the stage root with `realpath` and refuse a call whose
 * target, after following existing symlinks, leaves the stage.
 *
 * This is a path boundary, not an OS sandbox: it does not stop a compromised
 * process from writing through a descriptor opened earlier, and a symlink
 * swapped between this check and the tool's own resolution is a residual TOCTOU
 * window. Worker and fixer shell commands run with the server user's access.
 */

import { lstatSync, readlinkSync, realpathSync } from "node:fs"
import path from "node:path"
import os from "node:os"

/** Session id -> stage root and role. Populated before a role request. */
export const ROLE_STAGES = new Map()
const MAX_STAGES = 4096

/**
 * @param {string} sessionID
 * @param {string} root
 * @param {string} role
 */
export function registerRoleStage(sessionID, root, role) {
  if (typeof sessionID !== "string" || !root) return
  if (ROLE_STAGES.size >= MAX_STAGES) {
    const oldest = ROLE_STAGES.keys().next().value
    if (oldest !== undefined) ROLE_STAGES.delete(oldest)
  }
  ROLE_STAGES.set(sessionID, { root: path.resolve(root), role })
}

/** @param {string} sessionID */
export function forgetRoleStage(sessionID) {
  ROLE_STAGES.delete(sessionID)
}

const WRITER_TOOLS = new Set(["execute", "shell", "bash"])

const URI = /^[a-z][a-z0-9+.-]*:\/\//i

/**
 * Resolve a path through every existing symlink, then append the components
 * that do not exist yet. `realpath` on the longest existing prefix is what
 * turns an escaping symlink into an outside path.
 * @param {string} input
 * @param {string} root
 * @param {string} home
 */
export function resolveForStage(input, root, home = os.homedir(), depth = 0) {
  let value = String(input ?? "")
  if (value === "~") value = home
  else if (value.startsWith("~/")) value = path.join(home, value.slice(2))
  const absolute = path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value)
  if (depth > 40) return absolute
  let current = absolute
  const missing = []
  for (let step = 0; step < 64; step += 1) {
    try {
      return path.join(realpathSync.native(current), ...missing.slice().reverse())
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error
      // A dangling symlink is still a symlink: writing through it would create
      // the target outside the stage. Resolve it even though realpath cannot.
      try {
        if (lstatSync(current).isSymbolicLink()) {
          const link = readlinkSync(current)
          const target = path.isAbsolute(link) ? link : path.resolve(path.dirname(current), link)
          return path.join(resolveForStage(target, root, home, depth + 1), ...missing.slice().reverse())
        }
      } catch {
        /* missing or unreadable component: continue with its parent */
      }
      const parent = path.dirname(current)
      if (parent === current) return absolute
      missing.push(path.basename(current))
      current = parent
    }
  }
  return absolute
}

/**
 * @param {string} target absolute, already resolved
 * @param {string} root absolute, already resolved
 */
export function insideStage(target, root) {
  if (target === root) return true
  const relative = path.relative(root, target)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function pathValue(value) {
  return typeof value === "string" && value.trim() ? value : null
}

/**
 * Collect the paths a tool call will touch.
 * @param {string} tool
 * @param {any} input
 * @param {string} [role]
 * @returns {{ paths: string[], uris: string[] } | { denied: string } | null}
 */
export function stageTargets(tool, input, role) {
  if (tool === "cd" || (WRITER_TOOLS.has(tool) && role !== "worker" && role !== "fixer")) {
    return { denied: `tool ${tool} can leave or extend the stage` }
  }
  const paths = []
  const uris = []
  const add = (value) => {
    const item = pathValue(value)
    if (!item) return
    if (URI.test(item)) uris.push(item)
    else paths.push(item)
  }
  switch (tool) {
    case "write":
    case "edit":
    case "read":
      add(input?.path)
      break
    case "grep":
    case "glob":
      add(input?.path)
      break
    case "patch": {
      const text = typeof input?.patchText === "string" ? input.patchText : ""
      const headers = /^\*\*\* (?:Add File|Update File|Delete File|Move to):[ \t]*(.+?)[ \t]*\r?$/gm
      for (const match of text.matchAll(headers)) add(match[1])
      break
    }
    default:
      return null
  }
  return { paths, uris }
}

/**
 * @param {{ tool: string, input: any }} event
 * @param {string} root
 * @param {string} [role]
 * @returns {string | null} a refusal message, or null when the call stays inside
 */
export function stageViolation(event, root, role) {
  const targets = stageTargets(event?.tool, event?.input, role)
  if (!targets) return null
  if ("denied" in targets) return targets.denied
  let stageRoot
  try {
    stageRoot = realpathSync.native(root)
  } catch {
    return `stage root ${root} cannot be resolved`
  }
  for (const value of targets.paths) {
    let resolved
    try {
      resolved = resolveForStage(value, stageRoot)
    } catch (error) {
      return `cannot resolve ${value}: ${error?.message ?? error}`
    }
    if (!insideStage(resolved, stageRoot)) {
      return `${event.tool} path ${value} resolves to ${resolved}, outside the stage ${stageRoot}`
    }
  }
  // Read-only tools may receive an internal URI (skill://). Mutating tools must
  // never accept a non-file target.
  if (targets.uris.length > 0 && event.tool !== "read" && event.tool !== "grep" && event.tool !== "glob") {
    return `${event.tool} does not accept a non-file target`
  }
  return null
}
