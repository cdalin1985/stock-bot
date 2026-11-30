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

test('gas and CO in everyday wording are emergencies', () => {
  for (const t of ['Customer smells gas near the furnace', 'smelling gas in basement', 'gas leak by water heater', 'strong gas odor',
    'smell of gas', 'smells like propane gas', 'house smells like rotten eggs', 'CO detector going off', 'carbon monoxide alarm beeping']) {
    assert.equal(triage(t).level, 'EMERGENCY', t);
  }
});

test('heat failures in everyday wording are urgent', () => {
  for (const t of ['no heat', 'heater not working, house is 40 degrees', "furnace won't turn on", 'heat pump stopped blowing warm air',
    'boiler died overnight', 'pipes froze', 'heat is out']) {
    assert.equal(triage(t).level, 'URGENT', t);
  }
});

test('ordinary calls are not escalated', () => {
  assert.equal(triage('annual furnace tune-up please').level, 'ROUTINE');
  assert.equal(triage('want a quote on a gas furnace replacement').level, 'SALES');
  for (const t of ['AC not cooling upstairs', 'air conditioner not working', 'AC stopped working', 'no AC']) assert.equal(triage(t).level, 'HIGH', t);
});
