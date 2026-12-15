import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { ACTIVE_LOCATIONS } from "../src/adapter/opencode.js"
import {
  DENY_ALL_PERMISSIONS,
  PLAN_AGENT,
  contextTransition,
  createDefinition,
  creationAnchor,
  creationProof,
  freshRequest,
  isBusy,
  provenanceRefusal,
  resolveCapturedRules,
  selectNativePlan,
  sourceSnapshot,
  transitionRefusal,
} from "../src/plugin.js"
import { rulesDigest } from "../src/adapter/opencode-rules.js"
import { worktreeTree } from "../src/core/git.js"
import { parseNativePlan, planHash } from "../src/core/plan.js"
import { RelayError } from "../src/errors.js"
import { runRequest } from "../src/run-command.js"

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: gitEnv }).trim()

async function makeRepo(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "relay-handoff-"))
  t.after(async () => await rm(root, { recursive: true, force: true }))
  git(root, "init", "-b", "main")
  git(root, "config", "user.email", "relay@example.com")
  git(root, "config", "user.name", "Relay Test")
  await writeFile(path.join(root, "app.txt"), "v1\n")
  git(root, "add", "-A")
  git(root, "commit", "-m", "baseline")
  return root
}

const options = {
  roles: {
    orchestrator: { provider: "sol", model: "sol-1" },
    worker: { provider: "flash", model: "flash-2" },
    reviewer: { provider: "sol", model: "sol-1" },
  },
  checks: [{ name: "unit", command: "true" }],
}

function planBlock(steps) {
  return `Here is the plan.\n\n\`\`\`relay-plan\n${JSON.stringify({ steps })}\n\`\`\``
}

const steps = [{ id: "S1", title: "Do it", scope: "app.txt", acceptance: ["app.txt contains v2"], dependsOn: [] }]
const planText = planBlock(steps)

function makeChannel() {
  const queue = []
  const waiters = []
  const push = (event) => {
    if (waiters.length > 0) waiters.shift()(event)
    else queue.push(event)
  }
  const stream = async function* (signal) {
    while (!signal.aborted) {
      let event
      if (queue.length > 0) event = queue.shift()
      else {
        event = await new Promise((resolve) => {
          const onAbort = () => {
            signal.removeEventListener("abort", onAbort)
            waiters.splice(waiters.indexOf(deliver), 1)
            resolve(null)
          }
          const deliver = value => {
            signal.removeEventListener("abort", onAbort)
            resolve(value)
          }
          signal.addEventListener("abort", onAbort, { once: true })
          waiters.push(deliver)
        })
      }
      if (event === null || signal.aborted) break
      yield event
    }
  }
  return { push, stream }
}

async function waitFor(check, label, timeout = 2000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`timed out waiting for ${label}`)
}

function relayResult() {
  return {
    status: "approved",
    candidateTree: "a".repeat(40),
    baselineTree: "b".repeat(40),
    steps: [{ id: "S1", status: "done", fixes: 0 }],
    receipts: [],
    checks: [{ name: "unit", ok: true, tail: "" }],
    review: { verdict: "approve", findings: [] },
    advisories: [],
    fixRounds: 0,
    diffTruncated: false,
  }
}

async function harness(t, { options: rawOptions = options, result = relayResult(), messages, sessionInfo = {}, idleConfirmMs, workspaceError, updateFails = 0, restoreFails = 0, beforeBaseline, omitToolHook = false, creationEvent = true, creationDirectory, creationParentID, creationCreated = 900, sessionCreated = creationCreated, cacheLimit, storage } = {}) {
  const root = await makeRepo(t)
  if (beforeBaseline) await beforeBaseline(root)
  const baseline = await worktreeTree(root)
  const channel = makeChannel()
  const hooks = []
  const toolHooks = []
  const forms = []
  const synthetics = []
  const updates = []
  const interrupts = []
  const runs = []
  const disposals = []
  const info = {
    id: "parent",
    location: { directory: root },
    permissions: undefined,
    ...sessionInfo,
    // The pinned projector stores `event.created` as the session's creation
    // time; a test can override it to model an imported row.
    time: { idle: 1, created: sessionCreated, ...sessionInfo.time },
  }
  const transcript = messages ?? [
    { id: "sw0", type: "agent-switched", agent: PLAN_AGENT, previous: "build", time: { created: 1000 } },
    { id: "u1", type: "user", text: "Add the v2 marker" },
    { id: "a1", type: "assistant", agent: PLAN_AGENT, finish: "stop", time: { created: 1002, completed: 1003 }, content: [{ type: "text", text: planText }] },
  ]

  const makeWorkspace = async () => {
    const workspace = {
      root,
      git: false,
      baseline,
      identity: storage ? { branch: git(root, "symbolic-ref", "HEAD"), head: git(root, "rev-parse", "HEAD"), gitDir: path.join(root, ".git") } : undefined,
      disposed: false,
      hasBaselineFile: (name) => git(root, "ls-tree", "--name-only", "HEAD", "--", name) === name,
      async readBaselineFile(name) {
        return this.hasBaselineFile(name) ? git(root, "show", `HEAD:${name}`) : undefined
      },
      async verifySource() {
        const current = await worktreeTree(root)
        if (current !== baseline) {
          throw new RelayError("source_changed", "the source directory changed since the workspace baseline", {
            baseline,
            found: current,
          })
        }
      },
      async dispose() {
        workspace.disposed = true
        disposals.push(workspace)
      },
    }
    return workspace
  }
  let workspaces = 0
  let switches = 0

  const profiles = new Map([
    ["build", { permissions: [{ action: "read", resource: "private", effect: "deny" }] }],
    ["plan", {}],
  ])
  let rpc
  const ctx = {
    rpc: {
      register: async (definition, handlers) => {
        assert.equal(definition.id, "review-relay")
        rpc = handlers
        return { dispose() { rpc = null } }
      },
    },
    storage,
    agent: {
      list: async () => ({ data: [...profiles.keys()].map(id => ({ id })) }),
      async transform(apply) {
        const added = []
        apply({
          get: (id) => profiles.get(id),
          update(id, update) {
            const profile = profiles.get(id) ?? { permissions: [] }
            update(profile)
            added.push(id)
            profiles.set(id, profile)
          },
        })
        return { dispose() { for (const id of added) profiles.delete(id) } }
      },
    },
    location: { directory: root, project: { id: "project", directory: root } },
    options: rawOptions,
    ...(omitToolHook
      ? {}
      : {
          tool: {
            hook: async (name, callback) => {
              assert.equal(name, "execute.before")
              toolHooks.push(callback)
              return { dispose: async () => {} }
            },
          },
        }),
    session: {
      switchAgent: async ({ sessionID, agent }) => {
        assert.equal(sessionID, "parent")
        const previous = info.agent
        info.agent = agent
        select(agent, previous)
      },
      hook: async (name, callback) => {
        if (name === "experimental.idle") return { dispose: async () => {} }
        assert.equal(name, "context")
        hooks.push(callback)
        return { dispose: async () => {} }
      },
      get: async ({ sessionID }) => {
        if (sessionID !== "parent") {
          // Other sessions in the fixture are only observed by creation events.
          return { id: sessionID, location: { directory: root }, time: { created: creationCreated } }
        }
        return { ...info }
      },
      context: async ({ sessionID }) => {
        if (sessionID !== "parent") return []
        return transcript
      },
      update: async ({ sessionID, permissions }) => {
        assert.equal(sessionID, "parent")
        if (restoreFails > 0 && Array.isArray(permissions) && permissions.length === 0) {
          restoreFails -= 1
          throw new Error("permission restore denied")
        }
        if (updateFails > 0) {
          updateFails -= 1
          throw new Error("permission update denied")
        }
        info.permissions = permissions
        updates.push(permissions)
      },
      interrupt: async ({ sessionID }) => {
        assert.equal(sessionID, "parent")
        interrupts.push(sessionID)
        return { interrupted: true }
      },
      synthetic: async (input) => {
        synthetics.push(input)
      },
      form: {
        create: async input => forms.push(input),
      },
    },
    event: {
      subscribe: ({ signal }) => channel.stream(signal),
    },
  }

  const definition = createDefinition({
    openWorkspace: async (directory) => {
      assert.equal(directory, root)
      workspaces += 1
      if (workspaceError) throw workspaceError
      return await makeWorkspace()
    },
    runWorkspaceRelay: async (input) => {
      runs.push(input)
      return typeof result === "function" ? result(input) : result
    },
    ...(idleConfirmMs === undefined ? {} : { idleConfirmMs }),
    ...(cacheLimit === undefined ? {} : { cacheLimit }),
  })
  let cleanup = await definition.setup(ctx)

  // The host publishes `session.created` when a session is actually created.
  // By default the fixture's parent was created after the plugin subscribed, so
  // a creation anchor is available before any request. Tests can suppress it to
  // model a plugin reload that inherited an existing session.
  if (creationEvent) {
    const directory = creationDirectory ?? info.location.directory
    channel.push({
      id: "created-parent",
      type: "session.created",
      created: creationCreated,
      location: { directory },
      data: {
        sessionID: "parent",
        projectID: "project",
        location: { directory },
        ...(creationParentID === undefined ? {} : { parentID: creationParentID }),
        slug: "parent",
        version: "2.5.1",
      },
    })
  }

  const stateSystem = (entries) => [
    { type: "text", text: "base system" },
    {
      type: "text",
      text: entries.map((entry) => entry.text).join("\n\n"),
      metadata: { experimental: { instructions: entries } },
    },
  ]
  const defaultRules = "Instructions from: /repo/AGENTS.md\nPROJECT_RULE"
  /**
   * Drive one Plan request through the context hook, as the host does before
   * every model call. The transcript at capture time never contains the
   * assistant response that is about to be produced.
   */
  const environmentEntry = (directory) => ({
    key: "core/environment",
    text: `Here is some useful information about the environment you are running in:\n<env>\n  Working directory: ${directory}\n</env>`,
  })
  const hasEnvironment = (parts) =>
    Array.isArray(parts) &&
    parts.some((part) =>
      part?.metadata?.experimental?.instructions?.some?.((entry) => entry?.key === "core/environment"),
    )
  const planRequest = async ({ system, messages, cwd } = {}) => {
    // A request cannot contain the assistant response it is about to produce.
    // The fixture seeds that response, so drop it only when it is the trailing
    // transcript entry; a later user prompt keeps earlier completed answers.
    const trailing = transcript.at(-1)
    const history =
      trailing?.type === "assistant" ? transcript.slice(0, -1) : transcript
    const wire = (message) => ({
      ...message,
      role:
        message.role ??
        (message.type === "assistant" ? "assistant" : message.type === "system" ? "system" : "user"),
    })
    const directory = cwd ?? root
    let systemParts = system ?? stateSystem([
      { key: "core/instructions", text: defaultRules },
      { key: "core/date", text: "Today's date: Thu Dec 10 2026" },
      environmentEntry(directory),
    ])
    // Custom rule fixtures still need the host's real per-request environment,
    // which is what the relay freezes its cwd provenance from.
    if (!hasEnvironment(systemParts)) systemParts = [...systemParts, stateSystem([environmentEntry(directory)])[1]]
    const input = {
      sessionID: "parent",
      agent: PLAN_AGENT,
      system: systemParts,
      messages: (messages ?? history).map(wire),
    }
    await hooks.at(-1)(input)
    return input
  }

  let planSelections = 0
  const recordSwitch = (agent, previous) => {
    if (agent === PLAN_AGENT) {
      planSelections += 1
      const seeded = transcript.find((message) => message?.type === "agent-switched" && message.agent === PLAN_AGENT)
      // The first Plan entry is the seed marker at the top of the default
      // transcript; a later Plan entry is a new native switch message.
      if (planSelections === 1 && seeded?.id) return seeded.id
    }
    switches += 1
    transcript.push({
      id: `sw${switches}`,
      type: "agent-switched",
      agent,
      previous,
      time: { created: Math.max(1000 + switches, ...transcript.flatMap(({ time }) => [time?.created ?? 0, time?.completed ?? 0])) + 1 },
    })
    return `sw${switches}`
  }
  const select = (agent, previous, { record = true } = {}) => {
    info.agent = agent
    if (record) recordSwitch(agent, previous)
    channel.push({ type: "session.agent.selected", data: { sessionID: "parent", agent, previous } })
  }
  /** Enter Plan, wait for its snapshot, then run one Plan request through the hook. */
  const enterPlanWithRules = async ({ system, cwd } = {}) => {
    const before = workspaces
    select(PLAN_AGENT, "build")
    await waitFor(() => workspaces === before + 1, "Plan workspace snapshot")
    return await planRequest({ system, cwd })
  }
  const reply = (formID, decision) =>
    channel.push({ type: "form.replied", data: { sessionID: "parent", id: formID, answer: { decision } } })

  return {
    root,
    baseline,
    ctx,
    profiles,
    channel,
    hooks,
    toolHooks,
    forms,
    recordSwitch,
    synthetics,
    updates,
    interrupts,
    runs,
    disposals,
    info,
    transcript,
    run: (request = runRequest("parent", transcript)) => rpc.run(request),
    get workspaces() {
      return workspaces
    },
    select,
    reply,
    planRequest,
    enterPlanWithRules,
    defaultRules,
    cleanup: () => cleanup(),
    async reload() {
      await cleanup()
      cleanup = await definition.setup(ctx)
    },
  }
}

