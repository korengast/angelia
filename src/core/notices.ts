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
  at: number; lineIds: Set<string>;
};
/** What `angelia notify` asks for: the targets as given, a name for each (in order), and the text. */
export type NoticeRequest = { targets: string[]; names?: string[]; text: string };
/** A target's status after a yes: how far the send got (sentStatus), `failed`, or `skipped` (daily cap). */
export const NOTICE_STATUSES = ['sent', 'acked', 'delivered', 'read', 'failed', 'skipped'] as const;
export type NoticeStatus = (typeof NOTICE_STATUSES)[number];
/** The longest notify text. */
export const NOTICE_TEXT_MAX = 4000;
export const WAITING_ERROR = 'a notification is already waiting for an answer in this chat';
export type Result = { target: Target; status: NoticeStatus; error?: string };
export type LedgerRow = {
  id: string; at: number; profile: string; chat: string; requester: string;
  sha256: string; length: number; answer: 'yes' | 'no' | 'expired' | 'failed';
  /** A send row has `target` and `status`; a `no`, `expired` or `failed` row (the preview could not be posted) has `targets` only. */
  target?: string; status?: NoticeStatus; error?: string; targets?: string[];
};
type Send = (t: Target) => Promise<Exclude<NoticeStatus, 'skipped'>>;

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
/** A number target as people write it: `+<digits>`. */
export const phoneOf = (t: Pick<Target, 'jid'>): string => `+${t.jid.split('@')[0]}`;
const label = (t: Target): string => t.group ? group(t) : t.name ? `${t.name} (${phoneOf(t)})` : phoneOf(t);
const short = (t: Target): string => t.group ? group(t) : t.name ?? phoneOf(t);

/** How the chat of the request answers: `dm` takes a bare word; `group` a reply or `yes <id>`; `tag`
 *  (a group with mention: required) a reply, or `yes <id>` that tags the bot, or the gate drops it. */
export type AnswerForm = 'dm' | 'group' | 'tag';
const HOW: Record<AnswerForm, (id: string) => string> = {
  dm: () => 'Reply yes to send, or no to cancel.',
  group: (id) => `Reply to this message with yes to send or no to cancel, or write yes ${id} or no ${id}.`,
  tag: (id) => `Reply to this message with yes to send or no to cancel, or tag me and write yes ${id} or no ${id}.`,
};

export const previewLine = (n: Notice, approveMs: number, form: AnswerForm): string =>
  `📨 Notification ${n.id} to ${n.targets.map(label).join(', ')}:\n"${n.text}"\n${HOW[form](n.id)}`
  + ` It expires in ${Math.max(1, Math.round(approveMs / 60_000))} minutes.`;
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
  /** Targets of requests waiting or being sent, not yet counted: the cap counts them (a send moves one into count). */
  private held = new Map<Notice, number>();
  constructor(private o: { file: string; now?: () => number; dailyCap: number; gapMs: number; approveMs: number; onExpire: (n: Notice) => void; log?: (l: string) => void }) {
    this.now = o.now ?? Date.now;
    this.sentToday();
    // The gap holds across a restart: the newest send row is the last send.
    this.lastSend = this.rows().reduce((m, r) => (r.target && r.status !== 'skipped' && r.at > m ? r.at : m), 0);
  }

  get approveMs(): number { return this.o.approveMs; }

  /** A ledger write that fails is logged, never thrown: the expired line and the rest of a dispatch still go. */
  private row(n: Notice, answer: LedgerRow['answer'], extra: Partial<LedgerRow>): void {
    const row: LedgerRow = { id: n.id, at: this.now(), profile: n.profile, chat: n.chat, requester: n.requester, sha256: createHash('sha256').update(n.text).digest('hex'), length: n.text.length, answer, ...extra };
    try { appendFileSync(this.o.file, JSON.stringify(row) + '\n', { mode: 0o600 }); } catch (e) { this.o.log?.(`notify ${n.id} ledger write failed: ${(e as Error).message}`); }
  }

  /** Nothing was asked (a target check refused it): drop it and its hold, no row. */
  release(n: Notice): void {
    const w = this.waiting.get(n.chat);
    if (w?.n === n) { clearTimeout(w.timer); this.waiting.delete(n.chat); }
    this.held.delete(n);
  }

  /** The requester said no, or the preview could not be posted (`failed`): drop it and write the row. */
  cancel(n: Notice, answer: 'no' | 'failed' = 'no'): void {
    this.release(n);
    this.row(n, answer, { targets: n.targets.map((t) => t.key) });
  }

  /** Throws 429 when this chat already has a request waiting, or when its targets, with every target
   *  sent today and every one another request holds, would pass the daily cap. */
  open(r: Omit<Notice, 'id' | 'at' | 'lineIds'>): Notice {
    if (this.waiting.has(r.chat)) throw new NoticeError(429, WAITING_ERROR);
    const held = [...this.held.values()].reduce((a, b) => a + b, 0);
    if (this.sentToday() + held + r.targets.length > this.o.dailyCap) throw new NoticeError(429, `daily cap of ${this.o.dailyCap} notifications reached`);
    let id: string;
    do id = randomBytes(4).toString('hex'); while (!/\d/.test(id)); // the permission-reply pattern needs a digit
    const n: Notice = { ...r, id, at: this.now(), lineIds: new Set() };
    const timer = setTimeout(() => {
      if (this.waiting.get(n.chat)?.n !== n) return;
      this.waiting.delete(n.chat);
      this.held.delete(n);
      this.row(n, 'expired', { targets: n.targets.map((t) => t.key) });
      this.o.onExpire(n);
    }, this.o.approveMs);
    timer.unref();
    this.waiting.set(n.chat, { n, timer });
    this.held.set(n, n.targets.length);
    return n;
  }

  waitingIn(chat: string): Notice | undefined { return this.waiting.get(chat)?.n; }

  markLine(id: string, messageId: string): void {
    for (const { n } of this.waiting.values()) if (n.id === id) n.lineIds.add(messageId);
  }

  answer(chat: string, a: { sender: string; isGroup: boolean; replyTo?: string; id?: string; bare: boolean }): Notice | undefined {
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
      this.held.set(n, (this.held.get(n) ?? 1) - 1); // counted now (or skipped): no longer held
      this.row(n, 'yes', { target: t.key, status: r.status, ...(r.error ? { error: r.error } : {}) });
      log?.(`notify ${n.id} ${t.key}: ${r.status}${r.error ? ` (${r.error})` : ''}`);
      out.push(r);
    }
    this.held.delete(n);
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
