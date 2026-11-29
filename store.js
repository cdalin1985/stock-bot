/**
 * Persistence for jobs and owner settings.
 * Uses Postgres when DATABASE_URL is set (hosted), otherwise a local JSON
 * file (development and tests). Both expose the same async interface:
 *   listJobs(), addJob(job), setJobStatus(id, status), getSettings(), saveSettings(obj),
 *   getSecrets(), setSecret(name, value|null), close()
 * Secrets arrive already encrypted (or hashed); the store never sees plain keys.
 */
const fs = require('fs');
const path = require('path');

/** JSON-file store. Fine for one machine; data is lost if the disk is ephemeral. */
function fileStore(file) {
  const load = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { jobs: [], settings: {}, secrets: {} }; } };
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
    CREATE TABLE IF NOT EXISTS secrets (name text PRIMARY KEY, value text NOT NULL, updated timestamptz NOT NULL DEFAULT now());`);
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
    close: () => pool.end(),
  };
}

/** Pick the store from env. */
function fromEnv(env = process.env) {
  return env.DATABASE_URL ? pgStore(env.DATABASE_URL) : fileStore(env.DATA_FILE || path.join(__dirname, 'data', 'db.json'));
}

module.exports = { fileStore, pgStore, fromEnv };
