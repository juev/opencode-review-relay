/**
 * Policy provenance for relay role sessions.
 *
 * The host composes the effective instruction state for every request. In
 * OpenCode 2.5.1 the initial rules arrive in one system part as
 * `metadata.experimental.instructions`, a list of `{ key, text }` entries:
 *
 *   - `core/instructions` — global config-dir `AGENTS.md` (and `~/.claude/CLAUDE.md`
 *     when enabled), the cwd-to-boundary `AGENTS.md` walk and configured
 *     `instructions` sources. This is the host's discovery order and boundary,
 *     not a root walk we approximate.
 *   - `core/cwd-instructions` — the same walk after the working directory moved.
 *
 * That system part is only the initial epoch. Later instruction changes travel
 * as chronological `type: "system"` transcript messages with
 * `metadata.notice === "instructions"` and `metadata.instructionSources`, and
 * guidance the planner read outside the cwd is injected as a synthetic message
 * tagged with `metadata.instruction.paths`. A plan is only valid with all three
 * layers from the exact request that produced it.
 *
 * The hook sees a request, not the stored rows, and 2.5.1 builds every stored
 * system message as `Message.system(text)` — no id, so the request carries no
 * metadata for it (`runner/to-llm-message.ts`). A system notice is therefore
 * recognised by the host's own render, and only that render is accepted:
 * `Instructions from: <absolute path>` blocks (the instruction-state render used
 * for a cwd reload or a source that appears after the baseline), the narrated
 * update forms, and the two removal notices. Anything else in a system message
 * is not a rule source.
 *
 * Captures are bound to the request's last user/assistant message id and to the
 * exact sequence of system notices and discovered-read guidance that followed
 * it. There is no "latest capture from this entry" fallback: an uncaptured
 * request can never inherit an earlier request's policy.
 *
 * A native read only reports the instruction files it could read
 * (`SessionInstructions.discover` publishes nothing when `readFirst` finds no
 * readable file). So an unreadable nested AGENTS.md leaves no provenance at
 * all, even though the host walked its directory. The request still carries the
 * exact `read` tool calls and results, so `requestReadTargets` recovers the
 * targets the planner actually read and `ruleDiscoveryGaps` audits the
 * directories 2.5.1's walk covered for them.
 */

import { createHash } from "node:crypto"
import { access, realpath, stat } from "node:fs/promises"
import { constants as fsConstants } from "node:fs"
import os from "node:os"
import path from "node:path"

/** Instruction-state keys that carry the user's applicable rules. */
export const RULE_KEYS = Object.freeze(["core/instructions", "core/cwd-instructions"])

/** Session instruction-entry key that carries the captured rules. */
export const CAPTURED_RULES_KEY = "relay-plan-rules"

const DISCOVERED = (message) => message?.metadata?.instruction?.paths
const SYSTEM_UPDATE = /^<system-update>\s*\r?\n([\s\S]*?)\r?\n?<\/system-update>\s*$/
const RULE_UPDATE =
  /(?:^|\n)The instructions (?:from .+? )?changed|(?:^|\n)New instructions apply from:|(?:^|\n)The instructions from .+? no longer apply\.|(?:^|\n)Previously loaded instructions no longer apply\.|(?:^|\n)The previous working directory instructions no longer apply\./
const textOf = (message) => {
  if (typeof message?.text === "string") return message.text
  if (typeof message?.content === "string") return message.content
  if (Array.isArray(message?.content)) {
    return message.content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("")
  }
  return ""
}
const unwrapSystemUpdate = (message) => {
  const match = SYSTEM_UPDATE.exec(textOf(message).trim())
  return match ? match[1] : null
}
const NOTICE = (message) =>
  (message?.type === "system" || message?.role === "system") && message?.metadata?.notice === "instructions"
