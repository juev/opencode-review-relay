import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CAPTURED_RULES_KEY,
  captureRequestPolicy,
  captureRules,
  capturedRulesBlock,
  carriesCapturedRules,
  instructionRenderPaths,
  requestEnvironment,
  requestReadTargets,
  ruleDiscoveryGaps,
  stripRuleEntries,
  stripStagePolicy,
  withoutDiscoveredInstructions,
  withoutInstructionUpdates,
} from "../src/adapter/opencode-rules.js"

/** A context-hook system array shaped like OpenCode 2.5.1. */
function stateSystem(entries, { base = "base system" } = {}) {
  return [
    { type: "text", text: base },
    {
      type: "text",
      text: entries.map((entry) => entry.text).join("\n\n"),
      metadata: { experimental: { instructions: entries } },
    },
  ]
}

const globalRule = { key: "core/instructions", text: "Instructions from: /home/me/.config/opencode/AGENTS.md\nGLOBAL_RULE" }
const projectRule = { key: "core/instructions", text: "Instructions from: /repo/AGENTS.md\nPROJECT_RULE" }
const cwdRule = { key: "core/cwd-instructions", text: "Instructions from: /repo/src/AGENTS.md\nCWD_RULE" }
const otherState = [
  { key: "core/agent", text: "You are the Plan agent." },
  { key: "core/date", text: "Today's date: Thu Dec 10 2026" },
  { key: "core/environment", text: "<env>\n  Working directory: /repo\n</env>" },
  { key: "core/instructions", text: "Instructions from: /repo/AGENTS.md\nPROJECT_RULE" },
]

test("capture reads only the host's rule entries, in host order", () => {
  const system = [
    { type: "text", text: "base system" },
    {
      type: "text",
      text: "ignored",
      metadata: { experimental: { instructions: [globalRule, ...otherState.slice(0, 3), projectRule, cwdRule] } },
    },
    { type: "text", text: "```relay-plan\n{}\n```" },
  ]
  const captured = captureRules(system)
  assert.equal(captured.supported, true)
  assert.equal(
    captured.text,
    [globalRule.text, projectRule.text, cwdRule.text].join("\n\n"),
    "global, project and cwd rules in host order; no date, environment or agent text",
  )
})

test("capture reports a host that exposes no instruction state", () => {
  assert.deepEqual(captureRules(undefined), { supported: false, text: "" })
  assert.deepEqual(captureRules([{ type: "text", text: "base" }]), { supported: false, text: "" })
  assert.deepEqual(
    captureRules([{ type: "text", text: "base", metadata: { experimental: { instructions: [{ key: 1 }] } } }]),
    { supported: false, text: "" },
    "malformed metadata is not guessed at",
  )
  assert.deepEqual(
    captureRules(stateSystem([{ key: "core/date", text: "date" }])),
    { supported: true, text: "" },
    "a host with only dynamic state has no rules but is still readable",
  )
})

test("role system drops the stage's own rules but keeps the relay instruction entry", () => {
  const relayEntry = {
    key: `api/${CAPTURED_RULES_KEY}`,
    text: '<context key="relay-plan-rules">\nCAPTURED_RULES\n</context>',
  }
  const system = stateSystem([globalRule, ...otherState.slice(0, 3), projectRule, relayEntry])
  const result = stripRuleEntries(system)
  assert.equal(result[0].text, "base system")
  const state = result.find((part) => part.metadata?.experimental?.instructions?.some((entry) => entry.key === "core/agent"))
  assert.ok(state, "non-rule state entries survive")
  assert.ok(!JSON.stringify(state.metadata).includes("PROJECT_RULE"), "the project rule entry is removed")
  assert.ok(!JSON.stringify(state.metadata).includes("GLOBAL_RULE"), "the global rule entry is removed")
  assert.ok(JSON.stringify(state.metadata).includes("CAPTURED_RULES"), "the relay's own entry is preserved")
  assert.equal(JSON.stringify(result).includes("PROJECT_RULE"), false)

  // Idempotent: stripping an already-stripped array changes nothing.
  assert.deepEqual(stripRuleEntries(result), result)
})

