/**
 * End-to-end handoff over a real checkout. The shared workspace relay is
 * exercised by its own tests; here an injected runner performs the final write
 * so the plugin boundary (snapshot, form, approval receipts) is covered.
 */

import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { PLAN_AGENT, createDefinition } from "../src/plugin.js"
import { worktreeTree } from "../src/core/git.js"
import { RelayError } from "../src/errors.js"

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: gitEnv }).trim()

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

test("Plan → form → explicit approval reaches the relay and leaves an uncommitted candidate", async (t) => {
  const root = await makeRepo(t)
  const commitBefore = git(root, "rev-parse", "HEAD")
  const baseline = await worktreeTree(root)
  const events = channel()
  const forms = []
  const synthetics = []
  const runs = []
  const transcript = [
    { id: "u1", type: "user", text: "Bump the marker" },
    { id: "a1", type: "assistant", finish: "stop", content: [{ type: "text", text: planText }] },
  ]
  const info = { id: "parent", location: { directory: root }, time: { idle: 1 } }

  const ctx = {
    location: { directory: root },
    options,
    session: {
      hook: async () => ({ dispose: async () => {} }),
      get: async () => ({ ...info }),
      context: async () => transcript,
      update: async ({ permissions }) => {
        info.permissions = permissions
      },
      interrupt: async () => ({ interrupted: true }),
      synthetic: async (input) => synthetics.push(input),
      form: {
        create: async (input) => {
          forms.push(input)
          return { id: "form_1", ...input }
        },
        cancel: async () => {},
      },
    },
    event: { subscribe: ({ signal }) => events.stream(signal) },
  }

  const definition = createDefinition({
    openWorkspace: async () => ({
      root,
      git: false,
      baseline,
      async verifySource() {
        if ((await worktreeTree(root)) !== baseline) throw new RelayError("source_changed", "source changed")
      },
      async dispose() {},
    }),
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
  const cleanup = await definition.setup(ctx)
  t.after(cleanup)

  events.push({ type: "session.agent.selected", data: { sessionID: "parent", agent: PLAN_AGENT, previous: "build" } })
  events.push({ type: "session.agent.selected", data: { sessionID: "parent", agent: "build", previous: PLAN_AGENT } })
  await waitFor(() => forms.length === 1, "approval form")
  assert.equal(runs.length, 0)
  assert.equal(await readFile(path.join(root, "app.txt"), "utf8"), "v1\n")

  events.push({ type: "form.replied", data: { sessionID: "parent", id: "form_1", answer: { decision: "run" } } })
  await waitFor(() => synthetics.some(({ text }) => /relay: approved/.test(text)), "approval receipt")

  assert.equal(runs.length, 1)
  assert.equal(runs[0].plan.task, "Bump the marker")
  assert.equal(await readFile(path.join(root, "app.txt"), "utf8"), "v2\n")
  assert.equal(git(root, "rev-parse", "HEAD"), commitBefore)
  assert.equal(git(root, "status", "--porcelain"), "M app.txt")
  assert.ok(synthetics.some(({ text }) => /\[F1\] minor/.test(text)), synthetics.map(({ text }) => text).join("\n"))
})

test("the real workspace adapter supplies the snapshot tree bound by the form", async (t) => {
  const root = await makeRepo(t)
  const events = channel()
  const forms = []
  const synthetics = []
  const info = { id: "parent", location: { directory: root }, time: { idle: 1 } }

  const ctx = {
    location: { directory: root },
    options,
    session: {
      hook: async () => ({ dispose: async () => {} }),
      get: async () => ({ ...info }),
      context: async () => [
        { id: "u1", type: "user", text: "Bump the marker" },
        { id: "a1", type: "assistant", finish: "stop", content: [{ type: "text", text: planText }] },
      ],
      update: async () => {},
      interrupt: async () => ({ interrupted: true }),
      synthetic: async (input) => synthetics.push(input),
      form: { create: async (input) => (forms.push(input), { id: "form_1", ...input }), cancel: async () => {} },
    },
    event: { subscribe: ({ signal }) => events.stream(signal) },
  }

  // Only the relay is injected: openWorkspace is the real shared adapter.
  const definition = createDefinition({ runWorkspaceRelay: async () => assert.fail("must not run") })
  const cleanup = await definition.setup(ctx)
  t.after(cleanup)

  events.push({ type: "session.agent.selected", data: { sessionID: "parent", agent: PLAN_AGENT, previous: "build" } })
  events.push({ type: "session.agent.selected", data: { sessionID: "parent", agent: "build", previous: PLAN_AGENT } })
  await waitFor(() => forms.length === 1, "approval form")
  assert.match(forms[0].metadata.relay.baselineTree, /^[0-9a-f]{40}$/)
  assert.equal(forms[0].metadata.relay.baselineTree.length, 40)

  events.push({ type: "form.replied", data: { sessionID: "parent", id: "form_1", answer: { decision: "cancel" } } })
  await waitFor(() => synthetics.some(({ text }) => /plan discarded/.test(text)), "discard receipt")
})

test("a source change during Plan offers no approval form", async (t) => {
  const root = await makeRepo(t)
  const baseline = await worktreeTree(root)
  const events = channel()
  const forms = []
  const synthetics = []
  let opens = 0
  const info = { id: "parent", location: { directory: root }, time: { idle: 1 } }

  const ctx = {
    location: { directory: root },
    options,
    session: {
      hook: async () => ({ dispose: async () => {} }),
      get: async () => ({ ...info }),
      context: async () => [
        { id: "u1", type: "user", text: "Bump" },
        { id: "a1", type: "assistant", finish: "stop", content: [{ type: "text", text: planText }] },
      ],
      update: async () => {},
      interrupt: async () => ({ interrupted: true }),
      synthetic: async (input) => synthetics.push(input),
      form: { create: async (input) => (forms.push(input), { id: "form_1", ...input }), cancel: async () => {} },
    },
    event: { subscribe: ({ signal }) => events.stream(signal) },
  }

  const definition = createDefinition({
    openWorkspace: async () => {
      opens += 1
      return {
        root,
        git: false,
        baseline,
        async verifySource() {
          if ((await worktreeTree(root)) !== baseline) {
            throw new RelayError("source_changed", "the source directory changed since the workspace baseline")
          }
        },
        async dispose() {},
      }
    },
    runWorkspaceRelay: async () => assert.fail("must not run"),
  })
  const cleanup = await definition.setup(ctx)
  t.after(cleanup)

  events.push({ type: "session.agent.selected", data: { sessionID: "parent", agent: PLAN_AGENT, previous: "build" } })
  await waitFor(() => opens === 1, "Plan snapshot")
  await writeFile(path.join(root, "app.txt"), "edited during plan\n")
  events.push({ type: "session.agent.selected", data: { sessionID: "parent", agent: "build", previous: PLAN_AGENT } })
  await waitFor(() => synthetics.some(({ text }) => /source changed since Plan was entered/.test(text)), "stale receipt")
  assert.equal(forms.length, 0)
})
