import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { definition } from "../src/plugin.js"

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: gitEnv }).trim()
}

async function makeRepo(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "relay-loop-"))
  t.after(async () => await rm(root, { recursive: true, force: true }))
  git(root, "init", "-b", "main")
  git(root, "config", "user.email", "relay@example.com")
  git(root, "config", "user.name", "Relay Test")
  await writeFile(path.join(root, "app.txt"), "v1\n")
  git(root, "add", "-A")
  git(root, "commit", "-m", "baseline")
  return root
}

const planJson = JSON.stringify({
  steps: [
    {
      id: "S1",
      title: "Bump the version marker",
      scope: "app.txt",
      acceptance: ["app.txt contains v2"],
    },
  ],
})

const options = {
  roles: {
    planner: { provider: "astra", model: "astra-reasoner" },
    orchestrator: { provider: "sol", model: "sol-1" },
    worker: { provider: "flash", model: "flash-2" },
    reviewer: { provider: "sol", model: "sol-1" },
  },
  checks: [{ name: "marker", command: "grep -q v2 app.txt" }],
}

function makeCtx(root, { onWorker, reviewText } = {}) {
  const storage = new Map()
  const synthetics = []
  const commands = []
  const created = []
  const sessions = new Map()
  let seq = 0

  const ctx = {
    location: { directory: root },
    options,
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => storage.set(key, value),
      remove: async (key) => storage.delete(key),
    },
    command: { transform: async (callback) => callback({ add: (command) => commands.push(command) }) },
    session: {
      async create(input) {
        seq += 1
        const id = `ses_${seq}`
        sessions.set(id, { input, text: "" })
        created.push({ id, ...input })
        return { id }
      },
      async prompt(input) {
        const session = sessions.get(input.sessionID)
        const role = session.input.metadata.relay.role
        if (role === "planner") session.text = planJson
        else if (role === "worker" || role === "fixer") {
          if (onWorker) await onWorker(input, session.input)
          session.text = "changed app.txt"
        } else if (role === "reviewer") {
          assert.match(input.text, /\+v2/, "reviewer must receive the real cumulative diff")
          assert.doesNotMatch(input.text, /changed app\.txt/, "reviewer must not receive transcripts")
          session.text = reviewText ?? JSON.stringify({ verdict: "approve", findings: [] })
        } else {
          session.text = "ok"
        }
        return { id: `msg_${input.sessionID}` }
      },
      async wait() {},
      async context({ sessionID }) {
        const session = sessions.get(sessionID)
        return [
          { id: `msg_${sessionID}`, sessionID, type: "user" },
          {
            id: `asst_${sessionID}`,
            sessionID,
            type: "assistant",
            finish: "stop",
            content: [{ type: "text", text: session.text }],
          },
        ]
      },
      async synthetic(input) {
        synthetics.push(input.text)
      },
      async interrupt() {},
      async remove() {},
    },
    experimental: {
      generate: {
        async text(input) {
          assert.match(input.prompt, /structured implementation brief/i)
          assert.match(input.prompt, /Approved plan step/)
          return {
            text: JSON.stringify({
              action: "proceed",
              objective: "Bump the marker",
              approach: ["write v2"],
              guardrails: ["keep the file name"],
              verification: ["grep v2"],
            }),
          }
        },
      },
    },
  }
  return { ctx, storage, synthetics, commands, created }
}

test("plan → approve → run reaches an approval without committing", async (t) => {
  const root = await makeRepo(t)
  const commitBefore = git(root, "rev-parse", "HEAD")
  const fake = makeCtx(root, {
    onWorker: async () => {
      await writeFile(path.join(root, "app.txt"), "v2\n")
    },
  })
  await definition.setup(fake.ctx)

  await fake.commands[0].execute({ sessionID: "parent", prompt: { text: "/relay-plan bump the marker" } })
  assert.equal(fake.storage.size, 1)
  assert.ok(fake.synthetics.some((text) => /plan ready/.test(text)))
  assert.equal(git(root, "status", "--porcelain"), "")

  await fake.commands[1].execute({ sessionID: "parent", prompt: { text: "/relay-run wrong" } })
  assert.ok(fake.synthetics.some((text) => /approval did not match/.test(text)))
  assert.equal(git(root, "status", "--porcelain"), "")
  const id = [...fake.storage.values()][0].planHash.slice(0, 12)
  await fake.commands[1].execute({ sessionID: "parent", prompt: { text: `/relay-run ${id}` } })
  assert.ok(fake.synthetics.some((text) => /relay: approved/.test(text)), fake.synthetics.join("\n---\n"))
  assert.equal(fake.storage.size, 0)
  assert.equal(await readFile(path.join(root, "app.txt"), "utf8"), "v2\n")
  assert.equal(git(root, "status", "--porcelain"), "M app.txt")
  assert.equal(git(root, "rev-parse", "HEAD"), commitBefore)
  assert.equal(git(root, "rev-list", "--count", "HEAD"), "1")

  // Roles were bound to the configured models and the planner/reviewer were read-only.
  const planner = fake.created.find((session) => session.metadata.relay.role === "planner")
  const worker = fake.created.find((session) => session.metadata.relay.role === "worker")
  const reviewer = fake.created.find((session) => session.metadata.relay.role === "reviewer")
  assert.deepEqual(planner.model, { providerID: "astra", id: "astra-reasoner" })
  assert.deepEqual(worker.model, { providerID: "flash", id: "flash-2" })
  assert.deepEqual(reviewer.model, { providerID: "sol", id: "sol-1" })
  assert.equal(planner.permissions[0].effect, "deny")
  assert.equal(reviewer.permissions[0].effect, "deny")
  assert.equal(worker.permissions, undefined)
})

