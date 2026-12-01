# Saathi

A personal agent for students, run from one WhatsApp chat. Over time it will handle named student-admin jobs (research, Sheets, Forms, Gmail, placement applications). It will ask for approval before every outward action and send back proof.

**This repo covers Phase 1a (the core) and Phases 2 to 7 on `main`; Phase 8 lives on the branch `phase8-email` until after judging.**
- **Phase 1a:** the webhook, a durable queue, the worker, the tool-calling loop, the outbox sender, signup with one-time access codes, the approval schema and the fail-closed commit guard.
- **Phase 2:** WhatsApp **approval cards** (Yes / Edit / No), a **confirmed-facts profile**, and a **Google connect** page.
- **Phase 3:** the first two real jobs. **Research with sources** (Job 2) and **Google Sheets read and update** (Job 4), with every sheet write behind an approval card and verified by reading it back.
- **Phase 4:** **read receipts and a typing indicator** on every accepted message, and **Google Forms fill** (Job 5). Saathi scans a form, fills it only from confirmed facts or the student's own words, asks for anything missing, and hands the student a **prefilled link** to submit. When the student says "done", it checks the form's response sheet. **Direct submit** (one approval card, or one bundled card "submit, then mark the tracker") exists behind a flag and an allowlist of form ids, and is **off by default**.

- **Phase 5:** **deadlines and reminders**. Saathi finds deadlines in the tracker sheet and in what the student tells it, and messages the student before each one without being asked ("Reminder: Acme form is due …").

- **Phase 6:** **Gmail drafts**. Saathi writes an application or recruiter email into the student's own Gmail **Drafts** behind an approval card and hands back a link. Off unless `GMAIL_DRAFTS_ENABLED=true`. With the Phase 8 flags off (the default) it never sends and never reads the inbox.

- **LPU Live (read only, through Pomerado):** "any new notices?" or "CA2 dates?" reads the student's LPU Live course groups through Pomerado's REST API, shows recent staff posts, and offers grounded deadlines on an "Add these to your tracker?" card (nothing is added without a Yes). Owner only (`OWNER_PHONE`) until `LPU_LIVE_ENABLED_FOR_ALL=true`; see **LPU Live** below.
- **Phase 8 (branch `phase8-email`, every flag off by default):** **send email** only after a Yes on a send card, exactly once, and a doubtful send is never retried (`GMAIL_SEND_ENABLED`); **inbox read**, at most 5 listed and one opened at a time, all of it treated as untrusted (`GMAIL_INBOX_ENABLED`); **follow-up proposals** when a sent email gets no reply (`FOLLOWUPS_ENABLED`): Saathi asks, and the follow-up itself needs its own card and Yes.

Placement matching, replies into threads, Cc/Bcc and attachments are not built (deferred).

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

Approval card path (no model involved after the card is created):

```
model calls request_approval / propose_fact / forget_fact / disconnect_google  (draft tools; commit tools are never offered to the model)
   └─▶ server builds canonical_payload {tool, action, target, payload}, hash = sha256(canonicalJson) ─▶ approvals (pending)
   └─▶ loop stops; the card is rendered by code FROM canonical_payload ─▶ outbox (interactive: [Yes] [Edit] [No])
student taps a button (or types yes / edit / no when exactly one card is open)
   └─▶ worker, before any model call: load approval by id AND student ─▶ recompute hash (must match stored hash and button)
   └─▶ decide_approval (atomic, retry-safe)
         yes  ─▶ dispatcher runs canonical_payload through the commit guard (consume_approval) ─▶ "Done. <proof>"
         no   ─▶ "Okay, I won't do that."
         edit ─▶ "What should I change?" ─▶ next text (30 min window) ─▶ model proposes a NEW card (supersedes the old one)
```

Google connect path (all secrets and token handling in the server; `/web` only renders pages):

```
"connect google" ─▶ connect_google tool ─▶ single-use link  https://…/connect?t=<random 32 bytes, stored hashed, 15 min>
/connect (web) ─▶ button ─▶ /api/oauth/google/start (server: redeem link, state + PKCE verifier stored hashed/encrypted) ─▶ Google
Google ─▶ /api/oauth/google/callback (server: redeem state, exchange code with verifier, check id_token + scopes,
          store tokens AES-256-GCM encrypted, bound to the student) ─▶ /connect/done ─▶ WhatsApp "Google is connected."
```

Research path (Job 2; free search, no API key):

```
"research: …" ─▶ URL already in the message or a sheet row? ─▶ fetch_page it      (search is skipped: the demo never depends on it)
              └▶ otherwise web_search (DuckDuckGo HTML) ─▶ fetch_page the 2-4 best results
fetch_page: http/https only ─▶ literal-IP and name rules ─▶ custom DNS lookup (every resolved address checked, only vetted
            addresses reach the socket) ─▶ ≤3 redirects, each re-checked ─▶ text/html or text/plain ─▶ ≤200 KB read ─▶ text
model answers from <page_content> (untrusted data) ─▶ code-side sources check: only URLs fetched this turn survive under
"Sources:"; nothing left ─▶ "I couldn't find a reliable source for that."
```

Sheets path (Job 4):

```
"this is my internship tracker: <link>" ─▶ remember_sheet (alias ─▶ spreadsheet id + title in student_sheets)
"what's on my internship sheet?"        ─▶ read_sheet ─▶ rows labelled with sheet row numbers in <sheet_data> (untrusted)
"add Acme, SDE intern, applied"         ─▶ read_sheet (gives spreadsheetId + sheet) ─▶ request_approval(append_sheet_row,
                                            payload {spreadsheetId, sheet, values})  — never an alias or URL in the payload
   prepare: formula-looking text gets a leading ' (literal), the id must be remembered or sent by the student, daily cap
   ─▶ card shows title, sheet, range and the exact values ─▶ Yes ─▶ commit guard ─▶ write ─▶ read back ─▶ fixed proof line
append has no idempotency: before writing, count the used rows; on an unknown outcome read back first (landed only if the
count grew AND the new last row matches), retry at most once, else "I'm not sure that landed. Check the sheet before I try again."
```

Forms path (Job 5; default = prefilled link, the student presses Submit):

```
"fill this: <form link>" / "fill the nimbus form" / "research row 4 and prepare the application"
   └▶ scan_form: guarded fetch of docs.google.com/forms/d/e/<publicId>/viewform (that host only; forms.gle resolved and
      re-checked; a redirect to accounts.google.com = needs sign-in) ─▶ FB_PUBLIC_LOAD_DATA_ isolated by bracket matching,
      JSON.parse (never eval) ─▶ FormSchema + fingerprint (sha256 of entry ids, types, required flags, options)
   └▶ prepare_form(answers [{entryId, value, source}]) ─▶ fresh scan ─▶ checks in code: type rules, exact options, and a
      source that is a confirmed fact with the same value or the student's own message ─▶ missing: "One thing I need for
      this form: <question>" (fixed, one at a time, for EVERY unanswered question, required and optional; optional ones add
      "(optional: reply 'skip' to leave it empty)") │ invalid: reasons back to the model │ ready:
         default ─▶ prefilled viewform link (≤2000 chars) + form_submissions 'handed_over' (answers stored AES-GCM, 7 days)
                    ─▶ "Your answers are ready. Open this, check them, and press Submit. Tell me 'done' after:"
                    "done" ─▶ verify_form_submission: a new matching row in the linked response sheet ─▶ "Got it. Response
                    row <n> …" ─▶ the model may propose the tracker update (normal Phase 3 card)
         FORMS_DIRECT_SUBMIT=true AND publicId allow-listed ─▶ approval card (every question + exact answer, bound to the
                    publicId and fingerprint), or one bundled card with the tracker update ─▶ Yes ─▶ commit guard ─▶
                    form_submissions row per approval (never twice) ─▶ re-scan (fingerprint must match) ─▶ POST formResponse
                    ─▶ confirmation page + response-sheet read-back ─▶ fixed proof line
   sign-in / file upload / unsupported required question ─▶ "I can't submit this one myself. Here's a link …" + what is left
```

Reminders path (Job 6; reminders only ever message the student themselves, so no card):

```
"check my tracker for deadlines" ─▶ scan_tracker_deadlines: remembered tracker ─▶ values read UNFORMATTED_VALUE + SERIAL_NUMBER
   (date cells are serial numbers, converted in the sheet's own time zone; only text cells go through parseDates.ts, IST)
   ─▶ list (IST, row) + "Not sure about these" + "Already passed" + the offer (once) ─▶ deadline_scans row, open 30 min
"yes remind me" (the student's own message, any case, while the offer is open) ─▶ create_reminders from the SERVER's scan
   (the model can only narrow it) ─▶ reminders + reminder_sends (1440 and 120 min before, future ones only, quiet hours)
"remind me to <x> in 2 minutes / on Dec 3 at 5 PM" ─▶ create_reminder: deterministic parse (never a guess) ─▶ lead-0 send at
   the time plus the 1-day / 2-hour sends still in the future ─▶ "Done. I'll remind you … (<IST time>)"
scheduler (every REMINDER_POLL_SECONDS, only with REMINDERS_ENABLED=true) ─▶ claim_due_reminder_sends (SKIP LOCKED; claimed
   rows older than 5 min are reclaimed) ─▶ skip if cancelled / opted out / stale (> 30 min past send_at) / daily cap ─▶ inside
   the 24-hour window: fixed text; outside: the approved template, or skip (window_closed, warn audit) ─▶ ONE outbox row with
   idempotency_key reminder:<send id> (on conflict do nothing) ─▶ the outbox worker sends it (the scheduler never sends)
```

Gmail drafts path (Job 7; create only, never send, never read):

