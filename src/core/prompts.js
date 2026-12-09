/** Prompt text for every role. Kept host-neutral so a second adapter can reuse it. */

/**
 * @param {unknown} value
 * @returns {string}
 */
function json(value) {
  return JSON.stringify(value, null, 2)
}

/**
 * @param {Array<{ id: string, title: string, scope: string, acceptance: string[] }>} steps
 */
function planSteps(steps) {
  return steps
    .map(
      (step) =>
        `- ${step.id} — ${step.title}\n  scope: ${step.scope}\n  acceptance:\n${step.acceptance
          .map((item) => `    * ${item}`)
          .join("\n")}`,
    )
    .join("\n")
}

/**
 * @param {Array<{ step: string, status: string, tree: string, checks: string, findings: number, fixes: number }>} receipts
 */
function receiptLines(receipts) {
  if (receipts.length === 0) return "(none yet)"
  return receipts
    .map(
      (receipt) =>
        `- ${receipt.step}: ${receipt.status}, tree ${receipt.tree}, checks ${receipt.checks}, findings ${receipt.findings}, fixes ${receipt.fixes}`,
    )
    .join("\n")
}

/**
 * @param {{ task: string, maxSteps: number }} input
 */
export function plannerPrompt({ task, maxSteps }) {
  return `You are the planner in a plan-first code relay. Inspect this repository with read-only tools (read, glob, grep). You cannot edit files and cannot run shell commands.

Task:
${task}

Produce an implementation plan of 1 to ${maxSteps} sequential steps. Constraints:
- Steps run one at a time in a single shared working tree. Each step starts after the previous step passed review, so later steps may rely on earlier changes.
- Each step must be scoped to a small, reviewable change with concrete acceptance criteria that a reviewer can check against the cumulative git diff.
- Do not include setup, cleanup, commit, push or review steps. Do not describe the relay itself.
- Acceptance criteria must be observable in the code or by the configured checks.

Reply with one JSON object and nothing else:
${json({
  steps: [
    {
      id: "S1",
      title: "short imperative title",
      scope: "files and behaviour this step changes",
      acceptance: ["observable condition 1", "observable condition 2"],
    },
  ],
})}`
}

/**
 * @param {{ task: string, step: { id: string, title: string, scope: string, acceptance: string[] }, index: number, total: number }} input
 */
export function workerPrompt({ task, step, index, total }) {
  return `You are the worker for step ${step.id} (${index} of ${total}) in a review relay.

Overall task:
${task}

Your step: ${step.title}
Scope:
${step.scope}

Acceptance criteria for this step:
${step.acceptance.map((item) => `- ${item}`).join("\n")}

Rules:
- Implement only this step in the current working tree. Do not start later steps.
- Do not run git commit, git reset, git checkout, git clean, git stash, or any command that discards or rewrites history. Leave the changes uncommitted.
- Do not create branches or worktrees. Do not edit .gitignore to hide files.
- Do not run any /relay-* command.
- Verify your own work with the project's tests where practical.

Reply with a short summary of the change and where it lives. Do not paste diffs or whole files.`
}

/**
 * @param {{
 *   task: string,
 *   step: { id: string, title: string } | null,
 *   findings: Array<{ id: string, kind: string, summary: string, file?: string, instruction?: string, tail?: string }>,
 *   checks: Array<{ name: string, ok: boolean, tail: string }>,
 * }} input
 */
export function fixerPrompt({ task, step, findings, checks }) {
  const failing = checks.filter((check) => !check.ok)
  return `You are the fixer in a review relay. A fresh reviewer rejected the current candidate.

Overall task:
${task}
${step ? `Current step: ${step.id} — ${step.title}` : "Final candidate."}

Fix ONLY these reported problems. Do not refactor unrelated code and do not add features.

${findings
  .map((finding) => {
    const parts = [`- [${finding.id}] ${finding.summary}`]
    if (finding.file) parts.push(`  file: ${finding.file}`)
    if (finding.instruction) parts.push(`  required change: ${finding.instruction}`)
    if (finding.kind === "check" && finding.tail) parts.push(`  check output tail:\n${indent(finding.tail)}`)
    return parts.join("\n")
  })
  .join("\n")}

${failing.length > 0 ? `Failing checks:\n${failing.map((check) => `- ${check.name}${check.tail ? `\n${indent(check.tail)}` : ""}`).join("\n")}` : "All configured checks passed."}

Rules:
- Change only what is needed to resolve the listed problems.
- Do not commit, reset, checkout, clean, or stash. Do not discard changes.
- Do not run any /relay-* command.
- Re-run the relevant tests yourself when available.

Reply with a short summary of what you changed. Do not paste diffs or whole files.`
}

