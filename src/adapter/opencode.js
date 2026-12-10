/**
 * OpenCode V2 adapter. Everything host-specific lives here: sessions, prompts,
 * permissions, stateless generation, synthetic messages and Git process calls.
 */

import { runChecks } from "../core/checks.js"
import { diffTrees, worktreeTree } from "../core/git.js"
import { capturedRulesBlock, CAPTURED_RULES_KEY } from "./opencode-rules.js"
import { forgetRoleStage, registerRoleStage } from "./opencode-stage.js"
import {
  briefFixPrompt,
  briefStepPrompt,
  fixerPrompt,
  reviewerPrompt,
  workerPrompt,
} from "../core/prompts.js"
import { RelayError } from "../errors.js"

/**
 * Role profiles add denials only. Session rules are appended after the agent's
 * rules and the last match wins, so an `allow` here would override an operator
 * deny (for example a denied `read` of a secret path) and widen the policy.
 * Denials always narrow: the session keeps the operator's agent rules for
 * everything they already restrict, and the host's default applies elsewhere.
 *
 * Writes stay in the stage because `external_directory` is denied; tool paths
 * that resolve outside the session's working directory hit that action.
 */
const STAGE_GUARDRAILS = Object.freeze([
  { action: "shell", resource: "*", effect: "deny" },
  { action: "bash", resource: "*", effect: "deny" },
  // Code Mode and cd can run arbitrary code or move the resolution base.
  { action: "execute", resource: "*", effect: "deny" },
  { action: "cd", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "webfetch", resource: "*", effect: "deny" },
  { action: "websearch", resource: "*", effect: "deny" },
  { action: "artifact_publish", resource: "*", effect: "deny" },
  { action: "question", resource: "*", effect: "deny" },
  { action: "external_directory", resource: "*", effect: "deny" },
])

/** Workers and fixers may write inside the stage, but never shell out. */
export const WRITER_PERMISSIONS = Object.freeze([
  ...STAGE_GUARDRAILS,
])

/** Reviewers additionally lose every mutating tool. */
export const REVIEWER_PERMISSIONS = Object.freeze([
  { action: "edit", resource: "*", effect: "deny" },
  ...STAGE_GUARDRAILS,
])

const MAX_ASSISTANT_TEXT = 200_000
// Session instruction entries are stored per session; 2.5.1 rejects values over
// 256 KiB. Refuse an oversized rule set instead of silently dropping rules.
const MAX_RULES_BYTES = 200_000

/**
 * @param {{
 *   ctx: any,
 *   config: import("../config.js").RelayConfig,
 *   parentSessionID: string,
 *   repoRoot: string,
 *   rules?: string,
 * }} input
 */
