/**
 * Composio connectors for the Grok assistant.
 * Gives the model OpenAI-format tools (Gmail, Calendar, Sheets, etc.) and
 * executes the tool calls it makes, for one business-wide Composio user.
 * Write tools (send/delete/create/update…) are withheld unless
 * COMPOSIO_ALLOW_WRITES=1, so by default the bot can read and draft but
 * cannot act on anyone's accounts.
 */
const WRITE_RE = /_(SEND|DELETE|REMOVE|CREATE|UPDATE|PATCH|INSERT|MOVE|TRASH|REPLY|FORWARD|POST|UPLOAD|SHARE|ADD|MODIFY|CLEAR|BATCH)/i;
const DEFAULT_TOOLKITS = 'gmail,googlecalendar,googlesheets,googledrive';
const MAX_TOOLS = 60;

/** True when a tool slug looks like it changes data. Conservative on purpose. */
const isWriteTool = (slug) => WRITE_RE.test(slug);

/**
 * @param {object} cfg apiKey, userId, toolkits (array), allowWrites, sdk (injectable for tests)
 */
function createConnectors(cfg) {
  const sdk = cfg.sdk || require('@composio/core');
  const composio = new sdk.Composio({ apiKey: cfg.apiKey, provider: new sdk.OpenAIProvider() });
  const userId = cfg.userId;
  let cache = null; let cachedAt = 0;

  /** OpenAI-format tool list for the configured toolkits, cached 10 minutes. */
  async function tools() {
    if (cache && Date.now() - cachedAt < 600_000) return cache;
    const all = await composio.tools.get(userId, { toolkits: cfg.toolkits });
    cache = all.filter((t) => cfg.allowWrites || !isWriteTool(t.function?.name || '')).slice(0, MAX_TOOLS);
    cachedAt = Date.now();
    return cache;
  }

  return {
    tools,
    toolkits: cfg.toolkits,
    allowWrites: !!cfg.allowWrites,
    /** Run the tool calls in an OpenAI-shaped completion; returns tool messages. */
    handle: (completion) => {
      const allowed = new Set((cache || []).map((t) => t.function.name));
      const calls = completion.choices[0].message.tool_calls || [];
      const bad = calls.find((c) => !allowed.has(c.function.name));
      if (bad) throw new Error(`Tool ${bad.function.name} is not enabled`);
      return composio.provider.handleToolCalls(userId, completion);
    },
    /** Which toolkits currently have a connected account. */
    async status() {
      const res = await composio.connectedAccounts.list({ userIds: [userId] });
      const items = res.items || res.data || [];
      return cfg.toolkits.map((slug) => ({
        toolkit: slug,
        connected: items.some((a) => (a.toolkit?.slug || a.toolkitSlug || '').toLowerCase() === slug
          && String(a.status || 'ACTIVE').toUpperCase() === 'ACTIVE'),
      }));
    },
    /**
     * Start sign-in for a toolkit; returns the URL the owner opens to connect.
     * Uses connectedAccounts.link() (Composio's replacement for the deprecated
     * initiate()/authorize() path) with a Composio-managed auth config, creating
     * that config the first time. callbackUrl is where Composio sends the user after.
     */
    async connect(slug, callbackUrl) {
      if (!cfg.toolkits.includes(slug)) throw new Error(`Toolkit ${slug} is not in COMPOSIO_TOOLKITS`);
      const list = await composio.authConfigs.list({ toolkit: slug });
      const existing = (list.items || []).find((a) => (a.toolkit?.slug || '').toLowerCase() === slug && a.status !== 'DISABLED');
      const authConfigId = existing ? existing.id
        : (await composio.authConfigs.create(slug, { type: 'use_composio_managed_auth', name: slug })).id;
      const req = await composio.connectedAccounts.link(userId, authConfigId, callbackUrl ? { callbackUrl } : undefined);
      if (!req.redirectUrl) throw new Error('Composio did not return a sign-in link');
      cache = null;
      return req.redirectUrl;
    },
  };
}

/** Build from env, or null when COMPOSIO_API_KEY is unset. */
function fromEnv(env = process.env, sdk) {
  if (!env.COMPOSIO_API_KEY) return null;
  return createConnectors({
    apiKey: env.COMPOSIO_API_KEY,
    userId: env.COMPOSIO_USER_ID || 'intermountain-office',
    toolkits: (env.COMPOSIO_TOOLKITS || DEFAULT_TOOLKITS).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    allowWrites: env.COMPOSIO_ALLOW_WRITES === '1',
    sdk,
  });
}

module.exports = { createConnectors, fromEnv, isWriteTool, DEFAULT_TOOLKITS };