test("a rules-only state part is removed instead of leaving an empty system part", () => {
  const result = stripRuleEntries(stateSystem([projectRule]))
  assert.equal(result.length, 1, "only the base system remains")
})

test("the captured block names its provenance once", () => {
  const block = capturedRulesBlock("Instructions from: /repo/AGENTS.md\nPROJECT_RULE")
  assert.match(block, /approved Plan/)
  assert.match(block, /not from this stage/)
  assert.match(block, /PROJECT_RULE$/)
  assert.equal(capturedRulesBlock("   "), "", "no rules means no block")
})

test("only a request carrying the relay entry is treated as a role session", () => {
  assert.equal(carriesCapturedRules(stateSystem([projectRule])), false)
  assert.equal(
    carriesCapturedRules(stateSystem([projectRule, { key: `api/${CAPTURED_RULES_KEY}`, text: "RULES" }])),
    true,
  )
  assert.equal(carriesCapturedRules(undefined), false)
})

test("discovered instruction messages never reach a role request", () => {
  const messages = [
    { id: "u1", type: "user", text: "task" },
    {
      id: "s1",
      type: "synthetic",
      text: "Instructions from: /stage/other/AGENTS.md\nCANDIDATE_RULE",
      metadata: { instruction: { paths: ["/stage/other/AGENTS.md"] } },
    },
    { id: "a1", type: "assistant", content: [] },
  ]
  const filtered = withoutDiscoveredInstructions(messages)
  assert.deepEqual(filtered.map((message) => message.id), ["u1", "a1"])
  assert.equal(withoutDiscoveredInstructions(undefined), undefined)
  const unchanged = messages.filter((message) => message.id !== "s1")
  assert.equal(withoutDiscoveredInstructions(unchanged), unchanged, "untouched arrays are not copied")
})

test("capture composes the initial epoch, chronological updates and nested reads in order", () => {
  const system = stateSystem([projectRule])
  const messages = [
    { id: "u1", role: "user", content: "Plan it" },
    {
      id: "s1",
      role: "system",
      content: "The instructions from /repo/AGENTS.md changed.\nUPDATED_RULE",
      metadata: { notice: "instructions", instructionSources: ["core/instructions"] },
    },
    {
      id: "n1",
      role: "user",
      content: "Instructions from: /repo/docs/AGENTS.md\nNESTED_RULE",
      metadata: { instruction: { paths: ["/repo/docs/AGENTS.md"] } },
    },
  ]
  const captured = captureRequestPolicy({ system, messages })
  assert.equal(captured.supported, true)
  assert.equal(captured.anchorID, "n1", "the last user/assistant message anchors the request")
  assert.match(captured.text, /PROJECT_RULE/)
  assert.match(captured.text, /UPDATED_RULE/)
  assert.match(captured.text, /NESTED_RULE/)
  assert.ok(captured.text.indexOf("PROJECT_RULE") < captured.text.indexOf("UPDATED_RULE"))
  assert.ok(captured.text.indexOf("UPDATED_RULE") < captured.text.indexOf("NESTED_RULE"))
  assert.deepEqual(captured.provenance.sort(), ["/repo/AGENTS.md", "/repo/docs/AGENTS.md"])
  assert.equal(captured.updates.length, 1)
  assert.equal(captured.nested.length, 1)
  const noticeOnly = captureRequestPolicy({
    system,
    messages: [messages[0], messages[1]],
  })
  assert.equal(noticeOnly.anchorID, "u1")
  assert.equal(noticeOnly.tail.length, 1, "a notice after the anchor is the request tail")

  // A non-rule system notice does not enter the captured policy.
  const unrelated = captureRequestPolicy({
    system,
    messages: [{ id: "u1", role: "user", content: "x" }, { id: "s2", role: "system", content: "skill changed" }],
  })
  assert.equal(unrelated.text, projectRule.text)
  assert.equal(unrelated.tail.length, 1)
})

