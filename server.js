/**
 * Intermountain Ops AI — Node HTTP server.
 * Serves the phone-first web app, the job board, owner settings, ServiceTitan
 * lookups, Composio connectors and a Grok chat proxy. All API keys stay
 * server-side. Every /api route except /api/login-check needs the staff
 * password, because the hosted app is on the public internet.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { systemPrompt, company } = require('./knowledge');
const { triage } = require('./triage');
const ST = require('./servicetitan');
const st = ST.fromEnv();
const connectors = require('./composio').fromEnv();
const store = require('./store').fromEnv();

const PORT = process.env.PORT || 3000;
const XAI_KEY = process.env.XAI_API_KEY || '';
const MODEL = process.env.XAI_MODEL || 'grok-4.7'; // per docs.x.ai/docs/models (checked 2026-11-29)
const ACCESS = process.env.APP_PASSWORD || '';
const OPEN_LOCAL = process.env.ALLOW_NO_PASSWORD === '1'; // local development only
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const STATUSES = ['open', 'scheduled', 'done'];

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); } });
  });
}

/** Constant-time password check (hashing first makes lengths equal). */
function passwordOk(given) {
  const h = (v) => crypto.createHash('sha256').update(String(v || '')).digest();
  return !!ACCESS && crypto.timingSafeEqual(h(given), h(ACCESS));
}

/** Failed-login limiter: 10 misses per client per 15 minutes. */
const misses = new Map();
function clientIp(req) { return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress; }
function tooManyMisses(ip) {
  const m = misses.get(ip);
  if (m && Date.now() - m.since > 15 * 60_000) { misses.delete(ip); return false; }
  return !!m && m.count >= 10;
}
function recordMiss(ip) { const m = misses.get(ip) || { count: 0, since: Date.now() }; m.count++; misses.set(ip, m); }

/** Serve a file from public/, or null when it doesn't exist. */
function staticFile(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const p = path.resolve(PUBLIC, rel);
  if (!p.startsWith(PUBLIC + path.sep) || !fs.existsSync(p) || !fs.statSync(p).isFile()) return false;
  send(res, 200, fs.readFileSync(p), TYPES[path.extname(p)] || 'application/octet-stream');
  return true;
}

/** One xAI chat-completions request; returns the raw completion JSON. */
async function xai(messages, tools) {
  const r = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${XAI_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, ...(tools?.length ? { tools } : {}) }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || j.error || `xAI HTTP ${r.status}`);
  return j;
}

/**
 * Call Grok, letting it use Composio connector tools for up to 5 rounds.
 * Returns the assistant text, or a clear message when no key is set.
 */
async function grok(messages, settings, deps = { xai, connectors }) {
  if (!XAI_KEY && deps.xai === xai) return '[Demo mode] Set XAI_API_KEY on the server to enable Grok answers.';
  const convo = [{ role: 'system', content: systemPrompt(settings) + (deps.connectors
    ? `\nYou have connector tools (${deps.connectors.toolkits.join(', ')}). Use them to look things up. `
      + (deps.connectors.allowWrites ? 'Before any send/create/delete action, show the draft and get explicit confirmation in chat.' : 'You can only read; for sending, produce a draft for staff to send.')
    : '') }, ...messages];
  let tools = [];
  if (deps.connectors) { try { tools = await deps.connectors.tools(); } catch (e) { console.error('Composio tools:', e.message); } }
  for (let round = 0; round < 5; round++) {
    const completion = await deps.xai(convo, tools);
    const msg = completion.choices[0].message;
    if (!msg.tool_calls?.length || !deps.connectors) return msg.content;
    convo.push(msg, ...(await deps.connectors.handle(completion)));
  }
  return 'Stopped after 5 tool rounds without a final answer. Try a narrower question.';
}

/** Plain-text daily briefing facts from the job board. */
function briefingFacts(jobs) {
  const open = jobs.filter((j) => j.status !== 'done');
  const by = (l) => open.filter((j) => j.level === l).length;
  return `Open jobs: ${open.length} (EMERGENCY ${by('EMERGENCY')}, URGENT ${by('URGENT')}, HIGH ${by('HIGH')}, SALES ${by('SALES')}, ROUTINE ${by('ROUTINE')}).\n`
    + open.map((j) => `- [${j.level}] ${j.customer || 'Unknown'} (${j.town || '?'}): ${j.note}`).join('\n');
}

/** All /api routes. Assumes the caller is already authenticated. */
async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  if (route === 'GET /api/info') {
    return send(res, 200, { company, ai: !!XAI_KEY, model: MODEL, storage: store.kind,
      servicetitan: st ? (process.env.ST_ENV || 'integration') : null, connectors: !!connectors });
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
    return send(res, 200, { reply: await grok(msgs, await store.getSettings()) });
  }
  if (route === 'POST /api/briefing') {
    let facts = briefingFacts(await store.listJobs());
    if (st) {
      try { facts += '\n\n' + await ST.daySnapshot(st); } catch (e) { facts += `\n\nServiceTitan unavailable: ${e.message}`; }
    }
    const reply = await grok([{ role: 'user', content: `Write today's morning briefing for the owners and dispatch from these facts only. Prioritize safety and no-heat calls.\n${facts}` }], await store.getSettings());
    return send(res, 200, { facts, reply });
  }
  if (route === 'GET /api/connectors') {
    if (!connectors) return send(res, 200, { enabled: false, toolkits: [] });
    return send(res, 200, { enabled: true, allowWrites: connectors.allowWrites, toolkits: await connectors.status() });
  }
  if (req.method === 'POST' && /^\/api\/connectors\/[a-z0-9_]+\/connect$/.test(url.pathname)) {
    if (!connectors) return send(res, 503, { error: 'Composio not configured' });
    return send(res, 200, { url: await connectors.connect(url.pathname.split('/')[3]) });
  }
  if (route === 'GET /api/st/customers') {
    if (!st) return send(res, 503, { error: 'ServiceTitan not configured' });
    const q = url.searchParams.get('q') || '';
    const digits = q.replace(/\D/g, '');
    return send(res, 200, await st.findCustomers(digits.length >= 7 ? { phone: digits } : { name: q }));
  }
  if (route === 'GET /api/st/today') {
    if (!st) return send(res, 503, { error: 'ServiceTitan not configured' });
    return send(res, 200, { snapshot: await ST.daySnapshot(st) });
  }
  return send(res, 404, { error: 'unknown route' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') return send(res, 200, { ok: true });
    if (!url.pathname.startsWith('/api/')) {
      if (req.method === 'GET' && staticFile(res, url.pathname)) return;
      return send(res, 404, 'Not found', 'text/plain');
    }
    if (!OPEN_LOCAL) {
      if (!ACCESS) return send(res, 503, { error: 'Server has no APP_PASSWORD set. Add it in the hosting dashboard.' });
      const ip = clientIp(req);
      if (tooManyMisses(ip)) return send(res, 429, { error: 'Too many wrong passwords. Wait 15 minutes.' });
      if (!passwordOk(req.headers['x-app-password'])) { recordMiss(ip); return send(res, 401, { error: 'password required' }); }
      misses.delete(ip);
    }
    return await api(req, res, url);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Intermountain Ops AI on :${PORT} (storage: ${store.kind})`));
}
module.exports = { server, briefingFacts, grok, store };