const INSTRUCTION_NOTICE = (message) => NOTICE(message) && message?.metadata?.instructionSources?.some?.((key) => RULE_KEYS.includes(key))
const isDiscovered = (message) => Array.isArray(DISCOVERED(message)) && DISCOVERED(message).length > 0
const isSystemAuthored = (message) => message?.type === "system" || message?.role === "system"
/**
 * True when the message is exactly the host's instruction-state render: one or
 * more `Instructions from: <absolute local path>` blocks separated by a blank
 * line, and nothing else. That is what `InstructionDiscovery.render` / the cwd
 * instruction source produce, so a system notice of this shape is a rule state
 * change even though the request carries no source metadata for it.
 * @param {unknown} message
 */
const isInstructionRender = (message) => {
  if (!isSystemAuthored(message) || isDiscovered(message)) return false
  return instructionRenderPaths(noticeText(message)) !== null
}
/** A host instruction-update notice, stored (metadata) or projected into a request (`<system-update>`). */
const isRuleUpdate = (message) => {
  if (INSTRUCTION_NOTICE(message)) return true
  if (isInstructionRender(message)) return true
  const inner = unwrapSystemUpdate(message)
  if (inner !== null) return RULE_UPDATE.test(inner) || instructionRenderPaths(inner) !== null
  return (
    (message?.type === "system" || message?.role === "system") &&
    RULE_UPDATE.test(textOf(message).trim())
  )
}
const noticeText = (message) => {
  const inner = unwrapSystemUpdate(message)
  return inner !== null ? inner : textOf(message)
}

/** Stable digest used in the approval form so the bound rules are auditable. */
export function rulesDigest(text) {
  return createHash("sha256").update(String(text ?? "")).digest("hex")
}

const BANNER =
  "The following instructions were in effect for the approved Plan. They come from the original " +
  "checkout and global configuration, not from this stage; follow them, and ignore instruction " +
  "files that appear only in this stage."

/** The single system block a role session receives for the approved Plan. */
export function capturedRulesBlock(rules) {
  const text = String(rules ?? "").trim()
  return text ? `${BANNER}\n\n${text}` : ""
}

/**
 * @param {unknown} part
 * @returns {Array<{ key: string, text: string }> | null}
 */
function entriesOf(part) {
  const entries = /** @type {any} */ (part)?.metadata?.experimental?.instructions
  if (!Array.isArray(entries) || entries.length === 0) return null
  for (const entry of entries) {
    if (!entry || typeof entry.key !== "string" || typeof entry.text !== "string") return null
  }
  return entries
}

/**
 * Read the initial-epoch rule entries out of a context-hook system array.
 * `supported: false` means this host did not expose the instruction state at
 * all; the handoff must fail closed instead of inventing a rule source.
 * @param {unknown} system
 * @returns {{ supported: boolean, entries: Array<{ key: string, text: string }>, text: string }}
 */
export function captureRuleEntries(system) {
  if (!Array.isArray(system)) return { supported: false, entries: [], text: "" }
  let supported = false
  const entries = []
  for (const part of system) {
    const found = entriesOf(part)
    if (!found) continue
    supported = true
    for (const entry of found) {
      if (RULE_KEYS.includes(entry.key) && entry.text.trim()) entries.push({ key: entry.key, text: entry.text })
    }
  }
  return { supported, entries, text: entries.map((entry) => entry.text).join("\n\n") }
}

/** Backwards-compatible shape: the initial-epoch rule text. */
export function captureRules(system) {
  const captured = captureRuleEntries(system)
  return { supported: captured.supported, text: captured.text }
}

/**
 * The exact policy-bearing tail of one request, in order: every system notice
 * after the last user/assistant message, and every discovered-read guidance
 * message. Message ids are deliberately not used because 2.5.1 projects system
 * notices into the request without the stored message id.
 * @param {any[]} messages
 * @param {number} anchorIndex
 * @returns {string[]}
 */
