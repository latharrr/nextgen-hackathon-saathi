/**
 * LPU Live work runs off the chat worker: a Pomerado sign-in takes about 1.5 minutes, so the student gets "checking"
 * at once and the result arrives as its own WhatsApp message. One task per student at a time, a few at once overall,
 * the rest queued. A failing task never throws into the bot; it logs the error name only.
 */
import type { Log } from '../log.js';

export class LpuRunner {
  private active = new Set<string>();
  private queue: (() => Promise<void>)[] = [];
  private running = 0;
  private all = new Set<Promise<void>>();
  /** startDelayMs: the chat reply ("checking") is queued first, even when the task finishes at once (a cache hit). */
  constructor(private maxConcurrent: number, private log: Log, private startDelayMs = 2000) {}

  busy(studentId: string) {
    return this.active.has(studentId);
  }
  /** False when this student already has a task running or queued. */
  start(studentId: string, kind: string, task: () => Promise<void>, onError: () => Promise<void>): boolean {
    if (this.active.has(studentId)) return false;
    this.active.add(studentId);
    this.queue.push(async () => {
      try {
        await new Promise((ok) => setTimeout(ok, this.startDelayMs));
        await task();
      } catch (e) {
        this.log.warn({ kind, err: (e as Error).name }, 'lpu live task failed');
        await onError().catch(() => {});
      } finally {
        this.active.delete(studentId);
      }
    });
    this.pump();
    return true;
  }
  private pump() {
    while (this.running < this.maxConcurrent && this.queue.length) {
      const next = this.queue.shift()!;
      this.running++;
      const p = next().finally(() => {
        this.running--;
        this.all.delete(p);
        this.pump();
      });
      this.all.add(p);
    }
  }
  /** Tests and shutdown: wait until nothing is running or queued. */
  async idle() {
    while (this.all.size) await Promise.all([...this.all]);
  }
}
