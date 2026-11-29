/** Tests for triage rules and the HTTP API (demo mode, temp data file). */
const test = require('node:test');
const assert = require('node:assert');
const { triage } = require('../triage');

test('gas smell is an emergency', () => assert.equal(triage('customer says they smell gas').level, 'EMERGENCY'));
test('no heat is urgent', () => assert.equal(triage('No heat, -10 outside').level, 'URGENT'));
test('quote request routes to sales', () => assert.equal(triage('want a quote on a heat pump').level, 'SALES'));
test('service area check', () => {
  assert.equal(triage('tune up', 'Townsend').inServiceArea, true);
  assert.equal(triage('tune up', 'Billings').inServiceArea, false);
});

test('API: create job, list, briefing in demo mode', async () => {
  delete process.env.XAI_API_KEY;
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  const job = await (await post('/api/jobs', { customer: 'Test', town: 'Helena', note: 'furnace won\'t start' })).json();
  assert.equal(job.level, 'URGENT');
  const jobs = await (await fetch(base + '/api/jobs')).json();
  assert.ok(jobs.some((j) => j.id === job.id));
  const brief = await (await post('/api/briefing', {})).json();
  assert.match(brief.facts, /URGENT 1|URGENT \d/);
  assert.equal((await post('/api/jobs', {})).status, 400);
  server.close();
});
