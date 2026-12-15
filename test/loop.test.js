/**
 * End-to-end handoff over a real checkout. The shared workspace relay is
 * exercised by its own tests; here an injected runner performs the final write
 * so the plugin boundary (snapshot, command, approval receipts) is covered.
 */

import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { PLAN_AGENT, createDefinition } from "../src/plugin.js"
import { worktreeTree } from "../src/core/git.js"
import { openWorkspace as realOpenWorkspace } from "../src/core/workspace.js"
import { RelayError } from "../src/errors.js"
import { runRequest } from "../src/run-command.js"

// Both fixture setup and the real adapter must see the same isolated Git config.
Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" })
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim()

async function makeRepo(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "relay-native-loop-"))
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
  checks: [{ name: "marker", command: "grep -q v2 app.txt" }],
}

const planText = `Plan ready.\n\n\`\`\`relay-plan\n${JSON.stringify({
  steps: [{ id: "S1", title: "Bump", scope: "app.txt", acceptance: ["v2"], dependsOn: [] }],
})}\n\`\`\``

/** The instruction-state system array the host builds before a model request. */
function planSystem(text = "PROJECT_RULE", directory) {
  const rule = `Instructions from: /repo/AGENTS.md\n${text}`
  return [
    { type: "text", text: "base system" },
    {
      type: "text",
      text: rule,
      metadata: { experimental: { instructions: [{ key: "core/instructions", text: rule }] } },
    },
    {
      type: "text",
      text: `Here is some useful information about the environment you are running in:\n<env>\n  Working directory: ${directory}\n</env>`,
      metadata: {
        experimental: {
          instructions: [
            {
              key: "core/environment",
              text: `Here is some useful information about the environment you are running in:\n<env>\n  Working directory: ${directory}\n</env>`,
            },
          ],
        },
      },
    },
  ]
}

