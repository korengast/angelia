/**
 * `angelia profile new`: an owner asks a profile's agent for a new profile, answers yes to a preview, and
 * gets it with a WhatsApp group of its own (ADR 0027). The request waits as a notify request does
 * (NoticeBook: one per chat, the same answers). This file is what happens after the yes: the checks again,
 * the group, the profile and its route, the first turn, and what a restart in between leaves to finish.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { NoticeError, noticeText } from './notices.js';
import type { LineTable } from './lines.js';
import type { Onboarded, Sender } from './orchestrator.js';

export type NewProfileRequest = { name: string; purpose?: string };
/** Why nothing was created, by its key in the language files (profileNew.reason.*). */
export type NewProfileWhy = 'off' | 'customer' | 'isolated' | 'telegram' | 'onboard' | 'owner' | 'offline' | 'cap' | 'name' | 'long' | 'taken' | 'table' | 'ledger' | 'restarted' | 'refused' | 'failed';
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
export interface Creation { id: string; at: number; chat: string; profile: string; requester: string; name: string; purpose?: string; step: Step; group?: string }

/** The ledger (one JSON row per step). It backs the day's limit and what a restart left unfinished. */
export class CreationBook {
  constructor(private readonly file: string, private readonly now: () => number, private readonly log: (l: string) => void) {}

  private rows(): Creation[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split('\n').flatMap((l) => { try { return l ? [JSON.parse(l) as Creation] : []; } catch { return []; } });
  }
  /** Each creation as its last row has it. */
  private all(): Creation[] {
    const by = new Map<string, Creation>();
    for (const r of this.rows()) by.set(r.id, { ...by.get(r.id), ...r });
    return [...by.values()];
  }
  /** Throws when it cannot be written and `must`: WhatsApp is never asked for a group the next start would not know of. */
  write(c: Creation, step: Step, must = false): void {
    c.step = step;
    try { appendFileSync(this.file, JSON.stringify({ ...c, at: this.now() }) + '\n', { mode: 0o600 }); }
    catch (e) {
      this.log(`new profile ${c.id} ledger write failed: ${(e as Error).message}`);
      if (must) throw new NewProfileError(503, 'the ledger of new profiles cannot be written', 'ledger');
    }
  }
  /** Groups asked of WhatsApp today, whatever came of it. */
  today(): number {
    const day = new Date(this.now()).toDateString();
    return this.rows().filter((r) => r.step === 'create' && new Date(r.at).toDateString() === day).length;
  }
  unfinished(): Creation[] { return this.all().filter((c) => c.step !== 'done' && c.step !== 'end'); }
  /** The groups of this name that a failed creation of this requester left with no profile, newest first. */
  leftovers(name: string, requester: string): string[] {
    return this.all().filter((c) => c.step === 'end' && c.group && c.name === name && c.requester === requester).map((c) => c.group!).reverse();
  }
}

export interface NewProfilesHost {
  /** Throws a NewProfileError when the chat may not (or no more) have this made. */
  check(key: string, name: string, requester: string): void;
  /** Throws a NewProfileError when the day's limit of groups is reached. */
  room(): void;
  whatsapp(): Sender | undefined;
  /** The profile and route for the group, live when it returns. */
  make(chat: string, name: string, owner: string): Promise<Onboarded>;
  /** The onboarding prompt of a profile made before a restart. */
  prompt(profile: string, chat: string, name: string): string;
  /** The profile a route gives this WhatsApp chat. */
  routed(chat: string): string | undefined;
  /** The first turn of the group, queued; `started` when it runs. */
  firstTurn(chat: string, profile: string, preface: string, text: string, started: () => void): void;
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

  /** The yes: one creation at a time for the instance, so the limit and the names hold. Never rejects. */
  start(c: Creation): Promise<void> {
    this.book.write(c, 'yes');
    return this.chain = this.chain.then(() => this.run(c)).catch((e: Error) => this.fault(c, e));
  }

