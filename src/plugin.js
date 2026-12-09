/**
 * Command glue: `/relay-plan` captures an approved plan, `/relay-run` executes
 * it. The parent session only ever receives short synthetic receipts.
 */

import { createOpencodeHost } from "./adapter/opencode.js"
import { parseConfig } from "./config.js"
import { headInfo, inspectBaseline, resolveRepoRoot } from "./core/git.js"
import { parsePlan, pendingRecord, planHash, verifyPending } from "./core/plan.js"
import { runRelay } from "./core/relay.js"
import { RelayError, RelayStop } from "./errors.js"

export const PLUGIN_ID = "review-relay"
export const PENDING_PREFIX = "relay.pending.v1:"
const STORAGE_LIMIT = 1500
const active = new Set()

/** @param {string} sessionID */
function pendingKey(sessionID) {
  return `${PENDING_PREFIX}${sessionID}`
}

/**
 * @param {unknown} text
 * @param {string} name
 * @returns {string}
 */
export function commandArgs(text, name) {
  const value = String(text ?? "").trim()
  if (!value) return ""
  const pattern = new RegExp(`^/?${name}(?:\\s+|$)`, "i")
  return value.replace(pattern, "").trim()
}

/**
 * @param {any} ctx
 * @param {string} sessionID
 * @param {string} text
 */
async function notify(ctx, sessionID, text) {
  const body = text.length > STORAGE_LIMIT ? `${text.slice(0, STORAGE_LIMIT)}…` : text
  try {
    await ctx.session.synthetic({ sessionID, text: body, description: "review relay", resume: true })
  } catch (error) {
    console.warn(`relay: could not post status to the parent session: ${error?.message ?? error}`)
  }
}

/**
 * @param {import("./core/plan.js").Plan} plan
 * @param {{ commit: string, tree: string }} baseline
 * @param {string} hash
 */
export function planMessage(plan, baseline, hash) {
  const lines = plan.steps.map((step) => {
    const scope = typeof step.scope === "string" ? ` — ${step.scope.length > 100 ? `${step.scope.slice(0, 100)}…` : step.scope}` : ""
    return `${step.id} — ${step.title}${scope}`
  })
  return [
    `relay: plan ready — ${plan.steps.length} step(s), baseline ${baseline.commit.slice(0, 12)} (tree ${baseline.tree.slice(0, 12)})`,
    `plan hash ${hash.slice(0, 12)}`,
    `Run /relay-run ${hash.slice(0, 12)} to approve this exact plan.`,
    "Acceptance criteria and the full plan JSON are in the planner session.",
    ...lines,
  ].join("\n")
}

/**
 * @param {any} ctx
 * @param {any} config
 * @param {any} invocation
 */
async function handlePlan(ctx, config, invocation) {
  const sessionID = invocation.sessionID
  const task = commandArgs(invocation.prompt?.text, "relay-plan")
  if (!task) {
    await notify(ctx, sessionID, "relay: /relay-plan needs a task description")
    return
  }

  const repoRoot = await resolveRepoRoot(ctx.location.directory)
  const baseline = await headInfo(repoRoot)
  const current = await inspectBaseline(repoRoot, baseline.tree)
  if (!current.ok) {
    await notify(
      ctx,
      sessionID,
      [
        "relay: refusing to plan — the working tree is not clean at HEAD.",
        "Commit or stash your changes first; the relay must bind an exact baseline.",
        summarizeStatus(current.status),
      ].join("\n"),
    )
    return
  }

  await notify(ctx, sessionID, "relay: planning with the read-only planner…")
  const host = createOpencodeHost({ ctx, config, parentSessionID: sessionID, repoRoot })
  const plannerText = await host.plan({ task })

  let plan
  try {
    plan = parsePlan(plannerText, { task, maxSteps: config.maxSteps })
  } catch (error) {
    throw new RelayError("malformed_plan", `planner output rejected: ${error.message}`)
  }

  const record = pendingRecord(plan, baseline, repoRoot, Date.now())
  record.sessionID = sessionID
  await ctx.storage.set(pendingKey(sessionID), record)
  await notify(ctx, sessionID, planMessage(plan, baseline, record.planHash))
}

/**
 * @param {any} ctx
 * @param {any} config
 * @param {any} invocation
 */
