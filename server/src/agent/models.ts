import type { Store } from '../db/store.js';
import type { Log } from '../log.js';
import { PermanentError, TransientError, type ModelRequest, type ModelResponse, type Provider } from './types.js';

const CIRCUIT_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 60_000;
const MAX_RETRY_AFTER_MS = 5_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Primary with one retry, optional fallback, circuit breaker. Tools are never re-run here: the loop owns them. */
export class ModelRouter {
  private failures = 0;
  private openUntil = 0;
  constructor(private primary: Provider, private fallback: Provider | null, private store: Store, private log: Log) {}

  async call(req: ModelRequest, at: { jobId: number; studentId: string }): Promise<ModelResponse> {
    const skipPrimary = this.fallback && Date.now() < this.openUntil;
    if (!skipPrimary) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await this.primary.call(req);
          this.failures = 0;
          await this.usage(r, at, true);
          return r;
        } catch (e) {
          if (e instanceof PermanentError || req.signal.aborted) throw e;
          this.log.warn({ provider: this.primary.name, err: (e as Error).message, attempt }, 'model call failed');
          if (attempt === 0) await sleep(Math.min((e as TransientError).retryAfterMs ?? 500, MAX_RETRY_AFTER_MS));
        }
      }
      this.failures++;
      if (this.fallback && this.failures >= CIRCUIT_THRESHOLD) this.openUntil = Date.now() + CIRCUIT_OPEN_MS;
      if (!this.fallback) throw new TransientError(`${this.primary.name} unavailable`);
    }
    const fb = this.fallback!;
    try {
      const r = await fb.call(req); // adapter turns other-provider blocks into plain text
      this.log.info({ provider: fb.name }, 'answered by fallback');
      await this.usage(r, at, true);
      return r;
    } catch (e) {
      const err = e as TransientError;
      // A fallback 429 means stop, not "fall further": the job retries after backoff.
      if (err.status === 429) this.log.warn({ provider: fb.name, retryAfterMs: err.retryAfterMs }, 'fallback rate limited');
      throw new TransientError(`${fb.name} failed: ${err.message}`);
    }
  }

  private usage(r: ModelResponse, at: { jobId: number; studentId: string }, ok: boolean) {
    return this.store
      .insertModelUsage({ student_id: at.studentId, job_id: at.jobId, provider: r.provider, model: r.model, input_tokens: r.usage.input, output_tokens: r.usage.output, ok })
      .catch((e) => this.log.warn({ err: (e as Error).message }, 'model_usage insert failed'));
  }
}
