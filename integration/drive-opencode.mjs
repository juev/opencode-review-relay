import assert from "node:assert/strict"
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
for (const id of ["relay-worker", "relay-reviewer", "relay-fixer"]) {
  assert.equal(agents.find(a => a.id === id)?.mode, "subagent", id)
}
const skills = (await client.skill.list({ location }, call)).data
for (const id of ["relay-grill-me", "relay-code-review", "relay-orchestrator"]) {
  assert(skills.some(s => s.id === id), id)
}
const create = async agent => (await session.create({ location, agent, title: "Test RFC" }, call)).id
const wait = sessionID => client.experimental.session.wait({ sessionID }, call)
const agent = async sessionID => (await session.get({ sessionID }, call)).agent
const ordinary = await create("plan")
await session.prompt({ sessionID: ordinary, text: "Ordinary planning" }, call)
await wait(ordinary)
assert.equal(await agent(ordinary), "plan")

for (const answer of mode === "default" ? ["Yes, proceed"] : ["Cancel", "Discuss", "Implement"]) {
  const sessionID = await create("build")
  const messages = async () => (await client.message.list({ sessionID, limit: 80 }, call)).data
  try {
    await session.command({ sessionID, name: "rfc", text: "Fix both outputs" }, call)
    const form = await until(async () => (await session.form.list({ sessionID }, call))[0], "approval")
    assert.equal(form.fields[0].title, "RFC approval")
    assert.equal(await agent(sessionID), "plan")
    await session.form.reply({ sessionID, formID: form.id, answer: { q0: answer } }, call)
    await wait(sessionID)
    if (mode === "default") {
      await until(async () => JSON.stringify(await messages()).includes("STOPPED_WITH_CAUSE"), "free-text decision")
      await wait(sessionID)
      assert.equal(await agent(sessionID), "build")
      continue
    }
    if (answer !== "Implement") {
      assert.equal(await agent(sessionID), "plan")
      await session.switchAgent({ sessionID, agent: "build" }, call)
      await session.prompt({ sessionID, text: "Ordinary Build" }, call)
      await wait(sessionID)
      continue
    }
    await until(async () => {
      const history = JSON.stringify(await messages())
      if (history.includes("Fixture failed")) throw new Error("Scripted model failed")
      return history.includes("RFC_COMPLETE")
    }, "implementation", driverTimeout)
    await wait(sessionID)
    const children = (await session.list({}, call)).data.filter(s => s.parentID === sessionID)
    assert.deepEqual(children.map(c => c.agent).sort(), [
      "relay-fixer", "relay-reviewer", "relay-reviewer", "relay-reviewer", "relay-reviewer", "relay-worker", "relay-worker",
    ])
    assert.equal(await agent(sessionID), "build")
    assert.equal((await session.get({ sessionID }, call)).model?.id, "plan-test")
    await session.prompt({ sessionID, text: "Ordinary Build" }, call)
    await wait(sessionID)
  } catch (error) {
    console.error(JSON.stringify(await messages()).slice(0, 2500))
    throw error
  }
}