function tailDigests(messages, anchorIndex) {
  const tail = []
  for (let index = anchorIndex + 1; index < messages.length; index += 1) {
    const message = messages[index]
    if (isRuleUpdate(message)) tail.push(`update:${rulesDigest(noticeText(message))}`)
    else if (isDiscovered(message)) {
      tail.push(`read:${rulesDigest(`${DISCOVERED(message).join("\u0000")}\u0000${textOf(message)}`)}`)
    } else if (unwrapSystemUpdate(message) !== null) {
      tail.push(`system:${rulesDigest(noticeText(message))}`)
    } else if (message?.role === "system") {
      tail.push(`system:${rulesDigest(textOf(message))}`)
    }
  }
  return tail
}

/**
 * Chronological policy carried by a request's transcript, in request order.
 * @param {any[]} messages
 * @returns {{
 *   updates: Array<{ id?: string, sources: string[], text: string }>,
 *   nested: Array<{ id?: string, paths: string[], text: string }>,
 *   events: Array<{ kind: "update" | "read", id?: string, sources?: string[], paths?: string[], text: string }>,
 * }}
 */
export function policyFromMessages(messages) {
  const updates = []
  const nested = []
  const events = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (isRuleUpdate(message)) {
      const sources = Array.isArray(message?.metadata?.instructionSources)
        ? message.metadata.instructionSources.filter((key) => RULE_KEYS.includes(key))
        : []
      const update = {
        ...(typeof message.id === "string" ? { id: message.id } : {}),
        sources,
        text: noticeText(message),
      }
      updates.push(update)
      events.push({ kind: "update", ...update })
      continue
    }
    if (isDiscovered(message)) {
      const read = {
        ...(typeof message.id === "string" ? { id: message.id } : {}),
        paths: DISCOVERED(message).map(String),
        text: textOf(message),
      }
      nested.push(read)
      events.push({ kind: "read", ...read })
    }
  }
  return { updates, nested, events }
}

/**
 * The stored-transcript equivalent of the request tail: system notices and
 * discovered-read messages after the anchor, in order.
 * @param {any[]} messages
 * @param {number} anchorIndex
 * @returns {string[]}
 */
export function storedTailDigests(messages, anchorIndex) {
  const tail = []
  for (let index = anchorIndex + 1; index < messages.length; index += 1) {
    const message = messages[index]
    if (message?.type === "system") {
      if (isRuleUpdate(message)) tail.push(`update:${rulesDigest(textOf(message))}`)
      else tail.push(`system:${rulesDigest(textOf(message))}`)
    } else if (isDiscovered(message)) {
      tail.push(`read:${rulesDigest(`${DISCOVERED(message).join("\u0000")}\u0000${textOf(message)}`)}`)
    }
  }
  return tail
}

const INSTALLED_PREFIX = "Instructions from: "
/** Blocks of a host instruction render are joined with a blank line, like the host's own split. */
const RENDER_SPLIT = /\n\n(?=Instructions from: )/

/**
 * Parse the host's instruction render into the absolute local paths it names.
 *
 * The whole text must be exactly the render: every block starts with
 * `Instructions from: ` and a single absolute, local, non-URL path. Anything
 * with narration, a relative path, a scheme, or trailing prose returns `null`,
 * so arbitrary text in a system message is never accepted as a rule source.
 *
 * @param {unknown} text
 * @returns {string[] | null}
 */
export function instructionRenderPaths(text) {
  const body = String(text ?? "").trim()
  if (!body) return null
  const blocks = body.split(RENDER_SPLIT)
  const paths = []
  for (const block of blocks) {
    if (!block.startsWith(INSTALLED_PREFIX)) return null
    const header = block.split("\n", 1)[0]
    const value = header.slice(INSTALLED_PREFIX.length)
    // The header is one path; a trailing/leading space or a second header-like
    // line inside it is not something the host renders.
    if (!value || value !== value.trim()) return null
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null
    if (!path.isAbsolute(value)) return null
    if (value.includes("\u0000")) return null
    paths.push(value)
  }
  return paths
}

