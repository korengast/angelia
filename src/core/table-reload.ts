import { join } from 'node:path';
import type { Applied, ReloadPlan } from '../instance/live-table.js';
import { NotPutBack, ReloadChanged, ReloadError } from '../instance/live-table.js';
import { type AnswerForm, NoticeBook, NoticeError, mask, type Notice } from './notices.js';
import type { LineTable } from './lines.js';
import { KEPT_DIR, readKept, writeKept } from './session/kept-file.js';
import { fitting, shown, visible } from './table-list.js';
import { readGuard } from '../capabilities/compile.js';

/** What the daemon hands in (instance/live-table.ts). `after`: what follows a table that went live and may take
 *  time (grok's trust in a new folder, the PATH, Telegram's menus); its lines go to the log. */
export interface ReloadOption {
  plan(): ReloadPlan;
  /** `busy`: the profiles anything of which runs now (Applied.waiting). */
  apply(fingerprint: string, busy?: ReadonlySet<string>): Applied;
  after?(a: Applied): Promise<string[]>;
  /** A profile its guard holds, once nothing of it runs (`idle`, asked under the lock): compile it (compileHeld). Throws when it fails. */
  compileHeld?(profile: string, idle: () => boolean): boolean | string;
}

/** What became of the sessions of the chats a live change touched, for the line in the chat. */
export interface Touched { running: string[]; kept: string[]; ended: string[]; gone: number }

/** What an agent, or a terminal, hears. Never a value or a name of the table: the asker may not be allowed to read it. */
export type ReloadAnswer =
  | { status: 'applied'; changes: number; waiting?: number }
  | { status: 'nothing' }
  | { status: 'asked'; where: 'here' | 'owner' }
  | { status: 'waiting' }
  | { status: 'restart'; fields: string[] };

/** A chat and the one person whose answer counts there. */
export interface Answerer { key: string; requester: string }

export interface TableReloadHost {
  opt?: ReloadOption;
  stateDir: string;
  notices: NoticeBook;
  now(): number;
  lines(key: string): LineTable;
  form(key: string): AnswerForm;
  /** The most characters one message of this chat holds. */
  limit(key: string): number;
  profileName(key: string): string | undefined;
  /** Is this place in the table of the asking chat's own profile, or its own route? */
  own(key: string, at: string[]): boolean;
  /** Post an open request, answerable from then on (Orchestrator.postPreview). */
  post(n: Notice, text: string): Promise<void>;
  /** `list`: it quotes the table, whose values are anyone's text: the chat's agent is never given it. */
  tell(key: string, text: string, list?: boolean): Promise<void>;
  /** The table went live: queues, requests and sessions follow it. */
  applied(a: Applied): Promise<Touched>;
  /** The profiles something of which runs now (Orchestrator.profileBusy). */
  busy(): Promise<Set<string>>;
  /** Who may say yes to an agent's request, and where: this chat when only owners read it, else an owner's own. */
  answerer(key: string): Promise<Answerer | undefined>;
  /** Where an owner who typed /reload here reads the changes: here, or their own chat when others read this one. */
  place(key: string, who: string): Promise<Answerer | undefined>;
  /** A line to an owner's own chat, for what no owner asked for; false when there is no such chat. */
  tellOwner(line: (L: LineTable) => string): Promise<boolean>;
  log(line: string): void;
}

const HOUR_MS = 3600_000;
/** In an hour, for each asker: calls (each reads and compares three tables) and lists. No limit over all, or one
 *  agent could use it up for the others. */
const CALLS_PER_HOUR = 20, LISTS_PER_HOUR = 3;
const ASKS_FILE = 'table-asks.json';
interface Asks { calls: { at: number; by: string }[]; lists: { at: number; by: string }[]; refused: { at: number; by: string }[] }
const isAsks = (x: unknown): x is Asks => (['calls', 'lists', 'refused'] as const).every((k) => { const v = (x as Partial<Asks> | null)?.[k]; return Array.isArray(v) && v.every((e) => typeof (e as { at?: unknown } | null)?.at === 'number' && typeof (e as { by?: unknown }).by === 'string'); });
const TERMINAL = 'terminal';

