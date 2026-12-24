import { randomBytes } from 'node:crypto';

/**
 * Who started the turn that runs now in a chat, and every message that went into it (GET /turn-origin),
 * and a one-use grant bound to that turn (POST /turn-origin/grant, /turn-origin/check). For a helper
 * outside the agent (an admin SSH key, say) that must act only when an owner of the instance is the one
 * steering the agent. The daemon builds all of it from its own facts on each message, never from text
 * in the message.
 *
 * A grant needs, besides the caller's turn secret (ANGELIA_TURN_SECRET, new for each CLI process) and
 * a profile kept for it (owner DMs only, isolated, sandboxed, the owner token closed to it), three
 * things (grantRefusal):
 * - the turn: every message taken into it is `owner` (a sender in `turn_origin.owners`), and the CLI
 *   showed that this turn's prompt was typed into an idle session (not `pending`);
 * - the session: every input the CLI session took since it began is `owner` (`session_clean`), so text
 *   a member, another profile or a job put into the conversation earlier cannot steer this turn, and a
 *   session this daemon did not see begin (a restart, /resume) is never clean; /new starts clean;
 * - no background task the CLI still reports open (a CLI that cannot report them gets no grant): a
 *   loop an earlier turn started cannot wait for an
 *   owner's turn and take its grant.
 *
 * It proves who wrote into the session. It does not prove what the agent read in it (a web page, a
 * file, another profile's answer to an `ask`): a helper still allow-lists its commands.
 */

/** owner: a sender in `turn_origin.owners`. member: any other person. profile: another profile's
 *  agent (`angelia turn` with its own chat as from). job: a scheduled job's turn. turn: `angelia turn` /
 *  POST /turn with the owner's token, or the chat's agent's own token; a handoff brief, lines posted
 *  into the chat, a plugin's text; anything read back from a file (a restored or resumed turn, a saved
 *  /resend); a turn the CLI started by itself (a task's end). ask: `angelia ask` being answered in a
 *  read-only copy of the session. app: the owner in the desk or phone app (not proven a person). */
export const ORIGIN_KINDS = ['owner', 'member', 'profile', 'job', 'turn', 'ask', 'app'] as const;
export type OriginKind = (typeof ORIGIN_KINDS)[number];

/** The kind a message made on this machine carries from birth (Inbound.origin). Never `owner`: a tag
 *  only says less than the sender's id would, so a forged one (a file read back) gains nothing. */
export interface OriginTag { kind: Exclude<OriginKind, 'owner'>; sender: string; chat: string }

export interface OriginItem {
  kind: OriginKind;
  /** The sender's platform id for a person; the profile name for a profile; the job's name; or a label. */
  sender: string;
  /** The chat it came from (`platform:chat`): the asking profile's chat for profile and ask. */
  chat: string;
  /** ISO time the daemon took it into the turn. */
  at: string;
  /** The brief of a new session: this chat's own last messages, quoted. Set by the daemon alone (never
   *  from an OriginTag). It asks for nothing, so personTurn passes over it; it still bars a grant. */
  brief?: true;
  /** Lines of Angelia's own posted into this chat, of fixed words and what this chat's own agent or
   *  requester gave them (a job's receipt, a notify preview, a restart), or the fixed line a retried turn starts with. Set by the daemon alone. They
   *  ask for nothing, so personTurn passes over them; they still bar a grant. */
  own_lines?: true;
}

export type TurnOrigin =
  | { running: false; session_clean: boolean; session_reason?: string }
  | { running: true; turn: string; started: string; backend: string; pending: boolean; items: OriginItem[]; session_clean: boolean; session_reason?: string };

export interface Grant { grant: string; turn: string; expires: string }

/** How long a grant lives at most, even while its turn runs on. */
export const GRANT_TTL_MS = 10 * 60_000;

/** The server part a bare owner id stands for, per platform: a WhatsApp phone number is a user at
 *  `s.whatsapp.net`. A `@lid` id (or any other server) matches only when the list names it whole. */
const USER_SERVER: Record<string, string> = { whatsapp: 's.whatsapp.net' };

/** Is `platform:sender` in the owners list? An id is matched on its own platform, whole, or bare when
 *  its server is the platform's user server (`whatsapp:15551234567` matches `15551234567@s.whatsapp.net`,
 *  never `15551234567@lid`: list `whatsapp:<id>@lid` for that one). */
