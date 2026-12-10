/**
 * Structured guidance brief authored by the tool-free orchestrator model.
 *
 * The brief is advisory: the approved step scope and acceptance criteria come
 * from the plugin's plan and are never taken from the model. Validation is
 * strict and unknown fields fail closed, so a brief cannot smuggle in a new
 * scope, acceptance list, verdict or gate bypass.
 */

import { extractJson, requireText } from "./json.js"

export const BRIEF_ACTIONS = ["proceed", "stop"]
export const MAX_OBJECTIVE_CHARS = 600
export const MAX_APPROACH_ITEMS = 6
export const MAX_APPROACH_CHARS = 500
export const MAX_GUARDRAIL_ITEMS = 8
export const MAX_GUARDRAIL_CHARS = 300
export const MAX_VERIFICATION_ITEMS = 8
export const MAX_VERIFICATION_CHARS = 300
export const MAX_STOP_REASON_CHARS = 500

const PROCEED_KEYS = ["action", "objective", "approach", "guardrails", "verification"]
const FIX_KEYS = [...PROCEED_KEYS, "findingIds"]
const STOP_KEYS = ["action", "reason"]

/**
 * @typedef {{
 *   action: "proceed",
 *   objective: string,
 *   approach: string[],
 *   guardrails: string[],
 *   verification: string[],
 *   findingIds?: string[],
 * }} ProceedBrief
 * @typedef {{ action: "stop", reason: string }} StopBrief
 * @typedef {ProceedBrief | StopBrief} Brief
 */

/**
 * @param {unknown} text
 * @param {{ phase: "step" | "fix", allowedFindings?: string[] }} options
 * @returns {Brief}
 */
export function parseBrief(text, options) {
  let raw
  try {
    raw = extractJson(text)
  } catch (error) {
    throw new TypeError(`brief author did not return JSON: ${error.message}`)
  }
  return validateBrief(raw, options)
}

/**
 * @param {unknown} raw
 * @param {{ phase: "step" | "fix", allowedFindings?: string[] }} options
 * @returns {Brief}
 */
export function validateBrief(raw, options) {
  const { phase } = options
  if (phase !== "step" && phase !== "fix") throw new TypeError("brief phase must be step or fix")

  const value = /** @type {Record<string, unknown>} */ (raw)
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("brief must be a JSON object")
  }
  if (typeof value.action !== "string" || !BRIEF_ACTIONS.includes(value.action)) {
    throw new TypeError(`unknown brief action ${JSON.stringify(value.action)}`)
  }

  if (value.action === "stop") {
    rejectUnknownKeys(value, STOP_KEYS)
    return { action: "stop", reason: requireText(value.reason, MAX_STOP_REASON_CHARS) }
  }

  const allowedFindings = options.allowedFindings ?? []
  if (phase === "fix" && allowedFindings.length === 0) {
    throw new TypeError("a fix brief is not allowed without open blockers")
  }
  rejectUnknownKeys(value, phase === "fix" ? FIX_KEYS : PROCEED_KEYS)

  const objective = requireText(value.objective, MAX_OBJECTIVE_CHARS)
  const approach = textList(value.approach, {
    field: "approach",
    min: 1,
    max: MAX_APPROACH_ITEMS,
    itemMax: MAX_APPROACH_CHARS,
  })
  const guardrails = textList(value.guardrails, {
    field: "guardrails",
    min: 1,
    max: MAX_GUARDRAIL_ITEMS,
    itemMax: MAX_GUARDRAIL_CHARS,
  })
  const verification = textList(value.verification, {
    field: "verification",
    min: 1,
    max: MAX_VERIFICATION_ITEMS,
    itemMax: MAX_VERIFICATION_CHARS,
  })

  /** @type {ProceedBrief} */
  const brief = { action: "proceed", objective, approach, guardrails, verification }

  if (phase === "fix") {
    brief.findingIds = findingIds(value.findingIds, allowedFindings)
  }
  return brief
}

/**
 * Reject any field the protocol does not define. This is what prevents a model
 * from supplying its own `scope`, `acceptance`, `steps`, `verdict` or similar.
 * @param {Record<string, unknown>} value
 * @param {string[]} allowed
 */
function rejectUnknownKeys(value, allowed) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError(`brief field ${JSON.stringify(key)} is not allowed`)
  }
}

/**
 * @param {unknown} value
 * @param {{ field: string, min: number, max: number, itemMax: number }} options
 * @returns {string[]}
 */
function textList(value, { field, min, max, itemMax }) {
  if (value === undefined || value === null) {
    if (min === 0) return []
    throw new TypeError(`brief.${field} is required`)
  }
  const items = Array.isArray(value) ? value : [value]
  if (items.length < min) throw new TypeError(`brief.${field} needs at least ${min} item(s)`)
  if (items.length > max) throw new TypeError(`brief.${field} has more than ${max} items`)
  return items.map((item, index) => requireText(item, itemMax))
}

/**
 * @param {unknown} value
 * @param {string[]} allowedFindings
 * @returns {string[]}
 */
function findingIds(value, allowedFindings) {
  // Omitting the subset means "all open blockers"; an explicit subset lets the
  // brief author bound the repair without escaping the verified blocker list.
  if (value === undefined) return [...allowedFindings]
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError("brief.findingIds must be a non-empty array when present")
  }
  const ids = [...new Set(value)]
  if (ids.length > allowedFindings.length) {
    throw new TypeError("brief.findingIds has more entries than open blockers")
  }
  for (const id of ids) {
    if (typeof id !== "string" || !allowedFindings.includes(id)) {
      throw new TypeError(`brief.findingIds contains ${JSON.stringify(id)}, which is not an open blocker`)
    }
  }
  return ids
}
