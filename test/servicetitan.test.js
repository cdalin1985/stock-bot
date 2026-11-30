/** ServiceTitan client tests against a fake fetch (no network). */
const test = require('node:test');
const assert = require('node:assert');
const { createClient, daySnapshot, fromEnv } = require('../servicetitan');

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url, opts });
    const hit = routes.find(([re]) => re.test(url));
    const [status, body] = hit ? hit[1](url, calls) : [404, {}];
    return { ok: status < 400, status, json: async () => body, headers: { get: () => null } };
  };
  return { impl, calls };
}
const cfg = (impl) => ({ clientId: 'c', clientSecret: 's', appKey: 'k', tenantId: '123', env: 'integration', fetchImpl: impl });
const tok = [/connect\/token/, () => [200, { access_token: 'T', expires_in: 900 }]];

test('auth once, sends headers, follows hasMore paging', async () => {
  const { impl, calls } = fakeFetch([tok, [/jpm\/v2\/tenant\/123\/appointments/, (u) =>
    [200, new URL(u).searchParams.get('page') === '1' ? { data: [{ id: 1 }], hasMore: true } : { data: [{ id: 2 }], hasMore: false }]]]);
  const st = createClient(cfg(impl));
  const a = await st.appointments('2026-11-29', '2026-11-30');
  assert.deepEqual(a.map((x) => x.id), [1, 2]);
  assert.equal(calls.filter((c) => /token/.test(c.url)).length, 1);
  const apiCall = calls.find((c) => /appointments/.test(c.url));
  assert.equal(apiCall.opts.headers['ST-App-Key'], 'k');
  assert.equal(apiCall.opts.headers.Authorization, 'Bearer T');
  assert.match(apiCall.url, /^https:\/\/api-integration\.servicetitan\.io\//);
});

test('unpaid invoices handle string/null balances', async () => {
  const { impl } = fakeFetch([tok, [/invoices/, () => [200, { data: [{ id: 1, balance: '120.50' }, { id: 2, balance: null }, { id: 3, balance: 0 }], hasMore: false }]]]);
  const inv = await createClient(cfg(impl)).unpaidInvoices('2026-10-30');
  assert.deepEqual(inv.map((i) => [i.id, i.balance]), [[1, 120.5]]);
});

test('daySnapshot summarizes', async () => {
  const { impl } = fakeFetch([tok, [/appointments/, () => [200, { data: [{ jobId: 9, start: 'x', status: 'Scheduled' }], hasMore: false }]],
    [/invoices/, () => [200, { data: [{ balance: 50 }], hasMore: false }]]]);
  const s = await daySnapshot(createClient(cfg(impl)));
  assert.match(s, /1 appointments/); assert.match(s, /\$50\.00/);
});

test('auth failure surfaces clearly; fromEnv null when unset', async () => {
  const { impl } = fakeFetch([[/connect\/token/, () => [401, {}]]]);
  await assert.rejects(createClient(cfg(impl)).jobs('2026-01-01'), /auth failed/);
  assert.equal(fromEnv({}), null);
});
