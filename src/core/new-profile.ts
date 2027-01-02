/**
 * `angelia profile new`: an owner asks a profile's agent for a new profile, answers yes to a preview, and
 * gets it with a WhatsApp group of its own (ADR 0027). The request waits as a notify request does
 * (NoticeBook: one per chat, the same answers). This file is what happens after the yes: the checks again,
 * the group, the profile and its route, the first turn, and what a restart in between leaves to finish.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { NoticeError, noticeText } from './notices.js';
import type { LineTable } from './lines.js';
import type { Onboarded, Sender } from './orchestrator.js';

export type NewProfileRequest = { name: string; purpose?: string };
/** Why nothing was created, by its key in the language files (profileNew.reason.*). */
export type NewProfileWhy = 'off' | 'customer' | 'isolated' | 'telegram' | 'onboard' | 'owner' | 'offline' | 'cap' | 'name' | 'long' | 'taken' | 'table' | 'ledger' | 'restarted' | 'member' | 'refused' | 'failed';
export class NewProfileError extends NoticeError {
  constructor(status: 400 | 403 | 429 | 503, message: string, readonly code: NewProfileWhy) { super(status, message); }
}
/** Sender.createGroup: surely no group was made (not connected, or WhatsApp said no). Any other throw may have left one. */
export class GroupNotMade extends Error {
  constructor(message: string, readonly offline = false) { super(message); }
}

