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
  return { call, base, stop: () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('locked when no APP_PASSWORD is set', async () => {
  const s = await start({});
  try {
    assert.equal((await s.call('/api/jobs')).status, 503);
    assert.equal((await s.call('/healthz')).status, 200);
    assert.equal((await s.call('/')).status, 200);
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
  } finally { s.stop(); }
});
