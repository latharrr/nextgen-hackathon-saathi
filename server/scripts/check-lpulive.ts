/**
 * One real end-to-end read of LPU Live through Pomerado, for the owner (OWNER_PHONE, the login saved on the owner's
 * Pomerado account). Uses server/.env. Calls the real API, never writes anything anywhere (an in-memory store), and
 * prints counts, field names and timings only: no message text, no names, no ids, no key.
 *   npm run check:lpulive
 */
import pino from 'pino';
import { makeLpu } from '../src/app.js';
import { MemoryStore } from '../src/db/memory.js';
import { loadEnv } from '../src/env.js';
import { loadDotEnv } from '../src/index.js';

loadDotEnv();
const env = loadEnv();
if (!env.OWNER_PHONE) throw new Error('set OWNER_PHONE in server/.env');
const store = new MemoryStore();
const kit = makeLpu(env, store, pino({ level: 'silent' }), { startDelayMs: 0 });
if (!kit) throw new Error('POMERADO_API_KEY, POMERADO_TOOL_LPU_GROUPS and LPU_LIVE_ENC_KEY (or TOKEN_ENC_KEY) must be set');
const s = await store.createStudent(env.OWNER_PHONE, null);
console.log('owner login:', (await kit.source.adoptOwner(s.id)) ? 'found' : 'NOT FOUND');
let t = Date.now();
const groups = await kit.source.listGroups(s.id);
console.log(`listGroups: ${groups.ok ? `${groups.value.length} groups` : `failed (${groups.fail})`} in ${Math.round((Date.now() - t) / 1000)} s`);
if (groups.ok && groups.value[0]) {
  console.log('group codes look like:', groups.value.map((g) => (/^[A-Z]{2,5}\d{2,4}/.test(g.code) ? 'COURSE' : g.code ? 'OTHER' : 'NONE')).join(' '));
  t = Date.now();
  const m = await kit.source.getGroupMessages(s.id, groups.value[0].id, 14);
  console.log(`getGroupMessages(first group, 14 days): ${m.ok ? `${m.value.length} messages (${m.value.filter((x) => x.role === 'staff').length} staff)` : `failed (${m.fail})`} in ${Math.round((Date.now() - t) / 1000)} s`);
}
