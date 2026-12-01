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

## 2026-11-30 — Phase 3: research with sources, Google Sheets read and update

**Tool:** Claude Code (coding agent in the terminal), model Claude Opus 5.5.

**Prompt (summary):** The team wrote the "Saathi Phase 3 build prompt (final)". It asked for:
- Job 2, research: free DuckDuckGo HTML search, a guarded page fetch (SSRF rules, a DNS-rebinding-safe lookup, byte and redirect caps), answers only from pages fetched in the turn, and a code-side sources check
- Job 4, Sheets: remember / list / read / forget a sheet, plus append and update as commit tools behind the Phase 2 card, verified by read-back, with an append-ambiguity protocol and a formula guard
- migration `0004`, simulator triggers against a fake Sheets API, Gate F additions for the Sheets scope

Constraints: Claude only, no paid search API, no new runtime dependencies, no live calls of any kind, a stop time of 21:00 IST.

**What the assistant generated:**
- `server/src/research/{search,fetchPage,cite}.ts`, `server/src/sheets/{client,parseUrl,ranges,verify}.ts`, `server/src/tools/{research,sheetTools}.ts`
- edits to `tools/registry.ts`, `approvals/{create,decide,card}.ts`, `agent/{loop,systemPrompt}.ts`, `agent/providers/stub.ts`, `oauth/google.ts`, `tools/phase2.ts`, `db/*`, `env.ts`, `redact.ts`, `copy.ts`, `app.ts`
- `supabase/migrations/0004_phase3.sql` and the 0004 checks in `check-db.ts`
- `scripts/fake-sheets.ts`, `scripts/fake-web.ts`, `scripts/sim-phase3.ts`, simulator flags, `test/sheets.test.ts`, `test/research.test.ts`

Before writing the Sheets client I read the Sheets API v4 reference pages (values get / append / update), the A1 notation guide, the limits page and the scopes page (URLs in README Declarations).

**What humans changed:** the team wrote the spec and its decisions: free search only, Sheets before research, the payload-binding rule, the append-ambiguity protocol and the fixed copy. Team edits after generation: _(fill in)_

**Decisions made while building:**
- **Two hooks on commit tools.** `prepare()` runs inside `createApprovalRequest`, before the schema check and the hash. It escapes formula-looking text, checks that the spreadsheet id was remembered or sent by the student, counts the daily write cap and sets the card target from the stored title, so the card and the hash show exactly what will run. `describeFailure()` gives the fixed "not sure that landed" line instead of the generic failure line.
- **Update ranges are normalised to the exact rectangle** the values cover (`E4` + one row of 3 → `E4:G4`), so the card always names every cell that changes. A given range whose size doesn't match the values is refused.
- **Append never blind-retries.** The client does not retry 5xx or timeouts for append; the tool reads back first. 429 is still retried because Google did not process the request.
- **Per-tool audit summaries.** The dispatcher used to summarise tool input and output into `audit_log`. Sheets, research and `request_approval` now give their own summary (ids, ranges, counts, outcome) so cell values, page text and query text never reach the audit log.
- **fetch_page has a 16 KB result cap** (others keep 8 KB) so 12,000 characters of page text are not cut silently by the dispatcher.
- **The sources check also applies when only `web_search` ran.** With no page fetched, a reply that tries to cite becomes the fixed no-source line.
- **Missing Sheets scope ends the turn in code** with the fixed reconnect line, before the model writes anything.
- **`getGoogleAccessToken` gained a `force` flag** for the one refresh after a 401.
- **Spec regex fix.** The spec's `^[A-Za-z0-9-_]{20,}$` reads `9-_` as a range in POSIX regex; the migration uses `[A-Za-z0-9_-]`.


## 2026-11-30 — Phase 4: read receipts and typing, id redaction fix, Google Forms fill

**Tool:** Claude Code (coding agent in the terminal), model Claude Opus 5.5.

