import { statSync } from 'node:fs';
import { join } from 'node:path';
/** idle_new_hours: a transcript written this recently means the session is at work (paneWorkOpen). */
export const IDLE_BUSY_MS = 5 * 60_000;
import { effectiveProfile, type Config, type Profile } from '../instance/config/schema.js';
import type { Inbound, SessionRow } from './types.js';
import type { SessionMap } from './session/map.js';
import type { KeyedQueue } from './session/queue.js';
import type { Brain } from '../brain/index.js';
import type { BrainCustomization, BrainLaunchPatch } from '../plugin/types.js';
import { type IdlePane, linkedPane, openTasksInTranscript, TEAMMATE_MAX_MS } from '../brain/tui.js';
import { paneDir } from './screen-asks.js';
import { remoteControlName } from '../brain/argv.js';
import { findTranscripts, projectFolder, projectsDir } from '../brain/transcripts.js';

export interface PreparedBrain {
  customPatches: BrainCustomization[];
  launchPatches: BrainLaunchPatch[];
}

/** What the pool needs of the orchestrator. `makeBrain`: a brain for one session, with its listeners, not started. */
export interface PoolHost {
  cfg: Config;
  /** The orchestrator's `transcripts` option: a string is the projects folder (tests). */
  transcripts?: true | string;
  map: SessionMap;
  queue: KeyedQueue;
  /** The message each chat's running turn answers. */
  running: ReadonlyMap<string, Inbound>;
  prepareBrain?(key: string, name: string, row: SessionRow): Promise<PreparedBrain>;
  makeBrain(key: string, name: string, row: SessionRow, prepared?: PreparedBrain): Brain;
  profileName(key: string): string | undefined;
  profileFor(key: string): Profile | undefined;
  binFor(profile: Profile): string | undefined;
  log(line: string): void;
}

/** The brains of every chat: the one each chat runs, the ones parked between turns, and the ones a
 *  handoff left running in the background; how each starts, ends and is reaped. */
export class BrainPool {
  readonly brains = new Map<string, Brain>();
  /** Brains let go of without ending them (an idle reap): a tmux pane keeps running and the next
   *  message reattaches it by name. Kept here so that /new, /resume or a backend switch in between
   *  ends the pane too, instead of leaving it running with nobody to reach it. */
  readonly parked = new Map<string, Brain>();
  /** Panes let go of while a background task or teammate was open (name, and when): the pane reap
   *  keeps them, since a parked brain reads no more of them (TuiBrain.release). */
  private busyPanes = new Map<string, number>();
  /** A restart's pane the reap kept for its open tasks, and why: logged once (mayEndPane). */
  private keptPanes = new Map<string, string>();
  /** When each pane's transcript was first found unreadable (mayEndPane). */
  private unreadSince = new Map<string, number>();
  /** Sessions a handoff moved a chat away from while their turn ran, by session id. Their panes go on
   *  with nobody reading them until the turn is over, or `/resume` takes one back (handoff). */
  readonly background = new Map<string, { key: string; brain: Brain; profile?: string }>(); // profile: the one it was started for
  /** Bumped every time a session is deliberately dropped (/stop, /new, /model, a resume). A turn
   *  that was running at the time sees its era go stale, and knows the failure it is about to
   *  report was the user pulling the plug rather than the agent crashing. */
  readonly era = new Map<string, number>();
  /** The era a handoff moved each chat to: a reader released in that era was taken by the handoff, not
   *  by /stop, /new or a model change, whose own reply already tells the chat. */
  readonly handoffEra = new Map<string, number>();

  /** Chats that another chat's /backend moved, with a CLI of the old backend or a turn: why, for the brief of the
   *  new session. A turn is never cut for it: the CLI goes once the turn is over (Orchestrator.moveBackend). */
  readonly leaving = new Map<string, string>();

  constructor(private readonly h: PoolHost) {}

  /** Does the chat run a turn, or have one waiting? */
  inTurn(key: string): boolean { return this.h.running.has(key) || this.h.queue.queued(key) > 0; }

