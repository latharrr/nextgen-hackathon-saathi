import Fastify from 'fastify';
import { runTurn } from './agent/loop.js';
import { ModelRouter } from './agent/models.js';
import { makeMessagesProvider } from './agent/providers/anthropic.js';
import { StubProvider } from './agent/providers/stub.js';
import type { Provider } from './agent/types.js';
import type { Env } from './env.js';
import type { Store } from './db/store.js';
import type { Log } from './log.js';
import { OutboxSender } from './queue/outbox.js';
import { Worker } from './queue/worker.js';
import { applyDecision } from './approvals/decide.js';
import type { GoogleDeps } from './oauth/google.js';
import { oauthRoutes } from './oauth/routes.js';
import { parseKey } from './oauth/tokenCrypto.js';
import { googleTools } from './tools/googleTools.js';
import { sheetTools } from './tools/sheetTools.js';
import type { SheetsDeps } from './sheets/client.js';
import { researchTools, type ResearchDeps } from './tools/research.js';
import { formTools, type FormsDeps } from './tools/formTools.js';
import { bundleTool } from './approvals/bundle.js';
import { reminderTools, type RemindersDeps } from './tools/reminders.js';
import { gmailDraftTools } from './tools/gmailDrafts.js';
import { gmailSendTools } from './tools/gmailSend.js';
import { gmailInboxTools } from './tools/gmailInbox.js';
import { jobSearchTools } from './tools/jobSearch.js';
import type { GmailDeps } from './gmail/client.js';
import { CALENDAR_EVENTS_OWNED, GMAIL_COMPOSE, GMAIL_READONLY } from './oauth/google.js';
import { calendarTools } from './tools/calendarEvents.js';
import type { CalendarDeps } from './calendar/client.js';
import { ReminderScheduler } from './reminders/scheduler.js';
import { FollowupScheduler } from './gmail/followups.js';
import { parseQuiet } from './reminders/schedule.js';
import { PHASE1_TOOLS } from './tools/phase1.js';
import { PROFILE_TOOLS } from './tools/phase2.js';
import { Dispatcher, type Tool } from './tools/registry.js';
import { LiveSender, MockSender, type WhatsAppSender } from './whatsapp/send.js';
import { webhookRoutes } from './whatsapp/webhook.js';
import { RoutingSender, type WebSender } from './web/sender.js';
import { webChatRoutes } from './web/routes.js';
import { webAuthRoutes, type WebLoginCfg } from './web/auth.js';
import { loadImage } from './vision/describeImage.js';
import { loadVoice } from './voice/transcribe.js';
import { fakeProvider, sarvamProvider, type SttProvider } from './voice/stt.js';
import { holdTranscript, takeIfConfirmed } from './voice/pending.js';
import type { LoadImage, VoiceDeps } from './queue/worker.js';
import { lpuLiveTools } from './tools/lpuLive.js';
import { lpuLiveRoutes } from './lpulive/routes.js';
import { pomeradoSource, type LpuLiveSource } from './lpulive/source.js';
import { LpuRunner } from './lpulive/runner.js';
import { claudeExtractor, type ExtractFn } from './lpulive/deadlines.js';
import { LpuAlertScheduler } from './lpulive/alerts.js';
import type { PomeradoCfg } from './lpulive/pomerado.js';

