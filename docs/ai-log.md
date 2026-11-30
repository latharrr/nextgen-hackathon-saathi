# AI-assisted development log

The hackathon scores AI-assisted development and documentation, and requires declaring every AI tool. This file records how each piece was built.

## 2026-11-30 — Phase 1a core

**Tool:** Claude Code (coding agent in the terminal), model Claude Opus 5.5.

**Prompt (summary):** The team wrote a detailed build spec, "Saathi Phase 1a (Core, trimmed) v1 final". It covered:
- the webhook with raw-body HMAC, durable enqueue before ack, and a leased per-student worker
- the tool-calling loop with a replay cache, and an outbox with no auto-resend on unknown sends
- open signup with hashed one-time codes, the approval schema with a fail-closed commit guard, and redaction
- mock/stub defaults, a staged rollout, and a 2 pm timebox

The spec named exact constraints:
- the stack, with no other dependencies
- no live WhatsApp or model calls
- no server, nginx, pm2 or DNS changes

**What the assistant generated:**
- `server/`: all source, the in-memory and Supabase stores, the simulator, the seed and config scripts, and 39 vitest cases
- `supabase/migrations/0001_init.sql`
- `web/` shell, `ecosystem.config.cjs`, the nginx reference file, the README and this log

**What humans changed:**
- The team wrote the spec and its constraints. They also chose to drop Gemini, make Coarena an optional fallback that is off by default, and use open signup with access codes.
- Team edits after generation: _(fill in)_

**Decisions made while building:**
- **In-memory store.** It mirrors the SQL functions, so tests and the simulator run offline. The server refuses this store in production.
- **Simulator runs the server in-process.** It binds a free local port because `MockSender` keeps replies in memory. It still POSTs signed payloads over HTTP.
- **`outbox.available_at` column added.** The spec had no column for retry backoff on `retryable` sends.
- **`claim_next_job` fails dead jobs first.** A job whose lease expired after its last attempt is marked failed, otherwise it would block that student's queue forever.
- **Replay cache checks tool name and input hash.** If a retried turn takes a different path, a call never reuses another call's result or idempotency key.
- **Fewer, larger files than the spec layout.** The three tools live in `tools/phase1.ts`, the Store implementations in `db/{store,memory,supabase}.ts`, and the token budget in `agent/transcript.ts`.
- **Payload and logging choices.** The queue stores the normalized event, not the raw webhook JSON. Message bodies are never logged, so `LOG_BODIES` was dropped.

## 2026-11-30 — Phase 1a follow-ups

**Tool:** Claude Code, model Claude Opus 5.5.

- **Atomic signup:** redeeming a code and creating the student are now one SQL function (`register_with_code`, migration 0002). A crash after it resumes the signup instead of using up the code.
- **New scripts:** `npm run check:db` (SQL guarantees against real Postgres) and `npm run smoke` (the Gate C check).
- **Ports:** moved to 3140/3141 to avoid the dashboard on 3100.

## 2026-11-30 — Phase 2: approval cards, confirmed facts, Google connect

**Tool:** Claude Code (coding agent in the terminal), model Claude Opus 5.5.

**Prompt (summary):** The team wrote the "Saathi Phase 2 build prompt (final)". It asked for:
- WhatsApp approval cards (Yes / Edit / No) with a deterministic, hash-checked Yes path through the Phase 1a commit guard
- a confirmed-facts profile, where every fact needs a card
- Google OAuth connect: the server holds all secrets and `/web` only renders pages
- migration `0003`, a simulator extension, and Gate F docs

Constraints: Claude is the only model (Coarena off, no Gemini); no live WhatsApp, Claude, Google or Supabase calls; a stop time of 18:00 IST.

**What the assistant generated:**
- `server/src/approvals/*`, `profile/facts.ts`, `oauth/*`, and `tools/phase2.ts` and `googleTools.ts`
- edits to the worker, loop, dispatcher, stores, WhatsApp parse/send and outbox
- `supabase/migrations/0003_phase2.sql`
- the `/connect` pages and `next.config.ts`
- the simulator steps, `simulate-oauth.ts` with a fake Google, `check-web-secrets.ts`, the 0003 checks in `check-db.ts`, and 4 new test files

Before writing the OAuth code, I read the WhatsApp reply-button docs and Google's OAuth / OIDC docs.

**What humans changed:** the team wrote the spec and its decisions: Claude only, access-code signup only, the server-side OAuth architecture, and identity scopes only. Team edits after generation: _(fill in)_

**Decisions made while building:**
- **Facts and disconnect are internal commit tools.** `fact_confirm`, `fact_forget` and `google_disconnect` are commit tools the model is never offered. So every Yes, including facts, goes through the same guard and replay cache. `request_approval` refuses them; only their own draft tools can create those cards.
- **A newer Edit cancels an older waiting edit.** The unique "one awaiting edit" index would otherwise turn a second Edit press into a database error and a failed job.
- **Edit capture is retry-safe.** `capture_edit` records the capturing message (`edit_wa_message_id`) and returns the same row on retry. `decide_approval` returns `replayed` for the same button message.
- **Cards reuse an existing column.** Interactive cards use `outbox.template_params` (jsonb) for the buttons instead of a new column. `turn_state.card_approval_ids` lets a retried job resend the same cards without calling the model.
- **The Yes reply is fixed wording around the tool's proof.** The spec allowed an optional model sentence; I skipped it.
- **Google switches on with the client id/secret.** The redirect URI has a default in `.env.example`, so it alone does not count.
- **Spec files that don't exist here.** There is no `db/repo.ts` (the store layer is `db/store.ts` plus the memory and Supabase stores) and no `providers/coarena.ts` (one adapter factory). Coarena is locked off in `makeProviders()`.
