/**
 * HTTP API tests. Each case starts the real server in a child process so
 * env-driven settings (setup code, storage file, keys) are exercised as deployed.
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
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
  /** call(path, {method, body, cookie, headers}) */
  const call = (p, { method = 'GET', body, cookie, headers = {} } = {}) => fetch(base + p, { method, redirect: 'manual',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined });
  /** Sign in and return the session cookie ("opsai_session=..."). */
  const login = async (username, password) => {
    const r = await call('/api/login', { method: 'POST', body: { username, password } });
    assert.equal(r.status, 200, `login ${username}: ${await r.clone().text()}`);
    return r.headers.get('set-cookie').split(';')[0];
  };
  return { call, login, base, dataFile: clean.DATA_FILE, stop: () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

/** Start with an owner "boss" already created through setup; returns the owner's cookie too. */
async function startWithOwner(env = {}) {
  const s = await start({ SETUP_CODE: 'ABCD-1234', SECRETS_KEY: 'k', ...env });
  const r = await s.call('/api/setup', { method: 'POST', body: { code: 'abcd-1234', name: 'Boss', username: 'Boss', password: 'owner-pass-1' } });
  assert.equal(r.status, 200, await r.clone().text());
  s.owner = r.headers.get('set-cookie').split(';')[0];
  return s;
}

test('setup: locked until the owner is created with the one-time code, then closed', async () => {
  const s = await start({ SETUP_CODE: 'ABCD-1234', SECRETS_KEY: 'k' });
  try {
    assert.deepEqual(await (await s.call('/api/status')).json(), { setupNeeded: true, setupAvailable: true, legacyUpgrade: false, minPassword: 10 });
    assert.equal((await s.call('/api/jobs')).status, 401);
    assert.equal((await s.call('/healthz')).status, 200);
    assert.equal((await s.call('/')).status, 200);
    const body = { code: 'WRONG', name: 'A', username: 'alice', password: 'longenough1' };
    assert.equal((await s.call('/api/setup', { method: 'POST', body })).status, 401);
    assert.equal((await s.call('/api/setup', { method: 'POST', body: { ...body, code: 'abcd-1234', password: 'short' } })).status, 400);
    assert.equal((await s.call('/api/setup', { method: 'POST', body: { ...body, code: 'abcd-1234', username: 'Bad Name!' } })).status, 400);
    const ok = await s.call('/api/setup', { method: 'POST', body: { ...body, code: 'abcd-1234' } });
    assert.equal(ok.status, 200);
    const setCookie = ok.headers.get('set-cookie');
    assert.match(setCookie, /opsai_session=[A-Za-z0-9_-]{40,}; Path=\/; HttpOnly; SameSite=Lax/);
    const me = await (await s.call('/api/me', { cookie: setCookie.split(';')[0] })).json();
    assert.equal(me.user.role, 'owner'); assert.equal(me.user.username, 'alice'); assert.equal(me.user.passwordHash, undefined);
    assert.equal((await (await s.call('/api/status')).json()).setupNeeded, false);
    assert.equal((await s.call('/api/setup', { method: 'POST', body: { ...body, code: 'abcd-1234', username: 'mallory' } })).status, 409);
  } finally { s.stop(); }
});

test('no setup code and no accounts: stays locked', async () => {
  const s = await start({});
  try {
    assert.deepEqual(await (await s.call('/api/status')).json(), { setupNeeded: true, setupAvailable: false, legacyUpgrade: false, minPassword: 10 });
    assert.equal((await s.call('/api/setup', { method: 'POST', body: { code: '', username: 'x1', password: 'longenough1' } })).status, 503);
    assert.equal((await s.call('/api/login', { method: 'POST', body: { username: 'x1', password: 'longenough1' } })).status, 401);
  } finally { s.stop(); }
});

test('upgrade: old shared password makes the first sign-in the owner, then retires', async () => {
  const s = await start({ APP_PASSWORD: 'old-shared-pw', SECRETS_KEY: 'k' });
  try {
    assert.equal((await (await s.call('/api/status')).json()).legacyUpgrade, true);
    assert.equal((await s.call('/api/login', { method: 'POST', body: { username: 'chase', password: 'wrong-one-xx' } })).status, 401);
    const r = await (await s.call('/api/login', { method: 'POST', body: { username: 'Chase', password: 'old-shared-pw' } })).json();
    assert.equal(r.upgraded, true); assert.equal(r.user.role, 'owner'); assert.equal(r.user.username, 'chase');
    assert.equal((await (await s.call('/api/status')).json()).legacyUpgrade, false);
    // the shared password no longer creates or opens other accounts
    assert.equal((await s.call('/api/login', { method: 'POST', body: { username: 'someone', password: 'old-shared-pw' } })).status, 401);
    await s.login('chase', 'old-shared-pw');
  } finally { s.stop(); }
});

test('team: owner adds staff; temp password must be changed; staff can\'t do owner things', async () => {
  const s = await startWithOwner();
  try {
    const add = await (await s.call('/api/users', { method: 'POST', cookie: s.owner, body: { name: 'Dana Dispatch', username: 'dana', role: 'staff' } })).json();
    assert.match(add.tempPassword, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    assert.equal((await s.call('/api/users', { method: 'POST', cookie: s.owner, body: { name: 'Dup', username: 'dana' } })).status, 409);

    const dana = await s.login('dana', add.tempPassword);
    const blocked = await s.call('/api/jobs', { cookie: dana });
    assert.equal(blocked.status, 403); assert.equal((await blocked.json()).mustChangePassword, true);
    assert.equal((await s.call('/api/password', { method: 'PUT', cookie: dana, body: { current: 'nope', next: 'dana-own-pw-1' } })).status, 400);
    const changed = await s.call('/api/password', { method: 'PUT', cookie: dana, body: { current: add.tempPassword, next: 'dana-own-pw-1' } });
    assert.equal(changed.status, 200);
    assert.equal((await s.call('/api/jobs', { cookie: dana })).status, 401, 'old session ends after a password change');
    const dana2 = changed.headers.get('set-cookie').split(';')[0];

    assert.equal((await s.call('/api/jobs', { cookie: dana2 })).status, 200);
    const job = await (await s.call('/api/jobs', { method: 'POST', cookie: dana2, body: { note: 'no heat', town: 'Helena' } })).json();
    assert.equal(job.createdBy, 'Dana Dispatch');
    for (const [method, p, body] of [['GET', '/api/keys'], ['PUT', '/api/keys', { name: 'XAI_API_KEY', value: 'x' }], ['GET', '/api/users'],
      ['POST', '/api/users', { username: 'evil' }], ['PUT', '/api/settings', { hours: 'x' }], ['POST', '/api/connectors/gmail/connect']]) {
      assert.equal((await s.call(p, { method, cookie: dana2, body })).status, 403, `${method} ${p} must be owner-only`);
    }
    assert.equal((await s.call('/api/settings', { cookie: dana2 })).status, 200, 'staff can read business details');
    const list = await (await s.call('/api/users', { cookie: s.owner })).json();
    assert.deepEqual(list.map((u) => u.username).sort(), ['boss', 'dana']);
    assert.ok(list.every((u) => u.passwordHash === undefined));
  } finally { s.stop(); }
});

test('team: turning off access and resetting passwords end sessions; last owner is protected', async () => {
  const s = await startWithOwner();
  try {
    const { user, tempPassword } = await (await s.call('/api/users', { method: 'POST', cookie: s.owner, body: { name: 'Tech', username: 'tech' } })).json();
    let tech = await s.login('tech', tempPassword);
    const ch = await s.call('/api/password', { method: 'PUT', cookie: tech, body: { current: tempPassword, next: 'tech-pass-123' } });
    tech = ch.headers.get('set-cookie').split(';')[0];

    assert.equal((await s.call(`/api/users/${user.id}`, { method: 'PATCH', cookie: s.owner, body: { active: false } })).status, 200);
    assert.equal((await s.call('/api/jobs', { cookie: tech })).status, 401);
    assert.equal((await s.call('/api/login', { method: 'POST', body: { username: 'tech', password: 'tech-pass-123' } })).status, 401);
    await s.call(`/api/users/${user.id}`, { method: 'PATCH', cookie: s.owner, body: { active: true } });
    tech = await s.login('tech', 'tech-pass-123');

    const reset = await (await s.call(`/api/users/${user.id}/reset-password`, { method: 'POST', cookie: s.owner })).json();
    assert.equal((await s.call('/api/jobs', { cookie: tech })).status, 401);
    assert.equal((await s.call('/api/login', { method: 'POST', body: { username: 'tech', password: 'tech-pass-123' } })).status, 401);
    await s.login('tech', reset.tempPassword);

    const me = (await (await s.call('/api/me', { cookie: s.owner })).json()).user;
    assert.equal((await s.call(`/api/users/${me.id}`, { method: 'PATCH', cookie: s.owner, body: { role: 'staff' } })).status, 400);
    assert.equal((await s.call(`/api/users/${me.id}`, { method: 'PATCH', cookie: s.owner, body: { active: false } })).status, 400);
    assert.equal((await s.call(`/api/users/${me.id}/reset-password`, { method: 'POST', cookie: s.owner })).status, 400);
    // a second owner can demote the first, but not leave zero owners
    await s.call(`/api/users/${user.id}`, { method: 'PATCH', cookie: s.owner, body: { role: 'owner' } });
    assert.equal((await s.call(`/api/users/${me.id}`, { method: 'PATCH', cookie: s.owner, body: { role: 'staff' } })).status, 400, 'still cannot demote yourself');
  } finally { s.stop(); }
});

test('sign-in protections: generic errors, lockout, logout, cross-site writes blocked', async () => {
  const s = await startWithOwner();
  try {
    const unknown = await (await s.call('/api/login', { method: 'POST', body: { username: 'nobody', password: 'whatever-123' } })).json();
    const wrong = await (await s.call('/api/login', { method: 'POST', body: { username: 'boss', password: 'whatever-123' } })).json();
    assert.equal(unknown.error, wrong.error, 'same message whether or not the username exists');
    assert.equal((await s.call('/api/jobs', { method: 'POST', cookie: s.owner, headers: { Origin: 'https://evil.example' }, body: { note: 'x' } })).status, 403);
    assert.equal((await s.call('/api/jobs', { method: 'POST', cookie: s.owner, headers: { Origin: s.base }, body: { note: 'x' } })).status, 201);
    const out = await s.call('/api/logout', { method: 'POST', cookie: s.owner });
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await s.call('/api/jobs', { cookie: s.owner })).status, 401);
    for (let i = 0; i < 10; i++) await s.call('/api/login', { method: 'POST', body: { username: 'boss', password: 'bad-guess-123' } });
    assert.equal((await s.call('/api/login', { method: 'POST', body: { username: 'boss', password: 'owner-pass-1' } })).status, 429);
  } finally { s.stop(); }
});

