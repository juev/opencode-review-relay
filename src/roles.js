import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { relative, resolve } from "node:path"
import { Parser } from "commonmark"
import { filePath } from "./git.js"

export const skills = {}
for (const name of ["relay-grill-me", "relay-orchestrator", "relay-code-review"]) {
  const path = fileURLToPath(new URL(`./skills/${name}/SKILL.md`, import.meta.url))
  const [, description, content] = readFileSync(path, "utf8").match(/^---\nname: .+\ndescription: (.+)\n---\n+([\s\S]*)$/)
  skills[name] = { id: name, name, description, path, content, autoinvoke: false }
}

const descriptions = {
  worker: "Implement an approved RFC step within its assigned files.",
  fixer: "Repair a reviewed RFC step within its assigned files.",
  reviewer: "Review an RFC diff independently. Only proven S1/S2 defects block approval.",
}
const writer = `Work only on the assigned step and Write paths in this shared checkout.
Preserve other edits. If a check compares against the index, use relay_git stage
with exact assigned files, then rerun the check. Use unstage only for Relay's
entries. Report staged paths. Never write Git via shell, commit or publish.
Study the relevant code, callers and tests in focused ranges. Run assigned
checks where permitted. Fix your own errors within scope and rerun affected checks. Keep check
output to failures and summaries. Wait for your background work. Briefly report
changed paths, commands with cwd and results, skipped checks, risks and
blockers. Ask the orchestrator for any additional paths you need.`
const fixer = `${writer}
Address every assigned blocker and failed check within scope. For each, verify
the reported scenario and a neighboring case that could fail for the same reason.
Report the evidence per item. Leave non-blocking observations alone. If a fix
needs a different design or wider scope, report the unresolved blocker and why.`

const writers = new Set(["relay-worker", "relay-fixer", "relay-worker-strong", "relay-fixer-strong"])
export const isWriterRole = agent => writers.has(agent)

function assignmentStep(input) {
  return /^(S[1-9]\d*|Final):/i.exec(input.description)?.[1].toLowerCase()
}

function writeFiles(input) {
  const files = new Set()
  for (const match of input.prompt.matchAll(/^Write: (.+)$/gm)) files.add(filePath(match[1].trim()))
  return files
}

function sameFiles(files, expected) {
  return Array.isArray(expected) && expected.length === files.size &&
    new Set(expected).size === expected.length &&
    expected.every(file => typeof file === "string" && files.has(file))
}

export function sameModel(actual, expected) {
  return actual?.id === expected?.id && actual?.providerID === expected?.providerID && actual?.variant === expected?.variant
}

function timestamp(value) {
  return value instanceof Date ? value.toISOString()
    : typeof value === "number" || typeof value === "string" ? value : undefined
}

export function timeSnapshot(time) {
  if (!time || typeof time !== "object") return
  const updated = timestamp(time.updated)
  if (updated === undefined || updated === "") return
  const snapshot = { updated }
  for (const key of ["busy", "idle"]) {
    const value = timestamp(time[key])
    if (value !== undefined) snapshot[key] = value
  }
  return snapshot
}

export function sameTime(actual, expected) {
  if (!expected || typeof expected !== "object") return false
  const current = timeSnapshot(actual)
  if (!current || current.updated !== expected.updated) return false
  return ["busy", "idle"].every(key => (current[key] ?? null) === (expected[key] ?? null))
}

function profileModel(config, agent) {
  return config.profiles[agent.replace(/^relay-/, "")]?.model
}

function resumeRecord(run, step, failure) {
  const meta = failure?.resume
  if (!meta || typeof meta !== "object" || typeof meta.sessionID !== "string" || !meta.sessionID ||
      meta.runID !== run.id || meta.edition !== (run.edition ?? 1) ||
      meta.parentID !== run.sessionID || meta.step !== step || meta.agent !== failure.agent ||
      !isWriterRole(meta.agent) || !Array.isArray(meta.files) || meta.files.length !== failure.files?.length ||
      !sameFiles(new Set(meta.files), failure.files) ||
      typeof meta.model?.id !== "string" || typeof meta.model?.providerID !== "string" ||
      !timeSnapshot(meta.time)) return
  return meta
}

// Return trusted reload metadata only for the exact assignment it was saved
// for. The caller separately verifies the native child session and idle state.
export function resumeTarget(run, input, config) {
  if (!input.sessionID) return
  if (input.model || !isWriterRole(input.agent)) {
    throw new Error("Use a fresh Relay subagent without overriding its model")
  }
  if (!run.git || run.busy) throw new Error("Wait for relay_git start to complete")
  const step = assignmentStep(input)
  if (!step) throw new Error("Begin the description with S1:, S2:, … or Final:")
  const files = writeFiles(input)
  if (!files.size) throw new Error("Include a Write: path line per file")
  const meta = resumeRecord(run, step, run.failures?.[step])
  const model = profileModel(config, input.agent)
  if (!meta || meta.sessionID !== input.sessionID || meta.agent !== input.agent ||
      !sameFiles(files, meta.files) || (model && !sameModel(meta.model, model))) {
    throw new Error(`${step.toUpperCase()}: recorded subagent session is not authorized for this assignment. Retry with a fresh Relay subagent.`)
  }
  return meta
}

