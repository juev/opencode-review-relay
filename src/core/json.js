/** Stable JSON helpers shared by the host-neutral core. */

/**
 * Deterministic JSON: object keys sorted, `undefined` members dropped.
 * Used to hash plans and to compare stored bytes with the approved plan.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null) return "null"
  const type = typeof value
  if (type === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonicalJson: non-finite number")
    return JSON.stringify(value)
  }
  if (type === "string" || type === "boolean") return JSON.stringify(value)
  if (type !== "object") throw new TypeError(`canonicalJson: unsupported ${type}`)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const record = /** @type {Record<string, unknown>} */ (value)
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`
}

/**
 * Pull one JSON object out of model output. Tries a fenced block first, then
 * the whole text, then the outermost braces.
 * @param {unknown} text
 * @returns {unknown}
 */
export function extractJson(text) {
  if (typeof text !== "string") throw new SyntaxError("expected text")
  const trimmed = text.trim()
  if (!trimmed) throw new SyntaxError("empty output")

  const fenced = []
  const re = /```(?:json)?\s*([\s\S]*?)```/gi
  for (let match = re.exec(trimmed); match; match = re.exec(trimmed)) {
    fenced.push(match[1])
  }
  const candidates = [...fenced, trimmed]
  const first = trimmed.indexOf("{")
  const last = trimmed.lastIndexOf("}")
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1))

  let lastError
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === "object") return parsed
    } catch (error) {
      lastError = error
    }
  }
  throw new SyntaxError(`no JSON object in output${lastError ? `: ${lastError.message}` : ""}`)
}

/**
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
export function requireText(value, max) {
  if (typeof value !== "string") throw new TypeError("expected string")
  const text = value.trim()
  if (!text) throw new TypeError("expected non-empty string")
  if (text.length > max) throw new TypeError(`string longer than ${max} characters`)
  return text
}