export const NEW_NAME_MAX = 60;
export const PURPOSE_MAX = 1000;
/** Letters of any script, digits, spaces and a few marks: a name in the preview must not read as a sentence of it. */
export function newProfileName(raw: string): string {
  const no = (why: string) => new NewProfileError(400, `the name ${why}`, 'name');
  if (/[\r\n\u2028\u2029\u0085]/.test(raw)) throw no('is one line');
  const name = noticeText(raw).replace(/\s+/g, ' ').trim();
  if (!/[\p{L}\p{N}]/u.test(name)) throw no('needs at least one letter or digit');
  if (!/^[\p{L}\p{M}\p{N} '\u2019&_-]*$/u.test(name)) throw no('holds only letters, digits, spaces and - _ & \'');
  if (name.length > NEW_NAME_MAX) throw no(`is at most ${NEW_NAME_MAX} characters`);
  return name;
}
export function newProfilePurpose(raw: string | undefined): string | undefined {
  const text = noticeText(raw ?? '').trim();
  if (text.length > PURPOSE_MAX) throw new NewProfileError(400, `the purpose is over ${PURPOSE_MAX} characters`, 'long');
  return text || undefined;
}

/**
 * How far one creation got. `yes`: answered. `create`: WhatsApp is being asked (it counts toward the day's
 * limit). `group`: the group exists. `made`: its profile and route are live. `done`: its first turn started.
 * `end`: over with no profile; one with a `group` left that group with no route.
 */
type Step = 'yes' | 'create' | 'group' | 'made' | 'done' | 'end';
export interface Creation {
  id: string; at: number; chat: string; profile: string; requester: string; name: string; purpose?: string; step: Step; group?: string;
  /** The requester's full WhatsApp id, from their yes: who is added, and who gets the link. Never guessed from `requester`. */
  jid?: string;
  /** When WhatsApp was asked for the group (this machine's clock). */
  asked?: number;
  /** Over with no answer from WhatsApp: a group may exist, or appear later. */
  unsure?: boolean;
  /** `made`, and the owner was not in the group yet: the first turn waits for their first message there. */
  absent?: boolean;
}

/** The ledger is cut back when it passes this many rows. */
export const LEDGER_ROWS = 1000;
/** Of the creations that are over, this many are kept of each kind: those that left a group (or may have), and the rest. */
const KEPT_OVER = 100;
/** Rows of a create stay this long, so the day's count never drops, whatever the clock's zone does. */
const KEPT_CREATES_MS = 48 * 3600_000;

/** The ledger (one JSON row per step). It backs the day's limit and what a restart left unfinished. Read
 *  once: this daemon is its only writer, and keeps the rows. */
export class CreationBook {
  private kept?: Creation[];
  constructor(private readonly file: string, private readonly now: () => number, private readonly log: (l: string) => void) {}

  private rows(): Creation[] {
    if (this.kept) return this.kept;
    let text = '';
    try { if (existsSync(this.file)) text = readFileSync(this.file, 'utf8'); } catch (e) {
      this.log(`new profile ledger not read: ${(e as Error).message}`);
      throw new NewProfileError(503, 'the ledger of new profiles cannot be read', 'ledger');
    }
    this.kept = text.split('\n').flatMap((l) => { try { return l ? [JSON.parse(l) as Creation] : []; } catch { return []; } });
    this.prune();
    return this.kept;
  }
  /** Each creation as its last row has it, in the order they began. */
  private all(): Creation[] {
    const by = new Map<string, Creation>();
    for (const r of this.rows()) by.set(r.id, { ...by.get(r.id), ...r });
    return [...by.values()];
  }
  /** Past LEDGER_ROWS: open creations stay whole, the creates of the last two days stay, and of those that
   *  are over the newest stay, as one row each. */
  private prune(): void {
    if (this.kept!.length <= LEDGER_ROWS) return;
    const all = this.all(), over = all.filter((c) => isOver(c)), left = (c: Creation) => !!c.group && c.step === 'end' || !!c.unsure;
    const from = this.now() - KEPT_CREATES_MS, counted = new Set(this.kept!.filter((r) => r.step === 'create' && r.at >= from).map((r) => r.id));
    // One whose create stays keeps its last row too, or it would read as open.
    const last = new Map([...over.filter(left).slice(-KEPT_OVER), ...over.filter((c) => !left(c)).slice(-KEPT_OVER), ...over.filter((c) => counted.has(c.id))].map((c) => [c.id, c]));
    const open = new Set(all.filter((c) => !isOver(c)).map((c) => c.id));
    const seen = new Set<string>();
    const rows = [...this.kept!].reverse().flatMap((r) => {
      if (open.has(r.id)) return [r];
      const out: Creation[] = [];
      if (!seen.has(r.id) && last.has(r.id)) out.push(last.get(r.id)!);
      seen.add(r.id);
      if (r.step === 'create' && r.at >= from) out.push(r);
      return out;
    }).reverse();
    try {
      writeFileSync(`${this.file}.tmp`, rows.map((r) => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
      this.kept = rows;
    } catch (e) { this.log(`new profile ledger not cut back: ${(e as Error).message}`); }
  }
  /** Throws when it cannot be written and `must`: WhatsApp is never asked for a group the next start would not know of. */
  write(c: Creation, step: Step, must = false): void {
    const row = { ...c, step, at: this.now() };
    try {
      const rows = this.rows();
      appendFileSync(this.file, JSON.stringify(row) + '\n', { mode: 0o600 });
      rows.push(row);
      this.prune();
    } catch (e) {
      this.log(`new profile ${c.id} ledger write failed: ${(e as Error).message}`);
      if (must) throw new NewProfileError(503, 'the ledger of new profiles cannot be written', 'ledger');
      this.kept?.push(row);
    }
    c.step = step;
  }
  /** Groups asked of WhatsApp today, whatever came of it. */
  today(): number {
    const day = new Date(this.now()).toDateString();
    return this.rows().filter((r) => r.step === 'create' && new Date(r.at).toDateString() === day).length;
  }
  unfinished(): Creation[] { return this.all().filter((c) => !isOver(c)); }
  /** The groups of this name that a failed creation of this requester left with no profile, newest first. */
  leftovers(name: string, requester: string): string[] {
    return this.all().filter((c) => c.step === 'end' && c.group && c.name === name && c.requester === requester).map((c) => c.group!).reverse();
  }
  /** Since when a group of this name may exist unknown to us: the first create of this requester that WhatsApp never answered. */
  unsureSince(name: string, requester: string): number | undefined {
    return this.all().find((c) => c.step === 'end' && c.unsure && !c.group && c.name === name && c.requester === requester)?.asked;
  }
}
const isOver = (c: Creation): boolean => c.step === 'done' || c.step === 'end';

export interface NewProfilesHost {
  /** Throws a NewProfileError when the chat may not (or no more) have this made. */
  check(key: string, name: string, requester: string): void;
  /** Throws a NewProfileError when WhatsApp cannot be asked for a group now: not connected, or the day's limit is reached. */
  room(): void;
  whatsapp(): Sender | undefined;
  /** The profile and route for the group. The route may be live before it returns. */
  make(chat: string, name: string, owner: string): Promise<Onboarded>;
  /** The onboarding prompt of a profile made before a restart. */
  prompt(profile: string, chat: string, name: string): string;
  /** Why a profile made before runs in print mode, when that is for want of tmux. */
  noTmux(profile: string): Onboarded['noTmux'];
  /** The profile a route gives this WhatsApp chat. */
  routed(chat: string): string | undefined;
  /** The next place in the WhatsApp chat's queue. Resolves when the job ended, or was dropped unrun. */
  queue(chat: string, job: () => Promise<void>): Promise<void>;
  /** The first turn of the group, run now: called from its queue. */
  firstTurn(chat: string, profile: string, preface: string, text: string): Promise<void>;
  /** Messages kept from before the chat had a route (hold_unmatched_minutes) go in, behind the first turn. */
  replay(): void;
  tell(key: string, line: string): Promise<void>;
  /** A line straight to a WhatsApp chat, within the outgoing limit. */
  direct(jid: string, line: string): Promise<void>;
  lines(key: string): LineTable;
  log(line: string): void;
  /** How long one create may take before it counts as unanswered. */
  timeoutMs: number;
}

/** How long a look at WhatsApp's groups, or at who is in one, may take. One creation makes the messages of
 *  unknown groups wait for at most a look for a group left before, the create (timeoutMs), a look for one with
 *  no answer, and the writing of the profile (30 s for grok's trust): about three and a half minutes (docs/reference.md, ADR 0027). */
const LOOK_MS = 45_000;
async function within<T>(ms: number, p: Promise<T> | undefined): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('timed out')), ms); });
  try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
}