/**
 * The targets of the native `read` calls this request actually executed.
 *
 * 2.5.1 serialises every completed local tool call into the request as a
 * `tool-call` part (`{ name, input }`) and its outcome as a separate
 * `tool-result` part with the same id. `read` takes `{ path }`, so the request
 * names the file or directory the planner asked for even when the host injected
 * nothing for it. A call whose result is an error is dropped: `read` only runs
 * instruction discovery after a successful read, so a failed read walked no
 * directories.
 *
 * Only plain local paths are returned. A `skill://` address, an `http:` URL, a
 * machine path (`gpu:/…`) or any other scheme names something this Location's
 * filesystem walk cannot be audited against, so it is never guessed at.
 *
 * @param {unknown} messages
 * @returns {string[]}
 */
export function requestReadTargets(messages) {
  const calls = []
  const failed = new Set()
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!Array.isArray(message?.content)) continue
    for (const part of message.content) {
      if (part?.type === "tool-result" && typeof part.id === "string") {
        const errored =
          part.resultType === "error" ||
          (part.result !== null && typeof part.result === "object" && "error" in part.result)
        if (errored) failed.add(part.id)
        continue
      }
      if (part?.type !== "tool-call" || part.name !== "read") continue
      const target = part.input?.path
      if (typeof target !== "string") continue
      calls.push({ id: typeof part.id === "string" ? part.id : undefined, target })
    }
  }
  const targets = []
  for (const call of calls) {
    if (call.id !== undefined && failed.has(call.id)) continue
    if (!isPlainLocalPath(call.target)) continue
    if (!targets.includes(call.target)) targets.push(call.target)
  }
  return targets
}

/** A scheme-bearing value is not a path this host's walk can follow. */
const URI_SCHEME = /^[a-z][a-z0-9+.-]*:/i
/** A Windows drive (`C:\` / `C:/`) is a path, not a scheme. */
const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/
const isPlainLocalPath = (value) =>
  value.length > 0 &&
  !value.includes("\u0000") &&
  !(URI_SCHEME.test(value) && !WINDOWS_DRIVE.test(value)) &&
  (path.isAbsolute(value) || !value.startsWith("~"))

/**
 * The working directory the request was built for.
 *
 * 2.5.1 rebuilds the `core/environment` state entry per request from the
 * resolved cwd, so a relative `read` path is relative to the value in the exact
 * request, not to the Location the plugin was set up with. The block also names
 * a `Machine:` when the cwd is a paired computer; that filesystem is not
 * auditable from this one, and native discovery there follows the other
 * machine's home boundary, so the request is reported as `local: false` instead
 * of pretending to resolve it here.
 *
 * @param {unknown} system
 * @returns {{ directory?: string, local: boolean } | null} `null` when the host exposed no parseable environment entry
 */
export function requestEnvironment(system) {
  if (!Array.isArray(system)) return null
  let found
  for (const part of system) {
    const entries = entriesOf(part)
    if (!entries) continue
    for (const entry of entries) {
      if (entry.key !== "core/environment") continue
      found = entry.text
    }
  }
  if (typeof found !== "string") return null
  const machine = /^[ \t]*Machine:[ \t]*(\S+)/m.test(found)
  const directory = /^[ \t]*Working directory:[ \t]*(.+?)[ \t]*$/m.exec(found)?.[1]
  // A machine cwd is authoritative even when the path parses as absolute here.
  if (machine) return { local: false }
  // An entry this parser does not understand keeps the caller on its Location
  // fallback instead of silently dropping the read-target audit.
  if (!directory || !path.isAbsolute(directory) || URI_SCHEME.test(directory)) return null
  return { directory, local: true }
}

/**
 * True when both values name the same absolute local directory. The relay only
 * freezes provenance it can compare exactly; a relative or scheme-bearing value
 * is never treated as equal to a Location path.
 * @param {unknown} left
 * @param {unknown} right
 */
export function sameDirectory(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left === "" || right === "") return false
  if (!path.isAbsolute(left) || !path.isAbsolute(right)) return false
  return path.resolve(left) === path.resolve(right)
}

