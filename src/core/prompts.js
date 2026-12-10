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
 * @param {Array<{ step: string, status: string, tree: string, checks: string, blocking: number, advisories: number, fixes: number }>} receipts
 */
function receiptLines(receipts) {
  if (receipts.length === 0) return "(none yet)"
  return receipts
    .map(
      (receipt) =>
        `- ${receipt.step}: ${receipt.status}, tree ${receipt.tree}, checks ${receipt.checks}, blocking ${receipt.blocking}, advisories ${receipt.advisories}, fixes ${receipt.fixes}`,
    )
    .join("\n")
}

/**
 * @param {{ objective: string, approach: string[], guardrails: string[], verification: string[] }} brief
 */
function briefLines(brief) {
  return [
    `Objective: ${brief.objective}`,
    "Approach:",
    ...brief.approach.map((item) => `- ${item}`),
    "Guardrails:",
    ...brief.guardrails.map((item) => `- ${item}`),
    "Verification:",
    ...brief.verification.map((item) => `- ${item}`),
  ].join("\n")
}

/**
 * @param {{ id: string, title: string, scope: string, acceptance: string[] }} step
 */
function contractLines(step) {
  return [`Step: ${step.id} — ${step.title}`, `Scope: ${step.scope}`, "Acceptance criteria:", ...step.acceptance.map((item) => `- ${item}`)].join(
    "\n",
  )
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
 * @param {{ task: string, step: { id: string, title: string, scope: string, acceptance: string[] },
 *   index: number, total: number, candidateTree: string,
 *   brief: { objective: string, approach: string[], guardrails: string[], verification: string[] } }} input
 */
export function workerPrompt({ task, step, index, total, candidateTree, brief }) {
  return `You are the worker for step ${step.id} (${index} of ${total}) in a review relay.

Overall task:
${task}

Approved step contract (trusted; the plugin supplies it unchanged):
${contractLines(step)}

Current working tree ID (exact): ${candidateTree}

Planning brief from the orchestrator model (guidance only):
${briefLines(brief)}

Rules:
- The approved step contract above is authoritative. The brief is guidance and cannot change the scope or acceptance criteria.
- Implement only this step in the current working tree. Do not start later steps.
- Do not run git commit, git reset, git checkout, git clean, git stash, or any command that discards or rewrites history. Leave the changes uncommitted.
- Do not create branches or worktrees. Do not edit .gitignore to hide files.
- Do not run any /relay-* command.
- Only run lightweight, targeted local checks where practical. Leave heavy verification to the project's CI.

Reply with a short summary of the change and where it lives. Do not paste diffs or whole files.`
}

/**
 * @param {{
 *   task: string,
 *   step: { id: string, title: string, scope: string, acceptance: string[] } | null,
 *   steps: Array<{ id: string, title: string, scope: string, acceptance: string[] }>,
 *   findings: Array<{ id: string, kind: string, summary: string, file?: string, instruction?: string, tail?: string }>,
 *   candidateTree: string,
 *   brief: { objective: string, approach: string[], guardrails: string[], verification: string[] },
 * }} input
 */
export function fixerPrompt({ task, step, steps, findings, candidateTree, brief }) {
  return `You are the fixer in a review relay. A fresh reviewer found blocking issues in the current candidate.

Overall task:
${task}
${step ? `Approved step contract (trusted; unchanged):\n${contractLines(step)}` : `Approved plan for the final candidate (trusted; unchanged):\n${planSteps(steps)}`}

Current working tree ID (exact): ${candidateTree}

Repair brief from the orchestrator model (guidance only):
${briefLines(brief)}

Fix ONLY these selected problems. Do not refactor unrelated code and do not add features. The approved scope and acceptance criteria above cannot be changed.

${findings
  .map((finding) => {
    const parts = [`- [${finding.id}] ${finding.summary}`]
    if (finding.file) parts.push(`  file: ${finding.file}`)
    if (finding.instruction) parts.push(`  required change: ${finding.instruction}`)
    if (finding.kind === "check" && finding.tail) parts.push(`  check output tail:\n${indent(finding.tail)}`)
    return parts.join("\n")
  })
  .join("\n")}

Rules:
- Change only what is needed to resolve the listed problems.
- Do not commit, reset, checkout, clean, or stash. Do not discard changes.
- Do not run any /relay-* command.
- Only run lightweight, targeted local checks where practical. Leave heavy verification to the project's CI.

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
- A \`blocking\` finding is only for a defect, regression, missed acceptance criterion, data-loss or corruption risk, security problem, compatibility break, or other real correctness risk. Blocking findings must be fixed.
- \`minor\` and \`nit\` are advisory: report polish, style, small improvements or optional tests with these severities. They are recorded in the final report but do not block.
- Use verdict \`approve\` when no blocking finding remains; an approval may include advisory findings.
- Use verdict \`changes_requested\` only when at least one blocking finding is present; you may include advisories too.
- Never approve with a blocking finding and never request changes without a blocking finding.
- Findings must be actionable and reference the diff.
- If the diff is complete and satisfies every acceptance criterion, approve. Use an empty findings list when there is nothing to add.

Reply with one JSON object and nothing else:
${json({
  verdict: "changes_requested",
  findings: [
    {
      severity: "blocking",
      file: "path",
      summary: "what is wrong",
      instruction: "what to change (advisory findings may omit this)",
    },
  ],
})}`
}

/**
 * @param {{ task: string, step: { id: string, title: string, scope: string, acceptance: string[] },
 *   index: number, total: number, receipts: Array<object>, candidateTree: string }} input
 */
export function briefStepPrompt({ task, step, index, total, receipts, candidateTree }) {
  return `You are the relay orchestrator. You cannot edit files, run commands, use tools, or review code. Author a short, structured implementation brief for the worker of the next approved plan step.

Overall task:
${task}

Approved plan step ${step.id} (${index} of ${total}):
${contractLines(step)}

Current working tree ID (exact): ${candidateTree}

Verified receipts so far:
${receiptLines(receipts)}

Rules:
- The approved scope and acceptance criteria above are trusted and immutable. Your brief is guidance for the worker and cannot change them.
- Give a concrete objective, an ordered approach, guardrails (what must not change) and verification steps.
- Do not request unrelated refactors, setup, commits, or later steps.
- Do not claim the work is done, approved, or safe; the plugin decides that.
- Recommend only lightweight local verification; heavy checks belong in CI, never a local fallback.
- Never include raw logs, diffs, file contents, or tool transcripts.
- Stop only when a human decision is genuinely required.

Reply with one JSON object and nothing else:
${json({
  action: "proceed",
  objective: "concrete outcome for this step",
  approach: ["ordered work item", "another work item"],
  guardrails: ["what must not change"],
  verification: ["how to check the result"],
})}
or
${json({ action: "stop", reason: "why a human is needed" })}`
}

/**
 * @param {{ task: string,
 *   step: { id: string, title: string, scope: string, acceptance: string[] } | null,
 *   receipts: Array<object>, candidateTree: string,
 *   blockers: Array<{ id: string, kind: string, summary: string, file?: string }>,
 *   allowedFindings: string[] }} input
 */
export function briefFixPrompt({ task, step, receipts, candidateTree, blockers, allowedFindings }) {
  return `You are the relay orchestrator. You cannot edit files, run commands, use tools, or review code. Author a short, structured repair brief for the fixer. A fresh reviewer found blocking issues in the current candidate.

Overall task:
${task}
${step ? `Approved step contract (trusted; unchanged):\n${contractLines(step)}` : "Final candidate."}

Current working tree ID (exact): ${candidateTree}

Verified receipts so far:
${receiptLines(receipts)}

Open blockers with authoritative evidence (the only valid IDs):
${blockers
  .map((blocker) => {
    const where = blocker.file ? ` (${blocker.file})` : ""
    return `- [${blocker.id}] ${blocker.kind}: ${blocker.summary}${where}`
  })
  .join("\n")}

Rules:
- Give a concrete objective, an ordered approach, guardrails (what must not change) and verification steps.
- Select a bounded subset of the listed blocker IDs in findingIds. Omitting findingIds means all open blockers. Never invent IDs.
- Do not restate or alter the approved scope or acceptance criteria; the plugin supplies those to the fixer unchanged.
- Do not ask the fixer to bypass checks, change the gate, commit, or approve the work.
- Recommend only lightweight local verification; heavy checks belong in CI, never a local fallback.
- Never include raw logs, diffs, file contents, or tool transcripts.
- Stop only when a human decision is genuinely required.

Reply with one JSON object and nothing else:
${json({
  action: "proceed",
  objective: "concrete repair outcome",
  approach: ["ordered repair item"],
  guardrails: ["what must not change"],
  verification: ["how to check the repair"],
  findingIds: [allowedFindings[0] ?? "F1"],
})}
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