test("Relay waits for configured agents and leaves a conflicting user profile alone", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  assert.equal(h.profiles.has("relay-worker"), false)
  const user = { system: "My own agent", hidden: false }
  h.profiles.set("relay-worker", user)
  h.channel.push({ type: "plugin.updated" })
  await waitFor(() => h.profiles.has("relay-reviewer"), "profile registration")
  assert.deepEqual(h.profiles.get("relay-worker"), { system: "My own agent", hidden: false })
})

test("a disposed Relay instance no longer authorizes work in its location", async (t) => {
  const h = await harness(t)
  const directory = h.ctx.location.directory
  try {
    h.channel.push({ type: "plugin.updated" })
    await waitFor(() => ACTIVE_LOCATIONS.has(directory), "registered hooks")
  } finally {
    await h.cleanup()
  }
  assert.equal(ACTIVE_LOCATIONS.has(directory), false)
})

test("a later plugin update refreshes the inherited permissions", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  h.channel.push({ type: "plugin.updated" })
  await waitFor(() => h.profiles.has("relay-worker"), "profile registration")
  const deny = { action: "glob", resource: "*", effect: "deny" }
  h.profiles.get("build").permissions.push(deny)
  h.channel.push({ type: "plugin.updated" })
  await waitFor(() => h.profiles.get("relay-worker")?.permissions.includes(deny), "refreshed Build rule")
})

test("hidden profiles inherit the configured default's ordered permissions, including exceptions", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  const permissions = [
    { action: "edit", resource: "*", effect: "deny" },
    { action: "edit", resource: "fixture.txt", effect: "allow" },
    { action: "read", resource: "private", effect: "ask" },
  ]
  h.profiles.set("custom", { permissions })
  h.ctx.agent.list = async () => ({ data: [{ id: "custom" }, { id: "build" }] })
  h.channel.push({ type: "plugin.updated" })
  await waitFor(() => h.profiles.has("relay-worker"), "profile registration")
  assert.deepEqual(h.profiles.get("relay-worker").permissions.slice(0, permissions.length), permissions)
})

test("Relay registers hidden profiles without widening Build permissions or changing the switcher", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  h.channel.push({ type: "plugin.updated" })
  await waitFor(() => h.profiles.has("relay-worker"), "profile registration")
  for (const role of ["worker", "reviewer", "fixer"]) {
    const profile = h.profiles.get(`relay-${role}`)
    assert.equal(profile?.hidden, true, role)
    assert.match(profile.system, new RegExp(role))
    assert.deepEqual(profile.permissions[0], h.profiles.get("build").permissions[0])
    assert.equal(profile.permissions.some(rule => rule.action === "shell" && rule.effect === "deny"), role === "reviewer")
    assert.equal(profile.permissions.some(rule => rule.action === "edit" && rule.effect === "deny"), role === "reviewer")
  }
  assert.deepEqual([...h.profiles].filter(([, a]) => !a.hidden).map(([id]) => id), ["build", "plan"])
  assert.equal(h.profiles.get("build").permissions.length, 1)
})

test("the stage hook uses the stored role for custom agents in another plugin instance", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  const hook = h.toolHooks[0]
  for (const role of ["worker", "fixer", "reviewer", undefined]) {
    h.ctx.session.get = async () => ({
      location: { directory: h.root }, metadata: { relay: { parentSessionID: "parent", role } },
    })
    const call = (tool, input = {}) => hook({ tool, input, sessionID: "remote", agent: "custom" })
    for (const tool of ["shell", "bash", "execute"]) {
      if (role === "worker" || role === "fixer") await call(tool)
      else await assert.rejects(() => call(tool), /can leave or extend the stage/)
    }
    await assert.rejects(() => call("cd"), /can leave or extend the stage/)
    await assert.rejects(() => call("write", { path: "../outside" }), /outside the stage/)
  }
})

