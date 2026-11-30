/**
 * Intermountain Ops AI — Node HTTP server.
 * Serves the phone-first web app, the job board, owner settings, API-key and
 * team management, ServiceTitan lookups, Composio connectors and Grok chat.
 * Keys stay server-side. Everyone signs in with their own account (accounts.js);
 * owners manage keys, settings, connected apps and the team.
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
const { createAccounts, HttpError, publicUser } = require('./accounts');
const store = require('./store').fromEnv();

const PORT = process.env.PORT || 3000;
const MODEL = process.env.XAI_MODEL || 'grok-4.7'; // per docs.x.ai/docs/models (checked 2026-11-29)
const SETUP_CODE = process.env.SETUP_CODE || '';
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const STATUSES = ['open', 'scheduled', 'done'];

const box = config.cipher(process.env.SECRETS_KEY);
const limiter = createLimiter();
let rt = { xaiKey: '', st: null, connectors: null, passwordHash: '', sources: {} };
const ai = createAI({ getKey: () => rt.xaiKey, model: MODEL, baseUrl: process.env.XAI_BASE_URL || undefined });

/** Reload keys, clients and the legacy password hash from env + database. */
async function refresh() { rt = await config.buildRuntime(store, box); }
const ready = refresh();

const accounts = createAccounts({
  store,
  legacy: () => ({
    envPassword: process.env.APP_PASSWORD || '',
    hash: rt.passwordHash,
    retire: async () => { await store.setSecret(config.PASSWORD_HASH, null); await refresh(); },
  }),
});

function send(res, code, body, type = 'application/json', extraHeaders = {}) {
  res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store', ...extraHeaders });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
const sendJson = (res, code, body, setCookie) => send(res, code, body, 'application/json', setCookie ? { 'Set-Cookie': setCookie } : {});

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new HttpError(400, 'Bad JSON')); } });
  });
}

