import type { Applied, ReloadPlan } from '../instance/live-table.js';
import { ReloadChanged, ReloadError } from '../instance/live-table.js';
import { type AnswerForm, NoticeBook, NoticeError, mask, type Notice } from './notices.js';
import { HIDDEN_IN_LINE, type LineTable } from './lines.js';

/** What the daemon hands in (instance/live-table.ts). `after`: what follows a table that went live and may take
 *  time (grok's trust in a new folder, the PATH, Telegram's menus); its lines go to the log. */
export interface ReloadOption {
  plan(): ReloadPlan;
  apply(fingerprint: string): Applied;
  after?(a: Applied): Promise<string[]>;
}

/** What became of the sessions of the chats a live change touched, for the line in the chat. */
export interface Touched { running: string[]; kept: string[]; ended: string[]; gone: number }

/** What an agent, or a terminal, hears. Never a value of the table: the asker may not be allowed to read it. */
export type ReloadAnswer =
  | { status: 'applied'; changes: number }
  | { status: 'nothing' }
  | { status: 'asked'; where: 'here' | 'owner' }
  | { status: 'waiting' }
  | { status: 'restart'; fields: string[] };

export interface TableReloadHost {
  opt?: ReloadOption;
  notices: NoticeBook;
  now(): number;
  lines(key: string): LineTable;
  form(key: string): AnswerForm;
  profileName(key: string): string | undefined;
  /** Post an open request, answerable from then on (Orchestrator.postPreview). */
  post(n: Notice, text: string): Promise<void>;
  /** `list`: it quotes the table, whose values are anyone's text: the chat's agent is never given it. */
  tell(key: string, text: string, list?: boolean): Promise<void>;
  /** The table went live: queues, requests and sessions follow it. */
  applied(a: Applied): Promise<Touched>;
  /** Who may say yes to an agent's request, and where: this chat when only owners of the instance read it, else an owner's own. */
  answerer(key: string): Promise<{ key: string; requester: string } | undefined>;
  log(line: string): void;
}

/** The most lists `angelia reload` may have posted in an hour, over all chats. */
const ASKS_PER_HOUR = 6;
const HOUR_MS = 3600_000;
/** A longer list is read on the host: nobody checks more than a few messages of it on a phone. */
const LIST_MAX = 12_000;

/**
 * /reload and `angelia reload` (ADR 0028): the changed routing table is shown to the owner, and taken by the
 * running daemon after their yes. The yes is a daemon-held one (ADR 0024): the request waits in the notify
 * book with its rules, and is bound to the exact tables it was shown for. What needs no yes goes in at once.
 */
export class TableReload {
  private asked: number[] = [];
  /** The tables an owner said no to, and when: an agent does not ask for the same again within the hour. */
  private refused = new Map<string, number>();

  constructor(private readonly h: TableReloadHost) {}

  /** /reload, from an owner of the chat. */
  async command(key: string, requester: string): Promise<void> {
    const L = this.h.lines(key);
    if (!this.h.opt) return this.h.tell(key, 'This daemon cannot take a table by itself. Send /restart.');
    let p: ReloadPlan;
    try { p = this.h.opt.plan(); } catch (e) { return this.h.tell(key, this.failed(key, e)); }
    const waits = this.h.notices.waitingIn(key);
    // A second /reload: the list as it is now takes the place of the one before.
    if (waits?.table) this.h.notices.cancel(waits);
    else if (waits && p.ask.length && !p.restart.length) return this.h.tell(key, L.tableWaits());
    if (p.restart.length) return this.h.tell(key, L.tableRestart(p.restart.map(visible)), true);
    if (!p.ask.length && !p.free.length) return this.h.tell(key, L.tableNothing());
    if (!p.ask.length) { await this.take(key, p.fingerprint, requester); return; }
    try { await this.show(key, requester, p, false); }
    catch (e) { if (!(e instanceof TooLong)) throw e; await this.h.tell(key, L.tableTooLong()); }
  }

  /** `angelia reload`: an agent with its own chat's token, or (`key` undefined) a terminal with the owner's.
   *  Neither is a yes: only what needs none goes in. Throws a NoticeError, safe to show. */
  async request(key: string | undefined): Promise<ReloadAnswer> {
    if (!this.h.opt) throw new NoticeError(503, 'this daemon cannot take a table by itself');
    let p: ReloadPlan;
    try { p = this.h.opt.plan(); } catch (e) { throw this.apiError(e); }
    if (p.restart.length) return { status: 'restart', fields: p.restartFields };
    if (!p.ask.length && !p.free.length) return { status: 'nothing' };
    if (!p.ask.length) {
      let a: Applied;
      try { a = this.h.opt.apply(p.fingerprint); } catch (e) { throw this.apiError(e); }
      await this.live(a, key ? `the agent of ${key}` : 'a terminal');
      return { status: 'applied', changes: a.changes.length };
    }
    const now = this.h.now();
    for (const [f, at] of this.refused) if (now - at > HOUR_MS) this.refused.delete(f);
    if (key && this.refused.has(p.fingerprint)) throw new NoticeError(403, 'the owner said no to this table less than an hour ago');
    const to = await this.h.answerer(key ?? '');
    if (!to) throw new NoticeError(400, 'there is no direct chat with an owner to show the changes in; an owner sends /reload, or runs angelia accept on the host and then angelia reload');
    const waits = this.h.notices.waitingIn(to.key);
    if (waits?.table?.fingerprint === p.fingerprint) return { status: 'waiting' };
    this.asked = this.asked.filter((t) => now - t < HOUR_MS);
    if (this.asked.length >= ASKS_PER_HOUR) throw new NoticeError(429, `${ASKS_PER_HOUR} lists of table changes were posted in the last hour; try again later`);
    if (waits?.table) this.h.notices.cancel(waits);
    else if (waits) throw new NoticeError(429, 'another request waits for an answer in the chat the changes would be shown in', 'waiting');
    this.asked.push(now);
    try { await this.show(to.key, to.requester, p, true); }
    catch (e) { if (e instanceof TooLong) throw new NoticeError(400, 'the list of changes is too long for a chat; the owner reads it on the host with angelia accept --check'); throw e; }
    return { status: 'asked', where: to.key === key ? 'here' : 'owner' };
  }