/** Absolute local instruction sources named by the host's rendered text. */
export function provenanceOf(text) {
  const paths = []
  for (const line of String(text ?? "").split("\n")) {
    if (!line.startsWith(INSTALLED_PREFIX)) continue
    const value = line.slice(INSTALLED_PREFIX.length).trim()
    if (!value || /^[a-z][a-z0-9+.-]*:/i.test(value)) continue
    if (!path.isAbsolute(value)) continue
    paths.push(value)
  }
  return paths
}

/**
 * Compose the exact effective policy for one Plan request.
 *
 * @param {{ system?: unknown, messages?: any[] }} input
 * @returns {{
 *   supported: boolean,
 *   baseline: string,
 *   text: string,
 *   updates: Array<{ id?: string, sources: string[], text: string }>,
 *   nested: Array<{ id?: string, paths: string[], text: string }>,
 *   readTargets: string[],
 *   workingDirectory?: string,
 *   provenance: string[],
 *   anchorID?: string,
 *   tail: string[],
 * }}
 */
export function captureRequestPolicy({ system, messages } = {}) {
  const initial = captureRuleEntries(system)
  const ordered = Array.isArray(messages) ? messages : []
  const { updates, nested, events } = policyFromMessages(ordered)
  // A request whose cwd is a paired machine reads its files there; this host
  // cannot walk that filesystem, so the read-target audit is not pretended.
  const environment = requestEnvironment(system)
  const readTargets = environment && !environment.local ? [] : requestReadTargets(ordered)
  const workingDirectory = environment?.local ? environment.directory : undefined
  let anchorIndex = -1
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const message = ordered[index]
    if ((message?.role === "user" || message?.role === "assistant") && typeof message.id === "string") {
      anchorIndex = index
      break
    }
  }
  const anchorID = anchorIndex < 0 ? undefined : ordered[anchorIndex].id
  // The baseline first, then every later rule state change and every discovered
  // read in the exact order they reached the planner. An update does not jump
  // ahead of a read that followed it.
  const parts = []
  if (initial.text) parts.push(initial.text)
  for (const event of events) {
    parts.push(
      event.kind === "update"
        ? `Instruction update that applied during the approved Plan (in order):\n${event.text}`
        : `Instructions read during the approved Plan (in order):\n${event.text}`,
    )
  }
  const text = parts.join("\n\n")
  const provenance = []
  for (const piece of [initial.text, ...events.map((event) => event.text)]) {
    for (const source of provenanceOf(piece)) if (!provenance.includes(source)) provenance.push(source)
  }
  return {
    supported: initial.supported,
    baseline: initial.text,
    text,
    updates,
    nested,
    readTargets,
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
    provenance,
    ...(anchorID === undefined ? {} : { anchorID }),
    tail: tailDigests(ordered, anchorIndex),
  }
}

/**
 * True when the host rendered the relay's own instruction entry into this
 * request. Role sessions are created by the adapter, which puts that entry;
 * the host prefixes entry keys with `api/`. This is a synchronous, server-side
 * marker, so a plugin instance loaded for the role's stage also sees it.
 * @param {unknown} system
 */
export function carriesCapturedRules(system) {
  const key = `api/${CAPTURED_RULES_KEY}`
  if (!Array.isArray(system)) return false
  for (const part of system) {
    const entries = entriesOf(part)
    if (entries?.some((entry) => entry.key === key)) return true
  }
  return false
}

/**
 * Remove the host's own initial-epoch rule entries from a role-session system
 * array. Other state entries — environment, agent text, skills, the relay's own
 * instruction entry — are rebuilt from the same metadata so the request stays
 * coherent.
 * @param {unknown} system
 * @returns {any[]}
 */