/** The LPU Live kit (source + background runner), or null when Pomerado is not configured (then: "not available"). */
export type LpuKit = { source: LpuLiveSource; runner: LpuRunner };
export function makeLpu(env: Env, store: Store, log: Log, o: { fetch?: typeof fetch; pollMs?: number; now?: () => Date; startDelayMs?: number } = {}): LpuKit | null {
  const encKey = env.LPU_LIVE_ENC_KEY ?? env.TOKEN_ENC_KEY; // a separate AAD purpose keeps the two uses apart
  if (!env.POMERADO_API_KEY || !env.POMERADO_TOOL_LPU_GROUPS || !encKey) return null;
  const pom: PomeradoCfg = { apiKey: env.POMERADO_API_KEY, baseUrl: env.POMERADO_BASE_URL, timeoutMs: env.POMERADO_TIMEOUT_MS, fetch: o.fetch, pollMs: o.pollMs };
  return {
    source: pomeradoSource({ pom, mode: env.POMERADO_LOGIN_MODE, groupsTool: env.POMERADO_TOOL_LPU_GROUPS, messagesTool: env.POMERADO_TOOL_LPU_MESSAGES ?? null, key: parseKey(encKey), pepper: env.PHONE_HASH_PEPPER, ownerPhone: env.OWNER_PHONE ?? null, ownerLoginId: env.POMERADO_OWNER_LOGIN_ID ?? null, now: o.now ?? (() => new Date()) }, store),
    runner: new LpuRunner(2, log, o.startDelayMs),
  };
}
const lpuLink = (env: Env) => (env.PUBLIC_BASE_URL ? { publicBaseUrl: env.PUBLIC_BASE_URL.replace(/\/$/, ''), ttlMinutes: env.CONNECT_LINK_TTL_MINUTES, linksPerDay: env.CONNECT_LINKS_PER_DAY } : null);

/** null when GOOGLE_* is not configured. */
export function makeGoogle(env: Env, store: Store): GoogleDeps | null {
  if (!env.googleOn) return null;
  return {
    db: store,
    cfg: {
      clientId: env.GOOGLE_CLIENT_ID!, clientSecret: env.GOOGLE_CLIENT_SECRET!, redirectUri: env.GOOGLE_REDIRECT_URI!,
      // every scope is tied to its flag: compose for drafts or send, readonly for the inbox, calendar for calendar
      scopes: [
        ...env.GOOGLE_SCOPES.split(/\s+/).filter(Boolean), ...(env.GMAIL_DRAFTS_ENABLED || env.GMAIL_SEND_ENABLED ? [GMAIL_COMPOSE] : []),
        ...(env.CALENDAR_ENABLED ? [CALENDAR_EVENTS_OWNED] : []), ...(env.GMAIL_INBOX_ENABLED ? [GMAIL_READONLY] : []),
      ],
      key: parseKey(env.TOKEN_ENC_KEY!), publicBaseUrl: env.PUBLIC_BASE_URL!.replace(/\/$/, ''),
      connectTtlMinutes: env.CONNECT_LINK_TTL_MINUTES, connectLinksPerDay: env.CONNECT_LINKS_PER_DAY, gmailSend: env.GMAIL_SEND_ENABLED,
    },
  };
}

/** Web chat sign-in on the existing Google client (only openid email profile); null when web chat is off. */
export function makeWebLogin(env: Env, fetchImpl?: typeof fetch): WebLoginCfg | null {
  if (!env.WEB_CHAT_ENABLED) return null;
  return {
    clientId: env.GOOGLE_CLIENT_ID!, clientSecret: env.GOOGLE_CLIENT_SECRET!, redirectUri: env.GOOGLE_LOGIN_REDIRECT_URI!, origin: new URL(env.GOOGLE_LOGIN_REDIRECT_URI!).origin,
    key: parseKey(env.TOKEN_ENC_KEY!), pepper: env.PHONE_HASH_PEPPER, sessionTtlHours: env.WEB_SESSION_TTL_HOURS, newStudentsPerIpDaily: env.WEB_CHAT_SIGNUP_PER_IP_DAILY, fetchImpl,
  };
}

