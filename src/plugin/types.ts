import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';
import type { Catalog } from '../brain/catalog.js';
import type { BrainSession } from '../brain/brain.js';
import type { ChatInfo } from '../core/chat-info.js';
import type { ChatEvent, ChatListener } from '../core/events.js';
import type { AnswerTaken, OpenPermission, Sender, SendOptions, Sent } from '../core/orchestrator.js';
import type { RecentItem } from '../core/session/recent.js';
import type { BrainEvent, Inbound } from '../core/types.js';
import type { Config, Profile, Route } from '../instance/config/schema.js';

/** Current plugin contract version (`angelia-gateway/plugin`, experimental). */
export const PLUGIN_API_VERSION = 1 as const;

/** Core capability flags exposed on `PluginApi.features` so plugins can check runtime support cleanly. */
export const CORE_FEATURES = Object.freeze(['private-paths', 'cli-call', 'is-silent', 'reply-handler', 'permission-digest', 'permission-count', 'job-timers', 'chat-info'] as const);
export type CoreFeature = (typeof CORE_FEATURES)[number];

export type PluginMode = 'daemon' | 'cli' | 'check';

export interface PluginPackageMeta {
  apiVersion: number;
  name?: string;
}

export interface PluginManifest {
  name?: string;
  version?: string;
  main?: string;
  exports?: unknown;
  angelia?: PluginPackageMeta;
}

export interface AngeliaPlugin {
  apiVersion: typeof PLUGIN_API_VERSION;
  name?: string;
  register(api: PluginApi): void | Promise<void>;
}

/** Identity helper giving TS/ESM plugins full type checking on the plugin entrypoint. */
export function definePlugin(plugin: AngeliaPlugin): AngeliaPlugin {
  return plugin;
}

/** Route returned by a plugin-registered virtual platform resolver. */
export type ResolvedRoute = Omit<Route, 'platform'> & { platform: string };

export interface BrainCustomizeContext {
  key: string;
  profileName: string;
  profile: Profile;
  session: BrainSession;
  mode?: string;
}

export interface BrainCustomization {
  /** Only `model`, `effort` and `shell_timeout_seconds` are applied; any other field (cwd,
   *  permission_mode, add_dirs, sandbox, backend, ...) is ignored, so the launch guard's view holds. */
  profile?: Partial<Profile>;
  deny?: string[];
  extraArgs?: string[];
  env?: Record<string, string>;
  system?: string;
  extraSettings?: Record<string, unknown>;
}

export interface NotifyContext {
  fromKey?: string;
  source?: string | null;
  byChat?: boolean;
  mentions?: boolean;
}

/** Generic virtual platform / route resolver seam (no core platform assumptions). */
export interface VirtualPlatform {
  id: string;
  sender?: Sender;
  /** Resolve a session key (`<platform>:<id>`) to a route, or undefined if not handled here. */
  resolveRoute(key: string, cfg: Config): ResolvedRoute | undefined;
  /** Optional launch guard check run before starting a session on this virtual platform. */
  launchGuard?(key: string, profileName: string, cfg: Config): string | undefined;
  /** Customize profile/env/args before launching a brain on this virtual platform. */
  customizeBrain?(ctx: BrainCustomizeContext): BrainCustomization | void | Promise<BrainCustomization | void>;
  /** Intercept outbound `notify()` for this platform; return true when delivery was handled. */
  onNotify?(key: string, text: string, opts: NotifyContext): boolean | Promise<boolean>;
}

export interface TokenPrincipal {
  kind: string;
  id: string;
  data?: unknown;
}

export interface TokenVerifier {
  verify(token: string, req?: IncomingMessage): TokenPrincipal | null | Promise<TokenPrincipal | null>;
  /** Required for `/events`: a verifier without it is never granted the stream. The client names the
   *  verifier with `?token_kind=<kind>` or the `x-angelia-token-kind` header; only that one sees the token. */
  filterEvent?(principal: TokenPrincipal, event: ChatEvent | Record<string, unknown>): boolean | Promise<boolean>;
}

export type ApiCaller =
  | { kind: 'owner' }
  | { kind: 'none' }
  | { kind: 'chat'; key: string }
  | { kind: 'peer'; from: string }
  | TokenPrincipal;

export interface ApiRequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  query: URLSearchParams;
  body: Record<string, unknown>;
  token: string;
  who: ApiCaller;
  /** Send a JSON response and finish `res`. */
  json(data: unknown, status?: number, headers?: Record<string, string>): void;
}