test("role requests drop baseline, chronological and nested stage policy in one pass", () => {
  const relayEntry = { key: `api/${CAPTURED_RULES_KEY}`, text: '<context key="relay-plan-rules">\nAPPROVED\n</context>' }
  const system = stateSystem([globalRule, projectRule, cwdRule, relayEntry, { key: "core/date", text: "date" }])
  const messages = [
    { id: "u1", type: "user", text: "task" },
    {
      id: "s1",
      type: "system",
      text: "The instructions from /stage/AGENTS.md changed.",
      metadata: { notice: "instructions", instructionSources: ["core/instructions", "core/skills"] },
    },
    {
      id: "n1",
      type: "synthetic",
      text: "Instructions from: /stage/nested/AGENTS.md\nSTAGE_ONLY",
      metadata: { instruction: { paths: ["/stage/nested/AGENTS.md"] } },
    },
    { id: "s2", type: "system", text: "A skill changed.", metadata: { notice: "skills" } },
    { id: "a1", type: "assistant", agent: "plan", content: [] },
  ]
  const stripped = stripStagePolicy(system, messages)
  const asText = JSON.stringify(stripped)
  assert.ok(!asText.includes("PROJECT_RULE"))
  assert.ok(!asText.includes("GLOBAL_RULE"))
  assert.ok(!asText.includes("CWD_RULE"))
  assert.ok(!asText.includes("STAGE_ONLY"))
  assert.ok(!asText.includes("The instructions from /stage/AGENTS.md changed."))
  assert.ok(asText.includes("APPROVED"), "the relay's captured rules survive")
  assert.ok(asText.includes("A skill changed."), "non-rule notices survive")
  assert.deepEqual(stripped.messages.map((message) => message.id), ["u1", "s2", "a1"])
  assert.equal(withoutInstructionUpdates(messages).length, 4)
  assert.equal(withoutInstructionUpdates(undefined), undefined)
})

test("an unreadable applicable AGENTS.md is a gap, never silently absent", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "relay-rules-"))
  t.after(async () => {
    await chmod(path.join(root, "AGENTS.md"), 0o644).catch(() => {})
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(path.join(root, "AGENTS.md"), "PROJECT_RULE\n")
  await chmod(path.join(root, "AGENTS.md"), 0o000)

  // The host's render would be empty: OpenCode 2.5.1 treats EACCES as absent.
  const gaps = await ruleDiscoveryGaps({ directory: root, projectRoot: root, capturedPaths: [] })
  assert.equal(gaps.length, 1)
  assert.equal(gaps[0].path, path.join(root, "AGENTS.md"))
  assert.match(gaps[0].reason, /not readable/)

  await chmod(path.join(root, "AGENTS.md"), 0o644)
  const missing = await ruleDiscoveryGaps({ directory: root, projectRoot: root, capturedPaths: [] })
  assert.equal(missing.length, 1)
  assert.match(missing[0].reason, /not part of the captured Plan rules/)

  const ok = await ruleDiscoveryGaps({
    directory: root,
    projectRoot: root,
    capturedPaths: [path.join(root, "AGENTS.md")],
  })
  assert.deepEqual(ok, [])
})

test("a captured AGENTS.md that vanished is also a gap", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "relay-rules-"))
  t.after(async () => await rm(root, { recursive: true, force: true }))
  const gaps = await ruleDiscoveryGaps({
    directory: root,
    projectRoot: root,
    capturedPaths: [path.join(root, "AGENTS.md")],
  })
  assert.deepEqual(gaps, [], "a source the host never reported as present is not invented")
})

/** A temp tree with the given files, cleaned up after the test. */
async function tree(t, files) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "relay-rules-"))
  t.after(async () => {
    // Restore permissions so the recursive remove can reach everything.
    await chmod(path.join(root, "AGENTS.md"), 0o644).catch(() => {})
    await rm(root, { recursive: true, force: true })
  })
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  return root
}