test("the Plan-only hook appends the shared contract and leaves other agents alone", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  assert.equal(h.hooks.length, 1)

  const planInput = { agent: PLAN_AGENT, system: [] }
  await h.hooks[0](planInput)
  assert.equal(planInput.system.length, 1)
  assert.match(planInput.system[0].text, /```relay-plan/)
  assert.doesNotMatch(planInput.system[0].text, /tell the user to enter \/relay-run/)
  assert.match(planInput.system[0].text, /terminal.*\/relay-run.*idle/i)
  assert.match(planInput.system[0].text, /dependsOn/)
  await h.hooks[0](planInput)
  assert.equal(planInput.system.length, 1, "the contract must not be duplicated")

  const buildInput = { agent: "build", system: [] }
  await h.hooks[0](buildInput)
  assert.equal(buildInput.system.length, 0)
})

async function initialPlan(t, overrides = {}) {
  const h = await harness(t, {
    messages: [{ id: "first", type: "user", text: "Add the v2 marker", time: { created: 1001 } }],
    sessionInfo: { agent: PLAN_AGENT },
    ...overrides,
  })
  t.after(h.cleanup)
  await h.planRequest()
  h.transcript.push(planAssistant("answer", planText))
  return h
}

test("/relay-run binds the visible revision, gates once and hands the staged result to Build", async t => {
  const h = await initialPlan(t, { result: { ...relayResult(), applyReceipt: { changed: true } } })
  h.transcript.push({ id: "revision", type: "user", text: "Уточни план" })
  await h.planRequest()
  h.transcript.push(planAssistant("last", planText.replace("Do it", "Revised")))
  const request = runRequest("parent", h.transcript)
  const replies = await Promise.all([h.run(request), h.run(request)])
  assert.equal(replies.filter(r => r.error).length, 1)
  await waitFor(() => h.synthetics.some(s => s.resume), "Build handoff")
  assert.match((await h.run(request)).error, /idle Plan/)
  assert.equal(h.info.agent, "build")
  assert.equal(h.runs.length, 1)
  assert.equal(h.runs[0].plan.task, "Уточни план")
  assert.equal(h.runs[0].plan.steps[0].title, "Revised")
  assert.deepEqual(h.synthetics.map(s => s.description), ["Relay · Changes staged"])
  assert.match(h.synthetics[0].text, /Relay staged the reviewed changes.*\nrelay: approved/)
  assert.equal(planHash(h.runs[0].plan), request.planHash)
  assert.deepEqual(h.updates, [DENY_ALL_PERMISSIONS, []])
  assert.deepEqual(h.forms, [])
})

test("the staged handoff keeps log paths and review evidence, with only one wake even on overflow", async t => {
  const advisories = Array.from({ length: 12 }, (_, i) => ({
    id: `F${i}`, severity: "low", summary: "x".repeat(150), file: "a.js",
  }))
  const h = await initialPlan(t, { result({ onCheckLog }) {
    onCheckLog("relay: final test: pass; log /checks/test.log")
    return { ...relayResult(), advisories, applyReceipt: { changed: true } }
  } })
  await accepted(h)
  await waitFor(() => h.synthetics.some(s => s.resume), "handoff after review details")
  assert.equal(h.synthetics.filter(s => s.resume).length, 1)
  assert.ok(h.synthetics.at(-1).resume)
  assert.ok(h.synthetics.every(s => s.text.length <= 1500))
  const text = h.synthetics.map(s => s.text).join("\n")
  assert.match(text, /\/checks\/test\.log/)
  for (const { id } of advisories) assert.equal(text.split(`[${id}]`).length, 2)
})

test("failed checks produce one error with the log path and never resume Build", async t => {
  const h = await initialPlan(t, { result({ onCheckLog }) {
    onCheckLog("relay: final test: fail; log /checks/failed.log")
    throw new RelayError("fix_exhausted", "no repairs left")
  } })
  await accepted(h)
  await waitFor(() => h.synthetics.length, "failure")
  assert.deepEqual(h.synthetics.map(s => s.description), ["Relay · Run failed"])
  assert.equal(h.synthetics[0].resume, false)
  assert.match(h.synthetics[0].text, /fix_exhausted.*\n.*\/checks\/failed\.log/)
})

test("a busy Build receives the staged report without resuming", async t => {
  const h = await initialPlan(t, { result() {
    h.info.time.busy = Date.now()
    return { ...relayResult(), applyReceipt: { changed: true } }
  } })
  await accepted(h)
  await waitFor(() => h.synthetics.length, "manual handoff")
  assert.equal(h.synthetics.length, 1)
  assert.equal(h.synthetics[0].resume, false)
  assert.match(h.synthetics[0].text, /Continue delivery manually\.\nrelay: approved/)
})

test("Plan text, a form reply and a normal Build switch do not authorize or interrupt anything", async t => {
  const h = await initialPlan(t)
  h.transcript.at(-1).content[0].text = "/relay-run\n" + planText
  h.reply("form_1", "run")
  h.info.time.busy = 100
  assert.match((await h.run()).error, /idle Plan/)
  h.select("build", PLAN_AGENT)
  await waitFor(() => h.disposals.length === 1, "ordinary exit")
  assert.deepEqual([h.runs, h.forms, h.updates, h.interrupts, h.synthetics], [[], [], [], [], []])
})

test("manual idle exit discards the Plan snapshot without opening a form", async t => {
  const h = await initialPlan(t)
  const request = runRequest("parent", h.transcript)
  await h.ctx.session.switchAgent({ sessionID: "parent", agent: "build" })
  await waitFor(() => h.disposals.length === 1, "idle Plan exit")
  assert.match((await h.run(request)).error, /idle Plan/)
  assert.deepEqual([h.forms, h.runs, h.updates, h.synthetics], [[], [], [], []])
})

test("/relay-run never approves a stale view or an edited checkout", async t => {
  const h = await initialPlan(t)
  const request = runRequest("parent", h.transcript)
  h.transcript.at(-1).content[0].text = planText.replace("Here is", "Changed")
  assert.match((await h.run(request)).error, /transcript changed/)
  assert.match((await h.run({ ...runRequest("parent", h.transcript), planHash: "0".repeat(64) })).error, /transcript changed/)
  await writeFile(path.join(h.root, "app.txt"), "outside edit\n")
  assert.match((await h.run()).error, /source_changed/)
  assert.equal(h.info.agent, PLAN_AGENT)
  assert.deepEqual([h.runs, h.forms, h.updates], [[], [], []])
  h.transcript.push({ id: "next", type: "user", text: "wait" })
  assert.throws(() => runRequest("parent", h.transcript), /final relay-plan/)
})

test("/relay-run rechecks the proposal after switching even without a switch event", async t => {
  const h = await initialPlan(t)
  h.ctx.session.switchAgent = async ({ agent }) => {
    if (agent === PLAN_AGENT) return h.select(PLAN_AGENT, "build")
    h.recordSwitch("build", PLAN_AGENT)
    h.info.agent = "build"
    h.transcript[1].content[0].text = planText.replace("Do it", "Other plan")
  }
  assert.match((await h.run()).error, /plan changed/)
  assert.equal(h.updates.length, 2)
  assert.match(h.synthetics.at(-1).text, /plan changed/)
  assert.deepEqual([h.runs, h.forms, h.info.permissions], [[], [], []])
})

test("/relay-run refuses a newer user turn even when the approved block survives", async t => {
  const h = await initialPlan(t)
  const update = h.ctx.session.update
  h.ctx.session.update = async input => {
    await update(input)
    if (input.permissions === DENY_ALL_PERMISSIONS) {
      h.transcript.push({ id: "stop", type: "user", text: "Wait", time: { created: 1300 } })
    }
  }
  assert.match((await h.run()).error, /plan changed/)
  assert.deepEqual([h.runs, h.forms, h.info.permissions], [[], [], []])
})

async function refused(h, reason) {
  const { error } = await h.run()
  assert.match(error, reason)
  assert.equal(h.info.agent, PLAN_AGENT)
  assert.deepEqual([h.runs, h.updates, h.forms, h.interrupts], [[], [], [], []])
}

async function accepted(h) {
  assert.deepEqual(await h.run(), {})
  await waitFor(() => h.runs.length === 1 && h.updates.length === 2, "one run and permission restore")
  assert.deepEqual(h.updates, [DENY_ALL_PERMISSIONS, []])
  assert.deepEqual(h.forms, [])
}

function duringGate(h, change) {
  const update = h.ctx.session.update
  h.ctx.session.update = async input => {
    await update(input)
    if (input.permissions === DENY_ALL_PERMISSIONS) await change()
  }
}

// Inspect the actual instructions handed to the worker before its first prompt.
async function workerRules(h) {
  await accepted(h)
  h.channel.push({ type: "plugin.updated" })
  await waitFor(() => h.profiles.has("relay-worker"), "worker registration")
  h.ctx.agent.list = async () => ({ data: [...h.profiles].map(([id, profile]) => ({ id, ...profile })) })
  h.ctx.session.create = async input => ({ ...input, id: "worker" })
  let rules
  h.ctx.session.instructions = { entry: { put: async ({ value }) => {
    rules = value
    throw new Error("captured worker instructions")
  } } }
  const { createHost, plan } = h.runs[0]
  await assert.rejects(createHost(h.root).work({ plan, step: plan.steps[0] }), /captured worker instructions/)
  return rules
}

test("the first Plan request waits for the switch snapshot before the model can answer", async t => {
  const saved = new Map()
  const h = await harness(t, { storage: {
    remove: async key => saved.delete(key),
    set: async (key, value) => saved.set(key, value),
  } })
  t.after(h.cleanup)
  h.channel.push({ type: "plugin.updated" })
  await waitFor(() => h.profiles.has("relay-worker"), "creation processed")
  const gate = Promise.withResolvers()
  const context = h.ctx.session.context
  let reading = false
  h.ctx.session.context = async input => {
    reading = true
    await gate.promise
    return context(input)
  }
  h.select(PLAN_AGENT, "build")
  await waitFor(() => reading, "switch waiting on transcript")
  const request = h.planRequest()
  setImmediate(gate.resolve)
  await request
  assert.equal(saved.size, 1)
  await accepted(h)
})

test("a missing checkpoint after reload refuses in Plan without switching or creating a session", async t => {
  const h = await initialPlan(t)
  await h.reload()
  const before = structuredClone(h.transcript)
  await refused(h, /No verified Plan snapshot.*same session/)
  assert.deepEqual(h.transcript, before)
  h.transcript.push({ id: "revision", type: "user", text: "Уточни план" })
  await h.planRequest()
  h.transcript.push(planAssistant("last", planText.replace("Do it", "Revised")))
  await accepted(h)
  assert.equal(h.runs[0].plan.task, "Уточни план")
  assert.equal(h.runs[0].plan.steps[0].title, "Revised")
})

test("direct Plan start can bind a live user prompt when the plugin missed creation", async t => {
  const h = await initialPlan(t, { creationEvent: false })
  await accepted(h)
})

async function existingPlan(t, options = {}) {
  const h = await harness(t, {
    creationEvent: false,
    messages: [
      { id: "old", type: "user", text: "Earlier question" },
      planAssistant("prev", planText),
    ],
    ...options,
  })
  t.after(h.cleanup)
  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "snapshot on switch")
  h.transcript.push({ id: "revision", type: "user", text: "Revise" })
  await h.planRequest()
  h.transcript.push(planAssistant("last", planText))
  return h
}

test("a live Plan switch in an existing session binds the new request and its instructions", async t => {
  const h = await existingPlan(t)
  assert.ok((await workerRules(h)).endsWith(h.defaultRules))
  assert.equal(h.runs[0].plan.task, "Revise")
  assert.equal(h.workspaces, 1)
})

test("a reattached session cannot refresh its snapshot around an edit during the gate", async t => {
  const h = await existingPlan(t)
  duringGate(h, () => writeFile(path.join(h.root, "outside.txt"), "not approved"))
  assert.match((await h.run()).error, /source_changed/)
  assert.equal(h.info.agent, PLAN_AGENT)
  assert.deepEqual(h.updates, [DENY_ALL_PERMISSIONS, []])
  assert.deepEqual(h.runs, [])
})

test("a different session creation time breaks a live reattachment", async t => {
  const h = await existingPlan(t)
  h.info.time.created++
  await refused(h, /session changed/)
})

test("a superseded direct Plan entry cannot be run even before its switch event arrives", async t => {
  const h = await initialPlan(t)
  duringGate(h, () => h.recordSwitch(PLAN_AGENT, "build"))
  assert.match((await h.run()).error, /stale_plan_entry/)
  assert.equal(h.info.agent, PLAN_AGENT)
  assert.deepEqual([h.runs, h.info.permissions], [[], []])
})

async function savedPlan(t, { initial = false, finish = true } = {}) {
  const records = new Map()
  const storage = {
    get: async key => records.get(key),
    set: async (key, value) => records.set(key, structuredClone(value)),
    remove: async key => records.delete(key),
  }
  const h = await harness(t, {
    storage, sessionInfo: { agent: PLAN_AGENT },
    beforeBaseline: root => writeFile(path.join(root, ".git/info/exclude"), "AGENTS.md\n"),
    ...(initial ? { messages: [{ id: "first", type: "user", text: "Add the v2 marker" }] } : {}),
  })
  t.after(h.cleanup)
  const file = path.join(h.root, "AGENTS.md")
  await writeFile(file, "private policy\n")
  const system = [{ type: "text", metadata: { experimental: { instructions: [
    { key: "core/instructions", text: `Instructions from: ${file}\nprivate policy\n` },
  ] } } }]
  if (initial) {
    await h.planRequest({ system })
    h.transcript.push(planAssistant("answer", planText))
  } else await h.enterPlanWithRules({ system })
  const event = (type, seq, data = {}) => h.channel.push({
    type, durable: { aggregateID: "parent", seq }, data: { sessionID: "parent", ...data },
  })
  await waitFor(() => records.size === 1, "entry snapshot")
  if (finish) {
    event("session.execution.succeeded", 11)
    await waitFor(() => [...records.values()].some(r => JSON.parse(r.raw).seq === 11), "complete Plan checkpoint")
  }
  assert.doesNotMatch(JSON.stringify([...records]), /private policy|Add the v2 marker|Here is the plan/)
  await h.reload()
  h.ctx.session.switchAgent = async ({ agent }) => {
    const previous = h.info.agent
    h.info.agent = agent
    h.recordSwitch(agent, previous)
    event("session.agent.selected", h.seq ?? 12, { agent, previous })
  }
  return Object.assign(h, { file, records, system, event })
}

test("a revised plan can survive a second reload without restoring the previous approval", async t => {
  const h = await savedPlan(t)
  const old = runRequest("parent", h.transcript)
  h.transcript.push({ id: "revision", type: "user", text: "Revise" })
  await h.planRequest({ system: h.system })
  h.transcript.push(planAssistant("last", planText.replace("Do it", "Revised")))
  h.event("session.execution.succeeded", 21)
  await waitFor(() => [...h.records.values()].some(r => JSON.parse(r.raw).seq === 21), "revised checkpoint")
  await h.reload()
  h.seq = 22
  assert.match((await h.run(old)).error, /transcript changed/)
  await accepted(h)
  assert.equal(h.runs[0].plan.task, "Revise")
  assert.equal(h.runs[0].plan.steps[0].title, "Revised")
})

for (const initial of [false, true]) {
  test(`reload preserves the exact ${initial ? "initial" : "switched"} plan and requires a fresh approval`, async t => {
    const h = await savedPlan(t, { initial })
    await accepted(h)
    assert.equal(planHash(h.runs[0].plan), planHash(parseNativePlan(planText, { task: "Add the v2 marker" })))
    assert.equal(h.records.size, 0)
    assert.equal(h.info.agent, "build")
  })
}

for (const change of ["draft", "sequence gap", "other branch", "other HEAD", "rules", "corrupt", "expired", "changed plan"]) {
  test(`after reload ${change} leaves Plan usable and starts no worker`, async t => {
    const h = await savedPlan(t, { finish: change !== "draft" })
    const [stored] = h.records.values()
    if (change === "other branch") git(h.root, "branch", "-m", "other")
    if (change === "other HEAD") git(h.root, "commit", "--allow-empty", "-m", "same tree")
    if (change === "rules") await writeFile(h.file, "new policy")
    if (change === "changed plan") h.transcript.at(-1).content[0].text = planText.replace("Do it", "Do more")
    if (change === "corrupt") stored.raw += " "
    if (change === "expired") {
      stored.raw = JSON.stringify({ ...JSON.parse(stored.raw), saved: 1 })
      stored.checksum = rulesDigest(stored.raw)
    }
    if (change === "sequence gap") h.seq = 14
    const { error } = await h.run()
    assert.match(error, /snapshot|saved Plan|instruction state|plan changed/)
    assert.equal(h.info.agent, PLAN_AGENT)
    assert.deepEqual([h.updates, h.forms, h.runs], [[], [], []])
    if (change !== "sequence gap") assert.equal(h.transcript.at(-1).type, "assistant")
  })
}

test("a rule change during recovery releases the gate and restores Plan", async t => {
  const h = await savedPlan(t)
  duringGate(h, () => writeFile(h.file, "new policy"))
  assert.match((await h.run()).error, /instruction state/)
  assert.deepEqual(h.updates, [DENY_ALL_PERMISSIONS, []])
  assert.equal(h.info.agent, PLAN_AGENT)
  assert.deepEqual(h.runs, [])
})

test("a busy Build turn racing the switch is neither interrupted nor overwritten", async t => {
  const h = await initialPlan(t)
  const select = h.ctx.session.switchAgent
  h.ctx.session.switchAgent = async input => {
    await select(input)
    h.info.time.busy = 100
  }
  assert.match((await h.run()).error, /idle Build/)
  assert.equal(h.info.agent, "build")
  assert.deepEqual([h.runs, h.interrupts, h.updates], [[], [], []])
})

test("a manual exit invalidates an old plan, and a new entry can run a new proposal", async t => {
  const h = await initialPlan(t)
  const old = runRequest("parent", h.transcript)
  h.select("build", PLAN_AGENT)
  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 2, "new Plan entry")
  assert.match((await h.run(old)).error, /final relay-plan/)
  h.transcript.push({ id: "next", type: "user", text: "Next task" })
  await h.planRequest()
  h.transcript.push(planAssistant("new", planText))
  await accepted(h)
  assert.equal(h.runs[0].plan.task, "Next task")
})

test("unknown automatic checks refuse before switching or dispatching a worker", async (t) => {
  const h = await harness(t, { options: { ...options, checks: "auto" } })
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  await refused(h, /Set options.checks explicitly/)
})

test("automatic checks detected during preflight are the commands sent to the run", async (t) => {
  const h = await harness(t, {
    options: { ...options, checks: "auto" },
    async beforeBaseline(root) {
      await writeFile(path.join(root, "go.mod"), "module example.com/fixture\n")
      git(root, "add", "go.mod")
      git(root, "commit", "-m", "Go module")
    },
  })
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  await accepted(h)
  assert.deepEqual(h.runs[0].config.checks, [{ name: "test", command: "go test ./...", kind: "test" }])
})

test("explicit confirmation runs the workspace relay and restores the parent session", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  await h.enterPlanWithRules()
  await accepted(h)

  const run = h.runs[0]
  assert.equal(run.workspace.root, h.root)
  assert.deepEqual(run.plan.steps[0], steps[0])
  assert.equal(run.config.maxSteps, 12)
  assert.deepEqual(run.config.checks, options.checks)
  assert.equal(typeof run.createHost, "function")

  // The parent is locked down during the run and restored afterwards.
  assert.deepEqual(h.updates[0], DENY_ALL_PERMISSIONS)
  assert.deepEqual(h.updates[1], [])

  await waitFor(() => h.synthetics.some(({ text }) => /relay: approved/.test(text)), "approval receipt")
  assert.deepEqual(h.synthetics.map(s => s.description), ["Relay · No changes to stage"])
  await waitFor(() => h.workspaces === 1 && h.runs.length === 1, "single workspace")

  // No synthetic in this flow may resume/wake the Build agent.
  assert.ok(h.synthetics.every(({ resume }) => resume === false))
})

test("source edits during dispatch restore the exact previous permissions", async t => {
  const permissions = [{ action: "read", resource: "private", effect: "deny" }]
  const h = await initialPlan(t, { sessionInfo: { agent: PLAN_AGENT, permissions } })
  duringGate(h, () => writeFile(path.join(h.root, "app.txt"), "outside edit"))
  assert.match((await h.run()).error, /source_changed/)
  assert.deepEqual(h.updates, [DENY_ALL_PERMISSIONS, permissions])
  assert.equal(h.info.agent, PLAN_AGENT)
  assert.deepEqual(h.runs, [])
})

test("an ambiguous latest block is rejected instead of falling back to an older plan", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan workspace snapshot")
  await h.planRequest()
  h.transcript.push({
    id: "a2",
    type: "assistant",
    agent: PLAN_AGENT,
    finish: "stop",
    time: { created: 1100, completed: 1101 },
    content: [{ type: "text", text: "```relay-plan\n{not json}\n```" }],
  })
  assert.throws(() => h.run(), SyntaxError)
  assert.deepEqual([h.runs, h.updates], [[], []])
})

test("leaving Plan never takes a fallback source snapshot", async (t) => {
  const h = await harness(t, {
    workspaceError: new RelayError("snapshot_failed", "fixture snapshot failed"),
  })
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.synthetics.some(({ text }) => /fixture snapshot failed/.test(text)), "entry snapshot failure")
  await refused(h, /No source snapshot/)
  assert.equal(h.workspaces, 1, "the leave path did not open a fresh workspace")
  assert.equal(h.forms.length, 0)
  assert.equal(h.updates.length, 0)
  assert.equal(h.runs.length, 0)
})

test("a failed source check at Plan entry cannot be revived by cleaning before exit", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  const file = path.join(h.root, "app.txt")
  await writeFile(file, "dirty at entry\n")
  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.synthetics.some(({ text }) => /source (directory )?changed/.test(text)), "entry source refusal")

  await writeFile(file, "v1\n")
  await h.planRequest()
  await refused(h, /No source snapshot/)
  assert.ok(h.synthetics.every(({ resume }) => resume === false))
})

test("a failed parent-session lock offers nothing", async (t) => {
  const h = await harness(t, { updateFails: 1 })
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan snapshot")
  await h.planRequest()
  assert.match((await h.run()).error, /could not lock the parent session/)
  assert.equal(h.info.agent, PLAN_AGENT)
  assert.equal(h.forms.length, 0)
  assert.equal(h.updates.length, 0)
  assert.equal(h.runs.length, 0)
})

test("a failed restore keeps the Build agent gated and reports it", async (t) => {
  const h = await harness(t, { restoreFails: 1 })
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan snapshot")
  await h.planRequest()
  duringGate(h, () => h.transcript.push({ id: "stop", type: "user", text: "Stop" }))
  assert.match((await h.run()).error, /plan changed/)
  await waitFor(
    () => h.synthetics.some(({ text }) => /could not restore Build permissions/.test(text)),
    "restore failure receipt",
  )
  assert.deepEqual(h.info.permissions, DENY_ALL_PERMISSIONS, "the fail-closed lock remains")
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("a switch event without previous is resolved from the transcript", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan workspace snapshot")
  await h.planRequest()
  // The host omitted `previous` on the Build event; the native switch message
  // recorded by the host still names Plan as the source.
  h.recordSwitch("build", PLAN_AGENT)
  h.select("build", undefined, { record: false })
  await waitFor(() => h.disposals.length === 1, "manual exit")
  assert.equal(h.runs.length, 0)
})

test("role-session agent events are ignored", async (t) => {
  const h = await harness(t, { sessionInfo: { metadata: { relay: { parentSessionID: "parent", role: "worker" } } } })
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  h.select("build", PLAN_AGENT)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(h.forms.length, 0)
  assert.equal(h.synthetics.length, 0)
})

test("a host without the tool boundary hook refuses to dispatch", async (t) => {
  const h = await harness(t, { omitToolHook: true })
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan snapshot")
  await refused(h, /host_tool_hook_unavailable/)
})

test("invalid plugin options are reported on the handoff instead of running", async (t) => {
  const h = await harness(t, { options: { roles: {} } })
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  await refused(h, /invalid_config/)
})

/** A completed Plan assistant message with the host's provenance fields. */
function planAssistant(id, text, overrides = {}) {
  return {
    id,
    type: "assistant",
    agent: PLAN_AGENT,
    finish: "stop",
    time: { created: 1200, completed: 1201 },
    content: [{ type: "text", text }],
    ...overrides,
  }
}

test("selection is bound to the current Plan entry and preserves dependsOn", () => {
  const entry = { id: "sw1", type: "agent-switched", agent: PLAN_AGENT, previous: "build" }
  const selected = selectNativePlan(
    [
      entry,
      { id: "u1", type: "user", text: "First task" },
      planAssistant("a1", planText),
      { id: "u2", type: "user", text: "Looks good" },
      planAssistant("a2", "Ready when you are."),
    ],
    { maxSteps: 12, entry: { messageID: "sw1" } },
  )
  assert.equal(selected.messageID, "a1")
  assert.equal(selected.entryID, "sw1")
  assert.equal(selected.task, "First task")
  assert.deepEqual(selected.plan.steps[0].dependsOn, [])

  const twoSteps = planBlock([
    { id: "S1", title: "One", scope: "a", acceptance: ["a"], dependsOn: [] },
    { id: "S2", title: "Two", scope: "b", acceptance: ["b"], dependsOn: ["S1"] },
  ])
  assert.deepEqual(
    selectNativePlan(
      [entry, { id: "u1", type: "user", text: "Two-step task" }, planAssistant("a1", twoSteps)],
      { entry: { messageID: "sw1" } },
    ).plan.steps[1].dependsOn,
    ["S1"],
  )

  // An intermediate tool-step message is not a final structured response.
  const final = selectNativePlan(
    [
      entry,
      { id: "u1", type: "user", text: "Two-step task" },
      planAssistant("a1", "```relay-plan\n{}\n```", { finish: "tool-calls" }),
      planAssistant("a2", twoSteps),
    ],
    { entry: { messageID: "sw1" } },
  )
  assert.equal(final.messageID, "a2")

  assert.throws(
    () =>
      selectNativePlan(
        [
          entry,
          { id: "u1", type: "user", text: "Duplicate" },
          planAssistant("a1", `\`\`\`relay-plan\n${JSON.stringify({ steps })}\n\`\`\`\n\`\`\`relay-plan\n${JSON.stringify({ steps })}\n\`\`\``),
        ],
        { entry: { messageID: "sw1" } },
      ),
    /not usable/,
  )
})

