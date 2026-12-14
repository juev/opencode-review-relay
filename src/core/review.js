/**
 * Reviewer result protocol.
 *
 * Legacy blocking/minor labels remain valid. Contradictory reviews fail closed:
 * - `approve` may carry advisories but never a blocking finding;
 * - `changes_requested` must carry at least one blocking finding.
 */

import { extractJson } from "./json.js"

export const VERDICTS = ["approve", "changes_requested"]
const BLOCKING = ["blocking", "blocker", "critical", "high"]
export const ADVISORY_SEVERITIES = ["medium", "low", "minor", "nit"]
export const SEVERITIES = [...BLOCKING, ...ADVISORY_SEVERITIES]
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
    // Missing severity stays conservative: a finding must be explicitly marked
    // advisory to avoid holding the candidate.
    const severity = finding.severity === undefined ? "blocking" : finding.severity
    if (typeof severity !== "string" || !SEVERITIES.includes(severity)) {
      throw new TypeError(`finding ${index + 1} has an unknown severity`)
    }
    const file = typeof finding.file === "string" ? finding.file.slice(0, 500) : undefined
    const instruction =
      typeof finding.instruction === "string" ? finding.instruction.slice(0, 2000) : undefined
    return { id: `F${index + 1}`, severity, summary: finding.summary.trim(), file, instruction }
  })

  const blocking = findings.filter((finding) => BLOCKING.includes(finding.severity))
  if (value.verdict === "approve" && blocking.length > 0) {
    throw new TypeError("reviewer approved with a blocking finding")
  }
  if (value.verdict === "changes_requested" && blocking.length === 0) {
    throw new TypeError("reviewer requested changes without a blocking finding")
  }
  return { verdict: value.verdict, findings }
}

/**
 * @param {Review | null | undefined} review
 * @returns {Finding[]}
 */
export function blockingFindings(review) {
  if (!review) return []
  return review.findings.filter((finding) => BLOCKING.includes(finding.severity))
}

/**
 * @param {Review | null | undefined} review
 * @returns {Finding[]}
 */
export function advisoryFindings(review) {
  if (!review) return []
  return review.findings.filter(({ severity }) => severity !== "nit" && ADVISORY_SEVERITIES.includes(severity))
}

// Validate each verdict before merging so a second reviewer cannot mask an
// invalid approval. A duplicate advisory must never downgrade a blocker.
export function combineReviews(texts) {
  const findings = new Map()
  for (const text of texts) {
    for (const finding of parseReview(text).findings) {
      const key = JSON.stringify([finding.file, finding.summary])
      const prior = findings.get(key)
      if (!prior || SEVERITIES.indexOf(finding.severity) < SEVERITIES.indexOf(prior.severity)) {
        findings.set(key, finding)
      }
    }
  }
  const merged = [...findings.values()].map((finding, i) => ({ ...finding, id: `F${i + 1}` }))
  const blocked = merged.some((finding) => BLOCKING.includes(finding.severity))
  return { verdict: blocked ? "changes_requested" : "approve", findings: merged }
}