  /** `cut`: was the turn it is for taken back (/stop, /new)? Undefined, with nothing started: it was, or the chat
   *  moved to another session meanwhile (its role or its backend changed), which has a launch check of its own. */
  async brainFor(key: string, name: string, cut: () => boolean = () => false): Promise<Brain | undefined> {
    // Started before the profile became a customer one, or stopped being one: it has the old rights.
    const role = (x?: Brain) => (x as { profile?: Profile } | undefined)?.profile?.role;
    const customer = this.h.cfg.profiles[name]?.role === 'customer';
    for (const x of [this.brains.get(key), this.parked.get(key)]) if (role(x) !== undefined && (role(x) === 'customer') !== customer) { await this.forget(key); break; }
    if (cut()) return undefined;
    const b = this.brains.get(key);
    if (b?.alive) return b;
    const backend = this.h.profileFor(key)?.backend ?? this.h.cfg.profiles[name].backend;
    const row = this.h.map.ensureActive(key, '', backend);
    const prepared = await this.h.prepareBrain?.(key, name, row);
    // What was prepared is for this row: a brain of it would answer in the chat's new session.
    // The same when the backend changed (/backend): this row is the old one's.
    const now = this.h.profileFor(key)?.backend ?? this.h.cfg.profiles[name]?.backend;
    if (cut() || this.h.map.getActive(key)?.id !== row.id || now !== backend) return undefined;
    const again = this.brains.get(key);
    if (again?.alive) return again;
    const next = this.h.makeBrain(key, name, row, prepared);
    next.start();
    this.brains.set(key, next);
    const parked = this.parked.get(key);
    this.parked.delete(key); // the same pane, reattached by name
    // Of another session (the table moved the chat to another backend): nothing would reach it again.
    if (parked && parked.session.id !== row.id) await this.end(key, parked);
    return next;
  }

  /** `end: false` is "we are done with it for now": a backend that can survive on its own keeps
   *  the session running (and visible in the Claude app) and is reattached on the next message. */
  async dropBrain(key: string, end = true, restart = false): Promise<void> {
    this.era.set(key, (this.era.get(key) ?? 0) + 1);
    await this.forget(key, end, restart);
  }

  /** Let go of a brain and always end its process first. Deleting the map entry alone leaves a
   *  child running with no owner: it survives the turn, the reap and the daemon itself. */
  async forget(key: string, end = true, restart = false): Promise<void> {
    const b = this.brains.get(key);
    this.brains.delete(key);
    const parked = this.parked.get(key);
    if (end && parked && parked !== b) { this.parked.delete(key); await this.end(key, parked); }
    if (!b?.alive) return;
    if (!end && b.release) {
      const name = (b as { name?: unknown }).name;
      if (typeof name === 'string') { if (b.openTaskCount?.()) this.busyPanes.set(name, Date.now()); else this.busyPanes.delete(name); }
      try { await b.release(restart ? { restart } : undefined); this.parked.set(key, b); return; }
      catch (err) { this.h.log(`release failed key=${key} ${(err as Error).message}`); }
    }
    await this.end(key, b);
  }

  /** End everything that runs for these chats: live, parked, and read in the background. Each is out of
   *  the maps before the first wait, so no message reaches one of them after the call. */
  async endAll(keys: ReadonlySet<string>): Promise<void> {
    const away = [...this.background].filter(([, e]) => keys.has(e.key));
    for (const [id, e] of away) { this.background.delete(id); this.h.map.setBackground(e.key, id, null); }
    await Promise.all([...[...keys].map((k) => this.dropBrain(k)), ...away.map(([, e]) => this.end(e.key, e.brain))]);
  }

  async end(key: string, b: Brain): Promise<void> {
    try { await b.stop(); } catch (err) {
      this.h.log(`stop failed key=${key} ${(err as Error).message}`);
      try { b.kill(); } catch { /* already gone */ }
    }
  }

  /** The tmux sessions this daemon stands behind (each chat's active session on a tui profile, and every
   *  brain it holds), and the name prefixes of its tui profiles: a pane with one of those prefixes and
   *  none of these names is an orphan (brain/tui.ts, sweepPanes). */
  tuiPanes(): { keep: Set<string>; prefixes: string[]; end: Set<string> } {
    const keep = new Set<string>();
    for (const b of [...this.brains.values(), ...this.parked.values(), ...[...this.background.values()].map((e) => e.brain)]) { const n = (b as { name?: unknown }).name; if (typeof n === 'string') keep.add(n); }
    for (const key of this.h.map.keys()) {
      const p = this.h.profileFor(key);
      const row = this.h.map.getActive(key);
      if (p?.tui && p.backend === 'claude-code' && row) keep.add(remoteControlName(p, { id: row.id, started: row.started }));
    }
    const targets = [
      ...Object.values(this.h.cfg.profiles),
      ...this.h.cfg.routes.map((r) => effectiveProfile(this.h.cfg.profiles[r.profile], r)),
    ];
    const prefixes = targets.filter((p) => p.tui && p.backend === 'claude-code').map((p) => remoteControlName(p, { id: '', started: false }));
    // A pane from before its chat was opened to customers runs with the owner's rights: ended, busy or not.
    const end = new Set(this.h.map.closed().flatMap(({ key, row }) => { const p = this.h.profileFor(key); return p ? [remoteControlName(p, row)] : []; }).filter((n) => !keep.has(n)));
    return { keep, prefixes: [...new Set(prefixes)], end };
  }

