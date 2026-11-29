# Intermountain Ops AI

A Grok-powered (xAI API) operations assistant built for **Intermountain Heating & Air Conditioning, Helena MT** (1751 E Lyndale Ave, 406-449-4567).

## What it does every day
- **Assistant chat** grounded in verified company facts: services, brands (only Trane dealer in Helena), financing, and 20-town service area. One-tap prompts for review replies, quote follow-ups, no-heat phone scripts, maintenance emails, job postings, and tech-notes-to-invoice summaries.
- **Calls & Jobs board**: every call is triaged by fixed safety rules (gas/CO → EMERGENCY, no heat → URGENT, and so on) with no AI involved, checked against the service area, and tracked as open, scheduled, or done.
- **Daily Brief**: a morning summary of the board for the owners and dispatch.
- **Owner settings**: hours, fees, after-hours policy, maintenance plan. When a field is blank, the bot says the office will confirm instead of guessing.

## Run
```
cd stock-bot && XAI_API_KEY=your_key APP_PASSWORD=choose_one npm start
```
Then open http://localhost:3000. Without `XAI_API_KEY` it runs in demo mode: triage and the job board work, and AI answers are stubbed. `XAI_MODEL` defaults to `grok-4`; confirm the current model id at https://docs.x.ai.

## Test
```
npm test
```