async function handleRun(ctx, config, invocation) {
  const sessionID = invocation.sessionID
  const approval = commandArgs(invocation.prompt?.text, "relay-run")
  const repoRoot = await resolveRepoRoot(ctx.location.directory)
  if (active.has(repoRoot)) {
    await notify(ctx, sessionID, "relay: a run is already active in this working tree")
    return
  }

  active.add(repoRoot)
  try {
    const stored = await ctx.storage.get(pendingKey(sessionID))
    if (!stored) {
      await notify(ctx, sessionID, "relay: no approved plan in this session; run /relay-plan <task> first")
      return
    }

    const repoRoot = await resolveRepoRoot(ctx.location.directory)

    let pending
    try {
      pending = verifyPending(stored, { sessionID, directory: repoRoot })
    } catch (error) {
      await notify(ctx, sessionID, `relay: plan binding failed (${error.message}); run /relay-plan again`)
      return
    }

    if (approval !== stored.planHash.slice(0, 12)) {
      await notify(ctx, sessionID, "relay: plan approval did not match; use /relay-run <plan hash> from the current plan receipt")
      return
    }
    const current = await headInfo(repoRoot)
    if (current.commit !== pending.baseline.commit) {
      await notify(
        ctx,
        sessionID,
        `relay: baseline changed — HEAD is ${current.commit.slice(0, 12)} but the approved plan is bound to ${pending.baseline.commit.slice(0, 12)}; run /relay-plan again`,
      )
      return
    }
    const state = await inspectBaseline(repoRoot, pending.baseline.tree)
    if (!state.ok) {
      await notify(
        ctx,
        sessionID,
        [
          "relay: refusing to start — the working tree no longer matches the approved baseline.",
          "Commit, stash, or revert your changes and run /relay-plan again.",
          summarizeStatus(state.status),
        ].join("\n"),
      )
      return
    }

    if (planHash(pending.plan) !== stored.planHash) {
      await notify(ctx, sessionID, "relay: plan hash mismatch; run /relay-plan again")
      return
    }

    // The approved plan is single use: remove it before the first dispatch so a
    // second invocation cannot replay it.
    await ctx.storage.remove(pendingKey(sessionID))
    await notify(
      ctx,
      sessionID,
      `relay: run started — ${pending.plan.steps.length} step(s), baseline tree ${pending.baseline.tree.slice(0, 12)}`,
    )
    const host = createOpencodeHost({ ctx, config, parentSessionID: sessionID, repoRoot })
    const result = await runRelay({
      plan: pending.plan,
      baseline: pending.baseline,
      config: {
        maxFixRounds: config.maxFixRounds,
        maxDiffBytes: config.maxDiffBytes,
        fixer: Boolean(config.fixer),
      },
      env: host.env,
      ports: {
        decide: host.decide,
        work: host.work,
        review: host.review,
        note: host.notify,
      },
    })
    await notify(
      ctx,
      sessionID,
      [
        `relay: approved — ${result.steps.length} step(s), ${result.fixRounds} fix round(s)`,
        `candidate tree ${result.candidateTree.slice(0, 12)}; checks passed; reviewer approved with no findings.`,
        "Changes are uncommitted in your working tree. The relay never commits.",
      ].join("\n"),
    )
  } finally {
    active.delete(repoRoot)
  }
}

/**
 * @param {string} status
 */
function summarizeStatus(status) {
  const lines = status
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 8)
  if (lines.length === 0) return "working tree is clean"
  const more = status.split("\n").filter((line) => line.trim()).length - lines.length
  return [...lines.map((line) => `  ${line}`), ...(more > 0 ? [`  … ${more} more`] : [])].join("\n")
}

/** @param {unknown} error */
function errorLine(error) {
  if (error instanceof RelayError) return `relay: failed (${error.code}) — ${error.message}`
  if (error instanceof Error) return `relay: failed — ${error.message}`
  return `relay: failed — ${String(error)}`
}

export const definition = {
  id: PLUGIN_ID,
  async setup(ctx) {
    let config = null
    let configError = null
    try {
      config = parseConfig(ctx.options)
    } catch (error) {
      configError = error
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "relay-plan",
        description: "Explore read-only and draft a step plan; nothing is executed until /relay-run",
        execute: async (invocation) => {
          if (configError) {
            await notify(ctx, invocation.sessionID, errorLine(configError))
            return
          }
          try {
            await handlePlan(ctx, config, invocation)
          } catch (error) {
            console.error("relay: plan failed", error)
            await notify(ctx, invocation.sessionID, errorLine(error))
          }
        },
      })
      editor.add({
        name: "relay-run",
        description: "Approve the pending plan in this session and run the guarded relay",
        execute: async (invocation) => {
          if (configError) {
            await notify(ctx, invocation.sessionID, errorLine(configError))
            return
          }
          try {
            await handleRun(ctx, config, invocation)
          } catch (error) {
            if (error instanceof RelayStop) {
              await notify(ctx, invocation.sessionID, `relay: stopped — ${error.reason}`)
            } else {
              console.error("relay: run failed", error)
              await notify(ctx, invocation.sessionID, errorLine(error))
            }
          }
        },
      })
    })
  },
}