export function stripRuleEntries(system) {
  const parts = []
  for (const part of Array.isArray(system) ? system : []) {
    const entries = entriesOf(part)
    if (!entries) {
      parts.push(part)
      continue
    }
    const kept = entries.filter((entry) => !RULE_KEYS.includes(entry.key))
    if (kept.length === entries.length) {
      parts.push(part)
      continue
    }
    if (kept.length === 0) continue
    parts.push({
      ...part,
      text: kept.map((entry) => entry.text).join("\n\n"),
      metadata: {
        ...part.metadata,
        experimental: { ...part.metadata.experimental, instructions: kept },
      },
    })
  }
  return parts
}

/**
 * Remove the host's chronological rule-update notices from a role transcript.
 * A notice that mixes rule and non-rule sources is dropped whole: the role
 * already got the captured rule state, and keeping half a notice would let a
 * stage copy back in. Non-rule notices (skills, for example) pass through.
 * @param {unknown} messages
 * @returns {any}
 */
export function withoutInstructionUpdates(messages) {
  if (!Array.isArray(messages) || !messages.some(isRuleUpdate)) return messages
  return messages.filter((message) => !isRuleUpdate(message))
}

/**
 * The host injects instruction files discovered under other directories as
 * synthetic messages tagged with `metadata.instruction.paths`. Those are
 * transcript-scoped copies from the stage; role sessions must not receive them.
 * @param {unknown} messages
 * @returns {any}
 */
export function withoutDiscoveredInstructions(messages) {
  if (!Array.isArray(messages)) return messages
  if (!messages.some(isDiscovered)) return messages
  return messages.filter((message) => !isDiscovered(message))
}

/** Strip every stage-owned policy layer from a role request. */
export function stripStagePolicy(system, messages) {
  return {
    system: stripRuleEntries(system),
    messages: withoutDiscoveredInstructions(withoutInstructionUpdates(messages)),
  }
}

/** `SessionInstructions.MAX_BYTES`: the host skips a larger instruction file silently. */
const MAX_INSTRUCTION_BYTES = 512 * 1024