**Prompt (summary):** The team wrote the "Saathi Phase 4 build prompt (v4)". In order:
- read receipt + typing indicator on every accepted message, once per job, never blocking the job
- a Phase 3 review fix: stored tool results must keep spreadsheet and form ids intact
- Job 5, Google Forms: scan, fill only from confirmed facts or the student's words, ask for what is missing, hand over a prefilled link by default, verify against the response sheet after the student says "done"
- direct submit behind a flag and a form-id allowlist, plus one bundled card for "submit, then mark the tracker", both off by default

Constraints: Claude only, approval before every outward action, no browser automation, no new runtime dependencies, no live calls (one owner-run scan-only script allowed), push after each block, stop at 02:00 IST.

**What the assistant generated:**
- `server/src/forms/{parseUrl,schema,scan,fill,prefill,submit,verify}.ts`, `server/src/tools/formTools.ts`, `server/src/approvals/bundle.ts`, `server/src/agent/providers/stubForms.ts`
- edits to `queue/worker.ts`, `whatsapp/send.ts`, `redact.ts`, `tools/registry.ts`, `tools/research.ts`, `research/fetchPage.ts`, `approvals/card.ts`, `agent/{loop,systemPrompt}.ts`, `agent/providers/stub.ts`, `profile/facts.ts`, `db/*`, `env.ts`, `copy.ts`, `app.ts`
- `supabase/migrations/0005_phase4.sql` and the 0005 checks in `check-db.ts`
- synthetic form fixtures in `server/test/fixtures/forms/`, `scripts/fake-forms.ts`, `scripts/sim-phase4.ts`, `scripts/check-form.ts`, simulator flags, `test/forms.test.ts`, `test/typing.test.ts`, id-replay tests in `test/sheets.test.ts`

Before writing the typing call I read Meta's typing-indicator and mark-as-read pages (URLs in README Declarations). Google documents no respondent submit API, so the form parser and encoder were written against synthetic fixtures; every assumption is listed in `forms/schema.ts`, `forms/fill.ts` and the README.

**What humans changed:** the team wrote the spec and its decisions: prefilled link as the default, direct submit off and allow-listed, no resubmit, fixed copy, the bundle rules. Team edits after generation: _(fill in)_

**Decisions made while building:**
- **Typing indicator is wired in `buildRuntime`, not in the sender loop.** The worker gets an optional `typing` function; it is set only for live sends outside tests with `WA_TYPING_INDICATOR` on. `inbound_queue.typing_sent_at` (set with `... where typing_sent_at is null`) makes it once per job across retries.
- **Two redaction functions.** `redactSecrets()` (literal secrets and known secret shapes) for stored tool results; `redactText()` adds the generic long-token rule for logs and audit rows, with Google sheet and form ids kept.
- **Answer sources without message ids.** The model never sees WhatsApp message ids, so `student_message` is accepted without one and the server checks that the value appears in one of the student's 40 most recent messages. `fact:<key>` must match the confirmed value exactly.
- **Fixed replies from tools.** A tool result can carry `reply` (and `endTurn`); the loop sends that text instead of model wording. Used for the missing-fact question, the prefilled link and the verify lines, so links and fixed copy reach the student unchanged.
- **Three new fact keys** (`roll_number`, `twelfth_percentage`, `resume_link`) so the demo form can be filled from confirmed facts; `resume_link` is the only key that may hold a link.
- **Question titles on the card.** The submit payload carries each question's title next to its entry id so the card shows exactly what is hashed; the fingerprint ignores titles, so an owner's typo fix does not invalidate the card.
- **Crash safety needed a guard change.** The Phase 1a guard consumes an approval once; a crash after that left the job unable to finish. Commit tools marked `resumable` (`submit_form`, `bundle`) may re-enter when the approval is consumed but no result was recorded, because they are crash-safe on their own (one `form_submissions` row per approval; per-step replay at seq 100 + k).
- **`fetch_page` returns `formLinks`.** Page text drops hrefs, so the form link on a job page would be invisible; the tool now lists validated form links found in the raw HTML.
- **Prefill is the hand-over for every form Saathi cannot submit** (sign-in, file upload, required grid, too large), with the list of what is left.

