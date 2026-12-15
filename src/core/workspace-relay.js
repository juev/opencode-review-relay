import { RelayError, fail } from "../errors.js"
import { runRelay } from "./relay.js"

/** Only an approved combined candidate is allowed to reach the user's files. */
export async function runWorkspaceRelay({ workspace, plan, config, createHost, note = () => {}, onCheckLog = note }) {
  const base = workspace.baseline
  let current = base
  const done = new Map()
  const maxParallel = config.maxParallel ?? 2
  // A failed wave can contain several incompatible candidates. Keep each
  // separately, including earlier revisions in case the last repair regressed.
  const drafts = new Map()
  const stop = async (error, phase) => {
    if (!workspace.retainDrafts) throw error
    if (current !== base) drafts.set("completed", current)
    if (!drafts.size) throw error
    const code = error instanceof RelayError ? error.code : "run_failed"
    const reason = error?.message ?? String(error)
    const name = drafts.has(phase) ? phase : drafts.keys().next().value
    let objectStore
    try {
      objectStore = await workspace.retainDrafts(drafts)
    } catch (saveError) {
      fail(code, `${saveError.message}; draft tree ${drafts.get(name)}. Original failure: ${reason}`, saveError.detail)
    }
    const draftRef = `refs/relay/drafts/${name}`
    const git = `git --git-dir='${objectStore.replaceAll("'", "'\\''")}'`
    fail(code, `${phase}: unapproved draft. Inspect with:\n${git} diff --binary refs/relay/base ${draftRef}\n` +
      (drafts.size > 1 ? `Other snapshots: ${git} for-each-ref refs/relay/drafts\n` : "") + reason, {
      ...error?.detail, phase, objectStore, draftRef, retainedScratch: true,
    })
  }
  const inStage = async (tree, input, phase) => {
    const stage = await workspace.stage(tree)
    let revision = 0
    const remember = candidate => {
      if (candidate === base || candidate === tree || candidate === drafts.get(phase)) return
      if (drafts.has(phase)) drafts.set(`${phase}-${++revision}`, drafts.get(phase))
      drafts.set(phase, candidate)
    }
    let host
    try {
      host = await createHost(stage.root)
      const { baseline: { tree: baselineTree }, checksRequired = true } = input
      const label = input.initialCandidate ? "final" : input.plan.steps[0].id
      const commands = async (specs) => {
        const results = await host.env.checks(specs)
        if (specs && results.length !== specs.length) fail("checks_missing", `${label}: incomplete command results`)
        for (const result of results) {
          if (result.logPath) await onCheckLog(`relay: ${label} ${result.name}: ${result.ok ? "pass" : "fail"}; log ${result.logPath}`,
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
        env: {
          tree: async () => {
            const candidate = await stage.tree()
            remember(candidate)
            return candidate
          },
          snapshot: async () => {
            const candidate = await stage.tree()
            return { tree: candidate, diff: await stage.diff(baselineTree, candidate) }
          },
          checks: checksRequired ? () => commands(input.initialCandidate ? config.checks : config.stepChecks) : undefined,
          generate: config.generate?.length ? () => requireSuccess(config.generate, "generate") : undefined,
        },
        ports: { work: host.work, review: host.review, note },
      })
    } catch (error) {
      // An interrupted worker or fixer can have new edits since the last snapshot.
      // Keep the earlier snapshots even if these files cannot be captured.
      try { remember(await stage.tree()) } catch { /* Preserve the original failure. */ }
      throw error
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
    const phase = step => `step-${plan.steps.indexOf(step) + 1}-${step.id}`
    const wave = await Promise.allSettled(next.map((step) => {
      const notes = plan.steps.filter((dep) => step.dependsOn?.includes(dep.id) && dep.context)
        .map((dep) => `${dep.id}: ${dep.context}`)
      const scoped = notes.length ? { ...step, context: [step.context, ...notes].filter(Boolean).join("\n").slice(0, 2400) } : step
      return inStage(waveBase, {
        plan: { ...plan, steps: [scoped] },
        baseline: { tree: waveBase },
        checksRequired: Boolean(config.stepChecks?.length),
      }, phase(step))
    }))
    const failed = wave.findIndex(({ status }) => status === "rejected")
    if (failed !== -1) return stop(wave[failed].reason, phase(next[failed]))
    const results = wave.map(({ value }) => value)
    try {
      current = results.length === 1 ? results[0].candidateTree :
        await workspace.integrate(waveBase, results.map(({ candidateTree }) => candidateTree))
    } catch (error) {
      return stop(error, "integration")
    }
    drafts.clear()
    for (const result of results) done.set(result.steps[0].id, result)
  }

  const combined = await inStage(current, { plan, baseline: { tree: base }, initialCandidate: current }, "final")
    .catch(error => stop(error, "final"))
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
    fixRounds: combined.fixRounds + [...done.values()].reduce((sum, step) => sum + step.fixRounds, 0),
    applyReceipt,
  }
}
