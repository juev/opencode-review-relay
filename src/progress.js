import { PLAN_ID } from "./core/plan.js"

const stages = new Map([
  ["work", "Worker"],
  ["fix", "Fixer"],
  ["requirements", "Requirements"],
  ["code", "Code review"],
  ["integration", "Integration review"],
])

const actions = new Map([
  ["read", "Reading"], ["glob", "Finding files"], ["grep", "Searching"],
  ["code_search", "Searching"], ["code_read", "Reading"],
  ["edit", "Editing"], ["write", "Writing"], ["patch", "Patching"],
  ["shell", "Running command"], ["bash", "Running command"], ["execute", "Running command"],
  ["check_run", "Checking"], ["check_log", "Reading checks"],
])

// Only inspect the active turn. Tool names outside the list may be private.
function activity(messages, turn) {
  let count = 0
  let action
  for (let i = messages.length - 1; i >= 0 && messages[i] !== turn; i--) {
    const message = messages[i]
    if (message.type !== "assistant" || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type !== "tool") continue
      count++
      if (part.state?.status === "running" || part.state?.status === "streaming") {
        action ??= actions.get(part.name) ?? "Using tool"
      }
    }
  }
  return count ? `${action ?? "Working"} · ${count} tool call${count === 1 ? "" : "s"}` : "Working"
}

// Native children can inherit their parent's metadata. Relay roles are independent roots.
export function relayParent(info) {
  const parent = info?.metadata?.relay?.parentSessionID
  if (typeof parent === "string" && parent && !info.parentID && !info.fork && parent !== info.id) return parent
}

function currentTurn(session, id, messages = session.message.list(id), waiting = false) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type === "user" && !session.input.has(id, message.id)) return message
    // A shell result wakes the same prompt, without another user message.
    if (message.type === "synthetic" && message.metadata?.jobID) waiting = true
    if (message.type === "idle" && (!waiting || message.outcome !== "succeeded")) return message
  }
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
export function activeRoles(session, parentID, jobs, previous = []) {
  const rows = []
  for (const info of session.list()) {
    if (relayParent(info) !== parentID) continue
    const running = session.status(info.id) === "running"
    const waiting = !running && jobs?.list(info.id).some(job => job.sessionID === info.id && job.status === "running")
    if (!running && !waiting) continue
    const messages = session.message.list(info.id)
    // OpenCode evicts an idle session's messages even while its job is running.
    // Retain only the last public row, never the role's transcript.
    if (waiting && !messages.length) {
      const row = previous.find(row => row.id === info.id)
      if (row) rows.push({ ...row, activity: "Waiting for background work" })
      continue
    }
    const turn = currentTurn(session, info.id, messages, waiting)
    const relay = turn?.type === "user" && turn.metadata?.relay
    if (!relay) continue
    const stage = stages.get(relay.phase === "review" ? relay.focus : relay.phase)
    if (!stage) continue
    const step = typeof relay.step === "string" && PLAN_ID.test(relay.step) ? relay.step : ""
    const { position, total } = relay
    const prefix = step && Number.isInteger(position) && Number.isInteger(total) &&
      position > 0 && position <= total && total <= 30 ? `${position}/${total}  ` : ""
    const model = info.model?.id
    rows.push({
      id: info.id,
      label: step ? `${prefix}${step} ${stage}` : stage,
      activity: waiting ? "Waiting for background work" : activity(messages, turn),
      model: typeof model === "string" && /^[^\s\p{C}]{1,128}$/u.test(model) ? model : "—",
      start: turn.time?.created ?? info.time.busy ?? info.time.created,
    })
  }
  return rows.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))
}
