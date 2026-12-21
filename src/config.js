function model(role, value) {
  if (value === undefined) return
  for (const key of ["provider", "model", "agent", "variant"]) {
    if ((key === "agent" || key === "variant") && value?.[key] === undefined) continue
    if (typeof value?.[key] !== "string" || !value[key].trim()) {
      throw new TypeError(`roles.${role}.${key} must be a non-empty string`)
    }
  }
  const ref = { providerID: value.provider.trim(), id: value.model.trim() }
  if (value.variant !== undefined) ref.variant = value.variant.trim()
  return ref
}

export function parseConfig(options = {}) {
  const { roles = {}, maxParallel = 2, maxFixRounds = 5 } = options
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) throw new TypeError("Invalid roles")
  for (const [name, value, min, max] of [["maxParallel", maxParallel, 1, 4], ["maxFixRounds", maxFixRounds, 0, 10]]) {
    if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`${name} must be ${min}–${max}`)
  }
  const ignored = ["approval", "checks", "prepare", "stepChecks", "generate", "checkLog",
    "keepSessions", "sessionTimeoutMs", "maxSteps", "maxDiffBytes"].filter(key => key in options)
  const profiles = {}
  for (const role of ["worker", "fixer", "reviewer"]) {
    const value = role === "fixer" ? roles.fixer ?? roles.worker : roles[role]
    profiles[role] = { model: model(role, value), base: value?.agent?.trim() ?? "build" }
  }
  if (roles.workerStrong !== undefined) {
    if (roles.workerStrong?.agent !== undefined) throw new TypeError("roles.workerStrong uses the worker's agent")
    profiles["worker-strong"] = { ...profiles.worker, model: model("workerStrong", roles.workerStrong) }
    if (roles.fixer == null) profiles["fixer-strong"] = profiles["worker-strong"]
  }
  return { profiles, orchestrator: model("orchestrator", roles.orchestrator), maxParallel, maxFixRounds, ignored }
}
