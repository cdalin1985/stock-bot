/**
 * Persistence for jobs and owner settings.
 * Uses Postgres when DATABASE_URL is set (hosted), otherwise a local JSON
 * file (development and tests). Both expose the same async interface:
 *   listJobs(), addJob(job), setJobStatus(id, status), getSettings(), saveSettings(obj),
 *   getSecrets(), setSecret(name, value|null),
 *   countUsers(), listUsers(), getUser(id), getUserByUsername(name), addUser(u), updateUser(id, patch),
 *   addSession(s), getSession(tokenHash), deleteSession(tokenHash), deleteUserSessions(userId), close()
 * Sessions are keyed by a SHA-256 of the token, so a database leak can't be replayed as a login.
 * Secrets arrive already encrypted (or hashed); the store never sees plain keys.
 */
const fs = require('fs');
const path = require('path');

/** JSON-file store. Fine for one machine; data is lost if the disk is ephemeral. */
function fileStore(file) {
  const load = () => {
    let db; try { db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { db = {}; }
    return { jobs: [], settings: {}, secrets: {}, users: [], sessions: {}, ...db };
  };
  const save = (db) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(db, null, 2)); };
  return {
    kind: 'file',
    async listJobs() { return load().jobs; },
    async addJob(job) { const db = load(); db.jobs.unshift(job); save(db); return job; },
    async setJobStatus(id, status) {
      const db = load(); const job = db.jobs.find((j) => j.id === id);
      if (!job) return null;
      job.status = status; save(db); return job;
    },
    async getSettings() { return load().settings || {}; },
    async saveSettings(s) { const db = load(); db.settings = s; save(db); return s; },
    async getSecrets() { return load().secrets || {}; },
    async setSecret(name, value) {
      const db = load(); db.secrets = db.secrets || {};
      if (value === null) delete db.secrets[name]; else db.secrets[name] = value;
      save(db);
    },
    async countUsers() { return load().users.length; },
    async listUsers() { return load().users; },
    async getUser(id) { return load().users.find((u) => u.id === id) || null; },
    async getUserByUsername(name) { return load().users.find((u) => u.username === name) || null; },
    async addUser(u) {
      const db = load();
      if (db.users.some((x) => x.username === u.username)) throw Object.assign(new Error('Username taken'), { code: 'DUPLICATE' });
      db.users.push(u); save(db); return u;
    },
    async updateUser(id, patch) {
      const db = load(); const u = db.users.find((x) => x.id === id);
      if (!u) return null;
      Object.assign(u, patch); save(db); return u;
    },
    async addSession(sess) {
      const db = load(); const now = Date.now();
      for (const [k, v] of Object.entries(db.sessions)) if (Date.parse(v.expires) < now) delete db.sessions[k];
      db.sessions[sess.tokenHash] = { userId: sess.userId, expires: sess.expires }; save(db);
    },
    async getSession(tokenHash) { return load().sessions[tokenHash] || null; },
    async deleteSession(tokenHash) { const db = load(); delete db.sessions[tokenHash]; save(db); },
    async deleteUserSessions(userId) {
      const db = load();
      for (const [k, v] of Object.entries(db.sessions)) if (v.userId === userId) delete db.sessions[k];
      save(db);
    },
    async close() {},
  };
}

/** Postgres store. Jobs are rows, so two staff adding calls at once can't overwrite each other. */
function pgStore(connectionString, pg = require('pg')) {
  const pool = new pg.Pool({ connectionString, max: 5 });
  const ready = pool.query(`
    CREATE TABLE IF NOT EXISTS jobs (id text PRIMARY KEY, created timestamptz NOT NULL DEFAULT now(), data jsonb NOT NULL);
    CREATE INDEX IF NOT EXISTS jobs_created_idx ON jobs (created DESC);
    CREATE TABLE IF NOT EXISTS settings (id int PRIMARY KEY DEFAULT 1 CHECK (id = 1), data jsonb NOT NULL);
    CREATE TABLE IF NOT EXISTS secrets (name text PRIMARY KEY, value text NOT NULL, updated timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, username text UNIQUE NOT NULL, data jsonb NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token_hash text PRIMARY KEY, user_id text NOT NULL, expires timestamptz NOT NULL);
    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);`);
  const q = async (sql, args) => { await ready; return pool.query(sql, args); };
  return {
    kind: 'postgres',
    ready,
    async listJobs() { return (await q('SELECT data FROM jobs ORDER BY created DESC LIMIT 500')).rows.map((r) => r.data); },
    async addJob(job) { await q('INSERT INTO jobs (id, created, data) VALUES ($1, $2, $3)', [job.id, job.created, job]); return job; },
    async setJobStatus(id, status) {
      const r = await q(`UPDATE jobs SET data = jsonb_set(data, '{status}', to_jsonb($2::text)) WHERE id = $1 RETURNING data`, [id, status]);
      return r.rows[0]?.data || null;
    },
    async getSettings() { return (await q('SELECT data FROM settings WHERE id = 1')).rows[0]?.data || {}; },
    async saveSettings(s) {
      await q('INSERT INTO settings (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data', [s]);
      return s;
    },
    async getSecrets() { return Object.fromEntries((await q('SELECT name, value FROM secrets')).rows.map((r) => [r.name, r.value])); },
    async setSecret(name, value) {
      if (value === null) await q('DELETE FROM secrets WHERE name = $1', [name]);
      else await q('INSERT INTO secrets (name, value) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated = now()', [name, value]);
    },
    async countUsers() { return Number((await q('SELECT count(*)::int AS n FROM users')).rows[0].n); },
    async listUsers() { return (await q('SELECT data FROM users ORDER BY data->>\'created\'')).rows.map((r) => r.data); },
    async getUser(id) { return (await q('SELECT data FROM users WHERE id = $1', [id])).rows[0]?.data || null; },
    async getUserByUsername(name) { return (await q('SELECT data FROM users WHERE username = $1', [name])).rows[0]?.data || null; },
    async addUser(u) {
      try { await q('INSERT INTO users (id, username, data) VALUES ($1, $2, $3)', [u.id, u.username, u]); }
      catch (e) { if (e.code === '23505') throw Object.assign(new Error('Username taken'), { code: 'DUPLICATE' }); throw e; }
      return u;
    },
    async updateUser(id, patch) {
      return (await q('UPDATE users SET data = data || $2::jsonb WHERE id = $1 RETURNING data', [id, JSON.stringify(patch)])).rows[0]?.data || null;
    },
    async addSession(sess) {
      await q('DELETE FROM sessions WHERE expires < now()');
      await q('INSERT INTO sessions (token_hash, user_id, expires) VALUES ($1, $2, $3)', [sess.tokenHash, sess.userId, sess.expires]);
    },
    async getSession(tokenHash) {
      const r = (await q('SELECT user_id, expires FROM sessions WHERE token_hash = $1', [tokenHash])).rows[0];
      return r ? { userId: r.user_id, expires: new Date(r.expires).toISOString() } : null;
    },
    async deleteSession(tokenHash) { await q('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]); },
    async deleteUserSessions(userId) { await q('DELETE FROM sessions WHERE user_id = $1', [userId]); },
    close: () => pool.end(),
  };
}

/** Pick the store from env. */
function fromEnv(env = process.env) {
  return env.DATABASE_URL ? pgStore(env.DATABASE_URL) : fileStore(env.DATA_FILE || path.join(__dirname, 'data', 'db.json'));
}

module.exports = { fileStore, pgStore, fromEnv };
