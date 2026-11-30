/**
 * Read-only ServiceTitan v2 API client.
 * Auth: OAuth2 client_credentials + ST-App-Key header. URL pattern:
 *   {api}/{module}/v2/tenant/{tenant}/{endpoint}
 * Paths and params were taken from third-party sources (cahlan/servicetitan-mcp,
 * PipelineOn), NOT ServiceTitan's official reference — verify on the sandbox
 * (ST_ENV=integration) before production. Writes are deliberately not included.
 */
const HOSTS = {
  integration: { auth: 'https://auth-integration.servicetitan.io', api: 'https://api-integration.servicetitan.io' },
  production: { auth: 'https://auth.servicetitan.io', api: 'https://api.servicetitan.io' },
};

/**
 * @param {object} cfg clientId, clientSecret, appKey, tenantId, env ('integration'|'production'), fetchImpl
 */
function createClient(cfg) {
  const { clientId, clientSecret, appKey, tenantId } = cfg;
  const hosts = HOSTS[cfg.env || 'integration'];
  if (!hosts) throw new Error(`ST_ENV must be integration or production`);
  const f = cfg.fetchImpl || fetch;
  let token = null; let expires = 0;

  async function getToken() {
    if (token && Date.now() < expires - 60_000) return token;
    const r = await f(`${hosts.auth}/connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }).toString(),
    });
    const j = await r.json();
    if (!r.ok || !j.access_token) throw new Error(`ServiceTitan auth failed (HTTP ${r.status})`);
    token = j.access_token; expires = Date.now() + (j.expires_in || 900) * 1000;
    return token;
  }

  /** GET one page, retrying 429s (Retry-After or backoff) up to 3 times. */
  async function get(module, endpoint, params = {}, attempt = 0) {
    const url = new URL(`${hosts.api}/${module}/v2/tenant/${tenantId}/${endpoint}`);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
    const r = await f(url.toString(), { headers: { Authorization: `Bearer ${await getToken()}`, 'ST-App-Key': appKey } });
    if (r.status === 429 && attempt < 3) {
      const wait = Number(r.headers?.get?.('Retry-After')) * 1000 || 500 * 2 ** attempt;
      await new Promise((res) => setTimeout(res, wait));
      return get(module, endpoint, params, attempt + 1);
    }
    if (r.status === 401 && attempt < 1) { token = null; return get(module, endpoint, params, attempt + 1); }
    if (!r.ok) throw new Error(`ServiceTitan ${module}/${endpoint} HTTP ${r.status}`);
    return r.json();
  }

  /** Follow hasMore paging; capped so a bad filter can't pull the whole tenant. */
  async function getAll(module, endpoint, params = {}, maxPages = 10) {
    const out = [];
    for (let page = 1; page <= maxPages; page++) {
      const j = await get(module, endpoint, { ...params, page, pageSize: 50 });
      out.push(...(j.data || []));
      if (!j.hasMore) break;
    }
    return out;
  }

  const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v) || 0);

  return {
    /** Appointments starting in [from, to). Dates are ISO strings. */
    appointments: (from, to) => getAll('jpm', 'appointments', { startsOnOrAfter: from, startsBefore: to }),
    /** Jobs created since a date, optionally by status (Scheduled, InProgress, Completed, Canceled, Hold — unverified). */
    jobs: (since, jobStatus) => getAll('jpm', 'jobs', { createdOnOrAfter: since, jobStatus }),
    job: (id) => get('jpm', `jobs/${encodeURIComponent(id)}`),
    /** Customer search by name or phone. */
    findCustomers: ({ name, phone }) => get('crm', 'customers', { name, phone, page: 1, pageSize: 10 }).then((j) => j.data || []),
    /** Invoices since a date with a balance due (filtered client-side; totals may arrive as strings). */
    unpaidInvoices: async (since) => (await getAll('accounting', 'invoices', { createdOnOrAfter: since }))
      .filter((i) => num(i.balance) > 0)
      .map((i) => ({ ...i, balance: num(i.balance), total: num(i.total) })),
  };
}

/** Build a client from env vars, or return null when ServiceTitan isn't configured. */
function fromEnv(env = process.env) {
  const { ST_CLIENT_ID, ST_CLIENT_SECRET, ST_APP_KEY, ST_TENANT_ID, ST_ENV } = env;
  if (!ST_CLIENT_ID || !ST_CLIENT_SECRET || !ST_APP_KEY || !ST_TENANT_ID) return null;
  return createClient({ clientId: ST_CLIENT_ID, clientSecret: ST_CLIENT_SECRET, appKey: ST_APP_KEY, tenantId: ST_TENANT_ID, env: ST_ENV });
}

/** Compact text summary of the ServiceTitan day, fed to the briefing and chat. */
async function daySnapshot(st, now = new Date()) {
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  const end = new Date(start); end.setDate(end.getDate() + 1);
  const monthAgo = new Date(start); monthAgo.setDate(monthAgo.getDate() - 30);
  const [appts, unpaid] = await Promise.all([
    st.appointments(start.toISOString(), end.toISOString()),
    st.unpaidInvoices(monthAgo.toISOString()),
  ]);
  const owed = unpaid.reduce((s, i) => s + i.balance, 0);
  return `ServiceTitan today: ${appts.length} appointments scheduled. `
    + `Unpaid invoices from last 30 days: ${unpaid.length}, balance $${owed.toFixed(2)}.\n`
    + appts.slice(0, 40).map((a) => `- ${a.start || '?'} job ${a.jobId ?? '?'} status ${a.status ?? '?'}`).join('\n');
}

module.exports = { createClient, fromEnv, daySnapshot, HOSTS };