**Follow-up (team request): ask every question, optional ones skippable.** prepare_form now lists every unanswered question (required and optional) and asks them one at a time with the fixed prefix line; optional ones say the student may reply "skip". Skips are tracked server-side in `form_asks` (migration `0006`): the last asked question per form, and a skip only when the student's own message for that turn is "skip" after an optional question. Required questions cannot be skipped (fixed line, then the same question again). "skip" is never filled into a form; skipped questions stay blank in the link and the card.

**Follow-up (team request): draft open-ended answers instead of asking them.** Questions are split into fact questions (asked one at a time, skip rules unchanged) and open-ended ones (paragraphs; why / motivation / cover-note titles), which the model drafts in the student's voice within the form's length. `forms/draft.ts` checks each draft in code: first person, length, and every number, link, email, capitalised name and experience claim must appear in confirmed facts, the student's messages, the form, or the tracker row / job page read that turn. Facts and drafts are then shown together with "Reply OK to build the link, or tell me what to change."; the reviewed set is stored encrypted (`form_reviews`, migration `0007`) and OK builds from exactly that set. While building the tests I found and fixed a bug: a single "skip" could skip a second question when prepare_form ran twice in one turn; a skip now applies only to the newest asked question.

## 2026-11-30 — Phase 5: deadlines and reminders

**Tool:** Claude Code (coding agent in the terminal), model Claude Opus 5.5.

**Prompt (summary):** The team wrote the "Saathi Phase 5 build prompt". It asked for deadlines found in the tracker sheet and in what the student says, reminders sent proactively before each deadline (1 day and 2 hours; manual reminders also at the time), one "yes remind me" confirmation validated by the server, list / cancel / stop / start, quiet hours, the 24-hour WhatsApp window with an optional template, a scheduler that queues through the outbox with exactly-once-ish guarantees, migration, tests and simulator support. Constraints: Claude only, no live calls, no new dependencies (no cron library), timebox 00:30 IST.

**What the assistant generated:**
- `server/src/reminders/{parseDates,extract,schedule,scheduler,copy}.ts`, `server/src/tools/reminders.ts`
- edits to `db/{store,memory,supabase}.ts`, `sheets/client.ts` (typed-value read, sheet time zone), `env.ts`, `app.ts`, `index.ts`, `agent/systemPrompt.ts`, `agent/providers/stub.ts`
- `supabase/migrations/0008_reminders.sql` and the 0008 checks in `check-db.ts`
- `test/reminders.test.ts`, the fake Sheets API's serial-date and time-zone support, simulator `--advance` and `--quiet-hours`

Before writing the template path I read Meta's template, messages-reference, service-window, pricing and template-category pages (URLs in README Declarations).

**What humans changed:** the team wrote the spec and its decisions: reminders need no card (they only message the student), the server validates "yes remind me" against its own scan, queue through the outbox only, never fake the window, quiet hours, the fixed copy. Team edits after generation: _(fill in)_

**Decisions made while building:**
- **Migration number 0008.** 0007 was taken by `form_reviews` (the draft-review follow-up built just before this phase).
- **Plain unique constraint instead of a partial unique index** on `(student_id, source, source_ref, due_at)`: PostgREST cannot upsert against a partial index, and NULLs are distinct, so manual reminders (no `source_ref`) still never collide.
- **`retry_at` and `reason` columns on `reminder_sends`** (not in the spec): backoff needs its own time so the stale check can keep using `send_at`, and skips need a recorded reason.
- **The reminder line says the real time left** ("in 7 hours"), computed when it is sent, so a send moved by quiet hours never claims "in 2 hours". On-time sends still read "in 1 day", "in 2 hours", "now". Two sends moved into the same minute become one.
- **The template uses the existing `sendTemplate`** (language `en`); the approved template's language must match.
- **Tracker reminders, manual reminders and the skip reasons** are all deterministic; the model can only narrow the scanned set, never add a date.

