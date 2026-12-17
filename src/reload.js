import { createHash, randomUUID } from "node:crypto"

// Storage survives a server restart. Authority to resume does not. Only the
// next instance at this location can consume a live, single-use transfer.
const transfers = globalThis[Symbol.for("review-relay.reload.v1")] ??= new Map()
const digest = text => createHash("sha256").update(text).digest("hex")

export function sameModel(actual, expected) {
  return actual?.id === expected.id && actual.providerID === expected.providerID && actual.variant === expected.variant
}

async function expire(ctx, ticket, activeRoots) {
  const { key, root, sessionID, previousModel, selected, updated } = ticket
  if (!transfers.delete(key)) return
  if (activeRoots.get(root) === ticket) activeRoots.delete(root)
  await ctx.storage.remove(key)
  const info = await ctx.session.get({ sessionID })
  if (info.time.updated !== updated || info.agent !== "build") return
  if (previousModel && sameModel(info.model, selected)) {
    await ctx.session.switchModel({ sessionID, model: previousModel })
  }
  await ctx.session.synthetic({
    sessionID, resume: false, description: "Relay stopped",
    text: "Relay did not reload within 30 seconds. Inspect the checkout before starting another RFC.",
  })
}

export async function park(ctx, here, run, activeRoots, updated) {
  const { sessionID, plan, tree, created, previousModel, selected, limits } = run
  const git = run.git?.checkpoint(run.owners) ?? run.saved
  const key = `reload/${randomUUID()}`
  const text = JSON.stringify({
    sessionID, plan, tree, created, previousModel, selected, limits, git,
    owners: [...run.owners], attempts: [...run.attempts], prompts: [...run.prompts],
    retry: run.review?.step ?? run.retry,
  })
  await ctx.storage.set(key, text)
  if (run.signal.aborted) {
    await ctx.storage.remove(key)
    return
  }
  const ticket = { key, here, sessionID, root: git?.root, hash: digest(text), previousModel, selected, created, updated }
  transfers.set(key, ticket)
  if (git) activeRoots.set(git.root, ticket)
  // Disabling or uninstalling the plugin is not an invitation to resume when
  // it is installed again later. An orphaned storage value alone is inert.
  ticket.timeout = setTimeout(() => {
    expire(ctx, ticket, activeRoots).catch(error => console.warn("Relay checkpoint cleanup:", error.message))
  }, 30_000)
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
  await ctx.storage.remove(ticket.key)
  if (typeof text !== "string" || digest(text) !== ticket.hash) {
    throw new Error("Missing or invalid Relay checkpoint")
  }
  const { git, owners, attempts, prompts, ...state } = JSON.parse(text)
  Object.assign(run, state, {
    saved: git, owners: new Map(owners), attempts: new Map(attempts), prompts: new Set(prompts),
  })
}

export function continuation(run) {
  const { commits = [] } = run.saved ?? {}
  return `Relay reloaded. Continue the same approved RFC. Call relay_git start to verify the checkout first.
Recorded steps (do not repeat): ${JSON.stringify(commits)}
Uncommitted assignments (path, step): ${JSON.stringify([...run.owners])}
Review to repeat: ${run.retry ?? "none"}. Disregard pre-reload review results for uncommitted work and integration.
Inspect partial work before resuming. Repeat the required checks and request a fresh review before commit or finish.

${run.plan}`
}
