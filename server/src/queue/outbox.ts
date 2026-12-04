import type { CardButtons, OutboxRow, Store } from '../db/store.js';
import type { Log } from '../log.js';
import { maskPhone, redactText } from '../redact.js';
import { GRAPH, RecipientRefused, type SendResult, type WhatsAppSender } from '../whatsapp/send.js';

const LEASE_SECONDS = 30;
const MAX_ATTEMPTS = 3;
const BACKOFF = [5, 30, 120];

/**
 * Delivers outbox rows. WhatsApp has no idempotency key, so anything where acceptance is unknown
 * becomes 'unknown' and is never auto-resent: a duplicate message is worse than a lost one.
 */
export class OutboxSender {
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private inFlight: Promise<unknown> | null = null;
  constructor(private store: Store, private sender: WhatsAppSender, private log: Log) {}

  start(pollMs = 500) {
    const tick = async () => {
      if (this.stopping) return;
      try {
        while (!this.stopping && (await this.tick())) { /* drain */ }
      } catch (e) {
        this.log.error({ err: redactText((e as Error).message) }, 'outbox tick failed');
      }
      if (!this.stopping) this.timer = setTimeout(tick, pollMs);
    };
    this.timer = setTimeout(tick, 0);
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    await this.inFlight;
  }

  async tick(): Promise<boolean> {
    for (const row of await this.store.expireStuckSending()) await this.flagUnknown(row, 'stuck in sending past lease');
    const row = await this.store.claimOutbox(LEASE_SECONDS);
    if (!row) return false;
    // parts of one reply go strictly in order: a later part waits while an earlier one is queued or sending
    if (await this.store.earlierPartPending(row)) {
      await this.store.deferOutbox(row.id, 2);
      return true; // other rows may still be ready
    }
    this.inFlight = this.deliver(row);
    await this.inFlight;
    this.inFlight = null;
    return true;
  }

  private async deliver(row: OutboxRow) {
    let r: SendResult;
    try {
      if (row.kind === 'template') r = await this.sender.sendTemplate(row.to_phone, row.template_name ?? '', 'en', (row.template_params as string[] | null) ?? [], { outboxId: row.id });
      else if (row.kind === 'interactive') r = await this.sender.sendInteractive(row.to_phone, row.body ?? '', (row.template_params as CardButtons).buttons, { outboxId: row.id });
      else r = await this.sender.sendText(row.to_phone, row.body ?? '', { outboxId: row.id, kind: row.kind === 'signup' ? 'signup' : 'text' });
    } catch (e) {
      const refused = e instanceof RecipientRefused;
      this.log.error({ outbox: row.id, to: maskPhone(row.to_phone), refused }, 'send threw before HTTP');
      return this.store.updateOutbox(row.id, { status: 'failed', last_error: refused ? 'recipient_refused' : redactText((e as Error).message).slice(0, 200) });
    }

    switch (r.kind) {
      case 'sent':
        await this.store.updateOutbox(row.id, { status: 'sent', wa_message_id: r.waMessageId, last_error: null });
        // inbox replies: the student gets the text, the history keeps only the placeholder
        const override = row.kind === 'text' && row.template_params && !Array.isArray(row.template_params) && 'historyBody' in row.template_params ? row.template_params.historyBody : undefined;
        await this.store.insertMessage({ student_id: row.student_id, direction: 'out', wa_message_id: r.waMessageId, kind: row.kind, body: override !== undefined ? override || null : row.body ?? null, ...(row.kind === 'interactive' ? { meta: { approval_id: (row.template_params as CardButtons).approvalId, buttons: (row.template_params as CardButtons).buttons } } : {}) });
        if (row.kind === 'interactive' && row.student_id) await this.store.markCardShown((row.template_params as CardButtons).approvalId, row.student_id, r.waMessageId);
        return;
      case 'rejected':
        if (r.windowClosed) return this.store.updateOutbox(row.id, { status: 'blocked_window', last_error: 'template required (131047)' });
        if (r.code === GRAPH.RECIPIENT_NOT_ALLOWED) {
          this.log.info({ outbox: row.id, to: maskPhone(row.to_phone) }, 'recipient not on test-number allow list');
          return this.store.updateOutbox(row.id, { status: 'failed', last_error: 'recipient_not_allowed' });
        }
        this.log.warn({ outbox: row.id, code: r.code }, 'send rejected');
        return this.store.updateOutbox(row.id, { status: 'failed', last_error: `graph_${r.code ?? 'unknown'}` });
      case 'retryable':
        if (row.attempts < MAX_ATTEMPTS) return this.store.updateOutbox(row.id, { status: 'queued', last_error: r.message, retry_in_seconds: BACKOFF[row.attempts - 1] ?? 120 });
        return this.store.updateOutbox(row.id, { status: 'failed', last_error: `retries exhausted: ${r.message}` });
      case 'unknown':
        await this.store.updateOutbox(row.id, { status: 'unknown', last_error: r.message });
        return this.flagUnknown(row, r.message);
    }
  }

  private async flagUnknown(row: OutboxRow, why: string) {
    this.log.warn({ outbox: row.id, to: maskPhone(row.to_phone), why }, 'outbox row in unknown state; not resending');
    await this.store.insertAudit({ student_id: row.student_id, job_id: row.job_id, tool: 'outbox', level: 'system', input_summary: `outbox ${row.id}`, result_summary: `unknown: ${why}`.slice(0, 200), ok: false, error_code: 'send_unknown' });
  }
}