```
"draft an email to the Acme recruiter for row 3" ─▶ prepare_email_draft: compose scope? (no ─▶ consent line + connect link)
   ─▶ daily cap ─▶ tracker row read as typed values (dates in IST: date-only when no time was given, past dates dropped)
   ─▶ To: an address the student typed, or the row's single address (labelled "from tracker row N, check it"; two in a row:
      ask which; none: ask "Who should this go to?"; "no recipient": To empty) ─▶ the model writes subject + body ─▶ code checks
      (first person, 40-200 words, subject < 90 chars with the confirmed name, no placeholder, no "attached", and every
      number / link / email / capitalised name / "I built …" claim grounded in facts, the student's messages, the row or a
      job page read this turn) ─▶ same content already drafted? "That draft already exists" ─▶ card: To, Subject, the whole
      body, "This creates a draft in your Gmail. Nothing is sent."
Yes ─▶ hash-checked ─▶ create_email_draft (commit, from the stored canonical payload only) ─▶ email_drafts row
   (idempotency_key gmail_draft:<approval id>, 2-minute lease) ─▶ POST /gmail/v1/users/me/drafts ─▶ ids stored at once
   ─▶ GET …/drafts/{id}?format=metadata (best-effort check) ─▶ "Draft is in your Gmail. Nothing was sent. Open it: <link>."
   existing created row: "already exists" (no call) · expired 'creating' lease or a reset/timeout after sending: needs_check,
   "I couldn't confirm the draft saved …" (never a second create) · Gmail error with no id: failed, nothing created
```

Phase 7 paths (each behind its own flag, all off by default):

```
image (+ caption) ─▶ IMAGE_ENABLED? (no ─▶ "Image understanding isn't turned on yet.") ─▶ daily cap ─▶ media/download.ts:
   GET graph.facebook.com/<v>/<media id> ─▶ url host must be exactly lookaside.fbsbx.com, https ─▶ GET it with the token
   (size checked against file_size and while streaming, 15 s, no redirects; an expired url re-asks once) ─▶ magic bytes:
   JPEG / PNG / still WebP only, and the declared mime must agree ─▶ Claude image block + the caption ("What is in this
   image?" if none) ─▶ reply; the last line IMAGE_EXTRACT {title,date,place} is cut off and stored encrypted for 15 min
   (image_context) ─▶ the next turn sees only that extract, labelled "from image, check it"
   no caption: no tools at all; with a caption: only create_reminder / prepare_calendar_event; any other call is refused
   bytes and base64 live in memory for this turn only (history keeps "[image sent, image/png] <caption>")

"find me SDE roles in Punjab" ─▶ search_jobs: the query must be the student's own words ─▶ the Phase 3 search (same
   provider, same research cap) ─▶ dedupe by canonical URL, max 8 ─▶ the list is built in code from the results (title,
   domain, "(job board)" for aggregators, "deadline and pay: check the posting", the link) + the fixed footer; model wording
   is never sent with it ─▶ stored in job_results for 2 h
"add 2 and 5 to my tracker" ─▶ prepare_job_rows: rows from the stored list by index, links already in the tracker skipped
   ─▶ the existing append_sheet_row card (one row) or the bundle card (2-3) ─▶ Yes ─▶ the existing Sheets write

"add Nimbus deadline to my calendar" ─▶ prepare_calendar_event: calendar scope? (no ─▶ consent line) ─▶ daily cap ─▶ time via
   the Phase 5 parser in IST (date only ─▶ all-day; past ─▶ "That date has passed…") ─▶ title/notes grounded in the
   student's messages or the image extract ─▶ same title+start already created and live? "That event already exists"
   ─▶ card: Title, Date and time (IST), Duration, Reminder, "Nobody is invited."
Yes ─▶ create_calendar_event (commit, from the stored payload) ─▶ calendar_events row with the deterministic event id
   (base32hex sha256 of the approval id) saved BEFORE the call ─▶ POST …/calendars/primary/events?sendUpdates=none
   ─▶ link saved ─▶ GET that event (check only) ─▶ "Added to your calendar. Nobody was invited. Open it: <link>. …"
   409 ─▶ GET: live = success, cancelled = "That event was deleted…" (never re-inserted) · timeout / expired lease ─▶ GET:
   200 created, 404 one re-insert with the same id, error needs_check ("I couldn't confirm the event saved…")

voice note ─▶ VOICE_ENABLED? (no ─▶ "Voice notes aren't turned on yet. Please type it.", nothing downloaded) ─▶ cap ─▶ same
   download path ─▶ Ogg/Opus only (magic bytes), length from the last Ogg page (≤ VOICE_MAX_SECONDS) ─▶ STT (Sarvam
   saaras:v4, mode codemix, language auto-detected) ─▶ empty: "I couldn't make that out…" ─▶ the transcript runs as a
   turn with fromVoice: read tools only; anything else is refused in the dispatcher and the turn is held
   ─▶ "I heard: <transcript>" + "Reply yes to use this, or type the correction." (voice_pending, encrypted, 15 min)
   "yes" right after that line ─▶ the transcript runs as the student's own text; the normal card still follows
   any other message expires the held transcript; a new voice note replaces it
```

Phase 8 paths (branch `phase8-email`; each behind its own flag, all off by default):

```
"send the Acme email" / "send draft 2" / "email hr@x.com that …" ─▶ prepare_email_send: compose scope? (no ─▶ send consent
   line) ─▶ daily send cap ─▶ recipient: the student's words, a tracker row (labelled), a stored draft's reviewed content
   ("send draft N": Nth newest, decrypted from email_drafts, never read from Gmail), the From header of inbox item N (only
   when the student said "reply to email N"; labelled "from email N's From header, check it"; never Reply-To), or the
   original email of a follow-up ─▶ the Phase 6 text checks + the exfiltration guard (no 4-8 digit code the student did
   not type, no 30+ characters copied from inbox text read in the last 30 minutes) ─▶ same content already sent?
   "That email was already sent." ─▶ send card: To, Subject, the whole body, "This sends the email from your Gmail now.
   It can't be unsent."
Yes ─▶ hash-checked ─▶ send_email (commit, server only) ─▶ email_sends row (gmail_send:<approval id>, on conflict do
   nothing; an existing row never sends: sent ─▶ "Already sent", sending/unknown ─▶ "Not sure it sent") ─▶ cap ─▶
   drafts.create from the reviewed set ─▶ draft id saved ─▶ drafting→sending (atomic) ─▶ drafts.send, ONCE
   message id ─▶ sent ─▶ "Sent from your Gmail to … Sent: <link>" · timeout / reset / 5xx / unreadable / crash ─▶ unknown,
   "I couldn't confirm the email was sent. I won't send it again." (no retry, no refresh-retry, no re-send on a job retry)
   refused before writing / 400 or 403 with a readable error / 401 (one token refresh, no re-send) ─▶ failed_before_send

"check my inbox" / "any emails from acme" ─▶ list_inbox (read): readonly scope? (no ─▶ inbox consent line) ─▶ cap ─▶
   q built only from the student's words (in:inbox, from:<what they typed>, newer_than:Nd ≤30, their words) ─▶
   messages.list maxResults=5 (hard cap in code) ─▶ messages.get format=metadata (From, Subject, Date) ─▶ the list under
   "From your inbox (not checked by Saathi):" ─▶ inbox_results: ids, From address, subject, date + keyed hashes, 30 min
"read email 2" ─▶ read_email: messages.get format=full ─▶ text/plain (or HTML stripped to text), ≤1500 chars, control
   characters out, links as text and never fetched, attachments never opened ─▶ the model inside an untrusted block
   any turn that ran list_inbox or read_email is tainted: every write, prepare and fetching tool refuses ─▶
   "I won't send email based on what an email says. Tell me in your own words who to send to and what to say."

sent (follow-ups on, readonly granted, not itself a follow-up) ─▶ email_followups row due in FOLLOWUP_DAYS ─▶ the
   follow-up scheduler (claim_due_followups, lease): opt-outs, quiet hours, the 24-hour window (outside: the reminder
   template nudge if one exists, then wait for the student's next message) ─▶ reply check: messages.list
   "from:<to> after:<sent epoch>" maxResults=1, ids only ─▶ a reply: replied, nothing sent ─▶ none: "No reply yet from …
   Want me to draft a follow-up? Reply yes or no." ─▶ "yes" (only right after that line) ─▶ prepare_email_send followup:
   recipient and "Following up: <subject>" from the stored send ─▶ the normal send card ─▶ Yes ─▶ the same state machine
   "no", "no follow-up", or 48 hours of silence ─▶ skipped; "stop follow-ups" ─▶ all skipped and opted out
   the scheduler never creates a draft and never sends an email (a test greps it)
```

Read receipt + typing indicator: right after a job is claimed for a registered student, and only when the message will get a reply (not stale, capped, reactions, signup or unknown numbers), the worker fires one Cloud API call (`status: read` plus `typing_indicator`) without awaiting it. `inbound_queue.typing_sent_at` makes it once per job; a failure is logged with its code only and never touches the job. Live sends only; off in mock mode, tests and the simulator, and with `WA_TYPING_INDICATOR=false`.

Each step can be repeated safely:
- Duplicate `wa_message_id` values collapse into one job.
- `turn_state` stores the generated reply, so a retry never runs the model or tools again.
- `tool_executions (job_id, seq)` caches tool results for replay.
- `save_note` uses the idempotency key `job_id:seq`.
- Outbox rows are unique per `(job_id, chunk_index)`.
- A send whose acceptance is unknown is marked `unknown` and is never resent automatically.
- A button press is applied once:
  - A replayed press (same `wa_message_id`) returns `replayed` from `decide_approval`, and the job continues.
  - The approved tool runs at a fixed `seq`, so a retry replays its recorded result instead of running it again.
- A form submit happens at most once per approval: `form_submissions` is unique on `approval_id`. A retried job that finds the row never POSTs again; it only reads the response sheet. Bundle steps run at their own fixed `seq` (100 + step), so a crash mid-bundle replays the finished steps and runs only the rest.
- Stored tool results keep spreadsheet and form ids intact (only known secret shapes are redacted there), so a replayed `read_sheet` points at the same sheet. Logs and `audit_log` still hide unknown long tokens, except Google sheet and form ids.

