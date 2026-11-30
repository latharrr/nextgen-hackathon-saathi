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
