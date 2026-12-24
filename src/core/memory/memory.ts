import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../../instance/config/schema.js';
import { AskError } from '../../brain/ask.js';
import { claudeTranscript, exportChat, type Row } from '../../instance/export.js';
import { ANSWER_LINE, QUOTE_LABEL } from '../envelope.js';
import type { Questions } from '../questions.js';
import { expandHome, isInside, openNoFollow } from '../paths.js';
import { KEPT_DIR, readKept, writeKept } from '../session/kept-file.js';
import { parseSessionKey, type SessionMapFile, type SessionRow } from '../types.js';
import { listedOwner } from '../turn-origin.js';
import { matchRoute } from '../router/match.js';
import { idsOn } from '../members.js';
import { breakMentions, parseBlocks, runMarker, sameName, writeBlocks, type Block } from './blocks.js';
import { MAX_TRIES, MemoryQueue, type NoteJob } from './queue.js';
import { memoryFor, memoryRuns } from './settings.js';
import { appendFile, archiveDir, archiveLessons, expireVotes, indexName, lintMemory, planLessons, snapshotBefore, voteShared, type Candidates } from './lessons.js';

/** The note prompt shipped with Angelia. */
export const NOTE_PROMPT = fileURLToPath(new URL('../../../prompts/memory-note.md', import.meta.url));
/** The dream prompt shipped with Angelia. Its "Output rules:" part follows an own dream_prompt too. */
export const DREAM_PROMPT = fileURLToPath(new URL('../../../prompts/memory-dream.md', import.meta.url));
const DREAM_TEXT = readFileSync(DREAM_PROMPT, 'utf8');
if (!DREAM_TEXT.includes('Output rules:')) throw new Error(`${DREAM_PROMPT} has no "Output rules:" part`);
const DREAM_RULES = DREAM_TEXT.slice(DREAM_TEXT.indexOf('Output rules:'));
const ONE_SHOT_MS = 10 * 60_000;
const DAY_MS = 24 * 3600_000;
/** The chats a dream reads: since the last good dream, but never more than this far back. */
const MAX_WINDOW_MS = 7 * DAY_MS;
/** A failed dream tries again at a tick, at most once in this time. */
const DREAM_RETRY_MS = 3600_000;
/** Past this many failed dreams in a local day, the profile waits for the next day. */
const MAX_DREAM_FAILS = 3;
/** After this many partial dreams in a row, the inbox and the notes go to archive/ all the same: a block that
 *  fails each night must not keep them until they reach max_bytes and stop the dream. */
const MAX_PARTIALS = 3;
const DREAMS_FILE = 'memory-dreams.json';
const SHARED_FILE = 'memory-shared-candidates.json';
const MD = /^[A-Za-z0-9._-]+\.md$/;

export type DreamResult = 'done' | 'nothing new' | 'too large' | 'running' | 'failed';

/** A profile's dream state on disk (kept/memory-dreams.json). `ran`: the local day a dream counted as run;
 *  `done_at`: the time (ms) of the newest chat row the last good dream read; the next one reads after it; `fails` on
 *  `fail_day`, and `failed_at` (ms): failed tries, kept across a restart; `partials`: partial dreams in a row.
 *  An older file holds the day alone. */
interface DreamState { ran?: string; done_at?: number; fail_day?: string; fails?: number; failed_at?: number; partials?: number; untimed?: Record<string, number> }
/** `untimed`: per session id, how many of its rows with no time (agy, grok) the dreams have read. Such rows all
 *  take the session's last use, so after each new turn they look new again: the first `untimed[id]` are skipped. */

/** One input: a line that starts like an input header (`--- `) or a block header (`=== `), after any `\`, gets
 *  one more `\` (parseBlocks takes one off, so a stored `\=== ` keeps its own); every `@` mention is broken. */
export const escapeInput = (text: string) => breakMentions(text.replace(/^(\\*)(---|===) /gm, '\\$1$2 '));
/** Every line break a chat text can carry. */
const LINE_BREAK = /\r\n?|\n|\u2028|\u2029|[\v\f\u0085]/;
/** One message, its header then every line of its text behind `> `: no text can pose as a header or a row. */
const chatLine = (head: string, text: string) => [head, ...text.split(LINE_BREAK).map((l) => `> ${breakMentions(l)}`)].join('\n');

/** The suffix envelope.ts adds to a message held while the chat was offline. */
const HELD = / \u00b7 sent [^\u00b7\]]*, held until the chat was connected$/;

/** Who wrote a user row, from the first line of its text: the envelope the daemon wrote, never the member's own
 *  text (envelope.ts quotes a lookalike line). The sender id is the last `(id)` of the envelope, after the
 *  known held-message suffix: a display name can hold `(id)` too, but never as the last field (cleanName
 *  takes ` · ` out of names). `owner` only from a verified id: the desk app, a plugin that says the owner
 *  wrote it, a sender in the route's `owners`, in onboard.owners or in turn_origin.owners. A DM's own user is
 *  not an owner for that alone: a route can give a private chat to a guest.
 *  `injected`: a turn Angelia injected (another profile, a job, a scheduled or `angelia turn` prompt: sender
 *  `profile` or `local`): no person of the chat and not the agent itself wrote it, so it is never a rule. */
