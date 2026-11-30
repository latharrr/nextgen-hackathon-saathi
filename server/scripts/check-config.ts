/** Prints modes, model ids and Graph version, and whether each key is set (never the values). */
import { configSummary, loadEnv } from '../src/env.js';
import { loadDotEnv } from '../src/index.js';

loadDotEnv();
const env = loadEnv();
console.table(configSummary(env));
console.log('Re-check before first live use:');
console.log('  models:  https://platform.claude.com/docs/en/about-claude/models/overview');
console.log('  graph:   https://developers.facebook.com/documentation/business-messaging/whatsapp/changelog/');
console.log('  coarena: curl https://coarena.ai/api/v1/models  (pick a free-tier id for COARENA_MODEL)');
