import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { ChatEvent, ChatListener } from '../core/events.js';
import type {
  AfterTurnContext,
  BeforeTurnContext,
  BeforeTurnResult,
  BrainCustomizeContext,
  BrainCustomization,
  BrainEventContext,
  BrainHook,
  BrainLaunchContext,
  BrainLaunchPatch,
  ChatCommandContext,
  ChatStatusContext,
  DaemonRuntime,
  NotifyContext,
  PluginApiRoute,
  PluginChatCommand,
  PluginCliCommand,
  PluginProfileSubcommand,
  PluginStatus,
  PluginSendOptions,
  ReplyContext,
  ReplyHandler,
  ResolvedRoute,
  ResolvedStopCheck,
  SessionResetContext,
  SharedRuntime,
  StopCheckSpec,
  StreamRowContext,
  StreamRowResult,
  TokenPrincipal,
  TokenVerifier,
  TurnHook,
  VirtualPlatform,
} from './types.js';
import type { AnswerTaken, Sender } from '../core/orchestrator.js';
import type { BrainEvent } from '../core/types.js';
import type { Config, Route } from '../instance/config/schema.js';
import { isInside } from '../core/paths.js';
import { redactLog } from '../daemon/redact.js';
import { COMMANDS as CHAT_COMMANDS } from '../core/commands.js';
import { COMMANDS } from '../cli/cli-args.js';
import { routeFor } from '../daemon/api/routes.js';
import { PluginReplies, type FoundReply } from './replies.js';
import { effectivePluginConfig, pluginScopedToRoute } from './config.js';

const PLATFORM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const COMMAND_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FEATURE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// Built-in platforms and the key prefixes core uses for its own chats and callers.
const RESERVED_PLATFORMS = new Set(['whatsapp', 'telegram', 'app', 'peer', 'local', 'profile', 'plugin', 'angelia']);
const RESERVED_TOKENS = new Set(['none', 'owner', 'any', 'chat', 'peer']);
const RESERVED_CHAT_COMMANDS = new Set([...CHAT_COMMANDS.map((c) => c.command), 'thinking', 'reasoning', 'compact', 'clear']);

export const CHAT_COMMAND_MAX_TIMEOUT_MS = 30_000;
export const TURN_HOOK_MAX_TIMEOUT_MS = 30_000;
export const REPLY_HANDLER_MAX_TIMEOUT_MS = 30_000;
/** Reply handler calls of one plugin at work in one chat at once. */
export const REPLY_RUNS_MAX = 3;
const CHAT_CMD_FAILED = Symbol('chatCommandFailed');
const REPLY_FAILED = Symbol('replyFailed');

/** An event as the hooks get it, one copy for all: a permission request without `input` (a plugin asks for it: DaemonRuntime.permission),
 *  and with a copy of `request`, as the levels read the original and an allow may run it. */
function hookEvent(e: BrainEvent): BrainEvent {
  if (e.kind !== 'permission') return e;
  const { input: _whole, ...shown } = e;
  return structuredClone(shown);
}

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactLog(raw).replace(/[\r\n]+/g, ' ').trim().slice(0, 240) || 'unknown error';
}

/** Match Claude Code's `Stop hook feedback:` user row containing `marker`. */
export function matchesStopFeedback(row: unknown, marker: string): boolean {
  const r = row as { type?: string; message?: { content?: unknown } } | null;
  if (r?.type !== 'user') return false;
  const c = r.message?.content;
  const text = typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c.map((b: { type?: string; text?: unknown }) => (b?.type === 'text' ? String(b.text ?? '') : '')).join('\n')
      : '';
  return text.trimStart().startsWith('Stop hook feedback:') && text.includes(marker);
}

/** Limits on any awaited plugin callback: a promise that never settles disables that plugin. */
export interface PluginTimeouts {
  /** import + register, onStart, config checkers (ms). */
  startMs: number;
  /** turn, brain, notify and token hooks (ms). */
  hookMs: number;
}
export const DEFAULT_PLUGIN_TIMEOUTS: PluginTimeouts = { startMs: 10_000, hookMs: 5_000 };

export interface PluginRegistryOptions {
  timeouts?: Partial<PluginTimeouts>;
  /** File that remembers which error each plugin was last alerted for, so a restart does not alert again. */
  alertStateFile?: string;
}

/** A plugin callback ran past its time limit. */
export class PluginTimeoutError extends Error {}

/** Hook timeouts in a row that disable a plugin; one slow call alone only returns the fallback. */
export const PLUGIN_TIMEOUT_STRIKES = 3;

/** Race `p` against `ms`; rejects with a timeout error naming `what`. The timer never holds the process. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PluginTimeoutError(`${what} did not finish within ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, limit]).finally(() => { if (timer) clearTimeout(timer); });
}

interface PluginRecord {
  id: string;
  version?: string;
  apiVersion?: number;
  dir?: string;
  state: 'loaded' | 'disabled' | 'failed';
  error?: string;
  failedAt?: string;
  features: string[];
  platforms: string[];
}

interface Tagged<T> {
  pluginId: string;
  value: T;
}

export interface ApiRouteEntry {
  pluginId: string;
  route: PluginApiRoute;
}

export interface TokenVerifierEntry {
  pluginId: string;
  kind: string;
  verifier: TokenVerifier;
}

export interface ProfileSubcommandEntry {
  pluginId: string;
  command: PluginProfileSubcommand;
}

export interface ChatCommandMatch {
  pluginId: string;
  command: PluginChatCommand;
  args: string;
}

/** `passed`: the plugin did not take it, a message like any other. `failed`: the handler threw or ran past
 *  its time, so nobody knows what became of the answer. `not-run`: no handler was asked. */
export type ReplyOutcome = 'handled' | 'passed' | 'failed' | 'not-run';

/** `live` false: the id was dropped, or the plugin is disabled or off for the chat's route. */
export interface ReplyMatch extends FoundReply { handler: ReplyHandler }