test("only a completed, native Plan response inside the entry is selected", () => {
  const entry = { id: "sw1", type: "agent-switched", agent: PLAN_AGENT, previous: "build" }
  const user = { id: "u1", type: "user", text: "Plan it" }

  // A Build-authored response with the same fence is not a Plan response.
  assert.equal(
    selectNativePlan([entry, user, planAssistant("a1", planText, { agent: "build" })], {
      entry: { messageID: "sw1" },
    }),
    null,
  )
  // A response after the native Plan exit belongs to Build, even if the
  // transcript still sits inside the observed window.
  assert.equal(
    selectNativePlan(
      [
        entry,
        user,
        planAssistant("a1", planText),
        { id: "sw2", type: "agent-switched", agent: "build", previous: PLAN_AGENT, time: { created: 1202 } },
        planAssistant("a2", planText, { agent: "build" }),
      ],
      { entry: { messageID: "sw1" } },
    ).messageID,
    "a1",
    "the plan before Plan exit is the last legitimate plan",
  )
  for (const completed of [1201, 1202]) {
    assert.equal(selectNativePlan([
      { ...entry, time: { created: 1198 } },
      { ...user, time: { created: 1199 } },
      planAssistant("late", planText, { time: { created: 1200, completed } }),
      { id: "sw2", type: "agent-switched", agent: "build", previous: PLAN_AGENT, time: { created: 1201 } },
    ], { entry: { messageID: "sw1" } }), null, "completion must precede Plan exit")
  }
  assert.equal(
    selectNativePlan(
      [
        entry,
        user,
        { id: "sw2", type: "agent-switched", agent: "build", previous: PLAN_AGENT },
        planAssistant("a2", planText, { agent: "build" }),
      ],
      { entry: { messageID: "sw1" } },
    ),
    null,
  )
  // An unfinished or errored response is withdrawn, not an approved plan.
  assert.equal(selectNativePlan([
    entry, user, planAssistant("a1", planText),
    planAssistant("a2", planText.slice(0, -5), { finish: "length" }),
  ], { entry: { messageID: "sw1" } }), null, "an interrupted revision cannot resurrect the previous plan")
  assert.equal(selectNativePlan([entry, user, planAssistant("a1", planText, { finish: "length" })], { entry: { messageID: "sw1" } }), null)
  assert.equal(
    selectNativePlan([entry, user, planAssistant("a1", planText, { time: { created: 1 } })], { entry: { messageID: "sw1" } }),
    null,
    "an unsettled assistant message is not complete",
  )
  assert.equal(
    selectNativePlan([entry, user, planAssistant("a1", planText, { error: { message: "aborted" } })], { entry: { messageID: "sw1" } }),
    null,
  )
})

