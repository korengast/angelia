import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Brain } from '../brain/index.js';
import { endPane, openTasksInTranscript, paneState } from '../brain/tui.js';
import type { Relaunch } from '../instance/live-table.js';
import type { BrainPool } from './brain-pool.js';
import type { KeyedQueue } from './session/queue.js';
import { KEPT_DIR, readKept, writeKept } from './session/kept-file.js';

/** The file of the marks with a pane, in the state folder's kept/: a soft one too, so its profile still counts as running (ADR 0028). */
export const OLD_SESSIONS_FILE = 'old-sessions.json';

/** One chat whose session was started on a table that is no longer the running one. */
export interface OldSession {
  /** hard: its rights may be wider than the table's now. soft: narrower or the same (live-table.ts). */
  how: Relaunch;
  /** The chat has no route any more, or another profile's: the session is nobody's here. */
  moved: boolean;
  /** The profile it was started for. */
  profile: string;
  /** Its tmux pane by the old table's name, and its transcript: a pane from before a restart has no brain. */
  pane?: string;
  transcript?: string;
  /** When the table changed (ms), and when an owner last heard that it still works. */
  since?: number;
  toldAt?: number;
}

/** An owner hears of a session that may hold removed rights once it has not ended for this long, then each hour. */
export const OVERDUE_MS = 10 * 60_000, OVERDUE_AGAIN_MS = 60 * 60_000;

const LOOK_AGAIN_MS = 4000;

/** none: nothing to do. done: it ended; the next message opens it again. busy: a turn runs. tasks: only
 *  background work runs, and the session may keep going until it ends. */
export type Settled = 'none' | 'done' | 'busy' | 'tasks';

export interface OldSessionsHost {
  stateDir: string;
  pool: BrainPool;
  queue: KeyedQueue;
  running: ReadonlyMap<string, unknown>;
  /** The environment of the tmux server. */
  env(): NodeJS.ProcessEnv;
  now(): number;
  /** It may hold removed rights and has not ended for `minutes`: an owner should hear (never cut by itself). */
  overdue(key: string, s: OldSession, minutes: number): void;
  /** The session ended: what it still asked in the chat is over. `tasks`: background work went with it. */
  ended(key: string, s: OldSession, tasks: number): void;
  log(line: string): void;
}

/**
 * The sessions that still run on the table before the last live change (ADR 0028). A CLI process holds
 * what it was launched with, so each ends once its turn is over and the next message opens it again with
 * --resume. A turn is never cut. Background work is no turn: it goes with a session that may hold a right
 * the table took away, and it keeps one that does not.
 */
export class OldSessions {
  private readonly marks = new Map<string, OldSession>();
  private readonly settling = new Map<string, Promise<Settled>>();
  private readonly file: string;

  constructor(private readonly h: OldSessionsHost) {
    this.file = join(h.stateDir, KEPT_DIR, OLD_SESSIONS_FILE);
    // A pane outlives the daemon: one that held removed rights at the stop still does.
    const kept = readKept(this.file, 1024 * 1024, (x) => Array.isArray((x as { sessions?: unknown } | null)?.sessions), (l) => h.log(l)) as { sessions: { key?: unknown; s?: OldSession }[] } | undefined;
    for (const x of kept?.sessions ?? []) if (typeof x?.key === 'string' && typeof x.s?.pane === 'string' && typeof x.s.profile === 'string') this.marks.set(x.key, { how: x.s.how === 'soft' ? 'soft' : 'hard', moved: x.s.moved === true, profile: x.s.profile, pane: x.s.pane, ...(typeof x.s.transcript === 'string' ? { transcript: x.s.transcript } : {}), since: typeof x.s.since === 'number' ? x.s.since : h.now(), ...(typeof x.s.toldAt === 'number' ? { toldAt: x.s.toldAt } : {}) });
  }

  get(key: string): OldSession | undefined { return this.marks.get(key); }
  ofProfile(profile: string): boolean { return [...this.marks.values()].some((s) => s.profile === profile); }
  /** Does the chat's session hold rights the table may have taken away? */
  hard(key: string): boolean { return this.marks.get(key)?.how === 'hard'; }
  /** Is the chat's session one of a profile that does not serve the chat now? What it asks is refused. */
  moved(key: string): boolean { return this.marks.get(key)?.moved === true; }

  mark(key: string, s: OldSession): void {
    const was = this.marks.get(key);
    // An older mark still waiting: the session is from before both changes.
    this.marks.set(key, was ? { ...was, how: was.how === 'hard' ? 'hard' : s.how, moved: was.moved || s.moved, ...(was.how === 'hard' ? {} : { since: this.h.now() }) } : { ...s, since: this.h.now() });
    this.save();
  }

  private drop(key: string): void { this.marks.delete(key); this.save(); }

  private save(): void {
    const sessions = [...this.marks].filter(([, s]) => s.pane).map(([key, s]) => ({ key, s }));
    if (!sessions.length && !existsSync(this.file)) return;
    try { writeKept(this.file, { sessions }); } catch (e) { this.h.log(`${OLD_SESSIONS_FILE} not written: ${(e as Error).message}`); }
  }