export function listedOwner(owners: readonly string[] | undefined, platform: string, sender: string): boolean {
  if (!owners?.length || !sender) return false;
  const at = sender.indexOf('@');
  const bare = at < 0 ? sender : sender.slice(0, at), server = at < 0 ? '' : sender.slice(at + 1);
  const bareOk = server === '' || server === USER_SERVER[platform];
  return owners.some((o) => o === `${platform}:${sender}` || (bareOk && o === `${platform}:${bare}`));
}

/** One line for an item that is not an owner's: the first reason a session is not clean. */
export function itemReason(x: OriginItem): string {
  return `${x.kind} (${x.sender}) at ${x.at}`;
}

const BEGUN = 'the session began before this daemon saw it (a restart or /resume); /new starts a clean one';
const RESUMED = 'the chat took /resume: a session read back from disk is never clean; /new starts a clean one';

/**
 * What went into one CLI session since this daemon saw it begin. Bound to the session row object
 * (SessionMap keeps one per session; a rename keeps it): a new row is a new session.
 */
export class SessionLedger {
  private readonly per = new Map<string, { row: object | undefined; reason?: string }>();
  private readonly bound = new WeakSet<object>();

  /** The turn runs on `row`. A row this ledger does not hold starts a new record: clean only when
   *  `fresh` (this daemon made the row and no turn of it has run: this turn begins it), else not clean
   *  (begun before this daemon saw it). A row that only says `started: false` is not enough: a first
   *  turn that was stopped or failed leaves it so, with its prompt in the CLI's transcript. */
  bind(key: string, row: object, fresh: boolean): void {
    const cur = this.per.get(key);
    if (cur && cur.row === row) return;
    // A row is fresh only on its first bind (L1): a chat that comes back to an old row, never marked
    // started, finds what the earlier binding let into it.
    if (this.bound.has(row)) fresh = false;
    this.bound.add(row);
    if (cur && cur.row === undefined) { cur.row = row; if (!fresh) cur.reason ??= BEGUN; return; }
    this.per.set(key, fresh ? { row } : { row, reason: BEGUN });
  }

  /** The chat's record now, for `restore` (a turn cancelled before it began). */
  snapshot(key: string): { row: object | undefined; reason?: string } | undefined {
    const cur = this.per.get(key);
    return cur && { ...cur };
  }

  restore(key: string, snap: { row: object | undefined; reason?: string } | undefined): void {
    if (snap) this.per.set(key, { ...snap }); else this.per.delete(key);
  }

  /** `restore`, only while the record is still `expected` (what the cancelled turn's bind made): a
   *  taint that landed meanwhile (an unasked answer, say) is kept. True when it restored. */
  restoreIfUnchanged(key: string, snap: { row: object | undefined; reason?: string } | undefined, expected: { row: object | undefined; reason?: string } | undefined): boolean {
    const cur = this.per.get(key);
    const same = cur === undefined ? expected === undefined : expected !== undefined && cur.row === expected.row && cur.reason === expected.reason;
    if (!same) return false;
    this.restore(key, snap);
    return true;
  }

  /** /resume: whatever session the chat takes next is not clean until /new. */
  resumed(key: string): void { this.per.set(key, { row: undefined, reason: RESUMED }); }

  /** /new: the next session starts clean once a turn binds it. */
  reset(key: string): void { this.per.set(key, { row: undefined }); }

  /** An input went into the session: the first one not an owner's is kept as the reason. */
  note(key: string, x: OriginItem): void {
    let cur = this.per.get(key);
    if (!cur) this.per.set(key, cur = { row: undefined, reason: BEGUN });
    if (x.kind !== 'owner' && !cur.reason) cur.reason = itemReason(x);
  }

  /** Something went into the session that has no item (a turn the CLI started by itself). */
  taint(key: string, reason: string): void {
    let cur = this.per.get(key);
    if (!cur) this.per.set(key, cur = { row: undefined });
    cur.reason ??= reason;
  }

  /** Clean, or the first reason it is not. `row`: the chat's active session now. */
  state(key: string, row: object | undefined): { clean: boolean; reason?: string } {
    const cur = this.per.get(key);
    if (!cur) return { clean: false, reason: 'no turn of this session ran since this daemon started' };
    if (cur.reason) return { clean: false, reason: cur.reason };
    if (cur.row === undefined || cur.row !== row) return { clean: false, reason: 'the chat moved to another session' };
    return { clean: true };
  }
}

/** The grants given, in memory only: a restart ends them all. One live grant per (chat, turn). */
export class GrantBook {
  private readonly grants = new Map<string, { key: string; turn: string; expires: number }>();
  constructor(private readonly ttlMs = GRANT_TTL_MS, private readonly now: () => number = Date.now) {}