## 2026-11-30 — Phase 6: Gmail drafts

**Tool:** Claude Code (coding agent in the terminal), model Claude Opus 5.5.

**Prompt (summary):** The team wrote the "Saathi Phase 6 build prompt" (v1, then a revised version). It asked for Gmail draft creation only: a draft written into the student's own Gmail behind the approval card, never sent and never reading the inbox; strict recipient rules (only an address the student typed or the tracker row's, labelled); the Phase 4 grounding check reused for the email text; dates from the Phase 5 parsers in IST; an allowlisted Gmail client (drafts.create and drafts.get only) with exactly-once creation; incremental consent for `gmail.compose` storing only what Google granted; migration, tests and simulator support. Constraints: Claude only, no live calls, no new dependencies, no migrations or check:db against the shared dev database, start only after the Phase 5 phone tests passed (the owner confirmed they had), timebox 00:30 IST.

**What the assistant generated:**
- `server/src/gmail/{client,mime,draftText,links,copy}.ts`, `server/src/tools/gmailDrafts.ts`, `server/src/agent/providers/stubGmail.ts`
- edits to `forms/draft.ts` (the grounding check extracted as `inventedIn()` so both jobs share it), `oauth/google.ts` and `oauth/routes.ts` (scope constant, granted-scope storage, keep the old refresh token, re-ask when Gmail was unticked), `approvals/card.ts`, `agent/{systemPrompt}.ts`, `agent/providers/stub.ts`, `db/{store,memory,supabase}.ts`, `env.ts`, `app.ts`
- `supabase/migrations/0009_email_drafts.sql` and the 0009 checks in `check-db.ts` (written, not run)
- `scripts/fake-gmail.ts`, simulator flags, `test/gmail.test.ts`, a snapshot for the enabled tools

Before writing the client I read the Gmail drafts.create / drafts.get / Draft / Message references, the drafts guide, the Gmail scopes page and the OAuth web-server page (URLs in README Declarations).

**What humans changed:** the team wrote the spec and its decisions: drafts only, the card before every draft, the recipient rules, the no-unique-content-index rule, needs_check over any second create, the fixed copy, the revised body length (40-200 words). Team edits after generation: _(fill in)_

**Decisions made while building:**
- **The approval is the stored reviewed set.** The card's canonical payload holds To, its source, Subject and the whole body, hash-checked; on Yes the commit tool runs from exactly that payload, so no separate review table was added. `prepare_email_draft` makes the card itself (like `prepare_form`); `create_email_draft` is the internal commit tool (not callable by the model, not requestable), and is `resumable` like `submit_form`.
- **No new approval kind.** Draft cards are `kind = 'action'` with tool `create_email_draft`; a new kind would have needed a change to the approvals check constraint in an earlier migration.
- **Card length.** The card must show the whole body within WhatsApp's 1,024-character limit, so a body that would be cut is refused ("shorten the body"); in practice that is about 120 words, below the spec's 200-word ceiling.
- **The reply is not keyed `gmail_draft_reply:<approval id>`.** The confirmation already goes through the outbox as the decision job's reply, unique on (job_id, chunk_index), and a second tap on the same card is refused by decide_approval; a test shows a retried decision job sends the confirmation once. Adding the key would have needed a change to how the worker queues replies.
- **Drafts off** registers only a `prepare_email_draft` stub that answers "Gmail drafts aren't turned on yet."; the create tool does not exist at all, and Google is not asked for the compose scope.
- **Phase 2 change:** connecting no longer fails when the student unticks a scope; only the identity scopes are required, and the granted list is stored as Google returned it.

## Follow-up: connect-link cap setting and a voice line (2026-11-30)

The team asked for two changes. First, the daily connect-link cap is now the `CONNECT_LINKS_PER_DAY` setting (default 3). It was hard-coded in two places: "connect google" and the Gmail consent line. Both now read it from the Google config and still share one counter. Second, the Voice section gained one line: "Never comment on the time of day, sleep, or the hackathon unless the student brings it up." It stops the model riffing on the clock ("it's past 11 PM, go sleep"). Tests cover the default, the override, a refused third link from either tool, and the new prompt line.