export interface PluginApiRoute {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  summary: string;
  description?: string;
  /** `'none' | 'owner' | 'any' | 'chat'`, or the ID of a plugin-registered token verifier (also accepts owner token). */
  token: 'none' | 'owner' | 'any' | 'chat' | (string & {});
  stability?: 'stable' | 'internal';
  query?: z.ZodType;
  body?: z.ZodType;
  response?: z.ZodType;
  stream?: boolean;
  errors?: number[];
  example?: Record<string, unknown>;
  answer?: unknown;
  handler(ctx: ApiRequestContext): unknown;
}

export interface CliContext {
  stateDir: string;
  workspaceDir: string;
  configPath: string;
  cfg: Config;
  log(line: string): void;
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface PluginCliCommand {
  name: string;
  line: string;
  usage?: string;
  flags?: Record<string, boolean>;
  text?: boolean;
  run(argv: string[], ctx: CliContext): number | void | Promise<number | void>;
}

export interface PluginProfileSubcommand {
  name: string;
  line?: string;
  usage?: string;
  flags?: Record<string, boolean>;
  text?: boolean;
  /** Optional matcher for subcommands that share a verb with core (for example custom `add` forms). */
  match?(argv: string[]): boolean;
  run(argv: string[], ctx: CliContext): number | void | Promise<number | void>;
}

export type PluginConfigResult = { ok: true; path?: string } | { ok: false; reason: string };

export interface ChatCommandContext {
  key: string;
  profileName: string;
  profile: Profile;
  route: ResolvedRoute;
  inbound: Inbound;
  args: string;
  isOwner: boolean;
  config: Record<string, unknown> | undefined;
  /** Available only to chat owners when the daemon manages the routing table; bound to the calling plugin ID and revoked after this call settles. */
  setConfig?: (scope: 'route' | 'profile' | 'instance', value: boolean | Record<string, unknown> | null) => PluginConfigResult;
  catalog?: (backend: Profile['backend']) => Promise<Catalog>;
  reply(text: string): Promise<void>;
}

export interface PluginChatCommand {
  name: string;
  args?: string;
  description: string;
  /** Default true: only route owners may invoke this command in groups (DMs always allow the chat user). */
  ownerOnly?: boolean;
  /** Execution timeout in ms (clamped to 100..30000 ms). */
  timeoutMs?: number;
  run(ctx: ChatCommandContext): string | void | Promise<string | void>;
}

/** A chat member's reply (swipe-reply) to a message this plugin sent with `trackReplies`. */
export interface ReplyContext {
  /** The chat the reply came in: for a WhatsApp DM routed by lid, the lid's key, also when the message was
   *  sent to the phone's. */
  key: string;
  profileName: string;
  /** A frozen copy of the message. Without `quoted`: the sender's client writes that text. */
  inbound: Readonly<Omit<Inbound, 'quoted'>>;
  /** The id of the message replied to, one of the ids `send` gave back. */
  messageId: string;
  /** When that message went out, by this machine's clock (ms). */
  sentAt: number;
  /** When the reply was sent, as its platform says (ms, in whole seconds, so it can read a little before
   *  `sentAt`); absent when it does not say. A reply can arrive long after it was typed: core sets no
   *  limit, so a plugin that wants a fresh answer compares this. */
  at?: number;
  text: string;
  /** Whether the sender is an owner of this chat; always true unless the handler has `ownerOnly: false`. */
  isOwner: boolean;
  /** Post a line in this chat. It returns at once: the line goes out after the handler's answer. When the
   *  handler throws or runs past its time, its lines are dropped, and the chat gets Angelia's own instead. */
  reply(text: string): Promise<void>;
}

export interface ReplyHandler {
  /** Default true: a reply from anyone but an owner of the chat is a message like any other. */
  ownerOnly?: boolean;
  /** Execution timeout in ms (clamped to 100..30000 ms; default: the hook timeout, 5000 ms unless changed).
   *  A handler that runs past it is not stopped. A timeout never disables the plugin; a throw does. */
  timeoutMs?: number;
  /**
   * `true`: the reply is dealt with; it is no turn, no command and no answer to a permission request.
   * Anything else: it goes on as the message it would be without the handler. When this throws or runs
   * past its time, the reply does not reach the agent and the chat is told so (a `/stop`, or a yes or no
   * with the id of an open request, goes on all the same). An owner's `/stop` never comes here.
   *
   * It can be called more than once for one message, also while an earlier call still works: a second
   * reply, a reply the platform delivers again, a new try after a call that ran past its time. At most 3
   * calls work at once in one chat; past that a reply is not handed over, and the chat is told. A plugin
   * whose action must happen once notes that itself, before its first `await`.
   */
  run(ctx: ReplyContext): boolean | void | Promise<boolean | void>;
}

export interface ChatStatusContext {
  key: string;
  profileName: string;
  profile: Profile;
  route?: ResolvedRoute;
  owner: boolean;
  config: Record<string, unknown> | undefined;
}

export interface BeforeTurnContext {
  key: string;
  profileName: string;
  profile: Profile;
  route?: ResolvedRoute;
  /** `inbound.heldAt` set: a message replayed from the hold for unknown chats
   *  (`defaults.hold_unmatched_minutes`), typed before the chat had a route; plain text, never a command. */
  inbound: Inbound;
  text: string;
  bare: boolean;
  /** True for a real human chat owner or trusted desk-app owner turn (`injectTurn` with `surface === 'app'`, `!fromAgent`, and `!fromKey`); false for group non-owners, all non-app `local` turns (scheduled jobs, API/plugin `injectTurn`), peer `profile` turns, and a replayed held message (`inbound.heldAt` set), even an owner's. */
  isOwner: boolean;
  sessionId: string;
  sessionStarted: boolean;
  recentMessages: RecentItem[];
  activeModel?: string;
  activeEffort?: Profile['effort'];
  hasOpenTasks: boolean;
  pinned: boolean;
  retried: boolean;
  resending: boolean;
  config: Record<string, unknown>;
}

export interface BeforeTurnResult {
  model?: string;
  effort?: Profile['effort'];
  preface?: string;
  prompt?: string;
  system?: string;
  /** Optional subtle footer appended to normal replies (omitted on a silent answer (its last line is [SILENT]), usage limit, and status lines). */
  replyFooter?: string;
  /** Cancel the turn before invoking the brain; if non-empty, posted back to the sender/chat. */
  cancel?: string;
  /**
   * Deliver the turn's final answer to another chat instead of this one. `key` must be a routed chat of
   * the same profile, not this chat; otherwise it is ignored and the answer comes here as usual. While it
   * runs, this chat's progress lines are kept back; they come here only when the answer does not move.
   * When it moves, this chat gets `line` in place of the answer (nothing when empty). A silent
   * answer (its last line is [SILENT]), the usage-limit line and Angelia's own status lines are never moved. When the send to `key`
   * fails, the answer comes here as usual. The first hook that sets it wins.
   */
  answerTo?: { key: string; line?: string };
}

/** Why a turn asked to move its answer (answerTo) did not: `send-failed` (the send to the other chat
 *  failed; the answer came here), `refused` (not a routed chat of this profile), `shared` (a turn Claude
 *  Code ran for several typed messages), `limit` (the usage-limit line), `no-answer` (none, or a silent one: its last line is [SILENT]),
 *  `not-sent` (the delivery here failed first). */
export type AnswerNotMoved = 'send-failed' | 'refused' | 'shared' | 'limit' | 'no-answer' | 'not-sent';

/** What became of a plugin's turn (DaemonRuntime.turn). */
export type TurnFate = 'into' | 'unasked' | 'ran' | 'dropped';

export interface AfterTurnContext {
  key: string;
  profileName: string;
  profile: Profile;
  route?: ResolvedRoute;
  inbound: Inbound;
  ok: boolean;
  reason?: string;
  /** The agent's words as it wrote them. One whose last line is `[SILENT]` was not posted: a plugin that
   *  posts answers elsewhere skips it with `isSilent(answer)` (exported when `features` has 'is-silent'). */
  answer?: string;
  /** The answer went to another chat (answerTo), not this one. */
  answerMoved?: boolean;
  /** Asked to move its answer (answerTo) and did not: why. Only `send-failed` leaves an answer the plugin may post itself. */
  answerNotMoved?: AnswerNotMoved;
  config: Record<string, unknown>;
}

export interface SessionResetContext {
  key: string;
  profileName: string;
  profile: Profile;
  route?: ResolvedRoute;
  reason: 'new' | 'resume' | 'backend' | 'idle';
  fromBackend?: Profile['backend'];
  toBackend?: Profile['backend'];
  /** Available only on owner-initiated `/backend` switches; bound strictly to the calling plugin ID and revoked after this call settles. */
  setConfig?: (scope: 'route' | 'profile' | 'instance', value: boolean | Record<string, unknown> | null) => PluginConfigResult;
  catalog?: (backend: Profile['backend']) => Promise<Catalog>;
  /** Resolved plugin config for this route, or undefined when disabled on this route (hooks may still clear per-chat state). */
  config: Record<string, unknown> | undefined;
}

export interface SessionResetResult {
  /** Optional short note appended to the command reply (used on `/backend` switches). */
  note?: string;
}

export interface TurnHook {
  /** Override `beforeTurn` timeout in ms (clamped to 100..30000 ms). */
  timeoutMs?: number;
  beforeTurn?(ctx: BeforeTurnContext): BeforeTurnResult | void | Promise<BeforeTurnResult | void>;
  afterTurn?(ctx: AfterTurnContext): void | Promise<void>;
  onSessionReset?(ctx: SessionResetContext): SessionResetResult | void | Promise<SessionResetResult | void>;
}

export interface BrainLaunchContext {
  key: string;
  profileName: string;
  profile: Profile;
  route?: ResolvedRoute;
  session: BrainSession;
  config: Record<string, unknown>;
}

export interface BrainLaunchPatch {
  extraArgs?: string[];
  deny?: string[];
  env?: Record<string, string>;
  system?: string;
  extraSettings?: Record<string, unknown>;
}

export interface StreamRowContext {
  key: string;
  profileName: string;
  backend: string;
  route?: ResolvedRoute;
  row: Record<string, unknown>;
  config: Record<string, unknown>;
}

export interface StreamRowResult {
  /** Drop pending text accumulated earlier in this turn (e.g. after a Stop-hook retry). */
  retract?: boolean;
}

export interface BrainEventContext {
  key: string;
  profileName: string;
  route?: ResolvedRoute;
  event: BrainEvent;
  surface?: string;
  config: Record<string, unknown>;
}

export interface BrainHook {
  beforeLaunch?(ctx: BrainLaunchContext): BrainLaunchPatch | void | Promise<BrainLaunchPatch | void>;
  onStreamRow?(ctx: StreamRowContext): StreamRowResult | void;
  /** A permission request comes as a copy, one for all hooks, without its whole `input`: a change to it changes nothing. */
  onBrainEvent?(ctx: BrainEventContext): void | Promise<void>;
}

/** Claude Code Stop-hook check script executed by `scripts/tui-stop-hook.mjs`.
 *  The module exports `check({ text, transcript, rawTranscript, payload, config })` returning
 *  `{ block: true, reason: string } | { block?: false }` (and runs inside the Stop hook's process). */
export interface StopCheckSpec {
  /** Absolute path to the ESM check script inside the plugin's own directory. */
  script: string;
  /** Which profiles run this check; defaults to profiles enabling this plugin in `routing.yaml`. */
  forProfile?(profileName: string, cfg: Config): boolean;
  /** Per-profile config passed to `check()`; defaults to the profile's entry, else the instance-level config when the plugin is enabled for the whole instance. */
  configForProfile?(profileName: string, cfg: Config): Record<string, unknown>;
  /** Substring inside a `Stop hook feedback:` user row indicating earlier assistant text must be retracted. */
  retractMarker?: string;
  /** Custom row predicate overriding `retractMarker` matching when needed. */
  isRetractRow?(row: Record<string, unknown>): boolean;
}

export interface ResolvedStopCheck {
  pluginId: string;
  script: string;
  /** sha256 of the script as registered at daemon start; the Stop hook refuses a script that differs. */
  sha256: string;
  /** The plugin's real folder: the hook lets the script import only files inside it (and node: builtins). */
  dir: string;
  config: Record<string, unknown>;
}

export type PluginSendOptions = SendOptions & {
  source?: string | null;
  fromKey?: string;
  /** Resolve to the messages' ids, and hand a reply to one of them to this plugin's reply handler. */
  trackReplies?: boolean;
};

/** What `send` resolves to: the ids with `trackReplies: true`, nothing without it, either for a flag only known at run time. */
export type PluginSendResult<O extends PluginSendOptions> = O extends { trackReplies: true } ? { ids: string[] }
  : 'trackReplies' extends keyof O ? (O['trackReplies'] extends false | undefined ? void : { ids: string[] } | void) : void;

/** With `count`, what became of the answer; without it, true or false as before `permission-count`. */
export type PermissionAnswerResult<O> = O extends { count: number } ? AnswerTaken : 'count' extends keyof O ? AnswerTaken | boolean : boolean;

/** What the daemon gives the registry, which makes each plugin its own DaemonRuntime from it (startAll). */
export type SharedRuntime = Omit<DaemonRuntime, 'send' | 'turn' | 'answerPermission'> & {
  /** `onSent`: each message as soon as it is out; `last`: the text is all out with it. */
  send(key: string, text: string, opts?: PluginSendOptions, onSent?: (s: Sent, last: boolean) => void): Promise<void>;
  /** The key messages from chat `key` arrive under, and its route; undefined when no route takes it. Not given to plugins. */
  replyChat(key: string): { key: string; route: ResolvedRoute } | undefined;
  /** Is this plugin on for the chat now? Not given to plugins. */
  pluginOn(key: string, plugin: string): boolean;
  /** `plugin`, and `grant.plugin` below: set by the registry, never by the plugin. */
  answerPermission(key: string, id: string, allow: boolean, opts: { digest: string; count?: number; plugin: string }): AnswerTaken;
  turn(key: string, text: string, opts?: Omit<PluginTurnOptions, 'grant'> & { grant?: { digest: string; tool: string; plugin: string } }): Promise<TurnFate | void>;
};

export interface PluginTurnOptions { fromAgent?: boolean; fromKey?: string; surface?: 'app'; turnId?: string; media?: string[]; source?: string; midturn?: boolean; answerTo?: { key: string; line?: string }; owner?: boolean; grant?: { digest: string; tool: string } }

/** Runtime handles passed to `onStart(runtime)` once the daemon's orchestrator and API are ready. */
export interface DaemonRuntime {
  cfg: Config;
  stateDir: string;
  workspaceDir: string;
  configPath: string;
  apiSocket: string;
  apiToken: string;
  log(line: string): void;
  notifyOwner(text: string): Promise<boolean>;
  emitEvent(key: string, event: Record<string, unknown>): void;
  routed(key: string): boolean;
  profileFor(key: string): Profile | undefined;
  /**
   * Post into chat `key`. `trackReplies: true`: resolves to the platform's ids of every message the text
   * went out as (a long text is several; none on a platform that names no messages), and a reply to one of
   * them in that chat goes to this plugin's reply handler (PluginApi.registerReplyHandler) for 24 hours or
   * until a restart. When the send fails part way, no reply to it goes to the handler. It rejects, and
   * sends nothing, for a chat no route takes, or where this plugin is off: no reply from there would reach it.
   */
  send<O extends PluginSendOptions = { trackReplies?: false }>(key: string, text: string, opts?: O): Promise<PluginSendResult<O>>;
  /**
   * Run a turn in chat `key`. Queued behind the chat's running turn by default. `midturn: true` (tmux
   * mode): typed into the chat's running turn the way a chat message is, under the same checks (the
   * profile's tui and midturn switch, a live session that can take it, nothing else queued); when it
   * cannot go in, it is queued as without it. It never stops or cuts the running step.
   * `answerTo`: the final answer of the turn this message runs as (its own, or the one Claude Code runs
   * for it after a turn it was typed into) goes to that chat, as BeforeTurnResult.answerTo. `owner`:
   * with `source` (the plugin's name), the plugin says the owner wrote the text; the envelope says so.
   * Resolves with what became of it: 'into' (typed into the running turn, answered by it), 'unasked'
   * (the turn ended as it was taken; its answer comes as an unasked one), 'ran' (a turn of its own
   * ran), 'dropped' (not run: unrouted, queue full, stopped or shutting down).
   * `grant`: the owner said yes to one request (its `digest` and `tool`, from `permission`) that no longer
   * waits. The first request of THIS turn with that digest is then allowed with no line in the chat, where
   * the profile's levels would ask. A level that refuses still refuses, and the daily cap counts; else it is
   * asked as usual, also while background work is open in the session. The grant is gone once used, at the turn's end, when
   * the turn is tried again, when a message is typed into it, on /stop, /new and a restart. A turn with one is never
   * `midturn`. Rejects, with no turn started, for a grant that is not whole or where this plugin is off; with `fromAgent` or
   * `fromKey`; on a CLI other than Claude Code; for a tool the profile's `late_yes` does not name, one that runs commands, or
   * a file by a path that is not absolute; and unless a request with that digest and tool timed out in this chat (or died
   * with a print-mode CLI) in the last 24 hours, in the same session, profile, folder and permission levels, none of which
   * changed since, and since then none was answered or let through by a grant.
   */
  turn(key: string, text: string, opts?: PluginTurnOptions): Promise<TurnFate | void>;
  /** What the platform says of chat `key` (feature `chat-info`): the `name` of the group, and with `link: true` its present invite
   *  `link`, null when there is none to be had (WhatsApp gives it only to an admin of the group; none is ever made or reset). A field
   *  that is absent is not known now. **Whoever has the link can join the group**: show it to the owner alone, and keep it out of
   *  logs, files and chats. The name is free text of the group's members. Asked slowly, one chat after the other, so it may take long;
   *  kept for an hour (a link: ten minutes). Never rejects. `{}` for a chat that is not in the table, or where this plugin is off. */
  chatInfo(key: string, opts?: { link?: boolean }): Promise<ChatInfo>;
  /** The open request `id` (whole, as the `permission` event gave it) of chat `key`, with its digest and a copy of
   *  its whole input. Events and API answers have no such field, only `preview` and `detail`: a text rendering, which may be
   *  cut. `inputTooLarge`: over 256 KB, so no `input`. Neither digest nor input: the CLI gave no whole input, or one
   *  with a number that cannot be read exactly. `count` (feature `permission-count`): how many identical requests one answer
   *  covers, this one among them; the event `permission-count` says when it changed. Undefined when it does not wait, or this
   *  plugin is off there. */
  permission(key: string, id: string): OpenPermission | undefined;
  /** Answer that request: the owner must have said so. The log and the chat name the plugin, not the owner; an
   *  allow counts against the daily cap, and is no yes toward an "always" rule. False, and nothing answered, unless `id` is whole, the request waits with this digest, and this plugin is on there.
   *  `count` (feature `permission-count`): the number the owner was shown. Then the answer is an object, `{ ok: true }` or
   *  `{ ok: false, reason }`: when a yes covers more by now, nothing is answered, the reason is `count`, and `count` is the number
   *  now. Without it, and for a no, the answer goes to all of them, however many. */
  answerPermission<O extends { digest: string; count?: number }>(key: string, id: string, allow: boolean, opts: O): PermissionAnswerResult<O>;
  command(key: string, name: string): Promise<string>;
}

export interface PluginApi {
  readonly id: string;
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  readonly angeliaVersion: string;
  readonly features: readonly CoreFeature[];
  readonly mode: PluginMode;
  readonly pluginDir: string;
  readonly stateDir: string;
  readonly workspaceDir: string;
  readonly configPath: string;
  readonly cfg: Config;
  readonly config: Record<string, unknown>;
  readonly apiSocket?: string;
  /** Daemon owner API token (present only when `mode === 'daemon'`; never pass to agents). */
  readonly apiToken?: string;
  profileConfig(profileName: string): Record<string, unknown> | undefined;
  routeConfig(route: Pick<Route, 'plugins'> | undefined, profileName: string): Record<string, unknown> | undefined;
  log(line: string): void;
  notifyOwner(text: string): Promise<boolean>;
  emitEvent(key: string, event: Record<string, unknown>): void;
  onStart(fn: (runtime: DaemonRuntime) => void | Promise<void>): void;
  onStop(fn: () => void | Promise<void>): void;
  registerPlatform(platform: VirtualPlatform): void;
  registerApiRoute(route: PluginApiRoute): void;
  registerHealthFeature(name: string): void;
  registerTokenVerifier(kind: string, verifier: TokenVerifier): void;
  onEvent(fn: ChatListener): void;
  registerCliCommand(command: PluginCliCommand): void;
  registerProfileSubcommand(command: PluginProfileSubcommand): void;
  registerChatCommand(command: PluginChatCommand): void;
  registerChatStatus(fn: (ctx: ChatStatusContext) => string | string[] | undefined): void;
  /** Called for a reply to a message this plugin sent with `trackReplies`, also while a turn runs in that
   *  chat. One per plugin. Matched by the message's id only, never by the text it quotes. In the core
   *  since `features` has 'reply-handler'. */
  registerReplyHandler(handler: ReplyHandler): void;
  registerStatusProvider(fn: () => unknown): void;
  registerConfigChecker(fn: (cfg: Config, stateDir: string) => string[] | Promise<string[]>): void;
  registerTurnHook(hook: TurnHook): void;
  registerBrainHook(hook: BrainHook): void;
  registerStopCheck(check: StopCheckSpec): void;
}

export interface PluginStatus {
  id: string;
  version?: string;
  apiVersion?: number;
  state: 'loaded' | 'disabled' | 'failed';
  error?: string;
  failedAt?: string;
  features?: string[];
  platforms?: string[];
}
