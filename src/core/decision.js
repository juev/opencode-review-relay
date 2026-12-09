/** Orchestrator decision protocol: compact, ID-bound, no free-form control. */

import { extractJson } from "./json.js"

export const DECISION_ACTIONS = ["run-step", "fix", "stop"]

/**
 * @typedef {{ action: "run-step", stepId: string, reason?: string }
 *   | { action: "fix", findingIds: string[], reason?: string }
 *   | { action: "stop", reason?: string }} Decision
 */

/**
 * @param {unknown} text
 * @param {{ phase: "step" | "fix", allowedSteps?: string[], allowedFindings?: string[] }} options
 * @returns {Decision}
 */
export function parseDecision(text, options) {
  const { phase } = options
  if (phase !== "step" && phase !== "fix") throw new TypeError("decision phase must be step or fix")
  let raw
  try {
    raw = extractJson(text)
  } catch (error) {
    throw new TypeError(`orchestrator did not return JSON: ${error.message}`)
  }
  return validateDecision(raw, options)
}

/**
 * @param {unknown} raw
 * @param {{ phase: "step" | "fix", allowedSteps?: string[], allowedFindings?: string[] }} options
 * @returns {Decision}
 */
export function validateDecision(raw, options) {
  const value = /** @type {Record<string, unknown>} */ (raw)
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("decision must be a JSON object")
  }
  if (typeof value.action !== "string" || !DECISION_ACTIONS.includes(value.action)) {
    throw new TypeError(`unknown decision action ${JSON.stringify(value.action)}`)
  }
  const reason = typeof value.reason === "string" ? value.reason.slice(0, 500) : undefined

  if (value.action === "stop") return { action: "stop", reason }

  if (options.phase === "step") {
    if (value.action !== "run-step") throw new TypeError(`action ${value.action} is not valid while choosing a step`)
    const allowed = options.allowedSteps ?? []
    if (typeof value.stepId !== "string") throw new TypeError("run-step needs stepId")
    if (!allowed.includes(value.stepId)) {
      throw new TypeError(`step ${JSON.stringify(value.stepId)} is not pending or not in the plan`)
    }
    return { action: "run-step", stepId: value.stepId, reason }
  }

  if (value.action !== "fix") throw new TypeError(`action ${value.action} is not valid while repairing`)
  const allowed = options.allowedFindings ?? []
  if (allowed.length === 0) throw new TypeError("no blockers are open, a fix decision is not allowed")
  if (!Array.isArray(value.findingIds) || value.findingIds.length === 0) {
    throw new TypeError("fix needs a non-empty findingIds array")
  }
  const findingIds = [...new Set(value.findingIds)]
  for (const id of findingIds) {
    if (typeof id !== "string" || !allowed.includes(id)) {
      throw new TypeError(`id ${JSON.stringify(id)} is not an open blocker`)
    }
  }
  return { action: "fix", findingIds, reason }
}
