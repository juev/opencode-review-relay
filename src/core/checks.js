/** Operator-configured checks. Sequential, bounded, never trusted to pass by default. */

import { execFile, spawn as nodeSpawn } from "node:child_process"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { promisify } from "node:util"

const exec = promisify(execFile)

const MAX_CAPTURE = 64 * 1024
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000
const DEFAULT_TAIL_CHARS = 800

/**
 * @typedef {{ name: string, command: string, timeoutMs?: number, kind?:string }} CheckSpec
 * @typedef {{ name: string, ok: boolean, exitCode: number | null, signal: string | null,
 *   durationMs: number, timedOut: boolean, tail: string, spawnError?: string, logPath?:string }} CheckResult
 */

/**
 * @param {{
 *   root: string,
 *   checks: CheckSpec[],
 *   checkLog?: string,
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
    const options = { ...input, spawnImpl }
    results.push(await (input.checkLog ? runLogged(check, options) : runOne(check, options)))
  }
  return results
}

// A stage has a different cwd and fingerprint. Keep the receipt on disk;
// never overwrite the parent's last verified check with a stage result.
async function runLogged(check, options) {
  const env = { ...(options.env ?? process.env) }
  delete env.OPENCODE_SESSION_ID
  const helper = (...args) => exec("node", [options.checkLog, ...args], { cwd: options.root, env, timeout: 30000 })
  const { stdout } = await helper("create", "--", "/bin/sh", "-c", check.command)
  const logPath = stdout.trim()
  const log = await open(logPath, constants.O_RDWR | constants.O_NOFOLLOW)
  try {
    const result = await runOne(check, { ...options, env, fd: log.fd })
    if (!result.ok) {
      const { size } = await log.stat()
      const tail = Buffer.alloc(Math.min(MAX_CAPTURE, size))
      const { bytesRead } = await log.read(tail, 0, tail.length, size - tail.length)
      result.tail = tail.toString("utf8", 0, bytesRead).slice(-(options.maxTailChars ?? DEFAULT_TAIL_CHARS))
    }
    await helper("record", check.kind ?? "check", String(result.exitCode ?? (result.timedOut ? 124 : 1)), logPath)
    return { ...result, logPath }
  } finally {
    await log.close()
  }
}

/**
 * @param {CheckSpec} check
 * @param {{ root: string, timeoutMs?: number, maxTailChars?: number, spawnImpl: typeof nodeSpawn, env?: NodeJS.ProcessEnv, fd?:number }} options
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
        stdio: ["ignore", options.fd ?? "pipe", options.fd ?? "pipe"],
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