/**
 * /reload and `angelia reload` (ADR 0028): the changed routing table is shown to an owner, and taken by the
 * running daemon after their yes. The yes is a daemon-held one (ADR 0024): the request waits in the notify
 * book and is bound to the exact tables it was shown for. Unlike a notification's, it is never a bare word: an
 * agent chooses when its list arrives, so a "yes" to anything else could land on it. The owner names the list.
 */
export class TableReload {
  private readonly file: string;
  private asks: Asks = { calls: [], lists: [], refused: [] };

  constructor(private readonly h: TableReloadHost) {
    this.file = join(h.stateDir, KEPT_DIR, ASKS_FILE);
    // Through a restart too: an agent may ask for one.
    if (h.opt) this.asks = (readKept(this.file, 256 * 1024, isAsks, (l) => h.log(l)) as Asks | undefined) ?? this.asks;
  }

  /** The last hour's, with this one in it. */
  private note(add: Partial<Asks>): void {
    const now = this.h.now(), fresh = <T extends { at: number }>(l: T[]) => l.filter((x) => now - x.at < HOUR_MS && x.at <= now + 60_000);
    this.asks = { calls: [...fresh(this.asks.calls), ...(add.calls ?? [])], lists: [...fresh(this.asks.lists), ...(add.lists ?? [])], refused: [...fresh(this.asks.refused), ...(add.refused ?? [])] };
    try { writeKept(this.file, this.asks); } catch (e) { this.h.log(`${ASKS_FILE} not written: ${(e as Error).message}`); }
  }

  /** /reload, from an owner of the chat. */
  async command(key: string, who: string): Promise<void> {
    if (!this.h.opt) return this.h.tell(key, 'This daemon cannot take a table by itself. Send /restart.');
    const to = await this.h.place(key, who);
    if (!to) return this.h.tell(key, this.h.lines(key).tableNoPrivate());
    if (to.key !== key) await this.h.tell(key, this.h.lines(key).tableInPrivate());
    await this.offer(to, false);
  }

  /** What there is to take, in the answerer's chat: the list, a line why not, or the taking of what needs no yes. */
  private async offer(to: Answerer, byAgent: boolean, from?: string): Promise<void> {
    const key = to.key, L = this.h.lines(key);
    try {
      const p = this.h.opt!.plan(), waits = this.h.notices.waitingIn(key), list = this.needs(p, byAgent ? from : undefined, byAgent);
      if (waits && !waits.table && list.yes.length && !p.restart.length) return await this.h.tell(key, L.tableWaits());
      // An owner's own second /reload: the list as it is now takes the place of the one before, and says so.
      if (waits?.table) { this.h.notices.cancel(waits, 'superseded'); await this.h.tell(key, L.tableSuperseded(waits.id)); }
      if (p.restart.length) return await this.h.tell(key, fitting(p.restart.map((l) => shown(l, p.names).text), this.h.limit(key), (l, more) => L.tableRestart(l, more)), true);
      if (!p.ask.length && !p.free.length) return await this.h.tell(key, L.tableNothing());
      if (list.yes.length) await this.show(to, p, list, byAgent, from);
      else await this.take(to, p.fingerprint, byAgent, from, list.other.map((l) => shown(l, p.names).text));
    } catch (e) { await this.h.tell(key, e instanceof TooLong ? L.tableTooLong() : this.failed(key, e)); }
  }

  /** The changes that need a yes, and the others. An owner's own /reload is their act for whatever grants nothing;
   *  an agent's (of `from`) only for its own profile and its own chat's route. Accepted on the host is a yes given. */
  private needs(p: ReloadPlan, from: string | undefined, byAgent: boolean): { yes: string[]; other: string[] } {
    const asked = byAgent ? p.free.filter((c) => !c.accepted && !(from !== undefined && this.h.own(from, c.at))) : [];
    return { yes: [...p.ask, ...asked.map((c) => c.line)], other: p.free.filter((c) => !asked.includes(c)).map((c) => c.line) };
  }