export function buildHttp(env: Env, store: Store, log: Log, google: GoogleDeps | null = makeGoogle(env, store), lpu: LpuKit | null = makeLpu(env, store, log), web: WebSender | null = null, loginFetch?: typeof fetch) {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 }); // no request logging: never log webhook headers/bodies or OAuth query strings
  app.get('/healthz', async () => ({ ok: true }));
  app.register(webhookRoutes, { store, log, appSecret: env.WA_APP_SECRET, verifyToken: env.WA_VERIFY_TOKEN, phoneId: env.WA_PHONE_ID });
  if (google) app.register(oauthRoutes, { google, log }); // absent -> /api/oauth/* is a 404
  const link = lpuLink(env);
  if (lpu && link) app.register(lpuLiveRoutes, { db: store, source: lpu.source, runner: lpu.runner, forAll: env.LPU_LIVE_ENABLED_FOR_ALL, publicBaseUrl: link.publicBaseUrl, ttlMinutes: link.ttlMinutes, log }); // not configured -> 404
  const login = web ? makeWebLogin(env, loginFetch) : null;
  if (login) { // off -> /web-chat* and /web-auth/* are a 404
    app.register(webAuthRoutes, { store, log, cfg: login });
    app.register(webChatRoutes, { store, log, phoneId: env.WA_PHONE_ID, origin: login.origin });
  }
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    log.error({ err: err.message }, 'request error');
    reply.code(err.statusCode && err.statusCode < 500 ? err.statusCode : 500).send({ error: 'request failed' });
  });
  return app;
}

/** Claude only. No env value can turn on a fallback provider (owner decision, Phase 2). */
export function makeProviders(env: Env): { primary: Provider; fallback: null } {
  if (env.LLM_MODE === 'stub') return { primary: new StubProvider(), fallback: null };
  return {
    primary: makeMessagesProvider({ timeoutMs: env.LLM_TIMEOUT_MS, maxOutputTokens: env.LLM_MAX_OUTPUT_TOKENS, name: 'anthropic', apiKey: env.ANTHROPIC_API_KEY!, model: env.ANTHROPIC_MODEL }),
    fallback: null,
  };
}

export function makeSender(env: Env, store: Store): WhatsAppSender {
  if (env.WA_SEND_MODE === 'mock') return new MockSender(env.NODE_ENV !== 'test');
  return new LiveSender({ token: env.WA_TOKEN!, phoneId: env.WA_PHONE_ID, graphVersion: env.WA_GRAPH_VERSION, timeoutMs: env.WA_FETCH_TIMEOUT_MS, typingTimeoutMs: env.WA_TYPING_TIMEOUT_MS, store });
}

/** Read receipts + typing only for live sends outside tests, and only while the owner has it on. */
export const typingEnabled = (env: Pick<Env, 'WA_SEND_MODE' | 'NODE_ENV' | 'WA_TYPING_INDICATOR'>) => env.WA_SEND_MODE === 'live' && env.NODE_ENV !== 'test' && env.WA_TYPING_INDICATOR;

export const sheetsDeps = (env: Env, google: GoogleDeps | null, log?: Log): SheetsDeps | null => (google ? { google, baseUrl: env.GOOGLE_SHEETS_BASE_URL, log } : null);
export const sheetsCfg = (env: Env) => ({ readMaxRows: env.SHEETS_READ_MAX_ROWS, readMaxChars: env.SHEETS_READ_MAX_CHARS, writeDailyCap: env.SHEETS_WRITE_DAILY_CAP });

export const researchDeps = (env: Env, log?: Log): ResearchDeps => ({
  search: { provider: env.SEARCH_PROVIDER, baseUrl: env.SEARCH_BASE_URL, timeoutMs: env.SEARCH_TIMEOUT_MS, maxResults: env.SEARCH_MAX_RESULTS, log },
  fetch: { timeoutMs: env.FETCH_TIMEOUT_MS, maxBytes: env.FETCH_MAX_BYTES, maxRedirects: env.FETCH_MAX_REDIRECTS, maxChars: 12_000 },
  dailyCap: env.RESEARCH_DAILY_CAP,
  formsBase: env.GOOGLE_FORMS_BASE_URL,
});

