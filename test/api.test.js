/**
 * HTTP API tests. Each case starts the real server in a child process so
 * env-driven settings (password, storage file) are exercised as deployed.
 */
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function start(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opsai-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const clean = { PATH: process.env.PATH, PORT: String(port), DATA_FILE: path.join(dir, 'db.json'), ...env };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: clean, stdio: 'pipe' });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/healthz')).ok) break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const call = (p, { method = 'GET', body, pw } = {}) => fetch(base + p, { method,
    headers: { 'Content-Type': 'application/json', ...(pw !== undefined ? { 'x-app-password': pw } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { call, base, dataFile: clean.DATA_FILE, stop: () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('locked until setup; setup needs the one-time code; then closes', async () => {
  const s = await start({ SETUP_CODE: 'ABCD-1234', SECRETS_KEY: 'k' });
  try {
    assert.deepEqual(await (await s.call('/api/status')).json(), { setupNeeded: true, setupAvailable: true, minPassword: 10 });
    assert.equal((await s.call('/api/jobs')).status, 503);
    assert.equal((await s.call('/healthz')).status, 200);
    assert.equal((await s.call('/')).status, 200);
    assert.equal((await s.call('/api/setup', { method: 'POST', body: { code: 'WRONG', password: 'longenough1' } })).status, 401);
    assert.equal((await s.call('/api/setup', { method: 'POST', body: { code: 'abcd-1234', password: 'short' } })).status, 400);
    assert.equal((await s.call('/api/setup', { method: 'POST', body: { code: 'abcd-1234', password: 'longenough1' } })).status, 200);
    assert.equal((await (await s.call('/api/status')).json()).setupNeeded, false);
    assert.equal((await s.call('/api/setup', { method: 'POST', body: { code: 'abcd-1234', password: 'hijacker-pw' } })).status, 409);
    assert.equal((await s.call('/api/jobs', { pw: 'hijacker-pw' })).status, 401);
    assert.equal((await s.call('/api/jobs', { pw: 'longenough1' })).status, 200);
    // change password
    assert.equal((await s.call('/api/password', { method: 'PUT', pw: 'longenough1', body: { current: 'nope', next: 'brand-new-pw' } })).status, 401);
    assert.equal((await s.call('/api/password', { method: 'PUT', pw: 'longenough1', body: { current: 'longenough1', next: 'brand-new-pw' } })).status, 200);
    assert.equal((await s.call('/api/jobs', { pw: 'longenough1' })).status, 401);
    assert.equal((await s.call('/api/jobs', { pw: 'brand-new-pw' })).status, 200);
  } finally { s.stop(); }
});

test('no setup code and no password: stays locked', async () => {
  const s = await start({});
  try {
    assert.deepEqual(await (await s.call('/api/status')).json(), { setupNeeded: true, setupAvailable: false, minPassword: 10 });
    assert.equal((await s.call('/api/setup', { method: 'POST', body: { code: '', password: 'longenough1' } })).status, 503);
    assert.equal((await s.call('/api/jobs')).status, 503);
  } finally { s.stop(); }
});

test('pasted keys: verified with xAI, encrypted at rest, never returned, used for chat', async () => {
  const http = require('node:http');
  const seen = [];
  const fakeXai = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    if (req.headers.authorization === 'Bearer xai-bad') { res.writeHead(401); return res.end('{}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url.endsWith('/models') ? { data: [] } : { choices: [{ message: { role: 'assistant', content: 'pong from fake grok' } }] }));
  });
  await new Promise((r) => fakeXai.listen(0, r));
  const s = await start({ APP_PASSWORD: 'pw', SECRETS_KEY: 'test-secret', XAI_BASE_URL: `http://127.0.0.1:${fakeXai.address().port}` });
  const pw = 'pw';
  try {
    assert.match((await (await s.call('/api/chat', { method: 'POST', pw, body: { messages: [{ role: 'user', content: 'hi' }] } })).json()).reply, /Demo mode/);
    const bad = await s.call('/api/keys', { method: 'PUT', pw, body: { name: 'XAI_API_KEY', value: 'xai-bad' } });
    assert.equal(bad.status, 400); assert.match((await bad.json()).error, /rejected/);
    const good = await (await s.call('/api/keys', { method: 'PUT', pw, body: { name: 'XAI_API_KEY', value: '  xai-good-123  ' } })).json();
    assert.equal(good.verified, true);
    const keys = await (await s.call('/api/keys', { pw })).text();
    assert.ok(!keys.includes('xai-good-123'), 'key value must never be returned');
    assert.equal(JSON.parse(keys).keys.find((k) => k.name === 'XAI_API_KEY').source, 'app');
    const onDisk = fs.readFileSync(s.dataFile, 'utf8');
    assert.ok(!onDisk.includes('xai-good-123'), 'key must be encrypted at rest');
    assert.match(onDisk, /"XAI_API_KEY": "v1\./);
    const chat = await (await s.call('/api/chat', { method: 'POST', pw, body: { messages: [{ role: 'user', content: 'hi' }] } })).json();
    assert.equal(chat.reply, 'pong from fake grok');
    assert.ok(seen.some((l) => l === 'POST /chat/completions Bearer xai-good-123'), 'trimmed key is sent to xAI');
    assert.equal((await (await s.call('/api/info', { pw })).json()).ai, true);
    assert.equal((await s.call('/api/keys', { method: 'PUT', pw, body: { name: 'NOT_A_KEY', value: 'x' } })).status, 400);
    assert.equal((await s.call('/api/keys', { method: 'PUT', pw, body: { name: 'COMPOSIO_API_KEY', value: 'has space' } })).status, 400);
    assert.equal((await s.call('/api/keys', { method: 'PUT', pw, body: { name: 'XAI_API_KEY', value: '' } })).status, 200);
    assert.equal((await (await s.call('/api/info', { pw })).json()).ai, false);
  } finally { s.stop(); fakeXai.close(); }
});

test('server env key wins and cannot be overwritten from the app', async () => {
  const s = await start({ APP_PASSWORD: 'pw', SECRETS_KEY: 'k', XAI_API_KEY: 'from-render' });
  try {
    assert.equal((await s.call('/api/keys', { method: 'PUT', pw: 'pw', body: { name: 'XAI_API_KEY', value: 'other' } })).status, 409);
    assert.equal((await (await s.call('/api/keys', { pw: 'pw' })).json()).keys[0].source, 'server');
  } finally { s.stop(); }
});

test('without SECRETS_KEY, keys cannot be stored', async () => {
  const s = await start({ APP_PASSWORD: 'pw' });
  try {
    assert.equal((await (await s.call('/api/keys', { pw: 'pw' })).json()).canStore, false);
    assert.equal((await s.call('/api/keys', { method: 'PUT', pw: 'pw', body: { name: 'COMPOSIO_API_KEY', value: 'abc' } })).status, 503);
  } finally { s.stop(); }
});

test('password required, wrong password rejected, lockout after 10 misses', async () => {
  const s = await start({ APP_PASSWORD: 'right-horse' });
  try {
    assert.equal((await s.call('/api/jobs')).status, 401);
    assert.equal((await s.call('/api/jobs', { pw: 'nope' })).status, 401);
    assert.equal((await s.call('/api/jobs', { pw: 'right-horse' })).status, 200);
    for (let i = 0; i < 10; i++) await s.call('/api/jobs', { pw: 'bad' });
    assert.equal((await s.call('/api/jobs', { pw: 'right-horse' })).status, 429);
  } finally { s.stop(); }
});

test('jobs, status validation, settings, briefing (demo mode)', async () => {
  const s = await start({ APP_PASSWORD: 'pw' });
  const pw = 'pw';
  try {
    const job = await (await s.call('/api/jobs', { method: 'POST', pw, body: { customer: 'Test', town: 'Helena', phone: '406-555-0100', note: "furnace won't start" } })).json();
    assert.equal(job.level, 'URGENT');
    assert.equal((await s.call('/api/jobs', { method: 'POST', pw, body: {} })).status, 400);
    assert.equal((await s.call(`/api/jobs/${job.id}`, { method: 'PATCH', pw, body: { status: 'bogus' } })).status, 400);
    assert.equal((await (await s.call(`/api/jobs/${job.id}`, { method: 'PATCH', pw, body: { status: 'scheduled' } })).json()).status, 'scheduled');
    assert.equal((await s.call('/api/jobs/missing', { method: 'PATCH', pw, body: { status: 'done' } })).status, 404);
    await s.call('/api/settings', { method: 'PUT', pw, body: { hours: '7-5', junk: 'x' } });
    const set = await (await s.call('/api/settings', { pw })).json();
    assert.equal(set.hours, '7-5'); assert.equal(set.junk, undefined);
    const brief = await (await s.call('/api/briefing', { method: 'POST', pw })).json();
    assert.match(brief.facts, /Open jobs: 1/);
    assert.match(brief.reply, /Demo mode/);
    const info = await (await s.call('/api/info', { pw })).json();
    assert.equal(info.storage, 'file');
  } finally { s.stop(); }
});

test('static files: content types and no path traversal', async () => {
  const s = await start({ APP_PASSWORD: 'pw' });
  try {
    assert.equal((await s.call('/apple-touch-icon.png')).headers.get('content-type'), 'image/png');
    assert.equal((await s.call('/manifest.webmanifest')).headers.get('content-type'), 'application/manifest+json');
    assert.equal((await s.call('/..%2fserver.js')).status, 404);
    assert.equal((await s.call('/../package.json')).status, 404);
    const back = await fetch(s.base + '/connected?status=success', { redirect: 'manual' });
    assert.equal(back.status, 302); assert.equal(back.headers.get('location'), '/#settings');
  } finally { s.stop(); }
});