test("the walk reaches the native home boundary, not just the repository root", async (t) => {
  const home = await tree(t, { "AGENTS.md": "HOME_RULE\n", "src/repo/AGENTS.md": "REPO_RULE\n" })
  const directory = path.join(home, "src/repo/pkg")
  await mkdir(directory, { recursive: true })
  await chmod(path.join(home, "AGENTS.md"), 0o000)

  // 2.5.1 walks cwd upward inclusively to home, so the repo-level stop is wrong.
  const gaps = await ruleDiscoveryGaps({
    directory,
    projectRoot: path.join(home, "src/repo"),
    capturedPaths: [path.join(home, "src/repo/AGENTS.md")],
    home,
  })
  assert.deepEqual(
    gaps.map((gap) => path.relative(home, gap.path)),
    ["AGENTS.md"],
    "an unreadable AGENTS.md above the repo but below home is a gap",
  )
  assert.match(gaps[0].reason, /not readable/)

  // Outside home the host stops at the project root, so nothing wider is invented.
  const outside = await ruleDiscoveryGaps({
    directory,
    projectRoot: path.join(home, "src/repo"),
    capturedPaths: [path.join(home, "src/repo/AGENTS.md")],
    home: path.join(home, "elsewhere"),
  })
  assert.deepEqual(outside, [], "a file the host never walks to is not audited")
})