/** True when `child` is `parent` or below it. */
const contains = (parent, child) => {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/**
 * @param {string} file
 * @returns {Promise<import("node:fs").Stats | null>}
 */
async function statOrNull(file) {
  try {
    return await stat(file)
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null
    return { unreadable: true, error }
  }
}

async function readable(file) {
  try {
    await access(file, fsConstants.R_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Verify that every applicable AGENTS.md the host would read was actually in
 * the captured policy. OpenCode 2.5.1 treats EACCES/EPERM as "absent" and keeps
 * loading the remaining files, so a successful render alone cannot establish
 * completeness. A gap is a refusal, not a warning.
 *
 * `projectRoot`/`directory` come from the host's Location. The audited set is
 * exactly the host's discovery, never a broader crawl:
 *
 *   - the working directory upward, inclusively, to the native boundary: `home`
 *     when the location is inside it, otherwise `projectRoot` (2.5.1 does not
 *     stop at the repository root);
 *   - the global config-directory `AGENTS.md`, and `~/.claude/CLAUDE.md` when
 *     the host actually loaded it;
 *   - every captured source (nested reads and a moved cwd), whose own file must
 *     still be readable, plus the directories a native read walked to reach it.
 *
 * For the last group a readable file would have been rendered, so only an
 * unreadable, oversized or non-regular file there is a gap. Anything whose
 * provenance cannot be resolved to an absolute local path is not audited here.
 *
 * `readTargets` closes the case where a native read found no readable file at
 * all: the host published no guidance, so `capturedPaths` has no trace of the
 * directories it walked. Each target is resolved the way the host resolves it —
 * symlinks included, relative to `workingDirectory` (`directory` when the host
 * exposed no environment entry) — and audited with 2.5.1's own walk: a file read
 * starts in its parent directory, a directory read in the directory itself, and
 * the walk stops before the working directory and before the Location directory
 * (initial rules already cover both). A read outside both the working directory
 * and the project root is external for this Location, and 2.5.1 skips discovery
 * for it entirely, so nothing is invented there. A target whose kind can no
 * longer be established (it vanished) is skipped rather than guessed at.
 *
 * @param {{
 *   directory?: string,
 *   projectRoot?: string,
 *   capturedPaths?: string[],
 *   readTargets?: string[],
 *   workingDirectory?: string,
 *   home?: string,
 *   configDir?: string,
 * }} input
 * @returns {Promise<Array<{ path: string, reason: string }>>}
 */
export async function ruleDiscoveryGaps({
  directory,
  projectRoot,
  capturedPaths = [],
  readTargets = [],
  workingDirectory,
  home = os.homedir(),
  configDir,
} = {}) {
  if (!directory || !path.isAbsolute(directory)) {
    return [{ path: String(directory ?? ""), reason: "no absolute working directory to verify instruction discovery" }]
  }
  const captured = new Set(capturedPaths.filter((item) => typeof item === "string" && path.isAbsolute(item)).map((item) => path.resolve(item)))
  const gaps = []
  const seen = new Set()

  /** A walked directory's file that the host would silently skip, or `null`. */
  const unreachable = (resolved, info) => {
    if (info.unreadable) return { path: resolved, reason: "cannot stat an applicable instruction file" }
    if (!info.isFile()) return { path: resolved, reason: "applicable instruction path is not a regular file" }
    if (info.size > MAX_INSTRUCTION_BYTES)
      return {
        path: resolved,
        reason: `applicable instruction file is larger than the host's ${MAX_INSTRUCTION_BYTES} byte limit and is silently skipped`,
      }
    return null
  }

  const check = async (file, reasonWhenMissing) => {
    const resolved = path.resolve(file)
    if (seen.has(resolved)) return
    seen.add(resolved)
    const info = await statOrNull(resolved)
    if (!info) return
    const skipped = unreachable(resolved, info)
    if (skipped) {
      gaps.push(skipped)
      return
    }
    if (!(await readable(resolved))) {
      gaps.push({ path: resolved, reason: "applicable instruction file is not readable (EACCES/EPERM is silently skipped by the host)" })
      return
    }
    if (!captured.has(resolved)) gaps.push({ path: resolved, reason: reasonWhenMissing })
  }

  // Only a file the host could not read is missing from a render without leaving
  // a trace, so for directories whose walk we can only bound, that is the gap.
  const auditUnreadable = async (file) => {
    const resolved = path.resolve(file)
    if (seen.has(resolved)) return
    seen.add(resolved)
    const info = await statOrNull(resolved)
    if (!info) return
    const skipped = unreachable(resolved, info)
    if (skipped) {
      gaps.push(skipped)
      return
    }
    if (!(await readable(resolved)))
      gaps.push({ path: resolved, reason: "applicable instruction file is not readable (EACCES/EPERM is silently skipped by the host)" })
  }

  const start = path.resolve(directory)
  const homeDir = home ? path.resolve(home) : undefined
  const root = projectRoot ? path.resolve(projectRoot) : undefined
  // The request's own resolved cwd; `directory` is only the Location fallback.
  const cwd =
    workingDirectory && path.isAbsolute(workingDirectory) && !URI_SCHEME.test(workingDirectory)
      ? path.resolve(workingDirectory)
      : start
  // 2.5.1 walks the working directory upward inclusively to the native boundary:
  // home when the location lives inside it, otherwise the project root. It does
  // not stop at the repository root, so an applicable AGENTS.md above the repo
  // (and below home) must still be audited.
  const stop =
    homeDir !== undefined && contains(homeDir, start)
      ? homeDir
      : root !== undefined && contains(root, start)
        ? root
        : start
  let current = start
  const directories = []
  while (true) {
    directories.push(current)
    if (current === stop) break
    const parent = path.dirname(current)
    if (parent === current) break
    // If the boundary is not an ancestor, do not invent a wider walk.
    if (!contains(stop, current)) break
    current = parent
  }
  for (const dir of directories) {
    await check(path.join(dir, "AGENTS.md"), "applicable AGENTS.md was not part of the captured Plan rules")
    // CLAUDE.md is only checked when the host actually loaded it: the host can
    // be configured to skip the Claude fallback, and that is not a gap.
    const claude = path.join(dir, "CLAUDE.md")
    if (captured.has(path.resolve(claude))) await check(claude, "captured CLAUDE.md is no longer readable")
  }

  const globalDir = configDir ?? (process.env.XDG_CONFIG_HOME
    ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
    : path.join(home, ".config", "opencode"))
  await check(path.join(globalDir, "AGENTS.md"), "global AGENTS.md was not part of the captured Plan rules")
  const globalClaude = path.join(home, ".claude", "CLAUDE.md")
  if (captured.has(path.resolve(globalClaude))) await check(globalClaude, "captured CLAUDE.md is no longer readable")

  // Every captured local AGENTS/CLAUDE source must still be readable; a source
  // that vanished or became unreadable makes the approved policy unverifiable.
  for (const source of captured) {
    const base = path.basename(source)
    if (base !== "AGENTS.md" && base !== "CLAUDE.md") continue
    await check(source, "captured instruction source is not in the host's discovery set")
    // Guidance the planner read is injected from a walk that starts at the read
    // target's directory (from the metadata the host attached) and stops before
    // the working directory, so these directories are exactly the ones that walk
    // covered. A readable file there would have been rendered; only one the host
    // could not read is missing without a trace, and that is the gap.
    const sourceDir = path.dirname(source)
    if (!contains(start, sourceDir)) continue
    let dir = sourceDir
    while (dir !== start) {
      // AGENTS.md is always applicable; a directory's CLAUDE.md only stands in
      // for a missing AGENTS.md, and the Claude fallback can be configured off.
      await auditUnreadable(path.join(dir, "AGENTS.md"))
      const parent = path.dirname(dir)
      if (parent === dir || !contains(start, parent)) break
      dir = parent
    }
  }

  // Read targets whose discovery produced no guidance at all. Resolving with
  // `realpath` matches the host's `fs.resolve`, so a symlinked target is audited
  // where the host actually read it, and an external target (which 2.5.1 never
  // discovers through) stays untouched.
  const settled = async (value) => {
    try {
      return await realpath(value)
    } catch {
      return path.resolve(value)
    }
  }
  const [auditCwd, auditStart, auditRoot] = await Promise.all([
    settled(cwd),
    settled(start),
    root === undefined ? undefined : settled(root),
  ])
  // `ReadTool.reroot`: a missing absolute path written from the working
  // directory's parent is retried at the same relative path under the cwd.
  const reroot = (requested) => {
    const parent = path.dirname(cwd)
    if (parent === cwd) return undefined
    if (contains(cwd, requested) || !contains(parent, requested)) return undefined
    return path.join(cwd, path.relative(parent, requested))
  }
  for (const target of readTargets) {
    if (typeof target !== "string" || !target) continue
    if (!path.isAbsolute(target) && target.startsWith("~")) continue
    let resolved
    const requested = path.resolve(cwd, target)
    try {
      resolved = await realpath(requested)
    } catch {
      const candidate = reroot(requested)
      try {
        // A target that is gone cannot be told apart as a file or a directory;
        // the host's own reroot fallback is the only other place it read.
        resolved = candidate === undefined ? undefined : await realpath(candidate)
      } catch {
        resolved = undefined
      }
      if (resolved === undefined) continue
    }
    const info = await statOrNull(resolved)
    if (!info || info.unreadable) continue
    const dir = info.isDirectory() ? resolved : path.dirname(resolved)
    if (!contains(auditCwd, dir) && !(auditRoot !== undefined && contains(auditRoot, dir))) continue
    let current = dir
    while (true) {
      // 2.5.1 stops before the working directory and the Location directory:
      // initial rules cover both.
      if (contains(current, auditCwd) || contains(current, auditStart)) break
      await auditUnreadable(path.join(current, "AGENTS.md"))
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return gaps
}

/** Placeholder kept for callers that previously used the discovered helper. */
export { isDiscovered }