  /** In the chat's own queue, so no turn starts beside it: at once for an idle chat, behind what waits for another. */
  soon(key: string): Promise<Settled> {
    if (!this.marks.has(key)) return Promise.resolve('none');
    if (this.h.running.has(key)) return Promise.resolve('busy');
    return this.h.queue.enqueue(key, () => this.settle(key)).then((r) => r ?? 'busy');
  }

  /** The daemon's minute timer: a session that was busy with a turn of its own (the agent woke, or the owner
   *  typed in the Claude app), or with background work, is looked at again. */
  async sweep(): Promise<void> {
    await Promise.all([...this.marks.keys()].filter((k) => !this.h.running.has(k) && this.h.queue.queued(k) === 0).map((k) => this.soon(k)));
    const now = this.h.now();
    for (const [key, s] of this.marks) {
      if (s.how !== 'hard' || now - s.since! < OVERDUE_MS || (s.toldAt !== undefined && now - s.toldAt < OVERDUE_AGAIN_MS)) continue;
      s.toldAt = now;
      this.save();
      this.h.overdue(key, s, Math.round((now - s.since!) / 60_000));
    }
  }

  /** End the chat's old session if nothing runs in it. Called from a job of the chat's queue. */
  settle(key: string): Promise<Settled> {
    const going = this.settling.get(key);
    if (going) return going;
    const p = this.end(key).catch((e): Settled => { this.h.log(`old session not ended key=${key}: ${(e as Error).message}`); return 'busy'; }).finally(() => this.settling.delete(key));
    this.settling.set(key, p);
    return p;
  }

  /** /stop: whatever runs there. True when something did. */
  async kill(key: string): Promise<boolean> {
    const s = this.marks.get(key), env = this.h.env();
    if (!s?.pane || await paneState(s.pane, env) === 'gone') return false;
    await this.h.pool.forget(key);
    await endPane(s.pane, env);
    if (this.marks.get(key) === s) this.drop(key);
    this.h.ended(key, s, 0);
    return true;
  }

  /** Such a turn is short as a rule: not left to the minute timer alone. */
  private lookAgain(key: string): void {
    setTimeout(() => { if (this.marks.has(key) && !this.h.running.has(key) && this.h.queue.queued(key) === 0) void this.soon(key); }, LOOK_AGAIN_MS).unref();
  }

  /** Does anything run in the chat's session (a turn, background work, or none can tell)? end()'s question (`ask`), and nothing is ended (ADR 0028).
   *  `at`: a pane no brain holds, as a restart leaves them. */
  async busy(key: string, at?: { name: string; transcript?: string }): Promise<boolean> { return (await this.end(key, at ?? true).catch(() => 'busy' as const)) !== 'none'; }
  private async end(key: string, ask: boolean | { name: string; transcript?: string } = false): Promise<Settled> {
    const s = ask ? { profile: '', moved: false, ...(ask === true ? {} : { pane: ask.name, transcript: ask.transcript }), ...this.marks.get(key), how: 'soft' as const } : this.marks.get(key);
    if (!s) return 'none';
    if (this.h.running.has(key)) return 'busy';
    const brains = [this.h.pool.brains.get(key), this.h.pool.parked.get(key)].filter((b): b is Brain => !!b);
    const paneOf = (b: Brain) => { const n = (b as { name?: unknown }).name; return typeof n === 'string' ? n : undefined; };
    const env = this.h.env(), panes: string[] = [];
    for (const name of new Set([s.pane, ...brains.map(paneOf)])) {
      if (name === undefined) continue;
      const state = await paneState(name, env);
      if (state === 'busy') return 'busy';
      if (state === 'idle') panes.push(name);
    }
    // Print mode has no screen: the CLI says itself that it runs a turn nobody here typed.
    if (brains.some((b) => b.alive && b.busyAlone?.())) { this.lookAgain(key); return 'busy'; }
    const alive = panes.length > 0 || brains.some((b) => b.alive);
    let tasks = alive ? Math.max(0, ...brains.map((b) => b.openTaskCount?.() ?? 0)) : 0;
    if (panes.length && s.transcript && existsSync(s.transcript)) {
      // Not readable: nobody can tell. Then a session that lost nothing stays, and one that may have ends.
      const open = openTasksInTranscript(s.transcript);
      if (open === null && s.how === 'soft') return 'tasks';
      tasks = Math.max(tasks, open ?? 0);
    }
    if (tasks && s.how === 'soft') return 'tasks';
    if (ask) return 'none';
    // A turn began, or another change came, while the panes were read.
    if (this.h.running.has(key) || this.marks.get(key) !== s) return 'busy';
    await this.h.pool.forget(key);
    for (const name of panes) await endPane(name, env);
    if (this.marks.get(key) === s) this.drop(key);
    if (alive) this.h.log(`old session ended key=${key} profile=${s.profile} ${s.moved ? 'the chat is not its profile\'s any more' : 'its settings changed'}${tasks ? `; ${tasks} background task(s) went with it` : ''}`);
    this.h.ended(key, s, tasks);
    return 'done';
  }
}
