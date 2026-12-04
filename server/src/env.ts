import { z } from 'zod';

const E164 = /^\+[1-9]\d{7,14}$/;
const csv = (s: string | undefined) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const int = (d: number) => z.coerce.number().int().positive().default(d);
const opt = z.string().optional().transform((v) => (v ? v : undefined));

export const WA_CONFIRM = 'I_UNDERSTAND_THIS_SENDS_REAL_MESSAGES';
export const LLM_CONFIRM = 'I_UNDERSTAND_THIS_SPENDS_MONEY';
/** Web chat on a Supabase store shares its queue with the WhatsApp server: only while that server is stopped. */
export const WEB_CHAT_DB_CONFIRM = 'THE_WHATSAPP_SERVER_IS_STOPPED';

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: int(3140),
    HOST: z.string().default('127.0.0.1'),
    PUBLIC_BASE_URL: opt,
    LOG_LEVEL: z.string().default('info'),

    WA_SEND_MODE: z.enum(['mock', 'live']).default('mock'),
    WA_LIVE_CONFIRM: opt,
    LLM_MODE: z.enum(['stub', 'live']).default('stub'),
    LLM_LIVE_CONFIRM: opt,

    WA_TOKEN: opt,
    WA_PHONE_ID: z.string().min(1),
    WA_VERIFY_TOKEN: z.string().min(8),
    WA_APP_SECRET: z.string().min(8),
    WA_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v26.0'),
    WA_FETCH_TIMEOUT_MS: int(10000),
    WA_TYPING_INDICATOR: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    WA_TYPING_TIMEOUT_MS: int(3000),

    ANTHROPIC_API_KEY: opt,
    ANTHROPIC_MODEL: z.string().default('claude-sonnet-5-5'),
    COARENA_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    COARENA_API_KEY: opt,
    COARENA_MODEL: opt,
    COARENA_BASE_URL: z.string().url().default('https://coarena.ai/api'),
    LLM_TIMEOUT_MS: int(30000),
    LLM_MAX_OUTPUT_TOKENS: int(1024),
    LLM_MAX_INPUT_TOKENS: int(24000),
    HISTORY_MESSAGES: int(20),

    SUPABASE_URL: opt,
    SUPABASE_SERVICE_KEY: opt,

    SIGNUP_CODES: opt,
    SIGNUP_CODE_PEPPER: z.string().min(32),
    PHONE_HASH_PEPPER: z.string().min(32),
    SIGNUP_MAX_ATTEMPTS_PER_DAY: int(5),
    ALLOWED_PHONES: opt,

    MAX_TOOL_CALLS_PER_TURN: int(8),
    TOOL_TIMEOUT_MS: int(20000),
    MAX_INBOUND_AGE_MINUTES: int(360),
    JOB_MAX_ATTEMPTS: int(3),
    LEASE_SECONDS: int(60),
    STUDENT_DAILY_TURN_CAP: int(60),
    GLOBAL_DAILY_TURN_CAP: int(300),
    APPROVAL_TTL_MINUTES: int(30),
    MAX_PENDING_APPROVALS: int(5),
    // A turn that takes longer than this gets one short holding line first; still running at HOLDING_SLOW_AFTER_MS, one more.
    HOLDING_MESSAGES_ENABLED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    HOLDING_MESSAGE_AFTER_MS: int(10000),
    HOLDING_SLOW_AFTER_MS: int(45000),

    // Web chat (/web-chat and /web-auth routes): local only. Sign-in is Google (openid email profile) on the existing
    // GOOGLE_CLIENT_ID; GOOGLE_LOGIN_REDIRECT_URI is its own redirect, e.g. http://localhost:3141/web-auth/google/callback.
    // New web students are capped per IP per day.
    WEB_CHAT_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    WEB_CHAT_SIGNUP_PER_IP_DAILY: int(20),
    GOOGLE_LOGIN_REDIRECT_URI: opt,
    WEB_SESSION_TTL_HOURS: int(168),
    WEB_CHAT_DB_CONFIRM: opt,

    // Google connect (all optional; Google features are off unless id, secret and redirect are all set)
    GOOGLE_CLIENT_ID: opt,
    GOOGLE_CLIENT_SECRET: opt,
    GOOGLE_REDIRECT_URI: opt,
    GOOGLE_SCOPES: z.string().default('openid email profile https://www.googleapis.com/auth/spreadsheets'),
    TOKEN_ENC_KEY: opt,
    CONNECT_LINK_TTL_MINUTES: int(15),
    CONNECT_LINKS_PER_DAY: int(3),

    // Phase 3: research (free DuckDuckGo HTML endpoint, no API key) and Google Sheets
    SEARCH_PROVIDER: z.enum(['duckduckgo']).default('duckduckgo'),
    SEARCH_BASE_URL: z.string().url().default('https://html.duckduckgo.com/html/'),
    SEARCH_TIMEOUT_MS: int(10000),
    SEARCH_MAX_RESULTS: int(8),
    FETCH_TIMEOUT_MS: int(15000),
    FETCH_MAX_BYTES: int(204800),
    FETCH_MAX_REDIRECTS: z.coerce.number().int().min(0).max(10).default(3),
    RESEARCH_DAILY_CAP: int(20),
    SHEETS_READ_MAX_ROWS: int(200),
    SHEETS_READ_MAX_CHARS: int(6000),
    SHEETS_WRITE_DAILY_CAP: int(20),
    GOOGLE_SHEETS_BASE_URL: z.string().url().default('https://sheets.googleapis.com'),

    // Phase 4: Google Forms (unofficial formResponse route; direct submit off unless flagged AND allow-listed)
    FORMS_SUBMIT_TIMEOUT_MS: int(15000),
    FORMS_VERIFY_POLL_MS: int(12000),
    FORMS_SUBMIT_DAILY_CAP: int(15),
    FORMS_MAX_QUESTIONS: int(40),
    GOOGLE_FORMS_BASE_URL: z.string().url().default('https://docs.google.com'),
    FORMS_DIRECT_SUBMIT: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    FORMS_DIRECT_SUBMIT_ALLOWLIST: opt,

    // Phase 5: deadlines and reminders (the scheduler starts only when REMINDERS_ENABLED=true)
    REMINDERS_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    REMINDER_POLL_SECONDS: int(30),
    REMINDER_LEADS_MIN: z.string().default('1440,120'),
    REMINDER_QUIET_HOURS: z.string().default('23-07'),
    REMINDER_DAILY_SEND_CAP: int(20),
    REMINDERS_PER_STUDENT_MAX: int(30),
    REMINDER_TEMPLATE_NAME: opt,

    // Phase 6: Gmail drafts (create only; never send, never read). Off unless set.
    GMAIL_DRAFTS_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    GMAIL_DRAFTS_PER_STUDENT_DAILY_MAX: int(10),
    // Phase 8: send (card only, never retried), inbox read, follow-up proposals. Each off by default.
    GMAIL_SEND_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    GMAIL_SENDS_PER_STUDENT_DAILY_MAX: int(5),
    GMAIL_INBOX_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    GMAIL_INBOX_READS_PER_STUDENT_DAILY_MAX: int(30),
    FOLLOWUPS_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    FOLLOWUP_DAYS: z.coerce.number().int().min(1).max(30).default(5),
    FOLLOWUP_PROPOSALS_PER_STUDENT_DAILY_MAX: int(3),
    FOLLOWUP_DAYS_TEST_MINUTES: z.string().optional().transform((v) => (v ? Number(v) : undefined)).pipe(z.number().int().positive().max(10_000).optional()),
    // Phase 7: each feature off by default
    IMAGE_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    IMAGE_MAX_BYTES: z.coerce.number().int().positive().max(5_000_000).default(4_000_000), // WhatsApp's image cap is 5 MB; Claude's is 10 MB base64
    IMAGE_PER_STUDENT_DAILY_MAX: int(20),
    CALENDAR_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    CALENDAR_LIST_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    CALENDAR_EVENTS_PER_STUDENT_DAILY_MAX: int(10),
    JOBSEARCH_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    JOBSEARCH_PER_STUDENT_DAILY_MAX: int(15),
    VOICE_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    VOICE_PROVIDER: z.string().optional(), // closed set checked below, only when voice is on
    SARVAM_API_KEY: z.string().optional(),
    SARVAM_MODE: z.enum(['codemix', 'transcribe', 'translit']).default('codemix'),
    VOICE_MAX_SECONDS: z.coerce.number().int().positive().max(30).default(30), // Sarvam REST takes at most 30 s
    VOICE_MAX_BYTES: int(2_000_000),
    VOICE_PER_STUDENT_DAILY_MAX: int(20),
    // LPU Live (read only, through Pomerado's real REST API). Works only when the Pomerado key and the groups tool id are
    // set. While LPU_LIVE_ENABLED_FOR_ALL=false only OWNER_PHONE reads LPU Live (the owner's login saved at Pomerado).
    LPU_LIVE_ENABLED_FOR_ALL: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    OWNER_PHONE: opt,
    LPU_LIVE_ALERTS_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    LPU_LIVE_ENC_KEY: opt,
    LPU_LIVE_READS_PER_STUDENT_DAILY_MAX: int(20),
    LPU_LIVE_ALERT_POLL_MINUTES: z.coerce.number().int().min(30).max(1440).default(30),
    LPU_LIVE_ALERTS_PER_STUDENT_DAILY_MAX: int(4),
    POMERADO_API_KEY: opt,
    POMERADO_BASE_URL: z.string().url().default('https://api.pomerado.ai/v1'),
    POMERADO_TOOL_LPU_GROUPS: opt,
    POMERADO_TOOL_LPU_MESSAGES: opt,
    POMERADO_LOGIN_MODE: z.enum(['saved', 'inline']).default('saved'),
    POMERADO_OWNER_LOGIN_ID: opt,
    POMERADO_TIMEOUT_MS: z.coerce.number().int().min(10_000).max(600_000).default(240_000), // a sign-in takes about 1.5 minutes
  })
  .superRefine((e, ctx) => {
    const need = (cond: boolean, path: string, message: string) => {
      if (!cond) ctx.addIssue({ code: 'custom', path: [path], message });
    };
    if (e.WA_SEND_MODE === 'live') {
      need(e.WA_LIVE_CONFIRM === WA_CONFIRM, 'WA_LIVE_CONFIRM', 'must be the exact confirmation phrase for live sends');
      need(!!e.WA_TOKEN, 'WA_TOKEN', 'required when WA_SEND_MODE=live');
    }
    if (e.LLM_MODE === 'live') {
      need(e.LLM_LIVE_CONFIRM === LLM_CONFIRM, 'LLM_LIVE_CONFIRM', 'must be the exact confirmation phrase for live model calls');
      need(!!e.ANTHROPIC_API_KEY, 'ANTHROPIC_API_KEY', 'required when LLM_MODE=live');
    }
    need(!e.SUPABASE_URL === !e.SUPABASE_SERVICE_KEY, 'SUPABASE_SERVICE_KEY', 'SUPABASE_URL and SUPABASE_SERVICE_KEY go together');
    need(e.NODE_ENV !== 'production' || !!e.SUPABASE_URL, 'SUPABASE_URL', 'required in production (in-memory store is dev only)');
    // The redirect URI has a documented default in .env.example, so only the client id/secret switch Google on.
    if (e.GOOGLE_CLIENT_ID || e.GOOGLE_CLIENT_SECRET) {
      need(!!(e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET && e.GOOGLE_REDIRECT_URI), 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI go together');
      need(!!e.TOKEN_ENC_KEY && Buffer.from(e.TOKEN_ENC_KEY, 'base64').length === 32, 'TOKEN_ENC_KEY', 'must be 32 bytes, base64 (openssl rand -base64 32) when Google is enabled');
      need(!!e.PUBLIC_BASE_URL && /^https?:\/\//.test(e.PUBLIC_BASE_URL), 'PUBLIC_BASE_URL', 'required when Google is enabled');
      need(!e.GOOGLE_REDIRECT_URI || /^https?:\/\//.test(e.GOOGLE_REDIRECT_URI), 'GOOGLE_REDIRECT_URI', 'must be an absolute URL');
    }
    if (e.VOICE_ENABLED) {
      need(e.VOICE_PROVIDER === 'sarvam' || e.VOICE_PROVIDER === 'fake', 'VOICE_PROVIDER', "must be 'sarvam' or 'fake' when VOICE_ENABLED=true");
      need(e.VOICE_PROVIDER !== 'sarvam' || !!e.SARVAM_API_KEY, 'SARVAM_API_KEY', 'required when VOICE_PROVIDER=sarvam');
      need(e.VOICE_PROVIDER !== 'fake' || e.NODE_ENV !== 'production', 'VOICE_PROVIDER', "'fake' is for tests and the simulator only");
      need(!!e.TOKEN_ENC_KEY && Buffer.from(e.TOKEN_ENC_KEY, 'base64').length === 32, 'TOKEN_ENC_KEY', 'must be 32 bytes, base64, when VOICE_ENABLED=true (pending transcripts are encrypted)');
    }
    need(!e.GMAIL_SEND_ENABLED || e.GMAIL_DRAFTS_ENABLED, 'GMAIL_SEND_ENABLED', 'GMAIL_SEND_ENABLED=true requires GMAIL_DRAFTS_ENABLED=true (every send goes through a draft)');
    need(!e.FOLLOWUPS_ENABLED || (e.GMAIL_SEND_ENABLED && e.GMAIL_INBOX_ENABLED), 'FOLLOWUPS_ENABLED', 'FOLLOWUPS_ENABLED=true requires GMAIL_SEND_ENABLED=true and GMAIL_INBOX_ENABLED=true (the reply check reads the inbox)');
    // LPU Live: missing settings switch it off ("not available right now"); only values that are set but malformed stop the boot
    need(!e.OWNER_PHONE || E164.test(e.OWNER_PHONE), 'OWNER_PHONE', 'must be E.164 like +919812345678');
    need(!e.POMERADO_API_KEY || /^pom_[A-Za-z0-9_-]{8,}$/.test(e.POMERADO_API_KEY), 'POMERADO_API_KEY', 'a Pomerado API key starts with pom_');
    for (const k of ['POMERADO_TOOL_LPU_GROUPS', 'POMERADO_TOOL_LPU_MESSAGES'] as const) need(!e[k] || /^tool_[0-9a-f]{32}$/.test(e[k]!), k, 'a Pomerado tool id (tool_ + 32 hex)');
    need(!e.LPU_LIVE_ENC_KEY || Buffer.from(e.LPU_LIVE_ENC_KEY, 'base64').length === 32, 'LPU_LIVE_ENC_KEY', 'must be 32 bytes, base64 (openssl rand -base64 32)');
    need(e.NODE_ENV !== 'production' || e.POMERADO_BASE_URL.replace(/\/$/, '') === 'https://api.pomerado.ai/v1', 'POMERADO_BASE_URL', 'must be https://api.pomerado.ai/v1 in production (overrides are for tests)');
    need(!e.WEB_CHAT_ENABLED || e.NODE_ENV !== 'production', 'WEB_CHAT_ENABLED', 'web chat is local only, never in production');
    if (e.WEB_CHAT_ENABLED) {
      need(!!(e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET), 'GOOGLE_CLIENT_ID', 'web chat signs in with Google: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required');
      need(/^(https:\/\/[^/]+|http:\/\/localhost(:\d+)?)\/web-auth\/google\/callback$/.test(e.GOOGLE_LOGIN_REDIRECT_URI ?? ''), 'GOOGLE_LOGIN_REDIRECT_URI', 'must be https://<host>/web-auth/google/callback or http://localhost:<port>/web-auth/google/callback');
    }
    if (e.WEB_CHAT_ENABLED && e.SUPABASE_URL) {
      // this process's worker and outbox claim any row on that queue, WhatsApp ones included
      need(e.WEB_CHAT_DB_CONFIRM === WEB_CHAT_DB_CONFIRM, 'WEB_CHAT_DB_CONFIRM', 'web chat on a Supabase store needs the exact confirmation phrase (stop the WhatsApp server first), or set SUPABASE_URL= (empty)');
      need(e.WA_SEND_MODE === 'mock', 'WA_SEND_MODE', 'must be mock when web chat runs on a Supabase store');
      need(!e.REMINDERS_ENABLED && !e.FOLLOWUPS_ENABLED && !e.LPU_LIVE_ALERTS_ENABLED, 'WEB_CHAT_ENABLED', 'reminders, follow-ups and LPU Live alerts must be off when web chat runs on a Supabase store');
    }
    for (const p of csv(e.ALLOWED_PHONES)) need(E164.test(p), 'ALLOWED_PHONES', 'every entry must be E.164 like +919812345678');
    need(e.NODE_ENV !== 'production' || e.GOOGLE_FORMS_BASE_URL.replace(/\/$/, '') === 'https://docs.google.com', 'GOOGLE_FORMS_BASE_URL', 'must be https://docs.google.com in production (overrides are for tests and the simulator)');
    for (const s of ['gmail.readonly', 'gmail.modify', 'gmail.send', 'https://mail.google.com/']) need(!e.GOOGLE_SCOPES.includes(s), 'GOOGLE_SCOPES', 'must not include inbox or send scopes (gmail.readonly, gmail.modify, gmail.send, mail.google.com)');
    need(csv(e.REMINDER_LEADS_MIN).length > 0 && csv(e.REMINDER_LEADS_MIN).every((x) => /^\d{1,5}$/.test(x) && Number(x) > 0), 'REMINDER_LEADS_MIN', 'comma-separated minutes before the deadline, e.g. 1440,120');
    need(/^(off|\d{1,2}-\d{1,2})$/i.test(e.REMINDER_QUIET_HOURS.trim()), 'REMINDER_QUIET_HOURS', 'must be "HH-HH" in IST (e.g. 23-07) or "off"');
    need(!e.REMINDER_TEMPLATE_NAME || /^[a-z0-9_]{1,512}$/.test(e.REMINDER_TEMPLATE_NAME), 'REMINDER_TEMPLATE_NAME', 'a Meta template name: lower-case letters, digits and _');
    for (const id of csv(e.FORMS_DIRECT_SUBMIT_ALLOWLIST)) need(/^[A-Za-z0-9_-]{20,}$/.test(id), 'FORMS_DIRECT_SUBMIT_ALLOWLIST', 'every entry must be a form public id (the part after /forms/d/e/)');
  });

export type Env = z.infer<typeof schema> & { allowedPhones: string[]; googleOn: boolean; formsAllowlist: string[]; reminderLeads: number[] };

/** Throws with variable NAMES only, never values. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const r = schema.safeParse(source);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`Invalid environment:\n${[...new Set(lines)].join('\n')}`);
  }
  const e = r.data;
  // The Coarena variables are still parsed so old .env files boot, but nothing reads them: Claude is the only model.
  return { ...e, allowedPhones: csv(e.ALLOWED_PHONES), formsAllowlist: csv(e.FORMS_DIRECT_SUBMIT_ALLOWLIST), reminderLeads: csv(e.REMINDER_LEADS_MIN).map(Number), googleOn: !!(e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET && e.GOOGLE_REDIRECT_URI) };
}

export function configSummary(e: Env): Record<string, string | number | boolean> {
  const set = (v: unknown) => (v ? 'yes' : 'no');
  return {
    NODE_ENV: e.NODE_ENV,
    WA_SEND_MODE: e.WA_SEND_MODE,
    LLM_MODE: e.LLM_MODE,
    WA_GRAPH_VERSION: e.WA_GRAPH_VERSION,
    ANTHROPIC_MODEL: e.ANTHROPIC_MODEL,
    MODEL_FALLBACK: 'off (Claude only)',
    GOOGLE_CONNECT: e.googleOn ? `on (${e.GOOGLE_SCOPES})` : 'off',
    GOOGLE_SCOPES_include_sheets: set(e.GOOGLE_SCOPES.split(/\s+/).includes('https://www.googleapis.com/auth/spreadsheets')),
    SEARCH_PROVIDER: e.SEARCH_PROVIDER,
    FORMS_DIRECT_SUBMIT: e.FORMS_DIRECT_SUBMIT ? `on for ${e.formsAllowlist.length} form(s)` : 'off (prefilled links only)',
    WA_TYPING_INDICATOR: e.WA_TYPING_INDICATOR,
    WEB_CHAT: e.WEB_CHAT_ENABLED ? `on (local, Google sign-in at ${e.GOOGLE_LOGIN_REDIRECT_URI}, ${e.SUPABASE_URL ? 'SUPABASE store: WhatsApp server must be stopped' : 'in-memory store'}, ${e.WEB_CHAT_SIGNUP_PER_IP_DAILY} new students per IP per day, sessions ${e.WEB_SESSION_TTL_HOURS}h)` : 'off',
    GMAIL_DRAFTS: e.GMAIL_DRAFTS_ENABLED ? (e.GMAIL_SEND_ENABLED ? 'on' : 'on (drafts only, never send)') : 'off',
    GMAIL_SEND: e.GMAIL_SEND_ENABLED ? `on (card only, ${e.GMAIL_SENDS_PER_STUDENT_DAILY_MAX}/day, never retried)` : 'off',
    GMAIL_INBOX: e.GMAIL_INBOX_ENABLED ? `on (read only, max 5 listed, ${e.GMAIL_INBOX_READS_PER_STUDENT_DAILY_MAX}/day)` : 'off',
    FOLLOWUPS: e.FOLLOWUPS_ENABLED ? `on (proposed after ${e.FOLLOWUP_DAYS_TEST_MINUTES ? `${e.FOLLOWUP_DAYS_TEST_MINUTES} MINUTES (test override)` : `${e.FOLLOWUP_DAYS} days`}, never sent without a Yes)` : 'off',
    IMAGES: e.IMAGE_ENABLED ? `on (max ${e.IMAGE_MAX_BYTES} bytes, ${e.IMAGE_PER_STUDENT_DAILY_MAX}/day)` : 'off',
    CALENDAR: e.CALENDAR_ENABLED ? `on (add events only${e.CALENDAR_LIST_ENABLED ? ', list next 7 days' : ''})` : 'off',
    VOICE: e.VOICE_ENABLED ? `on (${e.VOICE_PROVIDER} ${e.SARVAM_MODE}, max ${e.VOICE_MAX_SECONDS}s)` : 'off',
    SARVAM_API_KEY_set: set(e.SARVAM_API_KEY),
    JOBSEARCH: e.JOBSEARCH_ENABLED ? `on (${e.JOBSEARCH_PER_STUDENT_DAILY_MAX}/day, via ${e.SEARCH_PROVIDER})` : 'off',
    REMINDERS: e.REMINDERS_ENABLED ? `on (quiet ${e.REMINDER_QUIET_HOURS}, template ${e.REMINDER_TEMPLATE_NAME ? 'set' : 'none'})` : 'off',
    LPU_LIVE: !(e.POMERADO_API_KEY && e.POMERADO_TOOL_LPU_GROUPS) ? 'off (POMERADO_API_KEY or POMERADO_TOOL_LPU_GROUPS not set)' : `${e.LPU_LIVE_ENABLED_FOR_ALL ? 'on for all students' : `owner only (${e.OWNER_PHONE ? 'OWNER_PHONE set' : 'OWNER_PHONE NOT SET'})`}, read only via Pomerado, ${e.POMERADO_LOGIN_MODE} logins${e.LPU_LIVE_ALERTS_ENABLED ? `, alerts every ${e.LPU_LIVE_ALERT_POLL_MINUTES} min` : ''}`,
    POMERADO_API_KEY_set: set(e.POMERADO_API_KEY),
    LPU_LIVE_ENC_KEY_set: set(e.LPU_LIVE_ENC_KEY),
    STORE: e.SUPABASE_URL ? 'supabase' : 'memory',
    WA_TOKEN_set: set(e.WA_TOKEN),
    ANTHROPIC_API_KEY_set: set(e.ANTHROPIC_API_KEY),
    GOOGLE_CLIENT_SECRET_set: set(e.GOOGLE_CLIENT_SECRET),
    TOKEN_ENC_KEY_set: set(e.TOKEN_ENC_KEY),
    SUPABASE_SERVICE_KEY_set: set(e.SUPABASE_SERVICE_KEY),
    ALLOWED_PHONES_count: e.allowedPhones.length,
  };
}

/** Literal secret values, so redactText() can scrub them from free text. */
export const secretValues = (e: Env) =>
  [e.WA_TOKEN, e.WA_APP_SECRET, e.WA_VERIFY_TOKEN, e.ANTHROPIC_API_KEY, e.COARENA_API_KEY, e.SUPABASE_SERVICE_KEY, e.SIGNUP_CODE_PEPPER, e.PHONE_HASH_PEPPER, e.GOOGLE_CLIENT_SECRET, e.TOKEN_ENC_KEY, e.SARVAM_API_KEY, e.POMERADO_API_KEY, e.LPU_LIVE_ENC_KEY].filter(
    (v): v is string => !!v && v.length >= 8,
  );
