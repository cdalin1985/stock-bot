/**
 * Runtime configuration: server env vars plus API keys the owner pastes into
 * the app. Pasted keys are encrypted with AES-256-GCM (key derived from the
 * SECRETS_KEY env var) before they are stored, and are never sent back to the
 * browser. A server env var always wins over a pasted key.
 */
const crypto = require('crypto');
const ST = require('./servicetitan');
const Composio = require('./composio');

/** Keys the owner may paste in the app, with phone-friendly labels. */
const KEYS = [
  { name: 'XAI_API_KEY', label: 'xAI (Grok) API key' },
  { name: 'COMPOSIO_API_KEY', label: 'Composio API key' },
  { name: 'ST_CLIENT_ID', label: 'ServiceTitan client ID' },
  { name: 'ST_CLIENT_SECRET', label: 'ServiceTitan client secret' },
  { name: 'ST_APP_KEY', label: 'ServiceTitan app key' },
  { name: 'ST_TENANT_ID', label: 'ServiceTitan tenant ID' },
];
const KEY_NAMES = KEYS.map((k) => k.name);
const PASSWORD_HASH = 'APP_PASSWORD_HASH';

/** AES-256-GCM sealing. Returns { enabled, seal, open }; disabled without SECRETS_KEY. */
function cipher(secretsKey) {
  const key = secretsKey ? crypto.createHash('sha256').update(String(secretsKey)).digest() : null;
  return {
    enabled: !!key,
    seal(text) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
      return ['v1', iv, c.getAuthTag(), enc].map((p) => (typeof p === 'string' ? p : p.toString('base64url'))).join('.');
    },
    open(blob) {
      const [v, iv, tag, enc] = String(blob).split('.');
      if (v !== 'v1') throw new Error('unknown secret format');
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      d.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([d.update(Buffer.from(enc, 'base64url')), d.final()]).toString('utf8');
    },
  };
}

/** scrypt password hash, stored as "scrypt$salt$hash". */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('base64url')}$${crypto.scryptSync(String(pw), salt, 32).toString('base64url')}`;
}
function verifyPassword(pw, stored) {
  const [kind, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64url');
  const got = crypto.scryptSync(String(pw || ''), Buffer.from(salt, 'base64url'), want.length);
  return crypto.timingSafeEqual(want, got);
}

/**
 * Build the live runtime from env + stored secrets: Grok key, ServiceTitan
 * client, Composio connectors, password hash, and where each key came from.
 */
async function buildRuntime(store, box, env = process.env) {
  const stored = await store.getSecrets();
  const merged = { ...env };
  const sources = {};
  for (const n of KEY_NAMES) {
    if (env[n]) { sources[n] = 'server'; continue; }
    if (stored[n] && box.enabled) {
      try { merged[n] = box.open(stored[n]); sources[n] = 'app'; }
      catch (e) { console.error(`Stored ${n} could not be decrypted (was SECRETS_KEY changed?)`); }
    }
  }
  return {
    xaiKey: merged.XAI_API_KEY || '',
    st: ST.fromEnv(merged),
    connectors: Composio.fromEnv(merged),
    passwordHash: stored[PASSWORD_HASH] || '',
    sources,
  };
}

module.exports = { KEYS, KEY_NAMES, PASSWORD_HASH, cipher, hashPassword, verifyPassword, buildRuntime };
