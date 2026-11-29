/** Composio connector tests with a fake SDK and fake xAI (no network). */
const test = require('node:test');
const assert = require('node:assert');
const { fromEnv, isWriteTool } = require('../composio');

const tool = (name) => ({ type: 'function', function: { name, parameters: {} } });
function fakeSdk(log) {
  class Composio {
    constructor(o) { this.provider = o.provider; }
    tools = { get: async (uid, o) => { log.push(['get', uid, o.toolkits]); return [tool('GMAIL_FETCH_EMAILS'), tool('GMAIL_SEND_EMAIL'), tool('GOOGLECALENDAR_EVENTS_LIST')]; } };
    connectedAccounts = { list: async () => ({ items: [{ toolkit: { slug: 'gmail' }, status: 'ACTIVE' }] }) };
    toolkits = { authorize: async (uid, slug) => ({ redirectUrl: `https://connect.example/${slug}` }) };
  }
  class OpenAIProvider {
    async handleToolCalls(uid, c) {
      log.push(['exec', uid, c.choices[0].message.tool_calls.map((t) => t.function.name)]);
      return c.choices[0].message.tool_calls.map((t) => ({ role: 'tool', tool_call_id: t.id, content: '{"emails":3}' }));
    }
  }
  return { Composio, OpenAIProvider };
}
const env = { COMPOSIO_API_KEY: 'k', COMPOSIO_TOOLKITS: 'gmail,googlecalendar' };

test('write tools are detected', () => {
  assert.ok(isWriteTool('GMAIL_SEND_EMAIL'));
  assert.ok(!isWriteTool('GMAIL_FETCH_EMAILS'));
});

test('null without API key', () => assert.equal(fromEnv({}), null));

test('read-only by default; writes opt-in', async () => {
  const ro = await fromEnv(env, fakeSdk([])).tools();
  assert.deepEqual(ro.map((t) => t.function.name), ['GMAIL_FETCH_EMAILS', 'GOOGLECALENDAR_EVENTS_LIST']);
  const rw = await fromEnv({ ...env, COMPOSIO_ALLOW_WRITES: '1' }, fakeSdk([])).tools();
  assert.equal(rw.length, 3);
});

test('status and connect', async () => {
  const c = fromEnv(env, fakeSdk([]));
  assert.deepEqual(await c.status(), [{ toolkit: 'gmail', connected: true }, { toolkit: 'googlecalendar', connected: false }]);
  assert.equal(await c.connect('googlecalendar'), 'https://connect.example/googlecalendar');
  await assert.rejects(c.connect('slack'), /not in COMPOSIO_TOOLKITS/);
});

test('grok tool loop runs tools then answers; blocks disabled tools', async () => {
  const log = [];
  const connectors = fromEnv(env, fakeSdk(log));
  const { grok } = require('../ai').createAI({ getKey: () => 'k', model: 'm' });
  let n = 0;
  const xai = async (msgs, tools) => {
    assert.ok(tools.length > 0);
    n++;
    if (n === 1) return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'GMAIL_FETCH_EMAILS', arguments: '{}' } }] } }] };
    assert.equal(msgs.at(-1).role, 'tool');
    return { choices: [{ message: { role: 'assistant', content: 'You have 3 new emails.' } }] };
  };
  assert.equal(await grok([{ role: 'user', content: 'inbox?' }], {}, connectors, xai), 'You have 3 new emails.');
  assert.deepEqual(log.find((l) => l[0] === 'exec')[2], ['GMAIL_FETCH_EMAILS']);

  const sneaky = async () => ({ choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'b', type: 'function', function: { name: 'GMAIL_SEND_EMAIL', arguments: '{}' } }] } }] });
  await assert.rejects(grok([{ role: 'user', content: 'x' }], {}, connectors, sneaky), /not enabled/);
});
