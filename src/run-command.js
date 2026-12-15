import { createHash } from "node:crypto"
import { Rpc } from "@opencode/plugin/rpc"
import { parseNativePlan, planHash } from "./core/plan.js"

export const relayRpc = Rpc.define({
  id: "review-relay",
  methods: {
    run: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          messageID: { type: "string" },
          planHash: { type: "string" },
          textHash: { type: "string" },
        },
        required: ["sessionID", "messageID", "planHash", "textHash"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { error: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  events: {},
})

export function proposalText(message) {
  if (message?.type !== "assistant" || message.agent !== "plan" || message.finish === "tool-calls") return null
  const text = (Array.isArray(message.content) ? message.content : [])
    .filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text)
    .join("\n")
    .trim()
  return /```relay-plan[ \t]*\r?\n/.test(text) ? text : null
}

const digest = text => createHash("sha256").update(text).digest("hex")
const latestAnswer = messages => messages.findLast(m => m.type === "assistant" || m.type === "user" || m.type === "agent-switched")

export function planStatus(info, status, messages) {
  if (info?.agent !== "plan" || info.parentID || info.fork || info.revert || info.metadata?.relay?.parentSessionID) return
  const answer = latestAnswer(messages)
  if (answer?.error || !proposalText(answer)) return
  if (status === "running") return "Формирую план Relay…"
  if (status !== "idle") return
  try {
    runRequest(info.id, messages)
    return "План готов · /relay-run"
  } catch {
    // Incomplete, malformed or only partially loaded proposals cannot be approved.
  }
}

// Pin what the user saw, before any network round trip. Never fetch a newer
// answer to fill in a missing part of the terminal's transcript.
export function runRequest(sessionID, messages) {
  const answer = latestAnswer(messages)
  const text = proposalText(answer)
  if (!text || !answer.id || answer.finish !== "stop" || answer.error || !Number.isFinite(answer.time?.completed)) {
    throw new Error("Ask Plan for a final relay-plan and wait for the answer to finish.")
  }
  const task = messages.findLast(m => m.type === "user")?.text?.trim()
  if (!task) throw new Error("Load the user request for this plan before running Relay.")
  const plan = parseNativePlan(text, { task, maxSteps: 30 })
  return { sessionID, messageID: answer.id, planHash: planHash(plan), textHash: digest(text) }
}

export function matchesCommand(request, selected, ordered) {
  const latest = ordered.findLast(m => m.type === "user" || m.type === "assistant")
  return selected && latest?.id === selected.messageID && request.messageID === selected.messageID &&
    request.planHash === selected.planHash && request.textHash === digest(selected.text)
}