/**
 * Runtime registry of loaded plugins with per-plugin fault isolation. Every callback invocation
 * passes through `runSync` / `runAsync`; on throw, only that plugin is disabled, logged once,
 * surfaced in status/check-config, and alerted once to an owner chat.
 */
export class PluginRegistry {
  private readonly records = new Map<string, PluginRecord>();
  private readonly platforms: Tagged<VirtualPlatform>[] = [];
  private readonly routes: ApiRouteEntry[] = [];
  private readonly features: Tagged<string>[] = [];
  private readonly verifiers: TokenVerifierEntry[] = [];
  private readonly eventListeners: Tagged<ChatListener>[] = [];
  private readonly cliCommandsList: Tagged<PluginCliCommand>[] = [];
  private readonly profileSubs: ProfileSubcommandEntry[] = [];
  private readonly chatCommandsList: Tagged<PluginChatCommand>[] = [];
  private readonly chatStatusHooks: Tagged<(ctx: ChatStatusContext) => string | string[] | undefined>[] = [];
  private readonly startHooks: Tagged<(runtime: DaemonRuntime) => void | Promise<void>>[] = [];
  private readonly stopHooks: Tagged<() => void | Promise<void>>[] = [];
  private readonly replyHandlers = new Map<string, ReplyHandler>();
  private readonly replies = new PluginReplies();
  /** Reply handler calls that have not ended, by plugin and chat. */
  private readonly replyRuns = new Map<string, number>();
  private readonly statusProviders: Tagged<() => unknown>[] = [];
  private readonly configCheckers: Tagged<(cfg: Config, stateDir: string) => string[] | Promise<string[]>>[] = [];
  private readonly turnHooks: Tagged<TurnHook>[] = [];
  private readonly brainHooks: Tagged<BrainHook>[] = [];
  private readonly stopChecks: Tagged<{ spec: StopCheckSpec; realScript: string; sha256: string; dir: string }>[] = [];
  /** Timeouts in a row per `id:phase`, and when the last one was counted. */
  private readonly timeoutStrikes = new Map<string, { n: number; at: number }>();
  private readonly stoppedOnFail = new Set<string>();
  /** startAll ran: before it, a plugin that fails (in register, say) had no onStart, so it gets no onStop. */
  private startedAll = false;
  private readonly alerted = new Set<string>();
  private ownerAlert?: (id: string, error: string) => void | Promise<void>;
  readonly timeouts: PluginTimeouts;
  private readonly alertStateFile?: string;

  constructor(private readonly log: (line: string) => void = () => {}, opts: PluginRegistryOptions = {}) {
    this.timeouts = { ...DEFAULT_PLUGIN_TIMEOUTS, ...opts.timeouts };
    this.alertStateFile = opts.alertStateFile;
  }

  private readAlertState(): Record<string, string> {
    if (!this.alertStateFile) return {};
    try {
      const v = JSON.parse(readFileSync(this.alertStateFile, 'utf8')) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, string> : {};
    } catch { return {}; }
  }

  private writeAlertState(state: Record<string, string>): void {
    if (!this.alertStateFile) return;
    try {
      mkdirSync(dirname(this.alertStateFile), { recursive: true, mode: 0o700 });
      writeFileSync(`${this.alertStateFile}.tmp`, JSON.stringify(state) + '\n', { mode: 0o600 });
      renameSync(`${this.alertStateFile}.tmp`, this.alertStateFile);
    } catch (e) { this.log(`plugin alert state not saved: ${errorText(e)}`); }
  }

  /** Wire owner alerting (daemon mode). Flushes any un-alerted startup failures once. A plugin that
   *  loaded cleanly is forgotten from the alert state, so a new failure later alerts again. */
  setOwnerAlert(fn: (id: string, error: string) => void | Promise<void>): void {
    this.ownerAlert = fn;
    const state = this.readAlertState();
    let changed = false;
    for (const rec of this.records.values()) {
      if (rec.state === 'loaded' && Object.hasOwn(state, rec.id)) { delete state[rec.id]; changed = true; }
    }
    if (changed) this.writeAlertState(state);
    for (const rec of this.records.values()) {
      if (rec.state === 'failed') this.sendAlert(rec);
    }
  }

  private sendAlert(rec: PluginRecord): void {
    if (!this.ownerAlert || !rec.error || this.alerted.has(rec.id)) return;
    this.alerted.add(rec.id);
    // Once per distinct error across restarts: a plugin that stays broken alerts once, not every start.
    const state = this.readAlertState();
    if (state[rec.id] === rec.error) return;
    state[rec.id] = rec.error;
    this.writeAlertState(state);
    try {
      const p = this.ownerAlert(rec.id, rec.error);
      void Promise.resolve(p).catch((e) => this.log(`plugin alert failed (${rec.id}): ${errorText(e)}`));
    } catch (e) {
      this.log(`plugin alert failed (${rec.id}): ${errorText(e)}`);
    }
  }

  initPlugin(meta: { id: string; version?: string; apiVersion?: number; dir?: string }): void {
    this.records.set(meta.id, {
      id: meta.id,
      version: meta.version,
      apiVersion: meta.apiVersion,
      dir: meta.dir,
      state: 'loaded',
      features: [],
      platforms: [],
    });
  }

  isActive(id: string): boolean {
    return this.records.get(id)?.state === 'loaded';
  }

  /** Disable `id` after an initialization or runtime fault; logs once and schedules one owner alert. */
  fail(id: string, phase: string, err: unknown, opts: { alert?: boolean } = {}): string {
    const msg = errorText(err);
    const existing = this.records.get(id);
    const rec: PluginRecord = existing ?? { id, state: 'failed', features: [], platforms: [] };
    if (rec.state !== 'failed') {
      if (rec.state === 'loaded') this.stopFailed(id);
      rec.state = 'failed';
      rec.error = msg;
      rec.failedAt = new Date().toISOString();
      this.records.set(id, rec);
      this.log(`plugin ${id} disabled (${phase}): ${msg}`);
    } else if (!rec.error) {
      rec.error = msg;
      rec.failedAt = new Date().toISOString();
      this.records.set(id, rec);
      this.log(`plugin ${id} disabled (${phase}): ${msg}`);
    }
    if (opts.alert !== false) this.sendAlert(rec);
    return msg;
  }