test("an unreadable or oversized AGENTS.md in a walked nested directory is a gap", async (t) => {
  const root = await tree(t, {
    "app/a/b/AGENTS.md": "NESTED_RULE\n",
    "app/a/AGENTS.md": "HIDDEN_RULE\n",
    "app/big/AGENTS.md": "BIG_RULE\n",
  })
  const start = path.join(root, "app")
  const nested = path.join(start, "a/b/AGENTS.md")
  await mkdir(path.join(start, "big"), { recursive: true })
  await writeFile(path.join(start, "big/AGENTS.md"), "x".repeat(512 * 1024 + 1))
  await chmod(path.join(start, "a/AGENTS.md"), 0o000)

  // A native read of app/a/b/... walks app/a/b and app/a, then stops before the cwd.
  const gaps = await ruleDiscoveryGaps({
    directory: start,
    projectRoot: root,
    capturedPaths: [nested],
    home: root,
  })
  const byPath = Object.fromEntries(gaps.map((gap) => [path.relative(start, gap.path), gap.reason]))
  assert.match(byPath["a/AGENTS.md"] ?? "", /not readable/, "the omitted ancestor is audited")

  // An oversized file in a walked directory is skipped by the host without a trace.
  const oversized = await ruleDiscoveryGaps({
    directory: path.join(start, "big"),
    projectRoot: root,
    capturedPaths: [],
    home: root,
  })
  assert.match(oversized.map((gap) => gap.reason).join("\n"), /larger than the host's/)
})

test("a readable nested AGENTS.md the host did not walk is not a gap", async (t) => {
  const root = await tree(t, {
    "app/a/b/AGENTS.md": "NESTED_RULE\n",
    "app/sibling/AGENTS.md": "OTHER_RULE\n",
  })
  const start = path.join(root, "app")
  const gaps = await ruleDiscoveryGaps({
    directory: start,
    projectRoot: root,
    // A moved cwd reaches only app/a/b; app/sibling was never walked, so its
    // readable file is not an omission the capture should have contained.
    capturedPaths: [path.join(start, "a/b/AGENTS.md")],
    home: root,
  })
  assert.deepEqual(gaps, [])
})

test("a projected <system-update> rule notice is captured and stripped", () => {
  const system = stateSystem([projectRule])
  const wrapped = {
    id: "s2",
    role: "user",
    content:
      "<system-update>\nThe instructions changed:\nInstructions from: /repo/AGENTS.md\nPROJECT_RULE\nLATE_RULE\n</system-update>",
  }
  const unrelated = {
    id: "s3",
    role: "user",
    content: "<system-update>\nA skill named lint changed.\n</system-update>",
  }
  const captured = captureRequestPolicy({
    system,
    messages: [{ id: "u1", role: "user", content: "one" }, wrapped, unrelated, { id: "u2", role: "user", content: "two" }],
  })
  assert.equal(captured.updates.length, 1)
  assert.match(captured.text, /LATE_RULE/)
  assert.ok(!/A skill named lint changed/.test(captured.text), "non-rule notices are not captured as rules")
  assert.deepEqual(captured.provenance, ["/repo/AGENTS.md"])

  const stripped = stripStagePolicy(stateSystem([projectRule]), [wrapped, unrelated])
  assert.deepEqual(stripped.messages.map((message) => message.id), ["s3"], "rule notices go, other notices stay")

  const noRule = captureRequestPolicy({
    system,
    messages: [{ id: "u1", role: "user", content: "one" }, unrelated],
  })
  assert.equal(noRule.updates.length, 0)
  assert.equal(noRule.tail.length, 0, "a trailing non-rule update is not a rule tail")
  assert.equal(noRule.text, projectRule.text)
})

/** The host render of one instruction file, as `InstructionDiscovery.render` joins it. */
const render = (...blocks) => blocks.map(([file, text]) => `Instructions from: ${file}\n${text}`).join("\n\n")

test("a bare host instruction render is a rule notice without any source metadata", () => {
  // 2.5.1 builds a stored system message as `Message.system(text)`, which drops the
  // id the request uses to attach metadata, so the render itself is the provenance.
  const system = stateSystem([projectRule])
  const notice = { role: "system", content: render(["/repo/src/AGENTS.md", "CWD_RULE"]) }
  const captured = captureRequestPolicy({
    system,
    messages: [{ id: "u1", role: "user", content: "plan" }, notice],
  })
  assert.equal(captured.supported, true)
  assert.equal(captured.updates.length, 1)
  assert.match(captured.text, /CWD_RULE/)
  assert.deepEqual(captured.provenance.sort(), ["/repo/AGENTS.md", "/repo/src/AGENTS.md"])
  assert.equal(captured.tail.length, 1, "the notice is bound to the request as its tail")

  // It must not leak into a role session either.
  assert.deepEqual(stripStagePolicy(system, [notice]).messages, [])
  assert.deepEqual(withoutInstructionUpdates([notice]), [])

  // A multi-file render, and the cwd source's removal notice, are the same family.
  const multi = {
    type: "system",
    text: render(["/repo/src/AGENTS.md", "A_RULE"], ["/repo/src/CLAUDE.md", "B_RULE"]),
  }
  const removed = { type: "system", text: "The previous working directory instructions no longer apply." }
  const both = captureRequestPolicy({ system, messages: [multi, removed] })
  assert.equal(both.updates.length, 2)
  assert.deepEqual(both.provenance.sort(), ["/repo/AGENTS.md", "/repo/src/AGENTS.md", "/repo/src/CLAUDE.md"])
  assert.deepEqual(withoutInstructionUpdates([multi, removed]), [])
})

test("arbitrary text never becomes host instruction provenance", () => {
  // Only the exact host render of absolute local paths is accepted. Anything else
  // is ordinary transcript text, even in a system message.
  assert.deepEqual(instructionRenderPaths("Instructions from: /repo/AGENTS.md\nPROJECT_RULE"), ["/repo/AGENTS.md"])
  for (const rejected of [
    "Instructions from: repo/AGENTS.md\nRULE", // relative
    "Instructions from: https://example.com/AGENTS.md\nRULE", // remote
    "Instructions from: machine:/repo/AGENTS.md\nRULE", // another environment
    "Instructions from: /repo/AGENTS.md \nRULE", // trailing space is not the host's header
    "Note: Instructions from: /repo/AGENTS.md\nRULE", // narration
    "",
  ])
    assert.equal(instructionRenderPaths(rejected), null, rejected)
  assert.deepEqual(
    instructionRenderPaths("Instructions from: /repo/AGENTS.md\nfirst\n\nsecond paragraph"),
    ["/repo/AGENTS.md"],
    "a blank line inside the file's own content is content, not a second block",
  )

  const system = stateSystem([projectRule])
  const captured = captureRequestPolicy({
    system,
    // A user turn is not host-authored even when it copies the render verbatim.
    messages: [{ id: "u1", role: "user", content: render(["/repo/evil/AGENTS.md", "EVIL_RULE"]) }],
  })
  assert.equal(captured.updates.length, 0)
  assert.equal(captured.nested.length, 0)
  assert.equal(captured.text, projectRule.text)
  assert.ok(!captured.provenance.includes("/repo/evil/AGENTS.md"))
})

test("rule updates and nested reads keep their exact request order", () => {
  const system = stateSystem([projectRule])
  const read = (id, file, text) => ({
    id,
    role: "user",
    content: render([file, text]),
    metadata: { instruction: { paths: [file] } },
  })
  const notice = { role: "system", content: render(["/repo/cwd/AGENTS.md", "CWD_RULE"]) }
  const plan = { id: "u1", role: "user", content: "plan" }

  const readFirst = captureRequestPolicy({
    system,
    messages: [plan, read("n1", "/repo/a/AGENTS.md", "A_RULE"), notice, read("n2", "/repo/b/AGENTS.md", "B_RULE")],
  })
  const order = ["PROJECT_RULE", "A_RULE", "CWD_RULE", "B_RULE"].map((needle) => readFirst.text.indexOf(needle))
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "reads and updates interleave in request order")
  assert.ok(order.every((index) => index >= 0), readFirst.text)
  assert.deepEqual(
    readFirst.provenance,
    ["/repo/AGENTS.md", "/repo/a/AGENTS.md", "/repo/cwd/AGENTS.md", "/repo/b/AGENTS.md"],
    "provenance follows the same order, not updates-then-reads",
  )

  const noticeFirst = captureRequestPolicy({
    system,
    messages: [plan, notice, read("n1", "/repo/a/AGENTS.md", "A_RULE")],
  })
  assert.ok(noticeFirst.text.indexOf("CWD_RULE") < noticeFirst.text.indexOf("A_RULE"))
})