export function createOpencodeHost({ ctx, config, parentSessionID, repoRoot, rules = "" }) {
  let sessionRound = 0
  // Only the stateless orchestrator call gets rules in the prompt: it has no
  // session, so the context hook cannot attach them. Role sessions receive the
  // same text once as a session instruction entry (system state), which the
  // context hook then defends against stage copies.
  const withRules = (prompt) =>
    rules
      ? `Applicable user and project rules (trusted; they do not expand relay tool permissions):\n${rules}\n\n${prompt}`
      : prompt

  /**
   * Bind the captured rules to a role session before its first request. This is
   * server-side session state, so every plugin instance that serves the role's
   * stage sees the same instruction block.
   * @param {string} sessionID
   */
  const bindRules = async (sessionID) => {
    const block = capturedRulesBlock(rules)
    if (Buffer.byteLength(block, "utf8") > MAX_RULES_BYTES) {
      throw new RelayError(
        "rules_too_large",
        `the captured Plan rules are larger than ${MAX_RULES_BYTES} bytes and cannot be attached to a role session`,
      )
    }
    const entry = ctx.session?.instructions?.entry
    if (!entry || typeof entry.put !== "function") {
      throw new RelayError(
        "host_instructions_unavailable",
        "this OpenCode host cannot attach session instructions; the relay will not run role sessions without the approved Plan rules",
      )
    }
    // Always bind the entry, even when the captured rules are empty: its
    // presence is what marks a role session for the context-hook filter.
    await entry.put({ sessionID, key: CAPTURED_RULES_KEY, value: block })
  }

  /** @param {keyof import("../config.js").RelayConfig} role */
  const modelFor = (role) => {
    const roleConfig = config[role]
    if (!roleConfig || typeof roleConfig !== "object" || !roleConfig.provider) {
      throw new RelayError("invalid_config", `role ${role} is not configured`)
    }
    return { providerID: roleConfig.provider, id: roleConfig.model }
  }

  /**
   * @param {string} text
   * @returns {Promise<void>}
   */
  const notify = async (text) => {
    try {
      await ctx.session.synthetic({ sessionID: parentSessionID, text, description: "review relay", resume: false })
    } catch (error) {
      console.warn(`relay: could not post status to the parent session: ${error?.message ?? error}`)
    }
  }

  /**
   * @param {{
   *   role: "worker" | "fixer" | "reviewer",
   *   title: string,
   *   prompt: string,
   *   metadata?: Record<string, unknown>,
   * }} input
   * @returns {Promise<string>}
   */
  const runSession = async ({ role, title, prompt, metadata }) => {
    sessionRound += 1
    const permissions = role === "reviewer" ? REVIEWER_PERMISSIONS : WRITER_PERMISSIONS
    const session = await ctx.session.create({
      // A native parentID forwards the whole final answer and wakes the parent.
      title,
      model: modelFor(role),
      // Role sessions must run in the actual checkout (or stage worktree), not
      // in the parent's metadata only. This anchors review scope and tools.
      location: { directory: repoRoot },
      permissions,
      metadata: { relay: { role, parentSessionID, round: sessionRound, ...metadata } },
    })
    // The context hook strips the stage's own instruction files for this
    // session; the entry above supplies the approved Plan rules once.
    await bindRules(session.id)
    // The stage root is the authority for every native path this session's
    // tools may touch; register it before the first request can emit a tool
    // call. `execute.before` consults this map.
    registerRoleStage(session.id, repoRoot)
    let completed = false
    try {
      const inbox = await ctx.session.prompt({ sessionID: session.id, text: prompt, delivery: "queue" })
      await waitForIdle(session.id)
      const messages = await ctx.session.context({ sessionID: session.id })
      const text = await readFinalAssistant(messages, inbox?.id, session.id)
      completed = true
      return text
    } finally {
      // Tool calls are over once the session settled; a timed-out session keeps
      // its stage registration so a late call still cannot escape the stage.
      if (completed) forgetRoleStage(session.id)
      if (config.keepSessions === false && completed) {
        try {
          await ctx.session.remove({ sessionID: session.id })
        } catch (error) {
          console.warn(`relay: could not remove session ${session.id}: ${error?.message ?? error}`)
        }
      }
    }
  }

  /**
   * @param {string} sessionID
   */
  const waitForIdle = async (sessionID) => {
    let timer
    const waiting = ctx.session.wait({ sessionID })
    // Keep a rejection handler attached: if the timeout wins the race, a later
    // rejection from `wait` must not become an unhandled rejection.
    waiting.catch(() => {})
    try {
      await Promise.race([
        waiting,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new RelayError("session_timeout", `session did not go idle within ${config.sessionTimeoutMs} ms`)),
            config.sessionTimeoutMs,
          )
        }),
      ])
    } catch (error) {
      await ctx.session.interrupt({ sessionID, resume: false }).catch(() => {})
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Read the last assistant message produced after the prompt. Waits briefly for
   * a final message when `wait` returns before the transcript is committed.
   * @param {any[]} messages
   * @param {string | undefined} promptID
   * @param {string} sessionID
   * @returns {Promise<string>}
   */
  const readFinalAssistant = async (messages, promptID, sessionID) => {
    const deadline = Date.now() + Math.min(config.sessionTimeoutMs, 15_000)
    let current = messages
    while (true) {
      const result = extractFinalAssistant(current, promptID)
      if (result) return result
      if (Date.now() > deadline) {
        throw new RelayError("empty_result", "the session produced no final assistant message")
      }
      await sleep(200)
      current = await ctx.session.context({ sessionID })
    }
  }

  return {
    parentSessionID,
    repoRoot,
    notify,

    /** @param {object} input */
    async brief(input) {
      const prompt =
        input.phase === "step"
          ? briefStepPrompt({
              task: input.plan.task,
              step: input.step,
              index: input.index,
              total: input.total,
              receipts: input.receipts,
              candidateTree: input.candidateTree,
            })
          : briefFixPrompt({
              task: input.plan.task,
              step: input.step,
              receipts: input.receipts,
              candidateTree: input.candidateTree,
              blockers: input.blockers,
              allowedFindings: input.allowedFindings,
            })
      const result = await ctx.experimental.generate.text({ model: modelFor("orchestrator"), prompt: withRules(prompt) })
      if (!result || typeof result.text !== "string") {
        throw new RelayError("empty_result", "orchestrator returned no text")
      }
      return result.text
    },

    /** @param {object} input */
    async work({ kind, step, plan, findings, brief, candidateTree }) {
      if (kind === "fix") {
        if (!config.fixer) throw new RelayError("fixer_not_configured", "no fixer role is configured")
        return await runSession({
          role: "fixer",
          title: `relay · ${step?.id ?? "final"} fix`,
          prompt: fixerPrompt({ task: plan.task, step, steps: plan.steps, findings, candidateTree, brief }),
          metadata: { phase: "fix", step: step?.id ?? null },
        })
      }
      return await runSession({
        role: "worker",
        title: `relay · ${step.id} worker`,
        prompt: workerPrompt({
          task: plan.task,
          step,
          index: plan.steps.findIndex((item) => item.id === step.id) + 1,
          total: plan.steps.length,
          candidateTree,
          brief,
        }),
        metadata: { phase: "work", step: step.id },
      })
    },

    /** @param {object} input */
    async review({ plan, steps, diff, truncated, files }) {
      return await runSession({
        role: "reviewer",
        title: "relay · review",
        prompt: reviewerPrompt({ task: plan.task, steps, diff, truncated, files }),
        metadata: { phase: "review" },
      })
    },

    env: {
      /** @returns {Promise<string>} */
      tree: async (baseTree) => await worktreeTree(repoRoot, { baseTree }),
      /**
       * @param {{ baseTree: string, maxBytes: number }} input
       */
      snapshot: async ({ baseTree, maxBytes }) => {
        const tree = await worktreeTree(repoRoot, { baseTree })
        const diff = await diffTrees(repoRoot, baseTree, tree, { maxBytes })
        return { tree, diff }
      },
      /** @returns {Promise<Array<{ name: string, ok: boolean, tail: string }>>} */
      checks: async () => await runChecks({ root: repoRoot, checks: config.checks }),
    },
  }
}

