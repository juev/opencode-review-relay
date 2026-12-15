/** Plan format: the only artifact that can start a run. */

import { createHash } from "node:crypto"
import { canonicalJson, extractJson, requireText } from "./json.js"

export const PLAN_FORMAT = "relay.plan.v1"
export const PLAN_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/
export const MAX_TASK_CHARS = 8000
export const MAX_SCOPE_CHARS = 4000
export const MAX_TITLE_CHARS = 200
export const MAX_ACCEPTANCE_CHARS = 500

/** @typedef {{ id: string, title: string, scope: string, acceptance: string[], dependsOn: string[], context?: string }} PlanStep */
/** @typedef {{ format: string, task: string, steps: PlanStep[] }} Plan */

/**
 * Hash covers exactly what a run binds: task and step contract.
 * @param {Plan} plan
 * @returns {string} hex sha256
 */
export function planHash(plan) {
  const material = {
    format: PLAN_FORMAT,
    task: plan.task,
    steps: plan.steps.map((step) => ({
      id: step.id,
      title: step.title,
      scope: step.scope,
      acceptance: step.acceptance,
      dependsOn: step.dependsOn,
      ...(step.context !== undefined && { context: step.context }),
    })),
  }
  return createHash("sha256").update(canonicalJson(material)).digest("hex")
}

/**
 * @param {unknown} value
 * @param {{ task: string, maxSteps?: number }} options
 * @returns {Plan}
 */
export function validatePlan(value, { task, maxSteps = 12 }) {
  const record = /** @type {Record<string, unknown>} */ (value)
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError("plan must be a JSON object")
  }
  if (!Array.isArray(record.steps)) throw new TypeError("plan.steps must be an array")
  if (record.steps.length < 1) throw new TypeError("plan needs at least one step")
  if (record.steps.length > maxSteps) throw new TypeError(`plan has more than ${maxSteps} steps`)

  const boundTask = requireText(task, MAX_TASK_CHARS)
  const seen = new Set()
  const steps = record.steps.map((raw, index) => {
    const step = /** @type {Record<string, unknown>} */ (raw)
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      throw new TypeError(`step ${index + 1} must be an object`)
    }
    const id = requireText(step.id, 32)
    if (!PLAN_ID.test(id)) throw new TypeError(`step ${index + 1} has an invalid id`)
    if (seen.has(id)) throw new TypeError(`duplicate step id ${id}`)
    // Omitted dependencies serialize the step; only explicit independence enables parallel work.
    const dependsOn = step.dependsOn === undefined ? [...seen].slice(-1) : step.dependsOn
    if (!Array.isArray(dependsOn) || new Set(dependsOn).size !== dependsOn.length ||
        dependsOn.some((dependency) => typeof dependency !== "string" || !seen.has(dependency))) {
      throw new TypeError(`step ${id} dependsOn must contain only distinct earlier step IDs`)
    }
    seen.add(id)
    const title = requireText(step.title, MAX_TITLE_CHARS)
    const scope = requireText(step.scope, MAX_SCOPE_CHARS)
    if (step.acceptance === undefined || step.acceptance === null) {
      throw new TypeError(`step ${id} needs acceptance criteria`)
    }
    const rawAcceptance = Array.isArray(step.acceptance) ? step.acceptance : [step.acceptance]
    if (rawAcceptance.length > 10) throw new TypeError(`step ${id} has more than 10 acceptance items`)
    const acceptance = rawAcceptance.map((item) => requireText(item, MAX_ACCEPTANCE_CHARS))
    if (acceptance.length === 0) throw new TypeError(`step ${id} needs acceptance criteria`)
    const context = step.context === undefined ? {} : { context: requireText(step.context, 800) }
    return { id, title, scope, acceptance, dependsOn, ...context }
  })

  return { format: PLAN_FORMAT, task: boundTask, steps }
}

