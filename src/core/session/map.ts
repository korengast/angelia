import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, chmodSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Profile } from '../../instance/config/schema.js';
import type { SessionMapFile, ChatSessions, SessionRow } from '../types.js';
import { rowBackend } from '../types.js';

const LABEL_MAX = 60;
const LIST_LIMIT = 10;
/** Rows kept per chat: past this the oldest that are neither active nor in the background go. Every
 *  turn rewrites the whole file, and /resume shows ten. */
const HISTORY_MAX = 200;

export class SessionMap {
  private data: SessionMapFile;

  /** `warn`: told when a damaged file was moved aside, so the daemon can log it. */
  constructor(private readonly path: string, private readonly warn: (line: string) => void = () => {},
    /** Is this chat's profile a customer one now? Undefined: the chat has no profile, so nothing is said. */
    private readonly customer: (key: string) => boolean | undefined = () => undefined) {
    this.data = this.read();
  }

  /** A file that cannot be read (half written by a power cut, edited by hand) is moved aside and the
   *  map starts empty: one lost list of sessions, instead of a daemon that never starts again. */
  private read(): SessionMapFile {
    if (!existsSync(this.path)) return { version: 1, chats: {} };
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<SessionMapFile>;
      const chats = raw.chats ?? {};
      if (typeof chats !== 'object' || Array.isArray(chats) || Object.values(chats).some((c) => !c || !Array.isArray((c as ChatSessions).history))) throw new Error('not a session map');
      return { version: 1, chats };
    } catch (e) {
      // Only a file that is not a session map is set aside: a read error (permissions, the disk) is
      // not damage, and moving the file would lose every session for nothing.
      if (!(e instanceof SyntaxError) && (e as Error).message !== 'not a session map') throw e;
      const aside = `${this.path}.damaged-${Date.now()}`;
      renameSync(this.path, aside);
      this.warn(`sessions.json could not be read (${(e as Error).message}); moved to ${aside}, starting with no sessions`);
      return { version: 1, chats: {} };
    }
  }

  /** Written aside, flushed to disk, then renamed into place: neither a crash nor a power cut leaves
   *  half a file under the real name. */
  private write(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try { writeFileSync(fd, JSON.stringify(this.data)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, this.path);
    chmodSync(this.path, 0o600);
  }

  /** Told when a chat's active session changes away from a started one (/new, idle reset, /resume,
   *  /backend): the session that ended. Memory queues its note here. */
  onLeave?: (key: string, row: SessionRow) => void;
  /** Told when a session becomes the chat's active one again (an undone change, /resume): Memory drops
   *  the note it queued for that session, which is in use again. */
  onEnter?: (key: string, id: string) => void;

  /** Every change of a chat's active session goes through here, so onLeave and onEnter see each one. */
  private activate(key: string, id: string | null): void {
    const c = this.chat(key);
    const prev = c.active ? c.history.find((r) => r.id === c.active) : undefined;
    c.active = id;
    if (prev?.started && prev.id !== id) this.onLeave?.(key, prev);
    if (id && prev?.id !== id) this.onEnter?.(key, id);
  }

  /** The whole map, read only: what exportChat reads. */
  file(): SessionMapFile { return this.data; }

  private chat(key: string): ChatSessions {
    return (this.data.chats[key] ??= { active: null, history: [] });
  }

  /** The chat's active session. One from the other side of a role change (SessionRow.customer) is none: the
   *  next turn starts a new one, however the role came to change. */
  getActive(key: string): SessionRow | undefined {
    const c = this.data.chats[key];
    if (!c?.active) return undefined;
    const row = c.history.find((r) => r.id === c.active);
    return row && this.crossed(key, row) ? undefined : row;
  }

  /** Was this session made before the chat's profile became a customer one, or stopped being one? */
  crossed(key: string, row: SessionRow): boolean {
    const now = this.customer(key);
    return now !== undefined && now !== !!row.customer;
  }

  /** Is the chat's last session from the other side of a role change (crossed), with none made since? */
  crossedNow(key: string): boolean {
    const c = this.data.chats[key], row = c?.active ? c.history.find((r) => r.id === c.active) : undefined;
    return !!row && this.crossed(key, row);
  }

  /** The sessions no turn may go on in any more (crossed) of the chats a customer profile serves now. */
  closed(): { key: string; row: SessionRow }[] {
    return Object.entries(this.data.chats).flatMap(([key, c]) => (this.customer(key) ? c.history.filter((r) => !r.customer).map((row) => ({ key, row })) : []));
  }

  /** Rows this process made (startNew): only such a row can be a session whose every input this daemon saw. */
  private readonly made = new WeakSet<SessionRow>();
  madeHere(row: SessionRow): boolean { return this.made.has(row); }

  /** Mint a new session id for the key; the old row stays in history. */
  startNew(key: string, label = '', backend?: string): SessionRow {
    const c = this.chat(key);
    const now = new Date().toISOString();
    const row: SessionRow = { id: randomUUID(), created_at: now, last_used_at: now, turns: 0, started: false, label: cleanLabel(label), ...(backend ? { backend } : {}), ...(this.customer(key) ? { customer: true } : {}) };
    c.history.push(row);
    this.made.add(row);
    this.activate(key, row.id);
    if (c.history.length > HISTORY_MAX) {
      const keep = new Set([c.active, ...c.history.filter((r) => r.background_since).map((r) => r.id)]);
      // The least recently used go, not the oldest made: /resume brings an old session back to use.
      const drop = new Set(c.history.filter((r) => !keep.has(r.id)).sort((a, b) => a.last_used_at.localeCompare(b.last_used_at)).slice(0, c.history.length - HISTORY_MAX).map((r) => r.id));
      c.history = c.history.filter((r) => !drop.has(r.id));
    }
    this.write();
    return row;
  }

  /** The chat's active session id now, and whether the chat has an entry at all: what `undoStart` puts back. */
  mark(key: string): { active: string | null; had: boolean } {
    const c = this.data.chats[key];
    return { active: c?.active ?? null, had: !!c };
  }

  /** Take back a row minted since `mark` (ensureActive) that no turn ran in: a turn a plugin
   *  cancelled before it began leaves no session behind. A row that was there before stays. */
  undoStart(key: string, row: SessionRow, before: { active: string | null; had: boolean }): boolean {
    const c = this.data.chats[key];
    // A /new (or /resume) meanwhile made another row active: that one stays.
    if (!c || !this.made.has(row) || row.started || row.turns > 0 || row.id === before.active || c.active !== row.id) return false;
    c.history = c.history.filter((r) => r !== row);
    this.activate(key, before.active);
    if (!before.had && !c.history.length) delete this.data.chats[key];
    this.write();
    return true;
  }

  /** Active row, minting one if the chat has none, or if the CLI changed since the row started
   *  (or was recorded for an unstarted row on another CLI). */
  ensureActive(key: string, label = '', backend?: string): SessionRow {
    const row = this.getActive(key);
    if (row && backend && rowBackend(row, backend) !== backend) return this.startNew(key, label, backend);
    return row ?? this.startNew(key, label, backend);
  }

  /** Record a completed turn; the first one marks the session as started (so later spawns use --resume). */
  recordTurn(key: string, id: string, label = '', backend?: string, touch = true): void {
    const row = this.chat(key).history.find((r) => r.id === id);
    if (!row) return;
    if (backend) row.backend = backend;
    row.turns += 1;
    row.started = true;
    // `touch: false`: a CLI command typed as is, which is no use of the session for idle_new_hours.
    if (touch) row.last_used_at = new Date().toISOString();
    if (!row.label && label) row.label = cleanLabel(label);
    this.write();
  }

  /** Give a row the backend's own id (grok mints its own). Returns the id now on the row. */
  rename(key: string, oldId: string, newId: string): string {
    const c = this.chat(key);
    const row = c.history.find((r) => r.id === oldId);
    if (!row || oldId === newId) return oldId;
    row.id = newId;
    if (c.active === oldId) this.activate(key, newId);
    this.write();
    return newId;
  }

  /** Session-only model / effort / router override. null clears. */
  setOverride(key: string, o: { model?: string | null; effort?: string | null; router?: string | false | null }): SessionRow | undefined {
    const row = this.getActive(key);
    if (!row) return undefined;
    if (o.model !== undefined) { if (o.model) row.model = o.model; else delete row.model; }
    if (o.effort !== undefined) { if (o.effort) row.effort = o.effort; else delete row.effort; }
    if (o.router !== undefined) { if (o.router === null) delete row.router; else row.router = o.router; }
    // Set now: an idle reset (idle_new_hours) must not drop an override the owner just chose.
    row.last_used_at = new Date().toISOString();
    this.write();
    return row;
  }

  /** The chat's active session was used now (idle_new_hours): a turn starts or ends, the agent posts. */
  touch(key: string): void {
    const row = this.getActive(key);
    if (!row) return;
    row.last_used_at = new Date().toISOString();
    this.write();
  }

  /** Set (or with undefined clear) the brief reason kept on a session row. */
  setBrief(key: string, id: string, why: string | undefined): void {
    const row = this.chat(key).history.find((r) => r.id === id);
    if (!row || row.brief === why) return;
    if (why === undefined) delete row.brief; else row.brief = why;
    this.write();
  }

  /** Remove an unstarted row that is not active (an idle reset's row a /new or /resume left behind). */
  dropUnstarted(key: string, id: string): void {
    const c = this.chat(key);
    const row = c.history.find((r) => r.id === id);
    if (!row || row.started || c.active === id) return;
    c.history = c.history.filter((r) => r.id !== id);
    this.write();
  }

  /** An idle reset whose turn never ran (cancelled, refused, no CLI): the old session is active again
   *  and the unstarted row it made is removed. False when the chat moved on meanwhile. */
  undoIdleReset(key: string, oldId: string, newId: string): boolean {
    const c = this.chat(key);
    const fresh = c.history.find((r) => r.id === newId);
    if (c.active !== newId || !fresh || fresh.started || !c.history.some((r) => r.id === oldId)) return false;
    c.history = c.history.filter((r) => r.id !== newId);
    this.activate(key, oldId);
    this.write();
    return true;
  }

  list(key: string, limit = LIST_LIMIT): SessionRow[] {
    return [...this.chat(key).history].sort((a, b) => b.last_used_at.localeCompare(a.last_used_at)).slice(0, limit);
  }

  /** Resolve 1-based index into list() or uuid prefix without activating it. */
  find(key: string, selector: string): SessionRow | undefined {
    const c = this.data.chats[key];
    if (!c) return undefined;
    if (/^\d{1,2}$/.test(selector)) return this.list(key)[Number(selector) - 1];
    const hits = c.history.filter((r) => r.id.startsWith(selector));
    return hits.length === 1 ? hits[0] : undefined;
  }

  /** selector: 1-based index into list(), or a uuid prefix into the full history. */
  setActive(key: string, selector: string): SessionRow | undefined {
    const row = this.find(key, selector);
    if (!row) return undefined;
    this.activate(key, row.id);
    // Chosen now: an idle reset (idle_new_hours) must not take a session the owner just resumed.
    row.last_used_at = new Date().toISOString();
    this.write();
    return row;
  }

  /** Make a session that started outside Angelia (a terminal, `/angelia-handoff`) the chat's active one.
   *  An id the chat knows already is switched to, with the new label. */
  adopt(key: string, id: string, label: string, backend: string): SessionRow {
    const c = this.chat(key);
    const now = new Date().toISOString();
    let row = c.history.find((r) => r.id === id);
    if (row) { row.last_used_at = now; if (label) row.label = cleanLabel(label); }
    else c.history.push(row = { id, created_at: now, last_used_at: now, turns: 0, started: true, label: cleanLabel(label), backend });
    // The owner's own hand moved it here (angelia handoff): it is this chat's now.
    if (this.customer(key)) row.customer = true; else if (this.customer(key) === false) delete row.customer;
    this.activate(key, id);
    this.write();
    return row;
  }

  /** Mark or clear a session whose turn runs on in the background. */
  setBackground(key: string, id: string, since: Date | null): void {
    const row = this.data.chats[key]?.history.find((r) => r.id === id);
    if (!row) return;
    if (since) row.background_since = since.toISOString(); else delete row.background_since;
    this.write();
  }

  /** Every session marked as running in the background, with its chat. */
  background(): { key: string; row: SessionRow }[] {
    return Object.entries(this.data.chats).flatMap(([key, c]) => c.history.filter((r) => r.background_since).map((row) => ({ key, row })));
  }

  /** 1-based place of a session in `list()`, what `/resume N` takes; 0 when it is not listed. */
  position(key: string, id: string): number {
    return this.list(key).findIndex((r) => r.id === id) + 1;
  }

  keys(): string[] {
    return Object.keys(this.data.chats);
  }
}

function cleanLabel(s: string): string {
  return s.split(/\s+/).join(' ').trim().slice(0, LABEL_MAX);
}

/** The profile as one session runs it: its /model, /effort and /router overrides on top. */
export function withOverrides(p: Profile, row: SessionRow): Profile {
  return {
    ...p,
    ...(row.model ? { model: row.model } : {}),
    ...(row.effort ? { effort: row.effort as Profile['effort'] } : {}),
    ...(row.router !== undefined ? { router: row.router } : {}),
  };
}