  /** The panes the pane reap may end (brain/tui-panes.ts, reapPanes): each parked one, and each chat's
   *  active session on a tui profile that no brain holds, as a restart leaves them. Never one a brain
   *  holds, for a turn or between turns, nor one read in the background (the idle reap parks those
   *  first), nor one let go of with a task or teammate open, until it is past TEAMMATE_MAX_MS. Each
   *  carries its transcript, where mayEndPane reads the open tasks: after a restart no tracker saw a
   *  pane's earlier work, and a brain that took the pane since reads only from its turn's start. */
  idlePanes(now = Date.now()): IdlePane[] {
    const nameOf = (b: Brain): string | undefined => { const n = (b as { name?: unknown }).name; return typeof n === 'string' ? n : undefined; };
    const held = new Set([...this.brains.values(), ...[...this.background.values()].map((e) => e.brain)].map(nameOf));
    const out = new Map<string, IdlePane>();
    const add = (key: string, name: string | undefined, transcript?: string) => {
      const p = this.h.profileFor(key);
      if (!name || held.has(name) || out.has(name) || !p?.tui || p.backend !== 'claude-code') return;
      if (now - (this.busyPanes.get(name) ?? -Infinity) < TEAMMATE_MAX_MS) return;
      const bin = this.h.binFor(p);
      out.set(name, { name, key, ...(bin ? { bin } : {}), ...(transcript ? { transcript } : {}), ...(linkedPane(p, join(paneDir(name), 'settings.json')) ? { linked: true } : {}) });
    };
    for (const [key, b] of this.parked) add(key, nameOf(b), (b as { transcriptFile?: string }).transcriptFile);
    const root = typeof this.h.transcripts === 'string' ? this.h.transcripts : projectsDir();
    for (const key of this.h.map.keys()) {
      const p = this.h.profileFor(key);
      const row = this.h.map.getActive(key);
      if (p && row) add(key, remoteControlName(p, { id: row.id, started: row.started }), join(root, projectFolder(p.cwd), `${row.id}.jsonl`));
    }
    return [...out.values()];
  }

  /** Asked right before the pane reap ends a pane: no brain took its chat since the list was made, and
   *  nothing runs or waits there. Its transcript shows no background shell, subagent or teammate open;
   *  a transcript that cannot be read keeps it, for TEAMMATE_MAX_MS at the most. */
  mayEndPane(p: IdlePane, now = Date.now()): boolean {
    if (this.brains.has(p.key) || this.h.running.has(p.key) || this.h.queue.queued(p.key) !== 0
      || [...this.background.values()].some((e) => (e.brain as { name?: unknown }).name === p.name)) return false;
    if (p.transcript === undefined) return true;
    const open = openTasksInTranscript(p.transcript);
    if (open !== null) this.unreadSince.delete(p.name);
    if (open === 0) { this.keptPanes.delete(p.name); return true; }
    // A transcript that stays unreadable (never written, removed) must not keep the pane for good:
    // past TEAMMATE_MAX_MS from the first failed read, no task there could still be held.
    if (open === null) {
      let since = this.unreadSince.get(p.name);
      if (since === undefined) this.unreadSince.set(p.name, since = now);
      if (now - since >= TEAMMATE_MAX_MS) return true;
    }
    // Once per pane and reason: the reap asks each minute.
    const why = open === null ? 'its transcript could not be read' : `${open} background task(s) open in its transcript`;
    if (this.keptPanes.get(p.name) !== why) { this.keptPanes.set(p.name, why); this.h.log(`tmux: pane ${p.name} key=${p.key} kept: ${why}`); }
    if (this.keptPanes.size > 200) this.keptPanes.delete(this.keptPanes.keys().next().value!);
    return false;
  }

  /** idle_new_hours, a tmux session's last activity: its transcript's time (epoch ms), so work typed in
   *  the Claude app or the pane counts as use; 0 for other CLIs or no transcript. */
  transcriptTouched(key: string, row: SessionRow): number {
    const p = this.h.profileFor(key);
    if (!p?.tui || p.backend !== 'claude-code') return 0;
    const file = this.transcriptOf(p, row);
    if (!file) return 0;
    try { return statSync(file).mtimeMs; } catch { return 0; }
  }

  /** A tmux session's transcript: in the profile's project folder, else wherever Claude Code put it. */
  private transcriptOf(p: { cwd: string }, row: SessionRow): string | undefined {
    const root = typeof this.h.transcripts === 'string' ? this.h.transcripts : projectsDir();
    const own = join(root, projectFolder(p.cwd), `${row.id}.jsonl`);
    try { statSync(own); return own; } catch { return findTranscripts(row.id, root)[0]; }
  }

  /** idle_new_hours, for a chat a live brain holds: its tmux transcript was written in the last
   *  IDLE_BUSY_MS, so a turn may run in the pane (one the agent started, or one typed in the app). */
  paneWritingNow(key: string, row: SessionRow, now = Date.now()): string | undefined {
    const at = this.transcriptTouched(key, row);
    return at && now - at < IDLE_BUSY_MS ? 'its transcript was written in the last minutes' : undefined;
  }