test("a plan from an earlier Plan entry is never selected", () => {
  const messages = [
    { id: "sw1", type: "agent-switched", agent: PLAN_AGENT, previous: "build" },
    { id: "u1", type: "user", text: "Old task" },
    planAssistant("a1", planText),
    { id: "sw2", type: "agent-switched", agent: PLAN_AGENT, previous: "build" },
    { id: "u2", type: "user", text: "New task with no plan yet" },
    planAssistant("a2", "Still thinking."),
  ]
  assert.equal(selectNativePlan(messages, { entry: { messageID: "sw2" } }), null)
  // Without an observed entry the handoff is refused rather than searching the
  // whole transcript for an older plan.
  assert.throws(() => selectNativePlan(messages.slice(1, 3)), /no current Plan entry/)
  assert.throws(() => selectNativePlan(messages, { entry: null }), /no current Plan entry/)
})

test("busy detection compares the latest busy and idle timestamps", () => {
  assert.equal(isBusy({ time: { busy: 2, idle: 1 } }), true)
  assert.equal(isBusy({ time: { busy: 1, idle: 2 } }), false)
  assert.equal(isBusy({ time: { idle: 2 } }), false)
  assert.equal(isBusy(null), false)
})

test("the rules bound to a plan come from the request that produced it", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  const firstRules = "Instructions from: /repo/AGENTS.md\nFIRST_RULE"
  const laterRules = "Instructions from: /repo/AGENTS.md\nLATER_RULE"
  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan workspace snapshot")
  await h.planRequest({
    system: [
      { type: "text", text: "base system" },
      {
        type: "text",
        text: firstRules,
        metadata: { experimental: { instructions: [{ key: "core/instructions", text: firstRules }] } },
      },
    ],
  })

  // A later Plan turn without a plan block must not replace the rules the
  // accepted plan was written under.
  h.transcript.push(
    { id: "u2", type: "user", text: "Also mention the docs" },
    { id: "a2", type: "assistant", finish: "stop", content: [{ type: "text", text: "Anything else?" }] },
  )
  await h.planRequest({
    messages: h.transcript.slice(0, 4),
    system: [
      { type: "text", text: "base system" },
      {
        type: "text",
        text: laterRules,
        metadata: { experimental: { instructions: [{ key: "core/instructions", text: laterRules }] } },
      },
    ],
  })

  h.transcript.splice(-2)
  const rules = await workerRules(h)
  assert.ok(rules.includes(firstRules))
  assert.ok(!rules.includes(laterRules))
})

test("a Plan turn without readable instruction state offers nothing", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan workspace snapshot")
  await h.planRequest({ messages: [{ id: "different", type: "user", text: "Other turn" }] })
  await refused(h, /could not read the instruction state/)
})

test("rule captures are bound to the exact request anchor and policy tail", () => {
  const messages = [
    { id: "sw0", type: "agent-switched", agent: PLAN_AGENT },
    { id: "u1", type: "user", text: "Plan it" },
    planAssistant("a1", planText),
    { id: "u2", type: "user", text: "Later" },
    planAssistant("a2", "Chatter"),
  ]
  const captures = [
    { entryID: "sw0", anchorID: "u1", tail: [], supported: true, text: "FIRST" },
    { entryID: "sw0", anchorID: "u2", tail: [], supported: true, text: "SECOND" },
    { entryID: "sw1", anchorID: "u2", tail: [], supported: true, text: "OTHER_ENTRY" },
  ]
  assert.equal(resolveCapturedRules(captures, messages, "a1", "sw0").text, "FIRST")
  assert.equal(resolveCapturedRules(captures, messages, "a2", "sw0").text, "SECOND")
  assert.equal(resolveCapturedRules([], messages, "a1", "sw0"), null, "no capture means no handoff")
  assert.equal(resolveCapturedRules(captures, messages, "a1", "sw2"), null, "a capture from another Plan entry never applies")
  assert.equal(resolveCapturedRules(captures, messages, "a1", undefined), null, "an unbound entry never applies")
  assert.equal(
    resolveCapturedRules([{ entryID: "sw0", text: "UNPOSITIONED", supported: true, tail: [] }], messages, "a1", "sw0"),
    null,
    "an unanchored capture is never reused",
  )
  assert.equal(
    resolveCapturedRules([{ entryID: "sw0", anchorID: "u2", tail: [], supported: true, text: "SECOND" }], messages, "a1", "sw0"),
    null,
    "a capture that only postdates the plan must not be used",
  )
  assert.equal(
    resolveCapturedRules([{ entryID: "sw0", anchorID: "u1", tail: [], supported: false, text: "" }], messages, "a1", "sw0"),
    null,
    "an unsupported capture is a refusal",
  )

  // A request whose policy tail differs from the stored tail is not this request.
  const notice = {
    id: "s1",
    type: "system",
    text: "The instructions from /repo/AGENTS.md changed.",
    metadata: { notice: "instructions", instructionSources: ["core/instructions"] },
  }
  const withNotice = [messages[0], messages[1], notice, messages[2]]
  assert.equal(
    resolveCapturedRules([{ entryID: "sw0", anchorID: "u1", tail: [], supported: true, text: "FIRST" }], withNotice, "a1", "sw0"),
    null,
    "a policy update between the request and the plan invalidates the capture",
  )
})

