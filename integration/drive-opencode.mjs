import { pathToFileURL } from 'node:url';
const { OpenCode } = await import(pathToFileURL(process.env.OPENCODE_RUNTIME + '/node_modules/@opencode/client/dist/promise/index.js'));
import { readFileSync } from 'node:fs';
const [baseUrl, directory, ...calls] = process.argv.slice(2);
const client = OpenCode.make({ baseUrl, headers: { authorization: 'Basic '+Buffer.from('opencode:'+process.env.OPENCODE_PASSWORD).toString('base64') } });
const session = await client.session.create({ location: { directory }, title: 'Relay parent' });
const options = () => ({ signal: AbortSignal.timeout(25_000) });
for (const part of calls) {
  const [name, raw = ''] = part.split(/:(.*)/s);
  let text = raw;
  if (text === 'approved-plan') {
    const {data} = await client.message.list({ sessionID: session.id });
    text = data.find(message => message.type === 'synthetic' && /plan hash ([a-f0-9]{12})/.test(message.text))?.text.match(/plan hash ([a-f0-9]{12})/)[1];
    if (!text) throw new Error('No plan hash in parent receipts');
  }
  await client.session.command({ sessionID: session.id, name, text }, options());
  await client.experimental.session.wait({ sessionID: session.id }, options());
}
const childResult = await client.session.list({ directory });
const sessions = (childResult.items ?? childResult.data ?? childResult).filter(s => s.metadata?.relay?.parentSessionID === session.id);
const parent = await client.session.get({ sessionID: session.id });
const messages = await client.message.list({ sessionID: session.id });
console.log(JSON.stringify({ parent, messages, sessions, fixture: readFileSync(directory + '/fixture.txt','utf8') }));