export function resumableSessions(run) {
  const entries = []
  for (const [step, failure] of Object.entries(run.failures ?? {})) {
    const meta = resumeRecord(run, step, failure)
    if (!meta) continue
    entries.push({ step, agent: meta.agent, model: meta.model, files: meta.files, sessionID: meta.sessionID })
  }
  return entries
}

export function registerRoles(editor, profiles) {
  for (const [name, profile] of Object.entries(profiles)) {
    const id = `relay-${name}`
    const role = name.replace(/-strong$/, "")
    const base = editor.get(profile.base)
    if (!base || editor.get(id)) throw new Error(`Cannot register ${id} from ${profile.base}`)
    const reviewer = role === "reviewer"
    const denied = ["subagent", "question", "cd", "external_directory", "artifact_publish"]
    if (reviewer) denied.push("relay_git", "edit", "shell", "bash", "execute", "webfetch", "websearch")
    editor.update(id, agent => {
      agent.mode = "subagent"
      agent.hidden = false
      agent.description = descriptions[role] + (name !== role ? " Use only for an approved strong assignment." : "")
      agent.model = profile.model ?? base.model
      const instructions = reviewer ? skills["relay-code-review"].content : role === "fixer" ? fixer : writer
      agent.system = [base.system, descriptions[role], instructions]
        .filter(Boolean).join("\n\n")
      agent.permissions = [...base.permissions, ...denied.map(action => ({ action, resource: "*", effect: "deny" }))]
    })
  }
}

// Only literal metadata in the visible step block can authorize a stronger model.
export function workerRouting(plan, profiles) {
  const lines = plan.split(/\r\n?|\n/)
  const modes = {}
  const steps = new Set()
  let inPlan = false
  let step
  for (let node = new Parser().parse(plan).firstChild; node; node = node.next) {
    if (node.type === "heading") {
      const line = lines[node.sourcepos[0][0] - 1]
      if (node.level <= 2) inPlan = /^## Execution plan\s*$/.test(line)
      step = inPlan && node.level === 3 ? /^### (S[1-9]\d*)\. /.exec(line)?.[1].toLowerCase() : undefined
      if (step) {
        if (steps.has(step)) throw new Error(`Duplicate RFC step: ${step.toUpperCase()}`)
        steps.add(step)
      }
    }
    if (step && node.type === "paragraph") {
      for (let field = node.firstChild; field; field = field.next) {
        if (field.type !== "strong" || field.firstChild?.type !== "text" ||
            field.firstChild.literal !== "Worker model:" || field.firstChild.next ||
            (field.prev && !["softbreak", "linebreak"].includes(field.prev.type))) continue
        const value = field.next
        const mode = value?.type === "text" && /^ (strong|allow-escalation)[ \t]*$/.exec(value.literal)?.[1]
        const extra = value?.next && !["softbreak", "linebreak"].includes(value.next.type)
        if (!mode || extra || modes[step]) throw new Error(`${step.toUpperCase()}: invalid or duplicate Worker model`)
        modes[step] = mode
      }
    }
  }
  if (!Object.keys(modes).length) return { modes }
  return { modes, profile: strongProfile(profiles) }
}

export function strongProfile(profiles) {
  const worker = profiles["worker-strong"]
  if (!worker) throw new Error("The approved RFC requires roles.workerStrong")
  return JSON.stringify([worker, Boolean(profiles["fixer-strong"])])
}

function checkWriterModel(run, input, step, config, role) {
  const mode = run.routing?.modes[step]
  // Keep historical escalation metadata, but apply it only while the current
  // approved step still allows escalation.
  const upgraded = mode === "allow-escalation" && Boolean(run.escalations?.[step])
  const strong = input.agent === `${role}-strong`
  const hasStrongRole = role === "relay-worker" || Boolean(config.profiles["fixer-strong"])
  if (strong && !config.profiles["worker-strong"]) throw new Error("Strong assignments require roles.workerStrong")
  const reasons = strong ? [...input.prompt.matchAll(/^Escalation:[ \t]*(.*)$/gm)] : []
  if (reasons.length) {
    const reason = reasons[0][1].trim()
    if (reasons.length !== 1 || !reason || upgraded || mode !== "allow-escalation" ||
        !hasStrongRole || ![...run.owners.values()].includes(step) || run.failures?.[step]) {
      throw new Error(`${step.toUpperCase()}: escalation is not available for this assignment`)
    }
    return reason
  }
  const expectedStrong = hasStrongRole && (mode === "strong" || upgraded)
  if (strong && !expectedStrong && mode === "allow-escalation" && hasStrongRole) {
    throw new Error(`${step.toUpperCase()}: include an Escalation: reason to upgrade from ${role}`)
  }
  if (strong !== expectedStrong) {
    throw new Error(`${step.toUpperCase()}: use ${role}${expectedStrong ? "-strong" : ""} for the approved model`)
  }
}

