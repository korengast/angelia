import type { DeliveryStatus } from '../../core/session/notes.js';

/** How long a confirmed send waits for the server's ack before it reports `sent` (no answer yet). */
export const ACK_WAIT_MS = 10_000;

/**
 * What WhatsApp said of the messages this daemon sent: the server's ack (or refusal) of each, and
 * later receipts. Baileys resolves `sendMessage` once the stanza is written to the socket, before the
 * server answers, so a half-dead socket takes a message and loses it with no error. A send that asks
 * to be confirmed waits here for the server's own ack. Ids only, in memory, bounded.
 */
export class Acks {
  private readonly known = new Map<string, DeliveryStatus>();
  /** The server's error code of a refused message (463, 479, …): not secret, and it says why. */
  private readonly codes = new Map<string, string>();
  private readonly waiting = new Map<string, Set<(s: DeliveryStatus) => void>>();
  constructor(private readonly onStatus?: (chat: string, id: string, status: DeliveryStatus) => void, private readonly max = 1000) {}

  /** The platform said `status` of message `id` in `chat`. */
  report(chat: string, id: string, status: DeliveryStatus, code?: string): void {
    if (!id) return;
    this.known.delete(id);
    this.known.set(id, status);
    if (code) this.codes.set(id, code);
    while (this.known.size > this.max) { const old = this.known.keys().next().value!; this.known.delete(old); this.codes.delete(old); }
    for (const f of this.waiting.get(id) ?? []) f(status);
    this.waiting.delete(id);
    this.onStatus?.(chat, id, status);
  }

  /** The latest status reported of `id`, if any. */
  statusOf(id: string): DeliveryStatus | undefined { return this.known.get(id); }

  /** The server's error code for a refused `id`, if it gave one. */
  codeOf(id: string): string | undefined { return this.codes.get(id); }

  /** Waiters on ids, for tests: an id whose wait timed out is not kept. */
  get pending(): number { return this.waiting.size; }

  /** The server's answer on `id`, or `sent` when none came within `ms`. */
  wait(id: string, ms = ACK_WAIT_MS): Promise<DeliveryStatus> {
    const was = this.known.get(id);
    if (was && was !== 'sent') return Promise.resolve(was);
    return new Promise((done) => {
      const timer = setTimeout(() => {
        const set = this.waiting.get(id);
        set?.delete(f);
        if (set && !set.size) this.waiting.delete(id);
        done('sent');
      }, ms);
      // Not unref'd: a send awaiting its ack is live work. Unref'd, a process with nothing else open
      // (a CLI send, a test) exits with the send's promise pending instead of reporting `sent`.
      const f = (s: DeliveryStatus) => { clearTimeout(timer); done(s); };
      const set = this.waiting.get(id) ?? new Set();
      set.add(f);
      this.waiting.set(id, set);
    });
  }
}

/** Baileys' WebMessageInfo.Status as ours: 0 ERROR, 2 SERVER_ACK, 3 DELIVERY_ACK, 4 READ, 5 PLAYED. */
export function waStatus(n: unknown): DeliveryStatus | undefined {
  switch (Number(n)) {
    case 0: return 'failed';
    case 2: return 'acked';
    case 3: return 'delivered';
    case 4: case 5: return 'read';
    default: return undefined;
  }
}