/** A request-side `read` call and its result, as 2.5.1 serialises them. */
const readCall = (id, requestedPath) => ({
  role: "assistant",
  content: [{ type: "tool-call", id, name: "read", input: { path: requestedPath, offset: 1, limit: 200 } }],
})
const readResult = (id, { error = false } = {}) => ({
  role: "tool",
  content: [
    error
      ? { type: "tool-result", id, name: "read", resultType: "error", result: { error: { type: "tool.failed" } } }
      : { type: "tool-result", id, name: "read", result: { type: "text", value: "note" } },
  ],
})

test("a request names the native read targets even when no instruction was reported", () => {
  const messages = [
    { role: "user", content: "read the notes" },
    readCall("c1", "pkg/deep/note.txt"),
    readResult("c1"),
    readCall("c2", "pkg/other.md"),
    readResult("c2", { error: true }),
    readCall("c3", "skill://review/SKILL.md"),
    readResult("c3"),
    readCall("c4", "gpu:/work/a.txt"),
    readResult("c4"),
    readCall("c5", "~/secret.txt"),
    readResult("c5"),
    { role: "assistant", content: [{ type: "tool-call", id: "c6", name: "grep", input: { pattern: "x" } }] },
  ]
  assert.deepEqual(requestReadTargets(messages), ["pkg/deep/note.txt"], "only successful plain local reads")
  assert.deepEqual(requestReadTargets(undefined), [])
  assert.deepEqual(requestReadTargets([{ role: "user", content: "no tool parts" }]), [])

  // The same requested path twice is one target.
  const repeated = [readCall("c1", "pkg/a.txt"), readResult("c1"), readCall("c2", "pkg/a.txt"), readResult("c2")]
  assert.deepEqual(requestReadTargets(repeated), ["pkg/a.txt"])
})

