/** Reviewer result protocol: an approval is only meaningful without findings. */

import { extractJson } from "./json.js"

export const VERDICTS = ["approve", "changes_requested"]
export const SEVERITIES = ["blocking", "minor", "nit"]
export const MAX_FINDINGS = 20

/**
 * @typedef {{ id: string, severity: string, summary: string, file?: string, instruction?: string }} Finding
 * @typedef {{ verdict: "approve" | "changes_requested", findings: Finding[] }} Review
 */

/**
 * @param {unknown} text
 * @returns {Review}
 */
export function parseReview(text) {
  let raw
  try {
    raw = extractJson(text)
  } catch (error) {
    throw new TypeError(`reviewer did not return JSON: ${error.message}`)
  }
  return validateReview(raw)
}

/**
 * @param {unknown} raw
 * @returns {Review}
 */
export function validateReview(raw) {
  const value = /** @type {Record<string, unknown>} */ (raw)
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("review must be a JSON object")
  }
  if (typeof value.verdict !== "string" || !VERDICTS.includes(value.verdict)) {
    throw new TypeError(`unknown review verdict ${JSON.stringify(value.verdict)}`)
  }
  const rawFindings = value.findings === undefined ? [] : value.findings
  if (!Array.isArray(rawFindings)) throw new TypeError("review.findings must be an array")
  if (rawFindings.length > MAX_FINDINGS) throw new TypeError(`review has more than ${MAX_FINDINGS} findings`)

  const findings = rawFindings.map((item, index) => {
    const finding = /** @type {Record<string, unknown>} */ (item)
    if (!finding || typeof finding !== "object" || Array.isArray(finding)) {
      throw new TypeError(`finding ${index + 1} must be an object`)
    }
    if (typeof finding.summary !== "string" || !finding.summary.trim()) {
      throw new TypeError(`finding ${index + 1} needs a summary`)
    }
    if (finding.summary.length > 2000) throw new TypeError(`finding ${index + 1} summary is too long`)
    const severity = finding.severity === undefined ? "blocking" : finding.severity
    if (typeof severity !== "string" || !SEVERITIES.includes(severity)) {
      throw new TypeError(`finding ${index + 1} has an unknown severity`)
    }
    const file = typeof finding.file === "string" ? finding.file.slice(0, 500) : undefined
    const instruction =
      typeof finding.instruction === "string" ? finding.instruction.slice(0, 2000) : undefined
    return { id: `F${index + 1}`, severity, summary: finding.summary.trim(), file, instruction }
  })

  if (value.verdict === "approve" && findings.length > 0) {
    throw new TypeError("reviewer approved while reporting findings")
  }
  if (value.verdict === "changes_requested" && findings.length === 0) {
    throw new TypeError("reviewer requested changes without findings")
  }
  return { verdict: value.verdict, findings }
}