  private async run(c: Creation): Promise<void> {
    try { this.h.check(c.chat, c.name, c.requester); } catch (e) { return this.over(c, e); }
    const release = this.hold();
    try {
      c.group = await this.leftover(c);
      if (!c.group) {
        try { this.h.room(); this.book.write(c, 'create', true); } catch (e) { return await this.over(c, e); }
        const since = Date.now();
        try { c.group = await this.create(c); } catch (e) {
          if (e instanceof GroupNotMade) return await this.over(c, e);
          this.h.log(`new profile ${c.id}: no answer to the group's creation (${(e as Error).message}); looking for it`);
          if (!await this.find(c, since)) return;
        }
      }
      this.book.write(c, 'group');
      await this.finish(c, true);
    } finally { release(); }
  }

  private async create(c: Creation): Promise<string> {
    const wa = this.h.whatsapp();
    if (!wa?.createGroup) throw new GroupNotMade('whatsapp: not connected', true);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('timed out')), this.h.timeoutMs); });
    try { return await Promise.race([wa.createGroup(c.name, c.requester), late]); } finally { clearTimeout(timer); }
  }

  /** After a create with no answer: the group, when WhatsApp lists it. Otherwise the chat is told, and it is over. */
  private async find(c: Creation, since: number): Promise<boolean> {
    let id: string | null | undefined;
    try { id = await this.h.whatsapp()?.findGroup?.(c.name, since); } catch (e) { this.h.log(`new profile ${c.id}: groups not listed (${(e as Error).message})`); }
    if (id && !this.h.routed(id)) { c.group = id; return true; }
    this.book.write(c, 'end');
    const L = this.h.lines(c.chat);
    await this.say(c, id === null ? L.newProfileNoGroup(c) : L.newProfileUnknown(c));
    return false;
  }

  /** Is there a group left for this name? Asking for it again makes none, so the day's limit does not stop it. */
  hasLeftover(name: string, requester: string): boolean { return this.book.leftovers(name, requester).some((g) => !this.h.routed(g)); }

  /** A group a failed creation of the same name left with no profile: used again, if the bot is still in it. */
  private async leftover(c: Creation): Promise<string | undefined> {
    for (const g of this.book.leftovers(c.name, c.requester)) {
      if (this.h.routed(g)) continue;
      try { if (await this.h.whatsapp()?.people?.(g)) return g; } catch { /* gone, or not a member: a new one */ }
    }
    return undefined;
  }

  /** The group is there: its profile and route, its first turn, and the report. */
  private async finish(c: Creation, tell: boolean): Promise<void> {
    const chat = c.group!;
    let made: Pick<Onboarded, 'name' | 'prompt' | 'git'>;
    try {
      const name = this.h.routed(chat);
      made = name ? { name, prompt: this.h.prompt(name, chat, c.name) } : await this.h.make(chat, c.name, c.requester);
    } catch (e) {
      this.h.log(`new profile ${c.id}: group made, profile failed: ${(e as Error).message}`);
      this.book.write(c, 'end');
      return this.say(c, this.h.lines(c.chat).newProfileHalf(c));
    }
    this.book.write(c, 'made');
    this.h.log(`new profile ${c.id} made profile=${made.name} key=whatsapp:${chat}`);
    void made.git?.then((g) => this.h.log(`new profile git profile=${made.name} ${g}`));
    await this.greet(c, made.name, made.prompt, tell);
  }

  private async greet(c: Creation, profile: string, prompt: string, tell: boolean): Promise<void> {
    const chat = c.group!, wa = this.h.whatsapp();
    let people: string[] | undefined;
    try { people = await wa?.people?.(chat); } catch { /* not known: as if the owner is in */ }
    const L = this.h.lines(c.chat);
    // Only the bot is in it: WhatsApp did not add the owner (their privacy settings). A question asked now
    // would never reach them, since someone who joins does not see earlier messages.
    if (people && !people.length) {
      this.waiting.set(chat, { c, preface: `${prompt}\n\n${purposeNote(c)}`.trim() });
      this.h.replay();
      if (!tell) return;
      let sent = false;
      try {
        const link = await wa?.inviteLink?.(chat), to = await wa?.jidOf?.(c.requester);
        if (link && to) { await this.h.direct(to, L.newProfileInvite(c, link)); sent = true; }
      } catch (e) { this.h.log(`new profile ${c.id}: invite link not sent: ${(e as Error).message}`); }
      return this.say(c, sent ? L.newProfileInvited(c, profile) : L.newProfileNoLink(c, profile));
    }
    this.h.firstTurn(chat, profile, prompt, firstText(c), () => this.book.write(c, 'done'));
    this.h.replay();
    if (tell) await this.say(c, L.newProfileMade(c, profile));
  }

  /** The preface of the first message in a group whose owner was not in when it was made. Once. */
  takeFirst(chat: string): string | undefined {
    const w = this.waiting.get(chat);
    if (!w) return undefined;
    this.waiting.delete(chat);
    this.book.write(w.c, 'done');
    return w.preface;
  }

  /** On start: what the last run left between two steps is finished or told. WhatsApp is never asked for a group here. */
  resume(whenUp: (key: string, go: () => void) => void): void {
    let left: Creation[];
    try { left = this.book.unfinished(); } catch (e) { this.h.log(`new profile: ledger not read: ${(e as Error).message}`); return; }
    for (const c of left) {
      // Before any message can come: one of the group found below must not start onboarding.
      const release = c.step === 'create' || c.step === 'group' ? this.hold() : () => {};
      whenUp(`whatsapp:${c.group ?? ''}`, () => {
        this.chain = this.chain.then(() => this.again(c)).catch((e: Error) => this.fault(c, e)).finally(release);
      });
    }
  }
  private async again(c: Creation): Promise<void> {
    this.h.log(`new profile ${c.id}: cut by a restart after "${c.step}"`);
    if (c.step === 'yes') return this.over(c, new NewProfileError(503, 'restarted', 'restarted'));
    // Its route was taken out since: the owner's change stands.
    if (c.step === 'made' && !this.h.routed(c.group!)) { this.book.write(c, 'end'); return; }
    if (c.step === 'create') { if (!await this.find(c, c.at)) return; this.book.write(c, 'group'); }
    // The report went out with `made`, or was lost with the run: the group's own first message says it is live.
    await this.finish(c, c.step === 'group');
  }

  private over(c: Creation, e: unknown): Promise<void> {
    this.h.log(`new profile ${c.id} not made: ${(e as Error).message}`);
    this.book.write(c, 'end');
    const why: NewProfileWhy = e instanceof NewProfileError ? e.code : e instanceof GroupNotMade ? (e.offline ? 'offline' : 'refused') : 'failed';
    return this.say(c, this.h.lines(c.chat).newProfileRefused(c, why));
  }
  private async fault(c: Creation, e: Error): Promise<void> {
    this.h.log(`new profile ${c.id} failed after "${c.step}": ${e.message}`);
    // Live already: only its first turn or the report is missing, and the next start picks that up.
    if (c.step === 'made' || c.step === 'done') return;
    this.book.write(c, 'end');
    await this.say(c, c.group ? this.h.lines(c.chat).newProfileHalf(c) : this.h.lines(c.chat).newProfileUnknown(c));
  }
  private say(c: Creation, line: string): Promise<void> {
    return this.h.tell(c.chat, line).catch((e: Error) => this.h.log(`new profile ${c.id} line failed: ${e.message}`));
  }
}

const purposeNote = (c: Creation): string => (c.purpose ? `When the owner asked for this profile, they approved this description of it:\n${c.purpose}` : '');
/** The first turn's message: nobody has written in the group yet. */
const firstText = (c: Creation): string => `The owner just asked Angelia for this new profile, "${c.name}", and this new group holds only the two of you. Nobody has written here yet; your answer is the first message.${c.purpose ? `\n${purposeNote(c)}` : ' Ask what it is for.'}`;
