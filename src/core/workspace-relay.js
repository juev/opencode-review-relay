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
    try {
      const host = await createHost(stage.root)
      const { baseline: { tree: baselineTree }, checksRequired = true } = input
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
          checks: checksRequired ? () => host.env.checks() : undefined,
        },
        ports: { brief: host.brief, work: host.work, review: host.review, note },
      })
    } finally {
      await stage.dispose()
    }
  }

  await workspace.verifySource()
  while (done.size < plan.steps.length) {
    const next = plan.steps.filter((step, index) => !done.has(step.id) &&
      (step.dependsOn ?? (index ? [plan.steps[index - 1].id] : [])).every((dep) => done.has(dep)))
      .slice(0, maxParallel)
    if (!next.length) fail("invalid_dependencies", "no ready step in the approved plan")
    const waveBase = current
    note(`relay: starting ${next.map(({ id }) => id).join(", ")} on ${waveBase.slice(0, 12)}`)
    // Join siblings before cleanup even when one step fails.
    const wave = await Promise.allSettled(next.map((step) => inStage(waveBase, {
      plan: { ...plan, steps: [step] },
      baseline: { tree: waveBase },
      checksRequired: false,
    })))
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
  note(applyReceipt.changed
    ? `relay: fast-forwarded to ${applyReceipt.commit}`
    : `relay: no changes to apply; HEAD remains ${applyReceipt.commit}`)
  return {
    ...combined,
    steps: plan.steps.map(({ id }) => done.get(id).steps[0]),
    fixRounds,
    applyReceipt,
  }
}
