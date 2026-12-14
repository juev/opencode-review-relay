/** Errors that end a relay run without approving it. */

export class RelayError extends Error {
  /**
   * @param {string} code stable machine code, reported to the operator
   * @param {string} message human readable explanation
   * @param {unknown} [detail] optional structured detail (never a full diff or transcript)
   */
  constructor(code, message, detail = undefined) {
    super(message)
    this.name = "RelayError"
    this.code = code
    this.detail = detail
  }
}

/** @param {string} code @param {string} message @param {unknown} [detail] */
export function fail(code, message, detail = undefined) {
  throw new RelayError(code, message, detail)
}