test("an ordinary nested read with only an unreadable AGENTS.md is a gap, with a readable control", async (t) => {
  const root = await tree(t, {
    "AGENTS.md": "ROOT_RULE\n",
    "pkg/deep/note.txt": "ordinary file the planner read\n",
    "pkg/deep/AGENTS.md": "NESTED_RULE\n",
  })
  await chmod(path.join(root, "pkg/deep/AGENTS.md"), 0o000)

  // The planner's own file is ordinary and readable; only the rule beside it is not.
  assert.equal(await readFile(path.join(root, "pkg/deep/note.txt"), "utf8"), "ordinary file the planner read\n")

  const system = stateSystem([{ key: "core/instructions", text: `Instructions from: ${path.join(root, "AGENTS.md")}\nROOT_RULE` }])
  const captured = captureRequestPolicy({
    system,
    messages: [
      { id: "u1", role: "user", content: "Read pkg/deep/note.txt" },
      readCall("c1", "pkg/deep/note.txt"),
      readResult("c1"),
      { id: "a1", role: "assistant", content: [{ type: "text", text: "planned" }] },
    ],
  })
  assert.equal(captured.supported, true)
  assert.deepEqual(captured.provenance, [path.join(root, "AGENTS.md")])
  assert.deepEqual(captured.nested, [], "the host reported no instruction path for this read")
  assert.deepEqual(captured.readTargets, ["pkg/deep/note.txt"], "the requested file is what the planner saw")

  // Without the read targets the omission is invisible: this is the gap.
  const blind = await ruleDiscoveryGaps({
    directory: root,
    projectRoot: root,
    capturedPaths: captured.provenance,
    home: root,
  })
  assert.deepEqual(blind, [], "captured paths alone cannot see the silently skipped file")

  const gaps = await ruleDiscoveryGaps({
    directory: root,
    projectRoot: root,
    capturedPaths: captured.provenance,
    readTargets: captured.readTargets,
    home: root,
  })
  assert.deepEqual(gaps.map((gap) => path.relative(root, gap.path)), ["pkg/deep/AGENTS.md"])
  assert.match(gaps[0].reason, /not readable/)

  // Readable control: the same fixture with a readable nested file is complete.
  await chmod(path.join(root, "pkg/deep/AGENTS.md"), 0o644)
  const readable = await ruleDiscoveryGaps({
    directory: root,
    projectRoot: root,
    capturedPaths: captured.provenance,
    readTargets: captured.readTargets,
    home: root,
  })
  assert.deepEqual(readable, [], "a readable control file leaves nothing to refuse")

  // A failed read walked no directories, so it never produces a gap.
  const failed = await ruleDiscoveryGaps({
    directory: root,
    projectRoot: root,
    capturedPaths: captured.provenance,
    readTargets: requestReadTargets([readCall("c9", "pkg/deep/note.txt"), readResult("c9", { error: true })]),
    home: root,
  })
  assert.deepEqual(failed, [], "failed reads are not audited")
})

test("a directory read audits the directory itself; external and vanished targets are not invented", async (t) => {
  const root = await tree(t, { "pkg/AGENTS.md": "NESTED_RULE\n" })
  await chmod(path.join(root, "pkg/AGENTS.md"), 0o000)

  const directoryRead = await ruleDiscoveryGaps({
    directory: root,
    projectRoot: root,
    capturedPaths: [],
    readTargets: ["pkg"],
    home: root,
  })
  assert.deepEqual(
    directoryRead.map((gap) => path.relative(root, gap.path)),
    ["pkg/AGENTS.md"],
    "a directory read starts its walk in that directory",
  )

  // A sibling above the working directory is reachable, but the walk stops at
  // the directory that contains the cwd: only the read directory is audited.
  const outside = path.join(root, "..", `${path.basename(root)}-outside`)
  await mkdir(outside, { recursive: true })
  t.after(async () => {
    await chmod(path.join(outside, "AGENTS.md"), 0o644).catch(() => {})
    await rm(outside, { recursive: true, force: true })
  })
  await writeFile(path.join(outside, "AGENTS.md"), "OUTSIDE_RULE\n")
  await chmod(path.join(outside, "AGENTS.md"), 0o000)
  const external = await ruleDiscoveryGaps({
    directory: root,
    projectRoot: root,
    capturedPaths: [],
    readTargets: [path.join(outside, "file.txt")],
    home: root,
  })
  assert.deepEqual(external, [], "an external target is never discovered through")

  const vanished = await ruleDiscoveryGaps({
    directory: root,
    projectRoot: root,
    capturedPaths: [],
    readTargets: ["pkg/gone.txt"],
    home: root,
  })
  assert.deepEqual(vanished, [], "a vanished target cannot be classified and is not guessed at")
})

