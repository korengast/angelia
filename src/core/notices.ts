/**
 * Notify: a send-only WhatsApp message an agent asks for, held until the requester answers yes.
 * Waiting requests live in memory only. The ledger (one JSON row per target, never the text) backs
 * the daily caps, the gap across a restart, and the report of a dispatch a restart cut.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { cleanName } from './types.js';

export type Target = { key: string; jid: string; name?: string; group: boolean };
export type Notice = {
  id: string; chat: string; profile: string; requester: string; targets: Target[]; text: string;
  at: number; lineIds: Set<string>;
  /** Notify's later lines about it while it waits: a bare word that replies to one is still a bare word for it. */
  followIds: Set<string>;
  /** When the preview was in the chat (the platform's time where the send gave one): unset, nothing answers it. */
  shownAt?: number;
  /** The requester or an owner stopped the sends: the targets not reached yet are skipped. */
  stopped?: boolean;
  /** A line other than notify's own went to the chat after the preview (the agent's question, say): a
   *  bare word may be meant for it, so only a reply to the preview or the id answers from then on. */
  spokenAfter?: boolean;
  /** The agent's answer to a recipient for the requester's own swipe-reply to their relayed line
   *  (Orchestrator.answerNotice): sent with no yes, and only while the reply window is still open. `msg`: that reply's message id. */
  relay?: { msg: string };
};
type NewNotice = Omit<Notice, 'id' | 'at' | 'lineIds' | 'followIds' | 'shownAt' | 'stopped'>;
/** What `angelia notify` asks for: the targets as given, a name for each (in order), and the text. `answer`:
 *  the code of the running turn's swipe-reply, to send its one recipient the text with no yes (`--answer`). */
export type NoticeRequest = { targets: string[]; names?: string[]; text: string; answer?: string };
/** A target's status after a yes: how far the send got (sentStatus), `failed`, `unreachable` (not on
 *  WhatsApp, not a member: nothing sent), or `skipped` (stopped, a daily cap). */
export const NOTICE_STATUSES = ['sent', 'acked', 'delivered', 'read', 'failed', 'unreachable', 'skipped'] as const;
export type NoticeStatus = (typeof NOTICE_STATUSES)[number];
/** The longest notify text. */
export const NOTICE_TEXT_MAX = 4000;
export const WAITING_ERROR = 'a notification is already waiting for an answer in this chat';
export type Result = { target: Target; status: NoticeStatus; error?: string };
/** A recipient's replies go to `chat` until `until`. `id`, `requester`: the notice that opened or renewed
 *  it last, and who asked for it: only that person's swipe-reply to a relayed line lets the agent answer with no yes.
 *  `msgIds`: the daemon's messages to the recipient under it (the last WINDOW_MSG_IDS), for a quoted reply. */
export type ReplyWindow = { recipient: string /* digits */; chat: string; profile: string; requester: string; name?: string; until: number; id: string; msgIds: string[] };
const WINDOW_MSG_IDS = 20;
/** A window's key: one recipient and one chat. */
const winKey = (recipient: string, chat: string): string => `${recipient} ${chat}`;
export const HOUR_MS = 3600_000;
export type LedgerRow = {
  id: string; at: number; profile: string; chat: string; requester: string;
  sha256: string; length: number; answer: 'open' | 'yes' | 'no' | 'expired' | 'failed' | 'interrupted' | 'dropped' | 'window' | 'swipe';
  /** A send row has `target` and `status`. A `yes` row with `targets` only is the start of a dispatch;
   *  a `no`, `expired`, `failed` (the preview could not be posted) or `interrupted` (a restart cut the
   *  dispatch; the targets not reached) row has `targets` only. `open`: the request was made; one with no
   *  later row of its id was dropped by a restart, and the next start writes `dropped` once it told the chat. */
  target?: string; status?: NoticeStatus; error?: string; targets?: string[];
  /** An `open` row of an answer for a swipe-reply to a relayed line: that reply's message id, so one
   *  message gives one send with no yes, over a retry or a restart too (askedBy). A
   *  `swipe` row (its `id` is empty): that message reached the agent, answered for or not (swipe). */
  msg?: string;
  /** A `window` row: the window as opened (sha256 and length are empty). The newest row of a
   *  recipient and chat is the window. Never a send: it has no `target`. */
  recipient?: string; until?: number; name?: string; msgIds?: string[];
};
type Send = (t: Target) => Promise<Exclude<NoticeStatus, 'skipped' | 'unreachable'>>;