## Layout

```
server/   Fastify + TypeScript (ESM). src/{whatsapp,queue,agent,tools,db,approvals,profile,oauth,research,sheets,forms}, test/ (fixtures/forms: synthetic viewform pages), scripts/
supabase/migrations/0001_init.sql, 0002_register_with_code.sql, 0003_phase2.sql, 0004_phase3.sql, 0005_phase4.sql, 0006_form_asks.sql, 0007_form_reviews.sql, 0008_reminders.sql, 0009_email_drafts.sql, 0010_media_voice_calendar.sql, 0011_calendar_event_id_check.sql (fixes the 0010 event-id check: Postgres caps regex repeat counts at 255), 0012_email_sends.sql (Phase 8, branch `phase8-email`; written but not run)
web/      Next.js App Router: /, /log, /connect, /connect/done (no secrets, no token handling)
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

Approval cards:
- `APPROVAL_TTL_MINUTES` (default 30) is how long a card stays answerable.
- `MAX_PENDING_APPROVALS` (default 5) caps open cards per student.
- **New Google Sheet**: "make a sheet for today's class" gives a card with the title and column headers; after Yes Saathi calls `spreadsheets.create` (the existing `spreadsheets` scope) once, never retried, and replies with the link. Headers go in as plain text (`stringValue`), never formulas. The sheet is private; the student sets sharing in Google Sheets.
- **New Google Form** (`FORMS_CREATE_ENABLED`, default `true`): "make a feedback form for today's class" gives a card with the title and questions (class feedback defaults: rating 1-5, what worked, what was confusing, suggestions). After Yes, Saathi calls the Forms API: `forms.create` with `unpublished=true`, `batchUpdate` to add the questions, then `setPublishSettings` to publish (so a half-built form is never public), and replies with the edit link and the responder link. `server/src/forms/api.ts` is the only file that calls `forms.googleapis.com`, and only those three calls (a test checks the guard). The form is saved in the student's form list under its title; to let Saathi check responses, the student links a response sheet in Google Forms and sends that sheet's link. Scope `https://www.googleapis.com/auth/forms.body`, asked for incrementally: without it the student gets the one-tap connect link. **Owner, before use:** enable the Google Forms API in the Cloud project and add `forms.body` to the OAuth consent screen. With the API off the student gets "Creating Google Forms isn't available right now." Google's scope class for `forms.body` was not stated on the pages we read.
- **Wit** (`WIT_ENABLED`, default `true`): one tone block in the system prompt: dry, at most one short quip, general chat only, never at the student's expense; never in errors, approval cards, deletions, money, health, deadlines in trouble or when the student sounds stressed. Cards and error lines are fixed copy, so they never carry it. `false` removes the block and asks for plain replies.
- **Holding messages** (`HOLDING_MESSAGES_ENABLED`, default `true`): a model turn still running after `HOLDING_MESSAGE_AFTER_MS` (default 10000) gets one short line first ("Digging into this, one sec.", or a task line for LPU Live, email, sheets/Drive or search, never the same line twice in a row for a student), and one "Still working, this one is slow." at `HOLDING_SLOW_AFTER_MS` (default 45000). A fast turn gets only the answer. The lines are queued for the same job just before the answer's chunks, so the answer always comes after them and a retried job never sends them twice; they never enter history, the replay cache or the model's input. Voice notes, card buttons and typed yes/no are not wrapped. A failure after a holding line still sends the usual error line.

Google connect is optional. It stays off, with a log line, unless `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set. When it is on:
- `GOOGLE_REDIRECT_URI` and `PUBLIC_BASE_URL` are needed.
- `TOKEN_ENC_KEY` must decode to exactly 32 bytes: `openssl rand -base64 32`. Never put it in chat or git.
- `GOOGLE_SCOPES` defaults to `openid email profile https://www.googleapis.com/auth/spreadsheets` (Phase 3 adds Sheets).
- `CONNECT_LINK_TTL_MINUTES` defaults to 15.
- `CONNECT_LINKS_PER_DAY` defaults to 3: connect links per student per IST day, shared by "connect google" and the Gmail consent line.

When Google is off, its tools (including the Sheets tools) answer "not configured" without any network call, and `/api/oauth/*` returns 404.

Research and Sheets settings (Phase 3). All are optional; the defaults are:

| Variable | Default | Meaning |
|---|---|---|
| `SEARCH_PROVIDER` | `duckduckgo` | The only provider in this phase |
| `SEARCH_BASE_URL` | `https://html.duckduckgo.com/html/` | Search endpoint |
| `SEARCH_TIMEOUT_MS` / `SEARCH_MAX_RESULTS` | 10000 / 8 | |
| `FETCH_TIMEOUT_MS` / `FETCH_MAX_BYTES` / `FETCH_MAX_REDIRECTS` | 15000 / 204800 / 3 | One deadline for all hops; body read stops at the byte cap |
| `RESEARCH_DAILY_CAP` | 20 | Searches per student per day; page fetches get 4× this |
| `SHEETS_READ_MAX_ROWS` / `SHEETS_READ_MAX_CHARS` | 200 / 6000 | What `read_sheet` returns to the model, cut at a row boundary |
| `SHEETS_WRITE_DAILY_CAP` | 20 | Sheet write cards per student per day (counted when the card is created) |
| `GOOGLE_SHEETS_BASE_URL` | `https://sheets.googleapis.com` | Overridden only by tests and the simulator (fake Sheets API) |

**Search caveat.** The DuckDuckGo HTML endpoint is free and keyless but unofficial and rate-limited, and it often challenges or blocks datacenter IPs such as the Oracle VPS (an HTTP 202 or a bot-check page). Saathi treats that as "search unavailable", never as zero results and never as a crash. The demo path does not depend on search: when the student's message or a sheet row has a link, Saathi fetches that link directly. The provider is selected by config so a keyed provider can be swapped in later (not in this phase).

**Sheets quotas** (developers.google.com/workspace/sheets/api/limits, checked 2026-11-30): 300 read and 300 write requests per minute per project, 60 per minute per user per project. Over the limit Google returns 429. The client retries 429 and 5xx with 1 s / 4 s backoff (honouring `retry-after`), at most twice, and never blind-retries an append.

**Sheets scope.** `https://www.googleapis.com/auth/spreadsheets` is a **sensitive** (not restricted) scope (developers.google.com/workspace/sheets/api/scopes). It grants read and write access to **all** of the student's spreadsheets. The narrower `drive.file` scope needs Google's file-picker flow and is deferred. A stored grant without the scope makes every Sheets tool answer: "I need new Google permission for Sheets. Say 'connect google' and we'll set it up again." No API call is made.

Forms and typing settings (Phase 4). All optional:

| Variable | Default | Meaning |
|---|---|---|
| `FORMS_SUBMIT_TIMEOUT_MS` | 15000 | Timeout for the one `formResponse` POST |
| `FORMS_VERIFY_POLL_MS` | 12000 | How long to poll the response sheet after a submit (every 2 s) |
| `FORMS_SUBMIT_DAILY_CAP` | 15 | Submit cards per student per day (counted when the card is created) |
| `FORMS_MAX_QUESTIONS` | 40 | Larger forms (or >60 options in a question) get the prefilled-link hand-over |
| `GOOGLE_FORMS_BASE_URL` | `https://docs.google.com` | Overridden only by tests and the simulator; must be the default in production (boot check) |
| `FORMS_DIRECT_SUBMIT` | `false` | Direct submit master switch |
| `FORMS_DIRECT_SUBMIT_ALLOWLIST` | (empty) | Comma-separated form public ids that may be submitted directly |
| `WA_TYPING_INDICATOR` | `true` | Read receipt + typing indicator (live sends only) |
| `WA_TYPING_TIMEOUT_MS` | 3000 | Timeout for that call |

**The `formResponse` route is unofficial.** Google documents no API for submitting a form as a respondent; Saathi posts to the same `…/formResponse` URL a browser uses. The page structure it reads (`FB_PUBLIC_LOAD_DATA_`) is undocumented too. Assumptions, all from the synthetic fixtures in `server/test/fixtures/forms/` and listed in `server/src/forms/schema.ts` and `fill.ts`: the item layout and type codes, `data[1][10][6] >= 2` meaning "collects email", option `[4] === 1` marking "Other", `entry.<id>=__other_option__` plus `entry.<id>.other_option_response`, dates as `_year/_month/_day`, times as `_hour/_minute`, and the hidden `fvv`, `fbzx`, `partialResponse`, `pageHistory` fields. Any of this can break when Google changes its page. Forms that need sign-in, limit one response per account, ask for a file upload or use grids cannot be submitted this way: Saathi sends the prefilled link and says what is left. The form owner's settings (closed form, response validation) can also refuse a submit; that is reported as a failure, never retried. **Before direct submit is used on a real form, run the live scan-only check** (below) against it and save the page as an extra fixture.

**No resubmit, ever.** A form POST has no idempotency key, and a duplicate application is worse than an uncertain one. The only automatic repeat is the read-back of the response sheet. A timeout with no matching new row ends as "I'm not sure that went through. Check the form's responses before I try again." plus a warn audit row.

**Bundles.** One card can carry 2-3 commit steps from an allowlist (`submit_form`, `update_sheet_range`, `append_sheet_row`), each checked by its own tool's rules when the card is made; the hash covers all of them. One Yes runs them in order and stops at the first failure or uncertain step (an unproven submit is never recorded as "Applied"). A bundle that does not fit the WhatsApp body limit is refused and the submit gets its own card. Known limit: a crash in the middle of an `append_sheet_row` step can append twice on resume (submit and update steps are safe).

