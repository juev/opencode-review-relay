import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { canonicalJson } from "../core/json.js"
import { ruleDiscoveryGaps, rulesDigest, sameDirectory } from "./opencode-rules.js"

// The storage namespace belongs to the plugin, not to the checkout. Never put
// a prompt, rendered instructions, source text or an approval in this record.
const prefix = "relay.plan.v1:"
const maxAge = 24 * 60 * 60 * 1000
const maxBytes = 64 * 1024
const digest = value => rulesDigest(canonicalJson(value))

export function sequence(event) {
  const { aggregateID, seq } = event?.durable ?? {}
  return aggregateID === event?.data?.sessionID && Number.isSafeInteger(seq) && seq >= 0 ? seq : null
}

export function sourceKey(workspace) {
  const { root, baseline, identity } = workspace
  if (!identity?.head || !identity.branch || !identity.gitDir) return null
  return digest({ root, baseline, identity })
}

function binding(ctx, info) {
  return digest({
    sessionID: info.id, created: info.time.created, directory: info.location.directory,
    project: ctx.location.project?.id, workspace: info.location.workspaceID, options: ctx.options,
  })
}

export function planKey(selected) {
  return digest([selected.entryID, selected.messageID, selected.planHash, selected.text])
}

// Only file-backed policy that can be reproduced byte for byte is recoverable.
// In particular a narrated instruction update is not a new baseline.
export async function recoverRules(ctx, receipt) {
  const { paths, readTargets, hash, anchorID, tail } = receipt.rules
  const directory = ctx.location.directory
  const gaps = await ruleDiscoveryGaps({
    directory, projectRoot: ctx.location.project?.directory, capturedPaths: paths, readTargets,
  })
  if (gaps.length) return null
  const parts = []
  for (const file of paths) {
    if (!path.isAbsolute(file) || !["AGENTS.md", "CLAUDE.md"].includes(path.basename(file))) return null
    const info = await stat(file)
    if (!info.isFile() || info.size > 512 * 1024) return null
    parts.push(`Instructions from: ${file}\n${await readFile(file, "utf8")}`)
  }
  const text = parts.join("\n\n")
  if (rulesDigest(text) !== hash) return null
  return { entryID: receipt.entry.messageID, anchorID, tail, text, supported: true, gaps, workingDirectory: directory }
}

export function checkpoints(ctx) {
  const storage = ctx.storage
  const forget = async id => {
    try {
      await storage?.remove(prefix + id)
      return true
    } catch {
      return false
    }
  }

  async function save(state, proof, completed) {
    if (!storage) return
    const source = sourceKey(state.workspace)
    if (!source || !state.planEntry) return
    const record = {
      version: 1, saved: Date.now(), source, entry: state.planEntry, sessionID: state.sessionID,
      directory: state.directory,
    }
    if (completed) {
      const { info, seq, selected, rules } = completed
      if (seq === null || !proof?.cwd || proof.invalid || proof.created !== info.time.created ||
          !sameDirectory(proof.cwd, state.directory) || !sameDirectory(rules.workingDirectory, proof.cwd) ||
          rules.gaps.length || !rules.supported || info.revert || info.agent !== "plan") return
      Object.assign(record, {
        seq, binding: binding(ctx, info), plan: planKey(selected),
        rules: {
          paths: rules.provenance, readTargets: rules.readTargets, hash: rulesDigest(rules.text),
          anchorID: rules.anchorID, tail: rules.tail,
        },
      })
    }
    const raw = canonicalJson(record)
    if (Buffer.byteLength(raw) > maxBytes) return
    await storage.set(prefix + state.sessionID, { raw, checksum: rulesDigest(raw) })
  }

  // Consume before offering anything. A stale record left by failed cleanup
  // cannot authorize a later switch: its sequence will no longer be adjacent.
  async function take(event, info) {
    if (!storage || !info || info.revert || info.fork || info.agent !== "build" || event.data.previous !== "plan") return null
    const seq = sequence(event)
    const id = event.data.sessionID
    const stored = await storage.get(prefix + id)
    if (!stored || !await forget(id) || seq === null || info.id !== id ||
        typeof stored.raw !== "string" || Buffer.byteLength(stored.raw) > maxBytes ||
        rulesDigest(stored.raw) !== stored.checksum) return null
    const record = JSON.parse(stored.raw)
    const age = Date.now() - record.saved
    if (record.version !== 1 || record.sessionID !== id || !Number.isFinite(record.saved) ||
        age < 0 || age > maxAge || !Number.isSafeInteger(record.seq) || record.seq + 1 !== seq ||
        !record.source || !record.plan || !record.entry?.messageID || !record.rules?.anchorID ||
        !Array.isArray(record.rules.paths) || !Array.isArray(record.rules.readTargets) ||
        record.binding !== binding(ctx, info) || !sameDirectory(record.directory, ctx.location.directory) ||
        !sameDirectory(record.directory, info.location.directory) ||
        info.location.workspaceID !== ctx.location.workspaceID) return null
    return record
  }

  return { save, take, forget }
}
