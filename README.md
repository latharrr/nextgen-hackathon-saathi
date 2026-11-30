# Saathi

A personal agent for students, run from one WhatsApp chat. Over time it will handle named student-admin jobs (research, Sheets, Forms, Gmail, placement applications). It will ask for approval before every outward action and send back proof.

**This repo is Phase 1a: the core.** It covers the webhook, a durable queue, the worker, the tool-calling loop, the outbox sender, open signup with one-time access codes, the approval schema and the fail-closed commit guard. Sheets, Gmail, Forms, research and the approval UI are not built yet.

All demo data is **MOCK**. By default nothing talks to WhatsApp or a model provider: `WA_SEND_MODE=mock` and `LLM_MODE=stub`.

## Architecture

```
Meta webhook ──POST /webhook──▶ verify HMAC over raw bytes ──▶ inbound_queue (insert, then 200)
                                                                  │
                                    worker (lease + heartbeat, per-phone ordering, claim_next_job)
                                                                  │
            unregistered? ── signup code / invite line (once a day) ──┐
                                                                  │   │
            registered ── messages ── daily caps ── runTurn (model ⇄ tools, replay cache, audit_log)
                                                                  │   │
                                                       turn_state (reply saved before send)
                                                                  │   │
                                                                outbox ◀┘
                                                                  │
                         outbox sender ── WhatsAppSender (MockSender | LiveSender with recipient check)
                                                                  │
                    statuses webhook ──▶ outbox delivery state (sent / delivered / read / failed)
```

Each step can be repeated safely:
- Duplicate `wa_message_id` values collapse into one job.
- `turn_state` stores the generated reply, so a retry never runs the model or tools again.
- `tool_executions (job_id, seq)` caches tool results for replay.
- `save_note` uses the idempotency key `job_id:seq`.
- Outbox rows are unique per `(job_id, chunk_index)`.
- A send whose acceptance is unknown is marked `unknown` and is never resent automatically.

## Layout

```
server/   Fastify + TypeScript (ESM). src/{whatsapp,queue,agent,tools,db}, test/, scripts/
supabase/migrations/0001_init.sql
web/      Next.js App Router shell (/, /log, /oauth/callback stub)
deploy/nginx-saathi.conf.example   reference only, never auto-applied
ecosystem.config.cjs               pm2
docs/ai-log.md
```

## Setup

Node 20.12+ is required (the VPS runs Node 22).

```bash
cd server
npm install
cp ../.env.example .env        # fill in; for local mock runs, fake values are fine
npm run check:config           # modes, model ids, Graph version, which keys are set (never values)
npm test                       # offline: no network, no DB
npm run build && npm start     # binds 127.0.0.1:3140
```

These are required in every mode:
- `WA_PHONE_ID`, `WA_VERIFY_TOKEN`, `WA_APP_SECRET`
- `SIGNUP_CODE_PEPPER` and `PHONE_HASH_PEPPER`, each 32+ random characters (`openssl rand -hex 20`)

If `SUPABASE_URL` is empty, the server uses an in-memory store and warns about it. It refuses to boot that way in `NODE_ENV=production`.

Safety switches:
- `WA_SEND_MODE=live` needs `WA_LIVE_CONFIRM=I_UNDERSTAND_THIS_SENDS_REAL_MESSAGES` and `WA_TOKEN`.
- `LLM_MODE=live` needs `LLM_LIVE_CONFIRM=I_UNDERSTAND_THIS_SPENDS_MONEY` and `ANTHROPIC_API_KEY`.
- If either confirmation is missing, the server refuses to boot. It never downgrades to mock silently.

### Migration

Apply `supabase/migrations/0001_init.sql` to a **dev** Supabase project first. Use the SQL editor or `supabase db push`. Never apply it to an existing production project without reviewing the diff.

The migration also locks the database down:
- RLS is enabled and forced on every table.
- `anon` and `authenticated` get no grants and no policies.
- Functions are executable by `service_role` only.

The server uses the service role, which bypasses RLS. Isolation therefore comes from the store layer: every student-scoped call takes a mandatory `studentId`.

### Database check (dev project only)