/** What is left to do once unknown groups need not wait any more: the lines to the owner. */
type After = () => Promise<void>;
/** A place in the new group's queue, taken before its route is live. What runs there is given later, or nothing. */
interface Slot { give(job?: () => Promise<void>): void; over: Promise<void> }

export class NewProfiles {
  private chain: Promise<void> = Promise.resolve();
  private busy = 0;
  private settle?: { p: Promise<void>; done: () => void };
  /** Groups whose owner is not in yet: the first turn waits for the first message there. */
  private waiting = new Map<string, { c: Creation; preface: string }>();
  constructor(readonly book: CreationBook, private readonly h: NewProfilesHost) {}

  /** While a group is being made its id is not known: a message or a join of an unknown WhatsApp group
   *  waits for this, or it could start onboarding or take an armed profile. Unset: nothing is being made. */
  get making(): Promise<void> | undefined { return this.settle?.p; }
  private hold(): () => void {
    this.busy++;
    if (!this.settle) { let done!: () => void; const p = new Promise<void>((r) => { done = r; }); this.settle = { p, done }; }
    let over = false;
    return () => { if (over) return; over = true; if (--this.busy === 0) { this.settle?.done(); this.settle = undefined; } };
  }
  private slot(chat: string): Slot {
    let give!: Slot['give'];
    const job = new Promise<(() => Promise<void>) | undefined>((r) => { give = r; });
    return { give, over: this.h.queue(chat, async () => { await (await job)?.(); }) };
  }