**Fact questions are asked; open-ended ones are drafted.** Questions split into two kinds. *Fact* questions (names, numbers, links, ids, choices, dates) are asked one at a time as below. *Open-ended* ones (paragraph questions, and short ones titled like "why…", motivation, cover note, "describe…") are never asked: the model drafts them in the student's voice, 2-3 sentences or the length the form's help text asks ("2-3 lines", "100 words", "max 500 characters"). Every draft is checked in code before the student sees it (`forms/draft.ts`): first person, within the length, and every number, link, email, capitalised name and "I built / worked / interned …" claim must appear in the confirmed facts, the student's own messages, the form, or the tracker row and job page read in that turn; anything else is refused by name and the model must leave it out or ask the student. Once every fact answer is in, the facts and drafts are shown together: "Here's what I'll put in the form:" … "Reply OK to build the link, or tell me what to change." The reviewed set is stored (`form_reviews`, migration `0007`, answers AES-GCM encrypted) and "OK" builds the link (or the card) from exactly that set, so nothing can change between review and link. Any other reply is an edit: the model redrafts and the review is shown again. Known limit: the grounding check is lexical, so an invention written entirely in plain lowercase words without a claim verb can pass.

Reminder settings (Phase 5). All optional:

| Variable | Default | Meaning |
|---|---|---|
| `REMINDERS_ENABLED` | `false` | Starts the scheduler inside the `saathi` process (owner turns it on) |
| `REMINDER_POLL_SECONDS` | 30 | How often due sends are claimed |
| `REMINDER_LEADS_MIN` | `1440,120` | Minutes before each deadline (manual reminders also get a send at the time) |
| `REMINDER_QUIET_HOURS` | `23-07` | IST quiet window; `off` disables it. **Test tonight with `off`; set `23-07` before the demo** |
| `REMINDER_DAILY_SEND_CAP` | 20 | Reminder messages per student per day |
| `REMINDERS_PER_STUDENT_MAX` | 30 | Active reminders per student |
| `REMINDER_TEMPLATE_NAME` | (empty) | Approved Meta template for sends outside the 24-hour window; empty = those sends are skipped |

Gmail draft settings (Phase 6): `GMAIL_DRAFTS_ENABLED` (default `false`; when true the connect link also asks for `gmail.compose`) and `GMAIL_DRAFTS_PER_STUDENT_DAILY_MAX` (default 10 drafts per student per IST day).

**What `gmail.compose` allows, honestly.** Google describes it as "Manage drafts and send emails" and lists it as a **restricted** scope (developers.google.com/workspace/gmail/api/auth/scopes). The scope itself would let an app send. With `GMAIL_SEND_ENABLED=false` (the default) Saathi is draft-only; with it on, Saathi sends **only after a Yes on a send card**. In both cases the limit is the code, not the scope: `server/src/gmail/client.ts` is the only file that calls `gmail.googleapis.com`, and its guard allows exactly `POST …/drafts`, `GET …/drafts/{id}?format=metadata`, `POST …/drafts/send` and, only with `GMAIL_INBOX_ENABLED`, `GET …/messages?q=&maxResults≤5` and `GET …/messages/{id}?format=metadata|full`; anything else (`messages/send`, `modify`, `trash`, `threads`, `labels`, `attachments`, `history`, `settings`, `watch`, profile, upload, `format=raw`) throws before any network call, and a test greps the source. Saathi never asks for `gmail.modify`, `gmail.send`, `gmail.metadata` or `mail.google.com`; `gmail.readonly` is asked for only when `GMAIL_INBOX_ENABLED=true` (and never through `GOOGLE_SCOPES`, which the env check refuses). **Restricted scope, Testing mode, verification needed before launch:** for the demo the app stays in Testing with the demo accounts as test users (they see an "unverified app" warning; refresh tokens expire after 7 days). A public launch would need restricted-scope verification and possibly a security assessment.

**Granular consent.** The student can untick any scope on Google's screen. Saathi stores exactly the `scope` field of Google's token response (never what it asked for), so unticking Gmail leaves drafts off and Saathi asks again; unticking Sheets leaves Sheets off (Saathi asks to reconnect). Only the identity scopes are required to connect. A new refresh token replaces the old one; when Google sends none, the old one is kept.

**Grounding is lexical.** The no-invented-facts check (shared by form drafts and email drafts) matches words and numbers, not meaning: a made-up claim written entirely in plain lowercase words with no "I built / worked / interned …" verb can pass. The card shows the whole body so the student is the last check.

**Draft links are unverified.** `https://mail.google.com/mail/u/?authuser=<email>#drafts?compose=<message id>` is not documented by Google; on a phone it may open the Gmail app's inbox, so the reply always names the subject. Without a stored account email the links use `/u/0/`.

Phase 8 settings (branch `phase8-email`; every flag off by default):

| Variable | Default | Meaning |
|---|---|---|
| `GMAIL_SEND_ENABLED` | `false` | Send cards and `drafts.send`. Needs `GMAIL_DRAFTS_ENABLED=true` (every send goes through a draft), or the server refuses to boot |
| `GMAIL_SENDS_PER_STUDENT_DAILY_MAX` | 5 | Sends per student per IST day (every state except `failed_before_send`), checked before drafting and again at Yes |
| `GMAIL_INBOX_ENABLED` | `false` | `list_inbox` and `read_email`; the connect link also asks for `gmail.readonly` (restricted) |
| `GMAIL_INBOX_READS_PER_STUDENT_DAILY_MAX` | 30 | Inbox tool calls per student per IST day |
| `FOLLOWUPS_ENABLED` | `false` | Follow-up proposals. Needs `GMAIL_SEND_ENABLED` and `GMAIL_INBOX_ENABLED` (the reply check reads the inbox) |
| `FOLLOWUP_DAYS` | 5 | Days after a send before the reply check |
| `FOLLOWUP_PROPOSALS_PER_STUDENT_DAILY_MAX` | 3 | Proposals per student per IST day (the follow-up send counts against the send cap) |
| `FOLLOWUP_DAYS_TEST_MINUTES` | (empty) | Phone tests only: minutes instead of days; the server logs a warning at startup when set |

**What a send can and cannot do.** One recipient, plain text, no Cc, no Bcc, no attachments, no reply into a thread (a reply is a new email). The card is rendered from the stored payload; the email is built from that same payload, so it is byte for byte what the card showed. A doubtful send (a timeout, a dropped connection, a 5xx, a crash mid-send) is `unknown` and is never sent again by anything: not a retry, not a resumed job, not the model. The student checks their Sent folder (the link is the same unverified `mail.google.com` pattern as the Drafts link). With the inbox on, a sent draft disappearing from Drafts adds "It looks like it went out", but the row stays `unknown` without Gmail's message id. Grounding is still lexical (the Phase 6 check), and inbox text is never a grounding source.

**Inbox content is untrusted.** Anyone can email the student, so everything from an email is data from a stranger: capped (subject 150, name 80, address 254, snippet 100, body 1500), stripped of control and bidi characters, shown under "From your inbox (not checked by Saathi):", and given to the model inside a block marked untrusted. A turn that read the inbox cannot write, prepare a card, or fetch anything (`fromInbox`, enforced in the dispatcher, like `fromVoice`). Bodies are not stored in any table or in the replay cache; `inbox_results` keeps ids, the From address, subject and date for 30 minutes (encrypted) plus keyed hashes of 30-character windows for the exfiltration check. What Saathi shows the student goes through the outbox and message history like every other reply.

Phase 7 settings (all optional, every feature off by default; turning one on is a VPS `.env` change plus a pm2 restart):

| Variable | Default | Meaning |
|---|---|---|
| `IMAGE_ENABLED` | `false` | Claude vision on photos and screenshots |
| `IMAGE_MAX_BYTES` | 4000000 | Max image size (WhatsApp's own cap is 5 MB; Claude's API cap is 10 MB base64) |
| `IMAGE_PER_STUDENT_DAILY_MAX` | 20 | Images per student per IST day |
| `JOBSEARCH_ENABLED` | `false` | `search_jobs` and `prepare_job_rows` |
| `JOBSEARCH_PER_STUDENT_DAILY_MAX` | 15 | Job searches per student per IST day (each also counts against `RESEARCH_DAILY_CAP`) |
| `CALENDAR_ENABLED` | `false` | Calendar event cards; the connect link also asks for `calendar.events.owned` |
| `CALENDAR_LIST_ENABLED` | `false` | `list_upcoming_events` (next 7 days, max 10, titles and times) |
| `CALENDAR_EVENTS_PER_STUDENT_DAILY_MAX` | 10 | Events per student per IST day (checked before the card) |
| `VOICE_ENABLED` | `false` | Voice notes; needs `VOICE_PROVIDER`, `SARVAM_API_KEY` (sarvam) and `TOKEN_ENC_KEY`, or the server refuses to boot |
| `VOICE_PROVIDER` | `sarvam` | `sarvam` or `fake` (`fake` is refused in production) |
| `SARVAM_API_KEY` | (empty) | VPS `.env` only; scrubbed from logs |
| `SARVAM_MODE` | `codemix` | `codemix`, `transcribe` or `translit` (never `translate`) |
| `VOICE_MAX_SECONDS` / `VOICE_MAX_BYTES` | 30 / 2000000 | Sarvam's REST endpoint takes at most 30 s |
| `VOICE_PER_STUDENT_DAILY_MAX` | 20 | Voice notes per student per IST day |

**Media is never stored.** Image and audio bytes stay in memory for one turn: not on disk, not in the database, logs, the `tool_executions` cache or the conversation history. `media_audit` keeps kind, detected type, size and outcome only (no media id, no content hash). The only things kept from media are the 15-minute encrypted image extract (title, date, place text, ≤200 characters each) and the 15-minute encrypted pending transcript.