  private async show(key: string, requester: string, p: ReloadPlan, byAgent: boolean): Promise<void> {
    const ask = p.ask.map(visible), free = p.free.map(visible);
    if ([...ask, ...free].join('\n').length > LIST_MAX) throw new TooLong();
    const n = this.h.notices.open({ chat: key, profile: this.h.profileName(key) ?? '', requester, targets: [], text: '', table: { fingerprint: p.fingerprint, byAgent } });
    await this.h.post(n, this.h.lines(key).tablePreview(n.id, ask, free, this.h.notices.approveMs, this.h.form(key)));
    this.h.log(`table request ${n.id} waiting key=${mask(key)} requester=${mask(requester)} changes=${p.ask.length}`);
  }

  /** The requester's own answer. `owner`: are they still one? */
  async answered(n: Notice, allow: boolean, bare: boolean, owner: boolean): Promise<void> {
    const key = n.chat, L = this.h.lines(key);
    if (!allow) {
      this.h.notices.cancel(n);
      this.refused.set(n.table!.fingerprint, this.h.now());
      return this.h.tell(key, L.cancel(n, bare));
    }
    this.h.notices.accepted(n);
    if (!owner) { this.h.log(`table request ${n.id} refused key=${mask(key)} reason=not-an-owner-now`); return this.h.tell(key, L.tableNotOwner()); }
    await this.take(key, n.table!.fingerprint, n.requester, n);
  }

  private async take(key: string, fingerprint: string, by: string, n?: Notice): Promise<void> {
    let a: Applied;
    try { a = this.h.opt!.apply(fingerprint); }
    catch (e) {
      if (!(e instanceof ReloadChanged)) return this.h.tell(key, this.failed(key, e));
      this.h.log(`table not taken key=${mask(key)}: it changed since it was shown`);
      await this.h.tell(key, this.h.lines(key).tableChanged());
      // Shown again, for a yes of its own.
      if (!n?.table?.byAgent) return this.command(key, by);
      const p = this.h.opt!.plan();
      if (p.restart.length) return this.h.tell(key, this.h.lines(key).tableRestart(p.restart.map(visible)), true);
      if (!p.ask.length) return this.h.tell(key, this.h.lines(key).tableNothing());
      return this.show(key, by, p, true);
    }
    const t = await this.live(a, by);
    if (this.h.profileName(key)) await this.h.tell(key, this.h.lines(key).tableLive({ count: a.changes.length, ...t, problems: a.problems.length > 0 }));
  }

  private async live(a: Applied, by: string): Promise<Touched> {
    this.h.log(`table live by=${by}${a.compiled.length ? ` compiled=${a.compiled.join(',')}` : ''}: ${a.changes.map(visible).join('; ') || 'the accepted copy only'}`);
    for (const x of [...a.notes, ...a.problems]) this.h.log(`table live: ${x}`);
    const t = await this.h.applied(a);
    void this.h.opt?.after?.(a).then((lines) => { for (const l of lines) this.h.log(`table live: ${l}`); }, (e: Error) => this.h.log(`table live: ${e.message}`));
    return t;
  }

  /** The line for a plan or an apply that threw: the reason when it is one for a chat, the rest in the log. */
  private failed(key: string, e: unknown): string {
    const x = e as Error;
    this.h.log(`table not taken key=${mask(key)}: ${x.message}${e instanceof ReloadError && e.detail ? `: ${e.detail}` : ''}`);
    return this.h.lines(key).tableFailed(e instanceof ReloadError ? x.message : BUSY.test(x.message) ? 'the table is being written by another process' : 'something failed');
  }
  private apiError(e: unknown): NoticeError {
    const x = e as Error;
    this.h.log(`table not taken: ${x.message}${e instanceof ReloadError && e.detail ? `: ${e.detail}` : ''}`);
    return new NoticeError(e instanceof ReloadError ? 400 : 503, e instanceof ReloadError ? x.message : BUSY.test(x.message) ? 'the table or the compiled files are being written by another process; try again' : 'it failed; the daemon log says why');
  }
}

const BUSY = /being written by another process|another compile is writing/;
class TooLong extends Error {}

/** A line of changes with every character that does not show, or turns the text around it, written out: the
 *  owner says yes to what they read, and an agent may have written the values. */
export const visible = (line: string): string => line.replace(HIDDEN_IN_LINE, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
