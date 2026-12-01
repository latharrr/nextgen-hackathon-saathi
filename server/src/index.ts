import { buildHttp, buildRuntime } from './app.js';
import { configSummary, loadEnv, secretValues, type Env } from './env.js';
import { MemoryStore } from './db/memory.js';
import { SupabaseStore } from './db/supabase.js';
import type { Store } from './db/store.js';
import { log } from './log.js';
import { setLiteralSecrets } from './redact.js';

export function loadDotEnv() {
  try {
    process.loadEnvFile('.env');
  } catch {
    /* no .env file: use the real environment */
  }
}

export function makeStore(env: Env): Store {
  if (env.SUPABASE_URL) return new SupabaseStore(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY!);
  log.warn('SUPABASE_URL not set: using the in-memory store. State is lost on restart (dev/demo only).');
  return new MemoryStore();
}

async function main() {
  loadDotEnv();
  let env: Env;
  try {
    env = loadEnv();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  setLiteralSecrets(secretValues(env));
  log.level = env.LOG_LEVEL;
  log.info(configSummary(env), 'config');
  if (env.NODE_ENV === 'production' && (env.WA_SEND_MODE === 'mock' || env.LLM_MODE === 'stub')) {
    log.warn({ WA_SEND_MODE: env.WA_SEND_MODE, LLM_MODE: env.LLM_MODE }, '!!! PRODUCTION WITH MOCK MODES: no real replies will be sent or generated !!!');
  }
  if (!env.googleOn) log.info('Google connect disabled (GOOGLE_* not set): Google tools answer "not configured" and /api/oauth/* returns 404');

  const store = makeStore(env);
  for (const phone of env.allowedPhones) await store.createStudent(phone, null);

  const http = buildHttp(env, store, log);
  const rt = buildRuntime(env, store, log);
  await http.listen({ port: env.PORT, host: env.HOST });
  log.info({ host: env.HOST, port: env.PORT }, 'saathi server listening');
  rt.worker.start();
  rt.outbox.start();
  if (env.REMINDERS_ENABLED) {
    rt.scheduler.start();
    log.info({ pollSeconds: env.REMINDER_POLL_SECONDS, quiet: env.REMINDER_QUIET_HOURS }, 'reminder scheduler started');
  } else log.info('reminder scheduler off (REMINDERS_ENABLED=false)');
  if (env.FOLLOWUPS_ENABLED) {
    rt.followups.start();
    log.info({ days: env.FOLLOWUP_DAYS }, 'follow-up proposals on (proposed only, never sent without a Yes)');
  }
  if (env.FOLLOWUP_DAYS_TEST_MINUTES) log.warn({ minutes: env.FOLLOWUP_DAYS_TEST_MINUTES }, '!!! FOLLOWUP_DAYS_TEST_MINUTES is set: follow-ups are proposed after MINUTES, not days (phone tests only) !!!');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down');
    await http.close().catch(() => {});
    await rt.scheduler.stop();
    await rt.followups.stop();
    await rt.worker.stop(12_000);
    await rt.outbox.stop();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

if (import.meta.url === `file://${process.argv[1]}`) void main();