export function reserve(run, input, config, resume) {
  if (!run.git || run.busy) throw new Error("Wait for relay_git start to complete")
  if (input.model || (!isWriterRole(input.agent) && input.agent !== "relay-reviewer")) {
    throw new Error("Use a fresh Relay subagent without overriding its model")
  }
  if (input.sessionID && input.agent === "relay-reviewer") {
    throw new Error("Use a fresh Relay subagent for reviews")
  }
  if (input.sessionID && !resume) {
    throw new Error("Recorded subagent session is not authorized. Retry with a fresh Relay subagent.")
  }
  const step = assignmentStep(input)
  if (!step) throw new Error("Begin the description with S1:, S2:, … or Final:")
  const skipped = run.skipped instanceof Set ? run.skipped : new Set(run.skipped ?? [])
  if (skipped.has(step)) throw new Error(`${step.toUpperCase()}: skipped in the approved RFC`)
  const reviewer = input.agent === "relay-reviewer"
  if (run.active.size >= config.maxParallel) throw new Error("Wait for a free subagent slot")
  if (reviewer) {
    if (run.active.size || !run.review) throw new Error("Prepare a diff with relay_git review first")
    if (run.review.step !== step) throw new Error(`Use ${run.review.step}: for this review`)
    run.review.inspected = false
  }
  let files = new Set()
  let reused
  if (!reviewer) {
    const role = input.agent.replace(/-strong$/, "")
    const escalation = checkWriterModel(run, input, step, config, role)
    files = writeFiles(input)
    if (!files.size) throw new Error("Include a Write: path line per file")
    const failed = run.failures?.[step]
    if (input.sessionID) {
      if (!resume || resumeTarget(run, input, config) !== resume) {
        throw new Error(`${step.toUpperCase()}: recorded subagent session is not authorized for this assignment. Retry with a fresh Relay subagent.`)
      }
      reused = resume
    }
    for (const job of run.active) {
      if (job.review || job.step === step) throw new Error("Wait for the current step or review")
    }
    const assigned = new Map([...run.owners.keys()].map(path => [run.git.key(path), path]))
    for (const file of files) {
      run.git.available(file)
      const owner = run.owners.get(file)
      if (owner && owner !== step) throw new Error(`Concurrent write to ${file}; commit ${owner} first`)
      const key = run.git.key(file)
      if (assigned.has(key) && assigned.get(key) !== file) throw new Error(`Ambiguous path: ${file}`)
      assigned.set(key, file)
    }
    const fixes = run.attempts.get(step)
    if (failed?.agent === input.agent && sameFiles(files, failed.files)) {
      // An interrupted assignment hasn't completed a repair round.
      delete run.failures[step]
    } else if (fixes !== undefined || role === "relay-fixer") {
      const extra = Number(run.extras?.[step] ?? 0)
      const limit = config.maxFixRounds + extra
      if (!Number.isSafeInteger(extra) || extra < 0 || !Number.isSafeInteger(limit)) {
        throw new Error(`Invalid approved repair budget for ${step}`)
      }
      if ((fixes ?? 0) >= limit) {
        throw Object.assign(new Error(`Repair limit reached for ${step}. Inspect the remaining issues.`), { code: "REPAIR_LIMIT" })
      }
      run.attempts.set(step, (fixes ?? 0) + 1)
    } else run.attempts.set(step, 0)
    if (escalation) run.escalations[step] = escalation
    for (const file of files) run.owners.set(file, step)
    run.review = undefined
  }
  const job = { step, agent: input.agent, files, review: reviewer ? run.review : undefined, resume: reused }
  run.active.add(job)
  return job
}

export function guardWrite(job, event, directory, root) {
  let paths
  if (event.tool === "patch") {
    paths = [...event.input.patchText.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to):[ \t]*(.+)$/gm)]
      .map(match => match[1].trim())
  } else if (["write", "edit"].includes(event.tool)) paths = [event.input.path]
  else return
  if (!paths.length) throw new Error("Missing file path")
  for (const path of paths) {
    const file = relative(root, resolve(directory, path))
    if (!job.files.has(file)) throw new Error("Write outside the files assigned to this subagent")
    job.run.git.available(file)
  }
}
