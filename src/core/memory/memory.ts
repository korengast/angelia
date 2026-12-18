import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../../instance/config/schema.js';
import { AskError } from '../../brain/ask.js';
import { exportChat, type Row } from '../../instance/export.js';
import type { Questions } from '../questions.js';
import { expandHome, isInside } from '../paths.js';
import { KEPT_DIR, readKept, writeKept } from '../session/kept-file.js';
import { sessionKey, type SessionMapFile, type SessionRow } from '../types.js';
import { parseBlocks, writeBlocks } from './blocks.js';
import { MemoryQueue, type NoteJob } from './queue.js';
import { memoryFor } from './settings.js';
import { appendFile, archiveLessons, indexName, lintMemory, planLessons, snapshotBefore, voteShared, type Candidates } from './lessons.js';

/** The note prompt shipped with Angelia. */
export const NOTE_PROMPT = fileURLToPath(new URL('../../../prompts/memory-note.md', import.meta.url));
/** The dream prompt shipped with Angelia. Its "Output rules:" part follows an own dream_prompt too. */
export const DREAM_PROMPT = fileURLToPath(new URL('../../../prompts/memory-dream.md', import.meta.url));
const DREAM_TEXT = readFileSync(DREAM_PROMPT, 'utf8');
if (!DREAM_TEXT.includes('Output rules:')) throw new Error(`${DREAM_PROMPT} has no "Output rules:" part`);
const DREAM_RULES = DREAM_TEXT.slice(DREAM_TEXT.indexOf('Output rules:'));
const ONE_SHOT_MS = 10 * 60_000;
const DAY_MS = 24 * 3600_000;
/** A failed dream tries again at a tick, at most once in this time. */
const DREAM_RETRY_MS = 3600_000;
const DREAMS_FILE = 'memory-dreams.json';
const SHARED_FILE = 'memory-shared-candidates.json';
const MD = /^[A-Za-z0-9._-]+\.md$/;

export type DreamResult = 'done' | 'nothing new' | 'too large' | 'running' | 'failed';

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
    if (!fstatSync(fd).isFile()) throw new Error('not a plain file');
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
}

/**
 * Session notes: a session that ends (SessionMap.onLeave) is queued, and `tick` runs the profile's CLI
 * once, with no tools, on its transcript. The answer goes to memory/sessions/<YYYY-MM-DD>-<id8>.md in
 * the profile folder. The chat never waits and hears nothing: log lines only.
 *
 * The dream: once a local day, at the profile's dream_at, `tick` runs the CLI once, with no tools, on the
 * memory files, inbox.md, the notes, and the chats of the last 24 hours, and writes the checked file blocks
 * it returns into memory/. A daemon that starts after dream_at with no run that day runs it at its first tick.
 */
export class Memory {
  readonly queue: MemoryQueue;
  private busy = false;
  /** Profiles with a dream running. The daemon is one process. */
  private readonly dreaming = new Set<string>();
  /** The time of each profile's last failed dream; not kept: a restart may try again at once. */
  private readonly failedAt = new Map<string, number>();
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

  /** Shutdown: no one-shot run starts after this. The caller aborts the runs in progress (abortAll). */
  stop(): void { this.stopped = true; }