  /** idle_new_hours, for a chat no live brain holds (a restart, a parked pane): why its tmux pane may
   *  still have work open, or undefined. Its transcript shows an open background task, cannot be read
   *  while the file exists, or was written in the last IDLE_BUSY_MS (a turn the agent started by
   *  itself runs there); a pane let go of with a task open, or read in the background, counts too. */
  paneWorkOpen(key: string, row: SessionRow, now = Date.now()): string | undefined {
    const p = this.h.profileFor(key);
    if (!p?.tui || p.backend !== 'claude-code') return undefined;
    const name = remoteControlName(p, { id: row.id, started: row.started });
    if (now - (this.busyPanes.get(name) ?? -Infinity) < TEAMMATE_MAX_MS) return 'a task was open when its pane was let go';
    if ([...this.background.values()].some((e) => (e.brain as { name?: unknown }).name === name)) return 'its pane is read in the background';
    const file = this.transcriptOf(p, row);
    if (!file) return undefined;
    let mtime: number;
    try { mtime = statSync(file).mtimeMs; } catch { return undefined; }
    if (now - mtime < IDLE_BUSY_MS) return 'its transcript was written in the last minutes';
    const open = openTasksInTranscript(file, now);
    if (open === null) return 'its transcript could not be read';
    return open > 0 ? `${open} background task(s) open in its transcript` : undefined;
  }

  /** The pane reap ended this pane: its parked brain goes too, so the next message starts a new one,
   *  which finds no pane and launches with --resume. */
  paneEnded(p: IdlePane): void {
    const b = this.parked.get(p.key);
    if (b && (b as { name?: unknown }).name === p.name) this.parked.delete(p.key);
    this.busyPanes.delete(p.name);
    this.unreadSince.delete(p.name);
  }

  /** Reap brains idle longer than the configured window. Call from a timer. */
  async reapIdle(now = Date.now()): Promise<void> {
    const limit = this.h.cfg.defaults.idle_exit_minutes * 60_000;
    for (const [key, b] of this.brains) {
      // A request waiting for the owner (one asked between turns, tmux mode) is work too: reaping would
      // take it from the chat; it times out by itself.
      // So is a background task or a teammate still at work: print mode would end it, and a pane let go
      // of forgets it, so its report stays unread.
      if (b.alive && now - b.lastUsedAt > limit && this.h.queue.queued(key) === 0 && !b.pendingPermissionCount && !b.openTaskCount?.()) { this.h.log(`reap key=${key}`); await this.dropBrain(key, false); }
    }
  }

  /** Each chat's tmux pane, for a permission dialog no relay accounts for: the active session of every
   *  chat on a tui profile. Not one read in the background, nor one whose turn is read now (each reader
   *  tells its own chat). */
  dialogPanes(): { key: string; name: string }[] {
    const away = new Set([...this.background.values()].map((e) => (e.brain as { name?: unknown }).name));
    const out: { key: string; name: string }[] = [];
    for (const key of this.h.map.keys()) {
      const p = this.h.profileFor(key);
      const row = this.h.map.getActive(key);
      if (this.h.running.has(key) || !p?.tui || p.backend !== 'claude-code' || !row) continue;
      const name = remoteControlName(p, { id: row.id, started: row.started });
      if (!away.has(name)) out.push({ key, name });
    }
    return out;
  }

  /** At startup: a turn the last shutdown cut off from its reader, in a pane that runs on (a tui
   *  session). The brain holds the chat again, as after `/resume`, and `follow` reads the turn for it.
   *  Undefined when the pane is gone or the chat's session is another one now. A brain a message made
   *  alive first is the same pane, by name: it is taken, unless a turn of its own runs in it already. */
  async adoptTurn(key: string, session: string, since: number, inTime: () => boolean = () => true): Promise<Brain | undefined> {
    const name = this.h.profileName(key), row = this.h.map.getActive(key);
    if (!name || !row || row.id !== session) return undefined;
    const held = this.brains.get(key);
    if (held?.alive && this.h.running.has(key)) return undefined;
    let b: Brain;
    if (held?.alive) b = held;
    else {
      const prepared = await this.h.prepareBrain?.(key, name, row);
      const again = this.brains.get(key);
      b = again?.alive ? again : this.h.makeBrain(key, name, row, prepared);
    }
    if (!b.adopt || !b.follow || !(await b.adopt(since).catch(() => false))) return undefined; // never started: nothing to end
    // Too late (restoreTurns gave the chat the cut line): never in place of a brain made since.
    if (!inTime()) return undefined;
    this.brains.set(key, b);
    this.parked.delete(key);
    return b;
  }
}