  /** The yes: one creation at a time for the instance, so the limit and the names hold. Never rejects. */
  start(c: Creation): Promise<void> {
    this.book.write(c, 'yes');
    return this.next(c, () => this.run(c));
  }
  private next(c: Creation, job: () => Promise<After>): Promise<void> {
    return this.chain = this.chain.then(async () => { await (await job())(); }).catch((e: Error) => this.fault(c, e));
  }

  private async run(c: Creation): Promise<After> {
    try {
      this.h.check(c.chat, c.name, c.requester);
      // A bare id can be a phone or a lid; the wrong guess would add a stranger.
      if (!c.jid) throw new NewProfileError(403, 'the yes does not say which WhatsApp account it came from', 'member');
    } catch (e) { return this.over(c, e); }
    const release = this.hold();
    try {
      try { c.group = await within(LOOK_MS, this.leftover(c)); } catch (e) { return this.unknown(c, e); }
      if (!c.group) {
        c.asked = Date.now();
        try { this.h.room(); this.book.write(c, 'create', true); } catch (e) { return this.over(c, e); }
        try { c.group = await this.create(c); } catch (e) {
          if (e instanceof GroupNotMade) return this.over(c, e);
          this.h.log(`new profile ${c.id}: no answer to the group's creation (${(e as Error).message}); looking for it`);
          const lost = await this.find(c);
          if (lost) return lost;
        }
      }
      this.book.write(c, 'group');
      return await this.finish(c, true);
    } finally { release(); }
  }

  private async create(c: Creation): Promise<string> {
    const wa = this.h.whatsapp();
    if (!wa?.createGroup) throw new GroupNotMade('whatsapp: not connected', true);
    const asked = wa.createGroup(c.name, c.jid!);
    // An answer after we gave up is not lost.
    asked.then((g) => this.arrived(c, g), () => {});
    return (await within(this.h.timeoutMs, asked))!;
  }
  private arrived(c: Creation, group: string): void {
    if (c.step === 'create') { c.group = group; return; }
    if (c.step !== 'end' || c.group || this.h.routed(group)) return;
    this.h.log(`new profile ${c.id}: the group's creation was answered late`);
    c.group = group;
    // Its row now names the group, so the next request for this name takes it (leftover).
    this.book.write(c, 'end');
    void this.say(c, this.h.lines(c.chat).newProfileLate(c));
  }

  /** After a create with no answer: takes the group when WhatsApp lists it. Otherwise it is over, and this is the line. */
  private async find(c: Creation): Promise<After | undefined> {
    let id: string | null | undefined;
    try { id = await this.look(c.name, c.asked ?? c.at); } catch (e) { if (!c.group) return this.unknown(c, e); }
    // It may have answered meanwhile (arrived).
    c.group ??= id ?? undefined;
    if (c.group) return undefined;
    c.unsure = true;
    this.book.write(c, 'end');
    return () => this.say(c, this.h.lines(c.chat).newProfileNoGroup(c));
  }
  /** WhatsApp could not be asked, or its answer does not settle it: a group may exist. */
  private unknown(c: Creation, e: unknown): After {
    this.h.log(`new profile ${c.id}: groups not known (${(e as Error).message})`);
    c.unsure = true;
    this.book.write(c, 'end');
    return () => this.say(c, this.h.lines(c.chat).newProfileUnknown(c));
  }
  /** Our group of this name since then, or null. Throws when that cannot be told. */
  private async look(name: string, since: number): Promise<string | null> {
    const id = await within(LOOK_MS, this.h.whatsapp()?.findGroup?.(name, since));
    if (id === undefined) throw new Error('whatsapp: not connected');
    return id && !this.h.routed(id) ? id : null;
  }