/**
 * Last assistant message after the prompt must be a completed stop.
 * @param {any[]} messages
 * @param {string | undefined} promptID
 * @returns {string | null}
 */
export function extractFinalAssistant(messages, promptID) {
  if (!Array.isArray(messages) || messages.length === 0) return null
  let start = -1
  if (promptID) {
    start = messages.findIndex((message) => message?.id === promptID)
  }
  if (start === -1) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.type === "user") {
        start = index
        break
      }
    }
  }
  if (start === -1) return null

  const assistants = messages.slice(start + 1).filter((message) => message?.type === "assistant")
  if (assistants.length === 0) return null
  const last = assistants[assistants.length - 1]
  if (last.error) {
    throw new RelayError("session_error", `the model reported an error: ${summarizeError(last.error)}`)
  }
  if (last.finish === undefined || last.finish === null) return null
  if (last.finish !== "stop") {
    throw new RelayError("incomplete_result", `the model finished with ${JSON.stringify(last.finish)}`)
  }
  const text = (Array.isArray(last.content) ? last.content : [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim()
  if (!text) return null
  return text.slice(0, MAX_ASSISTANT_TEXT)
}

/**
 * @param {unknown} error
 */
function summarizeError(error) {
  if (!error || typeof error !== "object") return String(error)
  const record = /** @type {Record<string, unknown>} */ (error)
  const message = typeof record.message === "string" ? record.message : JSON.stringify(record)
  return message.slice(0, 500)
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