test('jobs, status validation, settings, briefing (demo mode)', async () => {
  const s = await startWithOwner();
  const cookie = s.owner;
  try {
    const job = await (await s.call('/api/jobs', { method: 'POST', cookie, body: { customer: 'Test', town: 'Helena', phone: '406-555-0100', note: "furnace won't start" } })).json();
    assert.equal(job.level, 'URGENT');
    assert.equal((await s.call('/api/jobs', { method: 'POST', cookie, body: {} })).status, 400);
    assert.equal((await s.call(`/api/jobs/${job.id}`, { method: 'PATCH', cookie, body: { status: 'bogus' } })).status, 400);
    assert.equal((await (await s.call(`/api/jobs/${job.id}`, { method: 'PATCH', cookie, body: { status: 'scheduled' } })).json()).status, 'scheduled');
    assert.equal((await s.call('/api/jobs/missing', { method: 'PATCH', cookie, body: { status: 'done' } })).status, 404);
    await s.call('/api/settings', { method: 'PUT', cookie, body: { hours: '7-5', junk: 'x' } });
    const set = await (await s.call('/api/settings', { cookie })).json();
    assert.equal(set.hours, '7-5'); assert.equal(set.junk, undefined);
    const brief = await (await s.call('/api/briefing', { method: 'POST', cookie })).json();
    assert.match(brief.facts, /Open jobs: 1/);
    assert.match(brief.reply, /Demo mode/);
    const info = await (await s.call('/api/info', { cookie })).json();
    assert.equal(info.storage, 'file'); assert.equal(info.user.username, 'boss');
  } finally { s.stop(); }
});

