import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  DENY_ALL_PERMISSIONS,
  PLAN_AGENT,
  createDefinition,
  isBusy,
  selectNativePlan,
  sourceSnapshot,
} from "../src/plugin.js"
import { worktreeTree } from "../src/core/git.js"
import { parseNativePlan, planHash } from "../src/core/plan.js"
import { RelayError } from "../src/errors.js"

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
            resolve(null)
          }
          signal.addEventListener("abort", onAbort, { once: true })
          waiters.push((value) => {
            signal.removeEventListener("abort", onAbort)
            resolve(value)
          })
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

async function harness(t, { options: rawOptions = options, result = relayResult(), messages, sessionInfo = {} } = {}) {
  const root = await makeRepo(t)
  const baseline = await worktreeTree(root)
  const channel = makeChannel()
  const hooks = []
  const forms = []
  const formCancels = []
  const synthetics = []
  const updates = []
  const interrupts = []
  const runs = []
  const disposals = []
  const info = {
    id: "parent",
    location: { directory: root },
    permissions: undefined,
    time: { idle: 1 },
    ...sessionInfo,
  }
  const transcript = messages ?? [
    { id: "u1", type: "user", text: "Add the v2 marker" },
    { id: "a1", type: "assistant", finish: "stop", content: [{ type: "text", text: planText }] },
  ]

  const makeWorkspace = async () => {
    const workspace = {
      root,
      git: false,
      baseline,
      disposed: false,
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

  const ctx = {
    location: { directory: root },
    options: rawOptions,
    session: {
      hook: async (name, callback) => {
        assert.equal(name, "context")
        hooks.push(callback)
        return { dispose: async () => {} }
      },
      get: async ({ sessionID }) => {
        assert.equal(sessionID, "parent")
        return { ...info }
      },
      context: async ({ sessionID }) => {
        assert.equal(sessionID, "parent")
        return transcript
      },
      update: async ({ sessionID, permissions }) => {
        assert.equal(sessionID, "parent")
        info.permissions = permissions
        updates.push(permissions)
      },
      interrupt: async ({ sessionID }) => {
        assert.equal(sessionID, "parent")
        interrupts.push(sessionID)
        info.time = { idle: Date.now() }
        return { interrupted: true }
      },
      synthetic: async (input) => {
        synthetics.push(input)
      },
      form: {
        create: async (input) => {
          forms.push(input)
          return { id: `form_${forms.length}`, ...input }
        },
        cancel: async (input) => {
          formCancels.push(input)
        },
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
      return await makeWorkspace()
    },
    runWorkspaceRelay: async (input) => {
      runs.push(input)
      return result
    },
  })
  const cleanup = await definition.setup(ctx)

  const select = (agent, previous) =>
    channel.push({ type: "session.agent.selected", data: { sessionID: "parent", agent, previous } })
  const reply = (formID, decision) =>
    channel.push({ type: "form.replied", data: { sessionID: "parent", id: formID, answer: { decision } } })

  return {
    root,
    baseline,
    ctx,
    channel,
    hooks,
    forms,
    formCancels,
    synthetics,
    updates,
    interrupts,
    runs,
    info,
    transcript,
    get workspaces() {
      return workspaces
    },
    select,
    reply,
    cleanup,
  }
}

test("the Plan-only hook appends the shared contract and leaves other agents alone", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)
  assert.equal(h.hooks.length, 1)

  const planInput = { agent: PLAN_AGENT, system: [] }
  await h.hooks[0](planInput)
  assert.equal(planInput.system.length, 1)
  assert.match(planInput.system[0].text, /```relay-plan/)
  assert.match(planInput.system[0].text, /dependsOn/)
  await h.hooks[0](planInput)
  assert.equal(planInput.system.length, 1, "the contract must not be duplicated")

  const buildInput = { agent: "build", system: [] }
  await h.hooks[0](buildInput)
  assert.equal(buildInput.system.length, 0)
})

test("leaving Plan only offers a bound form; switching away never executes", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.workspaces === 1, "Plan workspace snapshot")
  h.select("build", PLAN_AGENT)
  await waitFor(() => h.forms.length === 1, "approval form")

  assert.equal(h.runs.length, 0)
  const hash = planHash(parseNativePlan(planText, { task: "Add the v2 marker", maxSteps: 12 }))
  assert.equal(h.forms[0].metadata.relay.planHash, hash)
  assert.equal(h.forms[0].metadata.relay.messageID, "a1")
  assert.equal(h.forms[0].metadata.relay.baselineTree, h.baseline)
  assert.equal(h.forms[0].fields[0].default, "cancel")
  assert.ok(h.synthetics.some(({ text }) => /Nothing has run/.test(text)))

  // Duplicate switch events are harmless.
  h.select("build", PLAN_AGENT)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.forms.length, 1)

  // Re-entering Plan cancels the stale form and starts a fresh snapshot.
  h.select(PLAN_AGENT, "build")
  await waitFor(() => h.formCancels.length === 1, "stale form cancellation")
  assert.match(h.formCancels[0].message, /reopened/i)
  h.select("build", PLAN_AGENT)
  await waitFor(() => h.forms.length === 2, "second approval form")

  // Cancel is an answer, not a run.
  h.reply("form_2", "cancel")
  await waitFor(() => h.synthetics.some(({ text }) => /plan discarded/.test(text)), "discard receipt")
  assert.equal(h.runs.length, 0)
})

test("explicit confirmation runs the workspace relay and restores the parent session", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  h.select("build", PLAN_AGENT)
  await waitFor(() => h.forms.length === 1, "approval form")
  h.reply("form_1", "run")
  await waitFor(() => h.runs.length === 1, "relay run")
  await waitFor(() => h.updates.length === 2, "permission restore")

  const run = h.runs[0]
  assert.equal(run.workspace.root, h.root)
  assert.deepEqual(run.plan.steps[0], steps[0])
  assert.equal(run.config.maxSteps, 12)
  assert.equal(typeof run.createHost, "function")
  assert.equal(typeof run.note, "function")

  // The parent is locked down during the run and restored afterwards.
  assert.deepEqual(h.updates[0], DENY_ALL_PERMISSIONS)
  assert.deepEqual(h.updates[1], [])

  run.note("relay: worker progress")
  await waitFor(() => h.synthetics.some(({ text }) => /worker progress/.test(text)), "note receipt")
  await waitFor(() => h.synthetics.some(({ text }) => /relay: approved/.test(text)), "approval receipt")
  await waitFor(() => h.workspaces === 1 && h.runs.length === 1, "single workspace")

  // No synthetic in this flow may resume/wake the Build agent.
  assert.ok(h.synthetics.every(({ resume }) => resume === false))
  assert.equal(h.formCancels.length, 0)
})

test("a newer plan invalidates the open form", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  h.select("build", PLAN_AGENT)
  await waitFor(() => h.forms.length === 1, "approval form")

  h.transcript.push({
    id: "a2",
    type: "assistant",
    finish: "stop",
    content: [
      {
        type: "text",
        text: planBlock([{ id: "S1", title: "Different", scope: "other.txt", acceptance: ["other"], dependsOn: [] }]),
      },
    ],
  })
  h.reply("form_1", "run")
  await waitFor(() => h.synthetics.some(({ text }) => /plan changed/.test(text)), "plan-changed receipt")
  assert.equal(h.runs.length, 0)
})

test("a changed working tree invalidates the open form", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  h.select("build", PLAN_AGENT)
  await waitFor(() => h.forms.length === 1, "approval form")

  await writeFile(path.join(h.root, "app.txt"), "v2\n")
  h.reply("form_1", "run")
  await waitFor(() => h.synthetics.some(({ text }) => /source changed after the plan was approved/.test(text)), "stale-source receipt")
  assert.equal(h.runs.length, 0)
})

test("an ambiguous latest block is rejected instead of falling back to an older plan", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  h.transcript.push({
    id: "a2",
    type: "assistant",
    finish: "stop",
    content: [{ type: "text", text: "```relay-plan\n{not json}\n```" }],
  })
  h.select(PLAN_AGENT, "build")
  h.select("build", PLAN_AGENT)
  await waitFor(() => h.synthetics.some(({ text }) => /relay-plan block is not usable/.test(text)), "invalid-plan receipt")
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("a busy switch waits for idle and interrupts an in-flight Build turn on approval", async (t) => {
  const h = await harness(t, { sessionInfo: { time: { busy: 2, idle: 1 } } })
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  h.select("build", PLAN_AGENT)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.forms.length, 0, "no form while the session is busy")
  assert.equal(h.interrupts.length, 1, "a busy Build turn is stopped before approval")

  h.info.time = { idle: 3 }
  h.channel.push({ type: "session.idle", data: { sessionID: "parent" } })
  await waitFor(() => h.forms.length === 1, "form after idle")

  h.info.time = { busy: 4, idle: 3 }
  h.reply("form_1", "run")
  await waitFor(() => h.runs.length === 1, "relay run after interrupt")
  assert.equal(h.interrupts.length, 2)
})

test("a switch event without previous is resolved from the transcript", async (t) => {
  const h = await harness(t)
  t.after(h.cleanup)

  h.transcript.push({ id: "m_switch", type: "agent-switched", agent: PLAN_AGENT, previous: "build" })
  h.select("build", undefined)
  await waitFor(() => h.forms.length === 1, "approval form from optional previous")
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

test("invalid plugin options are reported on the handoff instead of running", async (t) => {
  const h = await harness(t, { options: { roles: {} } })
  t.after(h.cleanup)

  h.select(PLAN_AGENT, "build")
  h.select("build", PLAN_AGENT)
  await waitFor(() => h.synthetics.some(({ text }) => /invalid_config/.test(text)), "config receipt")
  assert.equal(h.forms.length, 0)
  assert.equal(h.runs.length, 0)
})

test("selection ignores chatter but preserves dependsOn and refuses duplicate blocks", () => {
  const selected = selectNativePlan(
    [
      { id: "u1", type: "user", text: "First task" },
      { id: "a1", type: "assistant", content: [{ type: "text", text: planText }] },
      { id: "u2", type: "user", text: "Looks good" },
      { id: "a2", type: "assistant", content: [{ type: "text", text: "Ready when you are." }] },
    ],
    { maxSteps: 12 },
  )
  assert.equal(selected.messageID, "a1")
  assert.equal(selected.task, "First task")
  assert.deepEqual(selected.plan.steps[0].dependsOn, [])

  const twoSteps = planBlock([
    { id: "S1", title: "One", scope: "a", acceptance: ["a"], dependsOn: [] },
    { id: "S2", title: "Two", scope: "b", acceptance: ["b"], dependsOn: ["S1"] },
  ])
  assert.deepEqual(
    selectNativePlan([{ id: "a1", type: "assistant", content: [{ type: "text", text: twoSteps }] }], {
      fallbackTask: "Two-step task",
    }).plan.steps[1].dependsOn,
    ["S1"],
  )

  // An intermediate tool-step message is not a final structured response.
  const final = selectNativePlan(
    [
      { id: "a1", type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "```relay-plan\n{}\n```" }] },
      { id: "a2", type: "assistant", finish: "stop", content: [{ type: "text", text: twoSteps }] },
    ],
    { fallbackTask: "Two-step task" },
  )
  assert.equal(final.messageID, "a2")

  assert.throws(
    () =>
      selectNativePlan([
        {
          id: "a1",
          type: "assistant",
          content: [
            {
              type: "text",
              text: `\`\`\`relay-plan\n${JSON.stringify({ steps })}\n\`\`\`\n\`\`\`relay-plan\n${JSON.stringify({ steps })}\n\`\`\``,
            },
          ],
        },
      ]),
    /not usable/,
  )
})

test("busy detection compares the latest busy and idle timestamps", () => {
  assert.equal(isBusy({ time: { busy: 2, idle: 1 } }), true)
  assert.equal(isBusy({ time: { busy: 1, idle: 2 } }), false)
  assert.equal(isBusy({ time: { idle: 2 } }), false)
  assert.equal(isBusy(null), false)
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