export class NoticeError extends Error {
  constructor(public status: 400 | 403 | 404 | 429 | 503, message: string) { super(message); }
}
/** A target the send found it cannot reach (not on WhatsApp, not a member): nothing went out, the cap is not used. */
export class Unreachable extends Error {}

const BAD = 'a target is whatsapp:<8 to 15 digits, no + and no leading 0> (for example whatsapp:972521234567) or whatsapp:<id>@g.us';

// Marks that change how text around them shows, and nothing a reader sees: bidi overrides and
// isolates, zero-width marks and joiners, soft hyphens, and control characters but tab and newline.
// Every default-ignorable code point (the Unicode class: variation selectors, tag characters, Mongolian
// and Khmer fillers, U+2065 and the rest) goes too, not only the ones named here.
// oxlint-disable-next-line no-control-regex -- stripping control characters is the point
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}\u{1d173}-\u{1d17a}]|\p{Default_Ignorable_Code_Point}/gu;
/** The text as it is shown and sent: line separators as newlines, nothing hidden in it. */
// Spaces of every other width (no-break, em, ideographic, braille blank...) read as a gap, and a long run
// of them can push words onto a line of their own that the preview did not mark.
const ODD_SPACE = /[\t\u00a0\u1680\u2000-\u200a\u202f\u205f\u2800\u3000]/g;
/** At most this many spaces in a row; more are cut to it. */
const SPACE_RUN = 4;
export const noticeText = (s: string): string => s.replace(/\r\n?|[\u2028\u2029\u0085]/g, '\n').replace(HIDDEN, '')
  .replace(ODD_SPACE, ' ')
  // A run of spaces with only marks between them (combining marks draw nothing on a space) is a run too.
  .replace(new RegExp(`(?: [\\p{M}]*){${SPACE_RUN + 1},}`, 'gu'), ' '.repeat(SPACE_RUN));

/** The longest name the preview shows. */
export const NAME_MAX = 30;
/** A target's name as the preview shows it. No digits, + or parentheses: a name must not read as a
 *  number. No `.`, `,`, `:` or line break, and short: a name must not read as a sentence of the preview. */