test("the Plan hook keeps the host state part and appends the contract once", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  const system = [
    { type: "text", text: "base system" },
    {
      type: "text",
      text: "Instructions from: /repo/AGENTS.md\nPROJECT_RULE",
      metadata: {
        experimental: {
          instructions: [
            { key: "core/instructions", text: "Instructions from: /repo/AGENTS.md\nPROJECT_RULE" },
            { key: "core/environment", text: "<env>\n  Working directory: /repo\n</env>" },
          ],
        },
      },
    },
  ]
  const input = await h.planRequest({ system })
  assert.equal(input.system.length, 3)
  assert.equal(input.system[1].metadata.experimental.instructions.length, 2, "the host state is untouched")
  assert.match(input.system[2].text, /```relay-plan/)
})

test("source snapshots bind the workspace baseline tree and report a changed source", async () => {
  const workspace = { baseline: "b".repeat(40), verifySource: async () => {} }
  assert.deepEqual(await sourceSnapshot(workspace), { ok: true, tree: "b".repeat(40) })

  const changed = {
    baseline: "b".repeat(40),
    verifySource: async () => {
      throw new RelayError("source_changed", "the source directory changed since the workspace baseline")
    },
  }
  const result = await sourceSnapshot(changed)
  assert.equal(result.ok, false)
  assert.equal(result.tree, "b".repeat(40))
  assert.match(result.error, /source directory changed/)
})

test("chronological instruction updates are bound to the exact Plan request", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  const baseline = "Instructions from: /repo/AGENTS.md\nBASELINE_RULE"
  const system = [
    { type: "text", text: "base system" },
    {
      type: "text",
      text: baseline,
      metadata: { experimental: { instructions: [{ key: "core/instructions", text: baseline }] } },
    },
  ]

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan workspace snapshot")
  await h.planRequest({ system })

  h.transcript.push({ id: "u2", type: "user", text: "Also update the docs" })
  const notice = {
    id: "sys1",
    type: "system",
    text: "The instructions from /repo/AGENTS.md changed.\nLATE_RULE",
    metadata: { notice: "instructions", instructionSources: ["core/instructions"] },
  }
  h.transcript.push(notice)
  await h.planRequest({ system })
  h.transcript.push(
    planAssistant(
      "a2",
      planBlock([{ id: "S1", title: "Second plan", scope: "app.txt", acceptance: ["second"], dependsOn: [] }]),
    ),
  )

  const expected = `${baseline}\n\nInstruction update that applied during the approved Plan (in order):\n${notice.text}`
  assert.ok((await workerRules(h)).includes(expected))
})

test("nested guidance the planner read is part of the bound policy", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  const baseline = "Instructions from: /repo/AGENTS.md\nBASELINE_RULE"
  const system = [
    { type: "text", text: "base system" },
    {
      type: "text",
      text: baseline,
      metadata: { experimental: { instructions: [{ key: "core/instructions", text: baseline }] } },
    },
  ]
  const nested = {
    id: "nested1",
    type: "synthetic",
    text: "Instructions from: /repo/docs/AGENTS.md\nNESTED_RULE",
    metadata: { instruction: { paths: ["/repo/docs/AGENTS.md"] } },
  }

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan workspace snapshot")
  await h.planRequest({ system })
  h.transcript.push({ id: "u2", type: "user", text: "Use the docs rule" }, nested)
  await h.planRequest({ system })
  h.transcript.push(planAssistant("a2", planBlock(steps)))

  const expected = `${baseline}\n\nInstructions read during the approved Plan (in order):\n${nested.text}`
  assert.ok((await workerRules(h)).includes(expected))
})

test("Build agent notices after the plan do not change the request during dispatch", async t => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  const notice = (id, sources) => ({
    id, type: "system", text: `Instructions updated: ${sources.join(", ")}`,
    metadata: { notice: "instructions", instructionSources: sources },
  })
  duringGate(h, () => {
    h.transcript.push(notice("build", ["core/codemode", "core/skill-guidance", "core/agent"]))
    h.transcript.push(notice("tools", ["core/codemode", "core/skill-guidance"]))
  })
  assert.ok((await workerRules(h)).includes(h.defaultRules))
  assert.equal(h.runs[0].plan.task, "Add the v2 marker")
})

test("a real rule change after Plan still invalidates an approved plan", async t => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  duringGate(h, () => h.transcript.push({
    id: "rules", type: "system", text: "New policy",
    metadata: { notice: "instructions", instructionSources: ["core/agent", "core/instructions"] },
  }))
  assert.match((await h.run()).error, /instruction state/)
  await waitFor(() => h.updates.length === 2, "stale approval released")
  assert.equal(h.runs.length, 0)
})

test("a policy update between the request and its plan fails closed", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  await h.enterPlanWithRules()
  // The request was captured without this notice; the plan must not inherit
  // the earlier capture when the transcript gained policy afterwards.
  h.transcript.push({
    id: "sys-late",
    type: "system",
    text: "The instructions from /repo/AGENTS.md changed.\nTOO_LATE_RULE",
    metadata: { notice: "instructions", instructionSources: ["core/instructions"] },
  })
  h.transcript.push(planAssistant("a2", planText))

  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /could not read the instruction state/.test(text)),
    "uncaptured-request refusal",
  )
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("an unreadable applicable AGENTS.md refuses the handoff with its path", async (t) => {
  let agents
  let secret
  const h = await harness(t, {
    beforeBaseline: async (root) => {
      secret = `${root}-rule-secret`
      await writeFile(secret, "UNREADABLE_RULE\n")
      await chmod(secret, 0o000)
      agents = path.join(root, "AGENTS.md")
      await symlink(secret, agents)
    },
  })
  t.after(async () => {
    await h.cleanup()
    await chmod(secret, 0o600).catch(() => {})
    await rm(secret, { force: true }).catch(() => {})
  })

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan workspace snapshot")
  await h.planRequest()
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /cannot verify the applicable AGENTS\.md/.test(text)),
    "unreadable-rules refusal",
  )
  assert.ok(h.synthetics.some(({ text }) => text.includes(agents)), "the refusal names the unreadable file")
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("a readable AGENTS.md the host did not capture also refuses", async (t) => {
  const h = await harness(t, {
    beforeBaseline: async (root) => await writeFile(path.join(root, "AGENTS.md"), "UNCAPTURED_RULE\n"),
  })
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan workspace snapshot")
  await h.planRequest()
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /not part of the captured Plan rules/.test(text)),
    "uncaptured-rules refusal",
  )
  assert.equal(h.forms.length, 0)
})

test("an ordinary nested read whose only AGENTS.md is unreadable blocks dispatch", async (t) => {
  const nestedRead = () => [
    {
      id: "tool1",
      type: "assistant",
      agent: PLAN_AGENT,
      role: "assistant",
      content: [{ type: "tool-call", id: "call1", name: "read", input: { path: "pkg/deep/note.txt" } }],
    },
    {
      id: "tool2",
      type: "tool",
      role: "tool",
      content: [{ type: "tool-result", id: "call1", name: "read", result: { type: "text", value: "note" } }],
    },
  ]
  const systemFor = (root) => [
    { type: "text", text: "base system" },
    {
      type: "text",
      text: `Instructions from: ${path.join(root, "AGENTS.md")}\nROOT_RULE`,
      metadata: {
        experimental: {
          instructions: [{ key: "core/instructions", text: `Instructions from: ${path.join(root, "AGENTS.md")}\nROOT_RULE` }],
        },
      },
    },
  ]

  // Unreadable: the host injected nothing for the nested read, yet the file the
  // planner saw is right there and the only applicable rule is unreadable.
  let blockedRule
  const blocked = await harness(t, {
    beforeBaseline: async (root) => {
      await writeFile(path.join(root, "AGENTS.md"), "ROOT_RULE\n")
      await mkdir(path.join(root, "pkg/deep"), { recursive: true })
      await writeFile(path.join(root, "pkg/deep/note.txt"), "ordinary file\n")
      await writeFile(path.join(root, "pkg/deep/AGENTS.md"), "NESTED_RULE\n")
      // The fixture's rule is unreadable, so the snapshot must not need to open
      // it: the unreadable file is outside the tracked tree, like the existing
      // unreadable-root fixture.
      await writeFile(path.join(root, ".git/info/exclude"), "pkg/deep/AGENTS.md\n")
      blockedRule = path.join(root, "pkg/deep/AGENTS.md")
      await chmod(blockedRule, 0o000)
    },
  })
  t.after(async () => {
    await chmod(blockedRule, 0o644).catch(() => {})
    await blocked.cleanup()
  })
  // The planner can see the ordinary requested file; only the rule is unreadable.
  assert.equal(await readFile(path.join(blocked.root, "pkg/deep/note.txt"), "utf8"), "ordinary file\n")
  blocked.transcript.splice(2, 0, ...nestedRead())

  blocked.select(PLAN_AGENT, "build")
  await waitFor(() => blocked.workspaces === 1, "Plan workspace snapshot")
  await blocked.planRequest({ system: systemFor(blocked.root) })
  await refused(blocked, /cannot verify the applicable AGENTS/)
  await waitFor(
    () => blocked.synthetics.some(({ text }) => /cannot verify the applicable AGENTS\.md/.test(text)),
    "nested unreadable refusal",
  )
  assert.ok(
    blocked.synthetics.some(({ text }) => text.includes(blockedRule)),
    "the refusal names the silently skipped nested file",
  )
  assert.equal(blocked.forms.length, 0)
  assert.equal(blocked.runs.length, 0)

  // Readable control: the same ordinary read and layout allows dispatch.
  const allowed = await harness(t, {
    beforeBaseline: async (root) => {
      await writeFile(path.join(root, "AGENTS.md"), "ROOT_RULE\n")
      await mkdir(path.join(root, "pkg/deep"), { recursive: true })
      await writeFile(path.join(root, "pkg/deep/note.txt"), "ordinary file\n")
      await writeFile(path.join(root, "pkg/deep/AGENTS.md"), "NESTED_RULE\n")
    },
  })
  t.after(allowed.cleanup)
  allowed.transcript.splice(2, 0, ...nestedRead())

  allowed.select(PLAN_AGENT, "build")
  await waitFor(() => allowed.workspaces === 1, "Plan workspace snapshot")
  await allowed.planRequest({ system: systemFor(allowed.root) })
  await accepted(allowed)
})

test("a staged revert refuses the handoff", async (t) => {
  const h = await harness(t, { sessionInfo: { revert: { messageID: "a1" } } })
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan workspace snapshot")
  await h.planRequest()
  await refused(h, /has a staged or committed revert/)
})

test("structured cwd and compaction markers select the fail-closed guard", () => {
  // A moved cwd carries `location.directory`; a malformed marker still blocks.
  assert.deepEqual(contextTransition([{ type: "location-switched", location: { directory: "/new" } }]), {
    kind: "cwd",
    directory: "/new",
  })
  assert.deepEqual(contextTransition([{ type: "location-switched" }]), { kind: "cwd" })
  assert.deepEqual(contextTransition([{ type: "location-switched", location: {} }]), { kind: "cwd" })
  // A completed checkpoint removed the read provenance; running/unknown cannot be trusted.
  assert.deepEqual(contextTransition([{ type: "compaction", status: "completed" }]), {
    kind: "compaction",
    status: "completed",
  })
  assert.deepEqual(contextTransition([{ type: "compaction", status: "running" }]), {
    kind: "compaction",
    status: "running",
  })
  assert.deepEqual(contextTransition([{ type: "compaction" }]), { kind: "compaction" })
  // A failed compaction left the window intact, so it is not a checkpoint.
  assert.equal(contextTransition([{ type: "compaction", status: "failed" }]), null)
  // No structured marker: arbitrary text is never sniffed as a cwd change.
  assert.equal(
    contextTransition([{ type: "user", text: "The working directory has been changed to /elsewhere." }]),
    null,
  )
  assert.equal(contextTransition([]), null)
  assert.equal(contextTransition(null), null)
  // The receipt names the recovery: a fresh uncompacted session in the intended cwd.
  assert.match(
    transitionRefusal({ kind: "cwd", directory: "/new" }, "offer"),
    /Start a new session directly in the intended directory/,
  )
  assert.match(transitionRefusal({ kind: "compaction", status: "completed" }, "run"), /refusing to start/)
})

test("a native cwd change before leaving Plan refuses the handoff", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  // The host records a structured location switch when the session moves.
  h.transcript.push({ id: "loc1", type: "location-switched", location: { directory: `${h.root}-moved` } })
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /changed its working directory/.test(text)),
    "cwd refusal",
  )
  assert.ok(h.synthetics.some(({ text }) => text.includes(`${h.root}-moved`)), "the receipt names the new directory")
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
  assert.deepEqual(h.updates, [], "the gate is never applied")
})

test("a malformed location marker still fails closed", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  // `location` is required by the 2.5.1 schema; a missing directory is not a
  // reason to trust the transcript.
  h.transcript.push({ id: "locbad", type: "location-switched" })
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /changed its working directory/.test(text)),
    "malformed cwd refusal",
  )
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("a completed compaction checkpoint before leaving Plan refuses the handoff", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  h.transcript.push({ id: "comp1", type: "compaction", status: "completed", reason: "auto", summary: "summary" })
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /compaction checkpoint/.test(text)),
    "compaction refusal",
  )
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
  assert.deepEqual(h.updates, [], "the gate is never applied")
})

test("a compaction record without a status fails closed", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  h.transcript.push({ id: "compbad", type: "compaction" })
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /compaction checkpoint/.test(text)),
    "unknown compaction refusal",
  )
  assert.equal(h.forms.length, 0)
})

test("a fresh Plan entry after an earlier compaction still refuses", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  // First Plan entry, cancelled normally so the session is available again.
  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "first Plan snapshot")
  await h.planRequest()
  h.select("build", PLAN_AGENT)
  await waitFor(() => h.disposals.length === 1, "manual exit")

  // The context is compacted, then the user re-enters Plan and plans again.
  h.transcript.push({ id: "comp0", type: "compaction", status: "completed", reason: "auto", summary: "older" })
  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 2, "second Plan snapshot")
  h.transcript.push({ id: "u2", type: "user", text: "Plan the follow-up" })
  await h.planRequest()
  h.transcript.push(planAssistant("a2", planBlock(steps)))

  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /compaction checkpoint/.test(text)),
    "re-entry compaction refusal",
  )
  assert.equal(h.runs.length, 0)
})

for (const marker of [
  { type: "location-switched", location: { directory: "/elsewhere" } },
  { type: "compaction", status: "completed" },
]) {
  test(`a ${marker.type} during dispatch blocks execution`, async t => {
    const h = await initialPlan(t)
    duringGate(h, () => h.transcript.push({ id: "late", ...marker }))
    assert.match((await h.run()).error, /changed its working directory|compaction checkpoint/)
    assert.deepEqual(h.updates, [DENY_ALL_PERMISSIONS, []])
    assert.deepEqual(h.runs, [])
  })
}

test("lookalike user text is not treated as a native cwd change", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  // Only the host's structured `location-switched` message counts. A user
  // quoting the render text must not block a stable Plan session.
  h.transcript.push({ id: "text1", type: "user", text: "The working directory has been changed to /elsewhere." })
  await h.planRequest()
  h.transcript.push(planAssistant("new", planText))
  await accepted(h)
})

test("a failed compaction attempt does not block a stable Plan session", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  // The host keeps the context window when the summary fails, so this is not a
  // checkpoint and the stable plan still runs.
  h.transcript.push({ id: "compfail", type: "compaction", status: "failed", reason: "auto" })
  await accepted(h)
})

// --- working-directory provenance ------------------------------------------

test("freshness accepts the first turn and rejects a prior completed turn", () => {
  // First prompt, and a later model call of that same turn that already carries
  // the planner's reads, are both the first turn.
  assert.equal(freshRequest([{ role: "user", text: "Plan it" }]), true)
  assert.equal(
    freshRequest([
      { role: "user", text: "Plan it" },
      { role: "assistant", content: [{ type: "tool-call", id: "c", name: "read", input: { path: "x" } }] },
      { role: "tool", content: [{ type: "tool-result", id: "c", name: "read" }] },
    ]),
    true,
    "same-turn reads are not prior conversation",
  )
  // A second prompt after a completed assistant turn can follow a silent cd.
  assert.equal(
    freshRequest([
      { role: "user", text: "Earlier" },
      { role: "assistant", content: [{ type: "text", text: "Done" }] },
      { role: "user", text: "Now plan" },
    ]),
    false,
  )
  assert.equal(freshRequest([]), false, "no prompt")
  assert.equal(freshRequest([{ role: "assistant", content: [] }]), false, "no prompt")
  assert.equal(freshRequest(null), false)
})

test("creationAnchor only trusts a live clean session.created in this Location", () => {
  const host = "/repo"
  const base = {
    type: "session.created",
    location: { directory: host },
    data: { sessionID: "s1", location: { directory: host }, projectID: "p", slug: "s", version: "2.5.1" },
  }
  assert.deepEqual(creationAnchor(base, host), { sessionID: "s1", directory: host }, "clean creation is anchored")
  assert.equal(creationAnchor({ ...base, type: "session.forked" }, host), null, "a fork event is not a creation")
  assert.equal(
    creationAnchor({ ...base, data: { ...base.data, parentID: "parent" } }, host),
    null,
    "a forked/imported session inherits history",
  )
  assert.equal(
    creationAnchor({ ...base, data: { ...base.data, location: { directory: "/other" } } }, host),
    null,
    "a creation in another Location belongs to another instance",
  )
  assert.equal(
    creationAnchor({ ...base, location: { directory: "/other" } }, host),
    null,
    "an envelope that disagrees with the data location is malformed",
  )
  assert.deepEqual(
    creationAnchor(
      { ...base, data: { ...base.data, location: { directory: host, workspaceID: "w1" } } },
      host,
      "w1",
    ),
    { sessionID: "s1", directory: host },
    "the same workspace is anchored",
  )
  assert.equal(
    creationAnchor(
      { ...base, data: { ...base.data, location: { directory: host, workspaceID: "w2" } } },
      host,
      "w1",
    ),
    null,
    "another workspace in the same directory is a different scope",
  )
  assert.equal(creationAnchor({ ...base, data: { ...base.data, sessionID: "" } }, host), null, "empty id")
  assert.equal(creationAnchor(null, host), null)
  assert.equal(creationAnchor(base, undefined), null, "the plugin Location is required")
})

test("creationProof separates a native creation from an ordinary import", () => {
  const event = { type: "session.created", created: 900 }
  const native = { id: "s1", time: { created: 900 }, location: { directory: "/repo" } }
  // A native creation stores event.created and may already hold the first
  // prompt's messages; both were created after the event.
  assert.deepEqual(creationProof(event, native, []), { ok: true })
  assert.deepEqual(
    creationProof(event, native, [
      { id: "u1", type: "user", time: { created: 900 } },
      { id: "a1", type: "assistant", time: { created: 930, completed: 940 } },
    ]),
    { ok: true },
    "a first native prompt races the creation event and still proves a native start",
  )
  // The pinned import overwrites the stored creation time with the exported
  // session's historic time.
  assert.match(
    creationProof(event, { ...native, time: { created: 100 } }, []).reason,
    /imported or replayed: its stored creation time/,
  )
  // An import also commits its messages before the `session.created` event is
  // delivered, so their own creation times predate it.
  assert.match(
    creationProof(event, native, [{ id: "u0", type: "user", time: { created: 100 } }]).reason,
    /imported or replayed: it already held committed messages/,
  )
  assert.match(creationProof({ type: "session.created" }, native, []).reason, /no durable timestamp/)
  assert.match(creationProof(event, {}, []).reason, /no creation timestamp/)
})

test("an imported session that looks fresh is refused by its stored creation time", async (t) => {
  // Pinned 2.5.1 import publishes an ordinary `session.created` at the
  // destination, without a parentID, but rewrites time_created to the exported
  // session's historic value. The transcript is empty and otherwise identical
  // to a new session.
  const h = await harness(t, { creationCreated: 900, sessionCreated: 100 })
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /imported or replayed/.test(text)),
    "import refusal",
  )
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("an imported session with pre-creation messages is refused even when the transcript looks like a first turn", async (t) => {
  const h = await harness(t, {
    creationCreated: 900,
    messages: [
      // A committed message from before this creation event: only an import can
      // carry that, while the visible shape stays a single fresh turn.
      { id: "u0", type: "user", text: "Imported question", time: { created: 800 } },
      { id: "sw0", type: "agent-switched", agent: PLAN_AGENT, previous: "build", time: { created: 1000 } },
      { id: "u1", type: "user", text: "Add the v2 marker", time: { created: 1001 } },
      planAssistant("a1", planText, { time: { created: 1002, completed: 1003 } }),
    ],
  })
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /imported or replayed/.test(text)),
    "imported-history refusal",
  )
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("a session created after the plugin subscribed still runs a stable plan", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  await accepted(h)
})

test("a request replayed after the stored answer cannot bind that answer", async (t) => {
  const h = await harness(t, { creationEvent: false })
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  await refused(h, /did not observe a new Plan prompt.*same session/)
  await waitFor(() => h.synthetics.some(({ text }) => /same session/.test(text)), "in-place recovery advice")
})

test("a first request that races the creation event is promoted only by the verified event", async (t) => {
  // The prompt is admitted before the plugin has processed session.created.
  // The request is held, never trusted, and the live event with matching host
  // state promotes it.
  const h = await harness(t, { creationEvent: false })
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  assert.equal(h.forms.length, 0, "an unproven first request offers nothing")
  h.channel.push({
    id: "created-late",
    type: "session.created",
    created: 900,
    location: { directory: h.root },
    data: { sessionID: "parent", projectID: "project", location: { directory: h.root }, slug: "parent", version: "2.5.1" },
  })
  h.channel.push({ type: "plugin.updated" })
  await waitFor(() => h.profiles.has("relay-worker"), "late creation event processed")
  await accepted(h)
})

test("a creation event observed in another Location cannot anchor this session", async (t) => {
  const h = await existingPlan(t, { creationEvent: true, creationDirectory: `${os.tmpdir()}-elsewhere` })
  await refused(h, /creation event does not match this location/)
})

test("a forked or imported creation event is refused even when the transcript looks fresh", async (t) => {
  const h = await harness(t, { creationParentID: "parent-history" })
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /forked from or imported with inherited history/.test(text)),
    "inherited-history refusal",
  )
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("a late creation event cannot authorize an already answered Plan prompt with history", async (t) => {
  const h = await harness(t, {
    creationEvent: false,
    messages: [
      { id: "p0", type: "agent-switched", agent: "build", time: { created: 900 } },
      { id: "u0", type: "user", text: "Earlier question", time: { created: 901 } },
      {
        id: "a0",
        type: "assistant",
        agent: "build",
        finish: "stop",
        time: { created: 902, completed: 903 },
        content: [{ type: "text", text: "Earlier answer" }],
      },
      { id: "sw0", type: "agent-switched", agent: PLAN_AGENT, previous: "build", time: { created: 1000 } },
      { id: "u1", type: "user", text: "Add the v2 marker", time: { created: 1001 } },
      planAssistant("a1", planText, { time: { created: 1002, completed: 1003 } }),
    ],
  })
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  h.channel.push({
    id: "late-created",
    type: "session.created",
    created: 900,
    location: { directory: h.root },
    data: { sessionID: "parent", location: { directory: h.root }, projectID: "project", slug: "s", version: "2.5.1" },
  })
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /did not observe a new Plan prompt/.test(text)),
    "history refusal survives a late creation event",
  )
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("an invalidated session evicted from the bounded cache cannot be re-anchored by a later request", async (t) => {
  const history = [
    { id: "p0", type: "agent-switched", agent: "build", time: { created: 900 } },
    { id: "u0", type: "user", text: "Earlier question", time: { created: 901 } },
    {
      id: "a0",
      type: "assistant",
      agent: "build",
      finish: "stop",
      time: { created: 902, completed: 903 },
      content: [{ type: "text", text: "Earlier answer" }],
    },
    { id: "sw0", type: "agent-switched", agent: PLAN_AGENT, previous: "build", time: { created: 1000 } },
    { id: "u1", type: "user", text: "Add the v2 marker", time: { created: 1001 } },
    planAssistant("a1", planText, { time: { created: 1002, completed: 1003 } }),
  ]
  const h = await harness(t, { creationEvent: false, messages: history, cacheLimit: 2 })
  t.after(h.cleanup)
  await h.enterPlanWithRules({ cwd: path.join(h.root, "elsewhere") })
  assert.equal(h.forms.length, 0)

  // Two freshly created sessions push the invalidated record out of the
  // two-entry cache.
  for (const sessionID of ["evict-1", "evict-2"]) {
    h.channel.push({
      id: `created-${sessionID}`,
      type: "session.created",
      created: 900,
      location: { directory: h.root },
      data: { sessionID, projectID: "project", location: { directory: h.root }, slug: sessionID, version: "2.5.1" },
    })
  }
  h.channel.push({ type: "plugin.updated" })
  await waitFor(() => h.profiles.has("relay-worker"), "creation events processed")

  // Even a new prompt after a revert cannot undo the observed cwd mismatch.
  h.transcript.splice(0, 3)
  h.transcript.pop()
  await h.planRequest()
  h.transcript.push(planAssistant("revised", planText))
  await refused(h, /request working directory does not match/)
})

test("a session.forked event invalidates the handoff", async (t) => {
  const h = await harness(t, { creationEvent: false })
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  h.channel.push({ type: "session.forked", data: { sessionID: "parent", parentID: "other" } })
  h.channel.push({ type: "plugin.updated" })
  await waitFor(() => h.profiles.has("relay-worker"), "fork event processed")
  await refused(h, /forked from another session/)
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("history alone never authorizes an old answer, but a new Plan prompt can run", async (t) => {
  const h = await harness(t, {
    messages: [
      { id: "p0", type: "agent-switched", agent: "build", time: { created: 900 } },
      { id: "u0", type: "user", text: "Earlier question", time: { created: 901 } },
      {
        id: "a0",
        type: "assistant",
        agent: "build",
        finish: "stop",
        time: { created: 902, completed: 903 },
        content: [{ type: "text", text: "Earlier answer" }],
      },
      { id: "sw0", type: "agent-switched", agent: PLAN_AGENT, previous: "build", time: { created: 1000 } },
      { id: "u1", type: "user", text: "Add the v2 marker", time: { created: 1001 } },
      planAssistant("a1", planText, { time: { created: 1002, completed: 1003 } }),
    ],
  })
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  await refused(h, /did not observe a new Plan prompt/)
  h.transcript.push({ id: "u2", type: "user", text: "Refresh" })
  await h.planRequest()
  h.transcript.push(planAssistant("a2", planText))
  await accepted(h)
  assert.equal(h.runs[0].plan.task, "Refresh")
})

test("a request whose cwd is not the session location is refused", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan workspace snapshot")
  // A silent `setCwd` (machines + native cd) writes no message, so this request
  // is the only evidence. It must be rejected, not trusted.
  await h.planRequest({ cwd: path.join(h.root, "elsewhere") })
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /request working directory does not match/.test(text)),
    "cwd-mismatch refusal",
  )
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("a silent cwd change between requests invalidates durably after it reverts", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  // Move away with no `location-switched` message, then move back. Only the
  // request-time cwd reveals the move, and the return must not restore trust.
  await h.planRequest({ cwd: path.join(h.root, "moved") })
  await h.planRequest({ cwd: h.root })
  await h.run()
  await waitFor(
    () => h.synthetics.some(({ text }) => /working directory changed/.test(text)),
    "durable cwd refusal",
  )
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("the native cd tool is refused for a Plan turn", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  await assert.rejects(
    () => h.toolHooks[0]({ tool: "cd", agent: PLAN_AGENT, sessionID: "parent", input: { path: "pkg" } }),
    /refused cd/,
  )
  // An untracked session that is not a Plan turn is left to the host.
  await h.toolHooks[0]({ tool: "cd", agent: "build", sessionID: "other", input: { path: "pkg" } })
})

test("a session.moved event invalidates the handoff without a transcript marker", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  // No `location-switched` is added to the transcript: the move is known only
  // from the host event, which a later commit/revert cannot erase.
  h.channel.push({ type: "session.moved", data: { sessionID: "parent", location: { directory: `${h.root}-moved` } } })
  await waitFor(
    () => h.synthetics.some(({ text }) => /moved to another location/.test(text)),
    "event-based cwd refusal",
  )
  await refused(h, /moved to another location/)
  assert.ok(
    h.synthetics.some(({ text }) => /Start a fresh session directly in the intended directory/.test(text)),
    "the move receipt names the recovery",
  )
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("a move during dispatch restores permissions without switching the moved session", async t => {
  const h = await initialPlan(t)
  duringGate(h, () => { h.info.location = { directory: `${h.root}-other` } })
  assert.match((await h.run()).error, /parent session or workspace changed/)
  assert.deepEqual(h.updates, [DENY_ALL_PERMISSIONS, []])
  assert.equal(h.info.agent, "build")
  assert.deepEqual(h.runs, [])
})

test("a move event during verification blocks dispatch even after a return to the same directory", async t => {
  const h = await initialPlan(t)
  duringGate(h, () => h.channel.push({ type: "session.moved", data: { sessionID: "parent" } }))
  assert.match((await h.run()).error, /parent session or workspace changed/)
  assert.deepEqual(h.updates, [DENY_ALL_PERMISSIONS, []])
  assert.deepEqual(h.runs, [])
})

test("a fresh session with refinements at the frozen cwd still runs", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  await h.enterPlanWithRules()
  h.transcript.push({ id: "u2", type: "user", text: "Also mention the docs" })
  await h.planRequest()
  h.transcript.push(planAssistant("a2", planBlock(steps)))
  await accepted(h)
  assert.equal(h.runs[0].plan.task, "Also mention the docs")
})
