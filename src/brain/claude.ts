import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Profile } from '../instance/config/schema.js';
import type { BrainEvent, SelfPermission, SelfWork } from '../core/types.js';
import { claudeArgv, childEnv, versionAtLeast, CLAUDE_ENV, MIN_CLAUDE_VERSION } from './argv.js';
import { BrainExited, PermissionBook, WORK_OPEN, blockedConnectorNames, blockedShort, deniedConnectorCount, exitReason, jsonLine, permissionPreview, stopChild, wireChild, type Brain, type BrainOptions, type BrainSession, type PermissionAnswer, type TurnFlags, CHILD_GROUP, signalGroup } from './brain.js';
import { LOST_SESSION_LINE, placeTranscript } from './transcripts.js';
import { apiErrorReason, apiErrorText } from './api-error.js';
import { backgroundOfRows, TEAMMATE_MAX_MS } from './tui.js';
import { isLimitText } from '../core/deliver/text.js';
import { claudeUsageWindow, withWindow, type PlanUsage } from '../core/limits.js';
import { mcpLaunch } from '../capabilities/compile.js';

export { BrainExited, exitReason, type BrainOptions } from './brain.js';

/** How long after the spawn the connectors Claude Code named as blocked are counted (checkBlocked). */
export const BLOCKED_CHECK_MS = 30_000;

/** How long after a background task's end the CLI may still be about to start a turn on it. */
const WAKE_MS = 3000;
/** What the agent hears when a request comes and nothing can decide it (ClaudeBrain.unread). */
const NO_READER = 'Refused: this session has no chat turn that could ask for it now.';

type Line = Record<string, any>;

/** One long-lived `claude -p --input-format stream-json` child for one session key. */
export class ClaudeBrain extends EventEmitter implements Brain {
  /** Background tasks open in the child (a shell command, a subagent), by tool_use id, and when. */
  private tasks = new Map<string, number>();
  /** One was open for longer than openTaskCount counts it: nobody can say it ended, while the child lives. */
  private agedTask = false;
  private calls = new Map<string, 'bash' | 'agent'>();
  /** Tasks a call blocks on (task_started with is_backgrounded false: a shell call that runs for some
   *  seconds), task id to tool_use id. Their end is that call's own result, not an input of the turn. */
  private foreground = new Map<string, string>();
  /** Tool calls the model made that have no result yet, by tool_use id: the stall clock does not count
   *  the time one is open as quiet (openToolCount). */
  private openTools = new Set<string>();
  /** A turn typed here has no result yet; when the CLI last began to work with none (busyAlone), and when a
   *  background task last ended (it may start a turn of its own on that). */
  private typed = false;
  private selfAt?: number;
  private taskEndAt = 0;
  /** What a turn of the CLI's own is tied to (selfWork): a background task ended since the last turn's end; a
   *  turn another profile asked for ran in this child, so some of its work can be that one's. */
  private woken = false;
  private peer = false;
  /** Counts them, for the caps of one turn (SelfPermission.turn). */
  private selfTurn = 0;
  /** Both as each request came: a chat turn's reader may hand it on later (unread). */
  private cameIn = new WeakMap<Line, Pick<SelfPermission, 'turn' | 'work'>>();
  private child?: ChildProcessWithoutNullStreams;
  private lines = new EventEmitter();
  private exited = false;
  /** Tail of the child's stderr, plus a spawn error when there was one. Reported only if the
   *  child dies without producing a result. */
  private failure = '';
  private permissions: PermissionBook;
  /** Each pending request's tool input, sent back with an allow. */
  private requested = new Map<string, unknown>();
  /** One line for the chat before the first turn's answer, when the launch had to say something (a lost conversation). */
  private notice: string | null = null;
  lastUsedAt = Date.now();
  lastOutputAt?: number;
  version = '';
  /** Claude Code accepts the id Angelia mints, so the backend id is the session id. */
  backendSessionId?: string;
  /** connectors: all: how many connectors this launch drops by address, and the ones Claude Code's
   *  stderr named as blocked (blockedShort, checked once, BLOCKED_CHECK_MS after the spawn). */
  private deniedConnectors = 0;
  private blocked: string[] = [];
  private blockedTimer?: NodeJS.Timeout;
  private stopChecksFile?: string;
  private printSettingsFile?: string;
  private readonly retracted = new WeakSet<Line>();