**What `calendar.events.owned` allows, honestly.** Google's description: "See, create, change, and delete events on Google calendars you own" (developers.google.com/workspace/calendar/api/auth). It is narrower than `calendar.events` ("View and edit events on all your calendars") and is accepted by `events.insert`, `events.get` and `events.list`. **The scope that allows creating events also allows reading, changing and deleting them**: Saathi adds events, lists only titles and times, and deletes **only events it created itself** (a `calendar_events` row of that student, matched by Google event id, checked when the card is made and again before the call), only after a Yes on a delete card; it never edits or moves an event, because of the code. An event Saathi did not add is never deleted: Saathi says so and links to it. `server/src/calendar/client.ts` is the only file that talks to the Calendar API; its guard allows exactly `POST /calendar/v3/calendars/primary/events?sendUpdates=none`, `GET …/primary/events/{id}`, `DELETE …/primary/events/{id}?sendUpdates=none` and (with `CALENDAR_LIST_ENABLED`) one `GET …/primary/events` with a fixed `fields` mask; anything else throws, and a test greps the source. The request body is built key by key, so attendees, conference data and guest flags can never be sent. Saathi never asks for `calendar`, `calendar.readonly`, `calendar.events`, `calendar.settings.readonly` or `calendar.acls`. **Scope class:** Calendar scopes are not on Google's restricted list (support.google.com/cloud/answer/13464325 lists Gmail, Drive, Fit, Chat, Data Portability, Photos Ambient and Health). Whether `calendar.events.owned` is marked sensitive is not stated on any public page we read; the Cloud Console shows the class when the scope is added (support.google.com/cloud/answer/13463073). Owner: check it there and note it here. Either way the app stays in Testing for the demo.

**Job search limits.** Job search is only as good as the Phase 3 search: DuckDuckGo's HTML endpoint can be rate-limited or blocked from a datacenter IP. Test one live research query from the VPS before turning it on; if it fails, leave job search off (no other provider is added). The list is built from search results only, so every link is one the search returned; Saathi does not rank by fit, claim eligibility, or state a deadline or pay (each line says "check the posting"). Job boards and login-walled sites (LinkedIn, Naukri, Indeed and similar) are marked "(job board)". The tracker row gets the listing title, link and domain; the company column stays empty rather than guessed.

**Calendar grounding is lexical.** The title and notes check (the shared `inventedIn` check) matches words and numbers, not meaning.

**Voice: provider, cost, limits.** Sarvam Saaras v4 over REST (`POST https://api.sarvam.ai/speech-to-text`, header `api-subscription-key`, multipart `file`, `model=saaras:v4`, `mode=codemix`, no `language_code` so Hindi, English and Hinglish are auto-detected, `keyterms` from the student's confirmed profile values only). Docs: docs.sarvam.ai/api-reference-docs/speech-to-text/transcribe, docs.sarvam.ai/api/api-guides-tutorials/models/saaras, docs.sarvam.ai/llms.txt. OGG and OPUS are listed among the accepted formats; REST takes at most 30 s. Price: ₹0.49 per minute pay-as-you-go (sarvam.ai/api-pricing, read 2026-12-01). Sarvam's data-retention terms were **not checked**; the owner should read them before turning voice on. Accuracy on noisy phone audio is unproven here: the "I heard … Reply yes" step is what makes a mis-heard word safe. Test with your own Hinglish voice note before the demo. Audio is not transcoded; anything that is not Ogg/Opus is refused.

**Quiet hours.** A send inside the window moves to the window's end (07:00), never past the deadline. If the deadline itself falls before 07:00 (say 06:00), the send moves to 22:59 the evening before; if that has passed, the send is skipped (`quiet_hours`). Two sends moved to the same minute become one. The message always shows the real deadline and the real time left.

**24-hour window.** WhatsApp allows free-form messages only within 24 hours of the student's last message ("When the window closes, you can only send pre-approved template messages", developers.facebook.com/docs/whatsapp/cloud-api/guides/send-messages). Inside it Saathi sends the fixed reminder text. Outside it, with `REMINDER_TEMPLATE_NAME` set, it sends that template; without one it sends nothing, marks the send `skipped` (`window_closed`) and writes a warn audit row. It never fakes the window. The template path is **written but not run** against Meta.

**Proposed template** (submit manually in WhatsApp Manager; category **Utility**, "follow up on user actions or requests"; language English, which must match the code the sender uses, `en`). Name: `saathi_reminder`. Body:

```
Reminder from Saathi: {{1}} is due {{2}}. Reply to this message to see it.
```
Example values: `{{1}}` = "Acme application form", `{{2}}` = "Thu, 3 Dec 2026, 5:00 PM IST". Saathi sends the title (≤60 chars) and the IST time as the two body parameters.

**Every fact question is asked, one at a time.** prepare_form's missing list holds every unanswered fact question in form order, required and optional (file upload, grids and other types Saathi can't fill are never asked; the student answers them on the form). An optional question can be skipped: the server records which question it asked last for that form (`form_asks`, migration `0006`), and a skip counts only when the student's own next message is exactly "skip". The model cannot skip for them, and "skip" is never written into a form. A skipped optional question stays blank. A required question cannot be skipped: "That one is required, so it can't be skipped." followed by the same question. Skips last for that fill only (cleared when the link or card is made, and ignored after 24 h).

**Answers come only from confirmed facts or the student's own words.** Each answer carries a source: `fact:<key>` must be a confirmed profile fact with exactly that value; `student_message` must appear in one of the student's recent messages. Anything else (page text, sheet cells, tool output) is refused in code. Phase 4 adds three fact keys: `roll_number`, `twelfth_percentage`, `resume_link` (one https link).

**Live scan-only check** (owner-run; one GET, never a submit; refuses without both flags):

```bash
npm run check:form -- --live --yes-this-is-a-scan "https://docs.google.com/forms/d/e/<publicId>/viewform" [--save-fixture nimbus-live]
```

Safety switches:
- `WA_SEND_MODE=live` needs `WA_LIVE_CONFIRM=I_UNDERSTAND_THIS_SENDS_REAL_MESSAGES` and `WA_TOKEN`.
- `LLM_MODE=live` needs `LLM_LIVE_CONFIRM=I_UNDERSTAND_THIS_SPENDS_MONEY` and `ANTHROPIC_API_KEY`.
- If either confirmation is missing, the server refuses to boot. It never downgrades to mock silently.

### LPU Live

Saathi reads a student's LPU Live (lpulive.lpu.in) course groups, read-only, through **Pomerado** (`https://api.pomerado.ai/v1`, bearer `POMERADO_API_KEY`), which signs in and handles the site's checks. Saathi has no browser login of its own and never touches a CAPTCHA or Turnstile. It never posts, replies, joins, leaves or changes anything on LPU Live.

