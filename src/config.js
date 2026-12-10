/** Plugin options validation. Invalid options never start a planning or run session. */

import { RelayError } from "./errors.js"

const ROLES = ["orchestrator", "worker", "reviewer"]
const OPTIONAL_ROLES = ["fixer"]

/**
 * @typedef {{ provider: string, model: string }} RoleModel
 * @typedef {{ orchestrator: RoleModel, worker: RoleModel, reviewer: RoleModel,
 *   fixer: RoleModel, checks: Array<{ name: string, command: string, timeoutMs?: number }>,
 *   maxFixRounds: number, maxDiffBytes: number, maxSteps: number, maxParallel: number, sessionTimeoutMs: number, keepSessions: boolean }} RelayConfig
 */

/**
 * @param {unknown} options
 * @returns {RelayConfig}
 */
export function parseConfig(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw invalid("options must be an object (configure the plugin with the object form in opencode.jsonc)")
  }
  const raw = /** @type {Record<string, unknown>} */ (options)
  const rolesRaw = raw.roles
  if (!rolesRaw || typeof rolesRaw !== "object" || Array.isArray(rolesRaw)) {
    throw invalid("options.roles is required")
  }
  const roles = /** @type {Record<string, unknown>} */ (rolesRaw)

  /** @type {Record<string, RoleModel>} */
  const parsedRoles = {}
  for (const role of ROLES) parsedRoles[role] = parseRole(role, roles[role], true)
  for (const role of OPTIONAL_ROLES) {
    if (roles[role] !== undefined && roles[role] !== null) parsedRoles[role] = parseRole(role, roles[role], true)
  }

  // Independence comes from a separate role and a fresh session, not from a
  // different model. The fixer falls back to the worker model when omitted.
  const fixer = parsedRoles.fixer ?? parsedRoles.worker

  const checks = parseChecks(raw.checks)

  return {
    orchestrator: parsedRoles.orchestrator,
    worker: parsedRoles.worker,
    reviewer: parsedRoles.reviewer,
    fixer,
    checks,
    maxFixRounds: intOption(raw.maxFixRounds, "maxFixRounds", 3, 0, 10),
    maxDiffBytes: intOption(raw.maxDiffBytes, "maxDiffBytes", 120_000, 4_000, 2_000_000),
    maxSteps: intOption(raw.maxSteps, "maxSteps", 12, 1, 30),
    maxParallel: intOption(raw.maxParallel, "maxParallel", 2, 1, 4),
    sessionTimeoutMs: intOption(raw.sessionTimeoutMs, "sessionTimeoutMs", 30 * 60 * 1000, 60_000, 2 * 60 * 60 * 1000),
    keepSessions: raw.keepSessions === undefined ? true : raw.keepSessions === true,
  }
}

/**
 * @param {string} role
 * @param {unknown} value
 * @param {boolean} required
 * @returns {RoleModel}
 */
function parseRole(role, value, required) {
  if (value === undefined || value === null) {
    if (required) throw invalid(`roles.${role} is required with { provider, model }`)
    throw invalid(`roles.${role} is invalid`)
  }
  if (typeof value !== "object" || Array.isArray(value)) throw invalid(`roles.${role} must be an object`)
  const record = /** @type {Record<string, unknown>} */ (value)
  const provider = text(record.provider, `roles.${role}.provider`, 120)
  const model = text(record.model, `roles.${role}.model`, 200)
  return { provider, model }
}

/**
 * @param {unknown} value
 * @returns {Array<{ name: string, command: string, timeoutMs?: number }>}
 */
function parseChecks(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid("options.checks must be a non-empty array; approval requires at least one operator-configured check")
  }
  if (value.length > 20) throw invalid("options.checks has more than 20 entries")
  const seen = new Set()
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw invalid(`checks[${index}] must be an object`)
    }
    const record = /** @type {Record<string, unknown>} */ (item)
    const name = text(record.name, `checks[${index}].name`, 80)
    if (seen.has(name)) throw invalid(`duplicate check name ${JSON.stringify(name)}`)
    seen.add(name)
    const command = text(record.command, `checks[${index}].command`, 2000)
    /** @type {{ name: string, command: string, timeoutMs?: number }} */
    const check = { name, command }
    if (record.timeoutMs !== undefined) {
      check.timeoutMs = intOption(record.timeoutMs, `checks[${index}].timeoutMs`, 15 * 60 * 1000, 1000, 60 * 60 * 1000)
    }
    return check
  })
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function intOption(value, name, fallback, min, max) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {number} max
 */
function text(value, name, max) {
  if (typeof value !== "string" || !value.trim()) throw invalid(`${name} must be a non-empty string`)
  if (value.length > max) throw invalid(`${name} is longer than ${max} characters`)
  return value.trim()
}

/**
 * @param {string} message
 */
function invalid(message) {
  return new RelayError("invalid_config", message)
}