  /** A plugin that failed while loaded gets its own `onStop` once, so its timers and sockets end. Only
   *  after startAll: a plugin that fails during register (or before the start) never had its onStart. */
  private stopFailed(id: string): void {
    if (!this.startedAll || this.stoppedOnFail.has(id)) return;
    this.stoppedOnFail.add(id);
    for (const h of this.stopHooks) {
      if (h.pluginId !== id) continue;
      void withTimeout(Promise.resolve().then(() => h.value()), this.timeouts.hookMs, `plugin ${id} onStop`)
        .catch((e) => this.log(`plugin ${id} onStop error: ${errorText(e)}`));
    }
  }

  runSync<T>(id: string, phase: string, fn: () => T, fallback: T): T {
    if (!this.isActive(id)) return fallback;
    try {
      return fn();
    } catch (e) {
      this.fail(id, phase, e);
      return fallback;
    }
  }

  /** Awaited plugin callback with a time limit (`hookMs` unless given): a throw or a rejection
   *  disables only that plugin and returns `fallback`; a timeout does so after `strikes` in a row
   *  (one-shot start callbacks pass 1; Infinity: never). */
  async runAsync<T>(id: string, phase: string, fn: () => T | Promise<T>, fallback: T, timeoutMs = this.timeouts.hookMs, strikes = PLUGIN_TIMEOUT_STRIKES): Promise<T> {
    if (!this.isActive(id)) return fallback;
    // Counted per hook: a fast hook of the same plugin does not hide one that always hangs.
    const strikeKey = `${id}:${phase}`;
    const started = performance.now();
    try {
      const out = await withTimeout(Promise.resolve().then(fn), timeoutMs, `plugin ${id} ${phase}`);
      this.timeoutStrikes.delete(strikeKey);
      return out;
    } catch (e) {
      // One slow call (a busy disk, a GC pause) only gives the fallback; several in a row disable it.
      if (e instanceof PluginTimeoutError) {
        const prev = this.timeoutStrikes.get(strikeKey);
        // Calls that ran side by side (one burst of events) are one slow moment: only a call started
        // after the last counted timeout adds a strike.
        if (prev && started < prev.at) return fallback;
        const n = (prev?.n ?? 0) + 1;
        this.timeoutStrikes.set(strikeKey, { n, at: performance.now() });
        if (n < strikes) {
          this.log(`plugin ${id} ${phase}: ${errorText(e)}${strikes === Infinity ? '' : ` (${n} of ${strikes} before it is disabled)`}`);
          return fallback;
        }
      }
      this.fail(id, phase, e);
      return fallback;
    }
  }

  private assertActiveDir(id: string): string {
    const rec = this.records.get(id);
    if (!rec || rec.state !== 'loaded') throw new Error(`plugin ${id} is not active`);
    if (!rec.dir) throw new Error(`plugin ${id} has no directory`);
    return rec.dir;
  }

  // ---- Registrations (called from PluginApi created during loader) ----

  addPlatform(pluginId: string, platform: VirtualPlatform): void {
    const id = platform.id;
    if (!PLATFORM_ID_RE.test(id)) throw new Error(`invalid platform id "${id}"`);
    if (RESERVED_PLATFORMS.has(id)) throw new Error(`platform "${id}" is built-in and cannot be registered by a plugin`);
    if (this.platforms.some((p) => this.isActive(p.pluginId) && p.value.id === id)) {
      throw new Error(`platform "${id}" is already registered by another plugin`);
    }
    this.platforms.push({ pluginId, value: platform });
    this.records.get(pluginId)?.platforms.push(id);
  }