```bash
# Supabase dashboard -> Connect -> direct connection string (the DEV project)
DATABASE_URL='postgresql://postgres:<pw>@db.<ref>.supabase.co:5432/postgres' \
  npm run check:db -- --yes-this-is-dev --migrate
```

The check applies any migrations not yet applied. It then runs these against real Postgres:
- `claim_next_job` with 10 concurrent connections (only the oldest job per phone, nothing while a phone holds a lease)
- lease expiry and fencing (a reclaim works; the old worker can no longer finish or extend)
- dead-job sweep
- `redeem_signup_code` and `register_with_code` races (no over-redeem; an existing phone never burns a code)
- `anon` / `authenticated` denied on tables and functions
- a service-role positive control

It prints PASS / FAIL / NOT RUN for each check and deletes its test rows afterwards. If real jobs are queued, the claim checks report NOT RUN rather than risk claiming them.

To try it on a throwaway local Postgres, add `--bootstrap-local-roles`. This creates Supabase-like `anon`/`authenticated`/`service_role` roles.

### Signup codes

```bash
npm run seed-codes -- --generate 10     # prints codes once; only peppered hashes are stored
SIGNUP_CODES=ABCD-EFGH-JK npm run seed-codes
```

Codes have 10 or more characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (no 0/O/1/I/L). Case, spaces and dashes are ignored. Each unknown number gets at most `SIGNUP_MAX_ATTEMPTS_PER_DAY` code checks per day, and at most one invite or invalid-code line per day.

`ALLOWED_PHONES` pre-registers team phones at boot. It is not an access gate.

### Simulator (offline)

```bash
npm run simulate -- "+919800000001" "what's pending?"
npm run simulate -- "+919800000001" "hello" --replay                         # dedupe
npm run simulate -- "+919800000001" --text "note: submit DBMS" --text "what's pending?"   # ordering
npm run simulate -- "+919811111111" "hi" "hello?"                            # unregistered: invite once, then silence
npm run simulate -- "+919822222222" --code ABCD-EFGH-JK "what time is it"    # signup, then normal use
```

The simulator signs a realistic Cloud API payload with `WA_APP_SECRET` and POSTs it to a server it boots in-process on a free local port. It does this because `MockSender` keeps replies in memory. It then prints the replies. It refuses to run unless `WA_SEND_MODE=mock` and `LLM_MODE=stub`. The `--live-model` flag needs live mode plus the confirmation phrase, and prints a cost warning. The simulator never calls Graph.

The stub model is deterministic:
- `time` → `get_time`
- `note: …` → `save_note`
- `pending` → `list_tasks`
- anything else → a fixed echo

## Inspecting `unknown` outbox rows

A send that timed out, or whose acceptance is otherwise unknown, is marked `unknown` and never resent, because a duplicate message to a student is worse than a lost one. To review these rows:

```sql
select id, to_phone, kind, left(body, 80) as body, attempts, last_error, created_at
from outbox where status = 'unknown' order by created_at desc;

-- after checking the student's chat by hand, either mark it sent or re-queue it:
update outbox set status = 'sent' where id = '<id>';
update outbox set status = 'queued', available_at = now() where id = '<id>';  -- may duplicate
```

Other useful queries:

```sql
select id, wa_phone, status, attempts, last_error from inbound_queue where status in ('failed','processing') order by id desc limit 50;
select at, tool, level, ok, error_code, input_summary, result_summary from audit_log order by at desc limit 50;
```

## Staged rollout

- **Gate A (local only):** `npm run build` (server and web), `npm test` green, simulator in mock mode.
- **Gate B:** a local Supabase or a **separate dev Supabase project** for the migration and integration checks. Never migrate an existing production project without a reviewed diff.
- **Gate C:** on the VPS, under pm2, bound to `127.0.0.1:3140`, in mock modes, with no nginx route. Check health over SSH: `curl 127.0.0.1:3140/healthz`. Start it with `pm2 start ecosystem.config.cjs --only saathi-server`. Do not touch any other pm2 process, container, nginx or firewall setting.
  - Then run `cd server && npm run smoke`. It does two things:
    - Stateless checks against the running server: health, webhook verify with the right and wrong token, unsigned POST rejected.
    - Five simulator transcripts in-process on a fresh in-memory store: normal message, duplicate replay, two ordered messages, unregistered number, code signup.
  - It prints PASS or FAIL for each check and exits 1 on any failure. It never writes to the database.
