/**
 * Runs the real Postgres store SQL against PGlite (Postgres compiled to WASM),
 * so the queries used in production are exercised without a database server.
 */
const test = require('node:test');
const assert = require('node:assert');
const { pgStore } = require('../store');

/** Minimal pg.Pool stand-in backed by one in-memory PGlite database. */
async function pgliteModule() {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  class Pool {
    async query(text, args) {
      if (!args && text.split(';').filter((t) => t.trim()).length > 1) { await db.exec(text); return { rows: [] }; }
      try { return await db.query(text, args); }
      catch (e) { if (e.code === undefined && /duplicate key/.test(e.message)) e.code = '23505'; throw e; }
    }
    async end() { await db.close(); }
  }
  return { Pool };
}

test('postgres store: jobs, settings, secrets, users, sessions', async () => {
  const s = pgStore('postgres://unused', await pgliteModule());
  try {
    await s.addJob({ id: 'j1', created: '2026-11-29T10:00:00Z', status: 'open', note: 'a' });
    await s.addJob({ id: 'j2', created: '2026-11-29T11:00:00Z', status: 'open', note: 'b' });
    assert.deepEqual((await s.listJobs()).map((j) => j.id), ['j2', 'j1']);
    assert.equal((await s.setJobStatus('j1', 'done')).status, 'done');
    assert.equal(await s.setJobStatus('nope', 'done'), null);

    assert.deepEqual(await s.getSettings(), {});
    await s.saveSettings({ hours: '8-5' }); await s.saveSettings({ hours: '7-4' });
    assert.deepEqual(await s.getSettings(), { hours: '7-4' });

    await s.setSecret('XAI_API_KEY', 'v1.a'); await s.setSecret('XAI_API_KEY', 'v1.b');
    assert.deepEqual(await s.getSecrets(), { XAI_API_KEY: 'v1.b' });
    await s.setSecret('XAI_API_KEY', null);
    assert.deepEqual(await s.getSecrets(), {});

    assert.equal(await s.countUsers(), 0);
    const u1 = { id: 'u1', username: 'boss', name: 'Boss', role: 'owner', passwordHash: 'h', created: '2026-11-29T10:00:00Z' };
    const u2 = { id: 'u2', username: 'dana', name: 'Dana', role: 'staff', passwordHash: 'h', created: '2026-11-29T11:00:00Z' };
    await s.addUser(u1); await s.addUser(u2);
    await assert.rejects(s.addUser({ ...u2, id: 'u3' }), (e) => e.code === 'DUPLICATE');
    assert.equal(await s.countUsers(), 2);
    assert.deepEqual((await s.listUsers()).map((u) => u.username), ['boss', 'dana']);
    assert.equal((await s.getUserByUsername('dana')).id, 'u2');
    assert.equal(await s.getUser('missing'), null);
    const upd = await s.updateUser('u2', { role: 'owner', active: false });
    assert.equal(upd.role, 'owner'); assert.equal(upd.active, false); assert.equal(upd.name, 'Dana');

    const future = new Date(Date.now() + 86400_000).toISOString();
    await s.addSession({ tokenHash: 't1', userId: 'u1', expires: future });
    await s.addSession({ tokenHash: 't2', userId: 'u2', expires: future });
    await s.addSession({ tokenHash: 'old', userId: 'u1', expires: '2020-01-01T00:00:00Z' });
    assert.equal((await s.getSession('t1')).userId, 'u1');
    assert.ok(Date.parse((await s.getSession('t1')).expires) > Date.now());
    await s.addSession({ tokenHash: 't3', userId: 'u1', expires: future }); // cleans up expired ones
    assert.equal(await s.getSession('old'), null);
    await s.deleteUserSessions('u1');
    assert.equal(await s.getSession('t1'), null); assert.equal(await s.getSession('t3'), null);
    assert.ok(await s.getSession('t2'));
    await s.deleteSession('t2');
    assert.equal(await s.getSession('t2'), null);
  } finally { await s.close(); }
});
