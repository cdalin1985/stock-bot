/**
 * Intermountain Ops AI — Node server (only dependency: @composio/core, loaded when configured).
 * Serves the web app, a JSON job board, owner settings, and a Grok chat
 * proxy (xAI API is OpenAI-compatible). The API key stays server-side.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { systemPrompt, company } = require('./knowledge');
const { triage } = require('./triage');
const ST = require('./servicetitan');
const st = ST.fromEnv();
const connectors = require('./composio').fromEnv();

const PORT = process.env.PORT || 3000;
const XAI_KEY = process.env.XAI_API_KEY || '';
const MODEL = process.env.XAI_MODEL || 'grok-4'; // confirm current model id at docs.x.ai
const ACCESS = process.env.APP_PASSWORD || ''; // optional shared staff password
const DATA = path.join(__dirname, 'data', 'db.json');

/** Load the JSON store, creating it on first run. */
function load() {
  try { return JSON.parse(fs.readFileSync(DATA, 'utf8')); }
  catch { return { jobs: [], settings: {} }; }
}
function save(db) {
  fs.mkdirSync(path.dirname(DATA), { recursive: true });
  fs.writeFileSync(DATA, JSON.stringify(db, null, 2));
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); } });
  });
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

/** Plain-text daily briefing built from the job board, then polished by Grok. */
function briefingFacts(db) {
  const open = db.jobs.filter((j) => j.status !== 'done');
  const by = (l) => open.filter((j) => j.level === l).length;
  return `Open jobs: ${open.length} (EMERGENCY ${by('EMERGENCY')}, URGENT ${by('URGENT')}, HIGH ${by('HIGH')}, SALES ${by('SALES')}, ROUTINE ${by('ROUTINE')}).\n`
    + open.map((j) => `- [${j.level}] ${j.customer || 'Unknown'} (${j.town || '?'}): ${j.note}`).join('\n');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (!url.pathname.startsWith('/api/')) {
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const p = path.join(__dirname, 'public', path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
      if (!p.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(p)) return send(res, 404, 'Not found', 'text/plain');
      return send(res, 200, fs.readFileSync(p), p.endsWith('.html') ? 'text/html' : 'text/plain');
    }
    if (ACCESS && req.headers['x-app-password'] !== ACCESS) return send(res, 401, { error: 'password required' });
    const db = load();
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /api/info') return send(res, 200, { company, ai: !!XAI_KEY, model: MODEL, servicetitan: st ? (process.env.ST_ENV || 'integration') : null, locked: !!ACCESS });
    if (route === 'GET /api/jobs') return send(res, 200, db.jobs);
    if (route === 'POST /api/jobs') {
      const b = await readBody(req);
      if (!b.note) return send(res, 400, { error: 'note required' });
      const t = triage(b.note, b.town);
      const job = { id: Date.now().toString(36), created: new Date().toISOString(), status: 'open',
        customer: b.customer || '', phone: b.phone || '', town: b.town || '', note: b.note, ...t };
      db.jobs.unshift(job); save(db);
      return send(res, 201, job);
    }
    if (req.method === 'PATCH' && url.pathname.startsWith('/api/jobs/')) {
      const job = db.jobs.find((j) => j.id === url.pathname.split('/').pop());
      if (!job) return send(res, 404, { error: 'not found' });
      const b = await readBody(req);
      if (b.status) job.status = b.status;
      save(db); return send(res, 200, job);
    }
    if (route === 'GET /api/settings') return send(res, 200, db.settings);
    if (route === 'PUT /api/settings') { db.settings = await readBody(req); save(db); return send(res, 200, db.settings); }
    if (route === 'POST /api/triage') { const b = await readBody(req); return send(res, 200, triage(b.note, b.town)); }
    if (route === 'POST /api/chat') {
      const b = await readBody(req);
      const msgs = (b.messages || []).filter((m) => ['user', 'assistant'].includes(m.role)).slice(-20);
      return send(res, 200, { reply: await grok(msgs, db.settings) });
    }
    if (route === 'POST /api/briefing') {
      let facts = briefingFacts(db);
      if (st) {
        try { facts += '\n\n' + await ST.daySnapshot(st); }
        catch (e) { facts += `\n\nServiceTitan unavailable: ${e.message}`; }
      }
      const reply = await grok([{ role: 'user', content: `Write today's morning briefing for the owners and dispatch from these facts only. Prioritize safety and no-heat calls.\n${facts}` }], db.settings);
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
      const byPhone = /\d{7,}/.test(q.replace(/\D/g, ''));
      return send(res, 200, await st.findCustomers(byPhone ? { phone: q.replace(/\D/g, '') } : { name: q }));
    }
    if (route === 'GET /api/st/today') {
      if (!st) return send(res, 503, { error: 'ServiceTitan not configured' });
      return send(res, 200, { snapshot: await ST.daySnapshot(st) });
    }
    send(res, 404, { error: 'unknown route' });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
});

if (require.main === module) server.listen(PORT, () => console.log(`Intermountain Ops AI on :${PORT}`));
module.exports = { server, briefingFacts, grok };
