# Topline Intake

Startup intake and deal-dossier tool for **Topline Ventures**. Each company gets a dossier
(overview, team, product, market, traction, cap table & round, competition, thesis & risks,
scoring & DD, documents, notes & calls) that fills up over time from the **Notion Deal Flow**
database and from what you learn talking to founders. A dashboard summarises the pipeline.

> This is the **sample** version: it ships with one fully filled-in fictional company
> (Kestrel Labs) and seven lighter fictional deals. Nothing in the sample data is real.

## Run it

```bash
npm install
npm run dev          # http://localhost:3000
```

Data is stored in the browser (localStorage) for now. **Reset sample data** on the Companies page restores the seed.

## Connect Notion (no AI, no inference cost)

The sync uses the **Notion public API**, which is free. Every Deal Flow property maps onto a dossier field, so no LLM is involved.

1. Go to <https://www.notion.so/profile/integrations> → **New integration** (internal) → copy the secret.
2. In Notion open **Topline Ventures › Operating Hub › Database › Deal Flow** → `•••` → **Connections** → add the integration.
3. Create `.env.local`:
   ```bash
   NOTION_TOKEN=secret_xxx
   NOTION_DEALFLOW_DB=262bb3a481938306850e8116a9ce6591
   ```
4. Restart `npm run dev` and open **Notion sync**. Import a row to create a dossier; use **Sync** to refresh it.

Without a token the Notion sync page runs in **demo mode** with fictional rows, so the flow can still be tried.

The token stays on the server (`app/api/notion/*`). It is never sent to the browser.

### Field mapping

| Notion (Deal Flow) | Dossier |
|---|---|
| Firm | Company name |
| Stage, Industry | Stage, Sectors |
| Deal Status | Status (“To be reviwed” is normalised) |
| Raising / Raised | Round size / Raised to date |
| Valuation | Pre-money (marked *reported*) |
| Round Info | Instrument + round notes |
| Website, Headquarter, Drive | Website, HQ, Documents |
| Last Contact | Last contact (most recent date wins) |
| Score | Notion score (shown next to the dossier’s own weighted score) |
| Notes + page body | One timeline entry, refreshed on each sync |
| Operators (→ Contacts) | Team: name, role, email, phone, LinkedIn |
| Source (→ Contacts) | Source / referral |

Operators and Source are relations to the **Contacts** database. To read them, the Notion
connection must also have access to Contacts (open it → `•••` → **Connections**); otherwise the
sync reports how many linked contacts it could not read.

### If the Notion database changes

On every load of **Notion sync** (and on every sync from a dossier) the app compares the live
Deal Flow columns with the ones it reads (`lib/notion-schema.ts`) and shows a warning when:

- a column it needs is **missing** — e.g. renamed — with a guess of the new name (“Was it renamed to ‘Round Size’?”);
- a column **changed type** (e.g. Raising from number to text) — the field is skipped rather than filled with wrong data;
- **Stage** or **Deal Status** have options the app does not recognise;
- there are **new columns** the app does not use yet (informational).

Nothing in the dossiers is ever deleted: affected fields simply stop updating until the mapping is
updated (one line in `lib/notion-schema.ts` plus the matching line in `lib/notion.ts`). Renaming the
title column (Firm) is harmless: the company name is always read from the title column.

**Merge rule:** Notion fills empty fields and refreshes the fields it owns. It never overwrites
a value captured on a founder call, from a deck, or edited by hand. Each field shows its source
(Notion / Founder call / Deck / Research / Manual) and how reliable it is (confirmed / reported / estimated).

## Where data is saved: Supabase (shared) or this browser

Without Supabase, dossiers live only in each browser (localStorage), per web address. Tabs of the
same browser follow each other's changes. A new deploy never deletes them; old saves are upgraded on
load by `normalizeStartup` (`lib/model.ts`).

With Supabase, dossiers live in one shared table and the whole team sees the same data:

1. In Supabase create a project, then **SQL Editor** → paste and run [`supabase/schema.sql`](supabase/schema.sql).
2. **Project Settings → API Keys**: copy the **Project URL** and the **secret** key (`sb_secret_…`,
   or the legacy `service_role` key).
3. In Vercel → Settings → Environments → Production, add:
   - `SUPABASE_URL` = the Project URL
   - `SUPABASE_SECRET_KEY` = the secret key (type **Secret**)

   (The Supabase ↔ Vercel integration sets `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`, which also work.)
4. Redeploy. On first open, each browser uploads the dossiers it had saved locally (companies the
   server already has are not overwritten). The top bar shows **Saved to cloud**.

The secret key stays on the server: the browser only talks to the app's own `/api/dossiers`, which
is behind the team password. Row Level Security is on with no policies, so the table is not reachable
with the public key.

## Investment process view

**Process** shows Topline's six stages side by side (horizontal scroll): Intake (channels: Inbound
form, Warm Intros, Accelerators, Outbound, Events), Screening, Deep dive, Due diligence (provisional),
IC revision and Final decision (GP). Each stage lists the companies currently in it; pick a company to
highlight its path: stages done, where it is now, or where it was declined.

The stage comes from the deal status (`lib/process.ts`): New / Captured → Intake; To be reviewed,
Triage → Screening; First/Second Meeting, Deep Dive → Deep dive; DD → Due diligence; IC Review → IC
revision; Invested → Final decision; Passed → declined at the last stage reached. Every status change
(manual or from Notion) is recorded with its date. Each company card shows the same path and lets you
set the intake channel, the deep-dive priority (Priority / On hold) and whether the decline or
on-hold message has been sent.

## Enriching from founder calls