test("the request's own working directory comes from the host environment entry", () => {
  assert.equal(requestEnvironment(undefined), null)
  assert.equal(requestEnvironment([{ type: "text", text: "base" }]), null)

  const env = (text) => stateSystem([{ key: "core/environment", text }])
  assert.deepEqual(
    requestEnvironment(env("<env>\n  Working directory: /repo\n  Workspace root folder: /repo\n</env>")),
    { directory: "/repo", local: true },
  )
  assert.deepEqual(
    requestEnvironment(env("<env>\n  Working directory: /repo/app\n  Platform: linux\n</env>")),
    { directory: "/repo/app", local: true },
  )
  assert.equal(
    requestEnvironment(env("<env>\n  Working directory: /home/me\n  Machine: gpu\n</env>")).local,
    false,
    "a cwd on another machine is not resolved on this one",
  )
  assert.equal(
    requestEnvironment(env("<env>\n  Working directory: relative/dir\n</env>")),
    null,
    "an unparseable entry falls back to the Location instead of dropping the audit",
  )

  // A machine cwd reads on that machine, so this host does not audit its relative targets.
  const remote = captureRequestPolicy({
    system: env("<env>\n  Working directory: /home/me/src\n  Machine: gpu\n</env>"),
    messages: [{ id: "u1", role: "user", content: "read" }, readCall("c1", "pkg/note.txt"), readResult("c1")],
  })
  assert.deepEqual(remote.readTargets, [])
  assert.equal(remote.workingDirectory, undefined)
})

test("a read is resolved against the request's cwd, and the walk stops there", async (t) => {
  const root = await tree(t, {
    "AGENTS.md": "ROOT_RULE\n",
    "app/AGENTS.md": "CWD_RULE\n",
    "app/pkg/AGENTS.md": "NESTED_RULE\n",
    "app/pkg/deep/note.txt": "ordinary file\n",
  })
  await chmod(path.join(root, "app/AGENTS.md"), 0o000)
  await chmod(path.join(root, "app/pkg/AGENTS.md"), 0o000)
  const cwd = path.join(root, "app")

  const captured = captureRequestPolicy({
    system: [
      ...stateSystem([
        { key: "core/instructions", text: `Instructions from: ${path.join(root, "AGENTS.md")}\nROOT_RULE` },
      ]),
      {
        type: "text",
        text: "env",
        metadata: {
          experimental: {
            instructions: [{ key: "core/environment", text: `<env>\n  Working directory: ${cwd}\n</env>` }],
          },
        },
      },
    ],
    messages: [
      { id: "u1", role: "user", content: "read" },
      readCall("c1", "pkg/deep/note.txt"),
      readResult("c1"),
    ],
  })
  assert.equal(captured.workingDirectory, cwd)
  assert.deepEqual(captured.readTargets, ["pkg/deep/note.txt"])

  const gaps = await ruleDiscoveryGaps({
    directory: root,
    projectRoot: root,
    workingDirectory: captured.workingDirectory,
    capturedPaths: captured.provenance,
    readTargets: captured.readTargets,
    home: root,
  })
  assert.deepEqual(
    gaps.map((gap) => path.relative(root, gap.path)),
    ["app/pkg/AGENTS.md"],
    "the relative read resolves under the request cwd; the cwd's own rule is not part of the read walk",
  )
})

test("the host's reroot fallback is followed when the requested path is missing", async (t) => {
  const root = await tree(t, {
    "repo/AGENTS.md": "CWD_RULE\n",
    "repo/src/a.txt": "ordinary file\n",
    "repo/src/AGENTS.md": "NESTED_RULE\n",
  })
  const cwd = path.join(root, "repo")
  await chmod(path.join(cwd, "src/AGENTS.md"), 0o000)
  t.after(async () => await chmod(path.join(cwd, "src/AGENTS.md"), 0o644).catch(() => {}))

  // The planner wrote the parent directory's path; the host retried it under
  // the cwd and read repo/src/a.txt there.
  const requested = path.join(root, "src/a.txt")
  await assert.rejects(readFile(requested), "the requested path itself does not exist")
  const gaps = await ruleDiscoveryGaps({
    directory: cwd,
    projectRoot: cwd,
    workingDirectory: cwd,
    capturedPaths: [path.join(cwd, "AGENTS.md")],
    readTargets: [requested],
    home: root,
  })
  assert.deepEqual(
    gaps.map((gap) => path.relative(cwd, gap.path)),
    ["src/AGENTS.md"],
    "the window audit follows the rerooted target, not the missing requested path",
  )
})
