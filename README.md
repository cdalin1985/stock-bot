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
Then open http://localhost:3000. Without `XAI_API_KEY` it runs in demo mode: triage and the job board work, and AI answers are stubbed. `XAI_MODEL` defaults to `grok-4.7`, the current flagship listed at https://docs.x.ai/docs/models as of 2026-11-29.

Install dependencies once with `npm install`.

## Test
```
npm test
```

## ServiceTitan (read-only, beta)
Adds today's appointments and unpaid invoices from the last 30 days to the Daily Brief, plus customer lookup by name or phone.

The client ID and secret come from a tenant admin, under ServiceTitan Settings → Integrations → API Application Access. The app key and tenant ID come from https://developer.servicetitan.io. Sandbox and production use separate credentials.
```
cd stock-bot && ST_ENV=integration ST_CLIENT_ID=... ST_CLIENT_SECRET=... ST_APP_KEY=... ST_TENANT_ID=... XAI_API_KEY=... npm start
```
The endpoint paths came from third-party sources, not ServiceTitan's official reference, so check them against the sandbox (`ST_ENV=integration`) before using `production`. Nothing is written back to ServiceTitan.

## Connectors via Composio (Gmail, Calendar, Sheets, Drive, and 1,000+ more)
Grok can call tools in connected apps. For example, "what's on Keven's calendar Thursday?" or "find the email from the Townsend school about their rooftop unit".

1. Create a Composio API key at https://platform.composio.dev and set it on the server as `COMPOSIO_API_KEY`.
2. Optional: choose apps with `COMPOSIO_TOOLKITS` (default `gmail,googlecalendar,googlesheets,googledrive`). Toolkit slugs are listed at https://docs.composio.dev/toolkits.
3. Start the app, open **Settings → Connectors**, and click **Connect** for each app. Sign in with the business account.

The bot is **read-only by default**. Tools that send, create, update or delete are hidden from the model, and any call to a tool that isn't enabled is refused. Set `COMPOSIO_ALLOW_WRITES=1` to allow actions. The bot is told to show a draft and get confirmation in chat first.

All connections belong to one shared Composio user, `COMPOSIO_USER_ID` (default `intermountain-office`).

## Hosting (works entirely from a phone)
The app runs on Render as a web service, with data in Neon Postgres (`DATABASE_URL`). All keys are entered as environment variables in the Render dashboard, which works in iPhone Safari. Once it's live, open the site in Safari and tap Share → Add to Home Screen to get an app icon.

| Variable | Required | What it is |
|---|---|---|
| `SETUP_CODE` | for first run | One-time code that lets the first owner create their account in the app. It stops working once any account exists. |
| `SECRETS_KEY` | yes, hosted | Encrypts API keys pasted in the app. Never change it, or pasted keys stop decrypting and must be pasted again. |
| `APP_PASSWORD` | legacy | Old shared password. While no accounts exist, it lets the first person sign in as owner with a username of their choice. After that it's ignored. |
| `DATABASE_URL` | yes, hosted | Postgres connection string. Without it, data goes to a local file, which Render wipes on each deploy. |
| `XAI_API_KEY` | for AI | xAI key. Easier: paste it in the app under Settings → Keys. |
| `COMPOSIO_API_KEY` | for connected apps | Composio key, or paste it in Settings → Keys |
| `ST_*` | for ServiceTitan | See the ServiceTitan section, or paste them in Settings → Keys |

**Keys pasted in the app** are checked with xAI before saving (xAI key only), encrypted with AES-256-GCM, and never sent back to the browser. A key set as a Render environment variable always wins and can't be changed from the app.

### Accounts
Everyone signs in with their own username and password. **Owners** manage keys, business details, connected apps and the team (Settings → Team). **Staff** use the Assistant, Calls, and Today tabs, and can change their own password.
- New or reset accounts get a one-time temporary password and must choose their own on first sign-in.
- Turning off someone's access, resetting their password, or changing their role signs them out everywhere.
- There's always at least one active owner, and owners can't demote or switch off themselves.
- Sessions are HttpOnly, SameSite=Lax cookies that last 30 days. Only a SHA-256 of each session token is stored. Cross-site writes are rejected.
- Wrong passwords are limited to 10 tries per 15 minutes per client, and 100 across all clients.
- Each logged call records who logged it.
