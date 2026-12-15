import { pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { relayRpc, runRequest } from '../src/run-command.js';
const { OpenCode } = await import(pathToFileURL(process.env.OPENCODE_RUNTIME + '/node_modules/@opencode/client/dist/promise/index.js'));
const [baseUrl, directory, task, mode] = process.argv.slice(2);
const client = OpenCode.make({ baseUrl, headers: { authorization: 'Basic '+Buffer.from('opencode:'+process.env.OPENCODE_PASSWORD).toString('base64') } });
const call = { signal: AbortSignal.timeout(50_000) };
let sessionID;
const messages = async () => (await client.message.list({ sessionID, limit: 100 }, call)).data;
const fixture = () => readFileSync(directory + '/fixture.txt','utf8');
const info = async () => await client.session.get({ sessionID }, call);
const denyAll = (rules) => Array.isArray(rules) && rules.some((rule) => rule?.action === '*' && rule?.resource === '*' && rule?.effect === 'deny');
const approvalForms = async () => (await client.session.form.list({ sessionID }, call)).filter(f => f.metadata?.relay?.kind === 'plan-approval');
const inbox = async () => (await client.session.inbox.list({ sessionID }, call)).map(m => JSON.stringify(m));
const statuses = async () => (await inbox()).join('\n');
async function output() {
  const all = await client.session.list({}, call);
  const sessions = (all.data ?? all.items ?? all).filter(s => s.metadata?.relay?.parentSessionID === sessionID);
  const author = sessions.find(s => s.metadata.relay.role === 'worker');
  const turns = mode === 'workflow' && author
    ? (await client.message.list({ sessionID: author.id, limit: 100 }, call)).data
        .filter(m => m.type === 'user').map(m => m.metadata?.relay?.phase)
    : [];
  console.log(JSON.stringify({ messages: await messages(), statuses: await statuses(), fixture: fixture(), forms: (await approvalForms()).map(f => f.id), sessions, turns }));
}
const pluginActive = async () => {
  try {
    const list = (await client.plugin.list({ location: { directory } }, call)).data;
    return list.find(p => p.id === 'review-relay' || JSON.stringify(p.source).includes('opencode-review-relay'));
  } catch (error) {
    if (error?.reason === 'UnexpectedStatus' && error.cause?.status === 503) return;
    throw error;
  }
};
async function until(get, name) {
  const stop = Date.now() + (mode === 'localonly' ? 25_000 : 16_000);
  while (Date.now() < stop) {
    const data = await get();
    if (data) return data;
    await sleep(75);
  }
  throw new Error(`${name} timed out${sessionID ? `: ${JSON.stringify(await messages())}` : ''}`);
}
async function switchTo(agent) {
  await client.session.switchAgent({ sessionID, agent }, call);
}
async function planTurn(text) {
  if (mode !== 'initial') await switchTo('plan');
  await client.session.prompt({ sessionID, text }, call);
  await client.experimental.session.wait({ sessionID }, call);
  if (mode === 'initial' && (await messages()).some(m => m.type === 'agent-switched')) {
    throw new Error('Expected a direct Plan start without an agent switch');
  }
}
async function expectGated() {
  const parent = await info();
  if (!denyAll(parent.permissions)) throw new Error('Build was not gated while the approval form was open');
}
async function expectRestored() {
  await until(async () => !denyAll((await info()).permissions), 'permission restore');
}
const loadedPlugin = await until(pluginActive, 'relay plugin listing');
if (loadedPlugin.state?.status !== 'active') {
  throw new Error(`relay plugin is not active: ${JSON.stringify(loadedPlugin)}`);
}
const agents = await until(async () => {
  const { data } = await client.agent.list({ location: { directory } }, call);
  return data.some(a => a.id === 'relay-reviewer') && data;
}, 'Relay agent registration');
for (const id of ['relay-worker', 'relay-fixer', 'relay-reviewer']) {
  const agent = agents.find(a => a.id === id);
  if (!agent?.hidden) throw new Error(`Missing hidden profile: ${id}`);
  if (['final', 'repair'].includes(mode) && !agent.permissions.some(r => r.action === 'glob' && r.effect === 'deny')) {
    throw new Error(`Missing Build denial: ${id}`);
  }
}
const visible = agents.filter(a => a.mode !== 'subagent' && !a.hidden).map(a => a.id).sort();
const expected = mode === 'workflow' ? ['author', 'build', 'inspector', 'plan'] : ['build', 'plan'];
if (visible.join() !== expected.join()) throw new Error(`Unexpected agent switcher: ${visible}`);
const agent = mode === 'initial' ? 'plan' : 'build';
({ id: sessionID } = await client.session.create({ location: { directory }, title: 'Relay parent', agent }, call));
if (mode === 'dirty') {
  await switchTo('plan');
  const refused = (entry) => /Plan entry refused.*clean Git working tree/.test(entry);
  await until(async () => (await inbox()).some(refused), 'dirty entry refusal');
  await switchTo('build');
  // Drain the first exit through the next entry without prompting either agent.
  await switchTo('plan');
  await until(async () => (await inbox()).filter(refused).length >= 2, 'second dirty entry refusal');
} else {
  await planTurn(task);
  if (mode === 'compact') {
    await client.session.compact({ sessionID }, call);
    await client.experimental.session.wait({ sessionID }, call);
    await until(async () => (await messages()).some(m => m.type === 'compaction' && m.status === 'completed'), 'compaction');
  }
  if (['reload', 'replan', 'command-reload'].includes(mode)) {
    await client.location.reload({ location: { directory } }, call);
    await until(async () => (await pluginActive())?.state?.status === 'active', 'Relay reload');
    // A rename between checkpoint and exit breaks durable event adjacency.
    if (mode === 'replan') await client.session.update({ sessionID, title: 'After reload' }, call);
  }
  if (mode.startsWith('command')) {
    const request = runRequest(sessionID, (await messages()).reverse());
    const relay = client.rpc(relayRpc);
    const result = await relay.run(request, { ...call, location: { directory } });
    if (result.error) throw new Error(result.error);
    await until(async () => /PARENT_RESUMED|relay: (failed|stopped)/.test(JSON.stringify(await messages()) + await statuses()), 'command handoff');
    if ((await info()).agent !== 'build' || (await client.session.form.list({ sessionID }, call)).length) {
      throw new Error('Expected a direct handoff to Build without a form');
    }
    if (!(await relay.run(request, { ...call, location: { directory } })).error) throw new Error('Accepted duplicate approval');
  } else await confirmForm();
}
await expectRestored();
await output();

async function confirmForm() {
  await switchTo('build');
  if (mode === 'replan' || mode === 'compact') {
    const form = await until(async () => (await client.session.form.list({ sessionID }, call))
      .find(f => f.metadata?.relay?.kind === 'replan'), 'Replan');
    await expectGated();
    if ((await approvalForms()).length) throw new Error('Unverified plan offered');
    await client.session.form.reply({ sessionID, formID: form.id, answer: { decision: 'replan' } }, call);
    await expectRestored();
    const next = await until(async () => (await client.session.list({}, call)).data
      .find(s => s.id !== sessionID && s.title.startsWith('Replan')), 'new Plan session');
    if (next.agent !== 'plan' || next.parentID || next.location.directory !== directory) throw new Error('invalid Replan location');
    sessionID = next.id;
    await until(async () => (await messages()).some(m => m.type === 'user' && m.text.includes(task)), 'replanned task');
    await client.experimental.session.wait({ sessionID }, call);
    await switchTo('build');
  }
  const form = await until(async () => (await approvalForms())[0], 'plan approval');
  const expected = { workflow: 'make -f Makefile test', check: 'npm test' }[mode];
  if (expected && !form.fields[0].description.includes(expected)) throw new Error(`missing check: ${expected}`);
  if (fixture() !== 'original\n') throw new Error('unexpected write before approval');
  await expectGated();
  if (mode === 'stale') writeFileSync(directory + '/fixture.txt', 'new outside edit\n');
  const cancel = ['cancel', 'oldplan', 'reload', 'replan', 'compact'].includes(mode);
  await client.session.form.reply({ sessionID, formID: form.id, answer: { decision: cancel ? 'cancel' : 'run' } }, call);
  const terminal = cancel ? /plan discarded/ : mode === 'stale' ? /refusing to start.*source changed/ : /relay: (approved|failed|stopped)/;
  if (!cancel && mode !== 'stale' && mode !== 'check') {
    await until(async () => /PARENT_RESUMED|relay: (failed|stopped)/.test(JSON.stringify(await messages()) + await statuses()), 'resumed parent');
  } else await until(async () => terminal.test(await statuses()), 'review relay');
  if (mode === 'oldplan') {
    await expectRestored();
    const before = (await approvalForms()).map(f => f.id);
    // A fresh Plan entry with no new plan must not resurrect the cancelled one.
    await switchTo('plan');
    await switchTo('build');
    await until(async () => /no complete machine-readable plan found in this Plan session/.test(await statuses()), 'no-plan refusal');
    const after = (await approvalForms()).map(f => f.id);
    if (after.some(id => !before.includes(id))) throw new Error('an older plan was offered again');
  }
  if (cancel && fixture() !== 'original\n') throw new Error('cancel changed the fixture');
}
