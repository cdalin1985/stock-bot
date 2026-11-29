/**
 * Persistence for jobs and owner settings.
 * Uses Postgres when DATABASE_URL is set (hosted), otherwise a local JSON
 * file (development and tests). Both expose the same async interface:
 *   listJobs(), addJob(job), setJobStatus(id, status), getSettings(), saveSettings(obj), close()
 */
const fs = require('fs');
const path = require('path');

/** JSON-file store. Fine for one machine; data is lost if the disk is ephemeral. */
function fileStore(file) {
  const load = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { jobs: [], settings: {} }; } };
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
    async close() {},
  };
}

/** Postgres store. Jobs are rows, so two staff adding calls at once can't overwrite each other. */
function pgStore(connectionString, pg = require('pg')) {
  const pool = new pg.Pool({ connectionString, max: 5 });
  const ready = pool.query(`
    CREATE TABLE IF NOT EXISTS jobs (id text PRIMARY KEY, created timestamptz NOT NULL DEFAULT now(), data jsonb NOT NULL);
    CREATE INDEX IF NOT EXISTS jobs_created_idx ON jobs (created DESC);
    CREATE TABLE IF NOT EXISTS settings (id int PRIMARY KEY DEFAULT 1 CHECK (id = 1), data jsonb NOT NULL);`);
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
    close: () => pool.end(),
  };
}

/** Pick the store from env. */
function fromEnv(env = process.env) {
  return env.DATABASE_URL ? pgStore(env.DATABASE_URL) : fileStore(env.DATA_FILE || path.join(__dirname, 'data', 'db.json'));
}

module.exports = { fileStore, pgStore, fromEnv };
