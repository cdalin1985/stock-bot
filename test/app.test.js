/** Tests for the deterministic call-triage rules. */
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