function channel() {
  const queue = []
  const waiters = []
  return {
    push(event) {
      if (waiters.length > 0) waiters.shift()(event)
      else queue.push(event)
    },
    async *stream(signal) {
      while (!signal.aborted) {
        let event
        if (queue.length > 0) event = queue.shift()
        else {
          event = await new Promise((resolve) => {
            const onAbort = () => resolve(null)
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
    },
  }
}

async function waitFor(check, label, timeout = 2000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`timed out waiting for ${label}`)
}

function observePlanSnapshot(synthetics) {
  let verified = false
  return {
    async openWorkspace(directory) {
      const workspace = await realOpenWorkspace(directory)
      return {
        ...workspace,
        async verifySource() {
          await workspace.verifySource()
          verified = true
        },
      }
    },
    async waitForEntry() {
      await waitFor(() => verified || synthetics.length > 0, "Plan snapshot")
      assert.ok(verified, synthetics.map(({ text }) => text).join("\n"))
    },
  }
}

async function enterPlan(t, root, synthetics, definition, waitForEntry) {
  const events = channel()
  const hooks = []
  const transcript = [
    { id: "sw1", type: "agent-switched", agent: PLAN_AGENT, previous: "build" },
    { id: "u1", type: "user", role: "user", text: "Bump the marker" },
    { id: "a1", type: "assistant", role: "assistant", agent: PLAN_AGENT, finish: "stop", time: { created: 2, completed: 3 }, content: [{ type: "text", text: planText }] },
  ]
  const info = { id: "parent", agent: PLAN_AGENT, location: { directory: root }, time: { idle: 1, created: 1 } }

  const ctx = {
    rpc: { register: async (_, handlers) => { rpc = handlers } },
    location: { directory: root, project: { id: "project", directory: root } },
    options,
    tool: { hook: async () => ({ dispose: async () => {} }) },
    session: {
      hook: async (name, callback) => {
        hooks.push(callback)
        return { dispose: async () => {} }
      },
      get: async () => ({ ...info }),
      context: async () => transcript,
      update: async ({ permissions }) => {
        info.permissions = permissions
      },
      switchAgent: async ({ agent }) => {
        const previous = info.agent
        info.agent = agent
        transcript.push({ id: "sw2", type: "agent-switched", agent, previous, time: { created: 9 } })
        events.push({ type: "session.agent.selected", data: { sessionID: "parent", agent, previous } })
      },
      synthetic: async (input) => synthetics.push(input),
    },
    event: { subscribe: ({ signal }) => events.stream(signal) },
  }

  let rpc
  const cleanup = await definition.setup(ctx)
  t.after(cleanup)

  events.push({ type: "session.created", created: 1, data: { sessionID: "parent", location: { directory: root } } })
  events.push({ type: "session.agent.selected", data: { sessionID: "parent", agent: PLAN_AGENT, previous: "build" } })
  await waitForEntry()
  await hooks[0]({ sessionID: "parent", agent: PLAN_AGENT, system: planSystem("PROJECT_RULE", root), messages: transcript.slice(0, 2) })
  return { info, run: () => rpc.run(runRequest("parent", transcript)) }
}

test("/relay-run reaches the relay and leaves an uncommitted candidate", async (t) => {
  const root = await makeRepo(t)
  const commitBefore = git(root, "rev-parse", "HEAD")
  const baseline = await worktreeTree(root)
  const synthetics = []
  const runs = []
  let opens = 0
  const definition = createDefinition({
    openWorkspace: async () => {
      opens += 1
      return {
        root,
        git: false,
        baseline,
        async verifySource() {
          if ((await worktreeTree(root)) !== baseline) throw new RelayError("source_changed", "source changed")
        },
        async dispose() {},
      }
    },
    runWorkspaceRelay: async (input) => {
      runs.push(input)
      // Stand in for the shared runner's final apply.
      await writeFile(path.join(root, "app.txt"), "v2\n")
      return {
        status: "approved",
        candidateTree: "a".repeat(40),
        baselineTree: baseline,
        steps: [{ id: "S1", status: "done", fixes: 0 }],
        receipts: [],
        checks: [{ name: "marker", ok: true, tail: "" }],
        review: { verdict: "approve", findings: [] },
        advisories: [{ id: "F1", severity: "minor", summary: "optional cleanup", file: "app.txt" }],
        fixRounds: 0,
        diffTruncated: false,
      }
    },
  })
  const parent = await enterPlan(t, root, synthetics, definition, () => waitFor(() => opens === 1, "Plan snapshot"))
  assert.equal(runs.length, 0)
  assert.equal(await readFile(path.join(root, "app.txt"), "utf8"), "v1\n")

  assert.deepEqual(await parent.run(), {})
  await waitFor(() => synthetics.some(({ text }) => /relay: approved/.test(text)), "approval receipt")

  assert.equal(runs.length, 1)
  assert.equal(runs[0].plan.task, "Bump the marker")
  assert.equal(await readFile(path.join(root, "app.txt"), "utf8"), "v2\n")
  assert.equal(git(root, "rev-parse", "HEAD"), commitBefore)
  assert.equal(git(root, "status", "--porcelain"), "M app.txt")
  assert.ok(synthetics.some(({ text }) => /\[F1\] minor/.test(text)), synthetics.map(({ text }) => text).join("\n"))
})

test("the real workspace adapter supplies the snapshot tree bound by /relay-run", async (t) => {
  const root = await makeRepo(t)
  assert.equal(git(root, "status", "--porcelain"), "")
  const baseTree = git(root, "rev-parse", "HEAD^{tree}")
  const synthetics = []
  const snapshot = observePlanSnapshot(synthetics)
  let dispatched
  const definition = createDefinition({
    openWorkspace: snapshot.openWorkspace,
    runWorkspaceRelay: async ({ workspace }) => {
      dispatched = workspace.baseline
      return { candidateTree: baseTree, steps: [], fixRounds: 0, advisories: [] }
    },
  })
  const parent = await enterPlan(t, root, synthetics, definition, snapshot.waitForEntry)
  assert.deepEqual(await parent.run(), {})
  await waitFor(() => dispatched, "dispatch")
  assert.equal(dispatched, baseTree)
})

test("a source change during Plan refuses the command before switching", async (t) => {
  const root = await makeRepo(t)
  assert.equal(git(root, "status", "--porcelain"), "")
  const baseCommit = git(root, "rev-parse", "HEAD")
  const synthetics = []
  const snapshot = observePlanSnapshot(synthetics)
  const definition = createDefinition({
    openWorkspace: snapshot.openWorkspace,
    runWorkspaceRelay: async () => assert.fail("must not run"),
  })
  const parent = await enterPlan(t, root, synthetics, definition, snapshot.waitForEntry)
  await writeFile(path.join(root, "app.txt"), "edited during plan\n")
  assert.match((await parent.run()).error, /source_dirty/)
  assert.equal(parent.info.agent, PLAN_AGENT)
  assert.equal(parent.info.permissions, undefined)
  assert.equal(git(root, "rev-parse", "HEAD"), baseCommit)
  assert.equal(git(root, "diff", "--name-only"), "app.txt")
  assert.equal(await readFile(path.join(root, "app.txt"), "utf8"), "edited during plan\n")
})