export const formsDeps = (env: Env, google: GoogleDeps | null, sheets: SheetsDeps | null, log?: Log): FormsDeps => ({
  baseUrl: env.GOOGLE_FORMS_BASE_URL, shortLinkBase: 'https://forms.gle',
  fetch: { timeoutMs: env.FETCH_TIMEOUT_MS, maxBytes: env.FETCH_MAX_BYTES, maxRedirects: env.FETCH_MAX_REDIRECTS, maxChars: 100 },
  maxQuestions: env.FORMS_MAX_QUESTIONS, submitTimeoutMs: env.FORMS_SUBMIT_TIMEOUT_MS, verifyPollMs: env.FORMS_VERIFY_POLL_MS, pollEveryMs: 2000,
  directSubmit: env.FORMS_DIRECT_SUBMIT, allowlist: env.formsAllowlist, submitDailyCap: env.FORMS_SUBMIT_DAILY_CAP,
  sheets, key: google?.cfg.key ?? null, log,
});

export const remindersDeps = (env: Env, sheets: SheetsDeps | null, now: () => Date = () => new Date()): RemindersDeps => ({
  sheets, leads: env.reminderLeads, quiet: parseQuiet(env.REMINDER_QUIET_HOURS), maxActive: env.REMINDERS_PER_STUDENT_MAX, readMaxRows: env.SHEETS_READ_MAX_ROWS, now,
});

/** Gmail for tools and the follow-up scheduler. The inbox flag reaches the client's own guard. */
export const gmailDeps = (env: Env, google: GoogleDeps | null, given?: GmailDeps | null): GmailDeps | null =>
  given !== undefined ? (given ? { inbox: env.GMAIL_INBOX_ENABLED, ...given } : null) : google ? { google, inbox: env.GMAIL_INBOX_ENABLED } : null;
export const followupCfg = (env: Env) => ({ enabled: env.FOLLOWUPS_ENABLED, days: env.FOLLOWUP_DAYS, testMinutes: env.FOLLOWUP_DAYS_TEST_MINUTES });

export type Extras = { lpu?: LpuKit | null; extract?: ExtractFn | null; sheets?: SheetsDeps | null; research?: ResearchDeps; forms?: FormsDeps | null; clock?: () => Date; gmail?: GmailDeps | null; jobsMock?: boolean; calendar?: CalendarDeps | null };
export const defaultTools = (env: Env, google: GoogleDeps | null, x: Extras = {}): Tool[] => {
  const sheets = x.sheets !== undefined ? x.sheets : sheetsDeps(env, google);
  const gmail = gmailDeps(env, google, x.gmail);
  const tools: Tool[] = [
    ...PHASE1_TOOLS, ...PROFILE_TOOLS, ...googleTools(google),
    ...sheetTools(sheets, sheetsCfg(env)),
    ...researchTools(x.research ?? researchDeps(env)),
    ...formTools(x.forms !== undefined ? x.forms : formsDeps(env, google, sheets)),
    ...reminderTools(remindersDeps(env, sheets, x.clock)),
    ...gmailDraftTools({
      gmail, enabled: env.GMAIL_DRAFTS_ENABLED, dailyMax: env.GMAIL_DRAFTS_PER_STUDENT_DAILY_MAX,
      now: x.clock ?? (() => new Date()), sheets, readMaxRows: env.SHEETS_READ_MAX_ROWS,
    }),
    ...gmailSendTools({
      gmail, enabled: env.GMAIL_SEND_ENABLED, dailyMax: env.GMAIL_SENDS_PER_STUDENT_DAILY_MAX, now: x.clock ?? (() => new Date()), sheets, readMaxRows: env.SHEETS_READ_MAX_ROWS,
      followups: followupCfg(env),
    }),
    ...gmailInboxTools({ gmail, enabled: env.GMAIL_INBOX_ENABLED, dailyMax: env.GMAIL_INBOX_READS_PER_STUDENT_DAILY_MAX, now: x.clock ?? (() => new Date()) }),
    ...calendarTools({
      cal: x.calendar !== undefined ? x.calendar : google ? { google, listEnabled: env.CALENDAR_LIST_ENABLED } : null, enabled: env.CALENDAR_ENABLED,
      dailyMax: env.CALENDAR_EVENTS_PER_STUDENT_DAILY_MAX, now: x.clock ?? (() => new Date()),
    }),
    ...jobSearchTools({
      enabled: env.JOBSEARCH_ENABLED, mock: x.jobsMock ?? env.LLM_MODE === 'stub', search: (x.research ?? researchDeps(env)).search, researchCap: env.RESEARCH_DAILY_CAP,
      dailyMax: env.JOBSEARCH_PER_STUDENT_DAILY_MAX, sheets, readMaxRows: env.SHEETS_READ_MAX_ROWS, now: x.clock ?? (() => new Date()),
    }),
    ...lpuLiveTools({
      forAll: env.LPU_LIVE_ENABLED_FOR_ALL, ownerPhone: env.OWNER_PHONE ?? null, alertsEnabled: env.LPU_LIVE_ALERTS_ENABLED, source: x.lpu?.source ?? null, runner: x.lpu?.runner ?? null, extract: x.extract ?? null, link: lpuLink(env),
      approvals: { ttlMinutes: env.APPROVAL_TTL_MINUTES, maxPending: env.MAX_PENDING_APPROVALS },
      dailyMax: env.LPU_LIVE_READS_PER_STUDENT_DAILY_MAX, leads: env.reminderLeads, quiet: parseQuiet(env.REMINDER_QUIET_HOURS), maxActive: env.REMINDERS_PER_STUDENT_MAX, now: x.clock ?? (() => new Date()),
    }),
  ];
  tools.push(bundleTool((name) => tools.find((t) => t.name === name)));
  return tools;
};

