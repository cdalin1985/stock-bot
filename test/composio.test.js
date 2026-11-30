/** Composio connector tests with a fake SDK and fake xAI (no network). */
const test = require('node:test');
const assert = require('node:assert');
const { fromEnv, isWriteTool } = require('../composio');

const tool = (name) => ({ type: 'function', function: { name, parameters: {} } });
function fakeSdk(log) {
  class Composio {
    constructor(o) { this.provider = o.provider; }
    tools = { get: async (uid, o) => { log.push(['get', uid, o.toolkits]); return [tool('GMAIL_FETCH_EMAILS'), tool('GMAIL_SEND_EMAIL'), tool('GOOGLECALENDAR_EVENTS_LIST')]; } };
    authConfigs = {
      list: async (q) => { log.push(['acList', q.toolkit]); return { items: q.toolkit === 'gmail' ? [{ id: 'ac_gmail', toolkit: { slug: 'gmail' }, status: 'ENABLED' }] : [] }; },
      create: async (slug, o) => { log.push(['acCreate', slug, o.type]); return { id: `ac_new_${slug}` }; },
    };
    connectedAccounts = {
      list: async () => ({ items: [{ toolkit: { slug: 'gmail' }, status: 'ACTIVE' }] }),
      link: async (uid, ac, o) => { log.push(['link', uid, ac, o?.callbackUrl]); return { id: 'cr_1', redirectUrl: `https://connect.example/${ac}` }; },
    };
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

test('status and connect via link(), reusing or creating a managed auth config', async () => {
  const log = [];
  const c = fromEnv(env, fakeSdk(log));
  assert.deepEqual(await c.status(), [{ toolkit: 'gmail', connected: true }, { toolkit: 'googlecalendar', connected: false }]);
  assert.equal(await c.connect('gmail', 'https://app.example/connected'), 'https://connect.example/ac_gmail');
  assert.ok(!log.some((l) => l[0] === 'acCreate' && l[1] === 'gmail'), 'existing gmail config is reused');
  assert.deepEqual(log.find((l) => l[0] === 'link'), ['link', 'intermountain-office', 'ac_gmail', 'https://app.example/connected']);
  assert.equal(await c.connect('googlecalendar'), 'https://connect.example/ac_new_googlecalendar');
  assert.deepEqual(log.find((l) => l[0] === 'acCreate'), ['acCreate', 'googlecalendar', 'use_composio_managed_auth']);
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
