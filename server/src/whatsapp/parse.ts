export type InboundEvent = {
  waMessageId: string;
  from: string; // E.164 with leading +
  waTimestamp: string; // ISO; kept as string so the queued JSON payload round-trips
  profileName?: string;
  phoneNumberId: string;
  kind: 'text' | 'unsupported' | 'ignored' | 'button' | 'image' | 'audio';
  text?: string;
  /** kind 'button': reply-button (or list) id and title, and the card message it answers (context.id). */
  buttonId?: string;
  buttonTitle?: string;
  contextId?: string;
  truncated?: boolean;
  unsupportedType?: string;
  mediaId?: string;
  /** kind 'image' | 'audio': declared type (checked against the bytes later), and audio's voice-note flag. */
  mime?: string;
  voice?: boolean;
};
export type StatusEvent = { waMessageId: string; status: 'sent' | 'delivered' | 'read' | 'failed'; phoneNumberId: string };

const MAX_TEXT = 4000;
const IGNORED = new Set(['reaction', 'system', 'ephemeral', 'unsupported', 'request_welcome', 'unknown']);
const STATUSES = new Set(['sent', 'delivered', 'read', 'failed']);

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

/** Never throws; anything malformed is skipped. */
export function parseWebhook(payload: unknown): { messages: InboundEvent[]; statuses: StatusEvent[] } {
  const messages: InboundEvent[] = [];
  const statuses: StatusEvent[] = [];
  try {
    for (const entry of arr(obj(payload).entry)) {
      for (const change of arr(obj(entry).changes)) {
        const value = obj(obj(change).value);
        const phoneNumberId = str(obj(value.metadata).phone_number_id) ?? '';
        const names = new Map<string, string>();
        for (const c of arr(value.contacts)) {
          const waId = str(obj(c).wa_id);
          const name = str(obj(obj(c).profile).name);
          if (waId && name) names.set(waId, name);
        }
        for (const raw of arr(value.messages)) {
          const m = obj(raw);
          const id = str(m.id);
          const fromDigits = str(m.from)?.replace(/\D/g, '');
          const ts = Number(str(m.timestamp));
          const type = str(m.type) ?? 'unknown';
          if (!id || !fromDigits || !Number.isFinite(ts)) continue;
          const ev: InboundEvent = {
            waMessageId: id,
            from: `+${fromDigits}`,
            waTimestamp: new Date(ts * 1000).toISOString(),
            phoneNumberId,
            profileName: names.get(fromDigits),
            kind: 'unsupported',
          };
          if (type === 'text') {
            const body = (str(obj(m.text).body) ?? '').trim();
            ev.kind = 'text';
            ev.text = body.slice(0, MAX_TEXT);
            if (body.length > MAX_TEXT) ev.truncated = true;
          } else if (type === 'interactive' && ['button_reply', 'list_reply'].includes(str(obj(m.interactive).type) ?? '')) {
            const it = obj(m.interactive);
            const reply = obj(it[str(it.type)!]);
            ev.kind = 'button';
            ev.buttonId = (str(reply.id) ?? '').slice(0, 256);
            ev.buttonTitle = (str(reply.title) ?? '').slice(0, 100);
            ev.contextId = str(obj(m.context).id);
          } else if (type === 'image' || type === 'audio') {
            // a media reference only, never bytes; the caption is the student's own text
            const media = obj(m[type]);
            ev.kind = type;
            ev.mediaId = str(media.id);
            ev.mime = str(media.mime_type)?.slice(0, 100);
            if (type === 'image') ev.text = (str(media.caption) ?? '').trim().slice(0, MAX_TEXT);
            else ev.voice = media.voice === true;
          } else if (IGNORED.has(type)) {
            ev.kind = 'ignored';
            ev.unsupportedType = type;
          } else {
            ev.unsupportedType = type;
            ev.mediaId = str(obj(m[type]).id);
          }
          messages.push(ev);
        }
        for (const raw of arr(value.statuses)) {
          const s = obj(raw);
          const id = str(s.id);
          const status = str(s.status);
          if (id && status && STATUSES.has(status)) statuses.push({ waMessageId: id, status: status as StatusEvent['status'], phoneNumberId });
        }
      }
    }
  } catch {
    return { messages: [], statuses: [] };
  }
  return { messages, statuses };
}