/** The app's public origin, for links that send people back here (e.g. after connecting Gmail). */
function publicBase(req) {
  const fromEnv = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  if (fromEnv) return fromEnv.replace(/\/+$/, '');
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host}`;
}

/** Reject cross-site writes: a browser always sends Origin on POST/PUT/PATCH/DELETE. */
function crossSite(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return false;
  const origin = req.headers.origin;
  if (!origin) return false; // non-browser clients (tests, curl) don't carry cookies from other sites
  try { return new URL(origin).host !== req.headers.host; } catch { return true; }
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

/** Routes that work before sign-in. Returns true when it handled the request. */
async function openRoutes(req, res, route) {
  if (route === 'GET /api/status') {
    const hasUsers = await accounts.hasUsers();
    const upgrade = await accounts.legacyUpgradeAvailable();
    sendJson(res, 200, { setupNeeded: !hasUsers && !upgrade, setupAvailable: !!SETUP_CODE, legacyUpgrade: upgrade, minPassword: accounts.MIN_PASSWORD });
    return true;
  }
  if (route === 'POST /api/setup' || route === 'POST /api/login') {
    const ip = clientIp(req);
    if (limiter.blocked(ip)) throw new HttpError(429, 'Too many wrong tries. Wait 15 minutes.');
    const b = await readBody(req);
    try {
      if (route === 'POST /api/setup') {
        if (await accounts.hasUsers()) throw new HttpError(409, 'Setup is already done. Sign in instead.');
        if (!SETUP_CODE) throw new HttpError(503, 'This server has no setup code.');
        if (!safeEqual(String(b.code || '').trim().toUpperCase(), SETUP_CODE.toUpperCase())) throw new HttpError(401, 'Wrong setup code');
        const r = await accounts.setupOwner(req, b);
        sendJson(res, 200, { user: r.user }, r.setCookie);
      } else {
        const r = await accounts.login(req, b);
        sendJson(res, 200, { user: r.user, upgraded: !!r.upgraded }, r.setCookie);
      }
      limiter.clear(ip);
    } catch (e) {
      if (e.status === 401) limiter.miss(ip);
      throw e;
    }
    return true;
  }
  return false;
}

/** Routes any signed-in person can use, even before changing a temporary password. */
async function accountRoutes(req, res, route, user) {
  if (route === 'GET /api/me') { sendJson(res, 200, { user: publicUser(user) }); return true; }
  if (route === 'POST /api/logout') { sendJson(res, 200, { ok: true }, await accounts.logout(req)); return true; }
  if (route === 'PUT /api/password') {
    const r = await accounts.changePassword(req, user, await readBody(req));
    sendJson(res, 200, { user: r.user }, r.setCookie);
    return true;
  }
  return false;
}

/** Owner-only routes: team, keys, business settings, connecting apps. */
async function ownerRoutes(req, res, route, url, user) {
  if (route === 'GET /api/users') return sendJson(res, 200, await accounts.list()), true;
  if (route === 'POST /api/users') return sendJson(res, 201, await accounts.add(await readBody(req))), true;
  const m = url.pathname.match(/^\/api\/users\/([0-9a-f-]{36})(\/reset-password)?$/);
  if (m && req.method === 'PATCH' && !m[2]) return sendJson(res, 200, await accounts.update(user, m[1], await readBody(req))), true;
  if (m && req.method === 'POST' && m[2]) return sendJson(res, 200, await accounts.resetPassword(user, m[1])), true;

  if (route === 'GET /api/keys') {
    return sendJson(res, 200, { canStore: box.enabled,
      keys: config.KEYS.map((k) => ({ ...k, set: !!rt.sources[k.name], source: rt.sources[k.name] || null })) }), true;
  }
  if (route === 'PUT /api/keys') {
    const b = await readBody(req);
    const name = String(b.name || '');
    const value = String(b.value || '').trim();
    if (!config.KEY_NAMES.includes(name)) throw new HttpError(400, 'Unknown key');
    if (process.env[name]) throw new HttpError(409, 'This key is set on the server (Render). Change it there.');
    if (!box.enabled) throw new HttpError(503, 'Key storage is off: the server has no SECRETS_KEY.');
    if (!value) { await store.setSecret(name, null); await refresh(); return sendJson(res, 200, { saved: true, removed: true }), true; }
    if (value.length > 4000 || /\s/.test(value)) throw new HttpError(400, "That doesn't look like a key (it has spaces or is too long).");
    let check = { ok: null };
    if (name === 'XAI_API_KEY') {
      check = await ai.verifyKey(value);
      if (check.ok === false) throw new HttpError(400, `${check.reason}. Nothing was saved.`);
    }
    await store.setSecret(name, box.seal(value));
    await refresh();
    return sendJson(res, 200, { saved: true, verified: check.ok, note: check.reason || null }), true;
  }
  if (route === 'PUT /api/settings') {
    const b = await readBody(req);
    const clean = Object.fromEntries(['hours', 'diagnosticFee', 'afterHoursPolicy', 'maintenancePlan'].map((k) => [k, String(b[k] || '')]));
    return sendJson(res, 200, await store.saveSettings(clean)), true;
  }
  if (req.method === 'POST' && /^\/api\/connectors\/[a-z0-9_]+\/connect$/.test(url.pathname)) {
    if (!rt.connectors) throw new HttpError(503, 'Add your Composio key in Settings → Keys first.');
    return sendJson(res, 200, { url: await rt.connectors.connect(url.pathname.split('/')[3], `${publicBase(req)}/connected`) }), true;
  }
  return false;
}

const OWNER_ONLY = [/^GET \/api\/users$/, /^POST \/api\/users/, /^PATCH \/api\/users\//, /^(GET|PUT) \/api\/keys$/,
  /^PUT \/api\/settings$/, /^POST \/api\/connectors\/[^/]+\/connect$/];

/** Routes for any signed-in person with a settled password. */
async function staffRoutes(req, res, route, url, user) {
  if (route === 'GET /api/info') {
    return sendJson(res, 200, { company, ai: !!rt.xaiKey, model: MODEL, storage: store.kind,
      servicetitan: rt.st ? (process.env.ST_ENV || 'integration') : null, connectors: !!rt.connectors, user: publicUser(user) });
  }
  if (route === 'GET /api/jobs') return sendJson(res, 200, await store.listJobs());
  if (route === 'POST /api/jobs') {
    const b = await readBody(req);
    if (!b.note || !String(b.note).trim()) throw new HttpError(400, 'note required');
    const t = triage(b.note, b.town);
    const job = { id: crypto.randomUUID(), created: new Date().toISOString(), status: 'open', createdBy: user.name,
      customer: String(b.customer || ''), phone: String(b.phone || ''), town: String(b.town || ''), note: String(b.note), ...t };
    return sendJson(res, 201, await store.addJob(job));
  }
  if (req.method === 'PATCH' && url.pathname.startsWith('/api/jobs/')) {
    const b = await readBody(req);
    if (!STATUSES.includes(b.status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
    const job = await store.setJobStatus(url.pathname.split('/').pop(), b.status);
    return job ? sendJson(res, 200, job) : sendJson(res, 404, { error: 'not found' });
  }
  if (route === 'GET /api/settings') return sendJson(res, 200, await store.getSettings());
  if (route === 'POST /api/triage') { const b = await readBody(req); return sendJson(res, 200, triage(b.note, b.town)); }
  if (route === 'POST /api/chat') {
    const b = await readBody(req);
    const msgs = (b.messages || []).filter((m) => ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
      .slice(-20).map((m) => ({ role: m.role, content: m.content }));
    return sendJson(res, 200, { reply: await ai.grok(msgs, await store.getSettings(), rt.connectors) });
  }
  if (route === 'POST /api/briefing') {
    let facts = briefingFacts(await store.listJobs());
    if (rt.st) {
      try { facts += '\n\n' + await ST.daySnapshot(rt.st); } catch (e) { facts += `\n\nServiceTitan unavailable: ${e.message}`; }
    }
    const reply = await ai.grok([{ role: 'user', content: `Write today's morning briefing for the owners and dispatch from these facts only. Prioritize safety and no-heat calls.\n${facts}` }], await store.getSettings(), rt.connectors);
    return sendJson(res, 200, { facts, reply });
  }
  if (route === 'GET /api/connectors') {
    if (!rt.connectors) return sendJson(res, 200, { enabled: false, toolkits: [] });
    return sendJson(res, 200, { enabled: true, allowWrites: rt.connectors.allowWrites, toolkits: await rt.connectors.status() });
  }
  if (route === 'GET /api/st/customers') {
    if (!rt.st) throw new HttpError(503, 'ServiceTitan not configured');
    const q = url.searchParams.get('q') || '';
    const digits = q.replace(/\D/g, '');
    return sendJson(res, 200, await rt.st.findCustomers(digits.length >= 7 ? { phone: digits } : { name: q }));
  }
  if (route === 'GET /api/st/today') {
    if (!rt.st) throw new HttpError(503, 'ServiceTitan not configured');
    return sendJson(res, 200, { snapshot: await ST.daySnapshot(rt.st) });
  }
  return sendJson(res, 404, { error: 'unknown route' });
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
    if (crossSite(req)) throw new HttpError(403, 'Cross-site request blocked');
    const route = `${req.method} ${url.pathname}`;
    if (await openRoutes(req, res, route)) return;

    const user = await accounts.resolve(req);
    if (!user) throw new HttpError(401, 'Please sign in');
    if (await accountRoutes(req, res, route, user)) return;
    if (user.mustChangePassword) throw new HttpError(403, 'Choose your own password first', { mustChangePassword: true });
    if (OWNER_ONLY.some((re) => re.test(route))) {
      if (user.role !== 'owner') throw new HttpError(403, 'Only an owner can do that');
      if (await ownerRoutes(req, res, route, url, user)) return;
    }
    return await staffRoutes(req, res, route, url, user);
  } catch (e) {
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message, ...e.extra });
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
});

if (require.main === module) {
  ready.then(() => server.listen(PORT, () => console.log(`Intermountain Ops AI on :${PORT} (storage: ${store.kind}, key storage: ${box.enabled ? 'on' : 'off'})`)))
    .catch((e) => { console.error('Startup failed:', e); process.exit(1); });
}
module.exports = { server, briefingFacts, store };