  /** Run each due job, then each due dream, one after the other. A tick still running makes the next one a no-op. */
  async tick(now: number): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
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
      return m.dream && mins >= hh! * 60 + mm! && runs[name] !== localDay(now) && !(now - (this.failedAt.get(name) ?? -Infinity) < DREAM_RETRY_MS);
    }).map(([name]) => name);
  }

  /** One dream of the profile. Nothing is written, and the inbox and the notes stay, unless the answer passes every check. */
  async dream(profile: string): Promise<DreamResult> {
    if (this.dreaming.has(profile)) return 'running';
    this.dreaming.add(profile);
    const started = this.h.now();
    const end = (r: DreamResult, why = '') => {
      this.h.log(`memory: dream ${r} profile=${profile}${why ? `: ${why}` : ''}`);
      if (r === 'failed') this.failedAt.set(profile, started);
      else this.ranToday(profile, started);
      return r;
    };
    try {
      const cfg = this.h.cfg();
      const p = cfg.profiles[profile];
      if (!p) return end('failed', 'no such profile');
      if (p.backend === 'agy') {
        // Ruling 1: check-config warns; the day is marked so the skip logs once a day, not each hour.
        this.h.log(`memory: dream skipped profile=${profile}: agy cannot run a one-shot copy`);
        this.ranToday(profile, started);
        return 'failed';
      }
      const m = memoryFor(cfg.defaults, p);
      // 1. The open note jobs first, those past their 3 tries too.
      for (const j of this.queue.ofProfile(profile)) { if (this.stopped) return end('failed', 'the daemon stops'); await this.writeNote(j); }
      // 2. The memory files, inbox.md, and the notes.
      const memDir = join(p.cwd, 'memory'), notesDir = join(memDir, 'sessions');
      const skipped: string[] = [];
      ownDir(memDir, p.cwd, 'memory');
      ownDir(notesDir, p.cwd, 'memory', 'sessions');
      const index = indexName(memDir);
      const topics = mdFiles(memDir, skipped).filter((f) => f.name !== 'inbox.md').sort((x, y) => Number(y.name === index) - Number(x.name === index));
      const inboxPath = join(memDir, 'inbox.md');
      let inbox: string | undefined;
      try { inbox = readPlain(inboxPath); } catch { skipped.push('inbox.md'); }
      const notes = mdFiles(notesDir, skipped);
      // The shared lessons: read only, so the dream does not repeat them and can mark one of its own as shared.
      const sharedPath = m.shared_lessons ? resolve(p.cwd, expandHome(m.shared_lessons)) : undefined;
      let shared: string | undefined;
      if (sharedPath) { try { shared = readPlain(sharedPath) ?? ''; } catch (e) { this.h.log(`memory: dream profile=${profile}: shared_lessons not read: ${(e as Error).message}`); } }
      if (skipped.length) this.h.log(`memory: dream profile=${profile}: not a plain file, not read: ${skipped.join(', ')}`);
      // 3. The chats of the last 24 hours, text turns only: only the sessions used in that time are read,
      // one at a time. Then the newest rows, up to max_bytes of chat text.
      const rows: Row[] = [];
      const sessions = this.h.sessions();
      for (const r of cfg.routes.filter((x) => x.profile === profile)) {
        const key = sessionKey(r);
        for (const s of sessions.chats[key]?.history ?? []) {
          if (!(Date.parse(s.last_used_at) > started - DAY_MS)) continue;
          rows.push(...(this.h.exportRows ? this.h.exportRows(key, s.id) : exportChat(cfg, sessions, key, { session: s.id, stateDir: this.h.stateDir })));
        }
      }
      const recent = rows.filter((r) => (r.role === 'user' || r.role === 'assistant') && r.text.trim() && r.ts !== null && Date.parse(r.ts) > started - DAY_MS)
        .sort((x, y) => Date.parse(x.ts!) - Date.parse(y.ts!));
      let said = recent, chatBytes = 0;
      for (let i = recent.length - 1; i >= 0; i--) {
        chatBytes += Buffer.byteLength(recent[i]!.text);
        if (chatBytes > m.max_bytes) { said = recent.slice(i + 1); break; }
      }
      if (said.length < recent.length) this.h.log(`memory: dream profile=${profile}: chats over max_bytes ${m.max_bytes}; ${recent.length - said.length} older message(s) left out`);
      // 4. Nothing new. 5. Too large: the same measure as check-config.
      if (!inbox?.trim() && !notes.length && !said.length) return end('nothing new');
      const inputs = [...topics, ...(inbox !== undefined ? [{ name: 'inbox.md', text: inbox }] : [])];
      const bytes = [...inputs, ...notes].reduce((n, x) => n + Buffer.byteLength(x.text), 0);
      if (bytes > m.max_bytes) return end('too large', `memory/ holds ${bytes} bytes of markdown, over max_bytes ${m.max_bytes}`);
      // 6. The run.
      const out = await this.run(profile, this.dreamPrompt(profile, p.cwd, m.dream_prompt).replaceAll('{{max_bytes}}', String(m.max_bytes)).replaceAll('{{index}}', index) + [
        ...inputs.map((x) => `--- ${x.name}\n${x.text}`),
        ...notes.map((x) => `--- sessions/${x.name}\n${x.text}`),
        ...(shared !== undefined ? [`--- shared lessons (read only)\n${shared}`] : []),
        `--- chats\n${said.map((r) => `${r.chat} ${r.role} ${r.ts}: ${r.text}`).join('\n')}\n`,
      ].join('\n'), { model: m.model || undefined, timeoutMs: ONE_SHOT_MS });
      // 7. Check and write. 8. Only then empty the inbox and delete the notes read; a later note stays.
      const got = parseBlocks(out, 'dream', index);
      if (!got.ok) return end('failed', got.why);
      const plan = planLessons(got.blocks, topics.find((f) => f.name === 'lessons.md')?.text, shared);
      if (plan.refused) this.h.log(`memory: dream profile=${profile}: ${plan.refused}`);
      // A file a live session changed during the run keeps the session's text: that block is left out.
      const read = new Map(topics.map((f) => [f.name, f.text]));
      const blocks = plan.blocks.filter((b) => {
        let cur: string | undefined;
        try { cur = readPlain(join(memDir, b.name)); } catch { cur = undefined; }
        if (cur === read.get(b.name)) return true;
        this.h.log(`memory: dream profile=${profile}: ${b.name} changed during the run; left as it is`);
        return false;
      });
      // The run took minutes: memory/ may have been swapped for a link meanwhile. Check again before each write.
      mkdirSync(memDir, { recursive: true });
      ownDir(memDir, p.cwd, 'memory');
      const day = localDay(started);
      const snap = snapshotBefore(memDir, blocks, read, day);
      if (snap.length) this.h.log(`memory: dream profile=${profile}: old text kept in archive/ for ${snap.join(', ')}`);
      writeBlocks(memDir, blocks, index);
      ownDir(memDir, p.cwd, 'memory');
      if (blocks.some((b) => b.name === 'lessons.md')) try { archiveLessons(memDir, plan.archived, day); } catch (e) { this.h.log(`memory: dream profile=${profile}: archive not written: ${(e as Error).message}`); }
      if (sharedPath && plan.candidates.length) this.promote(profile, sharedPath, plan.candidates);
      for (const w of lintMemory(memDir)) this.h.log(`memory: lint profile=${profile}: ${w}`);
      ownDir(notesDir, p.cwd, 'memory', 'sessions');
      if (inbox !== undefined) this.emptyInbox(profile, inboxPath, inbox);
      // A note rewritten during the run (the same session left again) stays for the next dream.
      for (const n of notes) {
        let now: string | undefined;
        try { now = readPlain(join(notesDir, n.name)); } catch { continue; }
        if (now === n.text) rmSync(join(notesDir, n.name), { force: true });
      }
      return end('done', `${blocks.length} file(s)${plan.archived.length ? `, ${plan.archived.length} lesson(s) archived` : ''}`);
    } catch (e) {
      return end('failed', (e as Error).message);
    } finally { this.dreaming.delete(profile); }
  }

  /** Take what was read out of inbox.md, never through a link. What was added during the run stays; an inbox
   *  changed in another way stays whole: the next dream sees duplicates, nothing is lost. */
  private emptyInbox(profile: string, path: string, read: string): void {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
      const now = readFileSync(fd, 'utf8');
      if (!now.startsWith(read)) { this.h.log(`memory: dream profile=${profile}: inbox.md changed during the run; kept as it is`); return; }
      ftruncateSync(fd, 0);
      writeSync(fd, now.slice(read.length), 0);
    } catch (e) {
      this.h.log(`memory: dream profile=${profile}: inbox.md not emptied: ${(e as Error).message}`);
    } finally { if (fd !== undefined) closeSync(fd); }
  }

  /** The built-in prompt, or the profile's own dream_prompt (inside its folder only); the output rules follow either. */
  private dreamPrompt(profile: string, cwd: string, own: string): string {
    if (!own) return DREAM_TEXT;
    const file = resolve(cwd, own);
    try {
      if (!isInside(file, cwd)) throw new Error('outside the profile folder');
      const text = readPlain(file);
      if (text === undefined) throw new Error('missing');
      return `${text}\n${DREAM_RULES}`;
    } catch (e) {
      this.h.log(`memory: dream_prompt ${own} not used profile=${profile}: ${(e as Error).message}; the built-in prompt runs`);
      return DREAM_TEXT;
    }
  }

  /** A lesson reaches the shared file only when SHARED_QUORUM profiles marked it on their own: one chat
   *  cannot put a rule into every profile. The votes are kept per shared file in the state folder. */
  private promote(profile: string, sharedPath: string, lines: string[]): void {
    const path = join(this.h.stateDir, KEPT_DIR, SHARED_FILE);
    try {
      const all = (readKept(path, 1024 * 1024, (x) => !!x && typeof x === 'object' && !Array.isArray(x), this.h.log) as Record<string, Candidates> | undefined) ?? {};
      const up = voteShared(all[sharedPath] ??= {}, profile, lines);
      writeKept(path, all);
      if (!up.length) { this.h.log(`memory: dream profile=${profile}: ${lines.length} shared lesson candidate(s) recorded`); return; }
      appendFile(sharedPath, up.map((l) => `${l}\n`).join(''), '# Shared lessons\n\n');
      this.h.log(`memory: dream profile=${profile}: ${up.length} lesson(s) added to shared_lessons`);
    } catch (e) { this.h.log(`memory: dream profile=${profile}: shared_lessons not written: ${(e as Error).message}`); }
  }

  private dreams(): Record<string, string> {
    return (readKept(this.dreamsPath, 1024 * 1024, (x) => !!x && typeof x === 'object' && !Array.isArray(x), this.h.log) as Record<string, string> | undefined) ?? {};
  }

  private ranToday(profile: string, t: number): void {
    try { writeKept(this.dreamsPath, { ...this.dreams(), [profile]: localDay(t) }); } catch (e) { this.h.log(`${DREAMS_FILE} not written: ${(e as Error).message}`); }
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
    if (p.backend === 'agy') return skip('agy cannot run a one-shot copy');
    let rows: Row[];
    try {
      rows = this.h.exportRows ? this.h.exportRows(j.key, j.session) : exportChat(cfg, this.h.sessions(), j.key, { session: j.session, stateDir: this.h.stateDir });
    } catch (e) { return skip((e as Error).message); }
    const said = rows.filter((r) => (r.role === 'user' || r.role === 'assistant') && r.text.trim());
    if (!said.some((r) => r.role === 'user')) return skip('no user text');
    const prompt = `${readFileSync(NOTE_PROMPT, 'utf8')}\n${said.map((r) => `${r.role} ${r.ts ?? ''}: ${r.text}`).join('\n')}\n`;
    try {
      const out = await this.run(j.profile, prompt, { model: memoryFor(cfg.defaults, p).model || undefined, timeoutMs: ONE_SHOT_MS });
      const got = parseBlocks(out, 'note');
      if (!got.ok) throw new Error(got.why);
      // parseBlocks in note mode: exactly one file block, note.md. Renamed to the session's own file.
      const dir = join(p.cwd, 'memory', 'sessions');
      ownDir(join(p.cwd, 'memory'), p.cwd, 'memory');
      mkdirSync(dir, { recursive: true });
      ownDir(join(p.cwd, 'memory'), p.cwd, 'memory');
      ownDir(dir, p.cwd, 'memory', 'sessions');
      writeBlocks(dir, [{ ...got.blocks[0]!, name: `${j.ended_at.slice(0, 10)}-${j.session.slice(0, 8)}.md` }]);
      this.queue.done(j);
      this.h.log(`memory: note written ${tag}`);
      return true;
    } catch (e) {
      // A run stopped by the shutdown is no failed try: the job stays as it is.
      if (e instanceof AskError && e.status === 499) { this.h.log(`memory: note stopped ${tag}: ${e.message}`); return false; }
      this.queue.failed(j, this.h.now());
      this.h.log(`memory: note failed ${tag}: ${(e as Error).message}`);
      return false;
    }
  }
}
