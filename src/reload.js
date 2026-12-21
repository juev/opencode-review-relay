import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { resumableSessions, sameModel } from "./roles.js"

// Storage survives a server restart. Authority to resume does not. Only the
// next instance at this location can consume a live, single-use transfer.
const transfers = globalThis[Symbol.for("review-relay.reload.v2")] ??= new Map()
const locks = globalThis[Symbol.for("review-relay.locks")] ??= new Set()
const reloadGraceMinutes = 5
export const digest = text => createHash("sha256").update(text).digest("hex")

// One slot per checkout, including sessions opened in a subdirectory.
export function checkoutSlot(ctx) {
  let root = realpathSync(ctx.location.directory)
  while (!existsSync(join(root, ".git")) && dirname(root) !== root) root = dirname(root)
  if (!existsSync(join(root, ".git"))) root = ctx.location.directory
  return { root, key: `runs/${ctx.location.project.id}/${digest(root)}` }
}

// Plugin storage has no atomic compare-and-set. Publish a nonempty directory
// atomically so even two independent OpenCode servers cannot take the slot.
// Only remove the exact dead owner's unique child, never a replacement lock.
export function lockCheckout(root) {
  const parent = join(homedir(), ".cache", "opencode-review-relay")
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const lock = join(parent, digest(root))
  const owner = `${process.pid}-${randomUUID()}`
  const temp = mkdtempSync(`${lock}-`)
  mkdirSync(join(temp, owner))
  try {
    if (existsSync(lock)) {
      const [old] = readdirSync(lock)
      const pid = Number(old?.split("-")[0])
      if (Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0)
        } catch (error) {
          if (error.code !== "ESRCH") throw error
          rmdirSync(join(lock, old))
        }
      }
    }
    renameSync(temp, lock)
  } catch (error) {
    rmdirSync(join(temp, owner))
    rmdirSync(temp)
    throw new Error("Cannot claim checkout. Check for another running Relay server.", { cause: error })
  }
  const release = () => {
    if (!locks.delete(release)) return
    rmdirSync(join(lock, owner))
    try { rmdirSync(lock) } catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error
    }
  }
  if (!locks.size && !locks.registered) {
    locks.registered = true
    process.once("exit", () => {
      for (const unlock of locks) {
        try { unlock() } catch (error) { console.warn("Relay lock cleanup:", error.message) }
      }
    })
  }
  locks.add(release)
  return release
}

export function decode(text, root) {
  const { version, body, hash } = JSON.parse(text)
  if (![1, 2, 3].includes(version) || typeof body !== "string" || hash !== digest(body)) {
    throw new Error("Invalid Relay checkpoint")
  }
  const state = JSON.parse(body)
  if (!state.id || !state.plan || state.root !== root || (state.git && state.git.root !== root)) {
    throw new Error("Invalid Relay checkout")
  }
  return state
}

export function hydrate(run, state) {
  const { git, owners, attempts, prompts, edition = 1, extras = {}, needsRevision = false, skipped = [], ...rest } = state
  Object.assign(run, rest, {
    saved: git, owners: new Map(owners), attempts: new Map(attempts), prompts: new Set(prompts),
    edition, extras: { ...extras }, needsRevision: Boolean(needsRevision), skipped: new Set(skipped),
  })
}

// Snapshot before yielding. Serialize storage writes, including the terminal
// remove, so a late child notification cannot resurrect a finished run.
export async function save(ctx, run, reason) {
  if (!run.slot || run.terminal) return
  const { sessionID, plan, tree, created, previousModel, selected, limits, slot, intent, retries, request } = run
  const git = run.git?.checkpoint(run.owners) ?? run.saved
  const body = JSON.stringify({
    revision: randomUUID(),
    id: run.id ??= randomUUID(), root: slot.root, reason, sessionID, plan, tree, created, previousModel,
    selected, limits, git, intent, retries, request, failures: run.failures, owners: [...run.owners], attempts: [...run.attempts],
    prompts: [...run.prompts], retry: run.review?.step ?? run.retry,
    routing: run.routing, escalations: run.escalations,
    edition: run.edition ?? 1, extras: run.extras ?? {},
    needsRevision: Boolean(run.needsRevision), revision: run.revision, skipped: [...(run.skipped ?? [])],
  })
  // An older Relay must refuse a routed or revised run rather than resume it
  // with the default model or ignore the revision constraints.
  const revised = (run.edition ?? 1) > 1 || Object.keys(run.extras ?? {}).length > 0 ||
    Boolean(run.needsRevision) || Boolean(run.revision) || (run.skipped?.size ?? 0) > 0
  const version = revised ? 3 : run.routing?.profile ? 2 : 1
  const text = JSON.stringify({ version, body, hash: digest(body) })
  run.writing = Promise.resolve(run.writing).catch(() => {}).then(async () => {
    await ctx.storage.set(slot.key, text)
    run.savedHash = digest(text)
    return text
  })
  return run.writing
}