/**
 * Parse planner output. The user's task, not the planner's echo, is bound.
 * @param {unknown} text
 * @param {{ task: string, maxSteps?: number }} options
 * @returns {Plan}
 */
export function parsePlan(text, options) {
  let raw
  try {
    raw = extractJson(text)
  } catch (error) {
    throw new TypeError(`planner did not return JSON: ${error.message}`)
  }
  return validatePlan(raw, options)
}

export function nativePlanInstructions(maxSteps) {
  return `Plan normally and keep the discussion read-only. Do not invite the user to run the plan or print launch instructions. The terminal shows /relay-run when Plan is idle. Switching to Build manually does not start Relay. When presenting a complete plan ready for the user to execute, include the following exact fenced format at the very end of your response (no other relay-plan fence). Use 1–${maxSteps} ordered steps, concrete scope and observable acceptance criteria. List earlier step IDs in dependsOn. Use [] only for independently writable steps; if unsure, depend on the preceding step. Optionally add a context string per step (up to 800 characters) for verified symbols, contracts or invariants. Omit logs and code dumps. Do not include commit, push, publish or other external side effects as steps. Do not output the block when still asking the user questions.\n\n\`\`\`relay-plan\n{"steps":[{"id":"S1","title":"…","scope":"…","acceptance":["…"],"dependsOn":[]}]}\n\`\`\``
}

export function parseNativePlan(text, options) {
  if (typeof text !== "string" || (text.match(/^```relay-plan\s*$/gm) ?? []).length !== 1) {
    throw new TypeError("the selected Plan response has no unique complete relay plan")
  }
  const match = /^```relay-plan[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*(?![\s\S])/m.exec(text.trim())
  if (!match || match.index + match[0].length !== text.trim().length) {
    throw new TypeError("the relay-plan block must be the final part of the Plan response")
  }
  return validatePlan(JSON.parse(match[1]), options)
}

/**
 * Record stored between /relay-plan and /relay-run.
 * @param {Plan} plan
 * @param {{ commit: string, tree: string, branch: string }} baseline
 * @param {string} directory
 * @param {number} now
 */
export function pendingRecord(plan, baseline, directory, now) {
  return {
    format: "relay.pending.v1",
    plan,
    planHash: planHash(plan),
    canonicalPlan: canonicalJson(plan),
    baseline,
    directory,
    createdAt: now,
  }
}

/**
 * Verify a stored pending record still describes the exact approved plan.
 * @param {unknown} record
 * @param {{ sessionID: string, directory: string }} expected
 * @returns {{ plan: Plan, baseline: { commit: string, tree: string, branch: string } }}
 */
export function verifyPending(record, expected) {
  const value = /** @type {Record<string, any>} */ (record)
  if (!value || typeof value !== "object") throw new TypeError("pending record is not an object")
  if (value.format !== "relay.pending.v1") throw new TypeError("pending record has an unknown format")
  if (typeof value.canonicalPlan !== "string" || typeof value.planHash !== "string") {
    throw new TypeError("pending record is incomplete")
  }
  if (value.plan?.format !== PLAN_FORMAT) throw new TypeError("pending plan has an unknown format")
  if (canonicalJson(value.plan) !== value.canonicalPlan) {
    throw new TypeError("pending plan bytes changed since approval")
  }
  if (planHash(value.plan) !== value.planHash) {
    throw new TypeError("pending plan hash does not match its contents")
  }
  if (typeof value.directory !== "string" || value.directory !== expected.directory) {
    throw new TypeError("pending plan belongs to another directory")
  }
  if (!value.baseline || typeof value.baseline.commit !== "string" || typeof value.baseline.tree !== "string") {
    throw new TypeError("pending plan has no baseline")
  }
  // `sessionID` is enforced by the storage key; keep the field sanity check local.
  if (expected.sessionID && value.sessionID !== undefined && value.sessionID !== expected.sessionID) {
    throw new TypeError("pending plan belongs to another session")
  }
  return { plan: value.plan, baseline: value.baseline }
}
