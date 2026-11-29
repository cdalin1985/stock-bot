/**
 * Intermountain Ops AI — Node HTTP server.
 * Serves the phone-first web app, the job board, owner settings, API-key
 * management, ServiceTitan lookups, Composio connectors and Grok chat.
 * Keys stay server-side. Every /api route except /api/status and /api/setup
 * needs the staff password, because the hosted app is on the public internet.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { company } = require('./knowledge');
const { triage } = require('./triage');
const ST = require('./servicetitan');
const config = require('./config');
const { createAI } = require('./ai');
const { createLimiter, clientIp, safeEqual } = require('./auth');
const store = require('./store').fromEnv();

const PORT = process.env.PORT || 3000;
const MODEL = process.env.XAI_MODEL || 'grok-4.7'; // per docs.x.ai/docs/models (checked 2026-11-29)
const ENV_PASSWORD = process.env.APP_PASSWORD || '';
const SETUP_CODE = process.env.SETUP_CODE || '';
const OPEN_LOCAL = process.env.ALLOW_NO_PASSWORD === '1'; // local development only
const MIN_PASSWORD = 10;
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const STATUSES = ['open', 'scheduled', 'done'];

const box = config.cipher(process.env.SECRETS_KEY);
const limiter = createLimiter();
let rt = { xaiKey: '', st: null, connectors: null, passwordHash: '', sources: {} };
const ai = createAI({ getKey: () => rt.xaiKey, model: MODEL, baseUrl: process.env.XAI_BASE_URL || undefined });

/** Reload keys, clients and password hash from env + database. */
async function refresh() { rt = await config.buildRuntime(store, box); }
const ready = refresh();

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); } });
  });
}

const hasPassword = () => !!ENV_PASSWORD || !!rt.passwordHash;

/** Password check against the server env password or the one set in the app. */
let lastGood = null; // sha256 of the last accepted password, so scrypt doesn't run on every request
function passwordOk(given) {
  if (!given) return false;
  const digest = crypto.createHash('sha256').update(`${rt.passwordHash}|${given}`).digest('hex');
  if (lastGood && safeEqual(digest, lastGood)) return true;
  const ok = (ENV_PASSWORD && safeEqual(given, ENV_PASSWORD)) || (rt.passwordHash && config.verifyPassword(given, rt.passwordHash));
  if (ok) lastGood = digest;
  return !!ok;
}