- **Gate D (needs explicit approval):** route only `https://saathi.143.lat/webhook` and `/healthz` to the app. `deploy/nginx-saathi.conf.example` shows how; a human applies it.
  - Use a **separate Meta app and number for Saathi**. The free Meta test number is fine.
  - Do NOT repoint the existing business number or its webhook. It serves other live services.
  - Subscribe to `messages` only.
  - **Demo constraint:** the free test number only delivers to about 5 verified recipients. Add the judge's phone as a recipient before the demo, or demo from a team phone. Decide this now.
  - Open signup only demos with verified numbers. For anyone else, Graph returns 131030, which is recorded as `failed` / `recipient_not_allowed` and not retried.
  - **Phase 2 note:** this route covers only `/webhook` and `/healthz`. The web app's `/oauth/callback` will 404 until an nginx route is added for it.
- **Gate E (needs explicit approval and a spend limit):** first `WA_SEND_MODE=live` to the allowlisted test phones. Then `LLM_MODE=live` with a low `GLOBAL_DAILY_TURN_CAP`.

Graceful shutdown on SIGTERM/SIGINT:
1. Stop accepting webhooks.
2. Stop claiming jobs.
3. Wait up to 12 s for the in-flight job. If it is still running, release its lease so it is re-claimed safely.
4. Finish the in-flight send, then exit 0.

The pm2 `kill_timeout` is 15 s.

## Model and fallback

The model id, the Graph version and the fallback are configuration only.
- `ANTHROPIC_MODEL` defaults to `claude-sonnet-5-5`.
- `WA_GRAPH_VERSION` defaults to `v26.0`.

The optional Coarena fallback is **off by default** (`COARENA_ENABLED=false`). To enable it:
1. Run `curl https://coarena.ai/api/v1/models` and put a free-tier id in `COARENA_MODEL`.
2. Make one live tool-use call by hand and confirm it returns proper `tool_use` blocks.

**Privacy caveat:** Coarena's terms say it stores every prompt and reply and may use them in datasets. Keep it off unless the primary fails near the demo, and never send real student secrets through it.

## Declarations

Declared as the hackathon rules require. Versions are the exact installed versions.

| Item | Use | Version |
|---|---|---|
| WhatsApp Business Cloud API (Meta Graph API) | Chat interface (webhook in, messages out) | Graph `v26.0` |
| Claude API (`@anthropic-ai/sdk`) | Agent reasoning and tool calling; model `claude-sonnet-5-5` | SDK 1.14.0 |
| Coarena API (optional, off by default) | Fallback through the same Messages-compatible SDK | — |
| Supabase (`@supabase/supabase-js`) | Postgres for all state | 2.119.2 |
| Fastify | HTTP server | 5.12.8 |
| zod | Env validation and tool schemas (`z.toJSONSchema`) | 4.6.7 |
| pino | Logging with redaction | 10.4.0 |
| Next.js, React | Web shell | 16.4.6, 19.3.1 |
| TypeScript, tsx, vitest, @types/node | Build, dev and tests | 7.0.2, 4.23.15, 5.1.2, 26.6.11 |
| pg, @types/pg (dev only) | Postgres driver for `npm run check:db` | 8.23.1, 8.23.1 |
| Docker, postgres:18-alpine image (dev only) | Throwaway local Postgres for running `check:db` | Docker 29.7.2, PostgreSQL 18.6 |
| Node.js | Runtime | 20.12+ (VPS: 22; built locally on 26.13.1) |
| nginx (existing on the VPS) | Reverse proxy and TLS | VPS version, unchanged |
| pm2 | Process manager | VPS version |
| Oracle Cloud VPS | Hosting | — |
| Claude Code (model Claude Opus 5.5), AI coding assistant | Code generation and review during development; prompts and decisions logged in `docs/ai-log.md` | — |

All demo data is fictional MOCK data.