On a dossier, **Notes & calls → Log call / note** records the conversation in the timeline. Any
numbers you heard (ARR, customers, burn, round size, pre-money, lead…) update the dossier
directly, tagged *Founder call*. **Prep for next call** lists the open questions and the
questions that would fill the dossier’s empty fields.

### When would AI (and inference cost) be needed?

Only to turn **unstructured text** (call transcripts, pitch decks, long Notion notes) into
structured fields automatically, for example to pull the cap table or TAM out of a deck. That is an
optional next step (one API call per document). Everything above works without it.

## Deploy (Vercel)

1. On <https://vercel.com> → **Add New… › Project** → import `federico3901/vc` (framework: Next.js, defaults are fine).
2. Before the first deploy, add these **Environment Variables**:
   - `NOTION_TOKEN`: the integration secret
   - `NOTION_DEALFLOW_DB`: `262bb3a481938306850e8116a9ce6591`
   - `APP_PASSWORD`: the team password
3. **Deploy**. Every push to the branch redeploys automatically.

### Sign-in and accounts

At first the whole app (pages and `/api/*`) sits behind a shared team password (`APP_PASSWORD`).
In production the app refuses to serve anything if `APP_PASSWORD` is missing; in local development it stays open.

With Supabase you can switch to **one account per person** (Settings → Team):

1. Settings → Team shows the setup SQL (the same as [`supabase/schema.sql`](supabase/schema.sql)): run it once in
   Supabase → SQL Editor. It only adds tables and a revision column; saved companies are not touched,
   and running it again is harmless.
2. Create your admin account. From then on everyone signs in with a username and password and the
   team password stops working.
3. Add members: each gets a temporary password to change at first sign-in. Admins can reset
   passwords, disable or remove accounts.
4. Once everyone has an account, delete `APP_PASSWORD` in Vercel and redeploy (Settings → Team
   reminds admins). Until then the old team password is refused, but a new server instance that
   cannot reach Supabase at all could still accept it.

Passwords are stored as scrypt hashes. Sessions last 30 days; changing your password signs you out
on other devices. If someone's session ends while they have unsaved edits, the browser keeps them
and saves them after they sign in again. **Locked out?** In Supabase → Table Editor → `app_users`,
set `disabled` to true on the admin rows (or delete them): the app goes back to the team password
(add `APP_PASSWORD` back in Vercel first if you removed it).

Optional environment variables: `AUTH_SECRET` (signs sessions and encrypts saved secrets; defaults
to the Supabase secret key) and `APP_URL` (the public address, e.g. `https://vc-five-puce.vercel.app`,
if the app sits behind another domain).

## Claude and other AI (connector)

Topline Intake is also a remote **MCP server** at `https://<your-app>/api/mcp`, with OAuth sign-in, so
Claude (web, desktop and mobile) can read and update the dossiers as the person who connected it.

1. Personal accounts must be set up (above).
2. In Claude: **Settings → Connectors → Add custom connector**, name *Topline Intake*, URL
   `https://<your-app>/api/mcp` — the production address (Settings → Connections shows it), never the
   link of a single deployment (`vc-abc123-….vercel.app`), which Vercel keeps behind its own login.
   Sign-in method **OAuth**; the OAuth client can stay *Claude's OAuth client (CIMD)* or be dynamic
   registration, both work; no extra headers. On Team/Enterprise plans an Owner adds it once in
   Organization settings → Connectors; then each person clicks **Connect**.
3. Claude opens the app: sign in and choose **Read only** or **Read and change**. Change or revoke it
   anytime in Settings → Connections.

Tools: `list_companies`, `get_company`, `get_key_metrics`, `compare_companies`, `list_metric_library`,
`pipeline_overview`, `get_change_history`; with *Read and change* also `update_company_fields`,
`set_key_metric`, `add_note`, `set_status`, `create_company`. Nothing can be deleted. Every AI change
is logged (Settings → Activity) with the person and the app, and the changed fields show an *AI* tag.
Saves carry a revision number, so changes made at the same time by Claude, a teammate or another tab
are merged instead of overwritten.

[`claude-plugin/`](claude-plugin) packages the same connector with a skill that tells Claude how to
work on the dossiers (sources, units, confirm before writing). In Claude Code:
`/plugin marketplace add federico3901/VC` then `/plugin install topline-intake@topline`; on claude.ai an
organization Owner can upload it as an organization plugin.

### Notion from Settings

Admins can change the Notion token and Deal Flow database in Settings → Connections (test before
saving). The token is stored encrypted in Supabase and takes precedence over `NOTION_TOKEN` /
`NOTION_DEALFLOW_DB`, which remain the fallback.

## Next steps

- Write-back to Notion (status, score, last contact).
- Optional AI extraction from decks and transcripts.

## Structure

```
app/
  page.tsx                 Dashboard
  companies/page.tsx       Company list + new dossier
  companies/[id]/page.tsx  Dossier (all sections)
  import/page.tsx          Notion sync
  api/notion/deals/        Server routes that read the Deal Flow DB
  api/mcp/                 MCP server for Claude (tools in lib/mcp/server.ts)
  oauth/, .well-known/     OAuth sign-in for AI connectors
  settings/page.tsx        Settings: profile, team, connections, activity
components/                Charts, dossier field/list editors, UI bits
lib/
  types.ts                 Data model
  model.ts                 Defaults, scoring, completeness, helpers
  notion.ts                Notion API client (server only)
  notion-map.ts            Notion row → dossier merge
  sample.ts                Fictional sample companies
  store.tsx                Client store (Supabase via /api/dossiers, else localStorage)
  merge.ts                 Three-way merge of concurrent edits
  server/                  Accounts, sessions, OAuth, audit log, settings (server only)
claude-plugin/             Optional Claude plugin: connector + skill
```