export async function forget(ctx, run) {
  run.terminal = true
  run.writing = Promise.resolve(run.writing).catch(() => {}).then(() => ctx.storage.remove(run.slot.key))
  await run.writing
}

async function expire(ctx, ticket, activeRoots) {
  const { key, root, sessionID, previousModel, selected, updated } = ticket
  if (!transfers.delete(key)) return
  if (activeRoots.get(root) === ticket) {
    activeRoots.delete(root)
    ticket.release()
  }
  const info = await ctx.session.get({ sessionID })
  if (info.time.updated !== updated || info.agent !== "build") return
  if (previousModel && sameModel(info.model, selected)) {
    await ctx.session.switchModel({ sessionID, model: previousModel })
  }
  await ctx.session.synthetic({
    sessionID, resume: false, description: "Relay stopped",
    text: `Relay did not reload within ${reloadGraceMinutes} minutes. Use /rfc resume in the execution checkout.`,
  })
}

export async function park(ctx, here, run, activeRoots, updated) {
  const { sessionID, created, previousModel, selected, slot: { root, key } } = run
  const text = await save(ctx, run, "Plugin unloaded")
  run.signal.throwIfAborted()
  const ticket = { key, here, sessionID, root, hash: digest(text), previousModel, selected, created, updated, release: run.release }
  transfers.set(key, ticket)
  activeRoots.set(root, ticket)
  // Disabling or uninstalling the plugin is not an invitation to resume when
  // it is installed again later. An orphaned storage value alone is inert.
  ticket.timeout = setTimeout(() => {
    expire(ctx, ticket, activeRoots).catch(error => console.warn("Relay checkpoint cleanup:", error.message))
  }, reloadGraceMinutes * 60_000)
  ticket.timeout.unref?.()
}

export function claim(here) {
  const claimed = []
  for (const [key, ticket] of transfers) {
    if (ticket.here !== here) continue
    transfers.delete(key)
    clearTimeout(ticket.timeout)
    claimed.push(ticket)
  }
  return claimed
}

export async function restore(ctx, ticket, run) {
  const text = await ctx.storage.get(ticket.key)
  if (typeof text !== "string" || digest(text) !== ticket.hash) {
    throw new Error("Missing or invalid Relay checkpoint")
  }
  hydrate(run, decode(text, ticket.root))
  run.slot = { root: ticket.root, key: ticket.key }
  run.savedHash = digest(text)
}

export function continuation(run, notice) {
  const { commits = [] } = run.saved ?? {}
  const extras = run.extras ?? {}
  const hasExtras = Object.keys(extras).length > 0
  const skipped = [...(run.skipped ?? [])]
  const resumableEntries = resumableSessions(run)
  const failures = Object.fromEntries(Object.entries(run.failures ?? {})
    .map(([step, { agent, files }]) => [step, { agent, files }]))
  const escalations = Object.fromEntries(Object.entries(run.escalations ?? {})
    .filter(([step]) => run.routing?.modes?.[step] === "allow-escalation"))
  return `${notice?.opener ?? "Relay reloaded. Continue the same approved RFC. Call relay_git start to verify the checkout first."}
Plan edition: ${run.edition ?? 1}
Recorded steps (do not repeat): ${JSON.stringify(commits)}
${skipped.length ? `Skipped steps (do not dispatch): ${JSON.stringify(skipped)}\n` : ""}Uncommitted assignments (path, step): ${JSON.stringify([...run.owners])}
Review to repeat: ${run.retry ?? "none"}. Disregard pre-reload review results for uncommitted work and integration.
Repair rounds used: ${JSON.stringify([...run.attempts])}.${hasExtras ? ` Approved extra repairs: ${JSON.stringify(extras)}.` : ""} Original request: ${JSON.stringify(run.request)}
Failed assignments to inspect before retrying: ${JSON.stringify(failures)}
${resumableEntries.length ? `Authorized resumable writer sessions (same plan edition, exact step/role/model/Write paths only): ${JSON.stringify(resumableEntries)}\n` : ""}${Object.keys(escalations).length ? `Escalations in effect: ${JSON.stringify(escalations)}\n` : ""}Inspect partial work before resuming. Repeat the required checks and request a fresh review before commit or finish.
${notice?.body ? `\n${notice.body}\n` : ""}
${run.plan}`
}