## 2026-12-01 — Phase 7: images, job search, Google Calendar, voice notes

**Tool:** Claude Code (coding agent in the terminal), model Claude Opus 5.5.

**Prompt (summary):** The team wrote the "Saathi Phase 7 build prompt". It asked for four features, each behind its own off-by-default flag, built in this order: image understanding with Claude vision; job search on top of the existing research tool, saving picks to the tracker through the existing card; Google Calendar events (add only, after a card, exactly once with a deterministic event id, optional 7-day list); voice notes through Sarvam Saaras v4, with the transcript shown first and held for a yes. Constraints: Claude only (Sarvam is the one exception, for speech to text), no live calls, no new dependencies, no storage of media, no migrations or check:db against the shared dev database, cutoffs per feature, stop at 02:00 IST.

**What the assistant generated:**
- `server/src/media/{download,sniff,copy}.ts`, `server/src/vision/describeImage.ts`
- `server/src/jobs/{jobSearch,copy}.ts`, `server/src/tools/jobSearch.ts`
- `server/src/calendar/{client,eventId,when,links,copy}.ts`, `server/src/tools/calendarEvents.ts`
- `server/src/voice/{stt,transcribe,pending}.ts`
- edits to `whatsapp/parse.ts`, `queue/worker.ts`, `agent/{loop,transcript,systemPrompt}.ts`, `agent/providers/{anthropic,stub}.ts`, `tools/registry.ts`, `approvals/card.ts`, `oauth/{google,routes}.ts`, `db/{store,memory,supabase}.ts`, `env.ts`, `redact.ts`, `copy.ts`, `app.ts`
- `supabase/migrations/0010_media_voice_calendar.sql` and its `check:db` checks (written, not run)
- `scripts/{fake-media,fake-calendar}.ts`, simulator steps, `test/{media,jobs,calendar,voice_notes}.test.ts`

Before writing the clients I read the WhatsApp media and webhook references, the Claude vision page, the Calendar events insert/get/list references and auth page, Google's restricted-scope list, and the Sarvam speech-to-text reference, model page and pricing page (URLs in README Declarations).

**What humans changed:** the team wrote the spec and its decisions (Claude only, Sarvam for STT, add-only calendar with `calendar.events.owned`, the fixed copy, the cutoffs). Team edits after generation: _(fill in)_

**Decisions made while building:**
- **No new approval kind**, as in Phase 6: calendar cards are `kind = 'action'` with tool `create_calendar_event`, and the card payload is the reviewed set. The reply uses the decision job's existing per-job outbox uniqueness, not a `calendar_reply:` key.
- **Job lists are built by code.** The model's own wording is not sent with a list at all, which is stricter than checking it; the job search query must be made of the student's own words.
- **Image turns** get no tools without a caption and only two with one; the loop now refuses any tool call that was not offered in that turn.
- **Voice holds are enforced in the dispatcher**: a `fromVoice` turn may run read-level tools only; anything else returns `voice_needs_confirm` and the worker shows the confirm line. A confirmed yes stores the transcript as that message's body, so a retried job never mistakes it for a card approval.
- **Connect link scopes:** as in Phase 6, the link asks for every configured scope at once (with `include_granted_scopes=true` and `prompt=consent`), which is also the combined 09:00 re-consent.
- **Calendar events from a tracker row** (`source_row`) were not built: the tracker's formatted dates would not round-trip through the parser safely. Events come from the student's words or the image extract.

## 2026-12-01 — Phase 8: send email, inbox read, follow-up proposals (branch `phase8-email`)

**Tool:** Claude Code (coding agent in the terminal), model Claude Opus 5.5.

