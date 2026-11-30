import { pino } from 'pino';

export const log = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-hub-signature-256"]',
      'headers.authorization',
      '*.token',
      '*.apiKey',
      '*.authorization',
      '*.WA_TOKEN',
      '*.WA_APP_SECRET',
      '*.ANTHROPIC_API_KEY',
      '*.COARENA_API_KEY',
      '*.GOOGLE_CLIENT_SECRET',
      '*.TOKEN_ENC_KEY',
      '*.refresh_token',
      '*.access_token',
      '*.SUPABASE_SERVICE_KEY',
      '*.SIGNUP_CODE_PEPPER',
      '*.PHONE_HASH_PEPPER',
      '*.encrypted_token',
    ],
    censor: '[REDACTED]',
  },
});
export type Log = typeof log;
