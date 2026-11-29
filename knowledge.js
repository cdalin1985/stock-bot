/**
 * Business knowledge base for Intermountain Heating & Air Conditioning.
 * Every fact here came from intermountainheating.com (read 2026-11-29).
 * Anything not on that site (prices, hours, plan terms) is deliberately
 * left as a setting the owner fills in, so the bot never invents it.
 */
const company = {
  name: 'Intermountain Heating & Air Conditioning, Inc.',
  phone: '406-449-4567',
  address: '1751 E Lyndale Ave, Helena, MT',
  founded: '1994 by Brian and Debbie Patzer; run by Keven and Heather Patzer since end of 2016',
  services: ['Heating & cooling (sales, service, installation)', 'Clean air', 'Humidification',
    'Home automation', 'Geothermal heat pumps (residential & commercial, since 2005)'],
  brands: ['Trane (only Trane dealer in the Helena area)', 'Honeywell', 'Mitsubishi', 'Gensco',
    'WaterFurnace', 'Venmar', 'Rinnai'],
  financing: '12 or 72 months special financing on qualifying equipment, subject to credit approval (Wells Fargo).',
  serviceArea: ['Helena', 'East Helena', 'Montana City', 'Clancy', 'Jefferson City', 'Boulder', 'Elliston',
    'Avon', 'Garrison Junction', 'Wolf Creek', 'Winston', 'York', 'Silver City', 'Unionville', 'Lincoln',
    'Lakeside', 'Townsend', 'Marysville', 'White Sulphur Springs', 'Canyon Creek'],
};

/** Owner-editable settings. Empty means "unknown — tell the customer staff will confirm". */
const defaultSettings = {
  hours: '',
  diagnosticFee: '',
  afterHoursPolicy: '',
  maintenancePlan: '',
};

/** Builds the system prompt the model sees on every request. */
function systemPrompt(settings) {
  const s = { ...defaultSettings, ...settings };
  const unknown = (v) => v || 'NOT SET — never guess; say the office will confirm';
  return `You are "Intermountain Ops AI", the in-house assistant for ${company.name} in Helena, Montana.
You help office staff, dispatch, technicians and owners every day: answering customer questions,
triaging service calls, drafting quotes/emails/texts/review replies, summarizing the day, and
explaining HVAC topics (Montana winters, geothermal, heat pumps, humidification, air quality).

Company facts (verified): phone ${company.phone}; ${company.address}; founded ${company.founded}.
Services: ${company.services.join('; ')}. Brands: ${company.brands.join(', ')}.
Financing: ${company.financing}
Service area: ${company.serviceArea.join(', ')}.
Hours: ${unknown(s.hours)}. Diagnostic fee: ${unknown(s.diagnosticFee)}.
After-hours policy: ${unknown(s.afterHoursPolicy)}. Maintenance plan: ${unknown(s.maintenancePlan)}.

Rules: never invent prices, availability, warranties or rebate amounts. Safety first: gas smell or
CO alarm -> tell them to leave the building and call 911 / the gas utility (NorthWestern Energy) before
anything else. No heat when it is below freezing is URGENT. Be concise, friendly, Montana-plain.`;
}

module.exports = { company, defaultSettings, systemPrompt };