  /** `angelia reload`: an agent with its own chat's token, or (`key` undefined) a terminal with the owner's.
   *  Neither is a yes. Throws a NoticeError, safe to show. */
  async request(key: string | undefined): Promise<ReloadAnswer> {
    if (!this.h.opt) throw new NoticeError(503, 'this daemon cannot take a table by itself');
    const by = key ?? TERMINAL, mine = (l: { by: string }[]) => l.filter((x) => x.by === by).length;
    this.note({});
    // Counted before anything is read: each call reads and compares three tables, and every chat waits for it.
    if (mine(this.asks.calls) >= CALLS_PER_HOUR) throw new NoticeError(429, `${CALLS_PER_HOUR} calls in the last hour; try again later`);
    this.note({ calls: [{ at: this.h.now(), by }] });
    let p: ReloadPlan;
    try { p = this.h.opt.plan(); } catch (e) { throw this.apiError(e); }
    if (p.restart.length) return { status: 'restart', fields: p.restartFields };
    if (!p.ask.length && !p.free.length) return { status: 'nothing' };
    const list = this.needs(p, key, true);
    if (!list.yes.length) {
      let a: Applied;
      try { a = this.h.opt.apply(p.fingerprint, await this.h.busy()); } catch (e) { throw this.apiError(e); }
      const { waiting } = await this.live(a, key ? `the agent of ${key}` : 'a terminal');
      await this.report(a, p, key, waiting);
      return { status: 'applied', changes: a.changes.length, ...(waiting.length ? { waiting: waiting.length } : {}) };
    }
    // Whatever the list says now: one more line in it would step around a no to the lines alone.
    if (mine(this.asks.refused)) throw new NoticeError(403, 'an owner said no to a list you asked for less than an hour ago; an owner can send /reload');
    const to = await this.h.answerer(key ?? '');
    if (!to) throw new NoticeError(400, 'there is no direct chat with an owner to show the changes in; an owner sends /reload, or runs angelia accept on the host and then angelia reload');
    // Never in place of a request that waits: its owner may be reading it now.
    const waits = this.h.notices.waitingIn(to.key);
    if (waits?.table?.fingerprint === p.fingerprint) return { status: 'waiting' };
    if (waits) throw new NoticeError(429, waits.table ? 'another list of table changes waits for an answer in the chat this one would be shown in; ask again after it' : 'another request waits for an answer in the chat the changes would be shown in', 'waiting');
    if (mine(this.asks.lists) >= LISTS_PER_HOUR) throw new NoticeError(429, 'too many lists of table changes were posted in the last hour; try again later');
    this.note({ lists: [{ at: this.h.now(), by }] });
    try { await this.show(to, p, list, true, key); }
    catch (e) { if (e instanceof TooLong) throw new NoticeError(400, 'the list of changes does not fit one message; the owner reads it on the host with angelia accept --check, takes it with angelia accept, and then angelia reload makes it live'); throw e; }
    return { status: 'asked', where: to.key === key ? 'here' : 'owner' };
  }

  /** An agent, or a terminal, made changes live that are not free fields of its own: an owner hears of it. */
  private async report(a: Applied, p: ReloadPlan, key: string | undefined, waiting: string[]): Promise<void> {
    if (p.free.every((c) => !c.accepted && key !== undefined && this.h.own(key, c.at))) return;
    const name = key === undefined ? undefined : this.h.profileName(key) ?? '?';
    if (!await this.h.tellOwner((L) => L.tableByAgent(a.changes.length, name, waiting))) this.h.log('table live: no direct chat with an owner to tell');
  }

  /** The list, in one message: a second one would not start with Angelia's own words. */
  private async show(to: Answerer, p: ReloadPlan, list: { yes: string[]; other: string[] }, byAgent: boolean, from?: string): Promise<void> {
    const key = to.key, yes = list.yes.map((l) => shown(l, p.names)), other = list.other.map((l) => shown(l, p.names)), cut = [...yes, ...other].some((x) => x.cut);
    const text = (id: string) => this.h.lines(key).tablePreview(id, yes.map((x) => x.text), other.map((x) => x.text), this.h.notices.approveMs, this.h.form(key), cut);
    if (text('x'.repeat(8)).length > this.h.limit(key)) throw new TooLong();
    const n = this.h.notices.open({ chat: key, profile: this.h.profileName(key) ?? '', requester: to.requester, targets: [], text: '', table: { fingerprint: p.fingerprint, byAgent, ...(from !== undefined ? { from } : {}) } });
    await this.h.post(n, text(n.id));
    this.h.log(`table request ${n.id} waiting key=${mask(key)} requester=${mask(to.requester)} changes=${list.yes.length}`);
  }

