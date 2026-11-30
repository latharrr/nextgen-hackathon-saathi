import { z } from 'zod';

const E164 = /^\+[1-9]\d{7,14}$/;
const csv = (s: string | undefined) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const int = (d: number) => z.coerce.number().int().positive().default(d);
const opt = z.string().optional().transform((v) => (v ? v : undefined));

export const WA_CONFIRM = 'I_UNDERSTAND_THIS_SENDS_REAL_MESSAGES';
export const LLM_CONFIRM = 'I_UNDERSTAND_THIS_SPENDS_MONEY';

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
    for (const p of csv(e.ALLOWED_PHONES)) need(E164.test(p), 'ALLOWED_PHONES', 'every entry must be E.164 like +919812345678');
  });

export type Env = z.infer<typeof schema> & { allowedPhones: string[]; coarenaOn: boolean };

/** Throws with variable NAMES only, never values. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const r = schema.safeParse(source);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`Invalid environment:\n${[...new Set(lines)].join('\n')}`);
  }
  const e = r.data;
  return { ...e, allowedPhones: csv(e.ALLOWED_PHONES), coarenaOn: e.COARENA_ENABLED && !!e.COARENA_API_KEY && !!e.COARENA_MODEL };
}

export function configSummary(e: Env): Record<string, string | number | boolean> {
  const set = (v: unknown) => (v ? 'yes' : 'no');
  return {
    NODE_ENV: e.NODE_ENV,
    WA_SEND_MODE: e.WA_SEND_MODE,
    LLM_MODE: e.LLM_MODE,
    WA_GRAPH_VERSION: e.WA_GRAPH_VERSION,
    ANTHROPIC_MODEL: e.ANTHROPIC_MODEL,
    COARENA_FALLBACK: e.coarenaOn ? `on (${e.COARENA_MODEL})` : 'off',
    STORE: e.SUPABASE_URL ? 'supabase' : 'memory',
    WA_TOKEN_set: set(e.WA_TOKEN),
    ANTHROPIC_API_KEY_set: set(e.ANTHROPIC_API_KEY),
    COARENA_API_KEY_set: set(e.COARENA_API_KEY),
    SUPABASE_SERVICE_KEY_set: set(e.SUPABASE_SERVICE_KEY),
    ALLOWED_PHONES_count: e.allowedPhones.length,
  };
}

/** Literal secret values, so redactText() can scrub them from free text. */
export const secretValues = (e: Env) =>
  [e.WA_TOKEN, e.WA_APP_SECRET, e.WA_VERIFY_TOKEN, e.ANTHROPIC_API_KEY, e.COARENA_API_KEY, e.SUPABASE_SERVICE_KEY, e.SIGNUP_CODE_PEPPER, e.PHONE_HASH_PEPPER].filter(
    (v): v is string => !!v && v.length >= 8,
  );
