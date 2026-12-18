import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../../instance/config/schema.js';
import { exportChat, type Row } from '../../instance/export.js';
import type { Questions } from '../questions.js';
import { isInside } from '../paths.js';
import { KEPT_DIR, readKept, writeKept } from '../session/kept-file.js';
import { sessionKey, type SessionMapFile, type SessionRow } from '../types.js';
import { parseBlocks, writeBlocks } from './blocks.js';
import { MemoryQueue, type NoteJob } from './queue.js';
import { memoryFor } from './settings.js';

/** The note prompt shipped with Angelia. */
export const NOTE_PROMPT = fileURLToPath(new URL('../../../prompts/memory-note.md', import.meta.url));
/** The dream prompt shipped with Angelia. Its "Output rules:" part follows an own dream_prompt too. */
export const DREAM_PROMPT = fileURLToPath(new URL('../../../prompts/memory-dream.md', import.meta.url));
const ONE_SHOT_MS = 10 * 60_000;
const DAY_MS = 24 * 3600_000;
/** A failed dream tries again at a tick, at most once in this time. */
const DREAM_RETRY_MS = 3600_000;
const DREAMS_FILE = 'memory-dreams.json';
const MD = /^[A-Za-z0-9._-]+\.md$/;

export type DreamResult = 'done' | 'nothing new' | 'too large' | 'running' | 'failed';

/** The server's local date, YYYY-MM-DD: dream_at and the once-a-day state use the local clock. */
const localDay = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const mdFiles = (dir: string) => { try { return readdirSync(dir).filter((f) => MD.test(f) && statSync(join(dir, f)).isFile()).sort(); } catch { return []; } };

export interface MemoryHost {
  cfg: () => Config;
  stateDir: string;
  log: (l: string) => void;
  profileOf: (key: string) => string | undefined;
  oneShot: Questions['oneShot'];
  sessions: () => SessionMapFile;
  now: () => number;
  /** The rows of one session, or of all the chat's sessions with no session; exportChat by default (tests). */
  exportRows?: (key: string, session?: string) => Row[];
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