export type Who = 'owner' | 'member' | 'agent' | 'injected' | 'quoted';
type Owners = { route: readonly string[] | undefined; instance: readonly string[] | undefined; onboard?: readonly string[] | undefined };
export function rowWho(text: string, key: string, owners: Owners): 'owner' | 'member' | 'injected' {
  const first = text.split(LINE_BREAK, 1)[0]!.trim();
  if (first.startsWith('[desk app \u00b7 the owner (local)')) return 'owner';
  const m = /^\[(whatsapp|telegram) (dm|group) \S+(?: thread \S+)? \u00b7 (.+)\]$/.exec(first);
  if (!m) return 'member';
  const k = parseSessionKey(key);
  if (m[1] !== k.platform) return 'member';
  const rest = m[3]!.replace(HELD, '');
  if (rest.startsWith('plugin ') && !/\(([^()\s]+)\)$/.test(rest)) return rest.endsWith('\u00b7 written by the owner') ? 'owner' : 'member';
  const sender = /\(([^()\s]+)\)$/.exec(rest)?.[1] ?? rest;
  if (!sender || /\s/.test(sender)) return 'member';
  if (sender === 'profile' || sender === 'local') return 'injected';
  if (owners.route?.includes(sender) || owners.onboard?.includes(sender)) return 'owner';
  return listedOwner(owners.instance, k.platform, sender) ? 'owner' : 'member';
}

/** A line Angelia writes at the top of a turn: a chat envelope or the desk app's. A member's lookalike is
 *  quoted with `> ` (quoteLookalikes), so an unquoted one is the daemon's own. */
