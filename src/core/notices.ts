/**
 * Notify: a send-only WhatsApp message an agent asks for, held until the requester answers yes.
 * Waiting requests live in memory only. The ledger (one JSON row per target, never the text) backs
 * the instance-wide daily cap.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';

export type Target = { key: string; jid: string; name?: string; group: boolean };
export type Notice = {
  id: string; chat: string; profile: string; requester: string; targets: Target[]; text: string;
  at: number; lineIds: Set<string>; approveMin: number;
};
export type Result = { target: Target; status: string; error?: string };
export type LedgerRow = {
  id: string; at: number; profile: string; chat: string; requester: string;
  sha256: string; length: number; answer: 'yes' | 'no' | 'expired';
  /** A send row has `target` and `status`; a `no` or `expired` row has `targets` only. */
  target?: string; status?: string; error?: string; targets?: string[];
};
type Send = (t: Target) => Promise<'sent' | 'acked' | 'delivered' | 'read' | 'failed'>;

export class NoticeError extends Error {
  constructor(public status: 400 | 403 | 404 | 429, message: string) { super(message); }
}

const BAD = 'a target is whatsapp:<8 to 15 digits, no + and no leading 0> (for example whatsapp:972521234567) or whatsapp:<id>@g.us';

export function parseTargets(raw: string[], groups: boolean, max: number): Target[] {
  if (!raw.length) throw new NoticeError(400, BAD);
  if (raw.length > max) throw new NoticeError(400, `at most ${max} targets`);
  return raw.map((r) => {
    const phone = /^whatsapp:([1-9]\d{7,14})$/.exec(r);
    if (phone) return { key: r, jid: `${phone[1]}@s.whatsapp.net`, group: false };
    const grp = /^whatsapp:([\w.-]+@g\.us)$/.exec(r);
    if (!grp) throw new NoticeError(400, BAD);
    if (!groups) throw new NoticeError(400, 'group targets are not enabled for this profile');
    return { key: r, jid: grp[1], group: true };
  });
}

// A named group always shows its id too, as a named person shows the number: a wrong name cannot hide a wrong target.
const group = (t: Target): string => t.name ? `${t.name} (${t.jid.replace(/@g\.us$/, '')})` : t.jid;
const label = (t: Target): string => t.group ? group(t) : t.name ? `${t.name} (+${t.jid.split('@')[0]})` : `+${t.jid.split('@')[0]}`;
const short = (t: Target): string => t.group ? group(t) : t.name ?? `+${t.jid.split('@')[0]}`;

export const previewLine = (n: Notice): string =>
  `📨 Notification ${n.id} to ${n.targets.map(label).join(', ')}:\n"${n.text}"\nReply yes to send, or no to cancel. It expires in ${n.approveMin} minutes.`;
export const reportLine = (n: Notice, r: Result[]): string =>
  `📨 Notification ${n.id}: sent to ${r.filter((x) => x.status !== 'failed' && x.status !== 'skipped').length} of ${r.length}. `
  + r.map((x) => `${short(x.target)}: ${x.status}${x.error ? ` (${x.error})` : ''}.`).join(' ');
export const expiredLine = (n: Notice): string => `📨 Notification ${n.id} expired with no answer. Nothing was sent.`;
export const cancelLine = (n: Notice): string => `📨 Notification ${n.id} cancelled. Nothing was sent.`;

export class NoticeBook {
  private waiting = new Map<string, { n: Notice; timer: NodeJS.Timeout }>();
  private now: () => number;
  private lastSend = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private day = '';
  private count = 0;
  constructor(private o: { file: string; now?: () => number; dailyCap: number; gapMs: number; approveMs: number; onExpire: (n: Notice) => void }) {
    this.now = o.now ?? Date.now;
    this.sentToday();
  }

  private row(n: Notice, answer: LedgerRow['answer'], extra: Partial<LedgerRow>): void {
    const row: LedgerRow = { id: n.id, at: this.now(), profile: n.profile, chat: n.chat, requester: n.requester, sha256: createHash('sha256').update(n.text).digest('hex'), length: n.text.length, answer, ...extra };
    appendFileSync(this.o.file, JSON.stringify(row) + '\n', { mode: 0o600 });
  }

