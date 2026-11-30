/** Store tests: file store for real, Postgres store against a fake pg Pool. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileStore, pgStore } = require('../store');

test('file store round-trip', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opsai-'));
  const s = fileStore(path.join(dir, 'db.json'));
  await s.addJob({ id: 'a', status: 'open' });
  assert.equal((await s.setJobStatus('a', 'done')).status, 'done');
  assert.equal(await s.setJobStatus('zzz', 'done'), null);
  await s.saveSettings({ hours: '8-5' });
  assert.deepEqual(await s.getSettings(), { hours: '8-5' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pg store issues parameterized SQL', async () => {
  const sql = [];
  class Pool {
    async query(text, args) {
      sql.push([text.trim().split(/\s+/)[0], args]);
      if (/^SELECT data FROM jobs/.test(text)) return { rows: [{ data: { id: 'a' } }] };
      if (/^UPDATE jobs/.test(text)) return { rows: args[0] === 'a' ? [{ data: { id: 'a', status: args[1] } }] : [] };
      if (/^SELECT data FROM settings/.test(text)) return { rows: [] };
      return { rows: [] };
    }
    end() {}
  }
  const s = pgStore('postgres://x', { Pool });
  await s.addJob({ id: 'a', created: '2026-11-29T00:00:00Z' });
  assert.deepEqual(await s.listJobs(), [{ id: 'a' }]);
  assert.equal((await s.setJobStatus('a', 'done')).status, 'done');
  assert.equal(await s.setJobStatus('b', 'done'), null);
  assert.deepEqual(await s.getSettings(), {});
  assert.equal(sql[0][0], 'CREATE');
  assert.deepEqual(sql.find((q) => q[0] === 'INSERT')[1].slice(0, 1), ['a']);
});