const ENVELOPE = /^\[(?:(?:whatsapp|telegram) (?:dm|group) |desk app \u00b7 )/;

/** A user row split into the parts each author wrote. A row can hold more than one envelope (messages typed
 *  while a turn ran), and an envelope can carry a reply quote (QUOTE_LABEL, then `> ` lines) whose text and
 *  author come from the sender's app: that part is `quoted`, never the owner's. Each part is labelled by its
 *  own envelope (rowWho); text before the first envelope reads as `member`. */
export function rowParts(text: string, key: string, owners: Owners): { who: Who; text: string }[] {
  // Only `\n` splits: the daemon joins its own envelope lines with `\n`, while quoteLookalikes looks at `\n`
  // lines only, so a U+2028 in a member's text must never start a part (fifth review H1). A row whose first
  // line with text is no envelope (a bare `/command`, a peer turn) is not split: it is one `member` part.
  const lines = text.split(/\r?\n/);
  const first = lines.find((l) => l.trim())?.trim() ?? '';
  if (!ENVELOPE.test(first)) return text.trim() ? [{ who: 'member', text }] : [];
  const parts: { who: Who; lines: string[] }[] = [];
  let author: Who = 'member', quote = false;
  for (const l of lines) {
    const t = l.trim();
    if (ENVELOPE.test(t)) { author = rowWho(t, key, owners); quote = false; parts.push({ who: author, lines: [l] }); continue; }
    // Angelia's own line about a swipe-reply: nobody's words (a sender's lookalike is quoted).
    if (l.startsWith(ANSWER_LINE)) continue;
    if (t === QUOTE_LABEL) { quote = true; parts.push({ who: 'quoted', lines: [l] }); continue; }
    if (quote && !l.startsWith('>')) { quote = false; parts.push({ who: author, lines: [] }); }
    if (!parts.length) parts.push({ who: author, lines: [] });
    parts[parts.length - 1]!.lines.push(l);
  }
  return parts.map((x) => ({ who: x.who, text: x.lines.join('\n') })).filter((x) => x.text.trim());
}

/** The server's local date, YYYY-MM-DD: dream_at and the once-a-day state use the local clock. */
const localDay = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** The text of a plain file, opened with O_NOFOLLOW and checked on the open descriptor, so a profile cannot
 *  point the daemon at a file outside memory/. Undefined when there is none; throws for a link or a non-file. */
const readPlain = (f: string): string | undefined => {
  let fd: number;
  try { fd = openSync(f, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    throw new Error(code === 'ELOOP' ? 'not a plain file' : (e as Error).message);
  }
  try {
    const st = fstatSync(fd);
    // A hard link is a second name for a file that may sit outside memory/: never read through one.
    if (!st.isFile() || st.nlink > 1) throw new Error('not a plain file');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
};
/** Throws unless the folder, when it is there, is the profile's own `<cwd>/<rel>` with no link on the way:
 *  memory reads and writes never go through a link. Checked again right before each write. */
const ownDir = (d: string, cwd: string, ...rel: string[]) => {
  let real: string;
  try { real = realpathSync(d); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
  if (real !== join(realpathSync(cwd), ...rel) || !lstatSync(d).isDirectory()) throw new Error(`${d} is not the profile's own folder`);
};
/** The plain .md files of a folder, read; `skipped` gets each name passed over for not being a plain file. */
const mdFiles = (dir: string, skipped: string[]) => {
  let names: string[];
  try { names = readdirSync(dir).filter((f) => MD.test(f)).sort(); } catch { return []; }
  const out: { name: string; text: string }[] = [];
  for (const name of names) {
    try { const text = readPlain(join(dir, name)); if (text !== undefined) out.push({ name, text }); } catch { skipped.push(name); }
  }
  return out;
};

type Said = Row & { who: Who; key: string; cut?: boolean; sid?: string; uix?: number };
/** The oldest rows up to max_bytes, sorted by time. The set never ends inside a group of rows with one time:
 *  the next dream reads after the last time taken, so a row with that time left out would be skipped for good.
 *  When even the first group does not fit, its rows are cut to fit: a row over max_bytes never stops the dream. */
export function takeRows<T extends { ts: string | null; text: string; cut?: boolean }>(recent: T[], max: number): T[] {
  let n = 0, bytes = 0;
  while (n < recent.length && bytes + Buffer.byteLength(recent[n]!.text) <= max) bytes += Buffer.byteLength(recent[n++]!.text);
  if (n === recent.length) return recent;
  const next = recent[n]!.ts;
  while (n > 0 && recent[n - 1]!.ts === next) n--;
  if (n > 0) return recent.slice(0, n);
  const first = recent.filter((r) => r.ts === recent[0]!.ts);
  const each = Math.max(1, Math.floor(max / first.length));
  return first.map((r) => (Buffer.byteLength(r.text) <= each ? r : { ...r, text: `${Buffer.from(r.text).subarray(0, each).toString('utf8').replace(/\uFFFD+$/, '')}…`, cut: true }));
}

export interface MemoryHost {
  cfg: () => Config;
  stateDir: string;
  log: (l: string) => void;
  profileOf: (key: string) => string | undefined;
  oneShot: Questions['oneShot'];
  sessions: () => SessionMapFile;
  now: () => number;
  /** The rows of one session of a chat; exportChat by default (tests). */
  exportRows?: (key: string, session: string) => Row[];
  /** When a session's transcript last changed (ms), or undefined; the Claude Code transcript's mtime by default.
   *  The owner can go on with a session outside the chat (the Claude app, tmux), which moves no last_used_at. */
  touchedAt?: (cwd: string, session: string) => number | undefined;
}

/**
 * Session notes: a session that ends (SessionMap.onLeave) is queued, and `tick` runs the profile's CLI
 * once, with no tools, on its transcript. The answer goes to memory/sessions/<YYYY-MM-DD>-<id8>.md in
 * the profile folder. The chat never waits and hears nothing: log lines only.
 *
 * The dream: once a local day, at the profile's dream_at, `tick` runs the CLI once, with no tools, on the
 * memory files, inbox.md, the notes, and the chats since the last good dream, and writes the checked file blocks
 * it returns into memory/. A daemon that starts after dream_at with no run that day runs it at its first tick.
 */
export class Memory {
  readonly queue: MemoryQueue;
  private busy = false;
  /** Profiles with a dream running. The daemon is one process. */
  private readonly dreaming = new Set<string>();
  private readonly dreamsPath: string;
  /** Sessions whose note is being written: a dream's step 1 and a tick never write the same job twice. */
  private readonly writing = new Set<string>();
  /** Set by stop() (shutdown): no new run starts; a tick in progress ends after its current item. */
  private stopped = false;

  constructor(private readonly h: MemoryHost) {
    this.queue = new MemoryQueue(h.stateDir, h.log);
    this.dreamsPath = join(h.stateDir, KEPT_DIR, DREAMS_FILE);
  }

  /** Queue a note for a session that ended. Never throws, never waits for a model. */
  sessionLeft(key: string, row: SessionRow): void {
    try {
      const profile = this.h.profileOf(key);
      const p = profile ? this.h.cfg().profiles[profile] : undefined;
      if (!profile || !p || !memoryFor(this.h.cfg().defaults, p).session_notes) return;
      this.queue.add({ profile, key, session: row.id, ended_at: new Date(this.h.now()).toISOString() });
    } catch (e) { this.h.log(`memory: note not queued key=${key}: ${(e as Error).message}`); }
  }

  /** A session is the chat's active one again (an undone change, /resume): its queued note goes, since the
   *  session is in use. A note being written now stays; it is written once more when the session ends. */
  sessionBack(key: string, id: string): void {
    try {
      if (this.writing.has(id)) return;
      if (this.queue.dropSession(id)) this.h.log(`memory: note dropped key=${key} session=${id.slice(0, 8)}: the session is active again`);
    } catch (e) { this.h.log(`memory: note not dropped key=${key}: ${(e as Error).message}`); }
  }

  /** Shutdown: no one-shot run starts after this. The caller aborts the runs in progress (abortAll). */
  stop(): void { this.stopped = true; }

  /** Run each due job, then each due dream, one after the other. A tick still running makes the next one a no-op. */
  async tick(now: number): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      // A job past its tries waits for a dream; a profile with no dream would keep it for good.
      for (const j of this.queue.stale()) {
        const p = this.h.cfg().profiles[j.profile];
        if (!p || !memoryFor(this.h.cfg().defaults, p).dream) { this.queue.done(j); this.h.log(`memory: note dropped profile=${j.profile} session=${j.session.slice(0, 8)}: ${MAX_TRIES} failed tries and no dream`); }
      }
      for (const j of this.queue.due(now)) { if (this.stopped) return; await this.writeNote(j); }
      for (const p of this.dueDreams(now)) { if (this.stopped) return; await this.dream(p); }
    } finally { this.busy = false; }
  }

  /** Each one-shot run goes through here: after stop() none starts, so none outlives the daemon. */
  private run(...a: Parameters<Questions['oneShot']>): Promise<string> {
    if (this.stopped) return Promise.reject(new AskError('the daemon stops', 499));
    return this.h.oneShot(...a);
  }

  /** The profiles with `dream: true` whose dream_at has passed today (local time), with no run today,
   *  and no failed run in the last hour. */
  dueDreams(now: number): string[] {
    const cfg = this.h.cfg();
    const runs = this.dreams();
    const d = new Date(now);
    const mins = d.getHours() * 60 + d.getMinutes();
    return Object.entries(cfg.profiles).filter(([name, p]) => {
      const m = memoryFor(cfg.defaults, p);
      const [hh, mm] = m.dream_at.split(':').map(Number);
      const st = runs[name] ?? {};
      return m.dream && mins >= hh! * 60 + mm! && st.ran !== localDay(now) && !(now - (st.failed_at ?? -Infinity) < DREAM_RETRY_MS);
    }).map(([name]) => name);
  }

  /** One dream of the profile. Nothing is written, and the inbox and the notes stay, unless the answer passes every check. */
  async dream(profile: string): Promise<DreamResult> {
    if (this.dreaming.has(profile)) return 'running';
    this.dreaming.add(profile);
    const started = this.h.now();
    /** `read`: the time of the newest chat row now in memory, so the next dream reads after it. */
    let untimedNext: Record<string, number> | undefined;
    const end = (r: DreamResult, why = '', read?: number) => {
      this.h.log(`memory: dream ${r} profile=${profile}${why ? `: ${why}` : ''}`);
      if (r === 'failed') this.failedTry(profile, started);
      else this.ranToday(profile, started, read, read !== undefined ? untimedNext : undefined);
      return r;
    };
    /** A shutdown stopped the dream: no failed try, so restarts near dream_at do not use up the day. */
    const stopped = (why: string): DreamResult => { this.h.log(`memory: dream stopped profile=${profile}: ${why}; it runs again at the next tick`); return 'failed'; };
    try {
      const cfg = this.h.cfg();
      const p = cfg.profiles[profile];
      if (!p) return end('failed', 'no such profile');
      if (!memoryRuns(p.backend)) {
        // Ruling 1: check-config warns; the day is marked so the skip logs once a day, not each hour.
        this.h.log(`memory: dream skipped profile=${profile}: ${p.backend === 'agy' ? 'agy cannot run a one-shot copy' : `a ${p.backend} run is not proven to have no tools`}`);
        this.ranToday(profile, started);
        return 'failed';
      }
      const m = memoryFor(cfg.defaults, p);
      // `angelia memory dream` on a profile with dream off: refused, memory/ is not written.
      if (!m.dream) { this.h.log(`memory: dream refused profile=${profile}: dream is off for this profile`); return 'failed'; }
      // 1. The open note jobs first, those past their 3 tries too.
      for (const j of this.queue.ofProfile(profile)) { if (this.stopped) return stopped('the daemon stops'); await this.writeNote(j); }
      // 2. The memory files, inbox.md, and the notes.
      const memDir = join(p.cwd, 'memory'), notesDir = join(memDir, 'sessions');
      const skipped: string[] = [];
      ownDir(memDir, p.cwd, 'memory');
      ownDir(notesDir, p.cwd, 'memory', 'sessions');
      const index = indexName(memDir);
      const topics = mdFiles(memDir, skipped).filter((f) => !sameName(f.name, 'inbox.md')).sort((x, y) => Number(sameName(y.name, index)) - Number(sameName(x.name, index)));
      const inboxPath = join(memDir, 'inbox.md');
      let inbox: string | undefined;
      try { inbox = readPlain(inboxPath); } catch { skipped.push('inbox.md'); }
      let notes = mdFiles(notesDir, skipped);
      // The shared lessons: read only, so the dream does not repeat them and can mark one of its own as shared.
      const sharedPath = m.shared_lessons ? resolve(p.cwd, expandHome(m.shared_lessons)) : undefined;
      let shared: string | undefined;
      if (sharedPath) { try { shared = readPlain(sharedPath) ?? ''; } catch (e) { this.h.log(`memory: dream profile=${profile}: shared_lessons not read: ${(e as Error).message}`); } }
      if (skipped.length) this.h.log(`memory: dream profile=${profile}: not a plain file, not read: ${skipped.join(', ')}`);
      // 3. The chats since the last good dream (24 hours for the first, 7 days at most), text turns only:
      // only the sessions used in that time are read, one at a time. Every chat of the profile's routes is
      // read, Telegram topics too (a route with no thread serves them all). Then the oldest rows, up to
      // max_bytes: the next dream reads on from the last row taken, so no row is skipped.
      const state = this.dreams()[profile] ?? {};
      const done = state.done_at;
      const seen = state.untimed ?? {};
      const touched = (id: string) => { try { return this.h.touchedAt ? this.h.touchedAt(p.cwd, id) : statSync(claudeTranscript(p.cwd, id)).mtimeMs; } catch { return undefined; } };
      const since = Math.max(started - MAX_WINDOW_MS, done !== undefined && done < started ? done : started - DAY_MS);
      const rows: Said[] = [];
      const sessions = this.h.sessions();
      let untimed = 0;
      for (const key of Object.keys(sessions.chats).sort()) {
        const r = matchRoute(cfg, parseSessionKey(key));
        if (r?.profile !== profile) continue;
        const owners = { route: r.owners, instance: cfg.turn_origin?.owners, onboard: idsOn(cfg.onboard?.owners, parseSessionKey(key).platform) };
        for (const s of sessions.chats[key]?.history ?? []) {
          const used = Math.max(Date.parse(s.last_used_at) || 0, touched(s.id) ?? 0);
          if (!(used > since)) continue;
          let skip = seen[s.id] ?? 0;
          // The place of each untimed row among its session's untimed rows: the next dream skips up to the last one read.
          let uix = 0;
          for (const x of this.h.exportRows ? this.h.exportRows(key, s.id) : exportChat(cfg, sessions, key, { session: s.id, stateDir: this.h.stateDir })) {
            // A row with no time (agy, a grok session with no rewind points) takes its session's last use;
            // the ones an earlier dream read are skipped (DreamState.untimed).
            if (x.ts === null) { uix++; if (skip > 0) { skip--; continue; } untimed++; }
            const base = { ...x, ts: x.ts ?? s.last_used_at, key, ...(x.ts === null ? { sid: s.id, uix } : {}) };
            if (x.role !== 'user') { rows.push({ ...base, who: 'agent' }); continue; }
            for (const part of rowParts(x.text, key, owners)) rows.push({ ...base, text: part.text, who: part.who });
          }
        }
      }
      if (untimed) this.h.log(`memory: dream profile=${profile}: ${untimed} message(s) with no time took their session's last use`);
      const recent = rows.filter((r) => (r.role === 'user' || r.role === 'assistant') && r.text.trim() && Date.parse(r.ts!) > since)
        .sort((x, y) => Date.parse(x.ts!) - Date.parse(y.ts!));
      const said = takeRows(recent, m.max_bytes);
      if (said.length < recent.length) this.h.log(`memory: dream profile=${profile}: chats over max_bytes ${m.max_bytes}; ${recent.length - said.length} newer message(s) wait for the next dream`);
      const cut = said.filter((r) => r.cut).length;
      if (cut) this.h.log(`memory: dream profile=${profile}: ${cut} message(s) over max_bytes ${m.max_bytes} cut to fit`);
      const lastRead = said.length ? Date.parse(said[said.length - 1]!.ts!) : started;
      // The untimed rows read now, added to those read before; kept only for sessions still in the map.
      const live = new Set(Object.values(sessions.chats).flatMap((c) => (c?.history ?? []).map((s) => s.id)));
      untimedNext = Object.fromEntries(Object.entries(seen).filter(([id]) => live.has(id)));
      // Counted by row, not by part: a row split in parts (a reply quote) is one row; an empty row before the last one read counts too.
      for (const r of said) if (r.sid && r.uix) untimedNext[r.sid] = Math.max(untimedNext[r.sid] ?? 0, r.uix);
      // 4. Nothing new. 5. Too large: the topic files only, the same measure as check-config and the answer check.
      // The inbox and the notes are emptied by each full dream, so they never stop one: they are fit into the room
      // the topics leave. Whole notes, oldest name first; a note that does not fit stays for the next dream.
      // An inbox that does not fit is cut in the prompt (archive/ still gets all of it).
      if (!inbox?.trim() && !notes.length && !said.length) return end('nothing new', '', lastRead);
      const bytes = topics.reduce((n, x) => n + Buffer.byteLength(x.text), 0);
      if (bytes > m.max_bytes) return end('too large', `memory/ holds ${bytes} bytes of markdown, over max_bytes ${m.max_bytes}`);
      let room = m.max_bytes - bytes;
      let inboxIn = inbox;
      if (inbox !== undefined && Buffer.byteLength(inbox) > room) {
        inboxIn = `${Buffer.from(inbox).subarray(0, room).toString('utf8').replace(/\uFFFD+$/, '')}…`;
        this.h.log(`memory: dream profile=${profile}: inbox.md over the room max_bytes ${m.max_bytes} leaves; cut to fit, all of it goes to archive/`);
      }
      room -= Buffer.byteLength(inboxIn ?? '');
      const allNotes = notes.length;
      // A note larger than all the room the topics leave can never fit whole: it is cut, as the inbox is.
      const most = m.max_bytes - bytes;
      // `notes` keeps the whole text (archive/ and the delete check use it); `notesIn` is what the prompt gets.
      const notesIn: { name: string; text: string }[] = [];
      notes = notes.filter((n) => {
        const b = Buffer.byteLength(n.text);
        if (b <= room) { room -= b; notesIn.push(n); return true; }
        if (b <= most || room <= 0) return false;
        notesIn.push({ name: n.name, text: `${Buffer.from(n.text).subarray(0, room).toString('utf8').replace(/\uFFFD+$/, '')}…` });
        room = 0;
        return true;
      });
      if (notes.length < allNotes) this.h.log(`memory: dream profile=${profile}: ${allNotes - notes.length} session note(s) over max_bytes ${m.max_bytes} wait for the next dream`);
      const inputs = [...topics, ...(inboxIn !== undefined ? [{ name: 'inbox.md', text: inboxIn }] : [])];
      // 6. The run. Every input is escaped and every chat line quoted, so no text can pose as a header.
      const marker = runMarker();
      const out = await this.run(profile, this.dreamPrompt(profile, p.cwd, m.dream_prompt).replaceAll('{{max_bytes}}', String(m.max_bytes)).replaceAll('{{index}}', index).replaceAll('{{mark}}', marker) + [
        ...inputs.map((x) => `--- ${x.name}\n${escapeInput(x.text)}`),
        ...notesIn.map((x) => `--- sessions/${x.name}\n${escapeInput(x.text)}`),
        ...(shared !== undefined ? [`--- shared lessons (read only)\n${escapeInput(shared)}`] : []),
        `--- chats\n${said.map((r) => chatLine(`${r.key} ${r.who} ${r.ts}:`, r.text)).join('\n')}\n`,
      ].join('\n'), { model: m.model || undefined, timeoutMs: ONE_SHOT_MS });
      // 7. Check and write. 8. Only when every block landed, empty the inbox and delete the notes read.
      // The names on disk now: a block name in another case is mapped to the file it would touch.
      let disk: string[] = [];
      try { disk = readdirSync(memDir).filter((f) => MD.test(f)); } catch { /* none */ }
      const got = parseBlocks(out, 'dream', index, { marker, disk });
      if (!got.ok) return end('failed', got.why);
      const left: string[] = [];
      for (const d of got.dropped) { this.h.log(`memory: dream profile=${profile}: ${d.why}; that block is left out`); left.push(d.name); }
      // A file that was not read (a link, not a plain file) is never replaced: its block is left out.
      const unread = new Set(skipped);
      const parsed = got.blocks.filter((b) => {
        if (!unread.has(b.name)) return true;
        this.h.log(`memory: dream profile=${profile}: ${b.name} was not read (not a plain file); its block is left out`);
        left.push(b.name);
        return false;
      });
      const plan = planLessons(parsed, topics.find((f) => sameName(f.name, 'lessons.md'))?.text, shared);
      if (plan.refused) { this.h.log(`memory: dream profile=${profile}: ${plan.refused}`); left.push('lessons.md'); }
      // A file a live session changed during the run keeps the session's text: that block is left out.
      // Checked now and again right before each rename (writeBlocks); a read error counts as a change.
      // Block names are already the names on disk (parseBlocks maps the case), so one exact lookup is right.
      const read = new Map(topics.map((f) => [f.name, f.text]));
      const unchanged = (b: Block) => {
        let cur: string | undefined;
        try { cur = readPlain(join(memDir, b.name)); } catch { return false; }
        return cur === read.get(b.name);
      };
      const changed = (b: Block) => { this.h.log(`memory: dream profile=${profile}: ${b.name} changed during the run; left as it is`); left.push(b.name); };
      const blocks = plan.blocks.filter((b) => (unchanged(b) ? true : (changed(b), false)));
      // memory/ after the write must stay under max_bytes, or every later dream ends `too large`.
      // The inbox and the notes count only when they stay: a full apply (or the last partial allowed) clears them.
      const after = new Map(read);
      for (const b of blocks) if (b.kind === 'delete') after.delete(b.name); else after.set(b.name, b.text);
      const clears = !left.length || (state.partials ?? 0) + 1 >= MAX_PARTIALS;
      const total = [...after.values(), ...(clears ? [] : [inbox ?? '', ...notes.map((n) => n.text)])].reduce((n, t) => n + Buffer.byteLength(t), 0);
      if (total > m.max_bytes) return end('failed', `the answer makes memory/ ${total} bytes, over max_bytes ${m.max_bytes}; nothing written`);
      // The run took minutes: memory/ may have been swapped for a link meanwhile. Check again before each write.
      mkdirSync(memDir, { recursive: true });
      ownDir(memDir, p.cwd, 'memory');
      const day = localDay(started);
      const snap = snapshotBefore(memDir, blocks, read, day);
      if (snap.length) this.h.log(`memory: dream profile=${profile}: old text kept in archive/ for ${snap.join(', ')}`);
      const res = writeBlocks(memDir, blocks, index, unchanged);
      const late = new Set(res.late);
      for (const b of late) changed(b);
      for (const f of res.failed) { this.h.log(`memory: dream profile=${profile}: ${f.block.name} not written: ${f.why}; that block is left out`); left.push(f.block.name); late.add(f.block); }
      const wrote = blocks.filter((b) => !late.has(b));
      // `clears` was decided before the write: a late or failed block can make this a partial apply that keeps
      // the inbox and the notes. Measure again and say so; the next dream still runs (step 5 counts topics only).
      if (late.size && clears) {
        const keeps = (state.partials ?? 0) + 1 < MAX_PARTIALS;
        const now = mdFiles(memDir, []).filter((f) => !sameName(f.name, 'inbox.md')).reduce((n, f) => n + Buffer.byteLength(f.text), 0)
          + (keeps ? Buffer.byteLength(inbox ?? '') + notes.reduce((n, x) => n + Buffer.byteLength(x.text), 0) : 0);
        if (now > m.max_bytes) this.h.log(`memory: dream profile=${profile}: after the blocks left out, memory/ holds ${now} bytes with the inbox and the notes, over max_bytes ${m.max_bytes}; the next dream fits them into the room the topics leave`);
      }
      ownDir(memDir, p.cwd, 'memory');
      const lessons = wrote.some((b) => sameName(b.name, 'lessons.md'));
      if (lessons) try { archiveLessons(memDir, plan.archived, day); } catch (e) { this.h.log(`memory: dream profile=${profile}: archive not written: ${(e as Error).message}`); }
      // Votes only from a lessons.md that landed.
      if (sharedPath && lessons && plan.candidates.length) this.promote(profile, sharedPath, plan.candidates, started);
      for (const w of lintMemory(memDir)) this.h.log(`memory: lint profile=${profile}: ${w}`);
      // A partial apply keeps the inbox and the notes, and reads the same chats again: what was meant for a
      // block left out is not lost. The next dream sees it all again. After MAX_PARTIALS in a row the input
      // goes to archive/ and the cleanup runs, so a block that fails each night cannot stop the dream.
      if (left.length) {
        const partials = (this.dreams()[profile]?.partials ?? 0) + 1;
        const what = `${wrote.length} file(s), partial: ${[...new Set(left)].join(', ')} left out`;
        if (partials < MAX_PARTIALS) {
          this.setDream(profile, (s) => ({ ...s, partials }));
          return end('done', `${what}; the inbox and the notes stay for the next dream`);
        }
        this.h.log(`memory: dream profile=${profile}: ${what}; ${partials} partial dreams in a row, so the inbox and the notes go to archive/`);
      }
      this.setDream(profile, (s) => ({ ...s, partials: 0 }));
      // Nothing is removed that archive/ does not hold: a model answer that ignores the inbox loses no text.
      ownDir(notesDir, p.cwd, 'memory', 'sessions');
      try {
        if (inbox?.trim()) appendFile(join(archiveDir(memDir), `${day}-inbox.md`), inbox);
        if (notes.length) appendFile(join(archiveDir(memDir), `${day}-sessions.md`), notes.map((n) => `## ${n.name}\n\n${n.text}${n.text.endsWith('\n') ? '' : '\n'}`).join('\n'));
      } catch (e) {
        return end('done', `${wrote.length} file(s); the inbox and the notes stay: archive/ not written: ${(e as Error).message}`, lastRead);
      }
      if (inbox !== undefined) this.emptyInbox(profile, inboxPath, inbox);
      // A note rewritten during the run (the same session left again) stays for the next dream.
      for (const n of notes) {
        let now: string | undefined;
        try { now = readPlain(join(notesDir, n.name)); } catch { continue; }
        if (now === n.text) rmSync(join(notesDir, n.name), { force: true });
      }
      return end('done', `${wrote.length} file(s)${left.length ? ', partial' : ''}${plan.archived.length && lessons ? `, ${plan.archived.length} lesson(s) archived` : ''}`, lastRead);
    } catch (e) {
      if (this.stopped || (e instanceof AskError && e.status === 499)) return stopped((e as Error).message);
      return end('failed', (e as Error).message);
    } finally { this.dreaming.delete(profile); }
  }

  /** Take what was read out of inbox.md, never through a link. What was added during the run stays; an inbox
   *  changed in another way stays whole: the next dream sees duplicates, nothing is lost. The rest is written
   *  aside, flushed, and renamed in, after one more look at the inbox: a crash leaves the old inbox or the new
   *  one, never half. An append in the moment between that look and the rename can still be lost (accepted:
   *  sessions write the inbox in whole-file edits, rarely at the dream's minute). */
  private emptyInbox(profile: string, path: string, read: string): void {
    const tmp = `${path}.tmp`;
    try {
      const now = readPlain(path) ?? '';
      if (!now.startsWith(read)) { this.h.log(`memory: dream profile=${profile}: inbox.md changed during the run; kept as it is`); return; }
      rmSync(tmp, { force: true });
      const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, now.slice(read.length)); fsyncSync(fd); } finally { closeSync(fd); }
      if ((readPlain(path) ?? '') !== now) { rmSync(tmp, { force: true }); this.h.log(`memory: dream profile=${profile}: inbox.md changed during the run; kept as it is`); return; }
      renameSync(tmp, path);
    } catch (e) {
      rmSync(tmp, { force: true });
      this.h.log(`memory: dream profile=${profile}: inbox.md not emptied: ${(e as Error).message}`);
    }
  }

  /** The built-in prompt, or the profile's own dream_prompt (inside its folder only); the output rules follow either. */
  private dreamPrompt(profile: string, cwd: string, own: string): string {
    if (!own) return DREAM_TEXT;
    const file = resolve(cwd, own);
    try {
      if (!isInside(file, cwd)) throw new Error('outside the profile folder');
      // Opened with no link on any part below the profile folder (a linked prompts/ folder is refused), and
      // every `@` mention broken: the agent can write this file, and a run must not attach `@.env` from it.
      let fd: number;
      try { fd = openNoFollow(join(realpathSync(cwd), relative(cwd, file)), constants.O_RDONLY); } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        throw new Error(code === 'ENOENT' ? 'missing' : code === 'ELOOP' ? 'not a plain file' : (e as Error).message);
      }
      let text: string;
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink > 1) throw new Error('not a plain file');
        text = readFileSync(fd, 'utf8');
      } finally { closeSync(fd); }
      return `${breakMentions(text)}\n${DREAM_RULES}`;
    } catch (e) {
      this.h.log(`memory: dream_prompt ${own} not used profile=${profile}: ${(e as Error).message}; the built-in prompt runs`);
      return DREAM_TEXT;
    }
  }

  private votes(): Record<string, Candidates> {
    return (readKept(join(this.h.stateDir, KEPT_DIR, SHARED_FILE), 1024 * 1024, (x) => !!x && typeof x === 'object' && !Array.isArray(x), this.h.log) as Record<string, Candidates> | undefined) ?? {};
  }

  /** A lesson reaches the shared file only when SHARED_QUORUM profiles marked it on their own: one chat
   *  cannot put a rule into every profile. No dream sees another profile's candidates: the votes match by
   *  lessonKey in code only, so a line planted in one profile is never copied by the others. Lessons come from the owner's lines only (the dream prompt), so
   *  a member cannot vote through two profiles. A vote no second profile confirmed in VOTE_TTL_MS is
   *  dropped. The votes are kept per shared file in the state folder. */
  private promote(profile: string, sharedPath: string, lines: string[], now: number): void {
    const path = join(this.h.stateDir, KEPT_DIR, SHARED_FILE);
    try {
      const all = this.votes();
      for (const c of Object.values(all)) expireVotes(c, now);
      const up = voteShared(all[sharedPath] ??= {}, profile, lines, now);
      // The shared file first: should the append fail, the votes on disk stay as they were, so a lesson at
      // the quorum is not lost; the next dream that marks it votes again.
      if (up.length) appendFile(sharedPath, up.map((l) => `${l}\n`).join(''), '# Shared lessons\n\n');
      writeKept(path, all);
      if (!up.length) { this.h.log(`memory: dream profile=${profile}: ${lines.length} shared lesson candidate(s) recorded`); return; }
      this.h.log(`memory: dream profile=${profile}: ${up.length} lesson(s) added to shared_lessons`);
    } catch (e) { this.h.log(`memory: dream profile=${profile}: shared_lessons not written: ${(e as Error).message}`); }
  }

  private dreams(): Record<string, DreamState> {
    const raw = (readKept(this.dreamsPath, 1024 * 1024, (x) => !!x && typeof x === 'object' && !Array.isArray(x), this.h.log) as Record<string, unknown> | undefined) ?? {};
    const out: Record<string, DreamState> = {};
    for (const [k, v] of Object.entries(raw)) out[k] = typeof v === 'string' ? { ran: v } : (v && typeof v === 'object' ? v as DreamState : {});
    return out;
  }

  private setDream(profile: string, f: (s: DreamState) => DreamState): void {
    try { const all = this.dreams(); writeKept(this.dreamsPath, { ...all, [profile]: f(all[profile] ?? {}) }); } catch (e) { this.h.log(`${DREAMS_FILE} not written: ${(e as Error).message}`); }
  }

  /** `read`: the time of the newest chat row the dream took in; the next one reads after it. */
  private ranToday(profile: string, t: number, read?: number, untimed?: Record<string, number>): void {
    this.setDream(profile, (s) => ({ ...s, ran: localDay(t), ...(read !== undefined ? { done_at: read } : {}), ...(untimed ? { untimed } : {}) }));
  }

  /** A failed try, kept on disk: the next waits DREAM_RETRY_MS, and after MAX_DREAM_FAILS in a day the profile waits for the next day. */
  private failedTry(profile: string, t: number): void {
    const day = localDay(t);
    this.setDream(profile, (s) => {
      const fails = (s.fail_day === day ? s.fails ?? 0 : 0) + 1;
      if (fails >= MAX_DREAM_FAILS) this.h.log(`memory: dream profile=${profile}: ${fails} failed tries today; the next try is tomorrow`);
      return { ...s, fail_day: day, fails, failed_at: t, ...(fails >= MAX_DREAM_FAILS ? { ran: day } : {}) };
    });
  }

  /** True when the note was written. A job that can never make a note is removed; a failed run tries again later. */
  async writeNote(j: NoteJob): Promise<boolean> {
    // A tick's due() list can hold a job a dream's step 1 has finished meanwhile.
    if (this.writing.has(j.session) || !this.queue.has(j)) return false;
    this.writing.add(j.session);
    try { return await this.note(j); } finally { this.writing.delete(j.session); }
  }

  private async note(j: NoteJob): Promise<boolean> {
    const tag = `profile=${j.profile} key=${j.key} session=${j.session.slice(0, 8)}`;
    const skip = (why: string) => { this.h.log(`memory: note skipped ${tag}: ${why}`); this.queue.done(j); return false; };
    const cfg = this.h.cfg();
    const p = cfg.profiles[j.profile];
    if (!p) return skip('no such profile');
    if (!memoryRuns(p.backend)) return skip(p.backend === 'agy' ? 'agy cannot run a one-shot copy' : `a ${p.backend} run is not proven to have no tools`);
    let rows: Row[];
    try {
      rows = this.h.exportRows ? this.h.exportRows(j.key, j.session) : exportChat(cfg, this.h.sessions(), j.key, { session: j.session, stateDir: this.h.stateDir });
    } catch (e) { return skip((e as Error).message); }
    const said = rows.filter((r) => (r.role === 'user' || r.role === 'assistant') && r.text.trim());
    if (!said.some((r) => r.role === 'user')) return skip('no user text');
    const route = matchRoute(cfg, parseSessionKey(j.key));
    const owners = { route: route?.owners, instance: cfg.turn_origin?.owners, onboard: idsOn(cfg.onboard?.owners, parseSessionKey(j.key).platform) };
    // The newest messages up to max_bytes, as the dream does: a long session still fits the context window.
    const max = memoryFor(cfg.defaults, p).max_bytes;
    let kept = said, bytes = 0;
    for (let i = said.length - 1; i >= 0; i--) {
      bytes += Buffer.byteLength(said[i]!.text);
      if (bytes > max) { kept = said.slice(i + 1); break; }
    }
    if (kept.length < said.length) this.h.log(`memory: note ${tag}: transcript over max_bytes ${max}; ${said.length - kept.length} older message(s) left out`);
    const marker = runMarker();
    const lines = kept.flatMap((r) => (r.role === 'assistant' ? [{ who: 'agent', text: r.text }] : rowParts(r.text, j.key, owners)).map((x) => chatLine(`${x.who} ${r.ts ?? ''}:`, x.text)));
    const prompt = `${readFileSync(NOTE_PROMPT, 'utf8').replaceAll('{{mark}}', marker)}\n${lines.join('\n')}\n`;
    try {
      const out = await this.run(j.profile, prompt, { model: memoryFor(cfg.defaults, p).model || undefined, timeoutMs: ONE_SHOT_MS });
      const got = parseBlocks(out, 'note', 'MEMORY.md', { marker });
      if (!got.ok) throw new Error(got.why);
      // parseBlocks in note mode: exactly one file block, note.md. Renamed to the session's own file.
      const dir = join(p.cwd, 'memory', 'sessions');
      ownDir(join(p.cwd, 'memory'), p.cwd, 'memory');
      mkdirSync(dir, { recursive: true });
      ownDir(join(p.cwd, 'memory'), p.cwd, 'memory');
      ownDir(dir, p.cwd, 'memory', 'sessions');
      const w = writeBlocks(dir, [{ ...got.blocks[0]!, name: `${j.ended_at.slice(0, 10)}-${j.session.slice(0, 8)}.md` }]);
      if (w.failed.length) throw new Error(w.failed[0]!.why);
      this.queue.done(j);
      this.h.log(`memory: note written ${tag}`);
      return true;
    } catch (e) {
      // A run stopped by the shutdown is no failed try: the job stays as it is.
      if (e instanceof AskError && e.status === 499) { this.h.log(`memory: note stopped ${tag}: ${e.message}`); return false; }
      const gone = this.queue.failed(j, this.h.now());
      this.h.log(`memory: note failed ${tag}: ${(e as Error).message}${gone ? '; too many tries, the job is removed' : ''}`);
      return false;
    }
  }
}