  constructor(
    readonly profile: Profile,
    readonly session: BrainSession,
    private readonly opts: BrainOptions = {},
  ) {
    super();
    this.permissions = new PermissionBook(opts.permissionTimeoutMs ?? 10 * 60_000, (id) => { if (this.answerPermission(id, false)) this.emit('permission-timeout', id); });
  }

  get alive(): boolean {
    return !!this.child && !this.exited;
  }

  /** Spawn the child. The CLI emits its `system/init` line only after the first user message,
   *  so billing and version checks happen inside the first turn. */
  start(): void {
    let session = this.session;
    if (session.started && this.opts.projectsDir) {
      const placed = placeTranscript(this.profile.cwd, session.id, this.opts.projectsDir);
      if (placed.status === 'copied') this.emit('log', `transcript ${session.id.slice(0, 8)} copied from ${placed.from} for ${this.profile.cwd}`);
      if (placed.status === 'missing') {
        // See TuiBrain.ensure: a resume of a conversation that is gone fails every turn; a fresh
        // start under the same id answers, and the chat is told once.
        this.emit('log', `transcript ${session.id.slice(0, 8)} not found under ${this.opts.projectsDir}; starting fresh in ${this.profile.cwd}`);
        this.notice = LOST_SESSION_LINE;
        session = { ...session, started: false };
      }
    }
    let stopChecksFile: string | undefined;
    // Only in the state folder: a shared temp folder is one an agent can write, and the stop hook runs
    // the scripts this file names. No state folder, no stop checks.
    if (this.opts.stopChecks?.length && !this.opts.stateDir) this.emit('log', 'plugin stop checks skipped: no state folder');
    if (this.opts.stopChecks?.length && this.opts.stateDir) {
      stopChecksFile = join(this.opts.stateDir, 'compiled', `stop-checks-${session.id}.json`);
      mkdirSync(dirname(stopChecksFile), { recursive: true, mode: 0o700 });
      writeFileSync(stopChecksFile, JSON.stringify(this.opts.stopChecks), { mode: 0o600 });
      this.stopChecksFile = stopChecksFile;
    }
    const printSettingsFile = this.opts.mcpSettingsFile
      ? `${this.opts.mcpSettingsFile.replace(/\.json$/, '')}.${session.id.slice(0, 8)}.${randomBytes(4).toString('hex')}.print.json`
      : undefined;
    this.printSettingsFile = printSettingsFile;
    const extra = this.opts.deny?.length || this.opts.extraArgs?.length || this.opts.extraSettings || stopChecksFile || printSettingsFile
      ? {
          ...(this.opts.deny?.length ? { deny: this.opts.deny } : {}),
          ...(this.opts.extraArgs?.length ? { extraArgs: this.opts.extraArgs } : {}),
          ...(this.opts.extraSettings ? { extraSettings: this.opts.extraSettings } : {}),
          ...(stopChecksFile ? { stopChecksFile } : {}),
          ...(printSettingsFile ? { printSettingsFile } : {}),
        }
      : undefined;
    let bin: string;
    let args: string[];
    try {
      [bin, ...args] = claudeArgv(this.profile, session, this.opts.bin ?? 'claude', this.opts.system, this.opts.mcp, this.opts.mcpSettingsFile, extra);
    } catch (e) {
      this.cleanupStopFiles();
      throw e;
    }
    this.deniedConnectors = deniedConnectorCount((this.opts.mcp ?? mcpLaunch(this.profile.cwd)).settings);
    const child = spawn(bin, args, { cwd: this.profile.cwd, env: { ...childEnv(this.opts.env), ...CLAUDE_ENV }, stdio: ['pipe', 'pipe', 'pipe'], ...CHILD_GROUP });
    this.child = child;
    const done = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.exited) return;
      this.exited = true;
      clearTimeout(this.blockedTimer); // a child gone before the check says nothing about its connectors
      this.cleanupStopFiles();
      this.permissions.clear();
      this.tasks.clear(); // the child's tasks go with it
      this.agedTask = false;
      this.foreground.clear();
      this.openTools.clear();
      this.lines.emit('exit', { code, signal });
      this.emit('exit', { code, signal });
    };
    wireChild(child, {
      exit: done,
      failure: (t) => { this.failure = t; },
      line: (obj: Line) => {
        this.lastOutputAt = Date.now();
        this.noteTasks(obj);
        this.noteSelfTurn(obj);
        this.noteUsage(obj);
        if (this.opts.onStreamRow?.(obj)?.retract) this.retracted.add(obj);
        if (obj.type === 'control_request') this.cameIn.set(obj, { turn: this.selfTurn, work: this.selfWork() });
        if (!this.lines.emit('line', obj)) this.unread(obj);
      },
      benign: (line) => { this.blocked.push(...blockedConnectorNames(line)); },
    });
    // Claude Code does not wait for the account's connector list before the first turn (docs/reference.md,
    // "The first turn of a new session"), so its warning may come after that turn's result: the count
    // is read once, well after both tries of that request (5 s each) are over.
    if (this.deniedConnectors) { this.blockedTimer = setTimeout(() => this.checkBlocked(), this.opts.blockedCheckMs ?? BLOCKED_CHECK_MS); this.blockedTimer.unref(); }
    // Without this handshake the CLI never sends can_use_tool over stdio: it silently denies the tool
    // and the model tends to invent a result. Verified against claude 2.1.272.
    this.send({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize', hooks: {} } });
  }

  /** The plan's usage, from Claude Code's rate_limit_event lines (limits.ts, claudeUsageWindow). */
  usage?: PlanUsage;
  private noteUsage(l: Line): void {
    const w = claudeUsageWindow(l);
    if (w) this.usage = withWindow(this.usage, w);
  }

  /** What a line of the stream says of background work: a start in a call's result (the transcript's
   *  shape, backgroundOfRows, with `tool_use_result` for `toolUseResult`) or in `task_started`, an end
   *  in `task_notification`. */
  private noteTasks(l: Line): void {
    this.noteTools(l);
    const task = l.type === 'system' ? String(l.task_id ?? l.tool_use_id) : '';
    if (l.subtype === 'task_updated' && l.patch?.is_backgrounded === true && this.foreground.has(task)) {
      // Moved to the background: from now on it is a background task, and its end counts.
      this.tasks.set(this.foreground.get(task)!, Date.now());
      this.foreground.delete(task);
    } else if (l.type === 'system' && typeof l.tool_use_id === 'string') {
      if (l.subtype === 'task_started' && l.is_backgrounded === true) this.tasks.set(l.tool_use_id, Date.now());
      else if (l.subtype === 'task_started' && l.is_backgrounded === false) this.foreground.set(task, l.tool_use_id);
      else if (l.subtype === 'task_notification') {
        // A foreground call's end comes back as its result in this turn: no new input (no CLI turn of
        // its own). One not known as foreground, or that a row showed going to the background, counts.
        const fg = this.foreground.delete(task) && !this.tasks.has(l.tool_use_id);
        this.tasks.delete(l.tool_use_id);
        if (!fg) { this.taskEndAt = Date.now(); this.woken = true; this.emit('task-ended', l.tool_use_id); }
      }
    } else if (l.type === 'assistant' || l.type === 'user') {
      const { starts, ends } = backgroundOfRows([{ ...l, toolUseResult: l.toolUseResult ?? l.tool_use_result }], this.calls);
      for (const s of starts) {
        this.tasks.set(s.id, Date.now());
        // A tool result showed it going to the background: no longer foreground, so its end counts (review L1).
        for (const [task, id] of this.foreground) if (id === s.id) this.foreground.delete(task);
      }
      for (const id of ends) this.tasks.delete(id);
    }
  }

  /** A tool call starts with a tool_use block of an assistant row and ends with its tool_result in a
   *  user row; a turn's result ends any still open (a cut call has no result). */
  private noteTools(l: Line): void {
    if (l.type === 'result') { this.openTools.clear(); return; }
    if (l.type !== 'assistant' && l.type !== 'user') return;
    const blocks: unknown = l.message?.content;
    if (!Array.isArray(blocks)) return;
    for (const b of blocks as Line[]) {
      if (l.type === 'assistant' && b?.type === 'tool_use' && typeof b.id === 'string') this.openTools.add(b.id);
      else if (l.type === 'user' && b?.type === 'tool_result' && typeof b.tool_use_id === 'string') this.openTools.delete(b.tool_use_id);
    }
  }

  /** The rows of a turn with no message of ours before it are the CLI's own turn, until its result. */
  private noteSelfTurn(l: Line): void {
    // A subagent's rows are its own work in the background, not a turn of the session.
    if (typeof l.parent_tool_use_id === 'string') return;
    // `woken` goes at a typed turn's end too: a task's end that turn did not take may still wake the CLI after it,
    // and nothing in the stream tells that from a turn nothing explains. Then the chat is asked, the safe side.
    if (l.type === 'result') { if (!this.typed) this.selfTurn++; this.woken = false; this.typed = false; this.selfAt = undefined; }
    else if (!this.typed && (l.type === 'assistant' || l.type === 'user' || l.type === 'control_request' || (l.type === 'system' && l.subtype === 'init'))) this.selfAt = Date.now();
  }

  busyAlone(): boolean {
    return this.alive && !this.typed && (this.selfAt !== undefined || Date.now() - this.taskEndAt < WAKE_MS);
  }

  /** A line no turn reads: the CLI works by itself (a background task woke it, or a subagent goes on). Only a
   *  permission request matters then, since the CLI waits for its answer. It goes the way of one between the
   *  turns of a tmux session (SelfPermission). With nobody to decide it (a job's session), it is refused. */
  private unread(l: Line): void {
    if (l.type !== 'control_request' || l.request?.subtype !== 'can_use_tool') return;
    const e = this.permissionOf(l);
    if (this.emit('self-permission', { ...e, ...this.cameIn.get(l)! } satisfies SelfPermission)) return;
    this.answerPermission(e.id, false, { message: NO_READER });
    this.emit('log', `permission between turns denied tool=${e.tool}: nobody reads this session's requests now`);
  }

  /** Nobody else can type into this child, so its own turns come from work of its turns. `none` when no
   *  background work explains one (a prompt it scheduled): the chat is asked, whatever the levels say. */
  private selfWork(): SelfWork {
    return this.peer ? 'peer' : this.woken || this.tasks.size > 0 || this.agedTask ? 'chat' : 'none';
  }

  /** The request in a can_use_tool row, noted as pending (its answer, its time limit). */
  private permissionOf(l: Line): Extract<BrainEvent, { kind: 'permission' }> {
    const id = String(l.request_id);
    this.permissions.add(id);
    // Copied once: a plugin's row hook holds the row, and an allow runs this very object.
    const tool = String(l.request.tool_name ?? '?'), input: unknown = structuredClone(l.request.input);
    this.requested.set(id, input);
    return { kind: 'permission', id, tool, ...permissionPreview(input), request: { tool, input }, input };
  }

  openToolCount(): number { return this.openTools.size; }

  openTaskCount(): number {
    for (const [id, at] of this.tasks) if (Date.now() - at >= TEAMMATE_MAX_MS) { this.tasks.delete(id); this.agedTask = true; }
    return this.tasks.size;
  }

  async grantBlock(): Promise<string | undefined> { return this.openTaskCount() > 0 || this.agedTask || this.busyAlone() ? WORK_OPEN : undefined; }

  /** Once per start, while the child runs: a start that named fewer connectors as blocked than it
   *  drops says so in the log and as `connectors-short`, with the names it blocked. */
  private checkBlocked(): void {
    if (this.exited) return;
    const blocked = [...new Set(this.blocked)];
    const short = blockedShort(this.deniedConnectors, blocked);
    if (!short) return;
    this.emit('log', `warning: ${short}`);
    this.emit('connectors-short', short, blocked);
  }

  /** Returns an error string when the init line proves the child unusable. */
  private checkInit(init: Line): string | null {
    if (init.apiKeySource && init.apiKeySource !== 'none') return `billing: claude is using ${init.apiKeySource}, not the subscription`;
    this.version = String(init.claude_code_version ?? '0');
    if (!versionAtLeast(this.version, MIN_CLAUDE_VERSION)) return `version: claude ${this.version} < ${MIN_CLAUDE_VERSION}`;
    return null;
  }

  private send(obj: unknown): void {
    this.child?.stdin.write(jsonLine(obj));
  }

  /**
   * Run one turn. Yields progress (only for a text block that a later block follows),
   * permission requests, and exactly one result.
   */
  async *turn(text: string, flags: TurnFlags = {}): AsyncGenerator<BrainEvent> {
    if (!this.alive) throw new BrainExited('brain not running');
    this.lastUsedAt = Date.now();
    const queue: Line[] = [];
    let wake: (() => void) | null = null;
    const push = (l: Line) => { queue.push(l); wake?.(); };
    const onExit = () => push({ type: '__exit' });
    this.lines.on('line', push);
    this.lines.on('exit', onExit);
    this.typed = true;
    this.selfAt = undefined;
    if (flags.peer) this.peer = true;
    this.send({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
    let pendingText: string | null = null;
    // The text of an API error row (api-error.ts): a result that only repeats it is no answer.
    let failed: string | null = null;
    let over = false; // its result came: what is read after it is not of this turn
    try {
      if (this.notice) { yield { kind: 'notice', text: this.notice }; this.notice = null; }
      while (true) {
        if (!queue.length) await new Promise<void>((r) => (wake = r));
        wake = null;
        const l = queue.shift()!;
        if (l.type === '__exit') { yield { kind: 'result', text: '', isError: true, reason: exitReason(this.failure) }; return; }
        if (l.type === 'control_response') continue; // answer to our initialize
        if (l.type === 'system' && l.subtype === 'init') {
          if (typeof l.session_id === 'string') this.backendSessionId = l.session_id;
          const problem = this.checkInit(l);
          if (problem) { this.kill(); yield { kind: 'result', text: '', isError: true, reason: problem }; return; }
          continue;
        }
        if (this.retracted.has(l)) { pendingText = null; continue; }
        if (l.type === 'assistant' && apiErrorText(l) !== null) {
          if (pendingText) { yield { kind: 'progress', text: pendingText }; pendingText = null; }
          failed = apiErrorText(l);
        } else if (l.type === 'assistant') {
          failed = null;
          const blocks: Line[] = l.message?.content ?? [];
          for (const b of blocks) {
            if (b.type === 'text' && String(b.text ?? '').trim()) {
              if (pendingText) yield { kind: 'progress', text: pendingText };
              pendingText = String(b.text).trim();
            } else if (b.type === 'tool_use') {
              if (pendingText) { yield { kind: 'progress', text: pendingText }; pendingText = null; }
            }
          }
        } else if (l.type === 'control_request' && l.request?.subtype === 'can_use_tool') {
          yield this.permissionOf(l);
        } else if (l.type === 'result') {
          over = true;
          this.lastUsedAt = Date.now();
          const text = String(l.result ?? '').trim();
          // An error result with words is the API's failure, said as the answer; a usage limit keeps its own path.
          if (text && !isLimitText(text) && (l.is_error || text === failed)) { yield { kind: 'result', text, isError: true, reason: apiErrorReason(text) }; return; }
          yield { kind: 'result', text, isError: !!l.is_error };
          return;
        }
      }
    } finally {
      this.lines.off('line', push);
      this.lines.off('exit', onExit);
      // Came after this turn's result, before its reader went: the CLI is in a turn of its own already.
      if (over && this.alive) for (const l of queue) this.unread(l);
    }
  }

  answerPermission(id: string, allow: boolean, how: PermissionAnswer = {}): boolean {
    const full = this.permissions.take(id);
    if (!full) return false;
    id = full;
    // The CLI runs the tool with updatedInput: an allow sends the request's own input back unchanged.
    const asked = this.requested.get(id) ?? {};
    this.requested.delete(id);
    this.send({
      type: 'control_response',
      response: { subtype: 'success', request_id: id, response: allow ? { behavior: 'allow', updatedInput: how.input ?? asked } : { behavior: 'deny', message: how.message ?? 'Denied from chat' } },
    });
    return true;
  }

  get pendingPermissionCount(): number { return this.permissions.size; }

  hasPendingPermission(id: string): boolean { return this.permissions.has(id); }
  diedAsking(id: string): boolean { return this.exited && this.requested.has(id); }

  private cleanupStopFiles(): void {
    if (this.stopChecksFile) { rmSync(this.stopChecksFile, { force: true }); this.stopChecksFile = undefined; }
    if (this.printSettingsFile) { rmSync(this.printSettingsFile, { force: true }); this.printSettingsFile = undefined; }
  }

  /** Graceful stop: close stdin, then SIGTERM, then SIGKILL. */
  async stop(graceMs = 5000): Promise<void> {
    if (this.child && !this.exited) await stopChild(this.child, this.lines, () => this.exited, graceMs);
    this.cleanupStopFiles();
  }

  kill(): void { if (this.child && !this.exited) signalGroup(this.child, 'SIGKILL'); this.cleanupStopFiles(); }

}