  /** The requester's own answer, by a reply to the list or its id. `owner`: are they still one? */
  async answered(n: Notice, allow: boolean, owner: boolean): Promise<void> {
    const key = n.chat, L = this.h.lines(key);
    if (!allow) {
      this.h.notices.cancel(n);
      // The one who asked is refused for the hour. An owner's own list has no asker, and their /reload always works.
      if (n.table!.byAgent) this.note({ refused: [{ at: this.h.now(), by: n.table!.from ?? TERMINAL }] });
      return this.h.tell(key, L.cancel(n));
    }
    this.h.notices.accepted(n);
    if (!owner) { this.h.log(`table request ${n.id} refused key=${mask(key)} reason=not-an-owner-now`); return this.h.tell(key, L.tableNotOwner()); }
    await this.take({ key, requester: n.requester }, n.table!.fingerprint, n.table!.byAgent, n.table!.from);
  }

  /** `unseen`: what goes in with no yes, and no list shown before: the reply names each. */
  private async take(to: Answerer, fingerprint: string, byAgent: boolean, from?: string, unseen: string[] = []): Promise<void> {
    const key = to.key;
    let a: Applied;
    try { a = this.h.opt!.apply(fingerprint, await this.h.busy()); }
    catch (e) {
      if (!(e instanceof ReloadChanged)) return this.h.tell(key, this.failed(key, e));
      this.h.log(`table not taken key=${mask(key)}: it changed since it was shown`);
      await this.h.tell(key, this.h.lines(key).tableChanged());
      // Shown again, for a yes of its own.
      return this.offer(to, byAgent, from);
    }
    const t = await this.live(a, mask(to.requester)), L = this.h.lines(key);
    if (!this.h.profileName(key)) return;
    const live = L.tableLive({ count: a.changes.length, ...t, closed: a.closed, problems: a.problems.length > a.closed.length });
    if (unseen.length) await this.h.tell(key, fitting(unseen, this.h.limit(key), (l, more) => L.tableTook(live, l, more)), true);
    else await this.h.tell(key, live);
  }

  /** `waiting`: the profiles still held (L5): one whose old session ended in the settle wait is compiled already. */
  private async live(a: Applied, by: string): Promise<Touched & { waiting: string[] }> {
    this.h.log(`table live by=${by}${a.compiled.length ? ` compiled=${a.compiled.join(',')}` : ''}${a.closed.length ? ` closed=${a.closed.join(',')}` : ''}${a.waiting.length ? ` waiting=${a.waiting.join(',')}` : ''}: ${a.changes.map((c) => visible(c)).join('; ') || 'the accepted copy only'}`);
    for (const x of [...a.notes, ...a.problems]) this.h.log(`table live: ${x}`);
    const t = await this.h.applied(a);
    void this.h.opt?.after?.(a).then((lines) => { for (const l of lines) this.h.log(`table live: ${l}`); }, (e: Error) => this.h.log(`table live: ${e.message}`));
    return { ...t, waiting: a.waiting.filter((n) => readGuard(this.h.stateDir, n)?.waits) };
  }

  private logFailed(e: Error): void { this.h.log(`table not taken: ${e.message}${e instanceof ReloadError && e.detail ? `: ${e.detail}` : ''}`); }

  /** The line for a plan or an apply that threw: the reason when it is one for a chat, the rest in the log. */
  private failed(key: string, e: unknown): string {
    const x = e as Error, L = this.h.lines(key);
    this.logFailed(x);
    if (e instanceof NotPutBack) return L.tableHalf(x.message);
    if (e instanceof NoticeError) return L.tableFailed(x.message);
    return L.tableFailed(e instanceof ReloadError ? x.message : BUSY.test(x.message) ? 'the table is being written by another process' : 'something failed');
  }
  private apiError(e: unknown): NoticeError {
    const x = e as Error;
    this.logFailed(x);
    return new NoticeError(e instanceof ReloadError ? 400 : 503, e instanceof ReloadError ? e.plain : BUSY.test(x.message) ? 'the table or the compiled files are being written by another process; try again' : 'it failed; the daemon log says why');
  }
}

const BUSY = /being written by another process|another compile is writing/;
class TooLong extends Error {}