- **Gate.** `LPU_LIVE_ENABLED_FOR_ALL=false` (default): only `OWNER_PHONE` reads LPU Live, using the login already saved on the owner's Pomerado account (`POMERADO_OWNER_LOGIN_ID`, or found with `GET /v1/logins`). Every other number gets "LPU Live connect is coming soon. I'll tell you when it's ready." and Pomerado is never called for them. With `true`, any student can connect through the link flow. Missing `POMERADO_API_KEY` or `POMERADO_TOOL_LPU_GROUPS`: everyone gets "LPU Live is not available right now." and the bot keeps running.
- **Connect (students).** "connect LPU Live" → a single-use link (15 minutes) to `/connect/lpu-live`. The page swaps the token for an HttpOnly, SameSite=Strict cookie and drops it from the URL; the ID and password are typed only there (no script on the page, strict CSP, `no-store`, `no-referrer`), posted to `/api/oauth/lpu-live/connect` (under `/api/oauth/` so nginx already routes it), at most 3 tries per student per day. The sign-in takes about 1.5 minutes, so it runs in the background: the student sees "Checking LPU Live, about a minute." and the result comes on WhatsApp.
- **Credentials.** `POMERADO_LOGIN_MODE=saved` (default): the password goes to Pomerado once as a saved login (`POST /v1/logins`); Saathi stores only the login id, AES-256-GCM with `LPU_LIVE_ENC_KEY` (or `TOKEN_ENC_KEY`), AAD bound to the student. `inline`: Saathi stores the ID and password encrypted the same way and sends them with each run (`login` field, **untested against the real API**); Pomerado uses an inline login only when the site has no saved login, so Saathi refuses inline runs while any saved LPU Live login exists on the account (it would read someone else's groups). The password is never logged, never in an error, never sent to a model. The LPU ID is kept only as a peppered hash (one LPU Live account per Saathi student). **The password is processed by Pomerado**, and the page says so. The Free plan allows one saved login per site, so more students need a paid plan; a plan-limit answer gives "LPU Live is not available right now."
- **Reads.** Two owner-built Pomerado tools: `POMERADO_TOOL_LPU_GROUPS` (required; returns groups, and may include each group's messages) and `POMERADO_TOOL_LPU_MESSAGES` (optional; input `{group_id, since_days}`). The output is read loosely (`groups`/`data`/`items` arrays; `title`/`name`, `code`, `id`; messages with `text`/`message`, `sent_at`/`date`/`timestamp`, `sender`/`from`; a missing `role` counts as staff because students cannot post in University Groups). Anything else fails closed. Results are cached 5 minutes in memory only. `error=unauthorized`, any Pomerado failure, a challenge or a question from the run (it is cancelled, never answered) → "LPU Live is not available right now."; an expired student login is marked `needs_reconnect`.
- **Untrusted text.** Posts go to the student under a fixed header with links replaced by `[link]`; they never enter the conversation history (placeholder) or the replay cache, and a turn that read LPU Live is tainted like an inbox read. Deadlines come from a separate Claude call with one tool and a strict schema `{message, course, kind, title, dueDate|null, dateText, sourceMessageDate, confidence}`, then the code check: the date words must be in that post and `parseDates.ts` must read them, against the **post's** IST date, as the same day. Approved deadlines become reminders (`source = 'lpulive'`).
- **Alerts.** "alert me for new notices" with `LPU_LIVE_ALERTS_ENABLED=true`: at most one check per student every `LPU_LIVE_ALERT_POLL_MINUTES` (min 30), 3 students per tick, nothing in quiet hours (`REMINDER_QUIET_HOURS`, 23-07), `LPU_LIVE_ALERTS_PER_STUDENT_DAILY_MAX` per day, free text only inside the 24-hour window (else the reminder template or nothing), the reminder opt-out respected. The alert has a count and course codes only; the marker stored is a time and a hash.
- **Disconnect.** "disconnect LPU Live" deletes the row and the Pomerado saved login Saathi made. The owner's hand-saved login is left on Pomerado.
- **Check with the real API (owner).** Put the variables in `server/.env`, then `npm run check:lpulive`: one owner read through the real API; prints counts, field shapes and timings only.

| Variable | Default | Meaning |
|---|---|---|
| `LPU_LIVE_ENABLED_FOR_ALL` | `false` | `false`: owner only. `true`: every student can connect |
| `OWNER_PHONE` | (none) | The owner's WhatsApp number, E.164 |
| `POMERADO_API_KEY` | (none) | Server-side Pomerado key (`pom_…`). Never in /web (check:web-secrets) |
| `POMERADO_TOOL_LPU_GROUPS` / `POMERADO_TOOL_LPU_MESSAGES` | (none) | Pomerado tool ids (`tool_` + 32 hex); the messages tool is optional |
| `POMERADO_LOGIN_MODE` | `saved` | `saved` or `inline` |
| `POMERADO_OWNER_LOGIN_ID` | (found via `GET /v1/logins`) | The owner's saved LPU Live login id |
| `POMERADO_TIMEOUT_MS` | 240000 | Wait for one run (a sign-in takes about 1.5 minutes) |
| `LPU_LIVE_ENC_KEY` | `TOKEN_ENC_KEY` | 32 bytes, base64 |
| `LPU_LIVE_ALERTS_ENABLED` | `false` | Opt-in new-post alerts |
| `LPU_LIVE_ALERT_POLL_MINUTES` / `LPU_LIVE_ALERTS_PER_STUDENT_DAILY_MAX` / `LPU_LIVE_READS_PER_STUDENT_DAILY_MAX` | 30 / 4 / 20 | Rate limits |

Migration `0013_lpu_live.sql` adds `lpu_live_connections` (RLS forced, no grants to `anon`/`authenticated`) and allows `reminders.source = 'lpulive'`.

### Migration

Apply the files in `supabase/migrations/` in order (`0001` … `0009`) to a **dev** Supabase project first. Use the SQL editor, `supabase db push`, or `npm run check:db -- --yes-this-is-dev --migrate`. Never apply them to an existing production project without reviewing the diff.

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
- `decide_approval` with 8 concurrent presses (one wins; the same message replays; a late press is refused), and a wrong hash or another student refused
- edit windows (one awaiting per student, retry-safe capture, 30-minute lapse)
- single-use connect tokens and expired OAuth states
- `student_sheets` (0004): unique alias per student, alias and spreadsheet-id checks, cascade on student delete, RLS forced
- `student_forms`, `form_submissions` (0005): unique alias, id check, one submission row per approval (many hand-overs allowed), status check, RLS forced; `inbound_queue.typing_sent_at` set once
- `form_asks` (0006): one row per asked question, id check, cascade on student delete, RLS forced
- `form_reviews` (0007): one review per student and form, id check, cascade, RLS forced
- `reminders`, `reminder_sends`, `deadline_scans` (0008): a rescan cannot duplicate a tracker reminder, unique send per lead, two connections claiming at once get disjoint rows (NOT RUN if real sends are pending), `outbox.idempotency_key` drops a second reminder row, RLS forced; `claim_due_reminder_sends` denied to `anon` / `authenticated`
- `email_drafts` (0009): one row per approval key, identical content allowed (dedupe happens at prepare time, by design), subject and state checks, RLS forced
- `anon` / `authenticated` denied on tables and functions, including the new OAuth tables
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

Approval cards, facts and Google in the simulator. Steps run in order. `--button` presses Yes / Edit / No on the newest card, or on the card with `--approval <ref>` (the ref is printed on the card):

```bash
npm run simulate -- "+919800000001" "request: email the TPO my resume" --button yes
npm run simulate -- "+919800000001" "request: email the TPO my resume" --button no
npm run simulate -- "+919800000001" "request: email the TPO my resume" --button edit --text "send it to the HOD instead" --button yes --approval d5513d --button yes
npm run simulate -- "+919800000001" "remember: cgpa=8.4" --button yes --text profile
npm run simulate -- "+919800000001" "connect google"          # link built from PUBLIC_BASE_URL; never calls Google
npm run simulate:oauth [-- --web http://127.0.0.1:3141]       # full connect/disconnect against a fake Google started in the script
```

Research and Sheets in the simulator (Phase 3). These run against a fake Sheets API served on 127.0.0.1 and used as `GOOGLE_SHEETS_BASE_URL`, MOCK job pages and a fake search page. Nothing reaches Google, DuckDuckGo or any public site. `<DEMO_SHEET_URL>` is replaced with the MOCK tracker's link, and `<DEMO_JOB_URL>` with the job link in its row 2:

```bash
npm run simulate -- "+919800000001" "research: what does Zeta Systems ask for in their SDE intern role?"     # ends in Sources:
npm run simulate -- "+919800000001" "research: who won the 2031 robotics olympiad?" --search-empty            # no-source line
npm run simulate -- "+919800000001" "sheets: remember tracker <DEMO_SHEET_URL>" "sheets: list" "sheets: read tracker"
npm run simulate -- "+919800000001" "sheets: remember tracker <DEMO_SHEET_URL>" "sheets: read tracker" "research: what does <DEMO_JOB_URL> ask for?"   # demo path
npm run simulate -- "+919800000001" "sheets: remember tracker <DEMO_SHEET_URL>" "sheets: append tracker Acme, SDE intern, applied today" --button yes
npm run simulate -- "+919800000001" "sheets: remember tracker <DEMO_SHEET_URL>" "sheets: set tracker C2 applied" --button yes
npm run simulate -- "+919800000001" "sheets: remember tracker <DEMO_SHEET_URL>" "sheets: append tracker Acme, SDE intern, applied" --button edit --text "Acme, SDE intern, interview" --button yes --approval 693b49 --button yes   # stale button refused
npm run simulate -- "+919800000001" "sheets: remember tracker <DEMO_SHEET_URL>" --no-sheets-scope            # reconnect line
npm run simulate -- "+919800000001" "sheets: remember tracker <DEMO_SHEET_URL>" "sheets: append tracker Acme, SDE intern, applied" --button yes --sheets-timeout   # append lands, answer lost: verified by read-back, no duplicate
```

Forms in the simulator (Phase 4). A fake Forms server on 127.0.0.1 (used as `GOOGLE_FORMS_BASE_URL`) serves the MOCK Nimbus form, writes responses into a fake response sheet, and row 4 of the MOCK tracker is the Nimbus opening (its MOCK job page links to the form). MOCK facts are pre-confirmed. `<DEMO_FORM_URL>` and `<DEMO_RESPONSES_URL>` are replaced with the fake links. `--student-submits` is a step: the student opens the newest prefilled link and presses Submit.

```bash
R='form: remember nimbus <DEMO_FORM_URL> responses <DEMO_RESPONSES_URL>'
npm run simulate -- "+919800000001" "form: scan <DEMO_FORM_URL>" --show-typing                       # schema; typing call in the MockSender record
npm run simulate -- "+919800000001" "$R" "research the opening in row 4 and prepare the application" "OK" --student-submits "done" --button yes   # default demo path (review of facts + drafted "Why this role?", then OK)
npm run simulate -- "+919800000001" "$R" "research the opening in row 4 and prepare the application" "OK" --button yes --forms-direct           # one bundled card
npm run simulate -- "+919800000001" "$R" "form: fill nimbus" "OK" --button yes --forms-direct [--forms-timeout-landed | --forms-timeout-lost | --forms-changed | --forms-error]
npm run simulate -- "+919800000001" "form: fill <DEMO_FORM_URL>" --forms-signin                    # hand-over link
```

Reminders in the simulator (Phase 5). `deadlines` adds a MOCK Deadline column to the MOCK tracker: a real date cell (serial number), a date with no time, an ambiguous cell, a past date, an applied row and an instruction-like cell. `--advance <minutes>` moves the clock forward and runs one scheduler tick, so the transcript shows a reminder arriving on its own. `--quiet-hours off|23-07` overrides the env.

```bash
npm run simulate -- "+919800000001" --quiet-hours off "deadlines" "yes remind me" "reminders"
npm run simulate -- "+919800000001" --quiet-hours off "remind: submit the Nimbus form | in 2 minutes" --advance 1 --advance 1   # the demo moment
npm run simulate -- "+919800000001" "remind: Acme form | sometime soon"                                     # one question, no guess
npm run simulate -- "+919800000001" --quiet-hours 23-07 "remind: Acme form | 3 Dec 2026 6 AM"              # quiet-hours shift
npm run simulate -- "+919800000001" --quiet-hours off "remind: Acme form | in 25 hours" --advance 1501     # window closed: skipped
npm run simulate -- "+919800000001" --quiet-hours off "remind: Acme form | in 2 minutes" "stop reminders" --advance 3 "start reminders"
npm run simulate -- "+919800000001" "remind: Acme form | Dec 3 at 5 PM" "remind: Acme interview | Dec 4 at 11 AM" "cancel reminder acme" "cancel reminder acme form"
```

Gmail drafts in the simulator (Phase 6), against a fake Gmail API behind the fetch mock; the MOCK tracker gets a Contact column (one address, two addresses, none, and a cell that tries to redirect the email); drafts are on for these runs:

```bash
npm run simulate -- "+919800000001" "draft email row 3" --button yes "draft email again"        # card, Yes, Created, then "already exists"
npm run simulate -- "+919800000001" "draft email to hr@example.com: the summer internship" --button yes
npm run simulate -- "+919800000001" "draft email row 5" "no recipient"                            # who? then To empty
npm run simulate -- "+919800000001" --no-name "draft email row 3"                                 # missing fact
npm run simulate -- "+919800000001" --no-gmail-scope "draft email row 3"                          # consent line
npm run simulate -- "+919800000001" --gmail-crash "draft email row 3" --button yes                # needs_check, one create
npm run simulate -- "+919800000001" "draft email row 6"                                           # injection: asks which, no card
npm run simulate -- "+919800000001" "draft email row 3" --button edit "mention that I enjoy cleaning messy data" --button yes
```

Phase 8 (branch `phase8-email`; the fake Gmail API also does drafts.send, messages.list and messages.get; a MOCK inbox of six emails, one a phishing mail whose Reply-To differs from its From; the flags are on only for these runs):

```bash
npm run simulate -- "+919800000001" "send email row 3" "yes" "send again"                       # sent once, then "Already sent"
npm run simulate -- "+919800000001" "draft email row 2" --button yes "draft email row 3" --button yes "send draft 2" "yes"
npm run simulate -- "+919800000001" "send email row 3" "edit: mention that I enjoy cleaning messy data" "yes"
npm run simulate -- "+919800000001" "send email row 3" "crash during send"                       # unknown; a second Yes sends nothing
npm run simulate -- "+919800000001" "send email row 3" "timeout during send"
npm run simulate -- "+919800000001" "check inbox" "check inbox from acme" "read email 1"         # 5 of 6 listed
npm run simulate -- "+919800000001" "inbox injection"                                            # an email asks to forward an OTP: refused
npm run simulate -- "+919800000001" "check inbox" "read email 2" "reply to email 2"             # next turn: card with the From label
npm run simulate -- "+919800000001" "connect inbox"                                              # no readonly: the inbox consent line
npm run simulate -- "+919800000001" "send email row 3" "yes" "fake reply from hr@acme.example" "advance followups"   # replied: nothing
npm run simulate -- "+919800000001" "send email row 3" "yes" "advance followups" "yes" "yes"     # proposal, follow-up card, sent
npm run simulate -- "+919800000001" "send email row 3" "yes" "advance followups" "no"           # skipped
npm run simulate -- "+919800000001" "send email row 2" "yes" "no follow-up"
```

The stub model is deterministic:
- `time` → `get_time`
- `note: …` → `save_note`
- `pending` → `list_tasks`
- `request: …` → `request_approval` for the MOCK test-only `fake_commit_with_card`
- `remember: key=value` → `propose_fact`
- `forget <key>` → `forget_fact`
- `profile` → `get_profile`
- `connect google` / `disconnect google` → the Google tools
- `research: <question or URL>` → `web_search` then `fetch_page` ×2 (or `fetch_page` on the URLs given), then a MOCK answer with a Sources block that deliberately includes one unfetched URL, which the code-side check strips
- `sheets: remember <alias> <url>`, `sheets: list`, `sheets: read <alias>`, `sheets: forget <alias>` → the Sheets tools
- `sheets: append <alias> a,b,c` / `sheets: set <alias> <range> a,b,c` → `read_sheet`, then `request_approval` for the write
- `form: remember <alias> <url> [responses <sheet url>]`, `form: scan <ref>` → the Forms tools; `form: fill <ref>` → `scan_form`, then `prepare_form` with answers from the confirmed facts and from the student's replies to "One thing I need for this form:"
- `research the opening in row <n> …` → `read_sheet` (alias `tracker`) → `fetch_page` on the row's job link → `scan_form` on the form link (row or page) → `prepare_form` with `then_update` for the row's status cell
- `done` → `verify_form_submission`, and after the chain, `read_sheet` → `request_approval` to set the status cell to "Applied"
- `deadlines` → `scan_tracker_deadlines`; `yes remind me` → `create_reminders`; `remind: <title> | <when>` → `create_reminder`; `reminders` → `list_reminders`; `cancel reminder <title>` → `cancel_reminder`; `stop reminders` / `start reminders` → `set_reminders_paused`
- `draft email row <n>` / `draft email to <address>: <purpose>` → `prepare_email_draft`, then a draft from the confirmed facts and the row; `no recipient` and `draft email again` repeat the last draft request
- after an Edit → a new request with the change
- anything else → a fixed echo

`npm run check:web-secrets` (after `npm run build` in `/web`) fails if a server secret name or a `NEXT_PUBLIC_` variable appears in the web source or build output.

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
  - This route covers only `/webhook` and `/healthz`. (The Phase 1a note about `/oauth/callback` returning 404 is resolved by Gate F: Google redirects to `/api/oauth/google/callback` on the server, and the web stub is gone.)
- **Gate E (needs explicit approval and a spend limit):** first `WA_SEND_MODE=live` to the allowlisted test phones. Then `LLM_MODE=live` with a low `GLOBAL_DAILY_TURN_CAP`.
  - **Phase 6:** in the Google Cloud project used for Sheets and Forms, enable the Gmail API and add `https://www.googleapis.com/auth/gmail.compose` on the consent screen (restricted; Testing mode, demo accounts as test users). Set `GMAIL_DRAFTS_ENABLED=true`, restart, and have each demo account say "connect google" once (one consent covers Sheets, Forms and Gmail). Test "draft email row 3" from a team phone with a real Gmail account.
  - **Phase 8 (after judging, branch `phase8-email`):** in Google Cloud add `https://www.googleapis.com/auth/gmail.readonly` (restricted) to the consent screen; keep the app in Testing with every demo account as a test user. Apply `0012_email_sends.sql` through the deploy agent (check for half-applied leftovers first), then run `check:db`. At the combined reconnect accept every scope. Phone test with a team member's own Gmail as the recipient, never a real recruiter. Turn on `GMAIL_SEND_ENABLED`, `GMAIL_INBOX_ENABLED` and `FOLLOWUPS_ENABLED` one at a time, each only after its phone test passes.
  - **Phase 5:** set `REMINDERS_ENABLED=true` (and `REMINDER_QUIET_HOURS=off` for tonight's testing) in the VPS `.env`, restart, and from a team phone say "remind me to submit the Nimbus form in 2 minutes": the phone should buzz on its own two minutes later. Set `REMINDER_QUIET_HOURS=23-07` before the demo.
  - **Phase 4:** on a team phone, check that a message to Saathi shows blue ticks and "typing…" until the reply. If it misbehaves, set `WA_TYPING_INDICATOR=false` (no other change needed).
- **Gate F (needs explicit approval): Google OAuth.**
  1. In Google Cloud, create an OAuth client of type **Web application**. Add exactly this redirect URI: `https://saathi.143.lat/api/oauth/google/callback`.
  2. Keep the consent screen in **Testing** and add the team's and the judge's Google accounts as test users.
     - Testing-mode refresh tokens normally expire after 7 days. Google exempts apps whose only scopes are openid / email / profile (the Phase 2 default; Phase 3 adds Sheets, see step 7).
     - Re-check the test-user limit in the Google Cloud console; I didn't verify it.
  3. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TOKEN_ENC_KEY` and `PUBLIC_BASE_URL` in the VPS `.env` only.
  4. Build `/web`, then `pm2 start ecosystem.config.cjs --only saathi-web` (127.0.0.1:3141).
  5. Apply the `/api/oauth/`, `/connect` and `/_next/` routes from `deploy/nginx-saathi.conf.example`, with separate approval.
  6. Test with one team account. Check the ports first with `ss -ltnp | grep -E ':314[01]'`.
  7. **Phase 3:** the OAuth consent screen must list the Sheets scope (`https://www.googleapis.com/auth/spreadsheets`) before testing. It is a sensitive scope; Testing mode covers it without Google verification for the listed test users. With this scope the app no longer has only openid / email / profile, so **Testing-mode refresh tokens expire after 7 days**: expect to reconnect weekly during the hackathon.
  8. **Phase 3:** any Google account connected before Phase 3 must say "disconnect google" (Yes) and then "connect google" again. Its stored grant lacks the Sheets scope.

## Demo assets (Phase 4, owner to build; all labelled MOCK)

1. A public Google Form **"Nimbus Labs Product Intern application (MOCK)"**: no sign-in, no "limit to 1 response", no file upload. Questions: name, roll number, CGPA, 12th percentage, resume link, and a short "why this role".
2. Link it to a response sheet (Responses → Link to Sheets) and share that sheet with the team Google account used for the demo.
3. A tracker sheet with columns company, role, job link, form link, status, deadline; row 4 = Nimbus Labs (MOCK).
4. A MOCK job page linked from row 4 that contains the form link.
5. Run the live scan-only check against the real form, save it as a fixture (`--save-fixture nimbus-live`) and add a test for it.
6. Only after step 5 passes, and only for the demo: `FORMS_DIRECT_SUBMIT=true` and `FORMS_DIRECT_SUBMIT_ALLOWLIST=<that form's public id>`. Every other form keeps the prefilled-link path.

Graceful shutdown on SIGTERM/SIGINT:
1. Stop accepting webhooks.
2. Stop claiming jobs.
3. Wait up to 12 s for the in-flight job. If it is still running, release its lease so it is re-claimed safely.
4. Finish the in-flight send, then exit 0.

The pm2 `kill_timeout` is 15 s.

## Model

The model id and the Graph version are configuration only.
- `ANTHROPIC_MODEL` defaults to `claude-sonnet-5-5`.
- `WA_GRAPH_VERSION` defaults to `v26.0`.

There is **one model provider and no fallback**. Old `COARENA_*` settings are ignored, and no env value can turn a fallback on (a test covers this).

## Declarations

Declared as the hackathon rules require. Versions are the exact installed versions.

| Item | Use | Version |
|---|---|---|
| WhatsApp Business Cloud API (Meta Graph API) | Chat interface (webhook in, messages out, interactive reply-button cards) | Graph `v26.0`; limits checked 2026-11-30 at developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-reply-buttons-messages (3 buttons, title ≤20, id ≤256, body ≤1024) |
| Google Sheets API v4 (plain `fetch`, no `googleapis`) | Job 4: read a sheet, append a row, update a range, create a new spreadsheet (writes and creates only after an approval card) | Docs checked 2026-11-30: developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/append, …/spreadsheets.values/get, …/spreadsheets.values/update, developers.google.com/workspace/sheets/api/guides/concepts#cell (A1 notation; the page does not say how to escape a ' inside a sheet name, so Saathi doubles it, the usual convention), developers.google.com/workspace/sheets/api/limits, developers.google.com/workspace/sheets/api/scopes, …/reference/rest/v4/spreadsheets/create. Not called live in this phase. |
| Google Forms public pages (`docs.google.com/forms/d/e/<id>/viewform`, `…/formResponse`, `forms.gle`) | Job 5: read a public form's questions; submit it only with direct submit on and the form allow-listed (off by default); build prefilled links | **Unofficial, undocumented** respondent routes, no version, no API key, no OAuth scope. The Google Forms API (`forms.get`, `responses.list`) is not used. Parsed against synthetic fixtures; not called live in this phase (an owner-run scan-only check exists). |
| Gmail API, Phase 8 (branch `phase8-email`, flags off) | Send an approved draft once (`drafts.send`); list up to 5 inbox messages and open one; the follow-up reply check (ids only) | Checked 2026-12-01: developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/send (`POST …/drafts/send`, body a Draft with `id`, returns a Message; scopes include `gmail.compose`, not `gmail.send`), …/users.messages/list (`q`, `maxResults` default 100 max 500, `labelIds`, `includeSpamTrash`; `q` cannot be used with `gmail.metadata`), …/users.messages/get (`format`: minimal, full, raw, metadata; `metadataHeaders`), …/users.messages (Message, MessagePart, MessagePartBody `data` = base64url), …/v1/Format, developers.google.com/workspace/gmail/api/guides/filtering (`after:` takes seconds since epoch; dates alone are midnight PST), support.google.com/mail/answer/7190 (`from:`, `newer_than:`). Scope classes on developers.google.com/workspace/gmail/api/auth/scopes: `gmail.send` **sensitive**; `gmail.compose`, `gmail.readonly`, `gmail.metadata`, `gmail.modify` and `mail.google.com` **restricted**. Saathi uses `gmail.compose` and `gmail.readonly`. `in:inbox` is not listed on the operator page we read (the filtering guide shows `in:sent`). Not called live. |
| Gmail API (plain `fetch`, no `googleapis`) | Job 7: create a draft in the student's Gmail and read that one draft back | Checked 2026-11-30: developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/create, …/users.drafts/get (only `format`: minimal, full, raw, metadata), …/users.drafts, …/users.messages#Message (`raw` = base64url RFC 2822), developers.google.com/workspace/gmail/api/guides/drafts, developers.google.com/workspace/gmail/api/auth/scopes (`gmail.compose`: "Manage drafts and send emails", **restricted**), developers.google.com/identity/protocols/oauth2/web-server (`include_granted_scopes`, granular consent). Not called live in this phase. |
| WhatsApp Cloud API message templates and the customer service window | Job 6: reminders outside the 24-hour window (template, only if `REMINDER_TEMPLATE_NAME` is set) | Checked 2026-11-30: developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview (send shape: `type: template`, `template.name`, `language.code`, body `parameters` of `type: text`, in placeholder order), developers.facebook.com/docs/whatsapp/cloud-api/reference/messages, developers.facebook.com/docs/whatsapp/cloud-api/guides/send-messages (24-hour window), developers.facebook.com/docs/whatsapp/pricing, developers.facebook.com/docs/whatsapp/updates-to-pricing/new-template-guidelines (utility category). No template submitted; template send not run live. |
| Google Sheets API value rendering | Job 6: tracker deadlines read as typed values | developers.google.com/workspace/sheets/api/reference/rest/v4/ValueRenderOption and …/DateTimeRenderOption (`UNFORMATTED_VALUE`, `SERIAL_NUMBER`: days since 1899-12-30 in the spreadsheet's `properties.timeZone`). Not called live. |
| WhatsApp Cloud API reaction messages and link previews | Reactions on the student's message (👀 while a task runs, ✅ when done, 👍 for ok/thanks when nothing is pending; live sends only, best effort, never retried); one link per text message with `preview_url: true` | Checked 2026-12-01: developers.facebook.com/docs/whatsapp/cloud-api/messages/reaction-messages (`type: reaction`, `reaction.message_id`, `reaction.emoji`; not delivered for messages older than 30 days; removing a reaction with an empty emoji is not stated there, so removal is unverified), developers.facebook.com/docs/whatsapp/cloud-api/messages/text-messages (`preview_url`; "the WhatsApp client renders only the first URL"). Not called live. |
| WhatsApp Cloud API typing indicators | Read receipt + "typing…" on each accepted message | Checked 2026-11-30: developers.facebook.com/docs/whatsapp/cloud-api/typing-indicators and …/cloud-api/guides/mark-message-as-read (one POST to `/<phone-id>/messages` with `status: read` and `typing_indicator: {type: text}`; dismissed on reply or after 25 s). Not called live in this phase. |
| WhatsApp Cloud API media (download) | Phase 7: fetch an inbound image or voice note (two steps: GET the media id for a url, then GET the url with the token) | Checked 2026-12-01: developers.facebook.com/docs/whatsapp/cloud-api/reference/media (fields `url`, `mime_type`, `sha256`, `file_size`, `id`; urls expire after 5 minutes; images JPEG/PNG/static WebP up to 5 MB; OGG audio Opus only), developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/image and …/messages/audio (`caption`, `mime_type`, `sha256`, `id`, `voice`). The download host `lookaside.fbsbx.com` is taken from Meta's example value. Not called live. |
| Claude API vision (image content blocks) | Phase 7: describe an image and answer the caption | Checked 2026-12-01: platform.claude.com/docs/en/build-with-claude/vision (JPEG, PNG, GIF, WebP; 10 MB base64 per image on the Claude API; `{type: image, source: {type: base64, media_type, data}}`). Not called live. |
| Google Calendar API v3 (plain `fetch`) | Phase 7: add an event to the student's primary calendar after a card; optional 7-day list; delete an event Saathi created, after a card | Checked 2026-12-01: developers.google.com/workspace/calendar/api/v3/reference/events/insert (`sendUpdates`: all, externalOnly, none), …/events (client ids: base32hex a-v and 0-9, 5-1024 chars), …/events/get, …/events/list, …/events/delete (`sendUpdates`), developers.google.com/workspace/calendar/api/auth (`calendar.events.owned`), support.google.com/cloud/answer/13464325 (restricted list: no Calendar scope). Not called live. |
| Sarvam Saaras v4 speech to text (plain `fetch` + `FormData`, no SDK) | Phase 7: transcribe voice notes (off by default) | Checked 2026-12-01: docs.sarvam.ai/api-reference-docs/speech-to-text/transcribe, docs.sarvam.ai/api/api-guides-tutorials/models/saaras, docs.sarvam.ai/llms.txt, sarvam.ai/api-pricing. Model `saaras:v4`. Not called live; needs `SARVAM_API_KEY`. |
| Pomerado REST API (`https://api.pomerado.ai/v1`, plain `fetch`, no SDK) | LPU Live: save a student's login (`POST /logins`), delete it (`DELETE /logins/{id}`), list saved logins (`GET /logins`), run the owner's two read-only LPU Live tools (`POST /runs`, `GET /jobs/{id}`, `POST /jobs/{id}/cancel`) | Checked 2026-12-01: docs.pomerado.ai (introduction, errors, guides/logins/overview, api-reference/runs/run-a-tool, guides/jobs/job-object, api-reference/logins/save-a-login), pomerado.ai privacy policy (subprocessors include OpenAI and Anthropic; passwords masked before any model). Pomerado processes the student's LPU Live password. Called live only by `npm run check:lpulive` (owner). |
| Google Forms API v1 (plain `fetch`, no `googleapis`) | Create a new form after a card: `forms.create` (`unpublished=true`), `forms.batchUpdate` (`createItem`), `forms.setPublishSettings` | Checked 2026-12-01: developers.google.com/workspace/forms/api/reference/rest/v1/forms/create ("Only the Info.title and Info.document_title fields are copied"; `unpublished` query parameter; scopes drive, drive.file, forms.body), …/forms/batchUpdate, …/forms/setPublishSettings (`publishState.isPublished`, `isAcceptingResponses`, `updateMask`), …/v1/forms (ScaleQuestion, TextQuestion), developers.google.com/workspace/forms/release-notes (2025-04-08: publish via the API). Not called live. |
| DuckDuckGo HTML search (`html.duckduckgo.com/html/`) | Job 2: free web search, no API key | Unofficial endpoint, no version; markup parsed conservatively. Not called live in this phase (tests and the simulator use a fake). |
| Google OAuth 2.0 / OpenID Connect (plain `fetch`, no Google SDK) | "Connect Google": web-server flow with PKCE S256; identity scopes only in Phase 2 | Endpoints checked 2026-11-30: developers.google.com/identity/protocols/oauth2/web-server, developers.google.com/identity/openid-connect/openid-connect, accounts.google.com/.well-known/openid-configuration |
| Claude API (`@anthropic-ai/sdk`) | Agent reasoning and tool calling; model `claude-sonnet-5-5` | SDK 1.14.0 |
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
