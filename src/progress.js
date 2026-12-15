import { PLAN_ID } from "./core/plan.js"

const stages = new Map([
  ["work", "Worker"],
  ["fix", "Fixer"],
  ["requirements", "Requirements"],
  ["code", "Code review"],
  ["integration", "Integration review"],
])

// Native children can inherit their parent's metadata. Relay roles are independent roots.
export function relayParent(info) {
  const parent = info?.metadata?.relay?.parentSessionID
  if (typeof parent === "string" && parent && !info.parentID && !info.fork && parent !== info.id) return parent
}

function currentTurn(session, id) {
  return session.message.list(id).findLast(message =>
    message.type === "idle" || (message.type === "user" && !session.input.has(id, message.id)))
}

// A retained author can be idle at attach time and resume later for a repair.
export async function syncRole(session, id, parentID) {
  const info = session.get(id)
  if (!info) return session.sync(id)
  if (relayParent(info) !== parentID) return
  if (currentTurn(session, id)?.type === "user") return
  await session.message.sync(id)
  // OpenCode publishes each page before the in-flight load settles. Await it before requesting the next.
  while (session.status(id) === "running" && relayParent(session.get(id)) === parentID &&
    session.message.more(id) && !currentTurn(session, id)) {
    await session.message.loadMore(id)
  }
}

// Project only display fields, never titles, prompts, tool arguments or results.
export function activeRoles(session, parentID) {
  const rows = []
  for (const info of session.list()) {
    if (relayParent(info) !== parentID || session.status(info.id) !== "running") continue
    const turn = currentTurn(session, info.id)
    const relay = turn?.type === "user" && turn.metadata?.relay
    if (!relay) continue
    const stage = stages.get(relay.phase === "review" ? relay.focus : relay.phase)
    if (!stage) continue
    const step = typeof relay.step === "string" && PLAN_ID.test(relay.step) ? relay.step : ""
    const model = info.model?.id
    rows.push({
      id: info.id,
      label: step ? `${step} ${stage}` : stage,
      model: typeof model === "string" && /^[^\s\p{C}]{1,128}$/u.test(model) ? model : "—",
      start: info.time.busy ?? info.time.created,
    })
  }
  return rows.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))
}
