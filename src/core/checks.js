/** Operator-configured checks. Sequential, bounded, never trusted to pass by default. */

import { spawn as nodeSpawn } from "node:child_process"

const MAX_CAPTURE = 64 * 1024
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000
const DEFAULT_TAIL_CHARS = 800

/**
 * @typedef {{ name: string, command: string, timeoutMs?: number }} CheckSpec
 * @typedef {{ name: string, ok: boolean, exitCode: number | null, signal: string | null,
 *   durationMs: number, timedOut: boolean, tail: string, spawnError?: string }} CheckResult
 */

/**
 * @param {{
 *   root: string,
 *   checks: CheckSpec[],
 *   timeoutMs?: number,
 *   maxTailChars?: number,
 *   spawnImpl?: typeof nodeSpawn,
 *   env?: NodeJS.ProcessEnv,
 * }} input
 * @returns {Promise<CheckResult[]>}
 */
export async function runChecks(input) {
  const spawnImpl = input.spawnImpl ?? nodeSpawn
  const results = []
  for (const check of input.checks) {
    results.push(await runOne(check, { ...input, spawnImpl }))
  }
  return results
}

/**
 * @param {CheckSpec} check
 * @param {{ root: string, timeoutMs?: number, maxTailChars?: number, spawnImpl: typeof nodeSpawn, env?: NodeJS.ProcessEnv }} options
 * @returns {Promise<CheckResult>}
 */
function runOne(check, options) {
  const timeoutMs = check.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxTailChars = options.maxTailChars ?? DEFAULT_TAIL_CHARS
  const detached = process.platform !== "win32"
  const started = Date.now()

  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let spawnError
    let captured = ""
    /** @type {import("node:child_process").ChildProcess | undefined} */
    let child

    const finish = (exitCode, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const ok = !timedOut && !spawnError && exitCode === 0
      resolve({
        name: check.name,
        ok,
        exitCode,
        signal: signal ?? null,
        durationMs: Date.now() - started,
        timedOut,
        tail: captured.slice(-maxTailChars),
        ...(spawnError ? { spawnError } : {}),
      })
    }

    const timer = setTimeout(() => {
      timedOut = true
      if (child) {
        try {
          // The command runs in its own process group so a shell wrapper cannot
          // leave grandchildren holding the pipes open.
          if (detached && child.pid) process.kill(-child.pid, "SIGKILL")
          else child.kill("SIGKILL")
        } catch {
          // already gone
        }
      }
      finish(null, "SIGKILL")
    }, timeoutMs)

    try {
      child = options.spawnImpl(check.command, {
        shell: true,
        cwd: options.root,
        env: options.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached,
      })
    } catch (error) {
      spawnError = error instanceof Error ? error.message : String(error)
      finish(null, null)
      return
    }

    const capture = (chunk) => {
      captured = (captured + chunk.toString("utf8")).slice(-MAX_CAPTURE)
    }
    child.stdout?.on("data", capture)
    child.stderr?.on("data", capture)
    child.on("error", (error) => {
      spawnError = error instanceof Error ? error.message : String(error)
      finish(null, null)
    })
    child.on("close", (code, signal) => finish(code, signal))
  })
}