/** The app's public origin, for links that send people back here (e.g. after connecting Gmail). */
function publicBase(req) {
  const fromEnv = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  if (fromEnv) return fromEnv.replace(/\/+$/, '');
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host}`;
}

/** Serve a file from public/; false when it doesn't exist. */
function staticFile(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const p = path.resolve(PUBLIC, rel);
  if (!p.startsWith(PUBLIC + path.sep) || !fs.existsSync(p) || !fs.statSync(p).isFile()) return false;
  send(res, 200, fs.readFileSync(p), TYPES[path.extname(p)] || 'application/octet-stream');
  return true;
}

/** Plain-text daily briefing facts from the job board. */
function briefingFacts(jobs) {
  const open = jobs.filter((j) => j.status !== 'done');
  const by = (l) => open.filter((j) => j.level === l).length;
  return `Open jobs: ${open.length} (EMERGENCY ${by('EMERGENCY')}, URGENT ${by('URGENT')}, HIGH ${by('HIGH')}, SALES ${by('SALES')}, ROUTINE ${by('ROUTINE')}).\n`
    + open.map((j) => `- [${j.level}] ${j.customer || 'Unknown'} (${j.town || '?'}): ${j.note}`).join('\n');
}

/** Routes that work before sign-in. Returns null when the route isn't one of them. */
async function openRoutes(req, res, route) {
  if (route === 'GET /api/status') {
    return send(res, 200, { setupNeeded: !OPEN_LOCAL && !hasPassword(), setupAvailable: !!SETUP_CODE, minPassword: MIN_PASSWORD });
  }
  if (route === 'POST /api/setup') {
    if (hasPassword()) return send(res, 409, { error: 'Setup is already done. Sign in instead.' });
    if (!SETUP_CODE) return send(res, 503, { error: 'This server has no setup code. Set APP_PASSWORD in the hosting dashboard instead.' });
    const ip = clientIp(req);
    if (limiter.blocked(ip)) return send(res, 429, { error: 'Too many wrong tries. Wait 15 minutes.' });
    const b = await readBody(req);
    if (!safeEqual(String(b.code || '').trim().toUpperCase(), SETUP_CODE.toUpperCase())) { limiter.miss(ip); return send(res, 401, { error: 'Wrong setup code' }); }
    if (String(b.password || '').length < MIN_PASSWORD) return send(res, 400, { error: `Password must be at least ${MIN_PASSWORD} characters` });
    await store.setSecret(config.PASSWORD_HASH, config.hashPassword(b.password));
    await refresh();
    return send(res, 200, { ok: true });
  }
  return null;
}

/** All signed-in /api routes. */
async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  if (route === 'GET /api/info') {
    return send(res, 200, { company, ai: !!rt.xaiKey, model: MODEL, storage: store.kind,
      servicetitan: rt.st ? (process.env.ST_ENV || 'integration') : null, connectors: !!rt.connectors });
  }

  // API keys: write-only from the browser's point of view.
  if (route === 'GET /api/keys') {
    return send(res, 200, { canStore: box.enabled,
      keys: config.KEYS.map((k) => ({ ...k, set: !!rt.sources[k.name], source: rt.sources[k.name] || null })) });
  }
  if (route === 'PUT /api/keys') {
    const b = await readBody(req);
    const name = String(b.name || '');
    const value = String(b.value || '').trim();
    if (!config.KEY_NAMES.includes(name)) return send(res, 400, { error: 'Unknown key' });
    if (process.env[name]) return send(res, 409, { error: 'This key is set on the server (Render). Change it there.' });
    if (!box.enabled) return send(res, 503, { error: 'Key storage is off: the server has no SECRETS_KEY.' });
    if (!value) { await store.setSecret(name, null); await refresh(); return send(res, 200, { saved: true, removed: true }); }
    if (value.length > 4000 || /\s/.test(value)) return send(res, 400, { error: "That doesn't look like a key (it has spaces or is too long)." });
    let check = { ok: null };
    if (name === 'XAI_API_KEY') {
      check = await ai.verifyKey(value);
      if (check.ok === false) return send(res, 400, { error: `${check.reason}. Nothing was saved.` });
    }
    await store.setSecret(name, box.seal(value));
    await refresh();
    return send(res, 200, { saved: true, verified: check.ok, note: check.reason || null });
  }
  if (route === 'PUT /api/password') {
    const b = await readBody(req);
    if (ENV_PASSWORD && !rt.passwordHash) return send(res, 409, { error: 'The password is set on the server (Render). Change it there.' });
    if (!passwordOk(b.current)) return send(res, 401, { error: 'Current password is wrong' });
    if (String(b.next || '').length < MIN_PASSWORD) return send(res, 400, { error: `Password must be at least ${MIN_PASSWORD} characters` });
    await store.setSecret(config.PASSWORD_HASH, config.hashPassword(b.next));
    lastGood = null;
    await refresh();
    return send(res, 200, { ok: true });
  }

  if (route === 'GET /api/jobs') return send(res, 200, await store.listJobs());
  if (route === 'POST /api/jobs') {
    const b = await readBody(req);
    if (!b.note || !String(b.note).trim()) return send(res, 400, { error: 'note required' });
    const t = triage(b.note, b.town);
    const job = { id: crypto.randomUUID(), created: new Date().toISOString(), status: 'open',
      customer: String(b.customer || ''), phone: String(b.phone || ''), town: String(b.town || ''), note: String(b.note), ...t };
    return send(res, 201, await store.addJob(job));
  }
  if (req.method === 'PATCH' && url.pathname.startsWith('/api/jobs/')) {
    const b = await readBody(req);
    if (!STATUSES.includes(b.status)) return send(res, 400, { error: `status must be one of ${STATUSES.join(', ')}` });
    const job = await store.setJobStatus(url.pathname.split('/').pop(), b.status);
    return job ? send(res, 200, job) : send(res, 404, { error: 'not found' });
  }
  if (route === 'GET /api/settings') return send(res, 200, await store.getSettings());
  if (route === 'PUT /api/settings') {
    const b = await readBody(req);
    const clean = Object.fromEntries(['hours', 'diagnosticFee', 'afterHoursPolicy', 'maintenancePlan'].map((k) => [k, String(b[k] || '')]));
    return send(res, 200, await store.saveSettings(clean));
  }
  if (route === 'POST /api/triage') { const b = await readBody(req); return send(res, 200, triage(b.note, b.town)); }
  if (route === 'POST /api/chat') {
    const b = await readBody(req);
    const msgs = (b.messages || []).filter((m) => ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
      .slice(-20).map((m) => ({ role: m.role, content: m.content }));
    return send(res, 200, { reply: await ai.grok(msgs, await store.getSettings(), rt.connectors) });
  }
  if (route === 'POST /api/briefing') {
    let facts = briefingFacts(await store.listJobs());
    if (rt.st) {
      try { facts += '\n\n' + await ST.daySnapshot(rt.st); } catch (e) { facts += `\n\nServiceTitan unavailable: ${e.message}`; }
    }
    const reply = await ai.grok([{ role: 'user', content: `Write today's morning briefing for the owners and dispatch from these facts only. Prioritize safety and no-heat calls.\n${facts}` }], await store.getSettings(), rt.connectors);
    return send(res, 200, { facts, reply });
  }
  if (route === 'GET /api/connectors') {
    if (!rt.connectors) return send(res, 200, { enabled: false, toolkits: [] });
    return send(res, 200, { enabled: true, allowWrites: rt.connectors.allowWrites, toolkits: await rt.connectors.status() });
  }
  if (req.method === 'POST' && /^\/api\/connectors\/[a-z0-9_]+\/connect$/.test(url.pathname)) {
    if (!rt.connectors) return send(res, 503, { error: 'Add your Composio key in Settings → Keys first.' });
    return send(res, 200, { url: await rt.connectors.connect(url.pathname.split('/')[3], `${publicBase(req)}/connected`) });
  }
  if (route === 'GET /api/st/customers') {
    if (!rt.st) return send(res, 503, { error: 'ServiceTitan not configured' });
    const q = url.searchParams.get('q') || '';
    const digits = q.replace(/\D/g, '');
    return send(res, 200, await rt.st.findCustomers(digits.length >= 7 ? { phone: digits } : { name: q }));
  }
  if (route === 'GET /api/st/today') {
    if (!rt.st) return send(res, 503, { error: 'ServiceTitan not configured' });
    return send(res, 200, { snapshot: await ST.daySnapshot(rt.st) });
  }
  return send(res, 404, { error: 'unknown route' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') return send(res, 200, { ok: true });
    // Landing spot after Composio sign-in (it may append ?status=...): back to Settings.
    if (url.pathname === '/connected') { res.writeHead(302, { Location: '/#settings' }); return res.end(); }
    if (!url.pathname.startsWith('/api/')) {
      if (req.method === 'GET' && staticFile(res, url.pathname)) return;
      return send(res, 404, 'Not found', 'text/plain');
    }
    await ready;
    const route = `${req.method} ${url.pathname}`;
    if ((await openRoutes(req, res, route)) !== null) return;
    if (!OPEN_LOCAL) {
      if (!hasPassword()) return send(res, 503, { error: 'Setup not finished', setupNeeded: true });
      const ip = clientIp(req);
      if (limiter.blocked(ip)) return send(res, 429, { error: 'Too many wrong passwords. Wait 15 minutes.' });
      if (!passwordOk(req.headers['x-app-password'])) { limiter.miss(ip); return send(res, 401, { error: 'password required' }); }
      limiter.clear(ip);
    }
    return await api(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
});

if (require.main === module) {
  ready.then(() => server.listen(PORT, () => console.log(`Intermountain Ops AI on :${PORT} (storage: ${store.kind}, key storage: ${box.enabled ? 'on' : 'off'})`)))
    .catch((e) => { console.error('Startup failed:', e); process.exit(1); });
}
module.exports = { server, briefingFacts, store };
