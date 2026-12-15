/** Plugin options validation. Invalid options never start a planning or run session. */

import { RelayError } from "./errors.js"

const ROLES = ["worker", "reviewer"]
const OPTIONAL_ROLES = ["fixer"]

/**
 * @typedef {{ provider: string, model: string, agent?: string }} RoleModel
 * @typedef {{ worker: RoleModel, reviewer: RoleModel,
 *   fixer: RoleModel, checks: Check[] | "auto", approval: "command" | "form",
 *   stepChecks: Check[], prepare: Check[], generate: Check[], checkLog?: string,
 *   maxFixRounds: number, maxDiffBytes: number, maxSteps: number, maxParallel: number, sessionTimeoutMs: number, keepSessions: boolean }} RelayConfig
 * @typedef {{name:string, command:string, timeoutMs?:number, kind?:string}} Check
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
  for (const role of ROLES) parsedRoles[role] = parseRole(role, roles[role])
  for (const role of OPTIONAL_ROLES) {
    if (roles[role] !== undefined && roles[role] !== null) parsedRoles[role] = parseRole(role, roles[role])
  }

  // Fresh fixes inherit the worker profile unless explicitly overridden.
  const fixer = parsedRoles.fixer ?? parsedRoles.worker

  const checks = raw.checks === "auto" ? "auto" : parseChecks(raw.checks)
  const checkLog = raw.checkLog === undefined ? undefined : text(raw.checkLog, "checkLog", 4096)
  if (checkLog && !checkLog.startsWith("/")) throw invalid("checkLog must be an absolute path")

  return {
    approval: raw.approval === undefined ? "command" : choice(raw.approval, "approval", ["command", "form"]),
    worker: parsedRoles.worker,
    reviewer: parsedRoles.reviewer,
    fixer,
    checkLog,
    prepare: raw.prepare === undefined ? [] : parseChecks(raw.prepare),
    generate: raw.generate === undefined ? [] : parseChecks(raw.generate),
    stepChecks: raw.stepChecks === undefined ? [] : parseChecks(raw.stepChecks),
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
 * @returns {RoleModel}
 */
function parseRole(role, value) {
  if (value === undefined || value === null) {
    throw invalid(`roles.${role} is required with { provider, model }`)
  }
  if (typeof value !== "object" || Array.isArray(value)) throw invalid(`roles.${role} must be an object`)
  const record = /** @type {Record<string, unknown>} */ (value)
  const provider = text(record.provider, `roles.${role}.provider`, 120)
  const model = text(record.model, `roles.${role}.model`, 200)
  if (record.agent === undefined) return { provider, model }
  return { provider, model, agent: text(record.agent, `${role}.agent`, 128) }
}

function choice(value, name, choices) {
  if (!choices.includes(value)) throw invalid(`${name} must be one of ${choices.join(", ")}`)
  return value
}

/**
 * @param {unknown} value
 * @returns {Check[]}
 */
function parseChecks(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid("expected a non-empty array of commands (only options.checks also accepts \"auto\")")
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
    /** @type {Check} */
    const check = { name, command }
    if (record.kind !== undefined) check.kind = choice(record.kind, "check kind", ["test", "lint", "build", "check"])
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