export function buildRuntime(
  env: Env,
  store: Store,
  log: Log,
  o: { sender?: WhatsAppSender; providers?: { primary: Provider; fallback: Provider | null }; tools?: Tool[]; google?: GoogleDeps | null; typing?: boolean; reactions?: boolean; clock?: () => Date; mediaFetch?: typeof fetch; stt?: SttProvider; gmail?: GmailDeps | null; lpu?: LpuKit | null; extract?: ExtractFn | null; web?: WebSender | null } = {},
) {
  const providers = o.providers ?? makeProviders(env);
  const wa = o.sender ?? makeSender(env, store);
  const sender = o.web ? new RoutingSender(wa, o.web) : wa; // web: addresses never reach the WhatsApp sender
  const router = new ModelRouter(providers.primary, providers.fallback, store, log);
  const google = o.google !== undefined ? o.google : makeGoogle(env, store);
  const lpu = o.lpu !== undefined ? o.lpu : makeLpu(env, store, log, { now: o.clock });
  const extract = o.extract !== undefined ? o.extract : claudeExtractor(providers.primary);
  const dispatcher = new Dispatcher(o.tools ?? defaultTools(env, google, { sheets: sheetsDeps(env, google, log), research: researchDeps(env, log), forms: formsDeps(env, google, sheetsDeps(env, google, log), log), clock: o.clock, lpu, extract }), store, env.TOOL_TIMEOUT_MS, { ttlMinutes: env.APPROVAL_TTL_MINUTES, maxPending: env.MAX_PENDING_APPROVALS });
  const mediaKey = google?.cfg.key ?? (env.TOKEN_ENC_KEY ? parseKey(env.TOKEN_ENC_KEY) : null);
  const loopDeps = { store, router, dispatcher, maxToolCalls: env.MAX_TOOL_CALLS_PER_TURN, historyMessages: env.HISTORY_MESSAGES, maxInputTokens: env.LLM_MAX_INPUT_TOKENS, mediaKey, now: o.clock };
  const media = { token: env.WA_TOKEN ?? '', graphVersion: env.WA_GRAPH_VERSION, timeoutMs: 15_000, fetch: o.mediaFetch };
  const image: LoadImage | null = env.IMAGE_ENABLED ? (p) => loadImage(store, { media, maxBytes: env.IMAGE_MAX_BYTES, dailyMax: env.IMAGE_PER_STUDENT_DAILY_MAX }, p.studentId, p.mediaId, p.mime, p.signal) : null;
  const now = () => (o.clock ?? (() => new Date()))();
  const stt = o.stt ?? (env.VOICE_PROVIDER === 'sarvam' ? sarvamProvider({ apiKey: env.SARVAM_API_KEY ?? '', mode: env.SARVAM_MODE }) : fakeProvider());
  const voice: VoiceDeps | null = env.VOICE_ENABLED && mediaKey ? {
    load: async (p) => {
      // keyterms: only values already in the student's confirmed profile (never anything fetched)
      const keyterms = (await store.confirmedFacts(p.studentId)).map((f) => f.value).filter((v) => v.length <= 60);
      return loadVoice(store, { media, stt, maxBytes: env.VOICE_MAX_BYTES, maxSeconds: env.VOICE_MAX_SECONDS, dailyMax: env.VOICE_PER_STUDENT_DAILY_MAX }, { ...p, keyterms });
    },
    hold: (studentId, text, language) => holdTranscript(store, mediaKey, studentId, text, language, now()),
    confirm: (studentId, typed, lastOut) => takeIfConfirmed(store, mediaKey, studentId, typed, lastOut, now()),
  } : null;
  const worker = new Worker(store, env, { image, voice, followups: env.FOLLOWUPS_ENABLED, runTurn: (ctx, text) => runTurn(loopDeps, ctx, text), decide: (p) => applyDecision({ store, dispatcher, log }, p), typing: (o.typing ?? typingEnabled(env)) ? (id) => sender.markReadAndTyping(id) : undefined,
    // reactions: live sends outside tests only (the same rule as typing), unless a test turns them on
    react: (o.reactions ?? typingEnabled(env)) ? (to, id, emoji) => sender.react(to, id, emoji) : null,
    holding: env.HOLDING_MESSAGES_ENABLED ? { afterMs: env.HOLDING_MESSAGE_AFTER_MS, slowMs: env.HOLDING_SLOW_AFTER_MS } : null }, log);
  const outbox = new OutboxSender(store, sender, log);
  // built always, started only by index.ts when REMINDERS_ENABLED=true
  const scheduler = new ReminderScheduler(store, { pollSeconds: env.REMINDER_POLL_SECONDS, dailyCap: env.REMINDER_DAILY_SEND_CAP, templateName: env.REMINDER_TEMPLATE_NAME ?? null, now: o.clock ?? (() => new Date()) }, log);
  // built always, started only by index.ts when FOLLOWUPS_ENABLED=true. It never drafts or sends an email.
  const followups = new FollowupScheduler(store, gmailDeps(env, google, o.gmail), { pollSeconds: env.REMINDER_POLL_SECONDS, proposalsDailyMax: env.FOLLOWUP_PROPOSALS_PER_STUDENT_DAILY_MAX, templateName: env.REMINDER_TEMPLATE_NAME ?? null, quiet: parseQuiet(env.REMINDER_QUIET_HOURS), now: o.clock ?? (() => new Date()) }, log);
  // built only with LPU Live on; started only by index.ts when LPU_LIVE_ALERTS_ENABLED=true
  const link = lpuLink(env);
  const lpuAlerts = lpu && link ? new LpuAlertScheduler(store, lpu.source, { pollSeconds: 60, intervalMinutes: env.LPU_LIVE_ALERT_POLL_MINUTES, perTick: 3, dailyMax: env.LPU_LIVE_ALERTS_PER_STUDENT_DAILY_MAX, quiet: parseQuiet(env.REMINDER_QUIET_HOURS), templateName: env.REMINDER_TEMPLATE_NAME ?? null, link, now: o.clock ?? (() => new Date()) }, log) : null;
  return { worker, outbox, sender, router, dispatcher, providers, scheduler, followups, lpu, lpuAlerts };
}