  addApiRoute(pluginId: string, route: PluginApiRoute): void {
    const method = route.method.toUpperCase() as PluginApiRoute['method'];
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) throw new Error(`unsupported HTTP method ${route.method}`);
    if (!route.path.startsWith('/') || /\s/.test(route.path)) throw new Error(`invalid API path "${route.path}"`);
    if (route.path === '/healthz' || route.path === '/openapi.json' || routeFor(method, route.path)) {
      throw new Error(`API route ${method} ${route.path} collides with a built-in route`);
    }
    if (this.routes.some((r) => this.isActive(r.pluginId) && r.route.method === method && r.route.path === route.path)) {
      throw new Error(`API route ${method} ${route.path} is already registered`);
    }
    if (!route.token || /\s/.test(route.token)) throw new Error(`invalid token policy for ${method} ${route.path}`);
    this.routes.push({ pluginId, route: { ...route, method } });
  }

  addHealthFeature(pluginId: string, name: string): void {
    if (!FEATURE_NAME_RE.test(name)) throw new Error(`invalid health feature name "${name}"`);
    this.features.push({ pluginId, value: name });
    this.records.get(pluginId)?.features.push(name);
  }

  addTokenVerifier(pluginId: string, kind: string, verifier: TokenVerifier): void {
    if (!FEATURE_NAME_RE.test(kind) || RESERVED_TOKENS.has(kind)) {
      throw new Error(`token verifier "${kind}" is invalid or reserved`);
    }
    if (this.verifiers.some((v) => this.isActive(v.pluginId) && v.kind === kind)) {
      throw new Error(`token verifier "${kind}" is already registered`);
    }
    this.verifiers.push({ pluginId, kind, verifier });
  }

  addEventListener(pluginId: string, fn: ChatListener): void {
    this.eventListeners.push({ pluginId, value: fn });
  }

  addCliCommand(pluginId: string, command: PluginCliCommand): void {
    if (!COMMAND_NAME_RE.test(command.name)) throw new Error(`invalid CLI command name "${command.name}"`);
    if (Object.hasOwn(COMMANDS, command.name)) {
      throw new Error(`CLI command "${command.name}" collides with a built-in command`);
    }
    if (this.cliCommandsList.some((c) => this.isActive(c.pluginId) && c.value.name === command.name)) {
      throw new Error(`CLI command "${command.name}" is already registered`);
    }
    this.cliCommandsList.push({ pluginId, value: command });
  }

  addProfileSubcommand(pluginId: string, command: PluginProfileSubcommand): void {
    if (!COMMAND_NAME_RE.test(command.name)) throw new Error(`invalid profile subcommand "${command.name}"`);
    if (command.name === 'connect' && !command.match) {
      throw new Error('profile subcommand "connect" is reserved by core');
    }
    if (command.name === 'add' && !command.match) {
      throw new Error('profile subcommand "add" requires a match(argv) predicate');
    }
    if (!command.match && this.profileSubs.some((s) => this.isActive(s.pluginId) && !s.command.match && s.command.name === command.name)) {
      throw new Error(`profile subcommand "${command.name}" is already registered`);
    }
    this.profileSubs.push({ pluginId, command });
  }

  addChatCommand(pluginId: string, command: PluginChatCommand): void {
    const name = command.name.toLowerCase();
    if (!COMMAND_NAME_RE.test(name)) throw new Error(`invalid chat command name "${command.name}"`);
    if (RESERVED_CHAT_COMMANDS.has(name)) {
      throw new Error(`chat command "/${name}" collides with a built-in command`);
    }
    if (this.chatCommandsList.some((c) => this.isActive(c.pluginId) && c.value.name === name)) {
      throw new Error(`chat command "/${name}" is already registered`);
    }
    this.chatCommandsList.push({ pluginId, value: { ...command, name } });
  }

  addChatStatus(pluginId: string, fn: (ctx: ChatStatusContext) => string | string[] | undefined): void {
    this.chatStatusHooks.push({ pluginId, value: fn });
  }

  addReplyHandler(pluginId: string, handler: ReplyHandler): void {
    if (typeof handler?.run !== 'function') throw new Error('a reply handler needs a run(ctx) function');
    if (this.replyHandlers.has(pluginId)) throw new Error('a reply handler is already registered');
    this.replyHandlers.set(pluginId, handler);
  }

  addStartHook(pluginId: string, fn: (runtime: DaemonRuntime) => void | Promise<void>): void {
    this.startHooks.push({ pluginId, value: fn });
  }

  addStopHook(pluginId: string, fn: () => void | Promise<void>): void {
    this.stopHooks.push({ pluginId, value: fn });
  }

  addStatusProvider(pluginId: string, fn: () => unknown): void {
    this.statusProviders.push({ pluginId, value: fn });
  }

  addConfigChecker(pluginId: string, fn: (cfg: Config, stateDir: string) => string[] | Promise<string[]>): void {
    this.configCheckers.push({ pluginId, value: fn });
  }

  addTurnHook(pluginId: string, hook: TurnHook): void {
    this.turnHooks.push({ pluginId, value: hook });
  }

  addBrainHook(pluginId: string, hook: BrainHook): void {
    this.brainHooks.push({ pluginId, value: hook });
  }

  addStopCheck(pluginId: string, spec: StopCheckSpec): void {
    const dir = this.assertActiveDir(pluginId);
    if (!spec.script || !existsSync(spec.script)) {
      throw new Error(`stop check script does not exist: ${String(spec.script)}`);
    }
    const realScript = realpathSync(spec.script);
    if (!isInside(realScript, dir)) {
      throw new Error(`stop check script escapes plugin folder: ${spec.script}`);
    }
    const sha256 = createHash('sha256').update(readFileSync(realScript)).digest('hex');
    this.stopChecks.push({ pluginId, value: { spec, realScript, sha256, dir: realpathSync(dir) } });
  }

  // ---- Lifecycle & inspection ----

  /** The runtime of one plugin: what it sends with `trackReplies` is kept as its own. */
  private runtimeFor(pluginId: string, shared: SharedRuntime): DaemonRuntime {
    const { replyChat, pluginOn, ...own } = shared;
    const send = async (key: string, text: string, opts: PluginSendOptions = {}): Promise<{ ids: string[] } | void> => {
      if (opts.trackReplies !== true) return shared.send(key, text, opts);
      const ids: string[] = [];
      const chat = replyChat(key);
      if (!chat) throw new Error(`trackReplies: no route takes ${key}, so no reply from there would arrive; nothing was sent`);
      if (!this.hookConfig(shared.cfg, chat.route.profile, pluginId, chat.route)) throw new Error(`trackReplies: plugin ${pluginId} is not on for ${key}, so no reply from there would reach it; nothing was sent`);
      const tracked = this.replies.open(pluginId, chat.key);
      // The text is out with its last message. What the send still does after that (the chat's kept answers,
      // which can take minutes) is not waited for, or a reply that comes meanwhile would wait for it too.
      let out = false;
      let allOut!: () => void;
      const whole = new Promise<void>((r) => { allOut = r; });
      try {
        const sending = shared.send(key, text, opts, (s, last) => {
          if (s.id !== undefined) { ids.push(s.id); tracked.add(s.id); }
          if (last) { out = true; allOut(); }
        });
        sending.catch((e: unknown) => { if (out) this.log(`plugin ${pluginId} send: after the text went out: ${errorText(e)}`); });
        await Promise.race([sending, whole]);
      } catch (e) { tracked.done(false); throw e; }
      tracked.done(true);
      return { ids };
    };
    // A request's whole input, an answer in the owner's place and a grant: only where this plugin is on.
    const turn: DaemonRuntime['turn'] = async (key, text, opts) => {
      // Read once: what is checked here is what goes on.
      const { grant, ...rest } = opts ?? {};
      if (grant === undefined) return shared.turn(key, text, rest);
      const { digest, tool } = grant ?? {};
      if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest) || typeof tool !== 'string' || !tool) throw new Error('grant: a request\'s digest and its tool are needed; no turn was started');
      if (!pluginOn(key, pluginId)) throw new Error(`grant: plugin ${pluginId} is not on for ${key}; no turn was started`);
      return shared.turn(key, text, { ...rest, grant: { digest, tool, plugin: pluginId } });
    };
    return {
      ...own, send: send as DaemonRuntime['send'], turn,
      chatInfo: async (key, o) => {
        if (!pluginOn(key, pluginId)) return {};
        const info = await shared.chatInfo(key, { link: o?.link === true });
        return pluginOn(key, pluginId) ? info : {};
      },
      permission: (key, id) => (pluginOn(key, pluginId) ? shared.permission(key, id) : undefined),
      answerPermission: ((key, id, allow, o) => {
        const digest = o?.digest, count = o?.count;
        if (typeof digest !== 'string' || typeof allow !== 'boolean') throw new Error('answerPermission: allow (true or false) and the digest of the request are needed; nothing was answered');
        if (count !== undefined && !(Number.isSafeInteger(count) && count >= 1)) throw new Error('answerPermission: count is how many requests the owner was shown, 1 or more; nothing was answered');
        const r: AnswerTaken = pluginOn(key, pluginId) ? shared.answerPermission(key, id, allow, { digest, ...(count !== undefined ? { count } : {}), plugin: pluginId }) : { ok: false, reason: 'gone' };
        return count === undefined ? r.ok : r;
      }) as DaemonRuntime['answerPermission'],
    };
  }

  async startAll(runtime: SharedRuntime): Promise<void> {
    this.startedAll = true;
    for (const h of this.startHooks) {
      await this.runAsync(h.pluginId, 'onStart', () => h.value(this.runtimeFor(h.pluginId, runtime)), undefined, this.timeouts.startMs, 1);
    }
  }

  async stopAll(timeoutMs = 5000): Promise<void> {
    this.replies.clear();
    for (const h of [...this.stopHooks].reverse()) {
      if (!this.isActive(h.pluginId)) continue;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => h.value()),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref(); }),
        ]);
      } catch (e) {
        this.log(`plugin ${h.pluginId} onStop error: ${errorText(e)}`);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }

  statusList(): PluginStatus[] {
    return [...this.records.values()].map((rec) => {
      let extra: unknown;
      if (rec.state === 'loaded') {
        for (const p of this.statusProviders) {
          if (p.pluginId !== rec.id) continue;
          const got = this.runSync(rec.id, 'statusProvider', () => p.value(), undefined);
          if (got !== undefined) extra = got;
        }
      }
      return {
        id: rec.id,
        ...(rec.version ? { version: rec.version } : {}),
        ...(rec.apiVersion !== undefined ? { apiVersion: rec.apiVersion } : {}),
        state: rec.state,
        ...(rec.error ? { error: rec.error } : {}),
        ...(rec.failedAt ? { failedAt: rec.failedAt } : {}),
        ...(rec.features.length && rec.state === 'loaded' ? { features: [...rec.features] } : {}),
        ...(rec.platforms.length && rec.state === 'loaded' ? { platforms: [...rec.platforms] } : {}),
        // Under `detail`, never spread: a provider must not overwrite id, state or error.
        ...(extra !== undefined ? { detail: extra } : {}),
      };
    });
  }

  async configWarnings(cfg: Config, stateDir: string): Promise<string[]> {
    const out: string[] = [];
    for (const rec of this.records.values()) {
      if (rec.state === 'failed') {
        out.push(`plugins.${rec.id}: failed to load and would be disabled (${rec.error ?? 'unknown error'})`);
      }
    }
    for (const c of this.configCheckers) {
      if (!this.isActive(c.pluginId)) continue;
      const lines = await this.runAsync<string[] | null>(c.pluginId, 'configChecker', () => c.value(cfg, stateDir), null, this.timeouts.startMs, 1);
      if (lines === null) {
        const rec = this.records.get(c.pluginId);
        out.push(`plugins.${c.pluginId}: config check failed (${rec?.error ?? 'error'})`);
      } else {
        for (const l of lines) out.push(`plugins.${c.pluginId}: ${l}`);
      }
    }
    return out;
  }

  // ---- Platform & route dispatch ----

  platformSenders(): Record<string, Sender> {
    const out: Record<string, Sender> = {};
    for (const p of this.platforms) {
      if (!this.isActive(p.pluginId) || !p.value.sender) continue;
      out[p.value.id] = p.value.sender;
    }
    return out;
  }

  /** The plugin platform that owns `key`: only the one whose id is the key's prefix is asked, and its
   *  answer must name that platform and a profile in the table, or the plugin is disabled. */
  resolvePlatform(key: string, cfg: Config): { pluginId: string; platform: VirtualPlatform; route: ResolvedRoute } | undefined {
    for (const p of this.platforms) {
      if (!this.isActive(p.pluginId)) continue;
      const id = p.value.id;
      if (!key.startsWith(`${id}:`)) continue;
      const route = this.runSync(p.pluginId, 'resolveRoute', () => p.value.resolveRoute(key, cfg), undefined);
      if (!route) return undefined;
      if (route.platform !== id) {
        this.fail(p.pluginId, 'resolveRoute', new Error(`platform ${id} resolved ${key} to platform "${String(route.platform)}"`));
        return undefined;
      }
      if (typeof route.profile !== 'string' || !Object.hasOwn(cfg.profiles, route.profile)) {
        this.fail(p.pluginId, 'resolveRoute', new Error(`platform ${id} resolved ${key} to unknown profile "${String(route.profile)}"`));
        return undefined;
      }
      const { plugins: _ignored, ...cleanRoute } = route;
      // As the table's own routes get it from the role (roles.ts): a customer's DM has no owner in it.
      if (cfg.profiles[route.profile]!.role === 'customer') cleanRoute.dm_owner ??= false;
      return { pluginId: p.pluginId, platform: p.value, route: cleanRoute };
    }
    return undefined;
  }

  platformLaunchGuard(key: string, profileName: string, cfg: Config): string | undefined {
    const resolved = this.resolvePlatform(key, cfg);
    if (!resolved?.platform.launchGuard) return undefined;
    return this.runSync(
      resolved.pluginId,
      'launchGuard',
      () => resolved.platform.launchGuard!(key, profileName, cfg),
      undefined,
    );
  }

  async customizeBrain(ctx: BrainCustomizeContext, cfg: Config): Promise<BrainCustomization[]> {
    const out: BrainCustomization[] = [];
    const resolved = this.resolvePlatform(ctx.key, cfg);
    if (resolved?.platform.customizeBrain) {
      const patch = await this.runAsync(
        resolved.pluginId,
        'customizeBrain',
        () => resolved.platform.customizeBrain!(ctx),
        undefined,
      );
      if (patch) out.push(patch);
    }
    return out;
  }

  async onNotify(key: string, text: string, opts: NotifyContext, cfg: Config): Promise<boolean> {
    const resolved = this.resolvePlatform(key, cfg);
    if (resolved?.platform.onNotify) {
      const handled = await this.runAsync(
        resolved.pluginId,
        'onNotify',
        () => resolved.platform.onNotify!(key, text, opts),
        false,
      );
      if (handled) return true;
    }
    return false;
  }

  // ---- HTTP / SSE / OpenAPI ----

  apiRoutes(): ApiRouteEntry[] {
    return this.routes.filter((r) => this.isActive(r.pluginId));
  }

  matchApiRoute(method: string | undefined, path: string): ApiRouteEntry | undefined {
    const upper = (method ?? '').toUpperCase();
    return this.routes.find((r) => this.isActive(r.pluginId) && r.route.method === upper && r.route.path === path);
  }

  healthFeatures(): string[] {
    return [...new Set(this.features.filter((f) => this.isActive(f.pluginId)).map((f) => f.value))];
  }

  async verifyToken(kind: string, token: string, req?: IncomingMessage): Promise<TokenPrincipal | null> {
    return (await this.verifyTokenEntry(kind, token, req))?.principal ?? null;
  }

  /** Only the verifier the client named sees the token. The principal's kind is forced to that kind,
   *  so a verifier can never return `owner` or another core caller. */
  async verifyTokenEntry(
    kind: string,
    token: string,
    req?: IncomingMessage,
  ): Promise<{ pluginId: string; principal: TokenPrincipal; verifier: TokenVerifier } | null> {
    const entry = this.verifiers.find((v) => this.isActive(v.pluginId) && v.kind === kind);
    if (!entry) return null;
    const got = await this.runAsync(entry.pluginId, `verifyToken:${kind}`, () => entry.verifier.verify(token, req), null);
    if (!got || typeof got !== 'object') return null;
    return { pluginId: entry.pluginId, principal: { ...got, kind }, verifier: entry.verifier };
  }

  /** The `/events` filter for a plugin principal, with the hook time limit; false on error or timeout. */
  async filterEvent(entry: { pluginId: string; principal: TokenPrincipal; verifier: TokenVerifier }, e: ChatEvent | Record<string, unknown>): Promise<boolean> {
    const f = entry.verifier.filterEvent;
    if (!f) return false;
    return (await this.runAsync(entry.pluginId, 'filterEvent', () => f.call(entry.verifier, entry.principal, e), false)) === true;
  }

  dispatchChatEvent(e: ChatEvent): void {
    for (const l of this.eventListeners) {
      if (!this.isActive(l.pluginId)) continue;
      this.runSync(l.pluginId, 'onEvent', () => { l.value(e); }, undefined);
    }
  }

  // ---- CLI ----

  cliCommands(): PluginCliCommand[] {
    return this.cliCommandsList.filter((c) => this.isActive(c.pluginId)).map((c) => c.value);
  }

  cliCommand(name: string): Tagged<PluginCliCommand> | undefined {
    return this.cliCommandsList.find((c) => this.isActive(c.pluginId) && c.value.name === name);
  }

  matchProfileSubcommand(argv: string[]): ProfileSubcommandEntry | undefined {
    for (const s of this.profileSubs) {
      if (!this.isActive(s.pluginId) || !s.command.match) continue;
      if (this.runSync(s.pluginId, 'profileSubcommand.match', () => s.command.match!(argv), false)) return s;
    }
    const sub = argv[0];
    if (!sub) return undefined;
    return this.profileSubs.find((s) => this.isActive(s.pluginId) && !s.command.match && s.command.name === sub);
  }

  // ---- Chat commands & status ----

  chatCommands(cfg?: Config, profileName?: string, route?: Pick<Route, 'plugins'>): PluginChatCommand[] {
    return this.chatCommandsList
      .filter((c) => this.isActive(c.pluginId) && (!cfg || !profileName || pluginScopedToRoute(cfg, profileName, c.pluginId, route)))
      .map((c) => c.value);
  }

  matchChatCommand(text: string, cfg?: Config, profileName?: string, route?: Pick<Route, 'plugins'>): ChatCommandMatch | undefined {
    const m = /^\/([a-z0-9][a-z0-9_-]{0,63})(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
    if (!m) return undefined;
    const name = m[1].toLowerCase();
    const entry = this.chatCommandsList.find(
      (c) => this.isActive(c.pluginId) && c.value.name === name && (!cfg || !profileName || pluginScopedToRoute(cfg, profileName, c.pluginId, route)),
    );
    if (!entry) return undefined;
    return { pluginId: entry.pluginId, command: entry.value, args: (m[2] ?? '').trim() };
  }

  async runChatCommand(
    entry: ChatCommandMatch,
    ctx: ChatCommandContext,
  ): Promise<{ ok: true; reply?: string } | { ok: false }> {
    const rawTimeout = entry.command.timeoutMs;
    const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.min(Math.max(rawTimeout, 100), CHAT_COMMAND_MAX_TIMEOUT_MS)
      : this.timeouts.hookMs;
    const out = await this.runAsync<string | void | typeof CHAT_CMD_FAILED>(
      entry.pluginId,
      `chatCommand:${entry.command.name}`,
      () => entry.command.run(ctx),
      CHAT_CMD_FAILED,
      timeoutMs,
    );
    if (out === CHAT_CMD_FAILED) return { ok: false };
    return { ok: true, ...(typeof out === 'string' && out ? { reply: out } : {}) };
  }

  // ---- Replies to a plugin's messages ----

  /** The plugin whose tracked message `id` is in chat `key`, when it has a reply handler. `route`: the one the reply came by. */
  matchReply(key: string, id: string, cfg: Config, route: Pick<Route, 'profile' | 'plugins'>): ReplyMatch | undefined {
    const hit = this.replies.find(key, id);
    const handler = hit && this.replyHandlers.get(hit.pluginId);
    return handler ? { ...hit, handler, live: hit.live && this.isActive(hit.pluginId) && !!this.hookConfig(cfg, route.profile, hit.pluginId, route) } : undefined;
  }

  async runReply(m: ReplyMatch, ctx: ReplyContext): Promise<ReplyOutcome> {
    if (!m.live) return 'not-run';
    // A reply to the first part of a text still going out waits for the rest: only then has the plugin the ids.
    let sent: boolean;
    try { sent = await withTimeout(m.send.over, REPLY_HANDLER_MAX_TIMEOUT_MS, 'the send replied to'); }
    catch { return 'not-run'; }
    // A call that ran past its time still counts until it ends: nothing else bounds how many hang.
    const slot = `${m.pluginId}\n${ctx.key}`, busy = this.replyRuns.get(slot) ?? 0;
    if (!sent || !this.isActive(m.pluginId) || busy >= REPLY_RUNS_MAX) return 'not-run';
    this.replyRuns.set(slot, busy + 1);
    const ended = () => { const n = this.replyRuns.get(slot)! - 1; if (n) this.replyRuns.set(slot, n); else this.replyRuns.delete(slot); };
    const raw = m.handler.timeoutMs;
    const timeoutMs = typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(Math.max(raw, 100), REPLY_HANDLER_MAX_TIMEOUT_MS)
      : this.timeouts.hookMs;
    // A throw past the time is a throw too: nobody waits for it any more, so it is taken here.
    const run = async () => { try { return await m.handler.run(ctx); } catch (e) { this.fail(m.pluginId, 'replyHandler', e); throw e; } finally { ended(); } };
    // Never disabled for its time: how often it is called is up to the people in the chat.
    const out = await this.runAsync<boolean | void | typeof REPLY_FAILED>(m.pluginId, 'replyHandler', run, REPLY_FAILED, timeoutMs, Infinity);
    return out === REPLY_FAILED ? 'failed' : out === true ? 'handled' : 'passed';
  }

  chatStatusLines(cfg: Config, ctx: Omit<ChatStatusContext, 'config'>): string[] {
    const out: string[] = [];
    for (const h of this.chatStatusHooks) {
      if (!this.isActive(h.pluginId)) continue;
      const pluginCfg = this.hookConfig(cfg, ctx.profileName, h.pluginId, ctx.route);
      if (!pluginCfg) continue;
      const res = this.runSync(
        h.pluginId,
        'chatStatus',
        () => h.value({ ...ctx, config: pluginCfg }),
        undefined,
      );
      if (typeof res === 'string') {
        const trimmed = res.trim();
        if (trimmed) out.push(trimmed);
      } else if (Array.isArray(res)) {
        for (const line of res) {
          const trimmed = typeof line === 'string' ? line.trim() : '';
          if (trimmed) out.push(trimmed);
        }
      }
    }
    return out;
  }

  // ---- Turn, Brain & Stop-check hooks ----

  async runBeforeTurn(
    cfg: Config,
    ctx: Omit<BeforeTurnContext, 'config'>,
  ): Promise<BeforeTurnResult> {
    let acc: BeforeTurnResult = {};
    for (const h of this.turnHooks) {
      if (!this.isActive(h.pluginId) || !h.value.beforeTurn) continue;
      const pluginCfg = this.hookConfig(cfg, ctx.profileName, h.pluginId, ctx.route);
      if (!pluginCfg) continue;
      const rawTimeout = h.value.timeoutMs;
      const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
        ? Math.min(Math.max(rawTimeout, 100), TURN_HOOK_MAX_TIMEOUT_MS)
        : this.timeouts.hookMs;
      const res = await this.runAsync(
        h.pluginId,
        'beforeTurn',
        () => h.value.beforeTurn!({ ...ctx, config: pluginCfg }),
        undefined,
        timeoutMs,
      );
      if (!res) continue;
      if (res.cancel !== undefined) return { ...acc, ...res };
      const footer = res.replyFooter?.trim();
      acc = {
        ...acc,
        ...(res.model !== undefined ? { model: res.model } : {}),
        ...(res.effort !== undefined ? { effort: res.effort } : {}),
        ...(res.system !== undefined ? { system: res.system } : {}),
        ...(res.prompt !== undefined ? { prompt: res.prompt } : {}),
        ...(res.answerTo && !acc.answerTo && typeof res.answerTo.key === 'string' ? { answerTo: { key: res.answerTo.key, ...(typeof res.answerTo.line === 'string' ? { line: res.answerTo.line } : {}) } } : {}),
        ...(res.preface ? { preface: [acc.preface, res.preface].filter(Boolean).join('\n\n') } : {}),
        ...(footer ? { replyFooter: [acc.replyFooter, footer].filter(Boolean).join('\n') } : {}),
      };
    }
    return acc;
  }

  async runAfterTurn(cfg: Config, ctx: Omit<AfterTurnContext, 'config'>): Promise<void> {
    for (const h of this.turnHooks) {
      if (!this.isActive(h.pluginId) || !h.value.afterTurn) continue;
      const pluginCfg = this.hookConfig(cfg, ctx.profileName, h.pluginId, ctx.route);
      if (!pluginCfg) continue;
      await this.runAsync(h.pluginId, 'afterTurn', () => h.value.afterTurn!({ ...ctx, config: pluginCfg }), undefined);
    }
  }

  async runSessionReset(
    cfg: Config,
    ctx: Omit<SessionResetContext, 'config' | 'setConfig'>,
    setConfigFor?: (pluginId: string, isActive: () => boolean) => SessionResetContext['setConfig'],
  ): Promise<string[]> {
    const notes: string[] = [];
    for (const h of this.turnHooks) {
      if (!this.isActive(h.pluginId) || !h.value.onSessionReset) continue;
      if (!pluginScopedToRoute(cfg, ctx.profileName, h.pluginId, ctx.route)) continue;
      const pluginCfg = this.hookConfig(cfg, ctx.profileName, h.pluginId, ctx.route);
      let hookActive = true;
      const setConfig = setConfigFor ? setConfigFor(h.pluginId, () => hookActive) : undefined;
      try {
        const res = await this.runAsync(
          h.pluginId,
          'onSessionReset',
          () => h.value.onSessionReset!({ ...ctx, config: pluginCfg, ...(setConfig ? { setConfig } : {}) }),
          undefined,
        );
        const note = res?.note?.trim();
        if (note) notes.push(note);
      } finally {
        hookActive = false;
      }
    }
    return notes;
  }

  async runBeforeLaunch(cfg: Config, ctx: Omit<BrainLaunchContext, 'config'>): Promise<BrainLaunchPatch[]> {
    const out: BrainLaunchPatch[] = [];
    for (const h of this.brainHooks) {
      if (!this.isActive(h.pluginId) || !h.value.beforeLaunch) continue;
      const pluginCfg = this.hookConfig(cfg, ctx.profileName, h.pluginId, ctx.route);
      if (!pluginCfg) continue;
      const patch = await this.runAsync(
        h.pluginId,
        'beforeLaunch',
        () => h.value.beforeLaunch!({ ...ctx, config: pluginCfg }),
        undefined,
      );
      if (patch) out.push(patch);
    }
    return out;
  }

  dispatchStreamRow(cfg: Config, ctx: Omit<StreamRowContext, 'config'>): StreamRowResult {
    let retract = false;
    for (const h of this.brainHooks) {
      if (!this.isActive(h.pluginId) || !h.value.onStreamRow) continue;
      const pluginCfg = this.hookConfig(cfg, ctx.profileName, h.pluginId, ctx.route);
      if (!pluginCfg) continue;
      const res = this.runSync(
        h.pluginId,
        'onStreamRow',
        () => h.value.onStreamRow!({ ...ctx, config: pluginCfg }),
        undefined,
      );
      if (res?.retract) retract = true;
    }
    for (const s of this.stopChecks) {
      if (!this.isActive(s.pluginId)) continue;
      const { spec } = s.value;
      if (!this.stopCheckActive(s.pluginId, spec, ctx.profileName, cfg, ctx.route)) continue;
      const hit = spec.isRetractRow
        ? this.runSync(s.pluginId, 'stopCheck.isRetractRow', () => spec.isRetractRow!(ctx.row), false)
        : spec.retractMarker
          ? matchesStopFeedback(ctx.row, spec.retractMarker)
          : false;
      if (hit) retract = true;
    }
    return retract ? { retract: true } : {};
  }

  async dispatchBrainEvent(cfg: Config, ctx: Omit<BrainEventContext, 'config'>): Promise<void> {
    let event: BrainEvent | undefined;
    for (const h of this.brainHooks) {
      if (!this.isActive(h.pluginId) || !h.value.onBrainEvent) continue;
      const pluginCfg = this.hookConfig(cfg, ctx.profileName, h.pluginId, ctx.route);
      if (!pluginCfg) continue;
      const shown = event ??= hookEvent(ctx.event);
      await this.runAsync(h.pluginId, 'onBrainEvent', () => h.value.onBrainEvent!({ ...ctx, event: shown, config: pluginCfg }), undefined);
    }
  }

  /** Is the plugin loaded, and on for this profile and route? */
  isOn(cfg: Config, pluginId: string, profileName: string, route?: Pick<Route, 'plugins'>): boolean {
    return this.isActive(pluginId) && this.hookConfig(cfg, profileName, pluginId, route) !== undefined;
  }

  /** Config a turn or brain hook of `pluginId` sees on `(profileName, route)`, or undefined when disabled. */
  private hookConfig(
    cfg: Config,
    profileName: string,
    pluginId: string,
    route?: Pick<Route, 'plugins'>,
  ): Record<string, unknown> | undefined {
    return effectivePluginConfig(cfg, profileName, pluginId, route);
  }

  private stopCheckActive(
    pluginId: string,
    spec: StopCheckSpec,
    profileName: string,
    cfg: Config,
    route?: Pick<Route, 'plugins'>,
  ): boolean {
    if (spec.forProfile) return this.runSync(pluginId, 'stopCheck.forProfile', () => spec.forProfile!(profileName, cfg), false);
    return this.hookConfig(cfg, profileName, pluginId, route) !== undefined;
  }

  stopChecksForProfile(profileName: string, cfg: Config, route?: Pick<Route, 'plugins'>): ResolvedStopCheck[] {
    const out: ResolvedStopCheck[] = [];
    for (const s of this.stopChecks) {
      if (!this.isActive(s.pluginId)) continue;
      if (!this.stopCheckActive(s.pluginId, s.value.spec, profileName, cfg, route)) continue;
      const config = s.value.spec.configForProfile
        ? this.runSync(s.pluginId, 'stopCheck.configForProfile', () => s.value.spec.configForProfile!(profileName, cfg), {})
        : this.hookConfig(cfg, profileName, s.pluginId, route) ?? {};
      out.push({ pluginId: s.pluginId, script: s.value.realScript, sha256: s.value.sha256, dir: s.value.dir, config });
    }
    return out;
  }
}
