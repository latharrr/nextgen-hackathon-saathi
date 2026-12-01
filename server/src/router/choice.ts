import { createHmac } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import type { AgentTurn, FrontStore } from './types.js';

const HISTORY_CAP = 20;
const SEEN_CAP = 2000;

type Data = { choices: Record<string, string>; history: Record<string, AgentTurn[]>; seen: string[] };

/**
 * JSON file store: no database change. Phones are HMAC-hashed with a secret pepper, so the file holds no numbers.
 * Writes are serialized and atomic (tmp + rename). History key is `${agentId}:${hash}`: one agent never reads another's.
 */
export class FileFrontStore implements FrontStore {
  private data: Data | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private file: string | null, private pepper: string) {}

  private key(phone: string) {
    return createHmac('sha256', this.pepper).update(phone).digest('hex').slice(0, 32);
  }
  private async load(): Promise<Data> {
    if (this.data) return this.data;
    let d: Data = { choices: {}, history: {}, seen: [] };
    if (this.file) {
      try {
        d = { ...d, ...(JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<Data>) };
      } catch {
        /* first run or unreadable file: start empty, never crash the webhook */
      }
    }
    return (this.data = d);
  }
  private save(): Promise<void> {
    const run = async () => {
      if (!this.file || !this.data) return;
      await fs.mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.data), { mode: 0o600 });
      await fs.rename(tmp, this.file);
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  async getChoice(phone: string) {
    return (await this.load()).choices[this.key(phone)] ?? null;
  }
  async setChoice(phone: string, agentId: string) {
    (await this.load()).choices[this.key(phone)] = agentId;
    await this.save();
  }
  async history(agentId: string, phone: string) {
    return [...((await this.load()).history[`${agentId}:${this.key(phone)}`] ?? [])];
  }
  async append(agentId: string, phone: string, turns: AgentTurn[]) {
    const d = await this.load();
    const k = `${agentId}:${this.key(phone)}`;
    d.history[k] = [...(d.history[k] ?? []), ...turns].slice(-HISTORY_CAP);
    await this.save();
  }
  async wasSeen(id: string) {
    return (await this.load()).seen.includes(id);
  }
  async markSeen(id: string) {
    const d = await this.load();
    if (d.seen.includes(id)) return;
    d.seen.push(id);
    if (d.seen.length > SEEN_CAP) d.seen.splice(0, d.seen.length - SEEN_CAP);
    await this.save();
  }
}