test("advisory findings are preserved in the final receipt", async (t) => {
  const root = await makeRepo(t)
  const fake = makeCtx(root, {
    onWorker: async () => {
      await writeFile(path.join(root, "app.txt"), "v2\n")
    },
    reviewText: JSON.stringify({
      verdict: "approve",
      findings: [{ severity: "minor", summary: "optional test would help", file: "app.txt" }],
    }),
  })
  await definition.setup(fake.ctx)

  await fake.commands[0].execute({ sessionID: "parent", prompt: { text: "/relay-plan bump the marker" } })
  const id = [...fake.storage.values()][0].planHash.slice(0, 12)
  await fake.commands[1].execute({ sessionID: "parent", prompt: { text: `/relay-run ${id}` } })

  const approved = fake.synthetics.find((text) => /relay: approved/.test(text))
  assert.ok(approved, fake.synthetics.join("\n---\n"))
  assert.match(approved, /no blocking findings/)
  assert.match(approved, /candidate tree [a-f0-9]{12}/)
  const advisory = fake.synthetics.find((text) => /Advisory findings/.test(text))
  assert.match(advisory, /\[F1\] minor \(app\.txt\): optional test would help/)
  assert.ok(advisory.includes(approved.match(/candidate tree ([a-f0-9]{12})/)[1]))
  assert.equal(await readFile(path.join(root, "app.txt"), "utf8"), "v2\n")
})

test("a dirty starting tree cannot be planned", async (t) => {
  const root = await makeRepo(t)
  await writeFile(path.join(root, "app.txt"), "dirty\n")
  const fake = makeCtx(root)
  await definition.setup(fake.ctx)

  await fake.commands[0].execute({ sessionID: "parent", prompt: { text: "/relay-plan bump" } })
  assert.equal(fake.storage.size, 0)
  assert.ok(fake.synthetics.some((text) => /refusing to plan/.test(text)))

  await fake.commands[1].execute({ sessionID: "parent", prompt: { text: "/relay-run" } })
  assert.ok(fake.synthetics.some((text) => /no approved plan/.test(text)))
})

test("a moved baseline invalidates the approved plan", async (t) => {
  const root = await makeRepo(t)
  const fake = makeCtx(root)
  await definition.setup(fake.ctx)

  await fake.commands[0].execute({ sessionID: "parent", prompt: { text: "/relay-plan bump" } })
  assert.equal(fake.storage.size, 1)

  git(root, "commit", "--allow-empty", "-m", "move HEAD")
  const id = [...fake.storage.values()][0].planHash.slice(0, 12)
  await fake.commands[1].execute({ sessionID: "parent", prompt: { text: `/relay-run ${id}` } })
  assert.ok(fake.synthetics.some((text) => /baseline changed/.test(text)))
  assert.equal(fake.storage.size, 1)
})

test("the plan is bound to the exact bytes stored at approval", async (t) => {
  const root = await makeRepo(t)
  const fake = makeCtx(root)
  await definition.setup(fake.ctx)
  await fake.commands[0].execute({ sessionID: "parent", prompt: { text: "/relay-plan bump" } })

  const [key, record] = [...fake.storage.entries()][0]
  const tampered = structuredClone(record)
  tampered.plan.steps[0].scope = "somewhere else"
  fake.storage.set(key, tampered)

  await fake.commands[1].execute({ sessionID: "parent", prompt: { text: "/relay-run" } })
  assert.ok(fake.synthetics.some((text) => /plan binding failed/.test(text)))
})
