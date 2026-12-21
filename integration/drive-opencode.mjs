import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"

const { OpenCode } = await import(pathToFileURL(process.env.OPENCODE_RUNTIME + "/node_modules/@opencode/client/dist/promise/index.js"))
const [baseUrl, directory, mode] = process.argv.slice(2)
const location = { directory }
const client = OpenCode.make({
  baseUrl, headers: { authorization: "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_PASSWORD).toString("base64") },
})
const { session } = client
const driverTimeout = 70_000
const call = { signal: AbortSignal.timeout(driverTimeout) }
async function until(get, name, timeout = 15_000) {
  const end = Date.now() + timeout
  do {
    const result = await get()
    if (result) return result
    await sleep(60)
  } while (Date.now() < end)
  throw new Error(`Timed out: ${name}`)
}

await until(async () => {
  const plugins = (await client.plugin.list({ location }, call)).data
  const relay = plugins.find(p => p.id === "review-relay" || p.source.type === "local")
  if (relay?.state.status === "failed") throw new Error(JSON.stringify(relay))
  return relay?.state.status === "active" && (await client.command.list({ location }, call)).data.some(c => c.name === "rfc")
}, "plugin startup")
const agents = (await client.agent.list({ location }, call)).data
const roles = ["relay-worker", "relay-reviewer", "relay-fixer"]
if (mode === "strong") roles.push("relay-worker-strong", "relay-fixer-strong")
for (const id of roles) {
  assert.equal(agents.find(a => a.id === id)?.mode, "subagent", id)
}
const skills = (await client.skill.list({ location }, call)).data
for (const id of ["relay-grill-me", "relay-code-review", "relay-orchestrator"]) {
  assert(skills.some(s => s.id === id), id)
}
const original = { providerID: "planning", id: "plan-test", variant: "low" }
const create = async agent => (await session.create({
  location, agent, title: "Test RFC", model: mode === "local-only" ? original : undefined,
}, call)).id
const wait = sessionID => client.experimental.session.wait({ sessionID }, call)
const agent = async sessionID => (await session.get({ sessionID }, call)).agent
function worktrees() {
  const listing = execFileSync("git", ["worktree", "list", "--porcelain", "-z"], { cwd: directory, encoding: "utf8" })
  return listing.split("\0").filter(line => line.startsWith("worktree ")).map(line => line.slice(9))
}
async function assertInPlace(sessionID) {
  assert.equal((await session.get({ sessionID }, call)).location.directory, directory)
  assert.deepEqual(worktrees(), [directory])
}
async function control(sessionID, text, expected) {
  // Non-resuming notices stay in the TUI inbox until the next turn.
  const inbox = () => session.inbox.list({ sessionID }, call)
  const before = new Set((await inbox()).map(m => m.id))
  await session.command({ sessionID, name: "rfc", text }, call)
  assert.deepEqual(await session.form.list({ sessionID }, call), [])
  if (expected) await until(async () => (await inbox()).some(m =>
    !before.has(m.id) && expected.test(m.payload.description ?? "")), text)
}
if (mode === "complete") {
  const id = readFileSync(`${directory}/../original-session`, "utf8")
  const other = await create("build")
  await control(other, "resume", new RegExp(id))
  await control(id, "status", /Recorded: s1, s2/)
  await control(id, "resume")
  await until(async () => JSON.stringify(await client.message.list({ sessionID: id }, call)).includes("RESUMED_AND_FINISHED"), "finish")
  await wait(id)
  await control(id, "status", /No unfinished/)
  process.exit(0)
}
if (mode === "restart") {
  const id = readFileSync(`${directory}/../original-session`, "utf8")
  await control(id, "status", /Paused/)
  await control(id, "resume")
  await until(async () => JSON.stringify(await client.message.list({ sessionID: id }, call)).includes("RESUMED_IN_ORIGINAL_SESSION"), "resume")
  await wait(id)
  await control(id, "cancel", /RFC cancelled/)
  await control(id, "status", /No unfinished/)
  process.exit(0)
}
const ordinary = await create("plan")
await session.prompt({ sessionID: ordinary, text: "Ordinary planning" }, call)
await wait(ordinary)
assert.equal(await agent(ordinary), "plan")

for (const answer of mode === "default" ? ["Yes, proceed"] : ["Cancel", "Discuss", "Implement"]) {
  const sessionID = await create("build")
  if ((mode === "resumable" && answer === "Implement") || mode === "default") {
    writeFileSync(`${directory}/../original-session`, sessionID)
  }
  const messages = async (options = call) => (await client.message.list({ sessionID, limit: 80 }, options)).data
  try {
    const text = mode === "local-only" ? "Fix both outputs. Только локально." : "Fix the outputs"
    await session.command({ sessionID, name: "rfc", text }, call)
    const form = await until(async () => (await session.form.list({ sessionID }, call))[0], "approval")
    assert.equal(form.fields[0].title, "RFC approval")
    assert.equal(await agent(sessionID), "plan")
    await assertInPlace(sessionID)
    await session.form.reply({ sessionID, formID: form.id, answer: { q0: answer } }, call)
    if (mode === "resumable" && answer === "Implement") {
      for (const phase of [13, 14]) {
        await until(() => existsSync(`${directory}/../busy-${phase}`), `interrupt ${phase}`, 25000)
        await session.interrupt({ sessionID, resume: false }, call)
        await wait(sessionID)
        await control(sessionID, "status", /Paused:.*interrupted/)
        if (phase === 13) await control(sessionID, "resume")
      }
      continue
    }
    if (mode === "revision" && answer === "Implement") {
      const nextForm = title => until(async () => {
        const form = (await session.form.list({ sessionID }, call)).find(candidate => candidate.fields[0].title === title)
        if (!form && JSON.stringify(await messages()).includes("Fixture failed")) throw new Error("Scripted model failed")
        return form
      }, title)
      const blocker = await nextForm("RFC blocked")
      assert.equal(await agent(sessionID), "build")
      await session.form.reply({ sessionID, formID: blocker.id, answer: { q0: "Revise" } }, call)
      const revision = await nextForm("RFC approval")
      assert.equal(await agent(sessionID), "plan")
      await assertInPlace(sessionID)
      assert.equal(execFileSync("git", ["show", "HEAD:fixture.txt"], { cwd: directory, encoding: "utf8" }), "correct\n")
      assert.equal(readFileSync(`${directory}/other.txt`, "utf8"), "correct\n")
      assert(!existsSync(`${directory}/third.txt`))
      assert.match(JSON.stringify(await messages()), /Correct both pending outputs/)
      await session.form.reply({ sessionID, formID: revision.id, answer: { q0: "Implement" } }, call)
    }
    await wait(sessionID)
    if (answer === "Cancel" || answer === "Discuss") {
      assert.equal(await agent(sessionID), "plan")
      assert(!JSON.stringify(await messages()).includes("Relay finished."))
      await assertInPlace(sessionID)
      await session.switchAgent({ sessionID, agent: "build" }, call)
      await session.prompt({ sessionID, text: "Ordinary Build" }, call)
      await wait(sessionID)
      await assertInPlace(sessionID)
      continue
    }
    const report = mode === "default" ? "RETRIED_BUILD" : "RFC_COMPLETE"
    if (mode === "reload") {
      await until(async () => {
        const history = JSON.stringify(await messages())
        if (history.includes("Fixture failed")) throw new Error("Scripted model failed before reload")
        return history.includes("RELOAD_NOW")
      }, "integration review before reload", driverTimeout)
      await wait(sessionID)
      const path = process.env.XDG_CONFIG_HOME + "/opencode/opencode.json"
      const config = JSON.parse(readFileSync(path, "utf8"))
      config.plugins[0].package = process.env.UPGRADE_PACKAGE
      writeFileSync(path, JSON.stringify(config))
    }
    await until(async () => {
      const history = JSON.stringify(await messages())
      if (history.includes("Fixture failed")) throw new Error("Scripted model failed")
      return history.includes(report)
    }, report, driverTimeout)
    await wait(sessionID)
    const result = await session.get({ sessionID }, call)
    assert.equal(result.id, sessionID)
    assert.equal(result.agent, "build")
    const tools = (await messages()).filter(m => m.type === "assistant").flatMap(m => m.content.filter(p => p.type === "tool"))
    assert.equal(tools.filter(p => p.name === "question").length, mode === "revision" ? 3 : 1)
    if (mode === "worktree" || mode === "relocate") {
      assert.notEqual(result.location.directory, directory)
      assert.deepEqual(worktrees(), [directory, result.location.directory])
    } else {
      await assertInPlace(sessionID)
    }
    const children = (await session.list({}, call)).data.filter(s => s.parentID === sessionID)
    assert.deepEqual(children.map(c => c.agent).sort(), mode === "default" ? [] : mode === "reload" ? [
      ...Array(6).fill("relay-reviewer"), ...Array(5).fill("relay-worker"),
    ] : mode === "strong" ? [
      "relay-fixer-strong", ...Array(4).fill("relay-reviewer"), "relay-worker", "relay-worker-strong",
    ] : mode === "revision" ? [
      ...Array(2).fill("relay-fixer"), ...Array(4).fill("relay-reviewer"), ...Array(2).fill("relay-worker"),
    ] : [
      "relay-fixer", "relay-reviewer", "relay-reviewer", "relay-reviewer", "relay-reviewer", "relay-worker", "relay-worker",
    ])
    for (const child of children) assert.equal(child.location.directory, result.location.directory)
    if (mode !== "default") assert.equal(result.model?.id, "plan-test")
    if (mode === "local-only") assert.deepEqual(result.model, original)
    if (mode === "default") {
      await control(sessionID, "status", /Running/)
      await until(async () => JSON.stringify(await messages()).split("RETRIED_BUILD").length >= 4, "retry limit")
      await wait(sessionID)
      await control(sessionID, "status", /Three automatic retries/)
    }
    await session.prompt({ sessionID, text: "Ordinary Build" }, call)
    await wait(sessionID)
  } catch (error) {
    const history = await messages({ signal: AbortSignal.timeout(2000) }).catch(() => [])
    console.error(JSON.stringify(history.slice(0, 8)).slice(0, 4000))
    throw error
  }
}