test('pasted keys: verified with xAI, encrypted at rest, never returned, used for chat', async () => {
  const seen = [];
  const fakeXai = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    if (req.headers.authorization === 'Bearer xai-bad') { res.writeHead(401); return res.end('{}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url.endsWith('/models') ? { data: [] } : { choices: [{ message: { role: 'assistant', content: 'pong from fake grok' } }] }));
  });
  await new Promise((r) => fakeXai.listen(0, r));
  const s = await startWithOwner({ SECRETS_KEY: 'test-secret', XAI_BASE_URL: `http://127.0.0.1:${fakeXai.address().port}` });
  const cookie = s.owner;
  try {
    assert.match((await (await s.call('/api/chat', { method: 'POST', cookie, body: { messages: [{ role: 'user', content: 'hi' }] } })).json()).reply, /Demo mode/);
    const bad = await s.call('/api/keys', { method: 'PUT', cookie, body: { name: 'XAI_API_KEY', value: 'xai-bad' } });
    assert.equal(bad.status, 400); assert.match((await bad.json()).error, /rejected/);
    const good = await (await s.call('/api/keys', { method: 'PUT', cookie, body: { name: 'XAI_API_KEY', value: '  xai-good-123  ' } })).json();
    assert.equal(good.verified, true);
    const keys = await (await s.call('/api/keys', { cookie })).text();
    assert.ok(!keys.includes('xai-good-123'), 'key value must never be returned');
    assert.equal(JSON.parse(keys).keys.find((k) => k.name === 'XAI_API_KEY').source, 'app');
    const onDisk = fs.readFileSync(s.dataFile, 'utf8');
    assert.ok(!onDisk.includes('xai-good-123'), 'key must be encrypted at rest');
    assert.match(onDisk, /"XAI_API_KEY": "v1\./);
    assert.ok(!/opsai_session|owner-pass-1/.test(onDisk), 'no raw session tokens or passwords at rest');
    const chat = await (await s.call('/api/chat', { method: 'POST', cookie, body: { messages: [{ role: 'user', content: 'hi' }] } })).json();
    assert.equal(chat.reply, 'pong from fake grok');
    assert.ok(seen.some((l) => l === 'POST /chat/completions Bearer xai-good-123'), 'trimmed key is sent to xAI');
    assert.equal((await (await s.call('/api/info', { cookie })).json()).ai, true);
    assert.equal((await s.call('/api/keys', { method: 'PUT', cookie, body: { name: 'NOT_A_KEY', value: 'x' } })).status, 400);
    assert.equal((await s.call('/api/keys', { method: 'PUT', cookie, body: { name: 'COMPOSIO_API_KEY', value: 'has space' } })).status, 400);
    assert.equal((await s.call('/api/keys', { method: 'PUT', cookie, body: { name: 'XAI_API_KEY', value: '' } })).status, 200);
    assert.equal((await (await s.call('/api/info', { cookie })).json()).ai, false);
  } finally { s.stop(); fakeXai.close(); }
});

test('server env key wins; without SECRETS_KEY keys cannot be stored', async () => {
  let s = await startWithOwner({ XAI_API_KEY: 'from-render' });
  try {
    assert.equal((await s.call('/api/keys', { method: 'PUT', cookie: s.owner, body: { name: 'XAI_API_KEY', value: 'other' } })).status, 409);
    assert.equal((await (await s.call('/api/keys', { cookie: s.owner })).json()).keys[0].source, 'server');
  } finally { s.stop(); }
  s = await startWithOwner({ SECRETS_KEY: '' });
  try {
    assert.equal((await (await s.call('/api/keys', { cookie: s.owner })).json()).canStore, false);
    assert.equal((await s.call('/api/keys', { method: 'PUT', cookie: s.owner, body: { name: 'COMPOSIO_API_KEY', value: 'abc' } })).status, 503);
  } finally { s.stop(); }
});

test('static files: content types, no path traversal, Composio return link', async () => {
  const s = await start({});
  try {
    assert.equal((await s.call('/apple-touch-icon.png')).headers.get('content-type'), 'image/png');
    assert.equal((await s.call('/manifest.webmanifest')).headers.get('content-type'), 'application/manifest+json');
    assert.equal((await s.call('/..%2fserver.js')).status, 404);
    assert.equal((await s.call('/../package.json')).status, 404);
    const back = await s.call('/connected?status=success');
    assert.equal(back.status, 302); assert.equal(back.headers.get('location'), '/#settings');
  } finally { s.stop(); }
});