  /** A new grant for the turn; one given before in the same turn is gone. */
  give(key: string, turn: string): Grant {
    this.sweep();
    this.endTurn(key, turn);
    const grant = randomBytes(24).toString('base64url');
    const expires = this.now() + this.ttlMs;
    this.grants.set(grant, { key, turn, expires });
    return { grant, turn, expires: new Date(expires).toISOString() };
  }

  /** Takes the grant (one use): its turn, or undefined when there is none, it is used, old, or of another chat. */
  take(key: string, grant: string): { turn: string } | undefined {
    const g = this.grants.get(grant);
    if (!g) return undefined;
    // Used up whatever the answer: a second check never passes, even for the right key.
    this.grants.delete(grant);
    if (g.key !== key || g.expires <= this.now()) return undefined;
    return { turn: g.turn };
  }

  /** The turn ended: its grants go with it. */
  endTurn(key: string, turn: string): void {
    for (const [id, g] of this.grants) if (g.key === key && g.turn === turn) this.grants.delete(id);
  }

  get size(): number { return this.grants.size; }

  private sweep(): void {
    const t = this.now();
    for (const [id, g] of this.grants) if (g.expires <= t) this.grants.delete(id);
  }
}

/** The open background tasks a job edit reads from a chat's CLI (ADR 0021): its own count when it has one;
 *  0 for a CLI that keeps no background work between turns (codex, pi, grok); undefined otherwise (agy,
 *  whose background commands are not counted: fail closed). grantRefusal never reads this. */
export function jobEditOpenTasks(b: { alive: boolean; openTaskCount?(): number; noBackgroundWork?: boolean } | undefined): number | undefined {
  if (!b?.alive) return undefined;
  if (b.openTaskCount) return b.openTaskCount();
  return b.noBackgroundWork ? 0 : undefined;
}

/** Why the chat gives no grant now, or undefined when it does. `owners`: is `turn_origin.owners` set;
 *  `openTasks`: the background tasks the CLI reports open (undefined: this CLI cannot tell, so no grant). */
export function grantRefusal(o: TurnOrigin, f: { owners: boolean; openTasks?: number }): string | undefined {
  if (!f.owners) return 'turn_origin.owners is not set in the routing table: no turn is an owner\'s';
  if (!o.running) return 'no turn is running in this chat';
  if (!o.items.length) return 'the turn has no known origin';
  const others = o.items.filter((x) => x.kind !== 'owner');
  if (others.length) return `not every message in this turn is from an owner: ${[...new Set(others.map((x) => x.kind))].join(', ')}`;
  if (o.pending) return 'the CLI has not shown yet that this turn\'s prompt was typed into an idle session';
  if (!o.session_clean) return `the session is not clean: ${o.session_reason ?? 'unknown'}`;
  if (f.openTasks === undefined) return 'this chat\'s CLI does not report its background tasks, so a task an earlier turn left running cannot be ruled out';
  if (f.openTasks) return `${f.openTasks} background task(s) of this session are still open`;
  return undefined;
}

export const NO_TASK_COUNT = 'this session\'s CLI does not count its background commands (agy), so none can be ruled out';

/** The messages of a turn that only people of this chat asked for, or why it is not one: a job edit by
 *  the agent (jobs-edit askers) and a notify request both need it. A turn runs; every message in it is
 *  a person's (owner or member) in `key`; the CLI showed it typed into an idle session (a prompt not
 *  yet shown may be what calls); no background task an earlier turn left is open (it may be what
 *  calls). A new session's brief is passed over: the same messages are in the session at its next turn
 *  too, and do not bar that one; nor do Angelia's own lines (own_lines). `openTasks` is read last; undefined fails closed with `noCount`. */
export function personTurn(o: TurnOrigin | undefined, key: string, openTasks: () => number | undefined, noCount = NO_TASK_COUNT): OriginItem[] | string {
  if (!o?.running) return 'no turn of this chat runs now';
  const items = o.items.filter((x) => !x.brief && !x.own_lines);
  const other = items.find((x) => (x.kind !== 'owner' && x.kind !== 'member') || x.chat !== key);
  if (other) return `this turn holds a message that is not a person's in this chat (${other.kind})`;
  if (!items.length) return 'this turn holds no message';
  if (o.pending) return 'the CLI has not shown yet that this turn\'s prompt was typed into an idle session';
  const tasks = openTasks();
  if (tasks === undefined) return noCount;
  if (tasks) return `${tasks} background task(s) of this session are still open`;
  return items;
}
