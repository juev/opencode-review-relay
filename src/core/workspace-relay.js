import { fail } from "../errors.js"
import { runRelay } from "./relay.js"

/** Only an approved combined candidate is allowed to reach the user's files. */
export async function runWorkspaceRelay({ workspace, plan, config, createHost, note = () => {} }) {
  const base = workspace.baseline
  let current = base
  let fixRounds = 0
  const done = new Map()
  const maxParallel = config.maxParallel ?? 2
  const claimFix = () => {
    if (fixRounds >= config.maxFixRounds) return false
    fixRounds += 1
    return true
  }
  const inStage = async (tree, input) => {
    const stage = await workspace.stage(tree)
    let host
    try {
      host = await createHost(stage.root)
      const { baseline: { tree: baselineTree }, checksRequired = true } = input
      const label = input.initialCandidate ? "final" : input.plan.steps[0].id
      const commands = async (specs) => {
        const results = await host.env.checks(specs)
        if (specs && results.length !== specs.length) fail("checks_missing", `${label}: incomplete command results`)
        for (const result of results) {
          if (result.logPath) await note(`relay: ${label} ${result.name}: ${result.ok ? "pass" : "fail"}; log ${result.logPath}`,
            `${label} · Check ${result.ok ? "passed" : "failed"}`)
        }
        return results
      }
      const requireSuccess = async (specs, phase) => {
        const results = await commands(specs)
        const failed = results.find((result) => !result.ok)
        if (failed) fail(`${phase}_failed`, `${label} ${phase}: ${failed.name}`)
      }
      if (config.prepare?.length) await requireSuccess(config.prepare, "prepare")
      return await runRelay({
        ...input,
        config,
        claimFix,
        env: {
          tree: () => stage.tree(),
          snapshot: async () => {
            const candidate = await stage.tree()
            return { tree: candidate, diff: await stage.diff(baselineTree, candidate, config.maxDiffBytes) }
          },
          checks: checksRequired ? () => commands(input.initialCandidate ? config.checks : config.stepChecks) : undefined,
          generate: config.generate?.length ? () => requireSuccess(config.generate, "generate") : undefined,
        },
        ports: { work: host.work, review: host.review, note },
      })
    } finally {
      try { await host?.dispose?.() } finally { await stage.dispose() }
    }
  }

  await workspace.verifySource()
  while (done.size < plan.steps.length) {
    const next = plan.steps.filter((step, index) => !done.has(step.id) &&
      (step.dependsOn ?? (index ? [plan.steps[index - 1].id] : [])).every((dep) => done.has(dep)))
      .slice(0, maxParallel)
    if (!next.length) fail("invalid_dependencies", "no ready step in the approved plan")
    const waveBase = current
    const ids = next.map(({ id }) => id).join(", ")
    note(`relay: starting ${ids} on ${waveBase.slice(0, 12)}`, `Starting ${ids}`)
    // Join siblings before cleanup even when one step fails.
    const wave = await Promise.allSettled(next.map((step) => {
      const notes = plan.steps.filter((dep) => step.dependsOn?.includes(dep.id) && dep.context)
        .map((dep) => `${dep.id}: ${dep.context}`)
      const scoped = notes.length ? { ...step, context: [step.context, ...notes].filter(Boolean).join("\n").slice(0, 2400) } : step
      return inStage(waveBase, {
        plan: { ...plan, steps: [scoped] },
        baseline: { tree: waveBase },
        checksRequired: Boolean(config.stepChecks?.length),
      })
    }))
    const failed = wave.find(({ status }) => status === "rejected")
    if (failed) throw failed.reason
    const results = wave.map(({ value }) => value)
    current = results.length === 1 ? results[0].candidateTree :
      await workspace.integrate(waveBase, results.map(({ candidateTree }) => candidateTree))
    for (const result of results) done.set(result.steps[0].id, result)
  }

  const combined = await inStage(current, { plan, baseline: { tree: base }, initialCandidate: current })
  // Apply materializes the reviewed commit before the final clean-source gate
  // so a refusal leaves the operator a durable candidate to recover.
  const applyReceipt = await workspace.apply(combined.candidateTree)
  if (applyReceipt.changed) await note(`relay: staged reviewed changes; HEAD remains ${applyReceipt.commit}`, "Changes staged")
  else note(`relay: no changes to apply; HEAD remains ${applyReceipt.commit}`, "No changes to stage")
  const advisories = [...combined.advisories]
  const seen = new Set(advisories.map(({ file, summary }) => JSON.stringify([file, summary])))
  for (const [step, result] of done) {
    for (const finding of result.advisories) {
      const key = JSON.stringify([finding.file, finding.summary])
      if (!seen.has(key)) {
        seen.add(key)
        advisories.push({ ...finding, step, tree: result.candidateTree })
      }
    }
  }
  return {
    ...combined,
    advisories,
    steps: plan.steps.map(({ id }) => done.get(id).steps[0]),
    fixRounds,
    applyReceipt,
  }
}