  /** The requester said no (or the caller drops the request): drop it if still waiting and write the row. */
  cancel(n: Notice): void {
    const w = this.waiting.get(n.chat);
    if (w?.n === n) { clearTimeout(w.timer); this.waiting.delete(n.chat); }
    this.row(n, 'no', { targets: n.targets.map((t) => t.key) });
  }

  open(r: Omit<Notice, 'id' | 'at' | 'lineIds' | 'approveMin'>): Notice {
    if (this.waiting.has(r.chat)) throw new NoticeError(429, 'a notification is already waiting for an answer in this chat');
    if (this.sentToday() + r.targets.length > this.o.dailyCap) throw new NoticeError(429, `daily cap of ${this.o.dailyCap} notifications reached`);
    let id: string;
    do id = randomBytes(4).toString('hex'); while (!/\d/.test(id)); // the permission-reply pattern needs a digit
    const n: Notice = { ...r, id, at: this.now(), lineIds: new Set(), approveMin: Math.round(this.o.approveMs / 60_000) };
    const timer = setTimeout(() => {
      if (this.waiting.get(n.chat)?.n !== n) return;
      this.waiting.delete(n.chat);
      this.row(n, 'expired', { targets: n.targets.map((t) => t.key) });
      this.o.onExpire(n);
    }, this.o.approveMs);
    timer.unref();
    this.waiting.set(n.chat, { n, timer });
    return n;
  }

  waitingIn(chat: string): Notice | undefined { return this.waiting.get(chat)?.n; }

  markLine(id: string, messageId: string): void {
    for (const { n } of this.waiting.values()) if (n.id === id) n.lineIds.add(messageId);
  }

  answer(chat: string, a: { sender: string; isGroup: boolean; replyTo?: string; id?: string; bare: boolean }, _allow: boolean): Notice | undefined {
    const w = this.waiting.get(chat);
    if (!w || a.sender !== w.n.requester) return undefined;
    const ok = (a.replyTo !== undefined && w.n.lineIds.has(a.replyTo)) || a.id === w.n.id || (!a.isGroup && a.bare);
    if (!ok) return undefined;
    clearTimeout(w.timer);
    this.waiting.delete(chat);
    return w.n;
  }

  /** One dispatch at a time, so the gap and the cap hold across requests that answer together. */
  dispatch(n: Notice, send: Send, log?: (l: string) => void): Promise<Result[]> {
    const run = this.chain.then(() => this.run(n, send, log));
    this.chain = run.catch(() => {});
    return run;
  }

  private async run(n: Notice, send: Send, log?: (l: string) => void): Promise<Result[]> {
    const out: Result[] = [];
    for (const t of n.targets) {
      let r: Result;
      if (this.sentToday() >= this.o.dailyCap) r = { target: t, status: 'skipped', error: 'daily cap' };
      else {
        const wait = this.lastSend + this.o.gapMs - this.now();
        if (this.lastSend && wait > 0) await new Promise((res) => setTimeout(res, wait));
        try { r = { target: t, status: await send(t) }; } catch (e) { r = { target: t, status: 'failed', error: (e as Error).message }; }
        this.lastSend = this.now(); // set after the ack wait, so the real gap is at least gapMs
        this.count++;
      }
      this.row(n, 'yes', { target: t.key, status: r.status, ...(r.error ? { error: r.error } : {}) });
      log?.(`notify ${n.id} ${t.key}: ${r.status}${r.error ? ` (${r.error})` : ''}`);
      out.push(r);
    }
    return out;
  }

  private rows(): LedgerRow[] {
    if (!existsSync(this.o.file)) return [];
    return readFileSync(this.o.file, 'utf8').split('\n').flatMap((l) => { try { return l ? [JSON.parse(l) as LedgerRow] : []; } catch { return []; } });
  }

  sentToday(): number {
    const day = new Date(this.now()).toDateString();
    if (day !== this.day) {
      this.day = day;
      this.count = this.rows().filter((r) => r.target && r.status !== 'skipped' && new Date(r.at).toDateString() === day).length;
    }
    return this.count;
  }

  list(n: number): LedgerRow[] { return this.rows().slice(-n); }
}