  /** May there be a group left for this name? Asking for it again makes none, so the day's limit does not stop it. */
  hasLeftover(name: string, requester: string): boolean {
    return this.book.leftovers(name, requester).some((g) => !this.h.routed(g)) || this.book.unsureSince(name, requester) !== undefined;
  }

  /** The group a creation of the same name left with no profile, if the bot is still in it; or the one a
   *  create with no answer made after all. Throws when WhatsApp cannot tell: then none is asked for either. */
  private async leftover(c: Creation): Promise<string | undefined> {
    const left = this.book.leftovers(c.name, c.requester).filter((g) => !this.h.routed(g));
    for (const g of left) try { if (await this.h.whatsapp()?.people?.(g)) return g; } catch { /* gone, or not a member: a new one */ }
    const since = this.book.unsureSince(c.name, c.requester);
    if (since === undefined) return undefined;
    c.asked = since;
    return await this.look(c.name, since) ?? undefined;
  }

  /** The group is there: its profile and route, its first turn, and the report. `slot`: taken already (resume). */
  private async finish(c: Creation, tell: boolean, slot = this.slot(c.group!)): Promise<After> {
    const chat = c.group!;
    try {
      let made: Pick<Onboarded, 'name' | 'prompt' | 'git' | 'noTmux'>;
      try {
        const name = this.h.routed(chat);
        made = name ? { name, prompt: this.h.prompt(name, chat, c.name), noTmux: this.h.noTmux(name) } : await this.h.make(chat, c.name, c.requester);
      } catch (e) {
        this.h.log(`new profile ${c.id}: group made, profile failed: ${(e as Error).message}`);
        const name = this.h.routed(chat);
        if (!name) { this.book.write(c, 'end'); return () => this.say(c, this.h.lines(c.chat).newProfileHalf(c)); }
        // Only a step after the table was committed failed: the profile is live.
        made = { name, prompt: this.h.prompt(name, chat, c.name), noTmux: this.h.noTmux(name) };
      }
      if (c.step !== 'made') this.book.write(c, 'made');
      this.h.log(`new profile ${c.id} made profile=${made.name} key=whatsapp:${chat}${made.noTmux ? ` tui=false tmux=${made.noTmux}` : ''}`);
      void made.git?.then((g) => this.h.log(`new profile git profile=${made.name} ${g}`));
      let looked!: (absent: boolean) => void;
      const absent = new Promise<boolean>((r) => { looked = r; });
      slot.give(async () => {
        const out = await this.ownerOut(c);
        // Only the bot is in it: WhatsApp did not add the owner (their privacy settings). A question asked now
        // would never reach them, since someone who joins does not see earlier messages.
        if (out) {
          this.waiting.set(chat, { c, preface: `${made.prompt}\n\n${purposeNote(c)}`.trim() });
          if (!c.absent) { c.absent = true; this.book.write(c, 'made'); }
        } else this.book.write(c, 'done');
        looked(out);
        if (!out) await this.h.firstTurn(chat, made.name, made.prompt, firstText(c));
      });
      // Dropped unrun (a /stop there): the next start asks.
      void slot.over.then(() => looked(false));
      this.h.replay();
      return async () => { const out = await absent; if (tell) await (out ? this.invite(c, made.name) : this.say(c, this.h.lines(c.chat).newProfileMade(c, made.name))); if (tell && made.noTmux) await this.say(c, this.h.lines(c.chat).newProfileNoTmux(made.name, made.noTmux)); };
    } finally { slot.give(); }
  }

  private async ownerOut(c: Creation): Promise<boolean> {
    let people: string[] | undefined;
    try { people = await within(LOOK_MS, this.h.whatsapp()?.people?.(c.group!)); } catch { /* not known */ }
    // Not known: as it was, and at first as if the owner is in.
    return people ? !people.length : !!c.absent;
  }
  private async invite(c: Creation, profile: string): Promise<void> {
    const L = this.h.lines(c.chat);
    let sent = false;
    try {
      const link = await this.h.whatsapp()?.inviteLink?.(c.group!);
      if (link && c.jid) { await this.h.direct(c.jid, L.newProfileInvite(c, link)); sent = true; }
    } catch (e) { this.h.log(`new profile ${c.id}: invite link not sent: ${(e as Error).message}`); }
    await this.say(c, sent ? L.newProfileInvited(c, profile) : L.newProfileNoLink(c, profile));
  }

