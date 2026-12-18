import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { relative, resolve } from "node:path"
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

export function registerRoles(editor, profiles) {
  for (const [role, profile] of Object.entries(profiles)) {
    const id = `relay-${role}`
    const base = editor.get(profile.base)
    if (!base || editor.get(id)) throw new Error(`Cannot register ${id} from ${profile.base}`)
    const reviewer = role === "reviewer"
    const denied = ["subagent", "question", "cd", "external_directory", "artifact_publish"]
    if (reviewer) denied.push("relay_git", "edit", "shell", "bash", "execute", "webfetch", "websearch")
    editor.update(id, agent => {
      agent.mode = "subagent"
      agent.hidden = false
      agent.description = descriptions[role]
      agent.model = profile.model ?? base.model
      const instructions = reviewer ? skills["relay-code-review"].content : role === "fixer" ? fixer : writer
      agent.system = [base.system, descriptions[role], instructions]
        .filter(Boolean).join("\n\n")
      agent.permissions = [...base.permissions, ...denied.map(action => ({ action, resource: "*", effect: "deny" }))]
    })
  }
}

export function reserve(run, input, config) {
  if (!run.git || run.busy) throw new Error("Wait for relay_git start to complete")
  if (input.sessionID || input.model || !["relay-worker", "relay-fixer", "relay-reviewer"].includes(input.agent)) {
    throw new Error("Use a fresh Relay subagent without overriding its model")
  }
  const step = /^(S[1-9]\d*|Final):/i.exec(input.description)?.[1].toLowerCase()
  if (!step) throw new Error("Begin the description with S1:, S2:, … or Final:")
  const reviewer = input.agent === "relay-reviewer"
  if (run.active.size >= config.maxParallel) throw new Error("Wait for a free subagent slot")
  if (reviewer) {
    if (run.active.size || !run.review) throw new Error("Prepare a diff with relay_git review first")
    if (run.review.step !== step) throw new Error(`Use ${run.review.step}: for this review`)
    run.review.inspected = false
  }
  const files = new Set()
  if (!reviewer) {
    for (const match of input.prompt.matchAll(/^Write: (.+)$/gm)) {
      const file = filePath(match[1].trim())
      files.add(file)
    }
    if (!files.size) throw new Error("Include a Write: path line per file")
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
    const failed = run.failures?.[step]
    if (failed?.agent === input.agent && failed.files.length === files.size &&
        failed.files.every(file => files.has(file))) {
      // An interrupted assignment hasn't completed a repair round.
      delete run.failures[step]
    } else if (fixes !== undefined || input.agent === "relay-fixer") {
      if ((fixes ?? 0) >= config.maxFixRounds) {
        throw Object.assign(new Error(`Repair limit reached for ${step}. Inspect the remaining issues.`), { code: "REPAIR_LIMIT" })
      }
      run.attempts.set(step, (fixes ?? 0) + 1)
    } else run.attempts.set(step, 0)
    for (const file of files) run.owners.set(file, step)
    run.review = undefined
  }
  const job = { step, agent: input.agent, files, review: reviewer ? run.review : undefined }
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