  /** Run each due job, then each due dream, one after the other. A tick still running makes the next one a no-op. */
  async tick(now: number): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const j of this.queue.due(now)) await this.writeNote(j);
      for (const p of this.dueDreams(now)) await this.dream(p);
    } finally { this.busy = false; }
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
      const m = memoryFor(cfg.defaults, p);
      // 1. The open note jobs first, those past their 3 tries too.
      for (const j of this.queue.ofProfile(profile)) await this.writeNote(j);
      // 2. The memory files, inbox.md, and the notes.
      const memDir = join(p.cwd, 'memory'), notesDir = join(memDir, 'sessions');
      const read = (f: string) => readFileSync(f, 'utf8');
      const topics = mdFiles(memDir).filter((f) => f !== 'inbox.md').sort((x, y) => Number(y === 'MEMORY.md') - Number(x === 'MEMORY.md'));
      const inboxPath = join(memDir, 'inbox.md');
      const inbox = existsSync(inboxPath) ? read(inboxPath) : undefined;
      const notes = mdFiles(notesDir).map((f) => ({ name: f, text: read(join(notesDir, f)) }));
      // 3. The chats of the last 24 hours, text turns only.
      const rows: Row[] = [];
      for (const r of cfg.routes.filter((x) => x.profile === profile)) {
        const key = sessionKey(r);
        rows.push(...(this.h.exportRows ? this.h.exportRows(key) : exportChat(cfg, this.h.sessions(), key, { all: true, stateDir: this.h.stateDir })));
      }
      const said = rows.filter((r) => (r.role === 'user' || r.role === 'assistant') && r.text.trim() && r.ts !== null && Date.parse(r.ts) > started - DAY_MS);
      // 4. Nothing new. 5. Too large: the same measure as check-config.
      if (!inbox?.trim() && !notes.length && !said.length) return end('nothing new');
      const inputs = [...topics.map((f) => ({ name: f, text: read(join(memDir, f)) })), ...(inbox !== undefined ? [{ name: 'inbox.md', text: inbox }] : [])];
      const bytes = [...inputs, ...notes].reduce((n, x) => n + Buffer.byteLength(x.text), 0);
      if (bytes > m.max_bytes) return end('too large', `memory/ holds ${bytes} bytes of markdown, over max_bytes ${m.max_bytes}`);
      // 6. The run.
      const out = await this.h.oneShot(profile, this.dreamPrompt(profile, p.cwd, m.dream_prompt) + [
        ...inputs.map((x) => `--- ${x.name}\n${x.text}`),
        ...notes.map((x) => `--- sessions/${x.name}\n${x.text}`),
        `--- chats\n${said.map((r) => `${r.chat} ${r.role} ${r.ts}: ${r.text}`).join('\n')}\n`,
      ].join('\n'), { model: m.model || undefined, timeoutMs: ONE_SHOT_MS });
      // 7. Check and write. 8. Only then empty the inbox and delete the notes read; a later note stays.
      const got = parseBlocks(out, 'dream');
      if (!got.ok) return end('failed', got.why);
      mkdirSync(memDir, { recursive: true });
      writeBlocks(memDir, got.blocks);
      if (inbox !== undefined) {
        // What the profile added to the inbox during the run stays.
        let now = '';
        try { now = read(inboxPath); } catch { /* deleted during the run */ }
        writeFileSync(inboxPath, now.startsWith(inbox) ? now.slice(inbox.length) : '');
      }
      for (const n of notes) rmSync(join(notesDir, n.name), { force: true });
      return end('done', `${got.blocks.length} file(s)`);
    } catch (e) {
      return end('failed', (e as Error).message);
    } finally { this.dreaming.delete(profile); }
  }

  /** The built-in prompt, or the profile's own dream_prompt (inside its folder only); the output rules follow either. */
  private dreamPrompt(profile: string, cwd: string, own: string): string {
    const text = readFileSync(DREAM_PROMPT, 'utf8');
    if (!own) return text;
    const file = resolve(cwd, own);
    try {
      if (!isInside(file, cwd)) throw new Error('outside the profile folder');
      return `${readFileSync(file, 'utf8')}\n${text.slice(text.indexOf('Output rules:'))}`;
    } catch (e) {
      this.h.log(`memory: dream_prompt ${own} not used profile=${profile}: ${(e as Error).message}; the built-in prompt runs`);
      return text;
    }
  }

  private dreams(): Record<string, string> {
    return (readKept(this.dreamsPath, 1024 * 1024, (x) => !!x && typeof x === 'object' && !Array.isArray(x), this.h.log) as Record<string, string> | undefined) ?? {};
  }

  private ranToday(profile: string, t: number): void {
    try { writeKept(this.dreamsPath, { ...this.dreams(), [profile]: localDay(t) }); } catch (e) { this.h.log(`${DREAMS_FILE} not written: ${(e as Error).message}`); }
  }

  /** True when the note was written. A job that can never make a note is removed; a failed run tries again later. */
  async writeNote(j: NoteJob): Promise<boolean> {
    const tag = `profile=${j.profile} key=${j.key} session=${j.session.slice(0, 8)}`;
    const skip = (why: string) => { this.h.log(`memory: note skipped ${tag}: ${why}`); this.queue.done(j.session); return false; };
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
      const out = await this.h.oneShot(j.profile, prompt, { model: memoryFor(cfg.defaults, p).model || undefined, timeoutMs: ONE_SHOT_MS });
      const got = parseBlocks(out, 'note');
      if (!got.ok) throw new Error(got.why);
      // parseBlocks in note mode: exactly one file block, note.md. Renamed to the session's own file.
      const dir = join(p.cwd, 'memory', 'sessions');
      mkdirSync(dir, { recursive: true });
      writeBlocks(dir, [{ ...got.blocks[0]!, name: `${j.ended_at.slice(0, 10)}-${j.session.slice(0, 8)}.md` }]);
      this.queue.done(j.session);
      this.h.log(`memory: note written ${tag}`);
      return true;
    } catch (e) {
      this.queue.failed(j.session, this.h.now());
      this.h.log(`memory: note failed ${tag}: ${(e as Error).message}`);
      return false;
    }
  }
}
