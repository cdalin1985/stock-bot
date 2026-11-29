/**
 * Deterministic service-call triage. Runs without any AI so the
 * priority of a call never depends on a model being up or right.
 */
const { company } = require('./knowledge');

const RULES = [
  { level: 'EMERGENCY', re: /\b(gas smell|smell gas|smells like gas|carbon monoxide|co alarm|co detector)\b/i,
    action: 'Safety script: leave the building, call 911 and NorthWestern Energy. Dispatch only after cleared.' },
  { level: 'URGENT', re: /\b(no heat|furnace (won'?t|not|isn'?t) (start|work|turn)|heat (is )?out|frozen|pipes? froze|boiler down)\b/i,
    action: 'Same-day dispatch. Ask about elderly/infants/pets in home.' },
  { level: 'HIGH', re: /\b(no (ac|a\/c|air|cool)|water leak|leaking|tripping breaker|burning smell)\b/i,
    action: 'Schedule within 24h. Burning smell: advise shutting system off.' },
  { level: 'SALES', re: /\b(quote|estimate|replace|new system|install|geothermal|heat pump|mini.?split|financing)\b/i,
    action: 'Route to comfort advisor / estimator. Mention financing on qualifying equipment.' },
  { level: 'ROUTINE', re: /./, action: 'Book next available maintenance/service slot.' },
];

/**
 * Classify a call note. Returns level, recommended action, and whether
 * the town is inside the published service area.
 * @param {string} text  free-text call note
 * @param {string} [town]
 */
function triage(text, town = '') {
  const rule = RULES.find((r) => r.re.test(text || ''));
  const inArea = !town ? null
    : company.serviceArea.some((t) => t.toLowerCase() === town.trim().toLowerCase());
  return { level: rule.level, action: rule.action, inServiceArea: inArea };
}

module.exports = { triage, RULES };
