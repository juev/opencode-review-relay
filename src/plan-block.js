import { parseNativePlan } from "./core/plan.js"

export function hidePlanBlock(block, { conceal }) {
  if (!conceal || !/^```relay-plan[ \t]*\r?\n/.test(block.raw)) return false
  // Don't flash partial JSON while the model is streaming the plan.
  if (!block.closed) return true
  try {
    // The renderer sees one fence, not the session's task or configured limit.
    parseNativePlan(block.raw, { task: "preview", maxSteps: 30 })
    return true
  } catch {
    return false
  }
}