/**
 * @param {{ task: string, steps: Array<{ id: string, title: string, scope: string, acceptance: string[] }>,
 *   diff: string, truncated: boolean, files: Array<{ status: string, path: string }> }} input
 */
export function reviewerPrompt({ task, steps, diff, truncated, files }) {
  const fileList = files.length
    ? files.map((file) => `${file.status} ${file.path}`).join("\n")
    : "(no files reported)"
  return `You are an independent reviewer. You cannot modify files and cannot run shell commands. Judge only the cumulative diff against the acceptance criteria.

Overall task:
${task}

Plan and acceptance criteria:
${planSteps(steps)}

Changed files:
${fileList}

Cumulative diff from the approved baseline to the current candidate:
\`\`\`diff
${diff || "(empty)"}
\`\`\`

${truncated ? "WARNING: the diff was truncated by the relay. You cannot see the whole change. Report a blocking finding about the truncation; do not approve.\n" : ""}Review rules:
- Any defect, regression, missing requirement, unsafe change, or unverifiable claim is a finding. Do not approve with open findings.
- Findings must be actionable and reference the diff.
- Severity is "blocking", "minor" or "nit". The relay treats every finding as blocking.
- If the diff is complete and satisfies every acceptance criterion, approve with an empty findings list.

Reply with one JSON object and nothing else:
${json({
  verdict: "changes_requested",
  findings: [{ severity: "blocking", file: "path", summary: "what is wrong", instruction: "what to change" }],
})}`
}

/**
 * @param {{ task: string, steps: Array<{ id: string, title: string, scope: string, acceptance: string[] }>,
 *   receipts: Array<{ step: string, status: string, tree: string, checks: string, findings: number, fixes: number }>,
 *   allowedSteps: string[] }} input
 */
export function orchestratorStepPrompt({ task, steps, receipts, allowedSteps }) {
  return `You are the relay orchestrator. You cannot edit files, run commands, or review code. Choose the next plan step to dispatch, or stop and ask a human.

Task:
${task}

Plan:
${planSteps(steps)}

Verified receipts so far:
${receiptLines(receipts)}

Pending step IDs (the only legal choices): ${JSON.stringify(allowedSteps)}

Rules:
- Pick exactly one pending step ID. Prefer the plan order unless a receipt shows a dependency problem.
- Never invent a step or pick a completed one.
- A receipt's \`checks\` field is informational while the plan is still running; every configured check must pass before the final approval.
- Stop only when a human decision is genuinely required (ambiguous task, unsafe change, or a blocker you cannot route).

Reply with one JSON object and nothing else:
${json({ action: "run-step", stepId: allowedSteps[0] ?? "S1" })}
or
${json({ action: "stop", reason: "why a human is needed" })}`
}

/**
 * @param {{ task: string, receipts: Array<{ step: string, status: string, tree: string, checks: string, findings: number, fixes: number }>,
 *   blockers: Array<{ id: string, kind: string, summary: string, file?: string, tail?: string }>,
 *   allowedFindings: string[] }} input
 */
export function orchestratorFixPrompt({ task, receipts, blockers, allowedFindings }) {
  return `You are the relay orchestrator. You cannot edit files, run commands, or review code. Choose which open blockers the fixer must resolve next, or stop and ask a human.

Task:
${task}

Verified receipts so far:
${receiptLines(receipts)}

Open blockers (the only legal choices):
${blockers
  .map((blocker) => {
    const where = blocker.file ? ` (${blocker.file})` : ""
    return `- [${blocker.id}] ${blocker.kind}: ${blocker.summary}${where}`
  })
  .join("\n")}

Rules:
- Select one or more blocker IDs from the open list. Do not invent IDs.
- Prefer the smallest set that makes progress; a later round can handle the rest.
- Stop only when a human decision is genuinely required.

Reply with one JSON object and nothing else:
${json({ action: "fix", findingIds: [allowedFindings[0] ?? "F1"] })}
or
${json({ action: "stop", reason: "why a human is needed" })}`
}

/**
 * @param {string} text
 */
function indent(text) {
  return text
    .trim()
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n")
}
