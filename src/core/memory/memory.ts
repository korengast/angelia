import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../../instance/config/schema.js';
import { exportChat, type Row } from '../../instance/export.js';
import type { Questions } from '../questions.js';
import type { SessionMapFile, SessionRow } from '../types.js';
import { parseBlocks, writeBlocks } from './blocks.js';
import { MemoryQueue, type NoteJob } from './queue.js';
import { memoryFor } from './settings.js';

/** The note prompt shipped with Angelia. */
export const NOTE_PROMPT = fileURLToPath(new URL('../../../prompts/memory-note.md', import.meta.url));
const ONE_SHOT_MS = 10 * 60_000;

export interface MemoryHost {
  cfg: () => Config;
  stateDir: string;
  log: (l: string) => void;
  profileOf: (key: string) => string | undefined;
  oneShot: Questions['oneShot'];
  sessions: () => SessionMapFile;
  now: () => number;
  /** The session's rows; exportChat by default (tests). */
  exportRows?: (key: string, session: string) => Row[];
}

/**
 * Session notes: a session that ends (SessionMap.onLeave) is queued, and `tick` runs the profile's CLI
 * once, with no tools, on its transcript. The answer goes to memory/sessions/<YYYY-MM-DD>-<id8>.md in
 * the profile folder. The chat never waits and hears nothing: log lines only.
 */
export class Memory {
  readonly queue: MemoryQueue;
  private busy = false;

  constructor(private readonly h: MemoryHost) {
    this.queue = new MemoryQueue(h.stateDir, h.log);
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

  /** Run each due job, one after the other. A tick still running makes the next one a no-op. */
  async tick(now: number): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try { for (const j of this.queue.due(now)) await this.writeNote(j); } finally { this.busy = false; }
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