  /** The preface of the first message in a group whose owner was not in when it was made. Once. */
  takeFirst(chat: string): string | undefined {
    const w = this.waiting.get(chat);
    if (!w) return undefined;
    this.waiting.delete(chat);
    this.book.write(w.c, 'done');
    return w.preface;
  }

  /** On start: what the last run left between two steps is finished or told. WhatsApp is never asked for a
   *  group here. Called before any message can come. */
  resume(whenUp: (key: string, go: () => void) => void): void {
    let left: Creation[];
    try { left = this.book.unfinished(); } catch { return; }
    for (const c of left) {
      // One of the group found below must not start onboarding; one of a group we know waits behind its first turn.
      const release = c.step === 'create' || c.step === 'group' ? this.hold() : () => {};
      const slot = c.group ? this.slot(c.group) : undefined;
      whenUp(`whatsapp:${c.group ?? ''}`, () => {
        void this.next(c, async () => { try { return await this.again(c, slot); } finally { slot?.give(); release(); } });
      });
    }
  }
  private async again(c: Creation, slot?: Slot): Promise<After> {
    this.h.log(`new profile ${c.id}: cut by a restart after "${c.step}"`);
    if (c.step === 'yes') return this.over(c, new NewProfileError(503, 'restarted', 'restarted'));
    // Its route was taken out since: the owner's change stands.
    if (c.step === 'made' && !this.h.routed(c.group!)) { this.book.write(c, 'end'); return async () => {}; }
    // The report went out with `made`, or was lost with the run: the group's own first message says it is live.
    const tell = c.step !== 'made';
    if (c.step === 'create') { const lost = await this.find(c); if (lost) return lost; this.book.write(c, 'group'); }
    return this.finish(c, tell, slot);
  }

  private over(c: Creation, e: unknown): After {
    this.h.log(`new profile ${c.id} not made: ${(e as Error).message}`);
    this.book.write(c, 'end');
    const why: NewProfileWhy = e instanceof NewProfileError ? e.code : e instanceof GroupNotMade ? (e.offline ? 'offline' : 'refused') : 'failed';
    return () => this.say(c, this.h.lines(c.chat).newProfileRefused(c, why));
  }
  private async fault(c: Creation, e: Error): Promise<void> {
    this.h.log(`new profile ${c.id} failed after "${c.step}": ${e.message}`);
    // Live already: only its first turn or the report is missing, and the next start picks that up.
    if (c.step === 'made' || isOver(c)) return;
    if (c.step === 'yes') return this.over(c, e)();
    if (!c.group) return this.unknown(c, e)();
    this.book.write(c, 'end');
    await this.say(c, this.h.lines(c.chat).newProfileHalf(c));
  }
  private say(c: Creation, line: string): Promise<void> {
    return this.h.tell(c.chat, line).catch((e: Error) => this.h.log(`new profile ${c.id} line failed: ${e.message}`));
  }
}

const purposeNote = (c: Creation): string => (c.purpose ? `When the owner asked for this profile, they approved this description of it:\n${c.purpose}` : '');
/** The first turn's message. One written in the group meanwhile waits behind this turn. */
const firstText = (c: Creation): string => `The owner just asked Angelia for this new profile, "${c.name}", and this new group holds only the two of you. This is its first turn, and your answer is the bot's first message here; anything written in the group meanwhile comes as the next message.${c.purpose ? `\n${purposeNote(c)}` : ' Ask what it is for.'}`;