**Prompt (summary):** The team wrote the "Saathi Phase 8 build prompt". The demo build on `main` is frozen, so all work went on a new branch `phase8-email` cut from `b8a8f42`, never pushed to `main` and never deployed. It asked for three features, each behind its own off-by-default flag, in this order: (a) send email only through a card, exactly once, with a doubtful send never retried; (b) inbox read, at most 5 listed and one opened at a time, all content untrusted, with a `fromInbox` taint like `fromVoice`; (c) follow-up proposals after N days with no reply, never sent without a Yes. Constraints: Claude only, no live calls, no new dependencies, no storage of email bodies, no migrations or check:db against the shared dev database, a strict Gmail allowlist, and nothing an email says may choose a recipient, trigger a tool or touch a card.

**What the assistant generated:**
- `server/src/gmail/{send,inbox,exfil,followups}.ts`, `server/src/tools/{gmailSend,gmailInbox}.ts`
- edits to `gmail/{client,copy,links}.ts`, `tools/{registry,gmailDrafts}.ts`, `agent/{loop,systemPrompt}.ts`, `agent/providers/{stub,stubGmail}.ts`, `approvals/card.ts`, `oauth/{google,routes}.ts`, `queue/worker.ts`, `db/{store,memory,supabase}.ts`, `env.ts`, `app.ts`, `index.ts`
- `supabase/migrations/0012_email_sends.sql` (the brief said 0011; 0011 was already taken by the calendar check fix) and its `check:db` checks, written but not run
- `scripts/{fake-gmail,simulate,sim-lib}.ts` (drafts.send, messages.list/get, a MOCK inbox of six emails), `test/{gmail_send,gmail_inbox,followups}.test.ts`, `test/gmail_helpers.ts`; the Phase 6 allowlist tests were updated to the new allowlist

Before writing the client I read the Gmail references for `users.drafts.send`, `users.messages.list`, `users.messages.get`, the Message / MessagePart resources, the Format enum, the filtering guide and the scopes page, plus Gmail's search-operator help page (URLs and scope classes in README Declarations).

**What humans changed:** the team wrote the spec and its decisions (card-only sends, never retry a doubtful send, compose not gmail.send, readonly only with the inbox flag, the fixed copy, the branch rule). Team edits after generation: _(fill in)_

**Decisions made while building:**
- **Forward-only states in two places.** The memory and Supabase stores only move an `email_sends` row from the states the spec allows, and 0012 adds a trigger that raises on any other change (nothing returns to `drafting`, `unknown` is final). `markSending` is atomic and needs a saved draft id; `sendDraft` is called in exactly one place, right after it succeeds (a test checks the source).
- **The cap is checked twice:** before the card (no card over the cap) and again at Yes, after the row is begun, so two racing cards cannot both pass.
- **A stale `drafting` row** (a crash before the send call, older than 2 minutes) becomes `failed_before_send`: `sendDraft` was never called for it.
- **"send draft N"** numbers Saathi's created drafts newest first, and always shows the "I'll send the version you approved here …" line, because a body edited in Gmail cannot be detected with the metadata-only read the allowlist allows.
- **The taint covers fetching too.** In a tainted turn every non-read tool refuses, and so do the read tools that go out to an address the model picks (`web_search`, `fetch_page`, `search_jobs`, `scan_form`), so a link in an email is never fetched. The whole tool batch is tainted when any call in it reads the inbox.
- **Exfiltration check without storing bodies:** `inbox_results` keeps keyed hashes of 30-character windows of what was shown or read, and outgoing bodies (sends and Phase 6 drafts) are checked against them. Codes: a 4-8 digit run must appear in the student's own material (profile, messages, tracker row, the original email).
- **Inbox reads are never replay-cached** (`noStore`): a retried job reads again instead of replaying a body.
- **Follow-ups outside the 24-hour window** wait for the student's next message (a new `reason` column marks them; the worker wakes them on any inbound message); with a reminder template set, one nudge is sent first. The reply check uses `after:<epoch seconds>`, which the filtering guide documents.
- **The scheduler respects the reminder opt-out** (a skip) as well as its own `stop follow-ups` opt-out (`students.followups_opt_out`).