export function targetName(raw: string): string {
  if (/[\r\n\u2028\u2029\u0085]/.test(raw)) throw new NoticeError(400, 'a name is one line');
  const name = noticeText(raw).replace(/\s+/g, ' ').trim();
  if (/[\p{N}+()\uff08\uff09\uff0b\ufe62\u207a\u208a\u207d\u207e\u208d\u208e\ufe59\ufe5a]/u.test(name)) throw new NoticeError(400, 'a name may not hold digits, + or parentheses: the preview shows the number beside it');
  if (/[.,:;\u3002\uff0c\uff1a\uff0e\u060c\u061b]/.test(name)) throw new NoticeError(400, 'a name may not hold . , : or ; : it is a name, not a sentence');
  // Letters of any script (with their marks), spaces, hyphens and apostrophes; nothing a sentence needs.
  if (!/^[\p{L}\p{M} '\u2019-]*$/u.test(name)) throw new NoticeError(400, 'a name holds only letters, spaces, - and \': it is a name, not a sentence');
  if (name.length > NAME_MAX) throw new NoticeError(400, `a name is at most ${NAME_MAX} characters`);
  return cleanName(name, NAME_MAX);
}

/** `names`: one for each target, in order ('' for none). A target given twice goes once. */
export function parseTargets(raw: string[], names: string[] | undefined, groups: boolean, max: number): Target[] {
  if (!raw.length) throw new NoticeError(400, BAD);
  if (names && names.length !== raw.length) throw new NoticeError(400, `${names.length} names for ${raw.length} targets: give one name for each target, or none`);
  const seen = new Set<string>(), out: Target[] = [];
  raw.forEach((r, k) => {
    const phone = /^whatsapp:([1-9]\d{7,14})$/.exec(r);
    const grp = phone ? null : /^whatsapp:([\w.-]+@g\.us)$/.exec(r);
    if (!phone && !grp) throw new NoticeError(400, BAD);
    if (grp && !groups) throw new NoticeError(400, 'group targets are not enabled for this profile');
    const t: Target = phone ? { key: r, jid: `${phone[1]}@s.whatsapp.net`, group: false } : { key: r, jid: grp![1], group: true };
    const name = names?.[k] ? targetName(names[k]) : '';
    if (seen.has(t.jid)) return;
    seen.add(t.jid);
    out.push(name ? { ...t, name } : t);
  });
  if (out.length > max) throw new NoticeError(400, `at most ${max} targets`);
  return out;
}

/** An id or a number in a log line: its start only, as the adapters log a chat. */
export const mask = (s: string): string => { const k = s.indexOf(':') + 1; return s.length - k > 4 ? `${s.slice(0, k + 4)}…` : s; };

/** A number target as people write it: `+<digits>`. */
export const phoneOf = (t: Pick<Target, 'jid'>): string => `+${t.jid.split('@')[0]}`;

/** How the chat of the request answers (the preview says it: lines.ts). */
export type AnswerForm = 'dm' | 'group' | 'tag';
/** Every line of the text starts with it, so nothing in the text can end the block or pass for a line of Angelia's. */
export const BAR = '┃ ';
// The chat lines are in lines.ts.
export type Interrupted = { id: string; chat: string; done: number; total: number; rest: string[]; row: LedgerRow };

/** Over this the ledger moves to `<file>.1` (the one before is dropped): every read is of two bounded files. */
const LEDGER_MAX_BYTES = 1 << 20;

export class NoticeBook {
  private waiting = new Map<string, { n: Notice; timer: NodeJS.Timeout }>();
  /** Answered yes, sends under way: a `no <id>` or /stop sets `stopped`. */
  private sending = new Map<string, Notice>();
  private now: () => number;
  private lastSend = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private day = '';
  private count = 0;
  private perProfile = new Map<string, number>();
  /** Targets of requests waiting or being sent, not yet counted: the caps count them (a send moves one into the count). */
  private held = new Map<Notice, number>();
  /** Swipe-replies this daemon took, by chat and message id (swipe). */
  private swiped = new Set<string>();
  /** Reply windows by `<digits> <chat>`, expired ones included (the reads skip them). */
  private windows = new Map<string, ReplyWindow>();
  /** Relayed lines of the last hour, by recipient and by chat (hourly), and when the chat was last told of the cap.
   *  In memory: a restart starts the hour over. */
  private relays = new Map<string, { at: number[]; toldAt?: number }>();
  /** `replyMs`: how long a window stays open (0: none opens). `relayPerHour`, `relayPerChatHour`: relayed lines of one recipient, and into one chat, in an hour. */
  constructor(private o: {
    file: string; now?: () => number; dailyCap: number; profileCap?: (profile: string) => number; gapMs: number; approveMs: number;
    onExpire: (n: Notice) => void; log?: (l: string) => void; maxBytes?: number; replyMs: number; relayPerHour: number; relayPerChatHour: number;
  }) {
    this.now = o.now ?? Date.now;
    for (const r of this.rows()) {
      if (r.answer !== 'window' || !r.recipient || r.until === undefined) continue;
      // A lower reply_hours than the one the window was opened under holds from the next start.
      const until = Math.min(r.until, r.at + o.replyMs);
      this.windows.set(winKey(r.recipient, r.chat), { recipient: r.recipient, chat: r.chat, profile: r.profile, requester: r.requester, ...(r.name ? { name: r.name } : {}), until, id: r.id, msgIds: r.msgIds ?? [] });
    }
    this.sentToday();
    // The gap holds across a restart: the newest send row is the last send.
    this.lastSend = this.rows().reduce((m, r) => (r.target && r.status !== 'skipped' && r.at > m ? r.at : m), 0);
  }

  get approveMs(): number { return this.o.approveMs; }

  private rowOf(n: Notice, answer: LedgerRow['answer'], extra: Partial<LedgerRow>): LedgerRow {
    return { id: n.id, at: this.now(), profile: n.profile, chat: n.chat, requester: n.requester, sha256: createHash('sha256').update(n.text).digest('hex'), length: n.text.length, answer, ...extra };
  }

  /** A ledger write that fails is logged, never thrown: the expired line and the rest of a dispatch
   *  still go. No new request is opened until the ledger can be written again (open). */
  private write(row: LedgerRow): void {
    try {
      try { if (statSync(this.o.file).size > (this.o.maxBytes ?? LEDGER_MAX_BYTES)) renameSync(this.o.file, `${this.o.file}.1`); } catch { /* none yet */ }
      appendFileSync(this.o.file, JSON.stringify(row) + '\n', { mode: 0o600 });
    } catch (e) { this.o.log?.(`notify ${row.id} ledger write failed: ${(e as Error).message}`); }
  }
  private row(n: Notice, answer: LedgerRow['answer'], extra: Partial<LedgerRow>): void { this.write(this.rowOf(n, answer, extra)); }

  /** The requester said no, or the preview could not be posted (`failed`): drop it if still waiting and write the row. */
  cancel(n: Notice, answer: 'no' | 'failed' = 'no'): void {
    this.release(n);
    this.row(n, answer, { targets: n.targets.map((t) => t.key) });
  }

  /** Nothing was asked: drop it and its hold, no row. */
  release(n: Notice): void {
    const w = this.waiting.get(n.chat);
    if (w?.n === n) { clearTimeout(w.timer); this.waiting.delete(n.chat); }
    this.held.delete(n);
    this.sending.delete(n.id);
  }

  /** Throws 429 when `targets` more sends, with every target sent today and every one another request
   *  holds, would pass the instance's or the profile's daily cap. */
  private checkCap(targets: number, profile: string): void {
    // A request not answered yet holds its targets against its own profile only: unanswered requests
    // of one profile cannot use up the number's day for the others.
    if (this.sentToday() + targets > this.o.dailyCap) throw new NoticeError(429, `daily cap of ${this.o.dailyCap} notifications reached`);
    const cap = this.o.profileCap?.(profile);
    if (cap !== undefined && this.sentToday(profile) + this.heldBy(profile) + targets > cap) throw new NoticeError(429, `this profile's daily cap of ${cap} notifications reached`);
  }

  /** Targets that requests of `profile` hold, not sent yet. */
  private heldBy(p: string): number { return [...this.held].reduce((a, [n, k]) => a + (n.profile === p ? k : 0), 0); }

  open(r: NewNotice): Notice {
    if (this.waiting.has(r.chat)) throw new NoticeError(429, WAITING_ERROR);
    const n = this.make(r);
    const timer = setTimeout(() => this.expire(n), this.o.approveMs);
    timer.unref();
    this.waiting.set(n.chat, { n, timer });
    return n;
  }

  /** A request that waits for no answer (an answer for the requester's own swipe-reply): on the
   *  ledger and held against the cap like any other, for `dispatch` once the chat is shown it. `no <id>` and /stop reach it from here on.
   *  One that waits in the chat stays. */
  direct(r: NewNotice & { relay: NonNullable<Notice['relay']> }): Notice {
    const n = this.make(r);
    this.sending.set(n.id, n);
    return n;
  }

  private make(r: NewNotice): Notice {
    this.checkCap(r.targets.length, r.profile);
    let id: string;
    do id = randomBytes(4).toString('hex'); while (!/\d/.test(id)); // the permission-reply pattern needs a digit
    const n: Notice = { ...r, id, at: this.now(), lineIds: new Set(), followIds: new Set() };
    // Every request is on the ledger from the start (a restart drops it: the next start says so); none
    // is opened while the ledger cannot be written.
    try { appendFileSync(this.o.file, JSON.stringify(this.rowOf(n, 'open', { targets: n.targets.map((t) => t.key), ...(n.relay?.msg ? { msg: n.relay.msg } : {}) })) + '\n', { mode: 0o600 }); }
    catch (e) { throw new NoticeError(503, `the notify ledger cannot be written (${(e as Error).message.split('\n')[0]}), so no notification is asked for now`); }
    this.held.set(n, n.targets.length);
    return n;
  }

  private expire(n: Notice): void {
    const w = this.waiting.get(n.chat);
    if (w?.n !== n) return;
    clearTimeout(w.timer);
    this.waiting.delete(n.chat);
    this.held.delete(n);
    this.row(n, 'expired', { targets: n.targets.map((t) => t.key) });
    this.o.onExpire(n);
  }

  /** Whether a send asked for now has to wait: others under way, or the gap after the last one. */
  busy(): boolean { return this.sending.size > 0 || (this.lastSend > 0 && this.lastSend + this.o.gapMs > this.now()); }

  waitingIn(chat: string): Notice | undefined { return this.waiting.get(chat)?.n; }
  sendingIn(chat: string, id?: string): Notice | undefined {
    for (const n of this.sending.values()) if (n.chat === chat && (id === undefined || n.id === id)) return n;
    return undefined;
  }

  /** The preview is in the chat, from `at`: only now can the request be answered. */
  shown(n: Notice, at: number, lineIds: string[]): void {
    if (this.waiting.get(n.chat)?.n !== n) return;
    for (const id of lineIds) n.lineIds.add(id);
    n.shownAt = at;
  }

  /** `bare`: a bare word the caller already found may answer (a DM, the preview there long enough).
   *  `same`: whether two sender ids are one person (a WhatsApp lid and phone). */
  answer(chat: string, a: { sender: string; isGroup: boolean; replyTo?: string; id?: string; bare: boolean; same?: (x: string, y: string) => boolean }): Notice | undefined {
    const w = this.waiting.get(chat);
    if (!w || w.n.shownAt === undefined) return undefined;
    if (a.sender !== w.n.requester && !a.same?.(a.sender, w.n.requester)) return undefined;
    // The timer may not have fired (a busy event loop, a suspended host): the time decides.
    if (this.now() - w.n.at >= this.o.approveMs) { this.expire(w.n); return undefined; }
    // An id that is not this request's names something else, whatever the message replies to.
    if (a.id !== undefined && a.id !== w.n.id) return undefined;
    const ok = (a.replyTo !== undefined && w.n.lineIds.has(a.replyTo)) || a.id === w.n.id || (!a.isGroup && a.bare);
    if (!ok) return undefined;
    clearTimeout(w.timer);
    this.waiting.delete(chat);
    return w.n;
  }

  /** Stop the sends under way of this chat's request (`id`: that one only): the rest are skipped. */
  stop(chat: string, id?: string): Notice[] {
    const out = [...this.sending.values()].filter((n) => n.chat === chat && (id === undefined || n.id === id) && !n.stopped);
    for (const n of out) n.stopped = true;
    return out;
  }

  /** One dispatch at a time, so the gap and the caps hold across requests that answer together. */
  dispatch(n: Notice, send: Send, log?: (l: string) => void): Promise<Result[]> {
    this.sending.set(n.id, n);
    // The start, with every target: a restart before the last send is told on the next start (interrupted).
    this.row(n, 'yes', { targets: n.targets.map((t) => t.key) });
    const run = this.chain.then(() => this.run(n, send, log)).finally(() => this.sending.delete(n.id));
    this.chain = run.catch(() => {});
    return run;
  }

  /** A throw in the loop (a ledger or clock fault, not a send: those are results) still gives the hold back. */
  private async run(n: Notice, send: Send, log?: (l: string) => void): Promise<Result[]> {
    try { return await this.runAll(n, send, log); } finally { this.held.delete(n); }
  }

  private async runAll(n: Notice, send: Send, log?: (l: string) => void): Promise<Result[]> {
    const out: Result[] = [];
    for (const t of n.targets) {
      const r = await this.sendOne(n.profile, t, send, () => !!n.stopped);
      this.held.set(n, (this.held.get(n) ?? 1) - 1); // counted now (or skipped): no longer held
      this.row(n, 'yes', { target: t.key, status: r.status, ...(r.error ? { error: r.error } : {}) });
      log?.(`notify ${n.id} ${mask(t.key)}: ${r.status}${r.error ? ` (${r.error})` : ''}`);
      out.push(r);
    }
    return out;
  }

  /** One send under the daily caps (the instance's and `profile`'s) and the gap, counted. Called in the chain only. */
  private async sendOne(profile: string, t: Target, send: Send, stopped: () => boolean): Promise<Result> {
    const cap = this.o.profileCap?.(profile);
    if (stopped()) return { target: t, status: 'skipped', error: 'stopped' };
    if (this.sentToday() >= this.o.dailyCap || (cap !== undefined && this.sentToday(profile) >= cap)) return { target: t, status: 'skipped', error: 'daily cap' };
    const wait = this.lastSend + this.o.gapMs - this.now();
    if (this.lastSend && wait > 0) await new Promise((res) => setTimeout(res, wait));
    if (stopped()) return { target: t, status: 'skipped', error: 'stopped' };
    let r: Result;
    try { r = { target: t, status: await send(t) }; } catch (e) { r = { target: t, status: e instanceof Unreachable ? 'unreachable' : 'failed', error: (e as Error).message }; }
    // The lookup touched WhatsApp too: the gap holds after an unreachable target, the cap does not count it.
    this.lastSend = this.now(); // set after the ack wait, so the real gap is at least gapMs
    if (r.status !== 'unreachable') {
      this.count++;
      this.perProfile.set(profile, (this.perProfile.get(profile) ?? 0) + 1);
    }
    return r;
  }

  /** The ledger before and after its last move, each at most about maxBytes. */
  private rows(): LedgerRow[] {
    return [`${this.o.file}.1`, this.o.file].flatMap((f) => !existsSync(f) ? [] : readFileSync(f, 'utf8').split('\n').flatMap((l) => { try { return l ? [JSON.parse(l) as LedgerRow] : []; } catch { return []; } }));
  }

  /** Sends today, over the instance or (`profile`) of one profile. Read from the ledger once a day. */
  sentToday(profile?: string): number {
    const day = new Date(this.now()).toDateString();
    if (day !== this.day) {
      this.day = day;
      const today = this.rows().filter((r) => counts(r) && new Date(r.at).toDateString() === day);
      this.count = today.length;
      this.perProfile = new Map();
      for (const r of today) this.perProfile.set(r.profile, (this.perProfile.get(r.profile) ?? 0) + 1);
    }
    return profile === undefined ? this.count : this.perProfile.get(profile) ?? 0;
  }

  /** The last `n` rows for `angelia notify --list`: requests and sends; the relay's `window` and `swipe` rows are bookkeeping, left out. */
  list(n: number): LedgerRow[] { return this.rows().filter((r) => r.answer !== 'window' && r.answer !== 'swipe').slice(-n); }

  /** Dispatches a restart cut: started, not every target on the ledger, not told yet. */
  interrupted(): Interrupted[] {
    const rows = this.rows(), out: Interrupted[] = [];
    for (const s of rows) {
      if (s.answer !== 'yes' || s.target || !s.targets) continue;
      const mine = rows.filter((r) => r.id === s.id);
      if (mine.some((r) => r.answer === 'interrupted')) continue;
      const reached = mine.filter((r) => r.answer === 'yes' && r.target);
      if (reached.length >= s.targets.length) continue;
      const seen = new Set(reached.map((r) => r.target));
      out.push({ id: s.id, chat: s.chat, done: reached.filter((r) => !['failed', 'skipped', 'unreachable'].includes(r.status ?? '')).length, total: s.targets.length, rest: s.targets.filter((t) => !seen.has(t)), row: s });
    }
    return out;
  }

  /** The chat was told of this cut dispatch: its row, so it is told once. */
  markInterrupted(x: Interrupted): void { this.write({ ...x.row, at: this.now(), answer: 'interrupted', targets: x.rest }); }

  /** Requests a restart dropped while they waited: an `open` row and nothing after it, not told yet. */
  dropped(): LedgerRow[] {
    const rows = this.rows(), later = new Set(rows.filter((r) => r.answer !== 'open').map((r) => r.id));
    return rows.filter((r) => r.answer === 'open' && !later.has(r.id) && ![...this.waiting.values()].some((w) => w.n.id === r.id));
  }
  markDropped(r: LedgerRow): void { this.write({ ...r, at: this.now(), answer: 'dropped' }); }

  /** Every window, the ones that are over too: a quote of a message sent under one names its chat, open or not. */
  allWindows(): ReplyWindow[] { return [...this.windows.values()]; }

  /** Open or refresh the window of this recipient and chat (another chat's stays as it is), with the
   *  message `msgId` sent under it. A no-op when reply_hours is 0. */
  openWindow(w: Omit<ReplyWindow, 'until' | 'msgIds'>, msgId?: string): void {
    if (!this.o.replyMs) return;
    const key = winKey(w.recipient, w.chat), old = this.windows.get(key);
    const msgIds = [...(old?.msgIds ?? []), ...(msgId ? [msgId] : [])].slice(-WINDOW_MSG_IDS);
    const win: ReplyWindow = { recipient: w.recipient, chat: w.chat, profile: w.profile, requester: w.requester, ...(w.name ? { name: w.name } : {}), until: this.now() + this.o.replyMs, id: w.id, msgIds };
    this.windows.set(key, win);
    this.write({ id: win.id, at: this.now(), profile: win.profile, chat: win.chat, requester: win.requester, sha256: '', length: 0, answer: 'window', recipient: win.recipient, until: win.until, ...(win.name ? { name: win.name } : {}), msgIds });
  }

  /** Every open window: none while reply_hours is 0, whatever the ledger holds. */
  openWindows(): ReplyWindow[] { return this.o.replyMs ? [...this.windows.values()].filter((w) => w.until > this.now()) : []; }
  windowOf(digits: string, chat: string): ReplyWindow | undefined {
    const w = this.windows.get(winKey(digits, chat));
    return this.o.replyMs && w && w.until > this.now() ? w : undefined;
  }

  /** The window of this recipient and chat, one that is over too: whose it was, and what its lines were. */
  lastWindow(digits: string, chat: string): ReplyWindow | undefined { return this.windows.get(winKey(digits, chat)); }

  /** Was a swipe-reply with this message id already answered for here? From the ledger, so a restart does not forget it. */
  askedBy(chat: string, msg: string): boolean { return this.rows().some((r) => r.answer === 'open' && r.msg === msg && r.chat === chat); }

  /** The swipe-reply `msg` came: `first`; `again`, when this daemon took it already; or `before`, when the
   *  ledger has it from before a restart (it may never have reached the agent). */
  swipe(w: ReplyWindow, msg: string): 'first' | 'again' | 'before' {
    const k = `${w.chat} ${msg}`;
    if (this.swiped.has(k)) return 'again';
    if (this.swiped.size >= 1000) this.swiped.clear();
    this.swiped.add(k);
    if (this.rows().some((r) => r.msg === msg && r.chat === w.chat)) return 'before';
    this.write({ id: '', at: this.now(), profile: w.profile, chat: w.chat, requester: w.requester, sha256: '', length: 0, answer: 'swipe', msg });
    return 'first';
  }

  /** Whether one more line of this recipient may be relayed this hour (`ok` counts it). `first-over`:
   *  a refusal the chat is told of, at most once an hour; `over`: the rest. */
  relayAllowed(digits: string): 'ok' | 'first-over' | 'over' { return this.hourly(digits, this.o.relayPerHour); }
  /** The same for one more relayed line into this chat, whoever wrote it: many recipients cannot flood it. */
  relayAllowedIn(chat: string): 'ok' | 'first-over' | 'over' { return this.hourly(`in ${chat}`, this.o.relayPerChatHour); }
  /** A reply no window can be found for: whether the chats are told of it now, once an hour for each recipient. */
  tellUnclear(digits: string): boolean { return this.hourly(`unclear ${digits}`, 0) === 'first-over'; }

  private hourly(who: string, max: number): 'ok' | 'first-over' | 'over' {
    const now = this.now(), old = this.relays.get(who), at = (old?.at ?? []).filter((t) => t > now - HOUR_MS);
    const toldAt = old?.toldAt !== undefined && now - old.toldAt < HOUR_MS ? old.toldAt : undefined;
    if (at.length < max) {
      at.push(now);
      this.relays.set(who, { at, ...(toldAt !== undefined ? { toldAt } : {}) });
      return 'ok';
    }
    if (toldAt !== undefined) { this.relays.set(who, { at, toldAt }); return 'over'; }
    this.relays.set(who, { at, toldAt: now });
    return 'first-over';
  }
}

/** A row that used a send: one tried (sent or failed), not one skipped or found unreachable. */
const counts = (r: LedgerRow): boolean => !!r.target && r.status !== 'skipped' && r.status !== 'unreachable';
