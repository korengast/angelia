import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, createReadStream, readdirSync, rmSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { homedir } from 'node:os';
import { effectiveProfile, permissionPolicy, type Config, type Profile, type Route } from '../instance/config/schema.js';
import { decide, type Decision, type ToolRequest } from './permission-rules.js';
import { canonicalJson, neverLate, wholeRequest, type WholeRequest } from './permission-digest.js';
import type { Inbound, BrainEvent, Platform, SelfPermission, SessionRow, UnaskedAnswer } from './types.js';
import { ChatInfos, type ChatInfo } from './chat-info.js';
import { cleanName, cleanText, isGroupChat, parseSessionKey, rowBackend, sessionKey } from './types.js';
import { Bursts, BURST_MAX_FILES, burstable } from './burst.js';
import { agentCommandName, agentText, isAgentCommand, quoteLookalikes } from './envelope.js';
export { agentCommandName, agentText, envelope, isAgentCommand, mediaLine, QUOTE_LABEL, QUOTE_MAX, quoteLookalikes } from './envelope.js';
import { matchRoute } from './router/match.js';
import { gate, isOwner, mayTalk, OWNER_COMMANDS } from './router/gate.js';
import { SessionMap, withOverrides } from './session/map.js';
import { ChatHistories, type ChatHistory } from './chat-history.js';
import { Questions } from './questions.js';
import { Memory, type DreamResult } from './memory/memory.js';
import { idsOn, platformOwners } from './members.js';
import { BrainPool, type PreparedBrain } from './brain-pool.js';
import { Outbound, sentStatus, type OwnSend } from './deliver/outbound.js';
import { LINES, hasRelayMark, langOf, linesOf, type LineTable, type ScheduledWhy } from './lines.js';
import { OldSessions, type OldSession, type Settled } from './old-sessions.js';
import { ChatEpochs } from './session/epochs.js';
import { TableReload, type Answerer, type ReloadAnswer, type ReloadOption, type Touched } from './table-reload.js';
import { WAITS, chatChange, type Applied } from '../instance/live-table.js';
import { routeTableKey } from '../instance/accepted.js';
import { CreationBook, NewProfileError, NewProfiles, newProfileName, newProfilePurpose, type NewProfileRequest } from './new-profile.js';
import { HOUR_MS, NOTICE_TEXT_MAX, NoticeBook, NoticeError, Unreachable, mask, noticeText, parseTargets, waitingError, type AnswerForm, type LedgerRow, type Notice, type NoticeRequest, type ReplyWindow, type Target } from './notices.js';
import { LIMITS } from './deliver/chunk.js';
import { ChatCommands } from './chat-commands.js';
export { HistoryError, type ChatHistory } from './chat-history.js';
export { AGY_LACKS, AGY_TOKEN_NOTE, BACKEND_FAILED_LINE, backendBin, routeBackendBin } from './chat-commands.js';
import { KeyedQueue } from './session/queue.js';
import { createBrain, locateBin, profileBin, type Brain, type BackendName } from '../brain/index.js';
import type { BrainOptions } from '../brain/brain.js';
import { findTranscripts, LOST_SESSION_LINE, projectFolder, projectsDir } from '../brain/transcripts.js';
import { isApiErrorReason, loginLost, retryableApiError } from '../brain/api-error.js';
import { connectorDownLine, connectorLabel, connectorStartLine, connectorRefusedLine, refusedKind, MCP_COOLDOWN_MS, MCP_NOTICE_MS, MCP_RETRY_PREFACE, TimedMarks } from '../brain/mcp-dead.js';
import { type SentNote, ChatNotes, relaySource, sentPreface, type DeliveryStatus } from './session/notes.js';
import { KEPT_DIR, readKept, writeKept } from './session/kept-file.js';
import { HELD_MEDIA_NOTE, HeldUnmatched } from './session/held-unmatched.js';
import { DecisionLog, logLine, OfferedFile } from './session/decisions.js';
import { AsksFile, type StoredAsk } from './session/asks-file.js';
import { briefText, RecentLog } from './session/recent.js';
import { idleDue, idleHours, idleLength, idleNeutral } from './idle-reset.js';
import { alwaysCandidates, alwaysKind, offerLine } from './always.js';
import { remoteControlName } from '../brain/argv.js';
import { effectiveRouterModel, isNativeRouterActive } from '../brain/native-router.js';
import { type IdlePane, START_EXIT, HELD_REASON, HELD_LOST_REASON, HELD_JOINED_REASON } from '../brain/tui.js';
import { claudeTerminalLine, inClaudeApp } from '../brain/argv.js';
import { assertOrigin, openChecked, resolveMedia, MediaError, type Media, type MediaRequest } from './deliver/media.js';
import { ProgressOutbox, RateLimiter } from './deliver/rate.js';
import { failureLine, notDeliveredLine, isLimitText, limitHint, AUTO_DENY_MESSAGE, NO_ANSWER_LINE, withoutApp, UNMATCHED_LINE, LOGIN_LOST_LINE, parsePermissionReply, parseBareAnswer, parseDenyReason, denyMessage, pluginDenyMessage, RESTART_LOST_LINE, JOINED_OTHER_LINE, shortId, RELEASED_LINE, selfCapLine, heldLine, NOT_RUN, TMUX_STALLED, TMUX_STALLED_LINE, WOKEN_LINE } from './deliver/text.js';
import { isSilent, silentNote } from './deliver/silent.js';
import { parseCommand, HELP, statusText, resumeListText, type AppCommand } from './commands.js';
import { briefTurn, chatBackend, handoffMode, handoffTarget, HandoffError, pickChat } from './handoff.js';
import { runShell } from './shell.js';
import { LABELS, type Catalog } from '../brain/catalog.js';
import { STRIP_ENV } from '../brain/argv.js';
import { effectivePluginConfig } from '../plugin/config.js';
import type { PluginRegistry, ReplyMatch, ReplyOutcome } from '../plugin/registry.js';
import type { BeforeTurnResult, ChatCommandContext, PluginConfigResult, ResolvedRoute, ResolvedStopCheck, TurnFate, AnswerNotMoved } from '../plugin/types.js';
import { profileEnv, tableSecrets, type ChildEnv } from './env.js';
import { capabilityEnv } from '../capabilities/resolve.js';
import { API_SOCKET } from '../instance/instance.js';
import { LOCAL_BROKEN, guardMcpLaunch, markTold, originOverlapRefusal, launchSettingsFile, readGuard, stateOpenPaths, type McpLaunch } from '../capabilities/compile.js';
import { MAX_INBOUND, SenderQuota, saveInbound } from '../adapters/inbox.js';
import type { ChatEventBody, ChatListener } from './events.js';
import { MAX_RECOVERIES, RECOVERY_WINDOW_MS, recoveryCapLine, takeAdoptTurns, writeAdoptTurns, writeCutTurns, type AdoptTurn, type AdoptWaiting } from './cut-turns.js';
import { printModeLine, type NoTmux } from '../instance/new-tmux.js';
import { ScreenAsks, screenAlarmLine, type ScreenAlarm } from './screen-asks.js';
import { GrantBook, grantRefusal, jobEditOpenTasks, listedOwner, personTurn, SessionLedger, type Grant, type OriginItem, type OriginTag, type TurnOrigin } from './turn-origin.js';
import type { Switched } from '../instance/switch-backend.js';
import { RoleError, type MadeCustomer } from '../instance/set-role.js';
import { clockAt, readReset, rejectedReset, RESET_GRACE_MS, resendOfferLine, resetLine, usageLine, type PlanUsage } from './limits.js';
/** Most text a queue-full merge lets one waiting turn grow to (mergeWaiting). */
const MERGE_TEXT_MAX = 8000;
/** What idleReset did: reset (the ids, for an undo), 'moved' (a /new,
 *  /resume or /stop came while it ran: the turn is dropped), or nothing to do. */
type IdleOutcome = { oldId: string; newId: string } | 'moved' | undefined;
/** runTurn's reasons for a turn that never reached a CLI: an idle reset it made is undone. */
const TURN_NOT_RUN = new Set(['plugin cancelled', 'cli not found', 'plugin launch refused', 'launch refused']);

/** `mentions`: the text is the agent's own (an answer, `angelia send`): WhatsApp turns `@<number>` of a
 *  group member into a tag. Off for everything Angelia writes itself and for progress lines. A late
 *  answer (one owed after a failed delivery) tags too: it is the agent's answer, sent once. */
/** `ask`: the text is a permission request's line, and this is the request's id: an adapter with
 *  controls of its own (Telegram's inline buttons) puts Yes and No under the message, labelled `askLabels`
 *  (the chat's language). */
/** `confirm`: wait a short while for the platform's server to accept the message, and say how far it
 *  got in `Sent.status` (an agent's own `angelia send`; an adapter with no such answer ignores it). */
/** `asWritten`: no rewrite at all, not even a group's phone to lid (a notify text). */
export interface SendOptions { mentions?: boolean; ask?: string; askLabels?: { yes: string; no: string }; confirm?: boolean; asWritten?: boolean }

/** What a send says of the message it made, where the adapter can: its id in that chat, as a reply to
 *  it will name it, and the platform's own time for it in ms. */
export interface Sent { id?: string; at?: number; status?: DeliveryStatus }

export interface Sender {
  send(chat: string, text: string, thread?: string, o?: SendOptions): Promise<Sent | void>;
  /** Attach a file that already passed `resolveMedia`. Absent on an adapter that cannot. */
  sendMedia?(chat: string, m: Media, thread?: string, o?: SendOptions): Promise<Sent | void>;
  /** The latest status the platform reported of a message this daemon sent, if it knows one. */
  statusOf?(id: string): DeliveryStatus | undefined;
  typing?(chat: string, on: boolean): Promise<void>;
  /** The chat's own name (a group's subject), for naming a new profile. */
  chatName?(chat: string): Promise<string | undefined>;
  /** A text about to go out as a file, with the rewrite the platform gives its messages (a phone a
   *  WhatsApp group hides). Absent where there is none. */
  hidePhones?(chat: string, text: string): string;
  /** The request a line was sent for with `ask` is over (answered anywhere, timed out, its turn ended):
   *  the controls under that line go. Absent on an adapter that shows none; never throws. */
  askDone?(chat: string, id: string): void;
  /** A group's people (bare ids, as routes write owners; the instance's own account and bots left
   *  out), or undefined when the platform cannot tell everyone. Absent where it cannot ask. */
  people?(chat: string): Promise<string[] | undefined>;
  /** Where a notify text to this chat goes: the id the platform gives the number, or the group; `no`
   *  when it cannot reach it (not on the platform, not a member). Throws when it cannot tell now
   *  (offline, rate limited). Asked only after the requester's yes. Absent where it cannot ask. */
  noticeTarget?(chat: string): Promise<{ jid: string } | { no: string }>;
  /** Can it reach the platform now? Absent: not known. */
  readonly connected?: boolean;
  /** A new group with the bot and this one person (a full id, Inbound.senderJid); its chat id. Throws GroupNotMade
   *  when surely none was made; any other error may have left one. Absent: the platform's bots cannot (Telegram). */
  createGroup?(subject: string, jid: string): Promise<string>;
  /** The group of this name this account made since `since` (ms), or null when there is none. Throws when it cannot tell. */
  findGroup?(subject: string, since: number): Promise<string | null>;
  /** A link that lets someone join the group. */
  inviteLink?(chat: string): Promise<string | undefined>;
  /** The invite link the group has now, or null when this account does not get it (it is no admin there, or not in the group).
   *  Never makes or resets one. Throws when it cannot tell now. Absent: the platform gives none. */
  presentInvite?(chat: string): Promise<string | null>;
  /** Are these two sender ids one person (a WhatsApp lid and its phone)? Absent: only the same id is. */
  samePerson?(a: string, b: string): boolean;
  /** The bare lid of a phone (bare digits), when the platform knows it: a DM may be routed by it. */
  lidFor?(phone: string): string | undefined;
}

/** A profile made for a new chat: its name, the first turn's prompt, and the workspace commit, which settles later. */
export interface Onboarded { name: string; prompt: string; git?: Promise<string>; /** tmux is missing or too old, so it runs in print mode: said once. */ noTmux?: NoTmux }
/** `angelia profile new` (instance/onboard.ts, newProfileWiring). */
export interface NewProfileOption {
  /** The profile name this group name gives. Throws a NewProfileError when it cannot be made now. */
  check(name: string): string;
  make(chat: string, name: string, owner: string): Promise<Onboarded>;
  /** The onboarding prompt of a profile made before a restart. */
  prompt(profile: string, chat: string, name: string): string;
  /** Why a profile made before runs in print mode, when that is for want of tmux. */
  noTmux?(profile: string): NoTmux | undefined;
}
export type { Switched } from '../instance/switch-backend.js';

/** How long one notify send may take before it counts as failed (timed out). */
const NOTICE_SEND_MS = 60_000;
/** How long WhatsApp may take to answer a group's creation. Baileys gives up after a minute. */
const NEW_GROUP_MS = 90_000;
/** How long the line about a live table waits for the idle sessions to end, so it can say which could not. */
const RELOAD_SETTLE_MS = 15_000;
/** How long a message waits for a session that may hold removed rights and works by itself (OldSessions). */
const OLD_SESSION_WAIT_MS = 10 * 60_000;
/** The origin of a turn the chat's own agent asked for (`angelia turn` with its token). */
const OWN_AGENT = 'this chat\'s agent';
/** How long a relayed line is kept after its reply window closed. */
const RELAY_KEEP_MS = 7 * 24 * HOUR_MS;
/** Telegram's stand-ins for people it hides (adapters/telegram STAND_IN_IDS): many people share each id. */
const TELEGRAM_STAND_INS = ['1087968824', '136817688', '777000'];
/** How long restoreTurns waits for one adoption (a tmux call) before it gives the chat the cut line. */
export const ADOPT_TIMEOUT_MS = 5000;
/** How long a stop waits for a message between its Enter and Claude Code's word (beforeStop). */
export const STOP_ABSORB_MS = 10_000;

/** The profile fields a plugin platform's customizeBrain may change (plugin/types.ts, BrainCustomization). */
export const PLUGIN_PROFILE_KEYS = new Set(['model', 'effort', 'shell_timeout_seconds']);

export interface OrchestratorOptions {
  /** ADOPT_TIMEOUT_MS, shorter in tests. */
  adoptTimeoutMs?: number;
  /** STOP_ABSORB_MS, shorter in tests. */
  stopAbsorbMs?: number;
  /** The clock of the inbound limit (max_in_per_hour); a test passes its own. */
  now?: () => number;
  /** Tests: how often a running turn is checked for a stall (default a minute). */
  stallTickMs?: number;
  /** The stall clock (default performance.now: it stands still while the machine sleeps). Tests. */
  monoNow?: () => number;
  /** Tests: the waits between attempts at a send that failed (default SEND_RETRY_MS). */
  sendRetryMs?: number[];
  /** The wait between two chats' kept answers when a platform is back (flushOwedOn; default 1 s). */
  owedGapMs?: number;
  /** Tests: the waits before a turn whose answer was an API error runs again (default
   *  defaults.api_retry_minutes). One number: that wait before each try the table allows. */
  apiRetryMs?: number | number[];
  /** Tests: how long after a usage limit's reset /resend sends the message again (default a minute). */
  resendSlackMs?: number;
  /** Tests: the random gap between the chunks of one long answer (default 1.5 to 4 s). */
  chunkGapMs?: [number, number];
  /** Tests: how long a permission request must have been in the chat before a bare "yes" or "no", or
   *  a press on its button, answers it (default BARE_ANSWER_MIN_MS). */
  bareAnswerMinMs?: number;
  /** Tests: how long after a request ended with no answer from the chat a bare word answers nothing
   *  (default BARE_AFTER_CLOSE_MS). */
  bareAfterCloseMs?: number;
  /** Tests: how long a notify request waits for its answer (default defaults.notify.approve_minutes). */
  noticeApproveMs?: number;
  /** Tests: the least wait between two notify sends (default defaults.notify.gap_seconds). */
  noticeGapMs?: number;
  stateDir?: string;
  /** Executable per backend, when not the default on PATH (tests, odd installs). */
  bins?: Partial<Record<BackendName, string>>;
  /** Print-mode Claude: when a start's blocked connectors are counted (BrainOptions.blockedCheckMs). Tests. */
  blockedCheckMs?: number;
  /** Claude Code's projects folder, for placing transcripts before a resume (brain.ts). `true` means the
   *  real one; absent (tests) means no placement and no fresh start for a lost conversation. */
  transcripts?: true | string;
  /** Tests: the home folder where pi keeps its sessions (default the real one). */
  cliHome?: string;
  env?: NodeJS.ProcessEnv;
  /** What `~/.angelia/env` holds. Kept here and never put in `process.env`: a child gets only the
   *  variables its own profile's capabilities declare (core/env.ts). */
  secrets?: Record<string, string>;
  /** The API token for one chat's agent (api/server.ts), put in its environment as ANGELIA_API_TOKEN. */
  sessionToken?: (key: string, epoch: number) => string;
  /** Why a profile's agent may not start (capabilities/compile.ts, launchCheck): never compiled, or a
   *  protection its last compile wrote is gone. Asked before a session starts; anything listed stops it. */
  /** Why the profile's agent may not start; `start`: it is about to (it may write, refreshFloor), else a question that writes nothing. */
  launchGuard?: (profile: string, start?: boolean) => string[];
  /** Why a profile's agent could reach the owner's token or step out of its sandbox (daemon.ts,
   *  originSandboxRefusal), or undefined when it runs sandboxed with the token closed. Absent: no
   *  turn-origin grant is ever given (fail closed). */
  originGuard?: (cfg: Config, profile: string) => string | undefined;
  log?: (line: string) => void;
  /** The self-awareness prompt for a profile, by name (self.ts). Absent in tests: agents get none. */
  selfPrompt?: (profileName: string) => string;
  /** /restart. check() loads the routing table and returns its error, if any; launch() starts the
   *  detached restart. Absent in tests and anywhere the daemon cannot restart itself. */
  restart?: {
    check(): string | undefined; launch(key: string): void;
    /** The table's changes since the owner last accepted it, one line each (`angelia accept --check`);
     *  throws when that cannot be told. accept() takes the table, only while its changes still have the
     *  fingerprint given (instance/accepted.ts); returns its error, if any. */
    wider?(): { lines: string[]; fingerprint: string }; accept?(fingerprint: string): string | undefined;
  };
  /** /reload and `angelia reload`: the changed table taken with no restart (instance/live-table.ts). Absent: refused. */
  reload?: ReloadOption;
  /** Tests: how long the line about a live table waits for the idle sessions to end (RELOAD_SETTLE_MS), and how
   *  long a message waits for a session of the old table that is busy by itself (OLD_SESSION_WAIT_MS). */
  reloadSettleMs?: number;
  oldSessionWaitMs?: number;
  heldRetryMs?: number; // tests: compileHeld's one try again (5 s)
  /** defaults.unmatched: onboard. Makes the profile and route for a new chat, adds them to the live
   *  config, and returns the new profile's name and the prompt for its first turn (onboard.ts). */
  onboard?: (i: Inbound, chatName?: string) => Onboarded | Promise<Onboarded>;
  /** `angelia profile connect`: a profile armed for the next new chat on a platform (instance/connect.ts).
   *  armed() names the profile armed for it now, if any, who may use the arm, and the mention a group
   *  message needs; bind() routes the chat to it and returns its name and the short preface of the first
   *  turn. Absent: unknown chats are handled as before. */
  connect?: {
    armed(platform: Platform): { profile: string; owners: string[]; mention?: 'required' | 'any'; at?: number } | undefined;
    bind(i: { platform: Platform; chat: string }, chatName?: string): Onboarded | Promise<Onboarded>;
  };
  /** `angelia profile new`. Absent: refused. */
  newProfile?: NewProfileOption;
  /** Tests: NEW_GROUP_MS, shorter. */
  newProfileMs?: number;
  /** /backend: moves a profile or route to another CLI in the table, compiled, and in the live config (switch-backend.ts). */
  switchBackend?: (profile: string, backend: BackendName, route?: Pick<Route, 'platform' | 'chat' | 'thread'>) => Switched | Promise<Switched>;
  /** /always: adds one approve rule to a profile's permissions in the table, accepted, and in the live
   *  config (instance/approve-rule.ts). False when the rule was there already. */
  addApproveRule?: (profile: string, rule: string) => boolean | Promise<boolean>;
  /** /role customer: opens a profile's one chat to everyone in it, with the customer role's limits, in
   *  the table, compiled, accepted and in the live config (instance/set-role.ts). */
  makeCustomer?: (profile: string, route: Pick<Route, 'platform' | 'chat' | 'thread'>, check?: boolean) => MadeCustomer;
  /** What a backend offers for /model and /effort (catalog.ts); a test passes its own. */
  catalog?: (backend: BackendName, bin: string | undefined, env: NodeJS.ProcessEnv) => Promise<Catalog>;
  /** Loaded in-process plugin registry (P0 plugin loader). */
  plugins?: PluginRegistry;
  /** Owner-confirmed plugin config edit for plugin chat commands (instance/plugin-config.ts). */
  setPluginConfig?: (opts: {
    pluginId: string;
    scope: 'route' | 'profile' | 'instance';
    profile: string;
    route?: Pick<Route, 'platform' | 'chat' | 'thread'>;
    value: boolean | Record<string, unknown> | null;
  }) => { path: string } | void;
}

/** `sent`: the lines posted into the chat past the agent since its last turn, already taken from the
 *  notes, so a retry carries them again. */
/** `midturnFollow`: the turn is the one Claude Code runs by itself for chat messages typed into the turn
 *  before it, which that turn did not take (followAbsorbed): no no-answer line, nothing said when none ran. */
/** One permission a plugin's turn may use once (DaemonRuntime.turn, `grant`). It lives in the options of that
 *  turn alone, and the first try takes it out of them (runTurn): no other turn, and no other try, has it. */
interface TurnGrant { digest: string; tool: string; plugin: string; used?: true; /** Why the session could not have it as the turn began (Brain.grantBlock). */ held?: string }
/** `apiRetries`: the tries after an API error made so far (defaults.api_retry_minutes); `retried`: the one under a fresh id. */
/** `brief`: the brief of a new session this turn starts with (takeBrief), kept so a retry carries it again. */
type TurnOptions = { bare?: boolean; sentItems?: Pick<OriginItem, 'kind' | 'sender' | 'own_lines'>[]; preface?: string; brief?: string; retried?: boolean; resending?: boolean; apiRetries?: number; mcpRelaunched?: boolean; mcpFirstAnswer?: string; follow?: AsyncGenerator<BrainEvent>; midturnFollow?: boolean; items?: Inbound[]; sent?: string; given?: () => void; grant?: TurnGrant };

/** A chat's id with no server part: the person's, in a direct chat. */
const bareId = (chat: string): string => chat.replace(/@.*$/, '');
const DROP_LOG_MS = 10 * 60_000;
export const ALWAYS_FAILED_LINE = 'Nothing changed: the rule could not be added. The daemon log says why; you can add it under the profile\'s permissions.approve in routing.yaml by hand, then /restart confirm.';
/** A bind that failed, in a DM: the reason is in the daemon log, never in the chat. */
export const CONNECT_FAILED_LINE = 'Could not connect this chat to its agent. The daemon log says why.';
/** How far before the arm an add's time may say it was and still use it (see joined). */
const JOIN_CLOCK_SLACK_MS = 60_000;
/** A failed onboarding, in the chat: a fixed line. The error (a lock's pid, an fs error's path) goes to
 *  the daemon log only (review fix C3). */
export const ONBOARD_FAILED_LINE = 'Could not set up an agent for this chat. The daemon log says why.';
/** Messages that may wait behind a chat's running turn. Past it, the chat is told once, and the rest dropped. */
const QUEUE_MAX = 10;
/** The line in front of a turn typed again after an API error: the first try may have done part of
 *  the work (a message sent, a file written, a commit) before the call failed. */
export const RETRY_PREFACE = '[Angelia: this message is typed again, because an API call failed on the try before. Check what is already done (messages sent, files changed, commits made), then carry on from there. Do not do it twice.]';
/** Is a turn's preface only the fixed lines its retries put there, one or both? */
export const fixedPreface = (p: string): boolean => p.split('\n\n').every((x) => x === RETRY_PREFACE || x === MCP_RETRY_PREFACE);
/** Said in the chat when the first retry after an API error failed too, before the longer waits. */
export function apiRetryLine(waits: number[]): string {
  const words = waits.map((m) => (m < 1 ? 'under a minute' : `${Math.round(m)} minute${Math.round(m) === 1 ? '' : 's'}`));
  return `The AI service failed again. Angelia tries your message again in ${words.length > 1 ? `${words.slice(0, -1).join(', ')}, then ${words.at(-1)}` : words[0]}. Messages you send now wait until then; /stop cancels.`;
}
/** Requests one turn may have refused by the profile's levels (permissions) before the turn is stopped. */
const AUTO_DENY_MAX = 10;
/** A scheduled turn Angelia itself ended or did not start: English in the log, the chat's language in the chat. */
class ScheduledError extends Error { constructor(readonly why: ScheduledWhy) { super(LINES.en.scheduledWhy(why)); } }
/** The rule a job's own session names for an `ask` its grants do not cover (gateDecision). */
const NOT_GRANTED = 'not granted';
/** How long a stop waits for the job sessions it ends to tell their chats. */
const JOB_SESSION_STOP_MS = 10_000;
/** Requests one turn may have approved by the profile's levels; past it the rest of the turn is asked. */
const AUTO_APPROVE_MAX = 50;
/** A bare "yes" or "no", and a press on a request's button, answers a request only when the request
 *  was in the chat this long before. Under it, the answer may have been meant for something else (a
 *  question from a person, the request before) while this request appeared under the owner's thumb.
 *  Messages are stamped in whole seconds, so for a typed word the wait is three to five seconds. */
const BARE_ANSWER_MIN_MS = 3000;
/** After a request of a chat ended with no answer from the chat (it timed out, was answered in the app
 *  or the pane, its turn ended), a bare word answers nothing in that chat for this long. A "yes" typed
 *  for that request on a phone with no network is sent, and stamped by the platform, when the phone is
 *  back: by then the next request may have been in the chat for minutes, and no time on the message
 *  tells the two apart. A reply to the request's message, "yes <id>" and a button name their request,
 *  so they are taken as always.
 *  The time alone would not do: a request waits ten minutes, so one posted right after the close is
 *  still open when the time is up, and the late word would land on it then. So a request that was
 *  posted inside this time, or was open beside the one that ended, takes no bare word for as long as
 *  it waits (`noBare` on its posted record). */
const BARE_AFTER_CLOSE_MS = 3 * 60_000;
/** Request lines remembered per chat, so a reply to one is known for what it is. */
const LINES_MAX = 100;
/** Answers to turns an agent started by itself (tmux mode: a background task ended) that one chat gets
 *  in an hour. Past it they are held back, and the chat is told once: a loop of notifications in a
 *  session must not flood a group. */
const SELF_PER_HOUR = 6;
/** The same for turns only teammates' messages started (each report a teammate sends the lead): their
 *  own count, as a team of several sends many in an hour. A turn only idle notes started counts here
 *  too: nothing bounds how often a busy team sends them. */
const TEAMMATE_PER_HOUR = 30;
/** tmux mode (ADR 0018): a chat hears WOKEN_LINE at most once in this time. */
export const WOKEN_LINE_MS = 30 * 60_000;
/** Slack for the clocks of the transcript's rows and the daemon's, when a post is held to a woken turn. */
const WOKEN_SLACK_MS = 500;
/** What one chat's held-back answers may be, both caps together; past either the oldest go. */
const HELD_MAX = 20;
const HELD_CHARS = 20_000;
/** A sender who is not an owner went over max_in_per_hour: said at most once an hour. */
export const SENDER_LIMIT_LINE = 'Too many messages. Wait up to one hour, then try again.';
const BUSY_LINE = 'Still working through earlier messages in this chat, so this one was not taken. Send it again when I have answered.';
/** Messages one chat's agent may send another profile's chat in an hour. */
const PEER_PER_HOUR = 30;
/** Two chats as one key, either way round. */
const peerPair = (a: string, b: string): string => [a, b].sort().join('\n');
/** Quiet this long between two chats' agents, and their back-and-forth count starts again. */
const PEER_ROW_QUIET_MS = 3600_000;
/** Said once in the chat whose agent reached defaults.peer_in_a_row. */
export function peerRowLine(max: number): string {
  return `This chat's agent and another profile's agent sent each other ${max} messages back and forth with no person writing, so Angelia stopped their messages. Write here, or in the other chat, and they can go on.`;
}

/** inbound -> route -> gate -> command or turn -> deliver. One instance per daemon. */

/** The file and size of the messages told their turn joined other work (Orchestrator.joinedTold). */
const JOINED_TOLD_FILE = 'joined-told.json';
const JOINED_TOLD_MAX = 500;
/** One message, the same through a restart (no platform id is kept for every message): a hash of its chat,
 *  sender, time and text. */
function joinedId(i: Inbound): string {
  return createHash('sha256').update(JSON.stringify([i.platform, i.chat, i.thread ?? '', i.sender, i.at ?? 0, i.text])).digest('hex').slice(0, 32);
}

/** The stop checks a brain writes for its Stop hook: with each script's hash, or the hook refuses to run it. */
export function brainStopChecks(checks: readonly ResolvedStopCheck[]): NonNullable<BrainOptions['stopChecks']> {
  return checks.map((c) => ({ script: c.script, sha256: c.sha256, dir: c.dir, config: c.config }));
}

export class Orchestrator {
  readonly map: SessionMap;
  /** The lines posted into each chat past its agent (session/notes.ts). */
  private readonly notes: ChatNotes;
  private queue = new KeyedQueue();
  private get brains() { return this.pool.brains; }
  private get background() { return this.pool.background; }
  private get era() { return this.pool.era; }
  private get handoffEra() { return this.pool.handoffEra; }
  /** Permission dialogs in a chat's pane that no relayed request accounts for (screen-asks.ts): told, never answered. */
  private readonly screen: ScreenAsks;
  /** Set by cutTurns: the daemon stops. No turn starts from here on. */
  private stopping = false;
  /** When each chat last messaged each other chat (reach). */
  private peerSends = new Map<string, number[]>();
  /** The restarts each adopted turn's message was carried through so far (cut-turns.ts, MAX_RECOVERIES). */
  private recovered = new WeakMap<Inbound, { n: number; at: number }>();
  /** Chats whose turn waits to be tried again after an API error: at a stop, cut, never adopted. */
  private retryWaiting = new Set<string>();
  /** Chats whose turn was ended at the recovery cap and not yet told so: owed the cut line at a stop. */
  private capOwed = new Set<string>();
  /** Turns not followed at the recovery cap (or carried waiting-only): their waiting messages go to the
   *  next daemon if a stop comes before they run. */
  private capWaiting = new Map<string, AdoptTurn>();
  /** Messages in a row between two chats with no person writing in either, by the pair (peerPair); `told`:
   *  the chat whose agent was refused at the limit heard so (defaults.peer_in_a_row). */
  private peerRow = new Map<string, { n: number; told: boolean; last: string; at: number }>();
  /** Chats told their queue is full, until one message gets in again. */
  private busyTold = new Set<string>();
  /** Messages in for each profile and non-owner sender in the last hour (max_in_per_hour). */
  private inQuota: SenderQuota;
  /** When each profile and sender key was last told it is over the limit. Told again only an hour
   *  later: with a sliding window, one message gets through each time an old one leaves it. */
  private limitTold = new Map<string, number>();
  /** When a sender in a chat was last told that no handler ran for a reply (pluginNotRunTold). */
  private pluginOffTold = new Map<string, number>();
  private readonly now: () => number;
  private unmatchedNotified = new Map<string, number>();
  /** The profiles, with the connectors their start named as blocked, whose owner heard that a start
   *  blocked fewer connectors than it drops (connectorsShort): set once the notice was sent. And the
   *  ones whose notice is on its way. */
  private connectorsShortTold = new Set<string>();
  private connectorsShortSending = new Set<string>();
  /** Drop lines per chat and reason: when the last one was written, and how many were held back since. */
  private drops = new Map<string, { at: number; held: number }>();
  /** The grants /restart last listed per chat, so /restart confirm accepts only what the owner saw. */
  private shownWider = new Map<string, string>();
  /** B062: which owner heard of which dead connector in the last 24 hours (kept through a restart). */
  private connectorNotices!: TimedMarks;
  /** B062: per chat, the connectors a relaunch did not bring back: no other relaunch for 6 hours, or
   *  until a call of theirs works (review fix H4). */
  private mcpCooldown!: TimedMarks;
  /** B062 review fix M2: a server seen dead only in failedMcpServers that a relaunch was spent on. No
   *  other relaunch for it until its tools are listed again or a call of it works (liveConnectors); the
   *  30 days only keep the file small. */
  private mcpDeltaBlock!: TimedMarks;
  /** Clients watching the chats live (the API's event stream), and the message each chat's running
   *  turn answers, so a permission answered from a client can tell the chat it was. */
  private listeners = new Set<ChatListener>();
  private running = new Map<string, Inbound>();
  /** Per chat, the running turn's origin (GET /turn-origin): its id, start, CLI, and every message
   *  taken into it, each with its kind as the daemon knows it (never from the message's text). */
  /** `pending`: the CLI has not shown yet that this turn's prompt was typed into an idle session
   *  (refreshOrigin); `brain`: the brain the turn was typed into, asked for that proof. */
  private origins = new Map<string, { i: Inbound; turn: string; started: string; backend: string; items: OriginItem[]; pending: boolean; brain?: Brain; joinedSeen?: boolean }>();
  /** Per chat, what went into its CLI session since this daemon saw it begin (a grant needs it clean). */
  private readonly sessionLedger = new SessionLedger();
  /** Each CLI process's turn secret (ANGELIA_TURN_SECRET): a grant and its check need it. */
  private readonly turnSecrets = new WeakMap<Brain, string>();
  /** Job turns running in a new session of their own (`session: new`), by chat and job: one each at a time. */
  private readonly jobSessions = new Map<string, { stop(why: ScheduledWhy): void; done: Promise<void>; name?: string }>();
  /** One-use grants bound to a running turn whose messages are all an owner's (POST /turn-origin/grant). */
  readonly grants = new GrantBook();
  private readonly chatInfos = new ChatInfos((platform) => this.senders[platform], (l) => this.log(l));
  /** tmux mode: per chat, the messages being typed into its running turn (intoTurn), as one chain, so
   *  they go in, or into the queue, in the order they came; and how many wait in it. */
  private intoTurnChain = new Map<string, Promise<void>>();
  /** Per chat, the messages typed into its running turn, in order, with the id of the `turn` event
   *  each got: answered by that turn (or the next one Claude Code runs for those it did not take). */
  private intoTurnTaken = new Map<string, { i: Inbound; turn: string }[]>();
  /** The messages that came through handle() as a chat's own turn: only such a running turn takes
   *  more messages (not a job's, a watch's, `angelia turn`'s, a peer's or the app's). */
  private chatTurns = new WeakSet<Inbound>();
  /** Turns a plugin asked for with `midturn` (DaemonRuntime.turn): another such turn may go into one. */
  private midturnTurns = new WeakSet<Inbound>();
  /** Chats whose turn that just ended sent its answer to another chat (answerTo): for afterTurn and turn-end. */
  private turnMoved = new Map<string, string>();
  /** Chats whose turn that just ended was asked to move its answer (answerTo) and did not: why (AnswerNotMoved). */
  private turnNotMoved = new Map<string, AnswerNotMoved>();
  /** Where each chat's last turn moved its answer (answerTo), for the turn-end of the messages typed into it. */
  private movedLast = new Map<string, string | undefined>();
  /** Each chat's running turn id, for the `turn` event of a message typed into it. */
  private turnIds = new Map<string, string>();
  /** Set at shutdown: a message waiting for a safe moment in the running turn is dropped, never typed. */
  private closingDown = false;
  /** Live brain drops triggered by plugin disable writes (L2), awaited at shutdown. */
  private readonly pendingDrops = new Set<Promise<void>>();
  /** Settles when cutTurns has run (a message held for a running turn waits for it at a stop). */
  private cutMade!: () => void;
  private cut = new Promise<void>((r) => { this.cutMade = r; });
  /** cutTurns has run once: never set back (shutdown() sets `stopping` back, for reuse). */
  private cutDone = false;
  /** Turns restoreTurns took back whose reader has not started yet (the chat's platform is not up):
   *  a second stop before then writes them back as they are (cutTurns). */
  private pendingAdopt = new Map<string, AdoptTurn>();
  /** Of those, the ones whose waiting messages are in the queue already. */
  private pendingQueued = new Set<string>();
  /** What the last cutTurns wrote for the next daemon: a message that comes in before the adapters stop
   *  joins its chat's entry (atStop). */
  private cutAdopt: AdoptTurn[] = [];
  /** The cut list this stop wrote, and the chats with a request open as it began (cutTurns, atStop). */
  private cutKeys: string[] = [];
  private askedAtStop = new Set<string>();
  /** Messages waiting for a moment in a running turn that a restart took along to the next daemon (cutTurns). */
  private carried = new WeakSet<Inbound>();
  /** An id per chat message, for the brain to know a message pressed into a turn as that one (TurnFlags.msg). */
  private msgIds = new WeakMap<Inbound, string>();
  /** Messages queued again because the turn they were typed into failed: never a second time. */
  private retyped = new WeakSet<Inbound>();
  /** Chats whose running turn had a permission request denied (from the chat, the app, the pane, or by
   *  the timeout): a turn that then ends with nothing to say is told so, not left silent. */
  private denied = new Set<string>();
  /** Messages told their turn joined other work (JOINED_OTHER_LINE), by joinedId: once per message, kept in
   *  the state folder (joined-told.json) so a restart never tells one again. The last JOINED_TOLD_MAX. */
  private joinedToldSet?: Set<string>;
  private get joinedTold(): Set<string> {
    if (!this.joinedToldSet) {
      const data = readKept(join(this.stateDir, KEPT_DIR, JOINED_TOLD_FILE), 256 * 1024, (x) => Array.isArray((x as { ids?: unknown } | null)?.ids), (l) => this.log(l)) as { ids: unknown[] } | undefined;
      this.joinedToldSet = new Set((data?.ids ?? []).filter((x): x is string => typeof x === 'string'));
    }
    return this.joinedToldSet;
  }
  /** Messages with no time told the joined line: by object only, never kept (their id is not unique). */
  private joinedToldHere = new WeakSet<Inbound>();
  private wasToldJoined(i: Inbound): boolean {
    return i.at === undefined ? this.joinedToldHere.has(i) : this.joinedTold.has(joinedId(i));
  }
  private tellJoined(i: Inbound): void {
    if (i.at === undefined) { this.joinedToldHere.add(i); return; }
    const id = joinedId(i);
    const told = this.joinedTold;
    told.add(id);
    while (told.size > JOINED_TOLD_MAX) told.delete(told.values().next().value!);
    try { writeKept(join(this.stateDir, KEPT_DIR, JOINED_TOLD_FILE), { ids: [...told] }); } catch (e) { this.log(`joined-told.json not written: ${(e as Error).message}`); }
  }
  /** The message each chat's last turn answered: where a late answer of that turn goes (unasked). */
  private lastTurn = new Map<string, Inbound>();
  /** When each chat got an answer to a turn its agent started by itself, in the last hour, and when it
   *  was last told that more are held back (SELF_PER_HOUR). */
  private selfSent = new Map<string, { at: number[]; toldAt: number }>();
  /** The same for answers to teammates' messages (TEAMMATE_PER_HOUR). */
  private teammateSent = new Map<string, { at: number[]; toldAt: number }>();
  /** Per chat (chatKey), when its own agent last posted to it (`angelia send`, `send-media` with the
   *  chat's token): a woken turn during which it did is answered (wokenLine). */
  private agentPostedAt = new Map<string, number>();
  /** Per chat, the agent's own posts made during its running turn, kept for the brief at the turn's end (keepPost). */
  private postsDuringTurn = new Map<string, string[]>();
  /** Chats whose idle reset is stopping the old CLI or running plugin hooks now (a /stop drops the turn). */
  private resetting = new Set<string>();
  /** The turn each chat prepares now (plugin hooks, a held compile, the CLI's start), until its prompt goes to
   *  the agent. `cut`: the chat took it back (cutPrepared), so it never does. */
  private readonly preparing = new Map<string, { cut: boolean }>();
  /** Per chat, what an idle reset changed besides the map (idleReset), put back if its turn does not run. */
  private undoState = new Map<string, { ledger: ReturnType<SessionLedger['snapshot']>; brief?: string }>();

  /** Per chat, when it last heard WOKEN_LINE (WOKEN_LINE_MS). */
  private wokenToldAt = new Map<string, number>();
  /** Per chat, a woken turn that ended while a turn of the chat's ran (when it began): its line waits
   *  for that turn's end (turnOnce). */
  private wokenPending = new Map<string, number>();
  /** Per chat, the answers those caps held back, oldest first, and how many were dropped for room. In
   *  memory only: a restart loses them. */
  private held = new Map<string, { list: { teammate: boolean; text: string }[]; dropped: number }>();
  /** Each chat's open permission requests by full id, so an answer by prefix (the chat's `y abcde`)
   *  is evented under the id the client was given, and a client that connects later can list them. */
  private asks = new Map<string, Map<string, WaitingPermission>>();
  /** Per chat, the turn the agent started by itself whose requests came last (SelfPermission.turn), and
   *  how many of them its levels approved and refused: the caps of a chat turn, per such turn. */
  private selfCounts = new Map<string, { turn: number; approved: number; denied: number }>();
  /** When each open request's line reached the chat: by this machine's clock, and by the platform's own
   *  where the send gave one (Telegram), which is the clock the messages that answer it are stamped by.
   *  A request whose line never did (an app turn's, a send that failed) is not here, and no bare "yes"
   *  answers it: nobody in the chat has read it. `noBare`: it was posted while, or open when, another
   *  request of the chat ended with no answer from the chat (BARE_AFTER_CLOSE_MS): never a bare word. */
  private posted = new WeakMap<WaitingPermission, { local: number; platform?: number; noBare?: true }>();
  /** The requests whose line was handed to the chat's adapter (it may carry buttons there): only for
   *  these is the adapter told when the request is over. An app turn's request never touches the chat. */
  private shown = new WeakMap<WaitingPermission, Promise<void>>();
  /** Per chat: the message id of every request line sent there (and of a long request's full text, sent
   *  just before its line), and the request it is the line of. Kept after the request is over, so a
   *  reply to its line is told it is too late; LINES_MAX a chat. Empty after a restart, as the requests are. */
  private lines = new Map<string, Map<string, string>>();
  /** Per chat: when a request shown there last ended with no answer from the chat (BARE_AFTER_CLOSE_MS). */
  private closed = new Map<string, number>();
  /** The plan's usage each profile's CLI last reported (Brain.usage), by `profile backend`: /status
   *  shows it while the session is cold too. */
  private usage = new Map<string, PlanUsage>();
  /** Per chat, the message a usage limit stopped, offered for /resend once its reset time is known, and
   *  the timer once the owner said yes. In memory only: a restart loses the offer. */
  private resends = new Map<string, { i: Inbound; name: string; at: number; timer?: NodeJS.Timeout }>();
  /** Every permission decision, per profile, on disk (session/decisions.ts): /log, the daily cap. */
  private readonly decisions: DecisionLog;
  /** The "always allow" offers made, per profile (session/decisions.ts, OfferedFile): never made twice. */
  private readonly offered: OfferedFile;
  /** What the decision log needs of an asked request when it ends: its profile, and whether the
   *  profile's default level asked it (no rule), with the kind of approve rule it falls under. */
  private askMeta = new WeakMap<WaitingPermission, AskMeta>();
  /** Per chat, the requests that ended with no answer (timed out, or died with the CLI), by digest, newest last: what
   *  a plugin's grant can be for (lateAsks). `under`: askedUnder then. In memory only: a restart forgets them. */
  private unanswered = new Map<string, LateAsk[]>();
  /** Open requests on disk (session/asks-file.ts), and the ones read back at the start that no session
   *  has offered again yet, per chat and id. */
  private readonly asksFile: AsksFile;
  private restoredAsks = new Map<string, Map<string, StoredAsk>>();
  /** Per chat, the requests that ask exactly what an open one asks, by that one's id: answered with it. */
  private joins = new Map<string, Map<string, Joined[]>>();
  /** The chats' last messages (session/recent.ts), for the brief of a new session; and per chat, the
   *  brief its next turn starts with (/backend, a lost conversation found after the turn began). */
  private readonly recent: RecentLog;
  /** Per chat, why its next turn starts a new session that gets a brief; the brief itself is built from
   *  the messages kept when that turn runs, so messages in between are in it too. */
  private briefs = new Map<string, string>();
  /** Per chat, the day it was told that the profile's daily cap on approvals was reached. */
  private capTold = new Map<string, string>();
  /** Per profile, the day the cap was last logged as reached (overDailyCap). */
  private capLogged = new Map<string, string>();
  private log: (line: string) => void;
  /** The state folder (~/.angelia, or a test's). */
  private readonly stateDir: string;
  /** defaults.hold_unmatched_minutes: messages no route knew yet, kept until one does. */
  private readonly heldUnmatched: HeldUnmatched;
  private readonly histories: ChatHistories;
  private readonly questioner: Questions;
  /** Session notes (core/memory): its tick runs each minute until shutdown. */
  private readonly memoryTick: NodeJS.Timeout;
  private readonly memory: Memory;

  /** `angelia memory dream`: one profile's dream now; undefined for a profile that does not exist. */
  dreamMemory(profile: string): Promise<DreamResult> | undefined {
    return Object.hasOwn(this.cfg.profiles, profile) ? this.memory.dream(profile) : undefined;
  }
  private readonly pool: BrainPool;
  private readonly outbound: Outbound;
  /** `angelia notify` requests waiting for their requester's answer, and the ledger (core/notices.ts). */
  private readonly notices: NoticeBook;
  /** The sessions still on the table before the last live change, and /reload itself (ADR 0028). */
  private readonly oldSessions: OldSessions;
  private readonly tableReload: TableReload;
  /** The counter in each chat's API token (session/epochs.ts); only where tokens are given. */
  private readonly epochs?: ChatEpochs;
  /** The chats whose background work went with their old session, since tableLive last looked. */
  private readonly workCut = new Set<string>();
  private readonly telling = new Set<string>(); // profiles whose owner is being told (compileHeld)
  private readonly starting = new Set<string>(); // chats whose start has not passed the launch guard yet
  /** A table went live since the start: only then can what was let in before it need a second look. */
  private tableMoved = false;
  /** `angelia profile new` after its yes (core/new-profile.ts). */
  private readonly newProfiles: NewProfiles;
  /** The reply relay's posts, one after another in each chat, so a recipient's lines keep their order. */
  private readonly relayChains = new Map<string, Promise<void>>();
  private readonly chatCommands: ChatCommands;
  private readonly senders: Partial<Record<string, Sender>>;
  private readonly turnOverrides = new Map<string, { model?: string; effort?: Profile['effort']; system?: string }>();
  /** Base model/effort (after `customizeBrain`) and plugin system override each Brain was constructed with. */
  private readonly brainState = new WeakMap<Brain, { baseModel?: string; baseEffort?: Profile['effort']; system?: string }>();
  private readonly turnAnswers = new Map<string, string>();

  constructor(private readonly cfg: Config, senders: Partial<Record<string, Sender>>, private readonly opts: OrchestratorOptions = {}) {
    // Plugin platform senders are looked up at send time: one registered in onStart has a sender, and
    // a plugin that failed since loses its own. Core senders always win. `senders` is kept by reference,
    // never copied: the daemon builds the orchestrator first and adds WhatsApp and Telegram to this same
    // object once they connect (0.4.24 copied it, and no chat could be answered).
    const base: Partial<Record<string, Sender>> = senders;
    const plugins = opts.plugins;
    this.senders = plugins
      ? new Proxy(base, {
          get: (t, p) => (typeof p === 'string' ? (Object.hasOwn(t, p) ? t[p] : plugins.platformSenders()[p]) : undefined),
          has: (t, p) => typeof p === 'string' && (Object.hasOwn(t, p) || Object.hasOwn(plugins.platformSenders(), p)),
          ownKeys: (t) => [...new Set([...Object.keys(plugins.platformSenders()), ...Object.keys(t)])],
          getOwnPropertyDescriptor: (t, p) => {
            if (typeof p !== 'string') return undefined;
            const value = Object.hasOwn(t, p) ? t[p] : plugins.platformSenders()[p];
            return value === undefined ? undefined : { value, enumerable: true, configurable: true, writable: true };
          },
        })
      : base;
    this.now = opts.now ?? Date.now;
    this.inQuota = new SenderQuota(undefined, this.now);
    const dir = opts.stateDir ?? join(homedir(), '.angelia');
    this.stateDir = dir;
    this.log = opts.log ?? (() => {});
    const marks = (file: string) => ({
      read: () => readKept(join(dir, KEPT_DIR, file), 64 * 1024, (x) => typeof (x as { at?: unknown } | null)?.at === 'object', (l) => this.log(l)),
      write: (data: unknown) => writeKept(join(dir, KEPT_DIR, file), data),
    });
    this.connectorNotices = new TimedMarks(MCP_NOTICE_MS, marks('mcp-notices.json'), () => this.now());
    this.mcpCooldown = new TimedMarks(MCP_COOLDOWN_MS, marks('mcp-cooldown.json'), () => this.now());
    this.mcpDeltaBlock = new TimedMarks(30 * 24 * 3600_000, marks('mcp-delta-block.json'), () => this.now());
    this.heldUnmatched = new HeldUnmatched(dir, cfg.defaults.hold_unmatched_minutes ?? 0, (l) => this.log(l), this.now);
    this.map = new SessionMap(join(dir, 'sessions.json'), (line) => this.log(line), (key) => { const p = this.profileFor(key); return p && p.role === 'customer'; });
    this.notes = new ChatNotes(join(dir, 'posted-lines.json'), (line) => this.log(line));
    const nd = cfg.defaults.notify;
    this.notices = new NoticeBook({
      file: join(dir, 'notify.jsonl'), dailyCap: nd.daily_cap, profileCap: (p) => this.cfg.profiles[p]?.notify?.daily_cap ?? nd.daily_cap,
      gapMs: opts.noticeGapMs ?? nd.gap_seconds * 1000, approveMs: opts.noticeApproveMs ?? nd.approve_minutes * 60_000,
      replyMs: nd.reply_hours * HOUR_MS, relayPerHour: nd.relay_per_hour, relayPerChatHour: nd.relay_per_chat_hour,
      onExpire: (n) => void this.noticeTold(this.chatOf(n.chat), this.lineTable(n.chat).expired(n), true).catch((e: Error) => this.log(`notify ${n.id} expired line failed: ${e.message}`)),
      log: (l) => this.log(l),
    });
    this.dropOldRelays();
    this.newProfiles = new NewProfiles(new CreationBook(join(dir, 'profile-new.jsonl'), this.now, (l) => this.log(l)), {
      check: (key, name, requester) => void this.newProfileCheck(key, name, requester),
      whatsapp: () => this.senders.whatsapp,
      room: () => { this.newProfileUp(); this.newProfileRoom(); },
      make: (chat, name, owner) => this.opts.newProfile!.make(chat, name, owner),
      replay: () => this.replayHeld(),
      prompt: (profile, chat, name) => this.opts.newProfile!.prompt(profile, chat, name),
      noTmux: (profile) => this.opts.newProfile!.noTmux?.(profile),
      routed: (chat) => this.profileName(`whatsapp:${chat}`),
      queue: (chat, job) => this.queue.enqueue(`whatsapp:${chat}`, job).then(() => {}, (e: Error) => this.log(`first turn failed key=whatsapp:${chat}: ${e.message}`)),
      firstTurn: (chat, profile, preface, text) => {
        const key = `whatsapp:${chat}`;
        return this.turn({ platform: 'whatsapp', chat, sender: 'local', senderName: 'Angelia', text, isGroup: true, mentioned: true, media: [], origin: { kind: 'turn', sender: 'angelia profile new', chat: key } }, key, profile, { preface });
      },
      tell: async (key, line) => { if (this.profileName(key)) await this.noticeTold(this.chatOf(key), line, true); },
      direct: async (jid, line) => { await this.rateFor('whatsapp').acquire(true); await this.senders.whatsapp!.send(jid, line, undefined, { confirm: true, asWritten: true }); },
      lines: (key) => this.lineTable(key),
      log: (l) => this.log(l),
      timeoutMs: opts.newProfileMs ?? NEW_GROUP_MS,
    });
    this.outbound = new Outbound({
      cfg: this.cfg,
      senders: this.senders,
      stateDir: this.stateDir,
      now: this.now,
      opts: this.opts,
      routeOf: (i) => this.resolveRoute(sessionKey(i)),
      profileName: (key) => this.profileName(key),
      profileFor: (key) => this.profileFor(key),
      chatOf: (key) => this.chatOf(key),
      emit: (key, body) => this.emit(key, body),
      spoke: (key) => this.noticeSpoken(key),
      keepSent: (key, text, fromKey, source, own, ownLine) => this.keepSent(key, text, fromKey, source, own, ownLine),
      log: (line) => this.log(line),
    });
    this.pool = new BrainPool({
      cfg: this.cfg,
      transcripts: this.opts.transcripts,
      map: this.map,
      queue: this.queue,
      running: this.running,
      prepareBrain: (key, name, row) => this.prepareBrain(key, name, row),
      makeBrain: (key, name, row, prepared) => this.makeBrain(key, name, row, prepared),
      profileName: (key) => this.profileName(key),
      profileFor: (key) => this.profileFor(key),
      binFor: (profile) => this.binFor(profile),
      log: (line) => this.log(line),
    });
    this.oldSessions = new OldSessions({
      stateDir: dir, pool: this.pool, queue: this.queue, running: this.running, env: () => this.childEnv().env, log: (l) => this.log(l),
      now: this.now,
      ended: (key, x, tasks) => this.oldSessionEnded(key, x, tasks),
      overdue: (key, x, min) => this.oldSessionOverdue(key, x, min),
    });
    if (opts.sessionToken) {
      this.epochs = new ChatEpochs(dir, (l) => this.log(l));
      this.syncEpochs();
    }
    this.tableMoved = this.map.keys().some((k) => !!this.oldSessions.get(k));
    this.tableReload = new TableReload({
      opt: opts.reload, stateDir: dir, notices: this.notices, now: this.now,
      limit: (key) => (LIMITS as Record<string, number>)[parseSessionKey(key).platform] ?? 4000, own: (key, at) => this.ownPlace(key, at),
      lines: (key) => this.lineTable(key), form: (key) => this.answerForm(key), profileName: (key) => this.profileName(key),
      post: (n, text) => this.postPreview(n, text),
      tell: (key, text, list) => (list ? this.outbound.post(this.chatOf(key), text, false, false, undefined, true, false, true, true).then(() => {}) : this.noticeTold(this.chatOf(key), text, true)).catch((e: Error) => this.log(`table line failed key=${mask(key)}: ${e.message}`)),
      applied: (a) => this.tableLive(a), busy: async () => { const was = new Set((await Promise.all(Object.keys(this.cfg.profiles).map(async (p) => ((await this.profileBusy(p)) ? [p] : [])))).flat()); return (p) => was.has(p) || this.busyNow(p); }, answerer: (key) => this.tableAnswerer(key), place: (key, who) => this.tablePlace(key, who), tellOwner: (line) => this.tellOwner(line), log: (l) => this.log(l),
    });
    this.histories = new ChatHistories({
      cfg: this.cfg,
      map: this.map,
      opts: this.opts,
      routeOf: (key) => this.resolveRoute(key),
      profileFor: (key) => this.profileFor(key),
      binFor: (profile) => this.binFor(profile),
      childEnv: (profileName) => this.childEnv(profileName),
      log: (line) => this.log(line),
    });
    this.questioner = new Questions({
      cfg: this.cfg,
      map: this.map,
      opts: this.opts,
      chatKey: (key) => this.chatKey(key),
      routeOf: (i) => this.resolveRoute(sessionKey(i)),
      profileName: (key) => this.profileName(key),
      peerAllowed: (kind, from, to) => this.peerAllowed(kind, from, to),
      binFor: (profile) => this.binFor(profile),
      childEnv: (profileName) => this.childEnv(profileName),
      notify: (key, text) => this.notify(key, text),
      people: (p, chat) => this.senders[p]?.people?.(chat),
      log: (line) => this.log(line),
    });
    const memory = this.memory = new Memory({
      cfg: () => this.cfg,
      stateDir: dir,
      log: (line) => this.log(line),
      profileOf: (key) => this.profileName(key),
      oneShot: (p, prompt, o) => this.questioner.oneShot(p, prompt, o),
      sessions: () => this.map.file(),
      now: () => this.now(),
    });
    this.map.onLeave = (k, row) => memory.sessionLeft(k, row);
    // Another session, or back in an old one: a yes that comes now was for what the other one asked.
    this.map.onEnter = (k, id) => { this.unanswered.delete(k); memory.sessionBack(k, id); };
    this.memoryTick = setInterval(() => { void memory.tick(this.now()); }, 60_000);
    this.memoryTick.unref();
    this.decisions = new DecisionLog(dir, { log: (line) => this.log(line), now: this.now });
    this.offered = new OfferedFile(dir, (line) => this.log(line));
    this.asksFile = new AsksFile(dir, (line) => this.log(line));
    this.recent = new RecentLog(dir, (line) => this.log(line));
    this.chatCommands = new ChatCommands({
      cfg: this.cfg,
      map: this.map,
      pool: this.pool,
      recent: this.recent,
      briefs: this.briefs,
      opts: this.opts,
      routeOf: (key) => this.resolveRoute(key),
      profileFor: (key) => this.profileFor(key),
      binFor: (profile) => this.binFor(profile),
      childEnv: (profileName) => this.childEnv(profileName),
      reply: (i, text) => this.reply(i, text),
      log: (line) => this.log(line),
      onBackendSwitch: async (keys, from, to, sender, sourceKey) => {
        if (!this.opts.plugins) return [];
        const notes: string[] = [];
        for (const k of keys) {
          const route = this.resolveRoute(k);
          const profile = this.profileFor(k) ?? (route ? this.cfg.profiles[route.profile] : undefined);
          if (!route || !profile) continue;
          const canEditRoute = k === sourceKey || this.instanceOwner(k, sender);
          const got = await this.opts.plugins.runSessionReset(
            this.cfg,
            {
              key: k,
              profileName: route.profile,
              profile,
              route,
              reason: 'backend',
              fromBackend: from,
              toBackend: to,
              catalog: (backend) => this.pluginCatalog(k, route.profile, backend),
            },
            canEditRoute
              ? (pluginId, isHookActive) => this.pluginSetConfig(pluginId, k, sender, profile, route, isHookActive)
              : undefined,
          );
          notes.push(...got);
        }
        return [...new Set(notes)];
      },
    });
    // session_brief off: messages kept by an earlier run go too.
    if (!cfg.defaults.session_brief) this.recent.drop();
    // A role changed by hand (a restart takes it up): the messages of the other side go with its session.
    for (const k of this.recent.keys()) if (this.map.crossedNow(k)) this.recent.forget(k);
    for (const a of this.asksFile.load()) {
      let m = this.restoredAsks.get(a.key);
      if (!m) this.restoredAsks.set(a.key, m = new Map());
      m.set(a.id, a);
      // A reply to its line before the pane offers it again is not a message for the agent.
      this.keepLines(a.key, a.id, a.lines.map((id) => ({ id })));
    }
    this.screen = new ScreenAsks({ panes: () => this.dialogPanes(), tell: (a) => this.tellScreen(a), log: (l) => this.log(l), env: () => this.childEnv().env });
  }

  /** `inQueue`: called from a job of the chat's own queue (replayHeld at start): the turn runs in that
   *  job, never enqueued behind it, so nothing that queued meanwhile runs ahead of it. */
  async handle(raw: Inbound, inQueue = false): Promise<void> {
    // A file-only message waits a moment for more files from the same sender (core/burst.ts); any other
    // message to the chat lets an open burst go first, so the order in the chat is kept.
    if (!inQueue) {
      const key = sessionKey(raw);
      if (this.cfg.defaults.burst_ms > 0 && burstable(raw)) return this.bursts.add(key, raw);
      this.bursts.cut(key);
    }
    return this.take(raw, inQueue);
  }

  /** An adapter starts downloading a file of this message (its text and sender known): an open burst of
   *  the sender waits for it, so the quiet wait counts from arrival, not from the end of a slow download.
   *  Call the returned function once the message is handed to `handle` (or dropped). */
  fileComing(i: Pick<Inbound, 'platform' | 'chat' | 'thread' | 'sender'>): () => void {
    if (!(this.cfg.defaults.burst_ms > 0)) return () => {};
    return this.bursts.hold(sessionKey(i as Inbound), i.sender);
  }

  /** Back-to-back file-only messages, gathered (handle). */
  private bursts = new Bursts(() => this.cfg.defaults.burst_ms, (i) => this.take(i));

  private async take(raw: Inbound, inQueue = false): Promise<void> {
    // The quote is someone else's text as much as the message is: cleaned the same way, so a `\r` in it
    // cannot start a line of its own when the turn is pasted into a pane.
    const i: Inbound = { ...raw, text: cleanText(raw.text), ...(raw.senderName !== undefined ? { senderName: cleanText(raw.senderName) } : {}), ...(raw.quoted !== undefined ? { quoted: cleanText(raw.quoted) } : {}) };
    const key = sessionKey(i);
    // A reply to a notify recipient's relayed line: the quote is the recipient's text, and goes before
    // anything else can read it (a turn, a command, a permission answer), whatever becomes of the reply.
    // A reply to one in another chat asks for nothing there (relayAsk), but its quote goes all the same.
    const relayed = i.reply?.id !== undefined ? this.notes.relayLine(i.reply.id) : undefined;
    // A quote that starts with the relay mark goes too, whoever the platform says wrote it (`ours` needs our
    // lid in a lid group): the note may be gone (its own budget, session/notes.ts) or not stored yet (a reply
    // in the moment after the post). Only a note that the line is the agent's own send keeps it: a lost
    // quote is better than a recipient's text in a turn.
    if (relayed || (i.quoted !== undefined && hasRelayMark(i.quoted) && !(i.reply?.id !== undefined && this.notes.agentSent(key, i.reply.id)))) delete i.quoted;
    const relayFrom = relayed?.key === key ? relayed.recipient : undefined;
    const matched = matchRoute(this.cfg, i);
    const g = gate(i, matched);
    // Even a message the gate drops says who is in a group (the line a question leaves there).
    this.questioner.spoke(i, matched);
    // A notify recipient's DM, while a reply window is open: relayed into the chat of the request as
    // code, never a route, a session, an agent or a command. First: before an armed connect or onboard.
    // An instance owner's DM (by phone or by lid) is never relayed: it keeps connect and onboard.
    if (!matched && i.platform === 'whatsapp' && !i.isGroup && !this.isOwner(i) && this.relayIn(i, key)) return;
    // A group is being made for `angelia profile new`, and this may be it: its id comes only with
    // WhatsApp's answer. The message waits for that, then goes through the gate again, behind the first turn.
    const making = !g.ok && g.reason === 'unmatched' && i.platform === 'whatsapp' && i.isGroup ? this.newProfiles.making : undefined;
    if (making) return this.waitMade(raw, i, key, making, inQueue);
    // Only a file, not downloaded because no route knows the chat (adapters): nothing for a turn; the
    // hold for unknown chats keeps a note of it.
    if (!i.text && !i.media.length) {
      if (!g.ok && g.reason === 'unmatched') this.dropped(key, `reason=unmatched-file-only${this.holdUnmatched(i, key)}`);
      return;
    }
    if (!g.ok) {
      // An owner armed a profile for this chat's platform: the chat goes to it, whatever unmatched says.
      // The bot was just added here and the chat is being routed (joined): the message waits for that,
      // then goes through the gate again. Run, not awaited, from the queue: its own turn queues behind.
      if (g.reason === 'unmatched' && this.joining.has(key)) {
        if (inQueue) { void this.handle(raw).catch((e: Error) => this.log(`handle error key=${key}: ${e.message}`)); return; }
        return this.queue.enqueue(key, async () => { void this.handle(raw).catch((e: Error) => this.log(`handle error key=${key}: ${e.message}`)); });
      }
      if (g.reason === 'unmatched' && this.connectable(i)) return inQueue ? this.connect(i, key) : this.queue.enqueue(key, () => this.connect(i, key));
      return this.notRouted(i, key, g.reason, inQueue);
    }
    let { route } = g;
    let profile = effectiveProfile(this.cfg.profiles[route.profile], route);
    // A person wrote: the agents of this chat and any other may message each other again (peer_in_a_row).
    if (i.sender !== '' && i.sender !== 'profile' && i.sender !== 'local') this.personWrote(key);
    // A sender who is not an owner gets max_in_per_hour messages to this profile, every kind counted:
    // a flood of /help or `yes` lines must not make the bot answer each one (a WhatsApp ban).
    const limit = profile.max_in_per_hour ?? this.cfg.defaults.max_in_per_hour;
    // An empty sender (a Telegram channel post has no `from`) is no one to count: all such posts would share one count.
    // On WhatsApp a sender seen first by lid and later by phone (once the lid map learns it) is two keys: at most twice the limit.
    if (limit > 0 && i.sender !== '' && !isOwner(i, route)) {
      const qk = `${route.profile} ${i.platform}:${i.sender}`;
      if (!this.inQuota.take(qk, limit)) {
        this.dropped(key, `reason=sender-limit sender=${i.sender}`);
        const at = this.now(), toldAt = this.limitTold.get(qk);
        // In a `mention: any` group most messages are not to the bot: the line goes out only to one that is
        // (or in a DM), so the bot does not post into a conversation it was not part of.
        const addressed = !i.isGroup || i.mentioned;
        if (addressed && (toldAt === undefined || at - toldAt >= 3600_000)) {
          if (this.limitTold.size >= 1000) this.limitTold.clear();
          // Marked before the send: messages that arrive together must not each send the line.
          this.limitTold.set(qk, at);
          await this.reply(i, SENDER_LIMIT_LINE).catch((e: unknown) => this.log(`sender-limit line not sent key=${key}: ${String((e as Error)?.message ?? e)}`));
        }
        return;
      }
    }
    // The requester's reply to a relayed line asks to answer that recipient: a request like any other,
    // held for its own yes, and no turn. Anyone else's reply goes on, with no quote.
    const asks = relayFrom !== undefined ? this.relayAsks(i, key, relayFrom) : undefined;
    if (asks) return this.relayAsk(i, key, asks);
    // A message held while its chat had no route (replayHeld) was typed before anyone routed the chat:
    // plain text for the agent, never a permission answer, a router command or a CLI command.
    const replayed = i.heldAt !== undefined;
    // A reply to a message a plugin sent and keeps track of (registerReplyHandler): the plugin's to take,
    // before anything here reads it as an answer, a command or a turn. By the message's id in this chat and
    // only when the adapter says the message is ours, never by the quote. A file is no answer. A reply that
    // is not one of these does not wait here. One no handler can get (the id was dropped, the plugin is off,
    // the adapter cannot tell whether the message is ours) is not passed on either: the chat is told. An
    // owner's /stop waits for no plugin.
    const stop = parseCommand(i.text)?.name === 'stop' && isOwner(i, route);
    if (!replayed && !stop && i.reply?.id !== undefined && (i.reply.ours || i.reply.unsure) && !i.media.length && !i.mediaFailed && !i.mediaNotFetched) {
      const found = this.matchPluginReply(key, i.reply.id, route);
      const hit = found && { ...found, live: found.live && i.reply.ours };
      if (hit && (hit.handler.ownerOnly === false || isOwner(i, route)) && (hit.live || !this.namesItself(i, key))) {
        if (await this.pluginReply(i, key, route, hit, i.reply.id)) return;
        // The handler took its time: the table may have changed under the message.
        const now = gate(i, matchRoute(this.cfg, i));
        if (!now.ok) return this.notRouted(i, key, now.reason, inQueue);
        route = now.route;
        profile = effectiveProfile(this.cfg.profiles[route.profile], route);
      }
    }
    // A notify request's answer: the requester's own, never passed on (core/notices.ts). Anything else goes on.
    const notice = replayed ? undefined : this.noticeAnswer(i, key, route);
    // A bare word that may be for a later line of the agent's: it goes on to the agent, and the chat is told.
    if (notice && 'pass' in notice) void this.noticeReply(i, notice.pass).catch((e: Error) => this.log(`notify line failed key=${mask(key)}: ${e.message}`));
    else if (notice) return this.noticeHandled(i, key, notice);
    const perm = replayed ? null : parsePermissionReply(i.text);
    if (perm) {
      const b = this.brains.get(key), full = this.askId(key, perm.id);
      if (b && full !== undefined) {
        if (!isOwner(i, route)) { this.log(`permission reply ignored key=${key} sender=${i.sender} reason=not-owner`); return this.reply(i, this.lineTable(key).notOwner()); }
        if (b.answerPermission(full, perm.allow)) this.answered(key, full, perm.allow, 'chat', undefined, i.sender);
        else return this.reply(i, this.lineTable(key).lateAnswer());
        return;
      }
    }
    // "no <id> <reason>", or "no, <reason>" as a reply to the request's own message: a refusal whose
    // words reach the agent (denyMessage). Only for a request open here, and only from an owner;
    // anything else is a message like any other.
    const why = perm || replayed || i.media.length ? null : parseDenyReason(i.text);
    if (why && await this.denyWithReason(i, key, route, why)) return;
    // No await for any other message: its place in the chat's queue is taken at once, as before.
    const word = perm || replayed || i.media.length ? null : parseBareAnswer(i.text, i.botMentions);
    // bareAnswer gives a promise only when the word is taken; "not an answer" is known with no await.
    const taking = word !== null ? this.bareAnswer(i, key, route, word) : false;
    if (taking) { await taking; return; }
    const cmd = replayed ? null : parseCommand(i.text);
    if (cmd && OWNER_COMMANDS.has(cmd.name) && !isOwner(i, route)) {
      this.log(`${cmd.name} refused key=${key} sender=${i.sender} reason=not-owner`);
      return this.reply(i, this.lineTable(key).notOwner());
    }
    if (cmd?.name === 'sh') return this.shell(i, key, route.profile, profile, cmd.script);
    if (cmd) return this.command(i, key, route.profile, cmd, isOwner(i, route));
    const pluginCmd = replayed ? undefined : this.opts.plugins?.matchChatCommand(i.text, this.cfg, route.profile, route);
    if (pluginCmd) {
      const owner = isOwner(i, route);
      if (pluginCmd.command.ownerOnly !== false && !owner) {
        this.log(`${pluginCmd.command.name} refused key=${key} sender=${i.sender} reason=not-owner`);
        return this.reply(i, this.lineTable(key).notOwner());
      }
      const pluginCfg = effectivePluginConfig(this.cfg, route.profile, pluginCmd.pluginId, route);
      let active = true;
      const drops: Promise<void>[] = [];
      const ctx: ChatCommandContext = {
        key,
        profileName: route.profile,
        profile,
        route,
        inbound: i,
        args: pluginCmd.args,
        isOwner: owner,
        config: pluginCfg,
        setConfig: owner ? this.pluginSetConfig(pluginCmd.pluginId, key, i.sender, profile, route, () => active, (p) => drops.push(p)) : undefined,
        catalog: (backend) => this.pluginCatalog(key, route.profile, backend),
        reply: (text: string) => this.reply(i, text),
      };
      let res: Awaited<ReturnType<PluginRegistry['runChatCommand']>>;
      try { res = await this.opts.plugins!.runChatCommand(pluginCmd, ctx); }
      finally { active = false; await Promise.allSettled(drops); }
      if (!res.ok) await this.reply(i, this.lineTable(key).commandFailed());
      else if (res.reply) await this.reply(i, res.reply);
      return;
    }
    // A slash at the start goes to the CLI as its own command (`/compact`, `/clear`, `/add-dir`, a
    // custom one) only from an owner, or for a command the profile opens to everyone. From anyone else
    // it is a message like any other, in the envelope: in tmux mode the CLI's commands reach plugins,
    // MCP, permissions and the user-wide default model.
    const bare = !replayed && isAgentCommand(i) && (isOwner(i, route) || profile.agent_commands.includes(agentCommandName(i.text)));
    if (isAgentCommand(i) && !bare && !replayed) this.log(`agent command sent as text key=${key} sender=${i.sender} reason=not-owner`);
    if (this.queueFull(key) && this.mergeWaiting(i, key, bare)) return;
    if (this.queueFull(key)) {
      // One chat cannot line up an hour of turns, each drawing on the platform's one bucket; said once per pile-up.
      this.dropped(key, 'reason=queue-full');
      if (!this.busyTold.has(key)) { this.busyTold.add(key); await this.reply(i, BUSY_LINE); }
      return;
    }
    this.busyTold.delete(key);
    // The stop has begun (beforeStop) and its cut is not made yet: the message waits for the cut, so it
    // is never typed into a pane the stop is about to let go of; then it goes as one that came at the stop.
    while (this.closingDown && !this.cutDone) await this.untilCut();
    // The daemon stops: the message is not run here (atStop).
    if (this.stopping) return this.atStop(i, key, bare);
    const into = inQueue ? null : this.intoTurn(i, key, route.profile, profile, bare);
    if (into) { await into; return; }
    this.chatTurns.add(i);
    if (inQueue) { await this.turn(i, key, route.profile, { bare }); return; }
    await this.queue.enqueue(key, () => this.turn(i, key, route.profile, { bare }), { inbound: i, bare } satisfies AdoptWaiting);
  }

  /** A reply to a plugin's message: true when it ends here (taken, or no handler could take it and the chat was told). */
  private async pluginReply(i: Inbound, key: string, route: Route, hit: ReplyMatch, messageId: string): Promise<boolean> {
    // The handler's lines wait for its answer, so the outgoing limit never counts against its time.
    const lines: string[] = [];
    let got: ReplyOutcome | undefined;
    let sent = Promise.resolve();
    const say = (text: string) => { sent = sent.then(() => this.reply(i, text)).catch((e: Error) => this.log(`plugin reply line failed key=${key} plugin=${hit.pluginId}: ${e.message}`)); };
    got = await this.opts.plugins!.runReply(hit, {
      key, profileName: route.profile, inbound: handlerCopy(i), messageId, sentAt: hit.sentAt, ...(i.at !== undefined ? { at: i.at } : {}), text: i.text, isOwner: isOwner(i, route),
      reply: async (text) => {
        if (got === undefined) lines.push(text);
        else if (got === 'failed' || got === 'not-run') this.log(`plugin reply line dropped key=${key} plugin=${hit.pluginId} reason=handler-failed`);
        else say(text);
      },
    });
    this.log(`plugin reply key=${key} plugin=${hit.pluginId} sender=${i.sender} ${got}${lines.length && got === 'failed' ? ` lines-dropped=${lines.length}` : ''}`);
    if (got === 'handled' || got === 'passed') for (const l of lines) say(l);
    else if (this.namesItself(i, key)) return false;
    else if (got === 'failed' || this.pluginNotRunTold(`${key} ${hit.pluginId} ${i.sender}`)) await this.reply(i, this.lineTable(key).pluginReplyFailed());
    return got !== 'passed';
  }

  /** The plugin's message `id` replied to in this chat; in a WhatsApp DM also one sent under the person's other id. */
  private matchPluginReply(key: string, id: string, route: Route): ReplyMatch | undefined {
    const plugins = this.opts.plugins;
    if (!plugins) return undefined;
    for (const k of new Set([key, ...this.dmKeysOf(key)])) {
      const hit = plugins.matchReply(k, id, this.cfg, route);
      if (hit) return hit;
    }
    return undefined;
  }

  /** May the chat be told that no handler ran for a reply? Once an hour for each chat, plugin and sender (`k`). */
  private pluginNotRunTold(k: string): boolean {
    const at = this.now(), last = this.pluginOffTold.get(k);
    if (last !== undefined && at - last < HOUR_MS) return false;
    if (this.pluginOffTold.size >= 1000) this.pluginOffTold.clear();
    this.pluginOffTold.set(k, at);
    return true;
  }

  /** A /stop, or a yes or no with the id of a request open in this chat: it names what it is for, whatever it replies to. */
  private namesItself(i: Inbound, key: string): boolean {
    if (parseCommand(i.text)?.name === 'stop') return true;
    const id = parsePermissionReply(i.text)?.id ?? parseDenyReason(i.text)?.id;
    if (id === undefined) return false;
    return this.askId(key, id) !== undefined || this.notices.waitingIn(key)?.id === id.toLowerCase() || !!this.notices.sendingIn(key, id.toLowerCase());
  }

  private async command(i: Inbound, key: string, profileName: string, cmd: NonNullable<ReturnType<typeof parseCommand>>, owner: boolean): Promise<void> {
    switch (cmd.name) {
      case 'help': {
        const extra = (this.opts.plugins?.chatCommands(this.cfg, profileName, this.resolveRoute(key)) ?? [])
          .map((c) => `/${c.name}${c.args ? ` ${c.args}` : ''} — ${c.description}`);
        return this.reply(i, extra.length ? `${HELP}\n${extra.join('\n')}` : HELP);
      }
      case 'restart': {
        if (!this.opts.restart) return this.reply(i, 'This daemon cannot restart itself. Run angelia restart from a terminal.');
        const err = this.opts.restart.check();
        // A table that does not load would leave nothing running and nothing to reply with.
        if (err) return this.reply(i, `Not restarting: the routing table does not load.\n${err}`);
        // The daemon runs on the table the owner accepted, and an agent with the workspace in its
        // add_dirs can edit the table: show the changes, and take them on /restart confirm, which
        // accepts exactly what was shown (instance/accepted.ts).
        if (this.opts.restart.wider) {
          let wider: string[], fingerprint: string;
          try { ({ lines: wider, fingerprint } = this.opts.restart.wider()); } catch (e) { return this.reply(i, `Not restarting: could not compare the table with what you accepted.\n${(e as Error).message}`); }
          const shown = wider.join('\n');
          if (wider.length && (cmd.value?.toLowerCase() !== 'confirm' || this.shownWider.get(key) !== shown)) {
            this.shownWider.set(key, shown);
            return this.reply(i, `Not restarting yet. The routing table changed since you last accepted it:\n${wider.map((l) => `• ${l}`).join('\n')}\nIf you made these changes, send /restart confirm to accept them and restart.`);
          }
          this.shownWider.delete(key);
          if (wider.length) {
            const no = this.opts.restart.accept?.(fingerprint);
            if (no) return this.reply(i, `Not restarting: accepting the table failed.\n${no}`);
            this.log(`table accepted key=${key} sender=${i.sender}: ${wider.join('; ')}`);
          }
        }
        const busy = [...this.brains.entries()].filter(([k, b]) => k !== key && b.alive).length;
        this.log(`restart requested key=${key} sender=${i.sender}`);
        const said = `Routing table ok. Restarting now; I will post here when I am back.${busy ? ` ${busy} other running session${busy > 1 ? 's' : ''} will be cut and resume on the next message.` : ''}`;
        // The restart must not hang on the reply: a chat that drops just now (WhatsApp 428) makes the
        // send throw, and the owner already said yes. The new daemon posts "back up" when it starts.
        try { await this.reply(i, said); } catch (e) { this.log(`restart reply not sent key=${key}: ${(e as Error).message}; restarting anyway`); }
        this.opts.restart.launch(key);
        return;
      }
      case 'reload': return this.tableReload.command(key, i.sender);
      case 'status': return this.reply(i, this.statusOf(key, profileName, owner));
      case 'new': { const L = this.lineTable(key); const n = this.queue.drop(key); const r = this.dropResend(key, 'new session'); return this.reply(i, await this.newSession(key) + L.waitingDropped(n) + (r ? L.resendDropped() : '')); }
      case 'stop': { const L = this.lineTable(key); const n = this.queue.drop(key); const r = this.dropResend(key, 'stopped'); const sends = this.notices.stop(key); return this.reply(i, await this.stop(key) || n || r || sends.length ? L.stopDone() + (sends.length ? ` ${L.stopAll(sends.map((x) => x.id))}` : '') + L.waitingDropped(n) + (r ? L.resendDropped() : '') : L.nothingRunning()); }
      case 'model': return this.modelCommand(i, key, profileName, cmd.value);
      case 'effort': return this.effortCommand(i, key, profileName, cmd.value);
      case 'router': return this.routerCommand(i, key, profileName, cmd.value);
      case 'backend': return this.backendCommand(i, key, profileName, cmd.value);
      case 'resend': return this.reply(i, this.resendCommand(key, cmd.value));
      case 'log': return this.reply(i, this.logCommand(key, profileName, cmd.value));
      case 'role': return this.roleCommand(i, key, profileName, cmd.value);
      case 'always': return this.reply(i, await this.alwaysCommand(i, key, profileName, cmd.value));
      case 'resume': {
        const L = this.lineTable(key);
        const curBackend = this.profileFor(key)?.backend ?? this.cfg.profiles[profileName]?.backend;
        if (!cmd.selector) return this.reply(i, resumeListText(this.map, key, curBackend, L));
        const found = this.map.find(key, cmd.selector);
        if (!found) return this.reply(i, L.noSession());
        const foundBackend = curBackend ? rowBackend(found, curBackend) : found.backend;
        if (curBackend && foundBackend && foundBackend !== curBackend) {
          return this.reply(i, L.resumeOtherBackend(found.id.slice(0, 8), LABELS[foundBackend as BackendName] ?? foundBackend, LABELS[curBackend], foundBackend));
        }
        if (this.map.crossed(key, found)) return this.reply(i, L.resumeCrossed(found.id.slice(0, 8), !!found.customer));
        this.cutPrepared(key);
        this.pool.leaving.delete(key); // no brief of /backend's for a session chosen here
        await this.dropBrain(key);
        const row = this.map.setActive(key, cmd.selector);
        if (!row) return this.reply(i, L.noSession());
        // A brief set for another session (an idle reset whose first turn failed) is not this one's: an
        // unstarted row keeps its reason on disk (takeBrief), so going back to it brings the brief back.
        this.briefs.delete(key);
        this.sessionLedger.resumed(key);
        if (this.opts.plugins) {
          const route = this.resolveRoute(key);
          const profile = this.profileFor(key) ?? this.cfg.profiles[profileName];
          if (profile) await this.opts.plugins.runSessionReset(this.cfg, { key, profileName, profile, route, reason: 'resume' });
        }
        const bg = this.background.get(row.id);
        if (!bg || bg.key !== key || !bg.brain.follow) return this.reply(i, L.resumed(row.id.slice(0, 8), row.label, false));
        // Its turn still runs: read it here again, so a waiting permission can be answered and the answer arrives.
        this.background.delete(row.id);
        this.map.setBackground(key, row.id, null);
        const follow = bg.brain.follow();
        this.brains.set(key, bg.brain);
        this.log(`background taken back key=${key} session=${row.id.slice(0, 8)}`);
        await this.reply(i, L.resumed(row.id.slice(0, 8), row.label, true));
        return this.queue.enqueue(key, () => this.turn(i, key, profileName, { follow }));
      }
    }
  }

  /** `owner`: also the line that resumes a Claude Code session at a terminal. It names folders on
   *  this machine, and /status is open to everyone in a group. */
  private statusOf(key: string, profileName: string, owner: boolean): string {
    const row = this.map.getActive(key);
    const p = this.profileFor(key) ?? this.cfg.profiles[profileName];
    const terminal = owner && row && p && this.hasConversation(row, p) && rowBackend(row, p.backend) === 'claude-code'
      ? claudeTerminalLine(withOverrides(p, row), row.id, undefined, this.terminalMcp(profileName, p.cwd))
      : undefined;
    const off = this.brains.get(key)?.midturnOff;
    const b = this.brains.get(key);
    const backend = row && p ? rowBackend(row, p.backend) : row?.backend ?? p?.backend;
    // The plan's usage and a set resend are the owner's to see: /status is open to a group's members.
    const usage = owner ? (b?.alive ? b.usage : undefined) ?? this.usage.get(`${profileName} ${backend}`) : undefined;
    const resend = owner && this.resends.get(key)?.timer ? `\nYour message goes again at ${clockAt(this.resends.get(key)!.at)}, when the usage limit resets (/resend off cancels).` : '';
    const hours = owner && p ? idleHours(this.cfg.defaults, p, this.resolveRoute(key)) : 0;
    const idle = hours > 0 ? `\nIdle reset after ${hours} h.` : '';
    const pluginStatus = p
      ? (this.opts.plugins?.chatStatusLines(this.cfg, { key, profileName, profile: p, route: this.resolveRoute(key), owner }) ?? [])
      : [];
    return statusText(this.map, key, profileName, b?.alive ?? false, this.queue.queued(key), terminal) + (off ? `\nMid-turn messages: ${off}.` : '') + (usage ? `\n${usageLine(usage)}` : '') + resend + idle + (owner && this.oldSessions.get(key) ? `\n${this.lineTable(key).tableOldSettings()}` : '') + (pluginStatus.length ? `\n${pluginStatus.join('\n')}` : '');
  }

  private async newSession(key: string): Promise<string> {
    return this.lineTable(key).newSession(await this.newSessionId(key), false);
  }
  /** /new: a fresh session, and its short id (the chat's line and the desk app's differ only in wording). */
  private async newSessionId(key: string): Promise<string> {
    this.cutPrepared(key); // not in startSession: /role customer keeps a message that waits in another topic
    return (await this.startSession(key, 'new'))!.slice(0, 8);
  }

  /** The new session's id. `expect` (an idle reset): the session that must still be active once its CLI
   *  is stopped, and the era before that stop (dropBrain moves it by one); if a /new, /resume or /stop
   *  moved the chat meanwhile, nothing more is done and undefined comes back. An idle reset carries
   *  the old session's /model, /effort and /router: nobody asked to drop them. */
  private async startSession(key: string, reason: 'new' | 'idle', expect?: { id: string; era: number }): Promise<string | undefined> {
    const before = this.map.getActive(key);
    if (reason === 'new') this.pool.leaving.delete(key);
    await this.dropBrain(key);
    if (expect && (this.map.getActive(key)?.id !== expect.id || (this.era.get(key) ?? 0) !== expect.era + 1)) return undefined;
    this.sessionLedger.reset(key);
    // A fresh start is what /new asks for: no brief of the old conversation, and none of its messages kept.
    this.briefs.delete(key);
    // An idle reset keeps them: they are the brief of its new session.
    if (reason !== 'idle') { this.recent.forget(key); this.postsDuringTurn.delete(this.chatKey(key) ?? key); }
    // Answers the hourly cap held back are the old conversation's: sent later, they would land in the
    // new one. A /stop keeps them (the conversation goes on at the next message), and so does an idle
    // reset: nobody asked for a fresh start, and they still go to the chat when the cap has room.
    const held = reason === 'idle' ? undefined : this.held.get(key);
    if (held) { this.held.delete(key); this.log(`held answers dropped key=${key} reason=new-session count=${held.list.length}`); }
    const backend = this.profileFor(key)?.backend;
    const id = this.map.startNew(key, '', backend).id;
    if (reason === 'idle' && before && backend && rowBackend(before, backend) === backend && (before.model !== undefined || before.effort !== undefined || before.router !== undefined)) {
      this.map.setOverride(key, { ...(before.model !== undefined ? { model: before.model } : {}), ...(before.effort !== undefined ? { effort: before.effort } : {}), ...(before.router !== undefined ? { router: before.router } : {}) });
    }
    if (this.opts.plugins) {
      const route = this.resolveRoute(key);
      const profile = this.profileFor(key) ?? (route ? this.cfg.profiles[route.profile] : undefined);
      if (route && profile) await this.opts.plugins.runSessionReset(this.cfg, { key, profileName: route.profile, profile, route, reason });
    }
    return id;
  }

  /**
   * idle_new_hours: a turn after that many hours with no use of the session starts a new session, and
   * its first turn gets the chat's last messages as a brief (takeBrief; none with defaults.session_brief:
   * false). No model call. Nothing is said in the chat. Open work skips it, and the turn then counts as
   * use, so the next reset waits for a full idle period again: a background task or a waiting permission request of a live brain, or, with no live brain
   * (a restart, a parked pane), what the tmux pane's transcript shows (BrainPool.paneWorkOpen).
   * Returns the old and new session ids when it reset, so a turn that then does not run can undo it.
   */
  private async idleReset(key: string, name: string): Promise<IdleOutcome> {
    const profile = this.profileFor(key) ?? this.cfg.profiles[name];
    const row = this.map.getActive(key);
    if (!profile || !row) return;
    const hours = idleHours(this.cfg.defaults, profile, this.resolveRoute(key));
    if (hours <= 0) return;
    const now = this.now();
    const used = Date.parse(row.last_used_at);
    // A date that cannot be read is no reason to drop a session.
    if (Number.isNaN(used)) return;
    // A tmux session's transcript counts as use too: work typed in the Claude app or the pane.
    const touched = Math.max(used, this.pool.transcriptTouched(key, row));
    // row.started, not hasConversation: a stopped message is not in the recent ones, so a reset would lose
    // a stopped first turn's context with no brief of it. That session is resumed, however long it waited.
    if (!idleDue({ started: row.started, last_used_at: new Date(touched).toISOString() }, hours, now)) return;
    const skip = (why: string): IdleOutcome => { this.log(`idle reset skipped key=${key} reason=${why}`); return undefined; };
    const live = this.brains.get(key);
    const b = live ?? this.pool.parked.get(key);
    // A live CLI that cannot say what it has open (agy) is taken to have work open, as a job edit does.
    const open = live?.alive ? jobEditOpenTasks(live) : b?.openTaskCount?.() ?? 0;
    if (open === undefined || open > 0) return skip(`open-task${open === undefined ? ' (this CLI cannot tell)' : ''}`);
    if ((b?.pendingPermissionCount ?? 0) > 0) return skip('permission');
    // A live tmux pane can run a turn the agent started by itself, or one typed in the Claude app: a
    // transcript written in the last minutes keeps it. With no live brain, its open tasks count too.
    const why = live?.alive ? this.pool.paneWritingNow(key, row) : this.pool.paneWorkOpen(key, row);
    if (why) return skip(`pane (${why})`);
    // A turn that cannot run (no CLI) must not cost the chat its session.
    if (!live?.alive && !this.binFor(profile)) return;
    const idleMs = now - touched;
    const era = this.era.get(key) ?? 0;
    // Put back by an undo (a turn that then does not run): the old session's ledger and waiting brief.
    this.undoState.set(key, { ledger: this.sessionLedger.snapshot(key), brief: this.briefs.get(key) });
    let newId: string | undefined;
    this.resetting.add(key);
    try { newId = await this.startSession(key, 'idle', { id: row.id, era }); }
    finally { this.resetting.delete(key); }
    // Checked again after the plugins' onSessionReset: a /new, /resume or /stop meanwhile keeps its own
    // session, and the message that waited on the reset is not run.
    const fresh = this.map.getActive(key);
    const ours = !!newId && fresh?.id === newId;
    if (ours) {
      const why = `it was idle for ${idleLength(idleMs)}`;
      this.briefs.set(key, why);
      // On disk too: a restart before the first turn is answered keeps the brief (takeBrief).
      this.map.setBrief(key, fresh.id, why);
    }
    // A /stop meanwhile keeps the new session and its brief for the next message; a /new or /resume keeps its own.
    if (!ours || (this.era.get(key) ?? 0) !== era + 1) {
      // The reset's own row, left unstarted behind a /new or /resume, goes: it is nobody's session.
      if (newId && !ours) this.idleBook(() => this.map.dropUnstarted(key, newId!));
      this.undoState.delete(key);
      const why = ours ? 'stopped meanwhile, the new session waits for the next message' : newId === undefined ? 'stopped or moved while the old CLI stopped' : 'the chat moved to another session meanwhile';
      this.log(`idle reset dropped key=${key}: ${why}`);
      return 'moved';
    }
    const brief = this.cfg.defaults.session_brief ? this.recent.of(key).length : 0;
    this.log(`idle reset key=${key} idle=${(idleMs / 3_600_000).toFixed(1)}h old=${row.id.slice(0, 8)} new=${fresh!.id.slice(0, 8)} brief=${brief}`);
    return { oldId: row.id, newId: fresh.id };
  }

  /**
   * The lines under a usage limit: when it resets (read from the CLI's line, or from the window its
   * events marked refused), how to switch model now, and, for a chat's own message with a known reset,
   * the offer of /resend (defaults.limit_resend). The offer replaces any earlier one of the chat.
   */
  private limitLines(i: Inbound, key: string, name: string, profile: Profile, text: string, b: Brain, isError: boolean): string[] {
    const rejected = rejectedReset(b.usage);
    const reset = readReset(text) ?? rejected;
    const lines: string[] = [];
    if (reset !== undefined) lines.push(resetLine(reset));
    lines.push(limitHint(profile.backend));
    const own = this.chatTurns.has(i) && i.sender !== 'local' && i.sender !== 'profile';
    // Only for a real limit: the CLI ended the turn as an error, or its events marked the window refused
    // (an answer that merely reads like a limit line is no reason to send a message again). An armed
    // /resend is kept: a second limit never takes the owner's yes away or moves it.
    const real = isError || rejected !== undefined;
    if (reset !== undefined && real && own && this.cfg.defaults.limit_resend && reset >= Date.now() - RESET_GRACE_MS && reset - Date.now() <= 8 * 86_400_000 && !this.resends.get(key)?.timer) {
      this.resends.set(key, { i, name, at: reset });
      lines.push(resendOfferLine(reset));
    }
    this.log(`usage limit reset key=${key} at=${reset !== undefined ? new Date(reset).toISOString() : 'unknown'}`);
    return lines;
  }

  /** /resend: the owner's yes to the offer under a usage limit. The message goes once, a minute after
   *  the reset, as a turn of its own; `off` takes the yes back. */
  private resendCommand(key: string, value?: string): string {
    const r = this.resends.get(key);
    if (value?.toLowerCase() === 'off') return r?.timer && this.dropResend(key, 'off') ? 'Cancelled: the message will not be sent again.' : 'Nothing was set to be sent again.';
    if (!r) return 'Nothing to send again: /resend works after a usage limit whose reset time is known.';
    if (r.timer) return `Already set: your message goes again at ${clockAt(r.at)}. /resend off cancels.`;
    this.armResend(key, r);
    this.saveResends();
    return `Set: your message goes to the agent again at ${clockAt(r.at)}, once. /resend off cancels.`;
  }

  /** The timer of a /resend the owner said yes to: a minute after the reset. */
  private armResend(key: string, r: { i: Inbound; name: string; at: number; timer?: NodeJS.Timeout }): void {
    const wait = Math.max(0, r.at - Date.now()) + (this.opts.resendSlackMs ?? 60_000);
    r.timer = setTimeout(() => {
      if (this.resends.get(key) !== r) return;
      // The stop has begun: it stays in the file for the next daemon, which sets it again.
      if (this.closingDown) { this.log(`resend left for the next daemon key=${key}: the daemon stops`); return; }
      this.resends.delete(key);
      this.saveResends();
      if (this.stopping || !this.profileFor(key)) { this.log(`resend dropped key=${key}: ${this.stopping ? 'the daemon stops' : 'not routed'}`); return; }
      this.log(`resend key=${key}: the usage limit reset`);
      this.chatTurns.add(r.i);
      void this.toldOwn(r.i, 'The usage limit has reset: your message goes to the agent again now.').catch(() => {});
      void this.queue.enqueue(key, () => this.turn(r.i, key, r.name, { resending: true }), { inbound: r.i, bare: false } satisfies AdoptWaiting).catch((e) => this.log(`resend failed key=${key}: ${(e as Error).message}`));
    }, wait);
    r.timer.unref?.();
    this.log(`resend set key=${key} at=${new Date(r.at).toISOString()}`);
  }

  /** The /resends the owner said yes to, to kept/resends.json (0600, never through a link), so a
   *  restart keeps them. Nothing is written once the stop has begun: they are the next daemon's. */
  private saveResends(): void {
    if (this.closingDown) return;
    const armed = [...this.resends].filter(([, r]) => r.timer).map(([key, r]) => ({ key, name: r.name, at: r.at, i: r.i }));
    try { writeKept(join(this.stateDir, KEPT_DIR, RESENDS_FILE), { resends: armed }); } catch (e) { this.log(`resends.json not written: ${(e as Error).message}`); }
  }

  /**
   * At start (the daemon, once its platforms are up): the /resends a restart cut are set again. One whose
   * reset passed more than RESEND_STALE_MS ago is dropped and its chat told so: the message may no
   * longer be wanted. Never throws.
   */
  async restoreResends(): Promise<void> {
    const data = readKept(join(this.stateDir, KEPT_DIR, RESENDS_FILE), 1024 * 1024, (x) => Array.isArray((x as { resends?: unknown } | null)?.resends), (l) => this.log(l)) as { resends: { key: string; name: string; at: number; i: Inbound }[] } | undefined;
    for (const r of data?.resends ?? []) {
      if (typeof r?.key !== 'string' || typeof r.at !== 'number' || !Number.isFinite(r.at) || !r.i || typeof r.i.text !== 'string' || this.profileName(r.key) !== r.name) { this.log(`resend not restored key=${String(r?.key)}: not routed to its profile any more`); continue; }
      // The message must be of the chat it goes back to, and the time a reset's (at most 7 days ahead).
      const k = parseSessionKey(r.key);
      if (r.i.platform !== k.platform || String(r.i.chat) !== k.chat || (r.i.thread ?? undefined) !== (k.thread ?? undefined)) { this.log(`resend not restored key=${r.key}: its message is not of that chat`); continue; }
      if (r.at > Date.now() + 7 * 86_400_000) { this.log(`resend not restored key=${r.key}: its time is more than 7 days ahead`); continue; }
      if (r.at < Date.now() - RESEND_STALE_MS) {
        this.log(`resend dropped key=${r.key}: its reset passed over an hour ago`);
        await this.notify(r.key, `Angelia was not running when the usage limit reset at ${clockAt(r.at)}, so the message set to go again then was not sent. Send it again if you still need it.`, undefined, { source: null }).catch((e) => this.log(`resend note failed key=${r.key} ${(e as Error).message}`));
        continue;
      }
      const entry = { i: markFromDisk(r.i, r.key), name: r.name, at: r.at };
      this.resends.set(r.key, entry);
      this.armResend(r.key, entry);
    }
    this.saveResends();
  }

  /** The chat's /resend offer goes, and its timer if the owner said yes. True when one was set. */
  private dropResend(key: string, why: string): boolean {
    const r = this.resends.get(key);
    if (!r) return false;
    this.resends.delete(key);
    if (r.timer) { clearTimeout(r.timer); this.log(`resend cancelled key=${key} reason=${why}`); this.saveResends(); return true; }
    return false;
  }

  /**
   * The profile's levels may approve no more today (max_auto_approvals_per_day, default
   * defaults.max_auto_approvals_per_day; 0: no cap): the request is asked instead. Logged once per
   * profile and day; the chat is told once a day (capLine).
   */
  private overDailyCap(name: string, profile: Profile, key: string, e: { tool: string; preview: string }): boolean {
    const max = profile.max_auto_approvals_per_day ?? this.cfg.defaults.max_auto_approvals_per_day;
    if (!(max > 0) || this.decisions.approvedToday(name) < max) return false;
    const d = new Date(), day = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    if (this.capLogged.get(name) !== day) { this.capLogged.set(name, day); this.log(`permission asked key=${key} tool=${e.tool}: the profile's ${max} approvals for today are used; the rest of today's are asked`); }
    this.decisions.add(name, { key, decision: 'capped', tool: e.tool, what: e.preview });
    return true;
  }

  /** The line above the first request a chat is asked each day because the daily cap was reached. */
  private capLine(key: string, name: string, profile: Profile): string | undefined {
    const d = new Date(), day = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    if (this.capTold.get(key) === day) return undefined;
    this.capTold.set(key, day);
    return this.lineTable(key).dailyCap(profile.max_auto_approvals_per_day ?? this.cfg.defaults.max_auto_approvals_per_day, name);
  }

  /** /log [N]: the chat's last permission decisions from the decision log, newest last. */
  private logCommand(key: string, name: string, value?: string): string {
    const n = Math.min(Math.max(Number.parseInt(value ?? '', 10) || 15, 1), 50);
    const rows = this.decisions.recent(name, key, n);
    if (!rows.length) return 'No permission decisions in this chat yet.';
    return [`Last ${rows.length} permission decision${rows.length === 1 ? '' : 's'} in this chat:`, ...rows.map((e) => logLine(e))].join('\n');
  }

  /** Who a kept message (session/recent.ts) is from. */
  private recentWho(i: Inbound): string {
    return i.sender === 'local' ? 'A scheduled turn' : i.sender === 'profile' ? 'Another profile' : cleanName(i.senderName ?? i.sender);
  }

  /**
   * The brief this turn starts with, if any (defaults.session_brief): one set for the chat (/backend), or,
   * for a Claude Code session about to start with no transcript anywhere (the brain then starts it fresh
   * under the same id, LOST_SESSION_LINE), the chat's last messages. Taken once.
   */
  private takeBrief(key: string, row: SessionRow, profile: Profile, cold: boolean): string | undefined {
    // An idle reset's reason is kept on its row too, for a restart before the turn is answered.
    if (row.brief && !this.briefs.has(key)) this.briefs.set(key, row.brief);
    if (!this.cfg.defaults.session_brief) { this.briefs.delete(key); return undefined; }
    if (this.briefs.has(key) && !this.recent.of(key).length) { this.briefs.delete(key); return undefined; }
    const why = this.briefs.get(key);
    if (why) {
      // Kept until a turn that carries it answers (runTurn): a turn that fails takes it again next time. A
      // stopped first turn's session is resumed (hasConversation), so there it can stand twice: a second
      // copy costs little, and a turn stopped before its prompt went in never had the first.
      const set = briefText(this.recent.of(key), why);
      if (set) this.log(`session brief key=${key} reason=set items=${this.recent.of(key).length}`);
      return set || undefined;
    }
    if (!cold || !row.started || rowBackend(row, profile.backend) !== 'claude-code' || !this.opts.transcripts) return undefined;
    const root = this.opts.transcripts === true ? projectsDir() : this.opts.transcripts;
    if (findTranscripts(row.id, root).length) return undefined;
    const brief = briefText(this.recent.of(key), 'the earlier conversation was not found on disk');
    if (brief) this.log(`session brief key=${key} reason=lost-transcript items=${this.recent.of(key).length}`);
    return brief || undefined;
  }

  /** End the chat's agent, and with it any turn it runs or prepares. False when nothing was running. */
  private async stop(key: string): Promise<boolean> {
    this.cutPrepared(key);
    // A pane of the old table that no brain holds, busy by itself: a message may wait for it (newSettings).
    if (!this.brains.get(key)?.alive && this.oldSessions.hard(key) && await this.oldSessions.kill(key)) { this.era.set(key, (this.era.get(key) ?? 0) + 1); return true; }
    if (!this.brains.get(key)?.alive) {
      // No CLI, and still a turn: one that is prepared, or waits to be tried again, or for an idle reset or
      // the end of its old session (resetting). It sees its era go stale, and is dropped.
      if (!this.running.has(key) && !this.resetting.has(key)) return false;
      this.era.set(key, (this.era.get(key) ?? 0) + 1);
      return true;
    }
    await this.dropBrain(key);
    return true;
  }

  /** /stop, /new, /resume or a handoff while the chat's turn is prepared: its message never reaches an agent.
   *  Marked apart from the era, which a /model or /effort moves too: after those the turn goes on, with the
   *  new setting. Before the first wait of the caller, so the turn cannot start in between. */
  private cutPrepared(key: string): void {
    const p = this.preparing.get(key);
    if (p) p.cut = true;
  }

  /** The end of a turn cutPrepared took back. The chat was told by what cut it, but for a handoff. */
  private async preparedCut(i: Inbound, key: string): Promise<string> {
    this.log(`turn dropped key=${key}: stopped while it was prepared; nothing was sent to the agent`);
    if (this.handoffEra.get(key) !== this.era.get(key)) return 'stopped';
    await this.failLine(i, key, RELEASED_LINE);
    return 'released';
  }

  /** tmux mode: the chat's message may go into the turn that runs now (TuiBrain.absorb). Only a message
   *  for the model (no command), to a plain chat turn of the same chat, with nothing waiting before it. */
  private intoTurnAllowed(i: Inbound, key: string, profile: Profile, bare: boolean, plugin = false): boolean {
    if (!profile.tui || profile.midturn === false || bare || i.surface === 'app') return false;
    // The running turn may hold rights the table took away: a new message is for the session after it.
    if (this.oldSessions.hard(key)) return false;
    const r = this.running.get(key);
    // Only a turn of the chat's own: one typed in the desk app, a job's, a watch's, `angelia turn`'s or
    // another profile's is not this chat's conversation (and may answer [SILENT] to all of it). A
    // plugin's `midturn` turn may also go into another plugin `midturn` turn: both are the plugin's.
    if (!r || r.surface === 'app') return false;
    const own = this.chatTurns.has(r) && r.sender !== 'profile' && r.sender !== 'local';
    if (!own && !(plugin && this.midturnTurns.has(r))) return false;
    const b = this.brains.get(key);
    // The running turn only: nothing queued behind it, held messages aside (they are this chain).
    return this.queue.queued(key) - this.queue.holding(key) === 1 && !!b?.alive && !b.midturnOff && typeof b.absorb === 'function';
  }

  /**
   * Type the message into the running turn, where Claude Code queues it into that turn, or queue it as
   * a turn of its own when that cannot be done (no safe moment before the turn ends, the switch off).
   * Null when the message goes the usual way at once. Messages behind one that waits for its moment
   * wait behind it, and a /stop meanwhile drops them as it drops the queue. Resolves when the message
   * is in the turn, or when its own turn is over.
   */
  private intoTurn(i: Inbound, key: string, name: string, profile: Profile, bare: boolean, plugin?: { run: () => Promise<void>; fate?: TurnFate }): Promise<unknown> | null {
    const prev = this.intoTurnChain.get(key);
    if (!prev && !this.intoTurnAllowed(i, key, profile, bare, !!plugin)) return null;
    // Held in the queue's count while it waits: /stop and /new take it back as they take back a queued
    // turn, and their reply counts it; at shutdown it is dropped (closingDown). A plugin's turn is not
    // a chat message: it is never carried to the next daemon, as its queued turn is not.
    const held = plugin ? this.queue.hold(key) : this.queue.hold(key, { inbound: i, bare } satisfies AdoptWaiting);
    const step = (prev ?? Promise.resolve()).then(async (): Promise<{ run?: Promise<unknown> }> => {
      try {
        // At a stop, before the cut is made, it waits held, so cutTurns carries it (untilCut).
        const gone = async (): Promise<boolean> => {
          // Checked again after each wait: one that began before the stop must still wait for the cut.
          do await this.untilCut(); while (this.closingDown && !this.cutDone);
          if (held.dropped && this.carried.has(i)) { this.log(`restart: a message waiting for the running turn goes to the next daemon key=${key}`); return true; }
          if (this.closingDown || this.stopping) { this.log(`shutdown: a message waiting for the running turn dropped key=${key}`); return true; }
          if (held.dropped) { this.dropped(key, 'reason=stopped-while-waiting-for-the-turn'); return true; }
          if (this.tableMoved && !plugin && !this.stillTaken(i, key, name, {})) return true;
          return false;
        };
        if (await gone()) { if (plugin) plugin.fate = 'dropped'; return {}; }
        const b = this.brains.get(key);
        const into = this.running.get(key) ? this.turnIds.get(key) : undefined;
        // Counted in the running turn's origin before it is typed: a helper asking meanwhile must see it.
        const rec = this.origins.get(key);
        const item = rec ? this.originItem(i) : undefined;
        if (rec && item) rec.items.push(item);
        const unpress = () => { if (rec && item) { const n = rec.items.indexOf(item); if (n >= 0) rec.items.splice(n, 1); } };
        let absorbed = false;
        try { absorbed = this.intoTurnAllowed(i, key, profile, bare, !!plugin) && !!b?.absorb && await b.absorb(agentText(i, false), this.msgId(i)); }
        finally { if (!absorbed) unpress(); }
        // In the session now, whatever turn runs it (a member's message stays in the conversation).
        if (absorbed && item) this.sessionLedger.note(key, item);
        if (absorbed) {
          this.log(`message went into the running turn key=${key} sender=${i.sender}`);
          // The turn ended as Claude Code took it: no turn here answers it, and an entry kept now would be
          // taken for the next turn's. Claude Code runs it as a turn of its own; the reader between turns
          // sends that answer (an unasked one).
          if (!this.running.get(key) || this.turnIds.get(key) !== into) { if (plugin) plugin.fate = 'unasked'; this.log(`midturn: the turn ended as the message was taken; its answer comes as an unasked one key=${key}`); return {}; }
          if (plugin) plugin.fate = 'into';
          const turn = i.turnId ?? randomUUID();
          let taken = this.intoTurnTaken.get(key);
          if (!taken) this.intoTurnTaken.set(key, taken = []);
          taken.push({ i: { ...i, turnId: turn }, turn });
          // The clients show it as a message of the turn it went into; its answer is that turn's.
          this.emit(key, { type: 'turn', turn, text: i.text, sender: i.senderName ?? i.sender, surface: 'chat', queued: this.queue.queued(key), ...(into ? { into } : {}) });
          return {};
        }
        if (await gone()) { if (plugin) plugin.fate = 'dropped'; return {}; }
        // A plugin's turn that could not go in: queued as its own turn, as without `midturn`.
        if (plugin) return { run: plugin.run() };
        // Taken into the queue here, inside the chain: the next message is queued after this one.
        this.chatTurns.add(i);
        return { run: this.queue.enqueue(key, () => this.turn(i, key, name, { bare }), { inbound: i, bare } satisfies AdoptWaiting) };
      } finally {
        held.release();
      }
    });
    const tail = step.then(() => {}, () => {});
    this.intoTurnChain.set(key, tail);
    void tail.then(() => { if (this.intoTurnChain.get(key) === tail) this.intoTurnChain.delete(key); });
    return step.then((r) => r.run);
  }

  /**
   * A "yes" or "no" with no id (text.ts, parseBareAnswer): which request it answers, if any. True when
   * the message was dealt with here, answered or told why not: it then never goes on to the agent. False
   * when the word is a message like any other, as it always was.
   *
   * The id in "yes <id>" exists so an answer cannot land on another request, or on a request at all
   * when it was said to a person. Without it, the word is an answer only where neither can happen:
   *
   * - From an owner. Anyone else's bare word is a message, never an attempt to answer.
   * - A reply (swipe-reply) answers the request whose line it replies to, by the message's id as the
   *   adapter read it and only when the message is ours; never by the quoted text, which is the sender's
   *   to write. A reply to the line of a request that is over is told so. A reply to anything else (a
   *   person's message, the agent's question) is a message for the agent.
   * - With no reply, only where the word can be meant for nobody but Angelia: a private chat, a group
   *   whose people are all owners, or a message that mentions the bot. Then: not while a request of
   *   the chat ended a moment ago without the chat's answer (BARE_AFTER_CLOSE_MS); not with several
   *   open; and only when the one open was in the chat BARE_ANSWER_MIN_MS before the word was sent, by
   *   the platform's time for the message (none: not taken). What it was taken for is said back.
   */
  private bareAnswer(i: Inbound, key: string, route: Route, allow: boolean): false | Promise<true> {
    if (!isOwner(i, route)) return false;
    // Every "not an answer" is decided with no await, so the message takes its place in the chat's
    // queue at once (handle); only an answer, or a line about it, is waited on.
    const done = (p: Promise<unknown>): Promise<true> => p.then(() => true as const);
    const waiting = () => { const b = this.brains.get(key); return [...(this.asks.get(key)?.values() ?? [])].filter((a) => b?.hasPendingPermission(a.id)); };
    const take = async (ask: WaitingPermission) => {
      if (this.brains.get(key)?.answerPermission(ask.id, allow)) { this.answered(key, ask.id, allow, 'chat', undefined, i.sender); return true; }
      await this.reply(i, this.lineTable(key).lateAnswer());
      return false;
    };
    if (i.reply || i.quoted !== undefined) {
      const id = i.reply?.ours && i.reply.id !== undefined ? this.lines.get(key)?.get(i.reply.id) : undefined;
      if (id === undefined) return false;
      const ask = waiting().find((a) => a.id === id);
      if (ask) return done(take(ask));
      this.log(`permission reply ignored key=${key} reason=replied-to-request-not-open id=${shortId(id)}`);
      return done(this.reply(i, this.lineTable(key).lateAnswer()));
    }
    const open = () => waiting().filter((a) => this.posted.has(a));
    const recent = () => this.justClosed(key);
    // Requests kept from before a restart that the session has not offered again yet are open too: a
    // bare word may be meant for one of them, so it is never passed to the agent, nor taken for another.
    const kept = [...(this.restoredAsks.get(key)?.values() ?? [])].filter((a) => this.asksFile.fresh(a));
    if (!open().length && !recent() && !kept.length) return false;
    // In a group with other people a bare word is said to someone, and not to Angelia unless it names her.
    // Decided from what is kept, never awaited: a later message from this chat must not pass this one.
    if (i.isGroup && !i.mentioned && !this.questioner.ownersOnlyNow(i.platform, i.chat, route)) return false;
    if (kept.length && !recent()) {
      const all = [...open(), ...kept];
      if (all.length > 1) return done(this.reply(i, this.lineTable(key).whichOne(all)));
      this.log(`permission reply ignored key=${key} reason=kept-request-not-offered-again id=${shortId(kept[0].id)}`);
      return done(this.reply(i, this.lineTable(key).keptNotAgain()));
    }
    const now = open();
    if (recent()) {
      this.log(`permission reply ignored key=${key} reason=a-request-just-ended`);
      return done(this.reply(i, this.lineTable(key).permAfterClose(now.length > 0, !!this.senders[i.platform]?.askDone)));
    }
    if (!now.length) return false;
    if (now.length > 1) return done(this.reply(i, this.lineTable(key).whichOne(now)));
    const at = this.posted.get(now[0])!;
    if (at.noBare) {
      this.log(`permission reply ignored key=${key} reason=request-beside-one-that-ended id=${shortId(now[0].id)}`);
      return done(this.reply(i, this.lineTable(key).followsClose(!!this.senders[i.platform]?.askDone)));
    }
    // The message's time by its platform, never later than now (a clock ahead of ours), against the
    // line's time by the same platform where the send gave it: that is in whole seconds, so the line
    // counts as there from the end of its second. With no time on the message, nothing says when it
    // was typed: not taken.
    if (i.at === undefined || Math.min(i.at, Date.now()) - (at.platform !== undefined ? at.platform + 999 : at.local) < (this.opts.bareAnswerMinMs ?? BARE_ANSWER_MIN_MS)) {
      this.log(`permission reply ignored key=${key} reason=${i.at === undefined ? 'message-has-no-time' : 'request-just-posted'} id=${shortId(now[0].id)}`);
      return done(this.reply(i, this.lineTable(key).permReadFirst()));
    }
    // The word named no request: the chat is told which one it was taken for.
    return done(take(now[0]).then((ok) => ok ? this.reply(i, this.lineTable(key).answered(allow, now[0])).catch((e) => this.log(`permission receipt failed key=${key} ${(e as Error).message}`)) : undefined));
  }

  /** A refusal with a reason (handle): true when it answered a request, or was told why it did not. */
  private async denyWithReason(i: Inbound, key: string, route: Route, why: { id?: string; reason: string }): Promise<boolean> {
    const b = this.brains.get(key);
    let id: string | undefined;
    if (why.id !== undefined) {
      id = this.askId(key, why.id);
      if (id === undefined) return false;
    } else {
      // No id: only as a reply to a request's own line.
      if (!i.reply?.ours || i.reply.id === undefined) return false;
      id = this.lines.get(key)?.get(i.reply.id);
      if (id === undefined) return false;
    }
    if (!isOwner(i, route)) {
      if (why.id === undefined) return false;
      this.log(`permission reply ignored key=${key} sender=${i.sender} reason=not-owner`);
      await this.reply(i, this.lineTable(key).notOwner());
      return true;
    }
    if (b?.answerPermission(id, false, { message: denyMessage(why.reason) })) {
      this.log(`permission denied with a reason key=${key} id=${shortId(id)} chars=${why.reason.length}`);
      this.answered(key, id, false, 'chat', why.reason, i.sender);
      // pi, grok and agy take no words with a no: the agent hears a plain denial.
      const backend = this.map.getActive(key)?.backend ?? this.profileFor(key)?.backend ?? this.cfg.profiles[route.profile]?.backend;
      if (backend && backend !== 'claude-code' && backend !== 'codex') await this.reply(i, this.lineTable(key).deniedNoReason(LABELS[backend as BackendName] ?? backend)).catch(() => {});
      return true;
    }
    await this.reply(i, this.lineTable(key).lateAnswer());
    return true;
  }

  /**
   * /new, /stop or /status pressed in the desk app. The answer goes back to the app. A change the
   * chat would otherwise not understand (its session replaced, its turn cut) is also said there.
   * Not queued, as in the chat: a /stop must not wait behind the turn it stops.
   */
  async appCommand(key: string, name: AppCommand): Promise<string> {
    const profile = this.profileName(key);
    if (!profile) throw new Error(`not a routed chat: ${key}`);
    const tell = (line: string) => { this.fixedNote(line); return this.notify(key, line).catch((e) => this.log(`app command note failed key=${key} ${(e as Error).message}`)); };
    this.log(`app command key=${key} ${name}`);
    switch (name) {
      case 'status': return this.statusOf(key, profile, true);
      case 'new': {
        // An open burst goes into the queue first, so it is dropped and counted as the chat's /new does.
        this.bursts.cut(key);
        const n = this.queue.drop(key);
        this.dropResend(key, 'new session from the desk app');
        const L = this.lineTable(key);
        const id = await this.newSessionId(key);
        await tell(L.newSession(id, true) + L.waitingDropped(n));
        return L.newSession(id, false) + L.waitingDropped(n);
      }
      case 'stop': {
        const L = this.lineTable(key);
        const chatTurn = this.running.get(key)?.surface !== 'app' && this.running.has(key);
        this.bursts.cut(key);
        const n = this.queue.drop(key);
        const r = this.dropResend(key, 'stopped from the desk app');
        const sends = this.notices.stop(key);
        if (!await this.stop(key) && !n && !r && !sends.length) return L.nothingRunning();
        if (chatTurn || n) await tell(L.stopDoneApp() + L.waitingDropped(n));
        return L.stopDone() + L.waitingDropped(n);
      }
    }
  }

  /** A drop line, at most one per chat and reason every ten minutes, with the count it held back: a
   *  stranger who writes all day must not fill the disk one line per message. */
  private dropped(key: string, what: string): void {
    const at = Date.now(), k = `${key} ${what}`, seen = this.drops.get(k);
    if (seen && at - seen.at < DROP_LOG_MS) { seen.held++; return; }
    if (this.drops.size >= 1000) this.drops.clear();
    this.drops.set(k, { at, held: 0 });
    this.log(`drop key=${key} ${what}${seen?.held ? ` (+${seen.held} more since the last line)` : ''}`);
  }

  /** A message the gate did not let through, with no arm to take it: dropped, answered once, or (an
   *  owner in an unknown chat, with unmatched: onboard) onboarded. `inQueue`: called from a task already
   *  in the chat's queue (an arm lost to a race), which runs the onboarding itself. */
  private async notRouted(i: Inbound, key: string, reason: string, inQueue = false): Promise<void> {
    if (reason === 'unmatched' && this.cfg.defaults.unmatched === 'onboard' && this.opts.onboard && !parseCommand(i.text)
      && !this.cfg.onboard?.skip.includes(`${i.platform}:${i.chat}`)) {
      // Only an owner makes a new profile. Anyone can add the bot's number to a group. And in a
      // group the message must address the bot, as the new route will (onboard.mention, required by
      // default): an owner chatting in a group the bot happens to be in must not wake up to a new
      // profile. With mention: any the owner wants the bot to answer every message there anyway.
      if (!this.isOwner(i)) { this.dropped(key, `reason=unmatched-not-owner sender=${i.sender}${this.holdUnmatched(i, key)}`); return; }
      if (i.isGroup && !i.mentioned && this.cfg.onboard?.mention !== 'any') { this.dropped(key, 'reason=unmatched-not-mentioned'); return; }
      // An arm waits for this platform's next new chat: an owner's unmentioned line in a group the bot is
      // in must neither take it (connectable) nor make a new profile instead (review fix C1).
      if (i.isGroup && !i.mentioned && this.armedFor(i.platform)) { this.dropped(key, 'reason=unmatched-armed-not-mentioned'); return; }
      return inQueue ? this.onboard(i, key) : this.queue.enqueue(key, () => this.onboard(i, key));
    }
    // The sender is named when it is the reason, so an allow list missing someone can be fixed.
    this.dropped(key, `reason=${reason}${reason === 'sender' ? ` sender=${i.sender}` : ''}${reason === 'unmatched' ? this.holdUnmatched(i, key) : ''}`);
    if (reason === 'unmatched' && this.cfg.defaults.unmatched === 'reply') await this.notifyUnmatched(i);
  }

  /** A message of an unknown group while `angelia profile new` makes one. With hold_unmatched_minutes on it is
   *  kept on disk at once, so a stop meanwhile does not lose a request (one that does not address the bot is
   *  dropped at the next start, as it would not have been held). Once the wait is over it is taken back and handled as any other, unless the
   *  group turned out to be this one and the message was replayed. */
  private async waitMade(raw: Inbound, i: Inbound, key: string, making: Promise<void>, inQueue: boolean): Promise<void> {
    const kept = this.cfg.onboard?.skip.includes(`${i.platform}:${i.chat}`) ? undefined : this.heldUnmatched.keepWaiting(key, i);
    const again = () => {
      if (kept && !this.heldUnmatched.remove(kept)) return;
      // Its file was never downloaded; in the new group the agent is told so, as for a replayed one.
      const { mediaNotFetched, ...rest } = raw;
      const now: Inbound = mediaNotFetched && matchRoute(this.cfg, raw) ? { ...rest, text: [raw.text, HELD_MEDIA_NOTE].filter(Boolean).join('\n') } : raw;
      void this.handle(now).catch((e: Error) => this.log(`handle error key=${key}: ${e.message}`));
    };
    if (inQueue) { void making.then(again); return; }
    await this.queue.enqueue(key, async () => { await making; again(); });
  }

  /** defaults.hold_unmatched_minutes: keep a message no route knows (a DM, or a group message that
   *  addresses the bot) until a route for its chat exists. ' held' for the drop line when kept; the
   *  text never goes to the log. */
  private holdUnmatched(i: Inbound, key: string): string {
    if (!this.heldUnmatched.enabled || (i.isGroup && !i.mentioned)) return '';
    // Another gateway serves a skipped chat: it never gets a route here.
    if (this.cfg.onboard?.skip.includes(`${i.platform}:${i.chat}`)) return '';
    return this.heldUnmatched.hold(key, i) ? ' held' : '';
  }

  /**
   * Messages held while their chat had no route, handed in order to `handle` (every gate applies
   * again: allow_from, mention, max_in_per_hour, owners) once a route for the chat exists. Called at
   * daemon start and when a route is added live (connect, onboard). A message the gate drops now is
   * dropped for good: it is no longer unmatched, so it is not held again.
   * `ready` (daemon start): taken and given their place in each chat's queue at once, so a live message
   * queues behind them, but run only once it settles (the platforms and plugins are up).
   */
  replayHeld(ready?: Promise<void>): void {
    const out = this.heldUnmatched.take((i) => matchRoute(this.cfg, i) !== undefined);
    if (!out.length) return;
    const counts = new Map<string, number>();
    for (const e of out) counts.set(e.key, (counts.get(e.key) ?? 0) + 1);
    for (const [key, n] of counts) this.log(`replayed key=${key} n=${n}`);
    // Marked on both paths (kept by this run or read back): an old message, plain text, no file.
    const mark = (e: (typeof out)[number]): Inbound => ({ ...e.i, media: [], heldAt: e.receivedAt, origin: { kind: 'turn', sender: HELD_ORIGIN, chat: e.key } });
    if (!ready) {
      for (const e of out) void this.handle(mark(e)).catch((err: Error) => this.log(`handle error key=${e.key}: ${err.message}`));
      return;
    }
    for (const key of counts.keys()) {
      const mine = out.filter((e) => e.key === key);
      void this.queue.enqueue(key, async () => {
        await ready;
        for (const e of mine) await this.handle(mark(e), true).catch((err: Error) => this.log(`handle error key=${key}: ${err.message}`));
      }).catch((err: Error) => this.log(`held replay failed key=${key}: ${err.message}`));
    }
  }

  /** The daemon's 60 s timer: held messages past hold_unmatched_minutes go, and old relayed lines (dropOldRelays). */
  expireHeld(): void { this.heldUnmatched.expireNow(); this.dropOldRelays(); }

  /** Is a profile armed for this platform now? A failed check counts as armed: nothing is onboarded on it. */
  private armedFor(platform: Platform): boolean {
    const c = this.opts.connect;
    if (!c) return false;
    try { return !!c.armed(platform); } catch (e) { this.log(`connect check failed: ${(e as Error).message}`); return true; }
  }

  /** Would this message in an unknown chat take the profile armed for its platform? The same senders
   *  and chats onboarding takes (onboard.owners, not skipped, not a command, the bot mentioned in a
   *  group, whatever the arm's mention), and an entry that is there now. Anything else goes the way it always went. */
  private connectable(i: Inbound): boolean {
    const c = this.opts.connect, ob = this.cfg.onboard;
    if (!c || !ob || parseCommand(i.text) || ob.skip.includes(`${i.platform}:${i.chat}`)) return false;
    let a: ReturnType<NonNullable<OrchestratorOptions['connect']>['armed']>;
    try { a = c.armed(i.platform); } catch (e) { this.log(`connect check failed: ${(e as Error).message}`); return false; }
    if (!a || !this.isOwner(i, a.owners)) return false;
    // In a group the bot must be mentioned, whatever the route to come will answer (review fix M2):
    // with mention: any on the arm, any unmentioned owner line in any unrouted group the bot is in
    // would take the profile. The route's mention governs only the messages after the bind.
    return !(i.isGroup && !i.mentioned);
  }

  /**
   * The bot was added to a group (WhatsApp group-participants add, Telegram my_chat_member). With a
   * profile armed for the platform and the one who added it an owner (any of `by`: a phone, a lid),
   * the chat is routed to it at once, before anyone writes, so the group's next messages go to the
   * agent. No line in the chat and no turn: the group is other people's conversation. Anything else
   * does nothing here; an owner's first message stays the way in.
   */
  /** `at`: when the add happened (ms), if the platform says: an add from before the arm (a replay after a
   *  reconnect) does not use it. */
  /** Chats a join event is routing now: their messages wait for it (handle). */
  private readonly joining = new Set<string>();

  async joined(platform: Platform, chat: string, by: string[], at?: number): Promise<void> {
    // The group `angelia profile new` is making now takes no armed profile: known once it is routed.
    if (platform === 'whatsapp' && this.newProfiles.making) await this.newProfiles.making;
    const c = this.opts.connect, ob = this.cfg.onboard, key = `${platform}:${chat}`;
    if (!c || !ob || ob.skip.includes(key) || this.cfg.routes.some((r) => r.platform === platform && r.chat === chat && r.thread === undefined)) return;
    let a: ReturnType<typeof c.armed>;
    try { a = c.armed(platform); } catch (e) { this.log(`connect check failed: ${(e as Error).message}`); return; }
    if (!a) return;
    if (!by.some((id) => a.owners.includes(id))) { this.log(`connect skipped key=${key} reason=added-by-not-owner by=${by.join('/') || 'unknown'}`); return; }
    // The add's time is the platform's, in whole seconds, and the arm's this machine's: an add a moment
    // before the arm (truncated, or a clock a little off) is the owner's add, not a replay.
    if (at !== undefined && a.at !== undefined && at + JOIN_CLOCK_SLACK_MS < a.at) { this.log(`connect skipped key=${key} reason=added-before-arm`); return; }
    this.joining.add(key);
    await this.queue.enqueue(key, async () => {
      try {
        if (this.cfg.routes.some((r) => r.platform === platform && r.chat === chat)) return;
        const chatName = await this.senders[platform]?.chatName?.(chat).catch(() => undefined);
        const made = await c.bind({ platform, chat }, chatName);
        this.log(`connected key=${key} profile=${made.name} on=join`);
        this.replayHeld();
        void made.git?.then((g) => this.log(`connect git key=${key} profile=${made.name} ${g}`));
      } catch (e) {
        const code = (e as { code?: string }).code;
        this.log(code === 'not-armed' || code === 'routed' ? `connect skipped key=${key} reason=${code}` : `connect failed key=${key} ${(e as Error).message}`);
      } finally { this.joining.delete(key); }
    });
  }

  /** First message from an owner in a new chat with a profile armed: route the chat to it, then run the turn with a short preface. */
  private async connect(i: Inbound, key: string): Promise<void> {
    // A second message that queued behind the first finds the route already made.
    const route = matchRoute(this.cfg, i);
    if (route) { await this.turn(i, key, route.profile, { bare: isAgentCommand(i) }); return; }
    let made: Onboarded;
    try {
      const chatName = await this.senders[i.platform]?.chatName?.(i.chat).catch(() => undefined);
      made = await this.opts.connect!.bind(i, chatName);
    } catch (e) {
      const code = (e as { code?: string }).code;
      // Another chat took the arm, or it expired, while this one waited: as if nothing had been armed.
      if (code === 'not-armed') { this.log(`connect skipped key=${key} reason=not-armed`); return this.notRouted(i, key, 'unmatched', true); }
      // Routed on disk and waiting for a restart: the owner's route, not to be doubled. Nothing is said.
      if (code === 'routed') { this.log(`connect skipped key=${key} reason=routed`); return; }
      this.log(`connect failed key=${key} ${(e as Error).message}`);
      // Never in a group, where others read along; a DM gets one fixed line, with no ids in it.
      if (!i.isGroup) await this.reply(i, CONNECT_FAILED_LINE);
      return;
    }
    this.log(`connected key=${key} profile=${made.name}`);
    // Held earlier messages of this chat queue behind this turn.
    this.replayHeld();
    const name = made.name;
    void made.git?.then((g) => this.log(`connect git key=${key} profile=${name} ${g}`));
    // No "Connected" line: in a group already in use, the others would read it. The log has it.
    await this.turn(i, key, made.name, { preface: made.prompt });
  }

  /** First message from an owner in an unknown chat: make its profile, then run the turn with the onboarding prompt. */
  private async onboard(i: Inbound, key: string): Promise<void> {
    // A second message that queued behind the first finds the route already made.
    const route = matchRoute(this.cfg, i);
    if (route) return this.turn(i, key, route.profile, { bare: isAgentCommand(i) });
    let made: Onboarded;
    try {
      const chatName = await this.senders[i.platform]?.chatName?.(i.chat).catch(() => undefined);
      made = await this.opts.onboard!(i, chatName);
    } catch (e) {
      this.log(`onboard failed key=${key} ${(e as Error).message}`);
      return this.reply(i, ONBOARD_FAILED_LINE);
    }
    this.log(`onboarded key=${key} profile=${made.name}${made.noTmux ? ` tui=false tmux=${made.noTmux}` : ''}`);
    this.replayHeld();
    const name = made.name;
    void made.git?.then((g) => this.log(`onboard git key=${key} profile=${name} ${g}`));
    await this.reply(i, `New chat. I made a profile for it, named ${made.name}. Its agent will ask what this chat is for.${made.noTmux ? `\n${printModeLine([made.name], made.noTmux)}` : ''}`);
    return this.turn(i, key, made.name, { preface: made.prompt });
  }

  private modelCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> { return this.chatCommands.modelCommand(i, key, profileName, value); }
  private effortCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> { return this.chatCommands.effortCommand(i, key, profileName, value); }
  private routerCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> { return this.chatCommands.routerCommand(i, key, profileName, value); }
  private backendCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> { return this.chatCommands.backendCommand(i, key, profileName, value); }

  /** /sh: runs outside the brain queue so it works even while a turn is stuck. Opt-in per profile. */
  private async shell(i: Inbound, key: string, profileName: string, profile: Profile, script: string): Promise<void> {
    if (!profile.shell) return this.reply(i, `Shell is off for profile ${profileName}. Set shell: true in routing.yaml to enable /sh.`);
    this.log(`sh key=${key} sender=${i.sender} chars=${script.length}`);
    const r = await runShell(script, { cwd: profile.cwd, env: this.childEnv(profileName).env, timeoutMs: profile.shell_timeout_seconds * 1000 });
    this.log(`sh done key=${key} exit=${r.timedOut ? 'timeout' : r.code}`);
    return this.reply(i, r.text);
  }

  /** Environment for a profile's agent and `/sh`: no bot token, no billing variable, and of the
   *  secrets only the ones this profile's capabilities name. With no profile: the tmux server's. */
  private childEnv(profileName?: string): ChildEnv {
    return profileEnv(this.opts.env ?? process.env, this.opts.secrets ?? {}, tableSecrets(this.cfg), profileName ? capabilityEnv(this.cfg, profileName) : []);
  }

  /** The absolute executable for a profile, looked up now rather than trusted to the daemon's PATH.
   *  A test's `bins` override is taken as given. */
  private binFor(profile: Profile): string | undefined {
    return this.opts.bins?.[profile.backend] ?? locateBin(profileBin(profile), this.opts.env ?? process.env);
  }

  private brainFor(key: string, name: string, cut: () => boolean): Promise<Brain | undefined> {
    return this.pool.brainFor(key, name, cut);
  }

  /** The MCP launch from a Claude profile's guard and the compile's settings file of it, for the
   *  terminal line (so it names no address); nothing when the guard has none. */
  private terminalMcp(name: string, cwd: string): { mcp?: McpLaunch; settingsFile?: string } {
    const state = this.opts.stateDir ?? join(homedir(), '.angelia');
    const mcp = guardMcpLaunch(state, name, cwd);
    return mcp ? { mcp, settingsFile: launchSettingsFile(state, name, mcp.settings) } : {};
  }

  private scheduleBrainDrop(key: string): Promise<void> {
    if (this.running.has(key)) return Promise.resolve();
    this.turnOverrides.delete(key);
    const p = this.pool.dropBrain(key)
      .catch((e) => this.log(`plugin config brain drop failed key=${key}: ${(e as Error).message}`))
      .finally(() => { this.pendingDrops.delete(p); });
    this.pendingDrops.add(p);
    return p;
  }

  /** Return an owner-only, revocable plugin config updater bound strictly to `pluginId` on `route`. */
  private pluginSetConfig(
    pluginId: string,
    key: string,
    sender: string,
    profile: Profile,
    route: ResolvedRoute,
    isActive: () => boolean,
    onDrop?: (p: Promise<void>) => void,
  ): ChatCommandContext['setConfig'] {
    if (!this.opts.setPluginConfig) return undefined;
    return (scope, value): PluginConfigResult => {
      const validScope = scope === 'route' || scope === 'profile' || scope === 'instance';
      const scopeLabel = validScope ? scope : 'invalid';
      const refuse = (reason: string): PluginConfigResult => {
        this.log(`plugin config refused key=${key} sender=${sender} plugin=${pluginId} scope=${scopeLabel}: ${reason}`);
        return { ok: false, reason };
      };
      if (!validScope) return refuse('invalid plugin config scope');
      if (!isActive()) {
        return refuse('setConfig is only valid during the owner command invocation');
      }
      if (scope === 'instance' && (profile.isolated || !this.instanceOwner(key, sender))) {
        return refuse('instance-wide plugin config requires an instance owner on a non-isolated profile');
      }
      if (scope === 'route' && route.platform !== 'whatsapp' && route.platform !== 'telegram') {
        return refuse('This virtual platform chat cannot save route-level plugin config.');
      }
      try {
        const res = this.opts.setPluginConfig!({
          pluginId,
          scope,
          profile: route.profile,
          ...(scope === 'route'
            ? { route: { platform: route.platform as Route['platform'], chat: route.chat, ...(route.thread !== undefined ? { thread: route.thread } : {}) } }
            : {}),
          value,
        });
        this.log(`plugin config updated key=${key} sender=${sender} plugin=${pluginId} scope=${scope}${res?.path ? ` path=${res.path}` : ''}`);
        const disabled = value === false || value === null || (typeof value === 'object' && value !== null && (value as { enabled?: unknown }).enabled === false);
        if (disabled) {
          const allKeys = new Set([...this.pool.brains.keys(), ...this.pool.parked.keys()]);
          const affected = scope === 'route'
            ? (allKeys.has(key) ? [key] : [])
            : scope === 'profile'
              ? [...allKeys].filter((k) => this.profileName(k) === route.profile)
              : [...allKeys];
          for (const k of affected) {
            const p = this.scheduleBrainDrop(k);
            onDrop?.(p);
          }
        }
        return { ok: true, ...(res?.path ? { path: res.path } : {}) };
      } catch (e) {
        return refuse(e instanceof Error ? e.message : String(e));
      }
    };
  }

  private pluginCatalog(key: string, profileName: string, backend: BackendName): Promise<Catalog> {
    return this.chatCommands.catalogForBackend(profileName, backend, key);
  }

  /** Is there a conversation to resume? A row is marked started only when a turn ends well, but Claude Code
   *  keeps a transcript from the first prompt on: after a first turn that was stopped or cut, a launch
   *  with --session-id is refused ("already in use") and the context would be lost. The row stays not
   *  started, so a resume that fails still gets the one retry under a fresh id (freshRetry). Every
   *  project's folder is looked in, as placeTranscript does before the resume; Claude Code's own check
   *  may see the cwd's folder only. `angelia ask` still answers fresh for such a row. */
  private hasConversation(row: SessionRow, profile: Profile): boolean {
    if (row.started || rowBackend(row, profile.backend) !== 'claude-code' || !this.opts.transcripts) return row.started;
    return findTranscripts(row.id, this.opts.transcripts === true ? projectsDir() : this.opts.transcripts).length > 0;
  }

  /** Async plugin preparation resolved before synchronous `makeBrain`. */
  private async prepareBrain(key: string, name: string, row: SessionRow): Promise<PreparedBrain> {
    const plugins = this.opts.plugins;
    if (!plugins) return { customPatches: [], launchPatches: [] };
    const profile = this.profileFor(key) ?? this.cfg.profiles[name];
    const route = this.resolveRoute(key);
    const session: { id: string; started: boolean } = { id: row.id, started: this.hasConversation(row, profile) };
    const customPatches = await plugins.customizeBrain({ key, profileName: name, profile, session }, this.cfg);
    const launchPatches = await plugins.runBeforeLaunch(this.cfg, { key, profileName: name, profile, route, session });
    return { customPatches, launchPatches };
  }

  /** A brain for one session of a chat, with its listeners, not started. `own`: a job's session of its
   *  own (jobSession): print mode, none of the chat's turn overrides or listeners, and `own.key` in place
   *  of the chat's in its environment and API token. Plugin patches apply as to the chat's. */
  private makeBrain(key: string, name: string, row: SessionRow, prepared?: PreparedBrain, own?: { key: string }): Brain {
    const routed = this.profileFor(key) ?? this.cfg.profiles[name];
    const profile = own ? { ...routed, tui: false } : routed;
    const route = this.resolveRoute(key);
    const plugins = this.opts.plugins;
    const session: { id: string; started: boolean } = { id: row.id, started: this.hasConversation(row, profile) };
    const turnOverride = own ? undefined : this.turnOverrides.get(key);
    const customPatches = prepared?.customPatches ?? [];
    const launchPatches = prepared?.launchPatches ?? [];

    let baseProfile = profile;
    // A platform may tune only these profile fields: cwd, permission_mode, add_dirs, sandbox and the
    // like stay what the compile and the launch guard checked.
    for (const p of customPatches) {
      if (!p.profile) continue;
      const allowed = Object.fromEntries(Object.entries(p.profile).filter(([k]) => PLUGIN_PROFILE_KEYS.has(k)));
      baseProfile = { ...baseProfile, ...allowed };
    }
    const baseModel = baseProfile.model;
    const baseEffort = baseProfile.effort;
    if (turnOverride?.model !== undefined || turnOverride?.effort !== undefined) {
      baseProfile = {
        ...baseProfile,
        ...(turnOverride.model !== undefined ? { model: turnOverride.model } : {}),
        ...(turnOverride.effort !== undefined ? { effort: turnOverride.effort } : {}),
      };
    }
    const effective = withOverrides(baseProfile, row);
    const env = this.childEnv(name);
    // The chat's own API token is a secret like the capability ones: in tmux mode it reaches the
    // pane through the private file, never a command line.
    const envKey = own?.key ?? key;
    if (!own) this.epochs?.given(key, name);
    const epoch = own ? 0 : this.tokenEpoch(key);
    const api = this.opts.sessionToken?.(envKey, epoch);
    const state = this.opts.stateDir ?? join(homedir(), '.angelia');

    // A turn hook's system text is added after Angelia's own self prompt, never in place of it.
    let system = [this.opts.selfPrompt?.(name), turnOverride?.system].filter((x) => x !== undefined && x !== '').join('\n\n') || undefined;
    const extraDeny: string[] = [];
    const extraArgs: string[] = [];
    let extraSettings: Record<string, unknown> | undefined;
    const mergedEnv: NodeJS.ProcessEnv = { ...env.env };
    for (const patch of [...customPatches, ...launchPatches]) {
      if (patch.system !== undefined) system = patch.system;
      if (patch.deny?.length) extraDeny.push(...patch.deny);
      if (patch.extraArgs?.length) extraArgs.push(...patch.extraArgs);
      if (patch.extraSettings) extraSettings = { ...extraSettings, ...patch.extraSettings };
      if (patch.env) {
        for (const [k, v] of Object.entries(patch.env)) {
          if (!STRIP_ENV.includes(k)) mergedEnv[k] = v;
        }
      }
    }
    const stopChecks = plugins?.stopChecksForProfile(name, this.cfg, route);
    const isCoreRoute = route?.platform === 'whatsapp' || route?.platform === 'telegram';
    const onStreamRow = plugins
      ? (streamRow: Record<string, unknown>) => plugins.dispatchStreamRow(this.cfg, {
          key,
          profileName: name,
          backend: effective.backend,
          route: isCoreRoute ? matchRoute(this.cfg, parseSessionKey(key)) : route,
          row: streamRow,
        })
      : undefined;

    // The MCP launch from the guard, never from the record in the agent's own folder (connectors fix2 N1),
    // and its keys by a file in the state folder, so print mode's command line names no address.
    const mcp = effective.backend === 'claude-code' ? guardMcpLaunch(state, name, effective.cwd) : undefined;
    // A secret of this CLI process alone (turn-origin grants): a process from an earlier session, a
    // job or another profile holds the chat's token, never this. A new process gets a new one.
    // A parked brain's pane that this one reattaches by name keeps its CLI process, which holds the
    // parked brain's secret (M1): that secret goes on. A pane launched anew gets a new one.
    const parked = this.pool.parked.get(key);
    const parkedName = (parked as { name?: unknown } | undefined)?.name;
    const reuse = !own && parked && effective.tui && typeof parkedName === 'string' && parkedName === remoteControlName(effective, session) ? this.turnSecrets.get(parked) : undefined;
    const turnSecret = reuse ?? randomBytes(24).toString('base64url');
    const b = createBrain(effective, session, {
      bin: this.binFor(effective), env: { ...mergedEnv, ANGELIA_SESSION_KEY: envKey, ANGELIA_TURN_SECRET: turnSecret, ...(api ? { ANGELIA_API_TOKEN: api } : {}) },
      hostEnv: this.childEnv().env, granted: [...env.granted, 'ANGELIA_TURN_SECRET', ...(api ? ['ANGELIA_API_TOKEN'] : [])].sort(), withheld: env.withheld,
      permissionTimeoutMs: this.cfg.defaults.permission_timeout_minutes * 60_000,
      system,
      projectsDir: this.opts.transcripts === true ? projectsDir() : this.opts.transcripts,
      apiSocket: join(this.opts.stateDir ?? join(homedir(), '.angelia'), API_SOCKET),
      profileName: name,
      ...(epoch ? { tokenEpoch: epoch } : {}),
      stateOpen: stateOpenPaths(this.cfg, name, this.opts.stateDir ?? join(homedir(), '.angelia')),
      ...(effective.backend === 'claude-code' ? { mcp, mcpSettingsFile: mcp ? launchSettingsFile(state, name, mcp.settings) : undefined } : {}),
      // Only a session that may take messages into a running turn gets the PreToolUse hook (intoTurnAllowed).
      midturn: !own && effective.tui && effective.midturn !== false,
      ...(extraDeny.length ? { deny: extraDeny } : {}),
      ...(extraArgs.length ? { extraArgs } : {}),
      ...(extraSettings ? { extraSettings } : {}),
      ...(stopChecks?.length ? { stopChecks: brainStopChecks(stopChecks) } : {}),
      ...(onStreamRow ? { onStreamRow } : {}),
      ...(this.opts.blockedCheckMs !== undefined ? { blockedCheckMs: this.opts.blockedCheckMs } : {}),
    });
    this.brainState.set(b, { baseModel, baseEffort, system: turnOverride?.system });
    this.turnSecrets.set(b, turnSecret);
    b.on('log', (line: string) => this.log(`${line} key=${key}`));
    if (own) return b;
    b.on('connectors-short', (text: string, blocked: string[] = []) => this.connectorsShort(name, text, blocked));
    // A prompt nobody answered is denied; the chat hears it, or the turn just seems to go wrong.
    b.on('permission-timeout', (id: string) => {
      this.log(`permission timed out key=${key} id=${id.slice(0, 8)}`);
      this.answered(key, id, false, 'timeout');
      // An app turn's request was never in the chat, so neither is its timeout; the client has the event.
      if (this.running.get(key)?.surface === 'app') return;
      void this.notify(key, this.lineTable(key).permTimeout(shortId(id)), undefined, { ownLine: true }).catch((e) => this.log(`permission timeout note: ${(e as Error).message}`));
    });
    // tmux mode, between turns: an answer no turn waits for (a late one, or to a turn the agent started itself).
    b.on('unasked', (a: UnaskedAnswer) => { void this.unasked(key, a); });
    // Print mode: a background task ended; the CLI may start a turn of its own on it (M3).
    b.on('task-ended', () => this.addOrigin(key, { kind: 'turn', sender: 'the CLI: a background task\'s end', chat: key, at: new Date().toISOString() }));
    // Between turns: a permission of a turn the agent started by itself goes the profile's way, as one in
    // a chat turn does (TuiBrain.betweenTurns; print mode: ClaudeBrain.unread).
    b.on('self-permission', (e: SelfPermission) => { void this.selfPermission(key, b, e).catch((err) => this.log(`permission between turns failed key=${key} ${(err as Error).message}`)); });
    b.on('self-permission-answered', (e: { id: string; allow: boolean }) => {
      if (!this.asks.get(key)?.has(e.id)) return;
      this.answered(key, e.id, e.allow, 'terminal');
      void this.notify(key, this.lineTable(key).permAnswered(e.allow, 'pane'), undefined, { source: null }).catch((err) => this.log(`permission note failed key=${key} ${(err as Error).message}`));
    });
    return b;
  }

  /**
   * A permission request between the chat's turns of a turn nobody typed here (TuiBrain.betweenTurns,
   * ClaudeBrain.unread), with what ties that turn to the chat (`e.work`). The pane is the chat's session, so the levels
   * decide a turn tied to the chat's own work as in a chat turn: refuse and approve at once (the same
   * caps per turn), ask in the chat, where only an owner answers (yes <id>, a bare word, a button). Work
   * a peer's turn started (sender `profile`, as in runTurn) is refused at once but never approved: it is
   * asked. A turn nothing ties to the chat's work (a scheduled prompt, another session's message, one
   * the hook could not place: it may be the owner's own in the Claude app) is always asked, under its
   * own line; the levels act on it at once neither way.
   */
  private async selfPermission(key: string, b: Brain, e: SelfPermission): Promise<void> {
    const profile = this.profileFor(key);
    if (!profile || this.oldSessions.moved(key)) { b.answerPermission(e.id, false); this.log(`permission between turns denied key=${key} tool=${e.tool} reason=not-routed`); return; }
    const name = this.profileName(key) ?? '';
    const d = decide(permissionPolicy(profile), e.request, { cwd: profile.cwd });
    const turn = e.work === 'chat' ? 'a turn the agent started by itself' : e.work === 'peer' ? 'a turn tied to a peer\'s work' : 'a turn nothing ties to the chat\'s work';
    const by = `${d.rule ? `by=${d.rule}` : `by=default ${d.level}${d.unchecked ? ', rules not checkable on this request' : ''}`} (between turns, ${turn})`;
    let n = this.selfCounts.get(key);
    if (!n || n.turn !== e.turn) this.selfCounts.set(key, n = { turn: e.turn, approved: 0, denied: 0 });
    let capped = false;
    const chat = this.chatOf(key);
    // Customers read a customer's chat, and only an owner may answer there: what the role refuses is refused, not asked.
    if (e.work === 'none' && !(profile.role === 'customer' && d.level === 'refuse')) { if (d.level !== 'ask') this.log(`permission asked key=${key} tool=${e.tool} ${by}: nothing ties it to the chat's work, so the levels do not ${d.level} it at once`); }
    else if (d.level === 'refuse') {
      if (++n.denied > AUTO_DENY_MAX) {
        this.log(`permission auto-denied ${AUTO_DENY_MAX} times key=${key} between turns: session stopped`);
        await this.dropBrain(key); // not stop(): a message prepared meanwhile is no part of that turn, and goes on
        await this.toldOwn(chat, this.lineTable(key).autoDenyCap(AUTO_DENY_MAX)).catch(() => {});
        return;
      }
      if (b.answerPermission(e.id, false, { message: AUTO_DENY_MESSAGE })) { this.log(`permission auto-denied key=${key} tool=${e.tool} ${by}`); this.decisions.add(name, { key, decision: 'refused', tool: e.tool, what: e.preview, by: 'rule, between turns', ...(d.rule ? { rule: d.rule } : {}) }); this.denied.add(key); }
      else {
        this.log(`permission auto-deny failed key=${key} tool=${e.tool}: no hook waits for it (between turns)`);
        await this.reply(chat, this.lineTable(key).autoDenyFailed()).catch((err) => this.log(`notice failed key=${key} ${(err as Error).message}`));
      }
      return;
    }
    // As in a chat turn (runTurn): what a peer's turn started is never approved by the levels.
    else if (d.level === 'approve' && e.work === 'peer') this.log(`permission asked key=${key} tool=${e.tool} ${by}: a peer's work is never auto-approved`);
    else if (d.level === 'approve') {
      if (++n.approved > AUTO_APPROVE_MAX) {
        if (n.approved === AUTO_APPROVE_MAX + 1) this.log(`permission auto-approved ${AUTO_APPROVE_MAX} times key=${key} between turns: the rest of that turn is asked`);
      } else if ((capped = this.overDailyCap(name, profile, key, e))) {
        // Asked below, with a line saying why.
      } else if (b.answerPermission(e.id, true)) { this.log(`permission auto-approved key=${key} tool=${e.tool} ${by}`); this.decisions.add(name, { key, decision: 'approved', tool: e.tool, what: e.preview, by: 'rule, between turns', ...(d.rule ? { rule: d.rule } : {}) }); return; }
      else this.log(`permission auto-approve failed key=${key} tool=${e.tool}: asked instead (between turns)`);
    }
    if (e.work === 'chat' || d.level === 'ask') this.log(`permission asked key=${key} tool=${e.tool} ${by}`);
    const whole = wholeRequest(e);
    const meta: AskMeta = { name, plain: !d.rule && d.level === 'ask', sig: sigOf(e), kind: alwaysKind(e.request), turn: `self ${e.turn}`, request: e.request, whole, under: this.askedUnder(key) };
    if (await this.joinDuplicate(key, e, meta, chat)) return;
    let open = this.asks.get(key);
    if (!open) this.asks.set(key, open = new Map());
    const ask: WaitingPermission = { key, at: new Date().toISOString(), id: e.id, tool: e.tool, preview: e.preview, ...(e.detail ? { detail: e.detail } : {}), ...(whole.digest ? { digest: whole.digest } : {}) };
    open.set(e.id, ask);
    this.askMeta.set(ask, meta);
    const out = this.showing(ask);
    this.emit(key, { type: 'permission', id: e.id, tool: e.tool, preview: e.preview, ...(e.detail ? { detail: e.detail } : {}), ...(whole.digest ? { digest: whole.digest } : {}), count: 1 });
    const was = this.takeRestored(key, e);
    const cap = capped && !was ? this.capLine(key, name, profile) : undefined, L = this.lineTable(key);
    await this.postAsk(key, chat, ask, was ? L.stillWaiting() : `${cap ? `${cap}\n` : ''}${L.selfAsk(e.work === 'none')}`, was);
    out();
    this.saveAsks();
  }

  /** The request's line, with its whole text before it when the line cut that. The answer can come at any moment, a
   *  plugin's as soon as the event is out: a line sent after it has no buttons, and one it overtook loses them. */
  private async postAsk(key: string, to: Inbound, ask: WaitingPermission, lead?: string, was?: StoredAsk): Promise<void> {
    const over = () => this.asks.get(key)?.get(ask.id) !== ask;
    try {
      const detail = ask.detail && !was ? await this.post(to, ask.detail) : [];
      const line = await this.post(to, `${lead ? `${lead}\n` : ''}${this.lineTable(key).permission(shortId(ask.id), ask.tool, ask.preview)}`, false, false, over() ? undefined : ask.id);
      const platform = line.at(-1)?.at;
      this.posted.set(ask, { ...(was ? { local: was.local, ...(was.platform !== undefined ? { platform: was.platform } : {}) } : { local: Date.now(), ...(platform !== undefined ? { platform } : {}) }), ...(was?.noBare || this.justClosed(key) ? { noBare: true as const } : {}) });
      this.warmMembers(key);
      this.keepLines(key, ask.id, [...(was?.lines.map((id) => ({ id })) ?? []), ...detail, ...line]);
      // As for one answered elsewhere after its line (answered): a bare word typed for it may be on its way.
      if (over()) { this.askOver(key, ask); this.closed.set(key, Date.now()); }
    } catch (err) { this.log(`permission line failed key=${key} ${(err as Error).message}`); }
  }

  /** The request's line is on its way to the chat; the caller says when it is out, so what is told of its answer comes after. */
  private showing(ask: WaitingPermission): () => void {
    let out!: () => void;
    this.shown.set(ask, new Promise<void>((r) => { out = r; }));
    return out;
  }

  /** The chat itself, as a line posted into it is addressed (notify): no message is being answered. */
  private chatOf(key: string): Inbound {
    const k = parseSessionKey(key);
    return { ...k, sender: '', text: '', isGroup: isGroupChat(k.platform, k.chat), mentioned: false, media: [] };
  }

  /** `bare`: the message is a CLI command and goes as is, without the envelope. `preface` goes before
   *  the message, to the agent only (the onboarding prompt); the session label stays the message. */
  /** `follow`: no message goes in; the events are those of a turn already running (a /resume of a
   *  session sent to the background), delivered as any turn's are. */
  /** In tmux mode, the messages
   *  typed into it are settled here too, in the same place in the chat's queue: those it took are
   *  answered by its answer (queued again as turns of their own when it failed); those it did not take
   *  Claude Code runs as the next turn, which is read as a turn of the chat's (followAbsorbed). */
  private async turn(i: Inbound, key: string, name: string, o: TurnOptions = {}): Promise<void> {
    // The first message in a group made by `angelia profile new` whose owner had to join it by a link. Read
    // here, when the turn runs: whether the owner was in is known only once the queue before it is done.
    if (i.platform === 'whatsapp' && !o.bare && !o.follow && o.preface === undefined && !['', 'local', 'profile'].includes(i.sender)) {
      const first = this.newProfiles.takeFirst(i.chat);
      if (first !== undefined) o = { ...o, preface: first };
    }
    if (this.tableMoved && !o.follow) {
      if (!this.stillTaken(i, key, name, o)) return;
      let ready: boolean;
      this.resetting.add(key); // a /stop meanwhile is for this message (stop)
      try { ready = await this.newSettings(i, key); } finally { this.resetting.delete(key); }
      if (!ready) return;
      // Again: that may have taken minutes, and the table may have changed once more.
      const now = this.stillTaken(i, key, name, o);
      if (!now) return;
      ({ name, o } = now);
    }
    try { await this.turnRounds(i, key, name, o); }
    // The turn is over: a session of the table before the last live change goes now.
    finally { if (!this.stopping && !this.closingDown) { await this.moveBackend(key); await this.oldSessions.settle(key); } }
  }

  /** The chat's CLI of the backend another chat's /backend left goes, now that no turn of the chat runs in it. */
  private async moveBackend(key: string): Promise<void> {
    const why = this.pool.leaving.get(key), b = this.brains.get(key);
    const now = this.profileFor(key)?.backend, runs = b?.alive ? (b as { profile?: Profile }).profile?.backend : undefined;
    if (why === undefined) {
      // The table changed and the command has not got to this chat yet (it waits for the new CLI's setup).
      if (runs && now && runs !== now && !this.oldSessions.get(key)) await this.forget(key);
      return;
    }
    this.pool.leaving.delete(key);
    // Its turn began on the new backend already, or the profile is back on the one it never left.
    if (runs && runs === now) return;
    if (this.cfg.defaults.session_brief && this.recent.of(key).length) this.briefs.set(key, why);
    await this.forget(key);
    this.log(`backend moved key=${key}: ${why}`);
  }

  private async turnRounds(i: Inbound, key: string, name: string, o: TurnOptions): Promise<void> {
    let failed = await this.turnOnce(i, key, name, o);
    // Bounded: each round is a turn that took new messages.
    for (let round = 0; round < 50; round++) {
      const joined = this.intoTurnTaken.get(key);
      this.intoTurnTaken.delete(key);
      const b = this.brains.get(key);
      const out = b?.absorbOutcome?.();
      // None typed into it that this chat knows of: a turn Claude Code may run next is left to the reader
      // between turns (its answer goes out as an unasked one).
      if (!joined?.length) { b?.releaseFollow?.(); return; }
      const n = Math.min(out?.taken ?? joined.length, joined.length);
      const taken = joined.slice(0, n), untaken = joined.slice(n);
      const end = (list: typeof joined, why: string | undefined, movedTo?: string) => { for (const t of list) this.emit(key, { type: 'turn-end', turn: t.turn, ok: !why, ...(why ? { reason: why } : {}), queued: this.queue.queued(key), ...(movedTo ? { answerMoved: true, movedTo } : {}) }); };
      // The messages it took are answered by its answer: moved with it, when it moved.
      end(taken, failed, this.movedLast.get(key));
      // /stop, /new: what was typed into the turn goes with it, as what waited for it does.
      if (failed === 'stopped') { b?.releaseFollow?.(); end(untaken, failed); if (joined.length) this.log(`midturn: ${joined.length} message(s) typed into a stopped turn dropped key=${key}`); return; }
      // A stalled tmux ends the reader, not the turn: it runs on and answers them (late, or as a midturn
      // answer); queued again, each would run twice.
      if (failed && failed !== TMUX_STALLED) this.intoTurnAgain(key, name, taken, failed);
      // None left for a next turn this chat knows of: one the brain still waits for goes to the reader between turns.
      if (!untaken.length) { b?.releaseFollow?.(); return; }
      if (!b?.alive || !b.followAbsorbed) { b?.releaseFollow?.(); end(untaken, 'exit'); this.intoTurnAgain(key, name, untaken, 'the session is gone'); return; }
      // Claude Code runs them as one turn; its answer replies to the last of them.
      const last = untaken[untaken.length - 1].i;
      this.chatTurns.add(last);
      const f = await this.turnOnce(last, key, name, { follow: b.followAbsorbed(), midturnFollow: true, items: untaken.map((t) => t.i) });
      end(untaken.slice(0, -1), f);
      if (f && f !== 'stopped' && f !== TMUX_STALLED) this.intoTurnAgain(key, name, untaken, f);
      failed = f;
    }
    return;
  }

  /** Messages typed into a turn that failed (an error, the session gone): none was answered, so each
   *  is queued again as a turn of its own, once. */
  private intoTurnAgain(key: string, name: string, list: { i: Inbound }[], why: string): void {
    for (const { i } of list) {
      if (this.retyped.has(i)) { this.log(`midturn: a message typed into a failed turn is dropped, it failed once already key=${key} reason=${why}`); continue; }
      this.retyped.add(i);
      this.chatTurns.add(i);
      this.log(`midturn: a message typed into a failed turn is queued as its own key=${key} reason=${why}`);
      void this.queue.enqueue(key, () => this.turn(i, key, name, {}), { inbound: i, bare: false } satisfies AdoptWaiting).catch((e) => this.log(`midturn: queued again, failed key=${key}: ${(e as Error).message}`));
    }
  }

  private async turnOnce(i: Inbound, key: string, name: string, o: TurnOptions = {}): Promise<string | undefined> {
    // The daemon stops: a turn started now would run under adapters that are going, with its CLI ended.
    if (this.stopping) { this.log(`shutdown: turn not started key=${key}`); return; }
    this.running.set(key, i);
    if (!this.brains.get(key)?.alive) this.starting.add(key); // no CLI of it runs until the launch guard is passed
    this.denied.delete(key);
    const turn = i.turnId ?? randomUUID();
    this.turnIds.set(key, turn);
    {
      // A resumed or restored turn was started before this daemon read it: who wrote it is not proven.
      const items = o.follow && !o.midturnFollow
        ? [{ kind: 'turn' as const, sender: 'resumed turn', chat: key, at: new Date().toISOString() }]
        : (o.items ?? [i]).map((x) => this.originItem(x));
      const p = this.profileFor(key) ?? this.cfg.profiles[name];
      // Pending until the CLI shows this prompt opened a turn of its own in an idle session (H3): the
      // pane may still run another turn (a late message's, a woken one) that nobody here typed.
      this.origins.set(key, { i, turn, started: new Date().toISOString(), backend: this.map.getActive(key)?.backend ?? p?.backend ?? 'claude-code', items, pending: true });
      // A followed turn reads what the CLI runs, not what was typed: none of it is proven typed by anyone.
      if (o.follow) this.sessionLedger.taint(key, o.midturnFollow ? 'a turn the CLI ran for messages typed into the last one' : 'a turn resumed after a restart');
    }
    this.emit(key, { type: 'turn', turn, text: i.text, sender: i.senderName ?? i.sender, surface: i.surface ?? 'chat', queued: this.queue.queued(key) });
    let failed: string | undefined = 'exception';
    let reset: { oldId: string; newId: string } | undefined;
    // A CLI command that only reads or tidies the session (/compact, /cost) is no use of it; any other
    // command or skill is, and may start a new session too.
    // Jobs and other profiles' turns neither start a new session nor count as the chat's use.
    let uses = (!o.bare || !idleNeutral(i.text)) && i.sender !== 'local' && i.sender !== 'profile';
    let era = this.era.get(key) ?? 0;
    try {
      let outcome: IdleOutcome;
      if (uses && !o.follow && !o.resending) {
        // A failure here (a disk error) never costs the chat its turn: the old session goes on.
        try { outcome = await this.idleReset(key, name); }
        catch (e) { this.log(`idle reset failed key=${key}: ${(e as Error).message}`); }
      }
      if (outcome === 'moved' || this.stopping) { failed = 'stopped'; uses = false; this.log(`turn dropped key=${key}: stopped while its idle reset ran`); }
      else {
        if (outcome) reset = outcome;
        era = this.era.get(key) ?? 0;
        // idle_new_hours: the session is in use from the turn's start (a turn that fails still counts).
        if (uses) this.idleBook(() => this.map.touch(key));
        failed = await this.runTurn(i, key, name, o);
      }
    }
    finally {
      // Never throws (a full disk): the turn's own cleanup below must run.
      this.idleBook(() => {
        // The turn never ran (a plugin cancelled it, the launch was refused, no CLI): an idle reset it
        // made is undone, so the old session stays the chat's, as if no message came.
        if (reset && failed !== undefined && TURN_NOT_RUN.has(failed) && this.map.undoIdleReset(key, reset.oldId, reset.newId)) {
          this.briefs.delete(key);
          const u = this.undoState.get(key);
          if (u) { this.sessionLedger.restore(key, u.ledger); if (u.brief) this.briefs.set(key, u.brief); }
          this.log(`idle reset undone key=${key} reason=${failed}`);
        } else if (uses) this.map.touch(key);
        this.undoState.delete(key);
        // A /new or /resume since the turn began dropped the old conversation: nothing of it is kept.
        if ((this.era.get(key) ?? 0) !== era) { this.postsDuringTurn.delete(this.chatKey(key) ?? key); return; }
        // A failed message is kept for a later brief too: the new session should see what was asked.
        if (failed !== undefined && !TURN_NOT_RUN.has(failed) && failed !== 'stopped' && !o.bare && !o.follow && !o.resending && this.cfg.defaults.session_brief) {
          this.recent.add(key, [{ role: 'user', who: this.recentWho(i), text: i.text }]);
        }
        this.flushPosts(key);
      });
      const rec = this.origins.get(key);
      if (rec?.i === i) { this.origins.delete(key); this.grants.endTurn(key, rec.turn); }
      if (this.running.get(key) === i) {
        this.running.delete(key);
        this.starting.delete(key);
        this.preparing.delete(key);
        // Requests the turn left open (a /stop, a crash) are gone with it. One the brain still holds (asked
        // between turns, its hook waiting) stays: the chat can still answer it.
        const b = this.brains.get(key), open = this.asks.get(key);
        for (const [id, ask] of open ?? []) {
          if (b?.alive && b.hasPendingPermission(id)) continue;
          open!.delete(id);
          this.joins.get(key)?.delete(id);
          this.askOver(key, ask);
          // Only one that died with its CLI: what the CLI let go of, or a tmux pane still asks, may be answered in its own dialog.
          // Nor one a /stop or /new cut: the owner ended that work. (A failed turn moves the era itself, as its CLI is let go of.)
          if (rec?.i === i && rec.brain?.diedAsking?.(id) && (failed === undefined ? (this.era.get(key) ?? 0) === era : failed !== 'stopped')) this.keepLate(key, ask);
          if (this.posted.has(ask)) this.closed.set(key, Date.now());
        }
        if (!open?.size) this.asks.delete(key);
        void this.compileHeld(name);
      }
      this.lastTurn.set(key, i);
      // A woken turn that began after this turn's Enter and ended while it ran gets its line now, unless
      // the agent posted meanwhile (wokenLine). One that began before the Enter was dropped (beforeEnter).
      const woken = this.wokenPending.get(key);
      if (woken !== undefined && !this.running.has(key)) {
        this.wokenPending.delete(key);
        void this.wokenLine(key, woken);
      }
      const movedTo = this.turnMoved.get(key);
      const answerMoved = this.turnMoved.delete(key);
      this.movedLast.set(key, movedTo);
      const answerNotMoved = this.turnNotMoved.get(key);
      this.turnNotMoved.delete(key);
      this.emit(key, { type: 'turn-end', turn, ok: !failed, ...(failed ? { reason: failed } : {}), queued: this.queue.queued(key), ...(answerMoved ? { answerMoved: true, movedTo } : {}), ...(answerNotMoved ? { answerNotMoved } : {}) });
      const answer = this.turnAnswers.get(key);
      this.turnAnswers.delete(key);
      this.turnOverrides.delete(key);
      if (this.opts.plugins) {
        const effProfile = this.profileFor(key) ?? this.cfg.profiles[name];
        if (effProfile) {
          // Not awaited: a slow afterTurn must not hold the chat's queue (runAfterTurn never rejects).
          void this.opts.plugins.runAfterTurn(this.cfg, {
            key,
            profileName: name,
            profile: effProfile,
            route: this.resolveRoute(key),
            inbound: i,
            ok: !failed,
            ...(failed ? { reason: failed } : {}),
            ...(answer !== undefined ? { answer } : {}),
            ...(answerMoved ? { answerMoved: true } : {}),
            ...(answerNotMoved ? { answerNotMoved } : {}),
          });
        }
      }
    }
    return failed;
  }

  /** The waits before each retry of a turn the API failed, in ms. */
  private apiRetryWaits(): number[] {
    const t = this.opts.apiRetryMs;
    const minutes = this.cfg.defaults.api_retry_minutes;
    if (Array.isArray(t)) return t;
    return t !== undefined ? minutes.map(() => t) : minutes.map((m) => Math.round(m * 60_000));
  }

  private msgId(i: Inbound): string {
    let id = this.msgIds.get(i);
    if (!id) this.msgIds.set(i, id = randomUUID());
    return id;
  }

  /** What the agent said in a turn that failed, and the rate limit held back. The outage that broke the turn can
   *  break the send too: then it is kept and goes with the next thing the chat is told, as an answer is. */
  private async sayHeldBack(i: Inbound, key: string, unsent: string[], profile: Profile): Promise<void> {
    if (!unsent.length) return;
    const text = unsent.join('\n\n');
    try { await this.replyFromAgent(i, text, profile); }
    catch (err) {
      this.log(`deliver failed key=${key} ${(err as Error).message}`);
      const rest = (err as { unsent?: string }).unsent ?? text;
      if (rest) this.keepOwed(key, rest);
    }
  }

  /** A line of Angelia's own about a turn that failed or did not start. One that cannot be sent is dropped (it
   *  describes the turn as it ended), and never throws: the messages typed into the turn are settled after it. */
  private async failLine(i: Inbound, key: string, line: string, ownLine = true): Promise<void> {
    try { await this.told(i, line, ownLine); }
    catch (err) { this.log(`deliver failed key=${key} ${(err as Error).message} (a status line of Angelia: dropped, not kept for later)`); }
  }

  /** One turn; returns why it failed, or undefined when the agent answered. */
  private async runTurn(i: Inbound, key: string, name: string, o: TurnOptions = {}): Promise<string | undefined> {
    const { bare = false, preface, retried = false, follow, grant } = o;
    // A grant is for this try alone: each way the turn is run again (a retry, a relaunch, a new session) passes `o` on.
    o = { ...o, grant: undefined };
    const app = i.surface === 'app';
    const era = this.era.get(key) ?? 0;
    // From here to the prompt's way to the agent, looked at after each wait: did the chat take the turn back?
    const prep = { cut: false }, cut = (): boolean => !follow && prep.cut;
    if (!follow) {
      this.preparing.set(key, prep);
      await this.moveBackend(key);
      if (cut()) return this.preparedCut(i, key);
    }
    // A try again of a turn whose chat a live table gave to another profile, or took off: not in that one's session.
    if (this.tableMoved && !follow && this.profileName(key) !== name) { this.log(`turn dropped key=${key} reason=route-changed profile=${name}`); return 'stopped'; }
    const profile = this.profileFor(key) ?? this.cfg.profiles[name];
    const sender = this.senders[i.platform];
    // Put back as it was when a plugin cancels the turn: a cancelled turn leaves no session row.
    const mapBefore = this.map.mark(key);
    const ledgerBefore = this.sessionLedger.snapshot(key);
    const row = this.map.ensureActive(key, i.text, profile.backend);
    // The session this turn runs in: what the turn took goes into its ledger (a grant needs it clean).
    this.sessionLedger.bind(key, row, this.map.madeHere(row) && !row.started);
    for (const x of this.origins.get(key)?.items ?? []) this.sessionLedger.note(key, x);
    const ledgerBound = this.sessionLedger.snapshot(key);
    let pluginTurn: BeforeTurnResult = {};
    const route = this.resolveRoute(key);
    if (this.opts.plugins && !follow) {
      const alive = this.brains.get(key);
      const effAlive = alive?.alive ? alive : undefined;
      const currentBrain = effAlive ?? this.pool.parked.get(key);
      const humanSender = i.sender !== '' && i.sender !== 'local' && i.sender !== 'profile';
      const effProfile = withOverrides(profile, row);
      const activeProf = currentBrain ? currentBrain.profile : effProfile;
      const available = currentBrain?.availableModels ?? [];
      const routerActive = isNativeRouterActive(effProfile, available);
      const modelPinned = row.model !== undefined || row.effort !== undefined || routerActive;
      pluginTurn = await this.opts.plugins.runBeforeTurn(this.cfg, {
        key,
        profileName: name,
        profile,
        route,
        inbound: i,
        text: agentText(i, bare),
        bare,
        // A message replayed from the hold for unknown chats (heldAt) is never an owner's for a hook.
        isOwner: !!route && i.heldAt === undefined && (app || (humanSender && isOwner(i, route))),
        sessionId: row.id,
        sessionStarted: this.hasConversation(row, profile),
        recentMessages: this.recent.of(key).map((m) => ({ ...m })),
        activeModel: effectiveRouterModel(activeProf, available),
        activeEffort: activeProf.effort,
        hasOpenTasks: (effAlive?.openTaskCount?.() ?? 0) > 0,
        pinned: modelPinned,
        retried: retried || (o.apiRetries ?? 0) > 0 || o.mcpRelaunched === true,
        resending: o.resending === true,
      });
      if (cut()) return this.preparedCut(i, key);
      if (pluginTurn.cancel !== undefined) {
        // Only the row this turn minted, still active: a /new meanwhile keeps its own row and ledger.
        if (this.map.undoStart(key, row, mapBefore) || this.map.getActive(key)?.id === row.id) {
          // A taint that landed while beforeTurn ran is kept (L1).
          if (!this.sessionLedger.restoreIfUnchanged(key, ledgerBefore, ledgerBound)) this.log(`plugin cancel: session ledger changed meanwhile, kept key=${key}`);
        }
        if (pluginTurn.cancel) await this.failLine(i, key, pluginTurn.cancel, false);
        return 'plugin cancelled';
      }
      const sessionPinned = modelPinned;
      const effPluginModel = sessionPinned ? undefined : pluginTurn.model;
      const effPluginEffort = sessionPinned ? undefined : pluginTurn.effort;
      const hasOverride = effPluginModel !== undefined || effPluginEffort !== undefined || pluginTurn.system !== undefined;
      const override = hasOverride
        ? {
            ...(effPluginModel !== undefined ? { model: effPluginModel } : {}),
            ...(effPluginEffort !== undefined ? { effort: effPluginEffort } : {}),
            ...(pluginTurn.system !== undefined ? { system: pluginTurn.system } : {}),
          }
        : undefined;
      const aliveBrain = this.brains.get(key);
      const st = aliveBrain?.alive ? this.brainState.get(aliveBrain) : undefined;
      const desiredModel = row.model ?? effPluginModel ?? st?.baseModel ?? profile.model;
      const desiredEffort = (row.effort as Profile['effort'] | undefined) ?? effPluginEffort ?? st?.baseEffort ?? profile.effort;
      const systemChanged = (st?.system ?? '') !== (override?.system ?? '');
      const modelOrEffortChanged = aliveBrain?.alive
        ? (aliveBrain.profile.model !== desiredModel || aliveBrain.profile.effort !== desiredEffort)
        : false;
      if (aliveBrain?.alive && systemChanged) {
        await this.pool.forget(key);
      } else if (aliveBrain?.alive && modelOrEffortChanged) {
        const switched = aliveBrain.switchModel ? await aliveBrain.switchModel(desiredModel, desiredEffort) : false;
        if (!switched && !cut()) await this.pool.forget(key);
      }
      if (cut()) return this.preparedCut(i, key);
      if (override) this.turnOverrides.set(key, override);
      else this.turnOverrides.delete(key);
    }
    if (!this.brains.get(key)?.alive && !this.binFor(profile)) {
      // Said plainly, not as the generic failure line: nothing is wrong with the chat or the session,
      // and no retry will help until the CLI is installed or `bin:` points at it.
      this.log(`turn failed key=${key} reason=${profileBin(profile)} not found`);
      await this.failLine(i, key, `This chat's agent (${profileBin(profile)}) is not installed where Angelia can find it. Nothing was sent to it. Run angelia check-config on the host.`);
      return 'cli not found';
    }
    // A session starts only with the protections its last compile wrote. An edit that removed a deny
    // rule or turned the sandbox off, by an agent or by hand, stops here instead of widening the next launch.
    const coldBeforeGuard = !this.brains.get(key)?.alive;
    const pluginGuard = coldBeforeGuard ? this.opts.plugins?.platformLaunchGuard(key, name, this.cfg) : undefined;
    if (pluginGuard) {
      this.log(`launch refused key=${key} profile=${name}: ${pluginGuard}`);
      await this.failLine(i, key, `This chat's agent was not started: ${pluginGuard}.`, false);
      return 'plugin launch refused';
    }
    const held = coldBeforeGuard ? await this.compileHeld(name) : undefined; // nothing of a cold turn runs up to here (starting)
    if (cut()) return this.preparedCut(i, key);
    const refused = coldBeforeGuard ? this.opts.launchGuard?.(name, true) ?? [] : [];
    this.starting.delete(key);
    if (refused.length) {
      this.log(`launch refused key=${key} profile=${name}: ${refused.join('; ')}`);
      if (refused[0] === WAITS && held === 'busy') { await this.failLine(i, key, this.lineTable(key).tableStartLater()); return 'launch refused'; }
      // Only a fixed line reaches the chat (groups too): a refusal can carry a deny rule with a home
      // path, a raw file error or a lock holder's pid, so the detail stays in the log (review fix M1).
      const local = refused.some((r) => r.startsWith(LOCAL_BROKEN));
      const why = local ? `its ${LOCAL_BROKEN}` : refused[0] === 'never compiled' ? 'its profile was never compiled, so it has no deny rules yet'
        : refused[0] === WAITS ? 'its files could not be compiled for the new settings (the daemon log says why)'
        : refused.every((r) => r.startsWith('deny ') || r.startsWith('sandbox off')) ? `${refused.length} of its protections were changed outside Angelia`
        : 'its protections could not be checked (the daemon log says why)';
      await this.failLine(i, key, `This chat's agent was not started: ${why}. Nothing was sent to it. ${local ? 'The owner can fix it: correct or remove that file.' : `The owner can fix it with: angelia compile --write ${name}`}`);
      return 'launch refused';
    }
    // Asked before the brain starts: whether this start finds the conversation gone (takeBrief).
    const cold = !this.brains.get(key)?.alive;
    const b = await this.brainFor(key, name, cut);
    if (cut()) return this.preparedCut(i, key);
    if (!b) return follow ? 'stopped' : this.runTurn(i, key, name, o);
    // Work of an earlier turn still open in the session may ask while this turn is read: a grant is not for it.
    if (grant) {
      grant.held = b.grantBlock ? await b.grantBlock(grant) : 'its CLI does not tell its background work';
      if (cut()) return this.preparedCut(i, key);
      if ((this.era.get(key) ?? 0) !== era || this.stopping) return 'stopped';
    }
    // The chat moved to another session meanwhile (/role customer in another topic, /backend): the turn starts over, in the new one.
    if (!follow && this.map.getActive(key)?.id !== row.id) return this.runTurn(i, key, name, o);
    // What was posted into the chat past its agent since its last turn: told before the envelope, as
    // data. They count as told once the turn reached the agent (given, below): a turn that never did
    // leaves them for the next one. A bare CLI command goes as typed and leaves them, and so does a prompt Angelia wrote
    // itself (a handoff brief). Another profile's line only when this profile takes its tasks
    // (accept_from): a line is no back door past that list. The chat still saw it.
    const lines = o.sent === undefined && !bare && !follow ? this.notes.unseen(key) : undefined;
    const sent = o.sent ?? (lines ? sentPreface(lines.notes.filter((n) => this.peerLineShown(name, n.source)), quoteLookalikes) : '');
    const given = o.given ?? lines?.given;
    // A new session that lost the conversation, or that /backend started: the chat's last messages go
    // first (session/recent.ts). Kept in the options, so a retry of this turn carries it again.
    const brief = o.brief ?? (!bare && !follow ? this.takeBrief(key, row, profile, cold) : undefined);
    o = { ...o, sent, given, ...(brief ? { brief } : {}) };
    const before = [pluginTurn.preface, preface, brief, sent].filter(Boolean).join('\n\n');
    const bodyText = pluginTurn.prompt ?? agentText(i, bare);
    const text = before ? `${before}\n\n${bodyText}` : bodyText;
    // Text that goes in before (or instead of) the message has authors this daemon does not know as an
    // owner: each source is an item of its own (H2). `lines` were already sorted by source.
    {
      const add = (kind: OriginItem['kind'], sender: string, chat = key) => this.addOrigin(key, { kind, sender, chat, at: new Date().toISOString() });
      if (pluginTurn.preface) add('turn', 'a plugin\'s preface');
      if (pluginTurn.prompt !== undefined) add('turn', 'a plugin\'s prompt');
      if (pluginTurn.system !== undefined) add('turn', 'a plugin\'s system text');
      if (pluginTurn.model !== undefined || pluginTurn.effort !== undefined) add('turn', 'a plugin\'s model or effort choice');
      // The fixed line a retry of this turn starts with asks for nothing (own_lines).
      if (preface) this.addOrigin(key, { kind: 'turn', sender: 'a preface Angelia wrote', chat: key, at: new Date().toISOString(), ...(fixedPreface(preface) ? { own_lines: true as const } : {}) });
      if (brief) this.addOrigin(key, { kind: 'turn', sender: 'the brief of a new session (the chat\'s last messages)', chat: key, at: new Date().toISOString(), brief: true });
      if (sent) {
        // A retry of this turn carries the same lines (o.sent): their items go with it, for its new session.
        o.sentItems ??= this.postedItems(name, lines?.notes ?? []);
        for (const x of o.sentItems) this.addOrigin(key, { ...x, chat: key, at: new Date().toISOString() });
      }
    }
    // A turn another profile asked for (sender `profile`): what it starts is a peer's work (TurnFlags.peer).
    const events = follow ?? b.turn(text, { app, msg: this.msgId(i), ...(i.sender === 'profile' ? { peer: true } : {}) });
    { const rec = this.origins.get(key); if (rec?.i === i) rec.brain = b; }
    // A platform that is down says nothing of the turn: neither this nor a line below may end it with an error.
    const typing = async (on: boolean): Promise<void> => { if (!app) try { await sender?.typing?.(i.chat, on); } catch (e) { this.log(`typing failed key=${key} ${(e as Error).message}`); } };
    await typing(true);
    if (cut()) { await typing(false); return this.preparedCut(i, key); }
    if (!follow) this.preparing.delete(key); // the prompt goes in with the first read of `events`, just below
    let result: Extract<BrainEvent, { kind: 'result' }> | undefined;
    // The agent showed it has the message: it said something, or asked for a permission.
    let reached = false;
    // Progress lines never hold the turn: they queue, merge while the bucket is full, and give way
    // to the answer and to permission prompts (deliver/rate.ts).
    // The answer goes to another chat (a plugin's answerTo, or one set on the message by DaemonRuntime.turn;
    // in a turn Claude Code runs for several typed messages, only the beforeTurn one): this chat gets one
    // line, so progress lines are kept back. They come here only if the answer does not move.
    const moveTo = pluginTurn.answerTo ?? (o.midturnFollow && (o.items?.length ?? 1) > 1 ? undefined : i.answerTo);
    const keptProgress: string[] = [];
    /** progress_lines: false: the last line between tool calls, not sent (review M1). */
    let quietLast: string | undefined;
    const progress = new ProgressOutbox(this.rateFor(i.platform), moveTo ? async (t) => { keptProgress.push(t); } : (t) => this.replyFromAgent(i, t, profile, true),
      (e) => this.log(`progress failed key=${key} ${(e as Error).message}`));
    // A CLI that stops answering would hold the chat for good, typing, with every later message
    // queued behind it. In print mode any event is a sign of life: none for half the stall time and
    // the chat hears so; none for all of it and the CLI is stopped. tmux mode watches its own pane.
    // Time the machine slept is not quiet, so a Mac that wakes after a night does not stop the turn it
    // slept through. No clock in Node stands still in sleep on macOS (performance.now is
    // mach_continuous_time there), so the sleep is read from the ticks: a timer does not fire while the
    // machine sleeps, and a gap between two ticks past twice their interval is time nobody worked or
    // waited. That gap, less one interval, is added to the last sign of life.
    const stallMs = this.cfg.defaults.turn_stall_minutes * 60_000;
    const tickMs = this.opts.stallTickMs ?? 60_000;
    const mono = this.opts.monoNow ?? (() => performance.now());
    let lastEvent = mono(), lastTick = lastEvent, seenOutput = b.lastOutputAt, told = false, stalled = false;
    /** When this clock first saw a tool call open; reset by any line (a call's start or end is one). */
    let toolSince: number | undefined;
    let autoDenied = 0, overDenied = false, autoApproved = 0;
    const watch = stallMs > 0 && !profile.tui && !follow ? setInterval(() => {
      const now = mono();
      const gap = now - lastTick;
      lastTick = now;
      if (gap > 2 * tickMs) {
        const slept = gap - tickMs;
        lastEvent = Math.min(now, lastEvent + slept);
        if (toolSince !== undefined) toolSince = Math.min(now, toolSince + slept);
        this.log(`turn clock key=${key}: ${Math.round(slept / 1000)} s between two looks (the machine slept?), not counted as quiet`);
      }
      // A permission waiting on the owner is not a stall: the clock starts again once it is answered.
      if (b.pendingPermissionCount > 0) { lastEvent = now; return; }
      const open = b.openToolCount?.() ?? 0;
      // Any line from the CLI counts, not only the ones that become chat events: a long run of tool
      // calls with no text between them is work, not silence. Seen at the tick (lastOutputAt is wall time).
      if (b.lastOutputAt !== seenOutput) { seenOutput = b.lastOutputAt; lastEvent = now; toolSince = open ? now : undefined; }
      // A tool call still open (a long build, a slow fetch) is work too, up to open_tool_hold_minutes, on this clock.
      if (!open) toolSince = undefined;
      else if (toolSince === undefined) toolSince = now;
      if (toolSince !== undefined && now - toolSince < this.cfg.defaults.open_tool_hold_minutes * 60_000) lastEvent = now;
      const idle = now - lastEvent;
      if (idle >= stallMs && !stalled) {
        stalled = true;
        this.log(`turn stalled key=${key} after ${Math.round(idle / 60_000)} min without output`);
        void this.dropBrain(key);
      } else if (idle >= stallMs / 2 && !told) {
        told = true;
        void this.reply(i, this.lineTable(key).stall(Math.round(idle / 60_000), this.cfg.defaults.turn_stall_minutes)).catch(() => {});
      }
    }, tickMs) : undefined;
    watch?.unref?.();
    try {
      for await (const e of events) {
        lastEvent = mono();
        // Not awaited: one slow hook must not stall the stream (dispatchBrainEvent never rejects).
        if (this.opts.plugins) void this.opts.plugins.dispatchBrainEvent(this.cfg, { key, profileName: name, route, event: e, surface: i.surface });
        if (e.kind === 'progress' || e.kind === 'permission') reached = true;
        if (e.kind === 'progress') {
          // A client sees each line at once; the chat gets them through the rate limit. An app turn's
          // lines go to the client only, so they never reach the outbox.
          this.emit(key, { type: 'progress', text: e.text });
          // A line that ends with the mark is not for the chat either; kept, so a turn with no other
          // answer ends silent and not with the no-answer line.
          if (!app && isSilent(e.text)) { quietLast = e.text; this.log(`silent progress line key=${key}${silentNote(e.text)}`); }
          // A later line for the chat is the agent's last word: the silent one before it no longer ends the turn.
          else if (!app && profile.progress_lines !== false) { quietLast = undefined; progress.push(e.text); }
          // Kept back, not dropped: a turn that then ends with no answer of its own answers with it.
          else if (!app) quietLast = e.text;
        }
        // A line that cannot be delivered must not end the turn: the agent works on, the answer is
        // what matters, and a permission line nobody saw times out as a no.
        else if (e.kind === 'notice') {
          // A lost conversation: the chat hears whether its last messages went with this turn, or go
          // with the next (a backend that finds the loss only as the turn starts).
          let text = e.dialog && this.profileFor(key)?.role === 'customer' ? this.customerDialog(key, e.text) : e.text;
          if (text === LOST_SESSION_LINE && this.cfg.defaults.session_brief) {
            const n = this.recent.of(key).length;
            if (brief) text += ' The new session got the last messages of this chat as a brief.';
            else if (n && !bare) { this.briefs.set(key, 'the earlier conversation was not found on disk'); text += ' Your next message takes the last messages of this chat to it as a brief.'; }
          }
          await this.reply(i, text).catch((err) => this.log(`notice failed key=${key} ${(err as Error).message}`));
        }
        else if (e.kind === 'permission') {
          // The profile's levels (permissions, or the older permission_prompts): refuse, approve, or ask.
          // A chat's session never holds a job's grants (ADR 0021): only jobSession's own does.
          const p = this.levelsNow(key, name, profile), d = this.gateDecision(p, e.request);
          // Over the whole input, which can be megabytes: only for a request that is asked, or that a grant may be for.
          let read: WholeRequest | undefined;
          const whole = (): WholeRequest => read ??= wholeRequest(e);
          // A one-use grant stands in for the owner's yes, so only where the level would ask.
          const granted = grant && d.level === 'ask' ? this.takeGrant(grant, key, era, e.tool, () => whole().digest, !!b.openTaskCount?.() || b.busyAlone?.() === true) : undefined, level = granted ? 'approve' : d.level;
          const by = granted ? `by=a one-use grant of plugin ${granted}` : d.rule ? `by=${d.rule}` : `by=default ${d.level}${d.unchecked ? ', rules not checkable on this request' : ''}`;
          let capped = false;
          if (d.level === 'refuse') {
            // Each refusal is a sign of life to the stall clock, so an agent that keeps trying would run
            // to the turn limit: past AUTO_DENY_MAX in one turn, the turn is stopped.
            if (++autoDenied > AUTO_DENY_MAX) {
              this.log(`permission auto-denied ${AUTO_DENY_MAX} times key=${key}: turn stopped`);
              overDenied = true;
              await this.stop(key);
              break;
            }
            if (b.answerPermission(e.id, false, { message: AUTO_DENY_MESSAGE })) {
              this.log(`permission auto-denied key=${key} tool=${e.tool} ${by}`);
              this.decisions.add(name, { key, decision: 'refused', tool: e.tool, what: e.preview, ...(d.rule ? { rule: d.rule } : {}) });
              this.denied.add(key);
            } else {
              // tmux mode: the hook stepped aside before the answer landed, so Claude asks in its own dialog.
              this.log(`permission auto-deny failed key=${key} tool=${e.tool}: no hook waits for it`);
              // An app turn's line goes to the client only (reply), which would else hear nothing.
              await this.reply(i, this.lineTable(key).autoDenyFailed()).catch((err) => this.log(`notice failed key=${key} ${(err as Error).message}`));
            }
            continue;
          }
          // A turn another profile asked for (accept_from, `angelia turn` with its token) is never
          // approved by the levels: an agent in another chat may have been talked into it. Asked instead.
          if (level === 'approve' && i.sender === 'profile') this.log(`permission asked key=${key} tool=${e.tool} ${by}: a peer's turn is never auto-approved`);
          else if (level === 'approve') {
            // Approved at once, nothing posted. Past the cap in one turn the rest are asked: an agent in a
            // loop of approved requests is worth a look from the owner.
            if (++autoApproved > AUTO_APPROVE_MAX) {
              if (autoApproved === AUTO_APPROVE_MAX + 1) this.log(`permission auto-approved ${AUTO_APPROVE_MAX} times key=${key}: the rest of the turn is asked`);
            } else if ((capped = this.overDailyCap(name, p, key, e))) {
              // Asked below, with a line saying why.
            } else if (b.answerPermission(e.id, true)) {
              this.log(`permission auto-approved key=${key} tool=${e.tool} ${by}`);
              this.decisions.add(name, { key, decision: 'approved', tool: e.tool, what: e.preview, ...(granted ? { by: `plugin ${granted}, a one-use grant` } : d.rule ? { rule: d.rule } : {}) });
              continue;
            } else {
              // No hook waits for it (tmux mode), or a dialog read off the screen: asked as before.
              this.log(`permission auto-approve failed key=${key} tool=${e.tool}: asked instead`);
            }
          } else if (d.rule) this.log(`permission asked key=${key} tool=${e.tool} ${by}`);
          const { digest } = whole();
          const meta: AskMeta = { name, plain: !d.rule && d.level === 'ask', sig: sigOf(e), kind: alwaysKind(e.request), turn: `chat ${this.turnIds.get(key) ?? ''}`, request: e.request, whole: whole(), under: this.askedUnder(key) };
          // The same request as one open in this turn: answered with that one, no line of its own.
          if (await this.joinDuplicate(key, e, meta, app ? undefined : i)) continue;
          let open = this.asks.get(key);
          if (!open) this.asks.set(key, open = new Map());
          const ask: WaitingPermission = { key, at: new Date().toISOString(), id: e.id, tool: e.tool, preview: e.preview, ...(e.detail ? { detail: e.detail } : {}), ...(digest ? { digest } : {}) };
          open.set(e.id, ask);
          this.askMeta.set(ask, meta);
          const out = app ? undefined : this.showing(ask);
          this.emit(key, { type: 'permission', id: e.id, tool: e.tool, preview: e.preview, ...(e.detail ? { detail: e.detail } : {}), ...(digest ? { digest } : {}), count: 1 });
          if (!out) continue;
          // Asked before a restart, and offered again by the pane: its first line still answers it.
          const was = this.takeRestored(key, e);
          const lead = was ? this.lineTable(key).stillWaiting() : capped ? this.capLine(key, name, profile) : undefined;
          await this.postAsk(key, i, ask, lead, was);
          out();
          this.saveAsks();
        }
        else if (e.kind === 'permission-answered') {
          if (!this.asks.get(key)?.has(e.id)) { this.joinedOver(key, e.id); continue; }
          this.answered(key, e.id, e.allow, 'terminal');
          if (!app) await this.reply(i, this.lineTable(key).permAnswered(e.allow, 'pane')).catch(() => {});
        }
        // Found as this turn was typed: it goes out here, so the chat reads it before this turn's answer.
        else if (e.kind === 'unasked') await this.unasked(key, e);
        // The turn Claude Code runs next for messages this one did not take is read by this queue entry:
        // claimed now, before the answer's delivery, however long that takes.
        else { result = e; b.claimFollow?.(); }
      }
    } catch (err) {
      this.log(`turn error key=${key} ${(err as Error).message}`);
    } finally {
      if (watch) clearInterval(watch);
      await typing(false);
      if (b.usage) this.usage.set(`${name} ${profile.backend}`, b.usage);
    }
    if (reached || (result && !result.isError) || result?.reason === TMUX_STALLED) given?.();
    // What the agent said along the way and the rate limit held back goes in front of the answer.
    const unsent = await progress.close();
    if (keptProgress.length) unsent.unshift(...keptProgress);
    if (stalled) {
      // Progress lines the rate limit held back never went out, so they go as the agent's words and may
      // tag; the same on the failure path below.
      await this.sayHeldBack(i, key, unsent, profile);
      await this.failLine(i, key, this.lineTable(key).stallStop(this.cfg.defaults.turn_stall_minutes));
      return 'stalled';
    }
    if (overDenied) {
      await this.sayHeldBack(i, key, unsent, profile);
      await this.failLine(i, key, this.lineTable(key).autoDenyCap(AUTO_DENY_MAX));
      return 'denied';
    }
    // No turn ran for messages typed into the last one (Claude Code took them after all, unseen): nothing to say.
    if (o.midturnFollow && result?.isError && result.reason === 'nothing to follow') return undefined;
    // None of them was given to the model (no row from their Enter on): each is typed again as a turn of
    // its own (turn(), intoTurnAgain), which answers it. Nothing to say to the chat before that.
    if (o.midturnFollow && result?.isError && result.reason === NOT_RUN) return NOT_RUN;
    // B062: a connector (MCP server) died inside the long-lived session, and Claude Code does not
    // connect it again by itself. Once: launch the pane again with --resume (what /restart did by hand)
    // and type the turn again. Still dead after that: the owner hears it once per connector a day, and
    // that chat gets no other relaunch for it for 6 hours (or until a call of it works).
    // Only a turn that ended well: a stalled read or an API error may still run in the pane, or go up the
    // retry ladder (review fix H1).
    const mcpOwn = !bare && !follow && !o.midturnFollow && (this.era.get(key) ?? 0) === era && !!result && !result.isError && !result.reason?.startsWith('held');
    if (mcpOwn) for (const s of b.liveConnectors?.() ?? []) { this.mcpCooldown.clear(`${key} ${s}`); this.mcpDeltaBlock.clear(`${key} ${s}`); }
    const dead = mcpOwn ? b.deadConnectors?.() ?? [] : [];
    const deltaOnly = new Set(mcpOwn ? b.deltaOnlyConnectors?.() ?? [] : []);
    const startFailed = mcpOwn ? b.startFailedConnectors?.() ?? [] : [];
    const to = this.ownerChat(i.platform) ?? this.ownerChat(i.platform === 'whatsapp' ? 'telegram' : 'whatsapp') ?? key;
    // The profile is in the mark and the line: two agents with the same failed server each tell the
    // owner, and the owner knows which (review fix L2). Logged only when a line goes (review fix L3).
    const notice = async (mark: string, s: string, line: string, what: string) => {
      const k = `${to} ${name} ${mark}${s}`;
      if (!this.connectorNotices.take(k)) return;
      this.log(`dead connector key=${key} server=${s}: ${what}; the owner is told`);
      await this.notify(to, line).catch((e) => {
        // Not sent: the 24-hour mark must not hold for a line nobody got (recheck L4).
        this.connectorNotices.clear(k);
        this.log(`dead connector notice not sent key=${key} server=${connectorLabel(s)}: ${(e as Error).message}`);
      });
    };
    // A server Claude Code names as failed that never worked in this session failed at the start: a
    // relaunch is what failed already, so the owner is told once in 24 hours and nothing is retried.
    for (const s of startFailed) await notice('start ', s, connectorStartLine(s, name), 'failed at the start of the session');
    // Not one the next message opens again anyway, on the new table (OldSessions).
    if (dead.length && b.relaunchForMcp && !this.oldSessions.get(key)) {
      if (!o.mcpRelaunched) {
        // A server seen dead only in the delta (no failed call) gets one relaunch, then none until it is
        // listed again or works: the delta names it on every turn, used or not (review fix M2).
        const fresh = dead.filter((s) => !this.mcpCooldown.has(`${key} ${s}`) && !(deltaOnly.has(s) && this.mcpDeltaBlock.has(`${key} ${s}`)));
        // Messages typed into this turn: those it did not take wait in Claude Code's own queue, which a
        // relaunch would kill, and the retry could not tell which were taken (review fix H2).
        const typedIn = this.intoTurnTaken.get(key)?.length ?? 0;
        if (!fresh.length) {
          this.log(`dead connector key=${key} servers=${dead.join(',')}: a relaunch did not bring it back; the answer goes as it is`);
          // Down again inside the block: the owner hears it, once in 24 hours (review fix L1).
          for (const s of dead) await notice('', s, connectorDownLine(s, name), 'still down, no other relaunch yet');
        }
        else if (typedIn) this.log(`dead connector key=${key} servers=${fresh.join(',')}: not launched again, ${typedIn} message(s) were typed into the turn; the answer goes as it is`);
        else {
          this.log(`dead connector key=${key} servers=${fresh.join(',')}: the session is launched again and the turn typed again, once`);
          // Provisional 6-hour mark, set before the relaunch: only a call of the server that works
          // (liveConnectors) ends it, so a retry that never calls the tool cannot buy another relaunch
          // and a doubled turn on each later message (recheck M-new-1).
          for (const s of fresh) { this.mcpCooldown.set(`${key} ${s}`); if (deltaOnly.has(s)) this.mcpDeltaBlock.set(`${key} ${s}`); }
          const why = await b.relaunchForMcp();
          if (why === null && (this.era.get(key) ?? 0) === era && !this.stopping) {
            await this.sayHeldBack(i, key, unsent, profile);
            if ((this.era.get(key) ?? 0) !== era || this.stopping) return 'stopped'; // meanwhile, as below
            const again = preface?.includes(MCP_RETRY_PREFACE) ? preface : [MCP_RETRY_PREFACE, preface].filter(Boolean).join('\n\n');
            // The first answer is kept: when the retry finds the work done and says nothing, it goes (review fix M2).
            return this.runTurn(i, key, name, { ...o, preface: again, follow: undefined, midturnFollow: false, mcpRelaunched: true, mcpFirstAnswer: result?.text });
          }
          // /stop, /new or a shutdown during the relaunch: the chat moved on, nothing to post.
          if ((this.era.get(key) ?? 0) !== era || this.stopping) { this.log(`dead connector key=${key}: the relaunch was cut (${this.stopping ? 'the daemon stops' : 'stopped by the user'})`); return 'stopped'; }
          this.log(`dead connector key=${key}: not launched again (${why}); the answer goes as it is`);
          // A refused relaunch is no proof the connector stays down: the provisional mark goes.
          for (const s of fresh) { this.mcpCooldown.clear(`${key} ${s}`); this.mcpDeltaBlock.clear(`${key} ${s}`); }
          for (const s of fresh) await notice('refused ', s, connectorRefusedLine(s, refusedKind(why), name), 'not launched again');
        }
      } else {
        for (const s of dead) {
          this.mcpCooldown.set(`${key} ${s}`);
          if (deltaOnly.has(s)) this.mcpDeltaBlock.set(`${key} ${s}`);
          await notice('', s, connectorDownLine(s, name), 'still down after the relaunch');
        }
      }
    }
    if (!result || result.isError) {
      // B062: the retry after a relaunch failed. The first try's answer was good: it goes before any
      // failure line, once (recheck M-new-2). The API ladder below types the turn again without it.
      const first = o.mcpFirstAnswer?.trim();
      if (first && !isSilent(first) && (this.era.get(key) ?? 0) === era) unsent.unshift(o.mcpFirstAnswer!);
      // Released while the message waited for the prompt: it was never typed. Every release moves the
      // era on first (clearForHandoff, dropBrain), so this comes before the check for a stop below, or
      // the message would be lost without a word. One fixed line (review fix L3).
      // Only a handoff: /stop, /new and /model release the reader too, and their own reply says what happened.
      if (result?.reason === 'released' && result.keep && this.handoffEra.get(key) === (this.era.get(key) ?? 0)) {
        this.log(`turn failed key=${key} reason=released`);
        await this.sayHeldBack(i, key, unsent, profile);
        await this.failLine(i, key, RELEASED_LINE);
        return 'released';
      }
      const stopped = (this.era.get(key) ?? 0) !== era;
      this.log(`turn failed key=${key} reason=${stopped ? 'stopped by the user' : result?.reason ?? 'exception'}`);
      // /stop, /new and a model change all kill the child mid-turn on purpose. The chat was already
      // told what happened; a failure line on top of it reads like a bug that is not there.
      if (stopped) return 'stopped';
      if (result?.reason === TMUX_STALLED) {
        // The message reached the session; only the reading stopped. Its answer comes late (unasked).
        await this.sayHeldBack(i, key, unsent, profile);
        await this.failLine(i, key, TMUX_STALLED_LINE);
        return TMUX_STALLED;
      }
      if (result?.keep) {
        // The message never reached a session that is alive and busy with work of its own (tmux mode):
        // the session is not ended for it, since its background agents live in it. The chat sends again.
        await this.sayHeldBack(i, key, unsent, profile);
        await this.failLine(i, key, notDeliveredLine(result.reason), false);
        return result.reason ?? 'not delivered';
      }
      const tries = o.apiRetries ?? 0, waits = this.apiRetryWaits();
      // A lost login gets one short try (a token refresh answers it), then the line on what to do:
      // the longer waits only keep the chat waiting for something a person must fix.
      const lost = isApiErrorReason(result?.reason) && loginLost(result?.reason ?? '');
      if (tries < (lost ? Math.min(1, waits.length) : waits.length) && retryableApiError(result?.reason)) {
        // The CLI wrote a failed API call as its answer (not logged in, a 5xx): never post it as the
        // agent's words. Only one a wait may answer is tried again (retryableApiError).
        // Again in the same session after each wait of the ladder (1, 5, 15 minutes by default), which a
        // refreshed token or a passing outage answers; the session keeps the conversation, a fresh one
        // would lose it.
        await this.sayHeldBack(i, key, unsent, profile);
        const wait = waits[tries];
        // Logged first: angelia health pairs this line with the `turn failed` just before it (RETRY_PAIR_MS).
        this.log(`api error key=${key}, the same turn again in ${Math.round(wait / 1000)} s (try ${tries + 1} of ${waits.length})`);
        // The first wait is short and quiet; before a longer one the chat hears what happens, once.
        if (tries === 1) await this.failLine(i, key, apiRetryLine(this.cfg.defaults.api_retry_minutes.slice(1)));
        // Looked at each second: /stop, /new or a shutdown in a 15-minute wait must not hold the chat's queue.
        // A stop meanwhile puts the chat on the cut list (cutTurns), so the next daemon tells it to send again.
        this.retryWaiting.add(key);
        try {
          for (const until = Date.now() + wait; Date.now() < until && (this.era.get(key) ?? 0) === era && !this.stopping;) {
            await new Promise((r) => setTimeout(r, Math.min(1000, until - Date.now())));
          }
        } finally { this.retryWaiting.delete(key); }
        // /stop or /new in the wait: the chat moved on, and the turn is not typed again. Nor at a shutdown.
        if ((this.era.get(key) ?? 0) !== era || this.stopping) { this.log(`api retry dropped key=${key}: ${this.stopping ? 'the daemon stops' : 'stopped by the user'}`); return 'stopped'; }
        // A message for the model gets one fixed line in front: check what the try before did, then go on.
        // A CLI command typed as is (bare) gets none.
        const again = bare || preface?.includes(RETRY_PREFACE) ? preface : [RETRY_PREFACE, preface].filter(Boolean).join('\n\n');
        return this.runTurn(i, key, name, { ...o, preface: again, follow: undefined, midturnFollow: false, apiRetries: tries + 1, mcpFirstAnswer: undefined });
      }
      if (!retried && !row.started && freshRetry(result?.reason)) {
        // First turn of a brand-new session died: retry exactly once with a fresh id, per plan E.
        // Once. A deterministic failure - not logged in, a flag this build rejects, no tmux - fails
        // the retry the same way, and an unbounded loop mints sessions and spawns processes as fast
        // as the machine allows while the chat hears nothing at all.
        await this.forget(key);
        // A /stop or /new while it ended: the chat moved on, and this is no session to replace.
        if ((this.era.get(key) ?? 0) !== era) return 'stopped';
        const retry = this.map.startNew(key, i.text);
        // An idle reset's brief reason goes with it (a restart before the answer still sends the brief).
        if (row.brief) this.map.setBrief(key, retry.id, row.brief);
        this.log(`retry with fresh session key=${key}`);
        // B062: the first try's good answer goes now, once (recheck M-new-2).
        if (unsent[0] === o.mcpFirstAnswer && o.mcpFirstAnswer) await this.sayHeldBack(i, key, [o.mcpFirstAnswer], profile);
        if ((this.era.get(key) ?? 0) !== era) return 'stopped';
        return this.runTurn(i, key, name, { ...o, retried: true, mcpFirstAnswer: undefined });
      }
      await this.forget(key);
      await this.sayHeldBack(i, key, unsent, profile);
      // Out of usage: say so, when it resets, and how to switch model, instead of "something broke".
      if (result?.text && isLimitText(result.text)) await this.failLine(i, key, [result.text, ...this.limitLines(i, key, name, profile, result.text, b, true)].join('\n'), false);
      // The retry failed the same way: what to do about it, not the CLI's own words.
      else if (isApiErrorReason(result?.reason) && loginLost(result?.reason ?? '')) await this.failLine(i, key, LOGIN_LOST_LINE);
      else await this.failLine(i, key, failureLine(result?.reason, homedir(), i.isGroup), false);
      return result?.reason ?? 'exception';
    }
    // B062: the retry after a relaunch said nothing (the work was done in the first try): its answer goes.
    if (o.mcpFirstAnswer?.trim() && !isSilent(o.mcpFirstAnswer) && (!result.text?.trim() || isSilent(result.text))) {
      this.log(`dead connector key=${key}: the retry said nothing; the first answer goes`);
      result = { ...result, text: o.mcpFirstAnswer };
    }
    // progress_lines: false and the turn ended with no text of its own: the last line the agent wrote is
    // its answer, as the chat would have read it with progress lines on. Not for a held or denied turn.
    if (quietLast?.trim() && !result.text?.trim() && !result.isError && !result.reason?.startsWith('held') && !this.denied.has(key)) {
      result = { ...result, text: quietLast };
    }
    // Backends that mint their own conversation id (grok) report it after the first turn;
    // the row takes that id so the next spawn can resume it.
    const id = b.backendSessionId && b.backendSessionId !== row.id ? this.map.rename(key, row.id, b.backendSessionId) : row.id;
    this.map.recordTurn(key, id, i.text, profile.backend, (!bare || !idleNeutral(i.text)) && i.sender !== 'local' && i.sender !== 'profile');
    // The brief reached a session that answered: it is spent.
    if (o.brief) { this.briefs.delete(key); this.map.setBrief(key, id, undefined); }
    // Kept for the brief of a later new session (session/recent.ts): the message and what the agent said.
    if (this.cfg.defaults.session_brief && !bare && !follow) {
      const said = isSilent(result.text) || (result.text && isLimitText(result.text)) ? '' : (result.text || unsent.join('\n\n'));
      // Sent again after a failure (/resend or typed again): the failed turn kept it alone; it is kept once, with its answer.
      // Typed again by hand after a failure, too.
      this.recent.dropLoneUser(key, i.text);
      this.recent.add(key, [{ role: 'user', who: this.recentWho(i), text: i.text }, { role: 'agent', text: said }]);
    }
    // Delivery can fail on its own - a platform hiccup, a chat that no longer exists. That must not
    // escape the turn: the queue entry would reject and the agent child would be left running with
    // nobody holding it.
    // Set before a line of Angelia's own is sent (the no-answer line, "Denied", "/x done.", the usage
    // limit and its hint): when that send fails, the line is not kept for later.
    let own = false, limited = false;
    let how: 'moved' | 'refused' | 'send-failed' | undefined;
    const status = (line: string, ownLine = false): Promise<void> => { own = true; return this.told(i, line, ownLine); };
    // The CLI often sends its answer as a last progress line too: never deliver it twice.
    const tail = unsent.length && unsent[unsent.length - 1] === result.text ? unsent.slice(0, -1) : unsent;
    const fresh = unsent.length > 0 || result.text !== progress.lastSent;
    const footer = pluginTurn.replyFooter?.trim();
    const withFooter = (body: string) => (footer ? `${body}\n\n${footer}` : body);
    try {
      // The agent's "nothing to say" (an answer whose last line is [SILENT], as a job run takes it too):
      // nothing is posted, not even the no-answer line. Progress lines sent before it stay; unsent ones still go.
      if (isSilent(result.text)) {
        this.log(`silent key=${key}${silentNote(result.text)}`);
        if (tail.length) await this.replyFromAgent(i, tail.join('\n\n'), profile);
      } else if (result.text && isLimitText(result.text)) {
        limited = true;
        this.log(`usage limit key=${key}`);
        if (tail.length) await this.replyFromAgent(i, tail.join('\n\n'), profile);
        own = true; // the limit is the CLI's line, not the agent's answer
        if (fresh) await this.reply(i, result.text);
        await status(this.limitLines(i, key, name, profile, result.text, b, result.isError).join('\n'));
      } else if (result.text && moveTo && (how = await this.answerElsewhere(key, name, profile, moveTo, result.text)) === 'moved') {
        this.turnMoved.set(key, moveTo.key);
        // The answer is out: a failed line below must not keep it for this chat too.
        own = true;
        const line = moveTo.line?.trim();
        if (line) await this.replyFromAgent(i, line, profile);
      } else if (result.text && fresh) await this.replyFromAgent(i, withFooter([...tail, result.text].join('\n\n')), profile);
      else if (tail.length) await this.replyFromAgent(i, withFooter(tail.join('\n\n')), profile);
      else if (footer && result.text && !fresh) { own = true; await this.reply(i, footer); }
      // A turn held as not proven the chat's, or adopted after a restart (tmux, HELD_REASON): no failure, so
      // never the no-answer line, nor a bare command's "done" line. One adopted whose model wrote after the
      // cut: its answer may be lost. A live one the chat's message joined: the chat is told to send it again,
      // once per message (joinedTold, carried through a restart).
      else if (!result.text && result.reason === HELD_LOST_REASON) { if (!progress.lastSent) await status(RESTART_LOST_LINE, true); else this.log(`held, no answer line key=${key}`); }
      // After a denial, the denied line first (as before): the turn stopped there.
      else if (!result.text && result.reason?.startsWith('held') && !bare && this.denied.has(key)) await status(this.lineTable(key).denied(), true);
      else if (!result.text && result.reason === HELD_JOINED_REASON && !o.midturnFollow && !this.wasToldJoined(i)) { this.tellJoined(i); await status(JOINED_OTHER_LINE, true); }
      else if (!result.text && result.reason === HELD_JOINED_REASON) this.log(`held, joined line already given or a follow key=${key}`);
      else if (!result.text && result.reason === HELD_REASON) this.log(`held, no answer line key=${key}`);
      else if (!result.text && !progress.lastSent && bare) await status(`${i.text.trim().split(/\s/)[0]} done.`);
      // Nothing new for the chat at all. After a denial the chat is told whatever was said before it; with
      // no denial, only when nothing at all reached the chat this turn (a progress line is an answer of
      // sorts).
      else if (!result.text && !bare && this.denied.has(key)) await status(this.lineTable(key).denied(), true);
      else if (!result.text && !bare && !progress.lastSent && !o.midturnFollow) {
        // Counted in the log: the line means a turn ended with nothing for the chat, which is either an
        // agent that said nothing or a turn whose end was read wrong (tmux mode logs how it ended).
        this.log(`no answer key=${key}`);
        await status(NO_ANSWER_LINE, true);
      }
    } catch (err) {
      // Kept, and sent with the next thing this chat is told: the answer exists, the platform was down.
      // Only the agent's words are kept. A line of Angelia's own described the turn as it ended; sent
      // later, under "An answer that could not be delivered earlier", it reads as the agent's answer.
      this.log(`deliver failed key=${key} ${(err as Error).message}${own ? ' (a status line of Angelia: dropped, not kept for later)' : ''}`);
      // A send that failed before any part went out says nothing of what is left: then it is the whole
      // answer. Never the usage limit or a silent answer: of such a turn only the agent's lines before it are kept.
      const rest = (err as { unsent?: string }).unsent ?? (limited || isSilent(result.text) ? tail.join('\n\n') : result.text);
      if (rest && !own) this.keepOwed(key, rest);
    }
    this.turnAnswers.set(key, result.text);
    // Asked to move and did not: why, so a plugin re-posts only an answer whose send failed.
    const wanted = pluginTurn.answerTo ?? i.answerTo;
    if (wanted && !this.turnMoved.has(key)) {
      const t = result.text?.trim();
      this.turnNotMoved.set(key, !moveTo ? 'shared' : limited ? 'limit' : !t || isSilent(t) ? 'no-answer' : how === 'send-failed' ? 'send-failed' : how === 'refused' ? 'refused' : 'not-sent');
    }
    return undefined;
  }

  /**
   * An answer of a tmux session that no turn is waiting for (UnaskedAnswer; brain/tui.ts decides which
   * markers are one, and logs the ones that are not). `late`: the turn was closed without it and the
   * chat was told so, or got only its last line; it goes where that turn's answer went. `self`: the
   * agent was woken by background work a turn of the chat started; it goes to the chat, at most
   * SELF_PER_HOUR an hour, or the profile's self_per_hour (TEAMMATE_PER_HOUR for teammates' messages, a
   * teammate's idle note among them), and the ones past it are held for later (sendHeld). Both are the agent's words, sent as an answer is. Never throws.
   */
  private async unasked(key: string, a: UnaskedAnswer): Promise<void> {
    // The CLI ran a turn nobody here typed (a task's end, a late or woken answer): it is in the session.
    this.sessionLedger.taint(key, `a turn the CLI ran by itself (${a.answer}) at ${new Date().toISOString()}`);
    // idle_new_hours: the session was at work.
    this.idleBook(() => this.map.touch(this.chatKey(key) ?? key));
    if (a.answer === 'waiting') return this.wokenLine(key, a.since ?? 0, a.beforeEnter === true);
    const what = a.answer === 'late' ? 'late answer' : a.answer === 'midturn' ? 'mid-turn answer' : 'self-started answer';
    const text = a.text.trim();
    const no = (why: string): void => this.log(`${what} not delivered key=${key} reason=${why} chars=${text.length}`);
    try {
      const profile = this.profileFor(key);
      if (!profile) return no('not-routed');
      if (!text || isSilent(text)) return no(text ? 'silent' : 'empty');
      const chat = this.chatOf(key);
      let to = chat;
      if (a.answer === 'late' && a.afterNoAnswer && (this.running.has(key) || this.queue.queued(key) > 0)) {
        // The chat was told the turn gave no answer, and has sent a newer message since: an answer to the
        // old one now would read as the answer to the new one.
        return no('a newer message of the chat is queued or running');
      }
      if (a.answer === 'late' || a.answer === 'midturn') {
        // Where the turn's own answer went: the chat, or the app for a turn typed there. A message
        // typed into a turn came from the chat that turn was for.
        const prev = this.lastTurn.get(key);
        if (prev) to = prev;
        // Never moved to another chat (answerTo): which turn a late or mid-turn answer belongs to is not
        // proven (lastTurn is a guess), so it stays in this chat; a plugin posts its own pending line.
      } else {
        const now = Date.now(), teammate = a.by === 'teammate';
        const { sent, max } = this.hourOf(key, teammate, profile, now);
        // Behind answers already held too, so the chat reads them in order.
        if (sent.at.length >= max || this.held.get(key)?.list.some((h) => h.teammate === teammate)) {
          const full = sent.at.length >= max;
          this.hold(key, teammate, text);
          this.log(`${what} held key=${key} reason=hourly-limit chars=${text.length}`);
          if (!full) return await this.sendHeldOf(key, now);
          if (now - sent.toldAt < 3600_000) return;
          sent.toldAt = now;
          await this.toldOwn(chat, selfCapLine(max)).catch((e) => this.log(`self-started limit line failed key=${key} ${(e as Error).message}`));
          return;
        }
        sent.at.push(now);
      }
      await this.sendUnasked(key, to, text, profile, what);
    } catch (err) { this.log(`${what} failed key=${key} ${(err as Error).message}`); }
  }

  /**
   * tmux mode (ADR 0018): a turn the agent started by itself, woken by the end of the chat's own work,
   * ended with an answer, which is never sent (the transcript proves no such turn the chat's). The agent
   * posts its result with `angelia send`. When it did not post to this chat since that turn began
   * (`since`), the chat hears WOKEN_LINE, which carries no words of the session: at most once in
   * WOKEN_LINE_MS, and not at all with the profile's `woken_line: false`. Never throws.
   */
  private async wokenLine(key: string, since: number, beforeEnter = false): Promise<void> {
    const no = (why: string): void => this.log(`woken turn: no waiting line key=${key} reason=${why}`);
    try {
      const profile = this.profileFor(key);
      if (!profile) return no('not-routed');
      if (profile.woken_line === false) return no('off');
      // A turn of the chat's runs: the line waits for its end, and is said then only if the agent did not
      // post meanwhile (the earliest such woken turn counts).
      if (this.running.has(key)) {
        // It began before that turn's Enter: that turn read it and answers from it.
        if (beforeEnter) return no('a turn of the chat answered after it');
        const was = this.wokenPending.get(key);
        this.wokenPending.set(key, was === undefined ? since : Math.min(was, since));
        return no('a turn of the chat runs: kept for its end');
      }
      const chat = this.chatKey(key) ?? key;
      if ((this.agentPostedAt.get(chat) ?? 0) >= since - WOKEN_SLACK_MS) return no('the agent posted to the chat');
      const now = Date.now();
      if (now - (this.wokenToldAt.get(chat) ?? 0) < WOKEN_LINE_MS) return no('said in the last 30 minutes');
      await this.toldOwn(this.chatOf(key), inClaudeApp(profile) ? WOKEN_LINE : withoutApp(WOKEN_LINE));
      // Only once it went out: a platform that was down leaves the next one free to say it (L3).
      this.wokenToldAt.set(chat, now);
      this.log(`woken turn: waiting line sent key=${key}`);
    } catch (err) { this.log(`woken turn: waiting line failed key=${key} ${(err as Error).message}`); }
  }

  private async sendUnasked(key: string, to: Inbound, text: string, profile: Profile, what: string): Promise<void> {
    try {
      await this.replyFromAgent(to, text, profile);
      this.log(`${what} delivered key=${key} chars=${text.length}`);
      // The chat saw it: a later brief carries it too.
      if (!isSilent(text)) this.keepPost(sessionKey(to), text);
    } catch (err) {
      // The platform was down: kept, and sent with the next thing this chat is told, as an answer is.
      this.log(`${what} deliver failed key=${key} ${(err as Error).message}`);
      const rest = (err as { unsent?: string }).unsent ?? text;
      if (rest) this.keepOwed(key, rest);
    }
  }

  /** A chat's count of one cap, with only the last hour's sends in it, and the cap. */
  private hourOf(key: string, teammate: boolean, profile: Profile, now: number): { sent: { at: number[]; toldAt: number }; max: number } {
    const book = teammate ? this.teammateSent : this.selfSent;
    const sent = book.get(key) ?? { at: [], toldAt: 0 };
    sent.at = sent.at.filter((t) => t > now - 3600_000);
    book.set(key, sent);
    return { sent, max: teammate ? TEAMMATE_PER_HOUR : profile.self_per_hour ?? SELF_PER_HOUR };
  }

  private hold(key: string, teammate: boolean, text: string): void {
    const h = this.held.get(key) ?? { list: [], dropped: 0 };
    this.held.set(key, h);
    // One answer longer than the whole room keeps its start.
    const cut = ' [cut: too long to hold]';
    h.list.push({ teammate, text: text.length > HELD_CHARS ? `${text.slice(0, HELD_CHARS - cut.length)}${cut}` : text });
    let chars = h.list.reduce((n, x) => n + x.text.length, 0);
    while (h.list.length > HELD_MAX || chars > HELD_CHARS) { chars -= h.list.shift()!.text.length; h.dropped++; }
  }

  /** The held answers whose cap has room again go to their chats, as one message each. The daemon
   *  calls it every minute. */
  async sendHeld(now = Date.now()): Promise<void> {
    await Promise.all([...this.held.keys()].map((key) => this.sendHeldOf(key, now)
      .catch((e) => this.log(`held answers failed key=${key} ${(e as Error).message}`))));
  }

  /** One message takes one place in the hour of each cap it carries answers of. */
  private async sendHeldOf(key: string, now: number): Promise<void> {
    const h = this.held.get(key), profile = this.profileFor(key);
    if (!h) return;
    if (!profile) { this.held.delete(key); this.log(`held answers dropped key=${key} reason=not-routed count=${h.list.length}`); return; }
    const free = [false, true].filter((t) => h.list.some((x) => x.teammate === t))
      .map((t) => ({ t, ...this.hourOf(key, t, profile, now) })).filter((c) => c.sent.at.length < c.max);
    if (!free.length) return;
    const goes = (x: { teammate: boolean }) => free.some((c) => c.t === x.teammate);
    // Taken out before the send, so no answer goes twice.
    const out = h.list.filter(goes).map((x) => x.text), dropped = h.dropped;
    h.list = h.list.filter((x) => !goes(x));
    h.dropped = 0;
    if (!h.list.length) this.held.delete(key);
    for (const c of free) c.sent.at.push(now);
    await this.sendUnasked(key, this.chatOf(key), heldLine(out, dropped), profile, 'held self-started answers');
  }

  /** Is this key a routed chat? */
  routed(key: string): boolean { return this.profileFor(key) !== undefined; }

  /** What the platform says of a chat in the table (chat-info.ts); nothing of any other. */
  async chatInfo(key: string, o: { link?: boolean } = {}): Promise<ChatInfo> {
    if (!this.routed(key)) return {};
    const info = await this.chatInfos.get(key, { ...o, still: () => this.routed(key) });
    // The table may have let the chat go while the platform was asked.
    return this.routed(key) ? info : {};
  }

  /** The key messages from chat `key` arrive under, and its route; undefined when no route takes it. A WhatsApp DM comes by
   *  the id its route names, the lid or the phone, whichever of the two `key` has (as noticeRouted). */
  replyChat(key: string): { key: string; route: ResolvedRoute } | undefined {
    const at = this.resolveRoute(key) ? sessionKey(parseSessionKey(key)) : this.dmKeysOf(key)[0];
    const route = at !== undefined ? this.resolveRoute(at) : undefined;
    return at !== undefined && route ? { key: at, route } : undefined;
  }

  /** The routed WhatsApp DMs of the person whose DM `key` is, by lid or by phone; none for any other chat. */
  private dmKeysOf(key: string): string[] {
    const k = parseSessionKey(key);
    if (k.platform !== 'whatsapp' || isGroupChat(k.platform, k.chat)) return [];
    const bare = (jid: string) => jid.split('@')[0], same = this.samePerson('whatsapp');
    return this.cfg.routes.filter((x) => x.platform === 'whatsapp' && !isGroupChat(x.platform, x.chat) && same(bare(x.chat), bare(k.chat))).map((x) => sessionKey({ platform: x.platform, chat: x.chat }));
  }

  /** A chat's sessions for a client: the active id, and every session it has had, last used first. */
  sessionsOf(key: string): { active: string | null; sessions: SessionRow[] } {
    return { active: this.map.getActive(key)?.id ?? null, sessions: this.map.list(key, Number.MAX_SAFE_INTEGER) };
  }

  /** A chat's conversation, from the CLI's own transcript: `session` (the active one when absent), last
   *  `limit` messages. Undefined when the chat never had that session: an id from anywhere else is never
   *  turned into a path. `supported: false` for a CLI whose transcripts Angelia cannot read yet. */
  historyOf(key: string, session?: string, limit?: number, before?: string): ChatHistory | undefined | Promise<ChatHistory | undefined> {
    return this.histories.historyOf(key, session, limit, before);
  }

  private dropGrokHistory(key: string): void {
    this.histories.dropGrokHistory(key);
  }

  /** Watch every chat live (core/events.ts). Returns the way to stop. */
  onEvent(fn: ChatListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** The whole id of the request this chat was asked, still waiting, that `prefix` names: the one id it starts, or is (also
   *  when it starts another: call_1, call_10). The brains take nothing else, so what is recorded is what was answered. */
  private askId(key: string, prefix: string): string | undefined {
    const b = this.brains.get(key), ids = [...(this.asks.get(key)?.keys() ?? [])], p = prefix.toLowerCase();
    const hits = ids.includes(prefix) ? [prefix] : ids.filter((id) => id.toLowerCase().startsWith(p) && b?.hasPendingPermission(id));
    return hits.length === 1 && b?.hasPendingPermission(hits[0]) ? hits[0] : undefined;
  }

  /** Did a request shown in this chat end with no answer from the chat within BARE_AFTER_CLOSE_MS? */
  private justClosed(key: string): boolean {
    return Date.now() - (this.closed.get(key) ?? -Infinity) < (this.opts.bareAfterCloseMs ?? BARE_AFTER_CLOSE_MS);
  }

  /** The messages a request's line went out as: a reply to one of them names that request. */
  private keepLines(key: string, id: string, sent: Sent[]): void {
    let lines = this.lines.get(key);
    if (!lines) this.lines.set(key, lines = new Map());
    for (const m of sent) if (m.id !== undefined) lines.set(m.id, id);
    while (lines.size > LINES_MAX) lines.delete(lines.keys().next().value as string);
  }

  /** A request is over, however it ended: the platform's own controls under its line go (Sender.askDone). */
  private askOver(key: string, ask: WaitingPermission | undefined): void {
    if (ask && this.posted.has(ask)) this.saveAsks();
    if (!ask || !this.shown.has(ask)) return;
    const k = parseSessionKey(key);
    try { this.senders[k.platform]?.askDone?.(k.chat, ask.id); } catch (e) { this.log(`permission controls not removed key=${key} ${(e as Error).message}`); }
  }

  /**
   * A press on the platform's own Yes or No under a request's line (Telegram's buttons); `id` is the
   * request that line was sent for, as the adapter kept it, never one the press itself names (none:
   * buttons the adapter does not know; they may go, but only for someone this chat hears). The rules
   * of a typed "yes <id>": the chat is routed and lets this sender in, the request is open in this chat,
   * and only an owner answers it. And one of a bare word's: not within BARE_ANSWER_MIN_MS of the line
   * (a second request can take the first one's place under the owner's finger). A press is never a
   * message: one for a request that is gone answers nothing and starts no turn. Returns what to tell
   * the person who pressed (nothing for one the chat does not hear), and whether the request is over,
   * so the controls can go.
   */
  pressed(i: Pick<Inbound, 'platform' | 'chat' | 'thread' | 'sender' | 'isGroup'>, id: string | undefined, allow: boolean): { text: string; over: boolean } {
    const key = sessionKey(i);
    // A press on the bot's own message addresses the bot, as a reply to it does.
    const g = gate({ ...i, mentioned: true }, matchRoute(this.cfg, i));
    if (!g.ok) { this.dropped(key, `reason=${g.reason}${g.reason === 'sender' ? ` sender=${i.sender}` : ''}`); return { text: '', over: false }; }
    // Buttons the adapter does not know (from before a restart): nothing of this run's is behind them.
    if (id === undefined) return { text: this.lineTable(key).buttonGone(), over: true };
    const b = this.brains.get(key), ask = this.asks.get(key)?.get(id);
    if (!ask || !b?.hasPendingPermission(id)) return { text: this.lineTable(key).buttonGone(), over: true };
    if (!isOwner(i, g.route)) { this.log(`permission reply ignored key=${key} sender=${i.sender} reason=not-owner`); return { text: this.lineTable(key).notOwner(), over: false }; }
    const at = this.posted.get(ask);
    if (!at || Date.now() - at.local < (this.opts.bareAnswerMinMs ?? BARE_ANSWER_MIN_MS)) {
      this.log(`permission reply ignored key=${key} reason=request-just-posted id=${shortId(id)}`);
      return { text: this.lineTable(key).permReadFirst(), over: false };
    }
    if (!b.answerPermission(id, allow)) return { text: this.lineTable(key).lateAnswer(), over: true };
    this.answered(key, id, allow, 'chat', undefined, i.sender);
    return { text: this.lineTable(key).pressed(allow, ask), over: true };
  }

  /** `sender`: who answered in the chat, or the plugin's id; the desk app is the owner's own. */
  private answered(key: string, id: string, allow: boolean, by: AnsweredBy, reason?: string, sender?: string): void {
    const ask = this.asks.get(key)?.get(id);
    this.asks.get(key)?.delete(id);
    const meta = ask && this.askMeta.get(ask);
    const owner = by === 'app' || (by === 'chat' && sender !== undefined && this.instanceOwner(key, sender));
    // An answer steers the session too: from anyone not in turn_origin.owners (a route owner, the app or
    // the owner's token, the pane), it is an input of the turn (L7).
    if (by !== 'timeout' && !(by === 'chat' && sender !== undefined && listedOwner(this.cfg.turn_origin?.owners, parseSessionKey(key).platform, sender))) {
      this.addOrigin(key, { kind: by === 'app' ? 'app' : by === 'chat' ? 'member' : 'turn', sender: by === 'chat' ? sender ?? '?' : by === 'app' ? 'owner (app)' : by === 'plugin' ? `a permission answered by ${this.byText(key, by, sender)}` : 'a permission answered in the pane', chat: key, at: new Date().toISOString() });
    }
    if (ask && meta) {
      this.decisions.add(meta.name, {
        key, decision: by === 'timeout' ? 'timed out' : allow ? 'allowed' : 'denied', tool: ask.tool, what: ask.preview, by: this.byText(key, by, sender),
        ...(reason ? { reason } : {}), ...(meta.kind ? { kind: meta.kind } : {}), ...(meta.plain ? { plain: true as const } : {}), ...(owner ? { owner: true as const } : {}),
      });
    }
    this.askOver(key, ask);
    // Timed out: a yes may still come. With a reason the levels refused it, and any answer settles what it asks.
    if (by === 'timeout' && !reason) this.keepLate(key, ask);
    else this.dropLate(key, ask?.digest);
    // Ended with no answer from the chat: a bare word typed for it may still be on its way.
    if (by !== 'chat' && ask && this.posted.has(ask)) {
      this.closed.set(key, Date.now());
      // And the requests open beside it: the word typed for this one may come while they still wait.
      for (const other of this.asks.get(key)?.values() ?? []) { const at = this.posted.get(other); if (at) at.noBare = true; }
    }
    if (!allow) this.denied.add(key);
    this.emit(key, { type: 'permission-answered', id, allow, ...(by === 'plugin' ? { by: 'app', plugin: sender } : { by }) });
    const joined = this.answerJoined(key, id, allow, by, reason, meta || undefined, sender);
    if (!ask) this.joinedOver(key, id);
    // The receipt says how many requests the one answer answered.
    if (joined && (by === 'chat' || by === 'app' || by === 'plugin')) void this.notify(key, this.lineTable(key).joinReceipt(allow, shortId(id), joined), undefined, { source: null }).catch((e) => this.log(`join receipt failed key=${key} ${(e as Error).message}`));
    if (allow && owner && meta?.kind && meta.plain) this.offerAlways(key, meta.name, meta.kind);
  }

  /** The instance's owner: onboard.owners, or an owner the chat's route names. A DM's own user is not
   *  one by being there: a route may give someone else a private chat with a profile. */
  private instanceOwner(key: string, sender: string): boolean {
    const k = parseSessionKey(key);
    const owners = platformOwners(this.cfg, k.platform, matchRoute(this.cfg, k));
    return owners.includes(sender) || owners.includes(sender.replace(/@.*$/, ''));
  }

  /** A permission request went to a chat: if a group, ask who is in it now, so the owner's bare yes
   *  finds it known (bareAnswer does not wait). */
  private warmMembers(key: string): void {
    const k = parseSessionKey(key);
    if (isGroupChat(k.platform, k.chat)) this.questioner.warm(k.platform, k.chat);
  }

  /** An adapter heard a group's people change (a join, a leave): what was kept of them is forgotten.
   *  No chat: any group of the platform may have changed. */
  membersChanged(platform: Platform, chat?: string): void {
    this.questioner.forget(platform, chat);
  }

  /**
   * After an owner's yes to a kind of request that has an approve rule of its own (always.ts): once
   * the yeses reach defaults.always_offer_after with almost no no, the owner is offered that rule, once,
   * and only in a private chat: never in a group, where others read and may answer /always.
   */
  private offerAlways(key: string, name: string, kind: string): void {
    const k = parseSessionKey(key), profile = this.cfg.profiles[name];
    if (!profile || isGroupChat(k.platform, k.chat)) return;
    // The chat must be the owner's own: a yes from the desk app in someone else's private chat earns
    // nothing there.
    if (!this.instanceOwner(key, k.chat)) return;
    const c = alwaysCandidates(name, this.decisions.read(name), this.cfg.defaults.always_offer_after, permissionPolicy(profile), profile.cwd, Date.now(), this.offered.of(name)).find((x) => x.kind === kind);
    if (!c || c.offered) return;
    this.offered.add(name, kind);
    this.log(`always offered key=${key} rule=${kind} yes=${c.yes} no=${c.no}`);
    void this.notify(key, offerLine(c, langOf(this.cfg, this.resolveRoute(key)?.profile)), undefined, { source: null }).catch((e) => this.log(`always offer not sent key=${key}: ${(e as Error).message}`));
  }

  /**
   * /role [customer]: the profile's role, or the owner's word that this chat is for customers. The
   * instance's owner only: in a private chat the other person counts as an owner of that chat.
   * Every session of the profile ends (a forum group has one per topic) and new ones start, so nobody who
   * can write here afterwards reaches what was said while it was the owner's, nor an agent with the owner's
   * rights. Checked first, so a refusal cuts nothing. It runs in the chat's queue: a message that arrives meanwhile waits,
   * and finds the new role, session and rules. If the daemon dies halfway, the session map still keeps the
   * old sessions closed (SessionMap.getActive).
   */
  private async roleCommand(i: Inbound, key: string, name: string, value?: string): Promise<void> {
    if (!this.instanceOwner(key, i.sender)) { this.log(`/role refused key=${key} sender=${i.sender} reason=not-the-instance-owner`); return this.reply(i, this.lineTable(key).notOwner()); }
    const role = this.cfg.profiles[name]?.role;
    if (!value) return this.reply(i, `Profile ${name}: ${role ? `role ${role}` : 'no role'}.${role === 'owner' ? ' If this chat is for customers, send /role customer: everyone in it can then talk to the agent, which loses its shell, tools and other folders.' : ''}`);
    if (value.toLowerCase() !== 'customer') return this.reply(i, 'Only /role customer can be set from a chat. Change any other role in routing.yaml, then /restart confirm.');
    const route = matchRoute(this.cfg, parseSessionKey(key));
    if (!this.opts.makeCustomer || !route) return this.reply(i, `This daemon cannot change the routing table. Set role: customer under profiles.${name} in routing.yaml, then /restart confirm.`);
    const change = (check?: boolean) => this.opts.makeCustomer!(name, { platform: route.platform, chat: route.chat, ...(route.thread !== undefined ? { thread: route.thread } : {}) }, check);
    const failed = (e: unknown) => {
      this.log(`role change failed key=${key} profile=${name} ${(e as Error).message}`);
      return this.reply(i, e instanceof RoleError ? `Nothing changed: ${e.message}.` : 'Nothing changed: the role could not be set. The daemon log says why.');
    };
    try { change(true); } catch (e) { return failed(e); }
    const keys = () => new Set([key, ...this.map.keys(), ...this.brains.keys(), ...this.pool.parked.keys(), ...[...this.background.values()].map((e) => e.key)].filter((k) => this.profileName(k) === name));
    this.queue.drop(key);
    for (const k of keys()) this.dropResend(k, 'role change');
    const stopJobs = () => { for (const [id, j] of this.jobSessions) if (this.profileName(id.split(' ', 1)[0]!) === name) j.stop({ kind: 'customer' }); };
    stopJobs();
    // Ends the running turns; this chat's holds the queue.
    await this.pool.endAll(keys());
    await this.queue.enqueue(key, async () => {
      let done: MadeCustomer;
      const all = keys();
      try { done = change(); } catch (e) { return failed(e); }
      // At once, before any wait: what a topic started since runs with the old rights.
      const ended = this.pool.endAll(all);
      stopJobs();
      for (const k of all) this.forgetTalk(k);
      this.log(`role changed key=${key} profile=${name} to=customer sender=${i.sender}${done.removed.length ? ` removed=${done.removed.join(',')}` : ''}`);
      await ended;
      // Not a topic where someone wrote meanwhile: its session is a customer one already, and runs their turn.
      for (const k of all) if (!this.map.getActive(k)) await this.startSession(k, 'new').catch((e) => this.log(`role change: new session failed key=${k} ${(e as Error).message}`));
      return this.reply(i, `${name} is a customer profile now. Everyone in this chat can talk to it${i.isGroup ? ' by mentioning it' : ''}, in a new session. It can edit its working files, not its instructions, and every other request is refused.${done.removed.length ? ` Taken off the profile: ${done.removed.join(', ')}.` : ''}${done.stays.map((x) => ` ${x}`).join('')} To change its instructions, edit them on the computer or from an admin profile.`);
    });
  }

  /** What is kept of a chat's messages, for a brief or for later: gone, so no new session gets it. */
  private forgetTalk(key: string): void {
    this.recent.forget(key); this.briefs.delete(key); this.postsDuringTurn.delete(this.chatKey(key) ?? key); this.held.delete(key);
  }

  /** /always [code]: the offers this profile has earned, or the owner's yes to one. Private chats only. */
  private async alwaysCommand(i: Inbound, key: string, name: string, value?: string): Promise<string> {
    if (i.isGroup || isGroupChat(i.platform, i.chat)) return 'Not in a group: send /always in your private chat with the bot.';
    // The instance's owner only (or the desk app): a private chat a route gives someone else is theirs,
    // and the rule would act on the owner's profile.
    if (i.surface !== 'app' && !this.instanceOwner(key, i.sender)) { this.log(`/always refused key=${key} sender=${i.sender} reason=not-the-instance-owner`); return this.lineTable(key).notOwner(); }
    const profile = this.cfg.profiles[name];
    const list = alwaysCandidates(name, this.decisions.read(name), this.cfg.defaults.always_offer_after, permissionPolicy(profile), profile.cwd, Date.now(), this.offered.of(name));
    if (!value) {
      if (!list.length) return this.cfg.defaults.always_offer_after > 0 ? `No approve rule to offer yet: one is offered after ${this.cfg.defaults.always_offer_after} yeses to the same MCP tool, web domain or web search, with almost no no. Shell commands and file edits are never offered.` : 'Approve rules are not offered here (defaults.always_offer_after is 0).';
      return ['Approve rules you can add (send /always <code>):', ...list.map((c) => `${c.code} ${c.kind}: yes ${c.yes} times${c.no ? `, no ${c.no}` : ''}`)].join('\n');
    }
    const c = list.find((x) => x.code === value.toLowerCase());
    if (!c) return `No offer ${value}. /always lists them.`;
    if (!this.opts.addApproveRule) return `This daemon cannot change the routing table. Add ${c.kind} under profiles.${name}.permissions.approve in routing.yaml, then /restart confirm.`;
    try {
      const added = await this.opts.addApproveRule(name, c.kind);
      this.log(`always rule ${added ? 'added' : 'already there'} key=${key} profile=${name} rule=${c.kind} sender=${i.sender}`);
      return added ? `Added to profile ${name}: approve ${c.kind}. Such requests run from now on without being asked; /log still lists them. To take it back, remove the rule from routing.yaml and /restart confirm.` : `Profile ${name} already approves ${c.kind}.`;
    } catch (e) {
      this.log(`always rule failed key=${key} profile=${name} rule=${c.kind} ${(e as Error).message}`);
      return ALWAYS_FAILED_LINE;
    }
  }

  /**
   * A request that asks exactly what one open in the chat asks (two subagents, a retry): no line of its
   * own; it is answered with the open one (answerJoined). True when it was joined.
   */
  /**
   * Only within one turn (`turn`), and at most JOIN_MAX to one request: past that, or from another turn,
   * it is asked on its own, so one yes never runs an open-ended number of commands. The chat is told
   * each time how many the open request now stands for (`to`: the chat, or none for an app turn).
   */
  private async joinDuplicate(key: string, e: { id: string; tool: string; preview: string }, meta: AskMeta, to?: Inbound): Promise<boolean> {
    const b = this.brains.get(key), digest = meta.whole.digest;
    const first = [...(this.asks.get(key)?.values() ?? [])].find((a) => {
      const m = this.askMeta.get(a);
      // The rules' reading can leave out what differs (agy's file content, Codex's folder): the digests must be equal
      // too. With none, the CLI gave no whole input, or one not read exactly: nothing says it asks the same.
      return digest !== undefined && a.id !== e.id && m?.sig === meta.sig && m.turn === meta.turn && a.digest === digest && b?.hasPendingPermission(a.id);
    });
    if (!first) return false;
    let m = this.joins.get(key);
    const list = m?.get(first.id) ?? [];
    if (list.length >= JOIN_MAX) { this.log(`permission not joined key=${key} id=${shortId(e.id)} to=${shortId(first.id)}: ${JOIN_MAX} joined already, asked on its own`); return false; }
    if (!m) this.joins.set(key, m = new Map());
    list.push({ id: e.id, tool: e.tool, preview: e.preview, meta });
    m.set(first.id, list);
    this.log(`permission joined key=${key} id=${shortId(e.id)} to=${shortId(first.id)}: the same request is open`);
    this.tellCount(key, first.id);
    if (to) await this.post(to, this.lineTable(key).permJoined(shortId(first.id), list.length + 1)).catch((err) => this.log(`join line failed key=${key} ${(err as Error).message}`));
    return true;
  }

  /** The requests joined to `first` that its answer reaches now: they still wait, and ask the same by their digests. */
  private joinedTo(key: string, first: WaitingPermission): Joined[] {
    const b = this.brains.get(key), digest = this.askMeta.get(first)?.whole.digest;
    return digest === undefined ? [] : (this.joins.get(key)?.get(first.id) ?? []).filter((j) => j.meta.whole.digest === digest && b?.hasPendingPermission(j.id));
  }

  /** How many identical requests one answer to `ask` covers now: itself and those joined to it. */
  private covers(key: string, ask: WaitingPermission): number { return 1 + this.joinedTo(key, ask).length; }

  /** A client that shows the open request `id` hears that an answer now covers another number of them. */
  private tellCount(key: string, id: string): void {
    const ask = this.asks.get(key)?.get(id);
    if (ask) this.emit(key, { type: 'permission-count', id, count: this.covers(key, ask) });
  }

  /** A joined request ended by itself (its own clock, its own dialog): the open one stands for one less. */
  private joinedOver(key: string, id: string): void {
    for (const [first, list] of this.joins.get(key) ?? []) if (list.some((j) => j.id === id)) this.tellCount(key, first);
  }

  // ---- a table taken with no restart (ADR 0028) ----

  /** The levels that hold for this request now, not those the turn began with. A chat a live table took from
   *  the profile, or off: nobody there may say yes for it, so everything is refused. */
  private levelsNow(key: string, name: string, was: Profile): Profile {
    if (!this.tableMoved) return was;
    if (this.profileName(key) !== name) return { ...was, permission_prompts: undefined, permissions: 'refuse' };
    return this.profileFor(key) ?? was;
  }

  /** A message let in before a table went live, looked at again as its turn starts: the chat's profile may be
   *  another one, its sender no owner any more, or nobody the chat hears. Undefined: it is dropped. */
  private stillTaken(i: Inbound, key: string, name: string, o: TurnOptions): { name: string; o: TurnOptions } | undefined {
    const route = this.resolveRoute(key);
    if (!route) { this.dropped(key, 'reason=route-removed'); return undefined; }
    const as = { name: route.profile, o };
    if (!this.tableMoved || i.surface === 'app') return as;
    if (i.sender === 'local') {
      // What the old profile's own agent or job put in line is not the new one's to do. The owner's own turn is.
      if (route.profile === name || (i.origin?.kind !== 'job' && i.origin?.sender !== OWN_AGENT)) return as;
      this.dropped(key, 'reason=route-changed from=the-old-agent');
      return undefined;
    }
    if (i.sender === 'profile') {
      const from = i.origin?.kind === 'profile' ? i.origin.chat : undefined;
      return from !== undefined && this.peerAllowed('turn', from, key) ? undefined : as;
    }
    // A plugin's own chat has no list to be on: its messages come in as turns of the plugin.
    const core = matchRoute(this.cfg, parseSessionKey(key));
    if (core && !mayTalk(i, core)) { this.dropped(key, `reason=sender sender=${i.sender}`); return undefined; }
    if (o.bare && !isOwner(i, route) && !this.cfg.profiles[route.profile]?.agent_commands.includes(agentCommandName(i.text))) return { ...as, o: { ...o, bare: false } };
    return as;
  }

  /** Before a turn: the chat's old session ends first when it may hold rights the table took away. It can be
   *  busy with no turn of the chat's (the agent woke, or the owner types in the Claude app): the message waits
   *  for that, and goes back to the chat when it takes too long. False: no turn. */
  private async newSettings(i: Inbound, key: string): Promise<boolean> {
    const until = Date.now() + (this.opts.oldSessionWaitMs ?? OLD_SESSION_WAIT_MS), era = this.era.get(key) ?? 0;
    for (;;) {
      await this.oldSessions.settle(key);
      // First: a /stop meanwhile ended that session, and this message was waiting behind it.
      if (this.stopping || this.closingDown || (this.era.get(key) ?? 0) !== era) { this.log(`turn dropped key=${key}: stopped while its old session was busy`); return false; }
      if (!this.oldSessions.hard(key)) return true;
      if (Date.now() >= until) {
        this.log(`turn not started key=${key}: its session holds the old settings and is busy`);
        await this.toldOwn(i, this.lineTable(key).tableStillBusy()).catch((e: Error) => this.log(`line failed key=${key} ${e.message}`));
        return false;
      }
      await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(50, until - Date.now()))));
    }
  }

  /** A session of the old table is gone: its open requests with it, and the chat hears of background work that was cut. */
  private oldSessionEnded(key: string, x: OldSession, tasks: number): void {
    const b = this.brains.get(key), open = this.asks.get(key);
    for (const [id, ask] of open ?? []) if (!(b?.alive && b.hasPendingPermission(id))) { open!.delete(id); this.joins.get(key)?.delete(id); this.askOver(key, ask); }
    if (open && !open.size) this.asks.delete(key);
    if (tasks) this.workCut.add(key);
    if (tasks && !x.moved && this.profileName(key)) void this.notify(key, this.lineTable(key).tableWorkEnded(), undefined, { ownLine: true }).catch((e: Error) => this.log(`table line failed key=${mask(key)}: ${e.message}`));
    void this.compileHeld(x.profile);
  }

  private startedFor(key: string): string | undefined { return this.oldSessions.get(key)?.profile ?? this.profileName(key); } // its session's profile: the mark's, else the route's
  /** Does anything of this profile run, as OldSessions.end asks (and busyNow, again after each wait)? A pane no brain holds too (a restart's). */
  private async profileBusy(profile: string): Promise<boolean> {
    const of = (k: string) => !this.starting.has(k) && this.startedFor(k) === profile;
    for (const k of new Set([...this.brains.keys(), ...this.pool.parked.keys()])) if (this.busyNow(profile) || (of(k) && await this.oldSessions.busy(k))) return true;
    for (const p of this.pool.idlePanes(Infinity)) if (of(p.key) && await this.oldSessions.busy(p.key, p)) return true; // Infinity: each one, none skipped
    return this.busyNow(profile);
  }

  private busyNow(profile: string): boolean {
    return this.oldSessions.ofProfile(profile) || [...this.running.keys()].some((k) => !this.starting.has(k) && this.startedFor(k) === profile)
      || [...this.pool.background.values()].some((e) => e.profile === profile) || [...this.jobSessions.values()].some((j) => j.name === profile);
  }

  async compileAllHeld(): Promise<void> { // the minute sweep, and once at the start: each held profile, as at a turn's end
    await Promise.all(Object.keys(this.cfg.profiles).filter((p) => { const g = readGuard(this.stateDir, p); return g?.waits || g?.closed === WAITS; }).map((p) => this.compileHeld(p)));
  }

  /** A held profile, compiled once nothing of it runs (ADR 0028); one try again, then the owner hears why. 'busy': not tried, for that. */
  private async compileHeld(profile: string, again = true): Promise<'busy' | undefined> {
    const compile = this.opts.reload?.compileHeld, g = readGuard(this.stateDir, profile);
    if (!compile || this.stopping || this.closingDown || !Object.hasOwn(this.cfg.profiles, profile) || !(g?.closed || g?.waits)) return;
    if (await this.profileBusy(profile)) return 'busy';
    let r: boolean | string, why: string | undefined;
    try { r = compile(profile, () => !this.busyNow(profile)); } catch (e) { r = false; why = (e as Error).message; }
    if (r === true) for (const k of new Set([...this.brains.keys(), ...this.pool.parked.keys()])) if ((this.brains.get(k)?.alive || this.pool.parked.has(k)) && this.startedFor(k) === profile) { this.oldSessions.mark(k, { how: 'soft', moved: false, profile }); void this.oldSessions.soon(k); } // on the old files: ended once idle
    if (r === true) { this.log(`table live: ${profile} compiled, now that nothing of it runs`); return; }
    if (r === false && !why) return 'busy'; // something of it began to run
    this.log(`table live: ${profile} not compiled${again ? ', tried again shortly' : ''}: ${why ?? `the empty file ${r} is in its folder`}`);
    if (again) return void setTimeout(() => void this.compileHeld(profile, false), this.opts.heldRetryMs ?? 5000).unref();
    const now = readGuard(this.stateDir, profile);
    if (!now?.waits || now.told || this.telling.has(profile)) return;
    this.telling.add(profile);
    try { if (await this.tellOwner((L) => L.tableNotCompiled(profile, why ? undefined : r as string, this.cfg.profiles[profile]!.cwd))) markTold(this.stateDir, profile); } finally { this.telling.delete(profile); }
  }

  /** Every routed chat has a row with its profile (session/epochs.ts), so a chat only a job writes to, or one just
   *  onboarded, is known when it moves; one that moved by a restart or a command gets its new token here. */
  private syncEpochs(): void {
    // A plugin's own chats are not known before the plugin runs: theirs stay as they are.
    const now = (key: string) => { const k = parseSessionKey(key); return k.platform === 'whatsapp' || k.platform === 'telegram' ? matchRoute(this.cfg, k)?.profile ?? '' : undefined; };
    for (const key of this.epochs?.sync([...this.map.keys(), ...this.cfg.routes.map((r) => sessionKey(r))], now) ?? []) this.notes.dropPosted(key);
  }

  /** Is this place of the table (TableChange.at) in the chat's own profile, or its own route? */
  private ownPlace(key: string, at: string[]): boolean {
    const route = matchRoute(this.cfg, parseSessionKey(key));
    if (!route) return false;
    return at[0] === 'profiles' ? at[1] === route.profile : at[0] === 'routes' && at[1] === routeTableKey(this.cfg, this.cfg.routes.indexOf(route));
  }

  /** Where the changes an agent asks for are shown, and whose yes takes them: this chat when nobody but owners
   *  reads it, else a direct chat with one. An owner here is one of the instance, or one the chat's own route
   *  names (instanceOwner), as /always and /role count them. */
  private async tableAnswerer(key: string): Promise<Answerer | undefined> {
    const k = key ? parseSessionKey(key) : undefined, route = k && matchRoute(this.cfg, k);
    if (k && route) {
      if (!isGroupChat(k.platform, k.chat)) { if (this.instanceOwner(key, bareId(k.chat))) return { key, requester: bareId(k.chat) }; }
      else {
        let who: string | undefined;
        try { who = this.noticeAsker(key, 'a table change'); } catch { /* no one person asks in this turn */ }
        if (who !== undefined && this.instanceOwner(key, who) && await this.questioner.ownersOnly(k.platform, k.chat, route)) return { key, requester: who };
      }
    }
    return this.ownerAnswerer(k?.platform);
  }

  /** A direct chat with an owner, on `first` if there is one there. */
  private ownerAnswerer(first?: string): Answerer | undefined {
    const [a, b]: Platform[] = first === 'telegram' ? ['telegram', 'whatsapp'] : ['whatsapp', 'telegram'];
    for (const p of [a!, b!]) {
      const key = this.ownerChat(p), who = key && bareId(parseSessionKey(key).chat);
      if (key && who && this.instanceOwner(key, who)) return { key, requester: who };
    }
    return undefined;
  }

  private async tellOwner(line: (L: LineTable) => string): Promise<boolean> {
    const to = this.ownerAnswerer();
    if (!to) return false;
    // Not kept for that chat's agent: it names another profile and its chat.
    await this.outbound.post(this.chatOf(to.key), line(this.lineTable(to.key)), false, false, undefined, true, false, true, true).catch((e: Error) => this.log(`table line failed key=${mask(to.key)}: ${e.message}`));
    return true;
  }

  /** Where an owner who typed /reload in this chat reads the changes: here, or, when others may read it, their own
   *  direct chat. None: undefined. */
  private async tablePlace(key: string, who: string): Promise<Answerer | undefined> {
    const k = parseSessionKey(key), route = matchRoute(this.cfg, k);
    // A plugin's own chat: nobody there can answer a list (the yes is held to the table's owners).
    if (!route) return undefined;
    if (!isGroupChat(k.platform, k.chat) || await this.questioner.ownersOnly(k.platform, k.chat, route)) return { key, requester: who };
    const same = this.samePerson(k.platform);
    for (const r of this.cfg.routes) {
      if (r.platform !== k.platform || r.thread !== undefined || isGroupChat(r.platform, r.chat) || !same(bareId(r.chat), who)) continue;
      if (isOwner({ sender: who, isGroup: false }, r)) return { key: sessionKey(r), requester: who };
    }
    return undefined;
  }

  /** A session goes on with rights the table took away: an owner is told, again each hour (OldSessions). */
  private oldSessionOverdue(key: string, x: OldSession, minutes: number): void {
    this.log(`old session still works key=${key} profile=${x.profile} minutes=${minutes}`);
    const end = this.profileName(key) ? { stop: true as const } : x.pane !== undefined ? { pane: x.pane } : {};
    void this.tellOwner((L) => L.tableOverdue(x.profile, key, minutes, end)).then((ok) => { if (!ok) this.log('old session: no direct chat with an owner to tell'); });
  }

  /** The table changed under the chats (TableReload): what each one had waiting, open or running follows it. */
  private async tableLive(a: Applied): Promise<Touched> {
    this.tableMoved = true;
    const out: Touched = { running: [], kept: [], ended: [], gone: 0 };
    const at = (cfg: Config, key: string) => matchRoute(cfg, parseSessionKey(key)) ?? this.opts.plugins?.resolvePlatform(key, cfg)?.route;
    const keys = new Set([...this.map.keys(), ...this.brains.keys(), ...this.pool.parked.keys(), ...this.running.keys(), ...this.resends.keys(), ...this.asks.keys(), ...this.restoredAsks.keys(), ...this.held.keys(), ...this.notices.waitingChats()]);
    // A token may have been given for a chat with no session here: a job's, by its route.
    for (const r of a.was.routes) keys.add(sessionKey(r));
    out.gone = a.was.routes.filter((x) => !matchRoute(this.cfg, x)).length;
    this.workCut.clear();
    const waits: { key: string; name: string; state?: Settled }[] = [];
    for (const key of keys) {
      // The table is live already: a fault in one chat must leave no other on its old rights.
      try { this.chatOnNewTable(a, key, at(a.was, key), at(this.cfg, key), out, waits); }
      catch (e) {
        this.log(`table live: key=${key}: ${(e as Error).message}`);
        this.oldSessions.mark(key, { how: 'hard', moved: false, profile: at(a.was, key)?.profile ?? '?' });
        out.running.push(this.profileName(key) ?? '?');
      }
    }
    this.syncEpochs();
    this.refuseNow(a);
    for (const key of this.unanswered.keys()) this.lateAsks(key);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(waits.map((w) => this.oldSessions.soon(w.key).then((r) => { w.state = r; }))),
      new Promise((r) => { timer = setTimeout(r, this.opts.reloadSettleMs ?? RELOAD_SETTLE_MS); }),
    ]);
    clearTimeout(timer);
    // One that has not answered yet counts as busy: it is still there.
    for (const w of waits) if (w.state === undefined || w.state === 'busy') out.running.push(w.name); else if (w.state === 'tasks') out.kept.push(w.name); else if (this.workCut.has(w.key)) out.ended.push(w.name);
    // Messages held while their chat had no route: as after an onboarding.
    this.replayHeld();
    const each = (l: string[]) => [...new Set(l)];
    return { running: each(out.running), kept: each(out.kept), ended: each(out.ended), gone: out.gone };
  }

  private chatOnNewTable(a: Applied, key: string, was: Route | ResolvedRoute | undefined, now: Route | ResolvedRoute | undefined, out: Touched, waits: { key: string; name: string }[]): void {
    const c = chatChange(a, was, now);
    if (!c || !was) return;
    if (c.moved) this.chatMoved(key, now?.profile);
    // The other side of a customer profile: nothing said there goes with the chat (as at a start).
    if (this.map.crossedNow(key)) this.forgetTalk(key);
    const name = now?.profile ?? was.profile, running = this.running.has(key);
    const p = effectiveProfile(a.was.profiles[was.profile]!, was), chat = this.map.file().chats[key];
    const row = chat?.history.find((r) => r.id === chat.active);
    const tui = p.tui && p.backend === 'claude-code' && row;
    // A chat with nothing that runs, and no pane a restart may have left, has nothing on the old table.
    if (!running && !tui && !this.brains.get(key)?.alive && !this.pool.parked.has(key)) return;
    this.oldSessions.mark(key, { how: c.how, moved: c.moved, profile: was.profile, ...(tui ? { pane: remoteControlName(p, { id: row.id, started: row.started }), ...(this.opts.transcripts ? { transcript: join(this.opts.transcripts === true ? projectsDir() : this.opts.transcripts, projectFolder(p.cwd), `${row.id}.jsonl`) } : {}) } : {}) });
    if (running) out.running.push(name); else waits.push({ key, name });
  }

  /** The chat has no route any more (`to`: none), or another profile's: what waited there for the old one is over.
   *  A message that waits for another profile's turn stays: it was written to the chat (stillTaken). */
  private chatMoved(key: string, to: string | undefined): void {
    this.epochs?.serves(key, to ?? '', true);
    this.notes.dropPosted(key);
    if (to === undefined) {
      this.bursts.cut(key);
      const n = this.queue.drop(key);
      if (n) this.log(`route removed key=${key}: ${n} waiting message(s) dropped`);
    }
    this.dropResend(key, 'its route changed');
    const w = this.notices.waitingIn(key);
    if (w) this.notices.cancel(w, 'superseded');
    this.held.delete(key);
    this.restoredAsks.delete(key);
  }

  /** The requests that wait for an answer now, held to the new levels: one they refuse is refused at once. */
  private refuseNow(a: Applied): void {
    for (const [key, open] of this.asks) {
      const b = this.brains.get(key), old = matchRoute(a.was, parseSessionKey(key));
      for (const ask of open.values()) {
        const meta = this.askMeta.get(ask), was = meta && a.was.profiles[meta.name];
        if (!meta || !was || !b?.hasPendingPermission(ask.id)) continue;
        const d = this.gateDecision(this.levelsNow(key, meta.name, old ? effectiveProfile(was, old) : was), meta.request);
        if (d.level !== 'refuse' || !b.answerPermission(ask.id, false, { message: AUTO_DENY_MESSAGE })) continue;
        this.log(`permission denied key=${key} id=${shortId(ask.id)}: the table that went live refuses it`);
        this.answered(key, ask.id, false, 'timeout', 'the routing table changed');
        if (this.profileName(key) && this.running.get(key)?.surface !== 'app') void this.notify(key, this.lineTable(key).tableAskRefused(shortId(ask.id)), undefined, { ownLine: true }).catch((e: Error) => this.log(`table line failed key=${mask(key)}: ${e.message}`));
      }
    }
    this.saveAsks();
  }

  /** The requests joined to one that ended get its answer: the owner's (chat, app) or the clock's no.
   *  One answered in the pane or the app's own dialog answered only itself: the others are asked. */
  /** Returns how many joined requests the answer reached. Each gets its own line in the decision log. */
  private answerJoined(key: string, id: string, allow: boolean, by: AnsweredBy, reason?: string, first?: AskMeta, sender?: string): number {
    const list = this.joins.get(key)?.get(id);
    if (!list) return 0;
    this.joins.get(key)!.delete(id);
    if (!this.joins.get(key)!.size) this.joins.delete(key);
    const b = this.brains.get(key);
    let n = 0;
    for (const j of list) {
      if (by === 'terminal') {
        this.log(`permission joined key=${key} id=${shortId(j.id)}: its first was answered in the pane, so it is asked`);
        void this.askAlone(key, j);
        continue;
      }
      // Joined by equal digests (joinDuplicate); held to it here too, where the yes is given.
      if (j.meta.whole.digest === undefined || j.meta.whole.digest !== first?.whole.digest) { void this.askAlone(key, j); continue; }
      const message = allow ? undefined : by === 'plugin' && sender !== undefined ? pluginDenyMessage(sender) : reason ? denyMessage(reason) : undefined;
      const ok = b?.answerPermission(j.id, allow, message ? { message } : {}) ?? false;
      this.log(`permission joined key=${key} id=${shortId(j.id)} ${ok ? (allow ? 'allowed' : 'denied') : 'not answered (no longer waiting)'} with ${shortId(id)}`);
      if (!ok) continue;
      n++;
      this.decisions.add((first ?? j.meta).name, { key, decision: by === 'timeout' ? 'timed out' : allow ? 'allowed' : 'denied', tool: j.tool, what: j.preview, by: `${this.byText(key, by, sender)}, joined to request ${shortId(id)}`, ...(reason ? { reason } : {}) });
    }
    return n;
  }

  /** A joined request whose first was answered in the pane: asked in the chat as a request of its own,
   *  answered and logged like any other. */
  private async askAlone(key: string, j: Joined): Promise<void> {
    if (!this.brains.get(key)?.hasPendingPermission(j.id)) return;
    let open = this.asks.get(key);
    if (!open) this.asks.set(key, open = new Map());
    const ask: WaitingPermission = { key, at: new Date().toISOString(), id: j.id, tool: j.tool, preview: j.preview, ...(j.meta.whole.digest ? { digest: j.meta.whole.digest } : {}) };
    open.set(j.id, ask);
    this.askMeta.set(ask, j.meta);
    const out = this.showing(ask);
    this.emit(key, { type: 'permission', id: j.id, tool: j.tool, preview: j.preview, ...(j.meta.whole.digest ? { digest: j.meta.whole.digest } : {}), count: 1 });
    await this.postAsk(key, this.chatOf(key), ask);
    out();
    this.saveAsks();
  }

  /** The request kept from before a restart under this id, if the pane offers it again now. */
  private takeRestored(key: string, e: { id: string; tool: string; preview: string }): StoredAsk | undefined {
    const id = e.id;
    const m = this.restoredAsks.get(key), a = m?.get(id);
    if (!a) return undefined;
    m!.delete(id);
    if (!m!.size) this.restoredAsks.delete(key);
    if (!this.asksFile.fresh(a)) return undefined;
    // The same id must ask the same thing: anything else is a new request, never joined to that line.
    if (a.tool !== e.tool || a.preview !== e.preview) { this.log(`permission under a kept id asks something else key=${key} id=${shortId(id)}: asked as new`); this.lines.get(key)?.forEach((v, k2) => { if (v === id) this.lines.get(key)!.delete(k2); }); return undefined; }
    this.log(`permission offered again after a restart key=${key} id=${shortId(id)}: joined to its first line`);
    return a;
  }

  /** Every open request whose line reached a chat, and the ones kept from before a restart not offered
   *  again yet, to disk (session/asks-file.ts). */
  private saveAsks(): void {
    // The stop has begun: what is open now is what the next daemon finds. Turns let go of from here
    // on end their requests here, not in the pane, whose hooks wait for the next daemon.
    if (this.closingDown) return;
    const out: StoredAsk[] = [];
    for (const [key, open] of this.asks) {
      const lines = [...(this.lines.get(key) ?? [])];
      for (const a of open.values()) {
        const p = this.posted.get(a);
        if (!p) continue;
        out.push({ key, id: a.id, tool: a.tool, preview: a.preview, at: a.at, local: p.local, ...(p.platform !== undefined ? { platform: p.platform } : {}), ...(p.noBare ? { noBare: true as const } : {}), lines: lines.filter(([, id]) => id === a.id).map(([m]) => m) });
      }
    }
    for (const m of this.restoredAsks.values()) out.push(...m.values());
    this.asksFile.save(out);
  }

  private emit(key: string, body: ChatEventBody): void {
    if (body.type === 'turn-end') this.dropGrokHistory(key);
    if (!this.listeners.size && !this.opts.plugins) return;
    const e = { key, at: new Date().toISOString(), ...body } as Parameters<ChatListener>[0];
    for (const fn of this.listeners) {
      try { fn(e); } catch (err) { this.log(`event listener failed key=${key} ${(err as Error).message}`); }
    }
    this.opts.plugins?.dispatchChatEvent(e);
  }

  /** Emit a custom plugin-originated event onto the `/events` stream and event listeners. */
  emitCustomEvent(key: string, body: Record<string, unknown>): void {
    // Always under plugin:, so a plugin cannot forge a core event type (turn-end, progress, ...).
    const raw = typeof body.type === 'string' && body.type ? body.type : 'event';
    const type = raw.startsWith('plugin:') ? raw : `plugin:${raw}`;
    const e = { ...body, type, key, at: new Date().toISOString() } as Parameters<ChatListener>[0];
    for (const fn of this.listeners) {
      try { fn(e); } catch (err) { this.log(`event listener failed key=${key} ${(err as Error).message}`); }
    }
    this.opts.plugins?.dispatchChatEvent(e);
  }

  /** A permission request answered from a client on this machine (the owner). The first answer wins,
   *  from here or from the chat; a chat whose turn it was is told it was answered elsewhere. False when
   *  nothing with that id is waiting. `digest`: what the client showed the owner; then the id must be whole
   *  and the open request must have that digest, or nothing is answered. `plugin`: the answer is that plugin's
   *  (DaemonRuntime.answerPermission), and is told and logged as its own. */
  answerPermission(key: string, id: string, allow: boolean, o: { digest?: string; count?: number; plugin?: string } = {}): boolean { return this.takeAnswer(key, id, allow, o).ok; }

  /** answerPermission, with the reason when nothing was answered. `count`: how many identical requests the client said this
   *  yes covers; when it covers more by now, none is answered. A no is for all of them, however many. From that check to the answer of the joined ones
   *  (answerJoined) nothing waits, so none can join in between. */
  takeAnswer(key: string, id: string, allow: boolean, o: { digest?: string; count?: number; plugin?: string } = {}): AnswerTaken {
    const full = o.digest === undefined ? this.askId(key, id) : id, ask = this.asks.get(key)?.get(full ?? '');
    if (full === undefined || !ask || (o.digest !== undefined && ask.digest !== o.digest)) return { ok: false, reason: 'gone' };
    const count = this.covers(key, ask);
    if (allow && o.count !== undefined && count > o.count) {
      this.log(`permission not answered key=${key} id=${shortId(full)}: the answer was for ${o.count}, and ${count} identical requests wait`);
      return { ok: false, reason: 'count', count };
    }
    if (!this.brains.get(key)?.answerPermission(full, allow, !allow && o.plugin !== undefined ? { message: pluginDenyMessage(o.plugin) } : {})) return { ok: false, reason: 'gone' };
    const by = o.plugin === undefined ? 'app' : 'plugin';
    this.answered(key, full, allow, by, undefined, o.plugin);
    const i = this.running.get(key), line = this.lineTable(key).permAnswered(allow, by, o.plugin);
    // Between turns (or beside an app turn) the chat is told only of a request whose line it was given.
    // Never before that line, which may still be on its way.
    const out = this.shown.get(ask);
    const tell = i && i.surface !== 'app' ? () => this.reply(i, line) : out ? () => this.notify(key, line, undefined, { source: null }) : undefined;
    if (tell) void (out && !this.posted.has(ask) ? out.then(tell) : tell()).catch((e) => this.log(`permission note failed key=${key} ${(e as Error).message}`));
    return { ok: true };
  }

  /** One open request by its whole id, with its whole input, for a plugin in this process (DaemonRuntime.permission). */
  openPermission(key: string, id: string): OpenPermission | undefined {
    const ask = this.asks.get(key)?.get(id), whole = ask && this.askMeta.get(ask)?.whole;
    if (!ask || !this.brains.get(key)?.hasPendingPermission(id)) return undefined;
    // A copy: the levels read the request again when a table goes live (refuseNow).
    return { ...ask, count: this.covers(key, ask), ...(whole?.input !== undefined ? { input: structuredClone(whole.input) } : {}), ...(whole?.inputTooLarge ? { inputTooLarge: true as const } : {}) };
  }

  /** Is this plugin on for the chat now, as for its turn hooks? */
  pluginOn(key: string, plugin: string): boolean {
    const route = this.resolveRoute(key);
    return !!route && this.opts.plugins?.isOn(this.cfg, plugin, route.profile, route) === true;
  }

  /** What a request was asked under, to compare: the chat's profile, its role, folder and levels, and the session. */
  private askedUnder(key: string): string {
    const p = this.profileFor(key);
    return JSON.stringify([this.profileName(key), p?.role, p?.cwd, p && permissionPolicy(p), p?.late_yes, this.map.getActive(key)?.id]);
  }

  /** The chat's requests that ended unanswered and can still get a grant: not a day old, and asked under what holds now. */
  private lateAsks(key: string): LateAsk[] {
    const under = this.askedUnder(key), list = (this.unanswered.get(key) ?? []).filter((x) => x.under === under && Date.now() - x.at < LATE_MS);
    if (list.length) this.unanswered.set(key, list); else this.unanswered.delete(key);
    return list;
  }

  private keepLate(key: string, ask: WaitingPermission | undefined): void {
    const meta = ask && this.askMeta.get(ask);
    if (!ask?.digest || !meta) return;
    this.dropLate(key, ask.digest);
    this.unanswered.set(key, [...this.lateAsks(key), { digest: ask.digest, under: meta.under, at: Date.now(), tool: ask.tool, never: neverLate(ask.tool, meta.request?.input, this.profileFor(key)?.late_yes ?? []) }].slice(-LATE_MAX));
  }

  private dropLate(key: string, digest: string | undefined): void {
    const list = this.unanswered.get(key);
    if (list && digest) this.unanswered.set(key, list.filter((x) => x.digest !== digest));
  }

  /** Why a plugin's turn may not have this grant; undefined when it may. */
  private noGrant(key: string, { digest, tool }: { digest: string; tool: string }): string | undefined {
    // Only Claude Code says what background work is open (Brain.grantBlock), whose request could pass for this turn's.
    const backend = this.profileFor(key)?.backend;
    if (backend !== 'claude-code') return `${backend ?? 'this chat\'s CLI'} does not tell its background work, so a request cannot be tied to one turn`;
    const late = this.lateAsks(key).find((x) => x.digest === digest);
    if (!late) return 'no such request of this chat ended unanswered in the last 24 hours, or it was settled since';
    return late.tool !== tool ? `that request was for ${late.tool}, not ${tool}` : late.never;
  }

  /** The plugin whose grant covers this request of its turn, or none. The first request that matches uses it
   *  up, whatever is then decided. `era` moves with /stop, /new and a restart; `busy`: background
   *  work is open now, so the request may not be this turn's (`held`: as the turn began). */
  private takeGrant(g: TurnGrant, key: string, era: number, tool: string, digest: () => string | undefined, busy: boolean): string | undefined {
    if (g.used || g.tool !== tool || g.digest !== digest()) return undefined;
    g.used = true;
    // Asked again since it was given: the record may be gone (denied, another grant), or the chat's profile another.
    const gone = this.noGrant(key, g);
    this.dropLate(key, g.digest);
    // Typed into its turn, or about to be: the turn is somebody else's too from then on.
    const typed = this.intoTurnChain.has(key) || !!this.intoTurnTaken.get(key)?.length;
    const no = g.held ?? (busy ? 'background work is open in the session' : typed ? 'a message was typed into its turn' : this.closingDown || this.stopping || (this.era.get(key) ?? 0) !== era ? 'the turn was stopped'
      : gone ?? (!this.pluginOn(key, g.plugin) ? 'the plugin is off here' : undefined));
    if (no) this.log(`permission grant of plugin ${g.plugin} not used key=${key} tool=${tool}: ${no}`);
    return no ? undefined : g.plugin;
  }

  /**
   * Files the owner dropped in the desk app, copied into the chat's profile inbox, where a chat's own
   * files land: the agent reads them there, whatever its rules say about the folder they came from.
   * The send checks hold (no credential location, a real file), and a chat's size limit. `from`: the
   * file is a copy the app made (it can read where the person dropped it from; this daemon may not),
   * and the place it came from is checked too. Throws a MediaError whose message is safe to show; on a
   * throw no copy is left behind.
   */
  async attach(key: string, files: AttachFile[]): Promise<string[]> {
    const profile = this.profileName(key);
    if (!profile) throw new MediaError('not a routed chat');
    const { platform } = parseSessionKey(key);
    const where = { stateDir: this.opts.stateDir, privatePaths: this.cfg.defaults.private_paths };
    const checked = files.map(({ path, from }) => {
      if (from !== undefined) assertOrigin(from, where);
      const m = resolveMedia({ path }, platform, where);
      if (m.bytes > MAX_INBOUND) throw new MediaError(`too big: ${Math.round(m.bytes / 1e6)} MB, limit ${MAX_INBOUND >> 20} MB`);
      return m;
    });
    // Every file is opened, as the file that was checked, before any copy starts: a copy lands where
    // the agent can see it, and it must not be able to swap a later file for a link meanwhile (red-team).
    const fds: number[] = [];
    try { for (const m of checked) fds.push(openChecked(m)); }
    catch (e) { for (const fd of fds) closeSync(fd); throw e; }
    const saved: string[] = [];
    try {
      for (let i = 0; i < checked.length; i++) {
        // The stream owns the descriptor from here and closes it; destroy() covers a save that never read it.
        const src = createReadStream('', { fd: fds[i] });
        fds[i] = -1;
        let dest: string | undefined;
        try { dest = await saveInbound(this.cfg.profiles[profile].cwd, extname(checked[i].path), src); }
        finally { src.destroy(); }
        if (!dest) throw new MediaError(`too big: limit ${MAX_INBOUND >> 20} MB`);
        saved.push(dest);
      }
    } catch (e) {
      for (const f of saved) rmSync(f, { force: true });
      throw e;
    } finally {
      for (const fd of fds) if (fd >= 0) closeSync(fd);
    }
    this.log(`attach key=${key} files=${saved.length}`);
    return saved;
  }

  /** The kind of one message taken into a turn: its tag from birth, else what the daemon knows of its
   *  sender. `owner` only for a sender in turn_origin.owners (H1), never from a tag. */
  private originItem(i: Inbound): OriginItem {
    const at = new Date().toISOString();
    const tag = i.origin;
    // A tag never says owner: one that does was forged or read back, and counts as `turn` (L4).
    if (tag) return { kind: tag.kind === ('owner' as string) ? 'turn' : tag.kind, sender: String(tag.sender), chat: String(tag.chat), at };
    const chat = sessionKey(i);
    if (i.surface === 'app') return { kind: 'app', sender: 'owner (app)', chat, at };
    if (i.sender === 'profile') return { kind: 'profile', sender: i.senderName ?? 'profile', chat, at };
    // Made on this machine with no tag (a line of Angelia's own).
    if (i.sender === 'local' || i.sender === '') return { kind: 'turn', sender: i.senderName ?? 'local', chat, at };
    return { kind: listedOwner(this.cfg.turn_origin?.owners, i.platform, i.sender) ? 'owner' : 'member', sender: i.sender, chat, at };
  }

  /** The origin items of the posted lines a turn starts with: one for each source, one for Angelia's own
   *  lines (own_lines), none for its fixed ones. */
  private postedItems(name: string, notes: SentNote[]): Pick<OriginItem, 'kind' | 'sender' | 'own_lines'>[] {
    // Angelia's own fixed lines (a desk app command's receipt) carry no one's text: not an input.
    const shown = notes.filter((n) => this.peerLineShown(name, n.source) && !(n.source === 'angelia' && this.fixedNotes.has(n.text)));
    const from = new Map(shown.filter((n) => !n.ownLine).map((n) => [n.source, noteSource(n.source)]));
    return [...from.values(), ...(shown.some((n) => n.ownLine) ? [{ kind: 'turn' as const, sender: 'lines of Angelia\'s own posted into the chat', own_lines: true as const }] : [])];
  }

  /** Lines of Angelia's own built only from fixed words (fixedNote): not counted as an input. */
  private readonly fixedNotes = new Set<string>();
  private fixedNote(line: string): void {
    if (this.fixedNotes.size >= 200) this.fixedNotes.clear();
    this.fixedNotes.add(line);
  }

  /** `told`, for a line the caller vouches for (OriginItem.own_lines): Angelia's fixed words, and at most
   *  what this chat's own agent gave. Never text of another chat, a profile, a script, a notify recipient
   *  or an error. */
  private toldOwn(i: Inbound, line: string): Promise<void> { return this.told(i, line, true); }

  /** An input went into the running turn (and so into its session). */
  private addOrigin(key: string, x: OriginItem): void {
    this.origins.get(key)?.items.push(x);
    this.sessionLedger.note(key, x);
  }

  /** What the brain shows now of the running turn: typed into an idle session (pending ends), and
   *  whether a row nobody typed joined it since (an item, and the session is no longer clean). */
  private refreshOrigin(key: string): void {
    const rec = this.origins.get(key);
    if (!rec?.brain) return;
    const proof = rec.brain.turnProof?.();
    // A brain with no pane gets exactly this prompt, in a process that runs nothing else meanwhile.
    if (!proof) { rec.pending = false; return; }
    if (proof.typed && !proof.joined) rec.pending = false;
    if (proof.joined && !rec.joinedSeen) {
      rec.joinedSeen = true;
      this.addOrigin(key, { kind: 'turn', sender: `the CLI: ${proof.joined}`, chat: key, at: new Date().toISOString() });
    }
  }

  /** GET /turn-origin: the turn running now in the chat, with every message taken into it, the
   *  questions (`angelia ask`) being answered from a copy of its session meanwhile, and whether its
   *  session is clean. */
  turnOrigin(key: string): TurnOrigin {
    this.refreshOrigin(key);
    const rec = this.origins.get(key);
    const asks = this.questioner.inFlight(key);
    const st = this.sessionLedger.state(key, this.map.getActive(key));
    const session = { session_clean: st.clean, ...(st.reason ? { session_reason: st.reason } : {}) };
    if (!rec) {
      if (!asks.length) return { running: false, ...session };
      // A question answered with no turn running: running, so a helper there gets no grant.
      return { running: true, turn: `ask:${asks[0].id}`, started: asks[0].at, backend: this.profileFor(key)?.backend ?? 'claude-code', pending: false, items: asks.map(({ id: _id, ...x }) => x), ...session };
    }
    return { running: true, turn: rec.turn, started: rec.started, backend: rec.backend, pending: rec.pending, items: [...rec.items, ...asks.map(({ id: _id, ...x }) => x)], ...session };
  }

  /** Is `secret` the turn secret of the CLI process running this chat's turn (or its live one)? */
  private secretOk(key: string, secret: string): boolean {
    const b = this.origins.get(key)?.brain ?? this.brains.get(key);
    const mine = b?.alive ? this.turnSecrets.get(b) : undefined;
    if (!mine || !secret) return false;
    const x = Buffer.from(mine), y = Buffer.from(secret);
    return x.length === y.length && timingSafeEqual(x, y);
  }

  /** Why the chat's profile is not one a grant can be given in (H2, H3), or undefined. Every route of
   *  the profile is a DM with a listed owner, the profile is isolated and shares no folder with
   *  another, and it runs sandboxed with the owner's token closed to it (opts.originGuard). */
  private originProfileNo(key: string): string | undefined {
    const route = this.resolveRoute(key);
    if (!route) return 'not a routed chat';
    const name = route.profile, p = this.cfg.profiles[name];
    if (!p) return 'not a routed chat';
    const owners = this.cfg.turn_origin?.owners ?? [];
    const need = 'a grant needs a profile of its own whose every route is a DM with someone in turn_origin.owners';
    for (const r of this.cfg.routes) {
      if (r.profile !== name) continue;
      const chat = String(r.chat);
      if (chat.includes('*') || isGroupChat(r.platform, chat)) return `profile ${name} also serves ${r.platform}:${chat}, which is not a DM: ${need}`;
      if (!listedOwner(owners, r.platform, chat)) return `profile ${name} also serves a DM with ${r.platform}:${chat}, who is not in turn_origin.owners: ${need}`;
    }
    if (!p.isolated) return `profile ${name} is not isolated: other profiles share its co-working folder and may message it; set isolated: true`;
    // The folder overlap, from what is launched and with links resolved (M2, L4).
    const shared = originOverlapRefusal(this.cfg, name);
    if (shared) return shared;
    if (!this.opts.originGuard) return 'this daemon cannot check the profile\'s sandbox, so no grant';
    return this.opts.originGuard(this.cfg, name);
  }

  /** Why the chat gives no grant now, or undefined. `secret`: the caller's ANGELIA_TURN_SECRET. */
  private grantNo(key: string, o: TurnOrigin, secret: string): string | undefined {
    if (!this.secretOk(key, secret)) return 'the turn secret is not that of the CLI process running this chat (ANGELIA_TURN_SECRET): only the chat\'s live agent asks, and a new session or a restarted CLI has a new one';
    const b = this.origins.get(key)?.brain ?? this.brains.get(key);
    const tasks = b?.alive && b.openTaskCount ? b.openTaskCount() : undefined;
    return grantRefusal(o, { owners: (this.cfg.turn_origin?.owners.length ?? 0) > 0, openTasks: tasks }) ?? this.originProfileNo(key);
  }

  /** POST /notify: a send-only WhatsApp message the chat's agent asks for. It waits in the chat for the
   *  yes of the one person whose turn asked (noticeAsker), then goes out (noticeAnswered). Nothing is
   *  asked of WhatsApp here: whether a number is on it, or the bot in a group, is found after the yes. */
  async requestNotice(key: string, req: NoticeRequest): Promise<{ id: string }> {
    const name = this.profileName(key), p = this.profileFor(key);
    if (!name || !p?.notify?.enabled) throw new NoticeError(403, `profile ${name ?? '(none)'} does not have notify.enabled`);
    const requester = this.noticeAsker(key, 'a notification');
    const targets: Target[] = parseTargets(req.targets, req.names, p.notify.groups, p.notify.max_recipients);
    return this.openNotice(key, name, requester, targets, req.text);
  }

  /** The one way a notify request starts, the agent's (requestNotice) and a swipe-reply's (relayAsk):
   *  the target checks, the preview in the chat, and the wait for `requester`'s yes. */
  private async openNotice(key: string, profile: string, requester: string, targets: Target[], raw: string, relay?: Notice['relay']): Promise<{ id: string }> {
    // A chat some route takes is no target: its agent would read the text as a person's, and another profile's chat is not this one's to write to.
    const routed = targets.find((t) => this.noticeRouted(t.jid));
    if (routed) throw new NoticeError(400, `${routed.key} is a chat Angelia routes; notify writes only to chats no route takes`, 'routed');
    const text = noticeText(raw);
    if (!text.trim()) throw new NoticeError(400, 'the text is empty', 'empty');
    if (text.length > NOTICE_TEXT_MAX) throw new NoticeError(400, `the text is over ${NOTICE_TEXT_MAX} characters`, 'long', text.length - NOTICE_TEXT_MAX);
    // The preview is one message, so what the requester reads is the whole of what goes out.
    const chat = this.chatOf(key), limit = (LIMITS as Record<string, number>)[chat.platform] ?? 4000;
    const form = this.answerForm(key);
    const over = this.lineTable(key).preview({ id: 'x'.repeat(8), targets, text }, this.notices.approveMs, form).length - limit;
    if (over > 0) throw new NoticeError(400, `the text is too long for its preview to fit one message here: shorten it by ${over} characters`, 'long', over);
    const waits = this.notices.waitingIn(key);
    if (waits) throw new NoticeError(429, waitingError(waits), 'waiting');
    const n = this.notices.open({ chat: key, profile, requester, targets, text, ...(relay ? { relay } : {}) });
    await this.postPreview(n, this.lineTable(key).preview(n, this.notices.approveMs, form));
    this.log(`notify ${n.id} waiting key=${mask(key)} requester=${mask(requester)} targets=${targets.length}`);
    return { id: n.id };
  }

  /** The preview of an open request goes to its chat, and from then on it can be answered. */
  private async postPreview(n: Notice, line: string): Promise<void> {
    const chat = this.chatOf(n.chat);
    let made: Sent[];
    // As written, the way the text itself goes: no phone in it turned into a lid or a tag.
    try { made = await this.outbound.post(chat, line, false, false, undefined, true, false, true, true); } catch (e) {
      // Nobody saw it, so nobody can answer it.
      this.notices.cancel(n, 'failed');
      throw e;
    }
    // Answerable from here: a word typed before the preview was there is not for it. The platform's
    // time is in whole seconds, so the preview counts as there from the end of its second.
    const stamp = made.find((m) => m.at !== undefined)?.at;
    this.notices.shown(n, stamp !== undefined ? stamp + 999 : Date.now(), made.flatMap((m) => (m.id ? [m.id] : [])));
    // The table's values are anyone's text, and no business of the chat's agent.
    if (n.table) return;
    // A swipe-reply's text is a person's the agent never read: that preview is no line of its own.
    this.keepSent(n.chat, line, undefined, 'angelia', undefined, !n.relay);
  }

  /** How the chat's requests are answered. mention: required: a `yes <id>` that does not tag the bot never gets past the gate, so the preview says so. */
  private answerForm(key: string): AnswerForm {
    return !this.chatOf(key).isGroup ? 'dm' : (this.resolveRoute(key)?.mention ?? 'required') === 'required' ? 'tag' : 'group';
  }

  /** POST /profile/new: a new profile with a WhatsApp group of its own, asked for by the chat's agent. It waits
   *  in the chat for the yes of the one owner whose turn asked, as a notify request does; then newProfiles makes it. */
  async requestProfile(key: string, req: NewProfileRequest): Promise<{ id: string }> {
    // The setting first: a profile without it learns nothing else.
    this.mayCreate(key);
    const requester = this.noticeAsker(key, 'a new profile'), name = newProfileName(req.name), purpose = newProfilePurpose(req.purpose);
    const profile = this.newProfileCheck(key, name, requester);
    const waits = this.notices.waitingIn(key);
    if (waits) throw new NoticeError(429, waitingError(waits), 'waiting');
    const n = this.notices.open({ chat: key, profile: this.profileName(key)!, requester, targets: [], text: purpose ?? '', make: { name, ...(purpose ? { purpose } : {}) } });
    await this.postPreview(n, this.lineTable(key).newProfilePreview({ id: n.id, name, profile, purpose }, this.notices.approveMs, this.answerForm(key)));
    this.log(`new profile ${n.id} waiting key=${mask(key)} requester=${mask(requester)} profile=${profile}`);
    return { id: n.id };
  }

  /** May this chat's profile ask for a new one at all? By its settings and its platform; throws why not. */
  private mayCreate(key: string): void {
    const name = this.profileName(key), p = this.profileFor(key);
    if (!name || !p?.new_profiles?.enabled || !this.opts.newProfile) throw new NewProfileError(403, `profile ${name ?? '(none)'} does not have new_profiles.enabled`, 'off');
    if (p.role === 'customer') throw new NewProfileError(403, `profile ${name} is a customer profile: it may not create profiles`, 'customer');
    if (p.isolated) throw new NewProfileError(403, `profile ${name} is isolated: it may not create profiles`, 'isolated');
    if (parseSessionKey(key).platform !== 'whatsapp') throw new NewProfileError(400, 'a Telegram bot cannot create a group. Ask in a WhatsApp chat, or make the group by hand: set up the profile, run angelia profile connect <profile> telegram, then add the bot to the group', 'telegram');
  }

  /** Everything a new profile needs, before the preview and again after the yes; the new profile's name. Throws a NewProfileError. */
  private newProfileCheck(key: string, name: string, requester: string): string {
    this.mayCreate(key);
    const profile = this.opts.newProfile!.check(name);
    if (!idsOn(this.cfg.onboard?.owners, 'whatsapp').some((o) => this.waIs(o, requester))) throw new NewProfileError(403, 'only an owner in onboard.owners may ask for a new profile', 'owner');
    this.newProfileUp();
    if (!this.newProfiles.hasLeftover(name, requester)) this.newProfileRoom();
    return profile;
  }
  private newProfileUp(): void {
    const wa = this.senders.whatsapp;
    if (!wa?.createGroup || wa.connected === false) throw new NewProfileError(503, 'WhatsApp is not connected now', 'offline');
  }
  private newProfileRoom(): void {
    const cap = this.cfg.defaults.new_profiles.daily_cap;
    if (this.newProfiles.book.today() >= cap) throw new NewProfileError(429, `the daily limit of ${cap} new groups is reached (defaults.new_profiles.daily_cap)`, 'cap');
  }

  /** GET /notify: the newest `limit` ledger rows. */
  noticeRows(limit: number): LedgerRow[] { return this.notices.list(limit); }

  /** POST /reload: `angelia reload` (table-reload.ts). `key`: the asking agent's chat; none for a terminal. */
  requestReload(key?: string): Promise<ReloadAnswer> {
    const name = key === undefined ? undefined : this.profileName(key), p = name === undefined ? undefined : this.cfg.profiles[name];
    if (p?.role === 'customer' || p?.isolated) return Promise.reject(new NoticeError(403, `profile ${name} is ${p.role === 'customer' ? 'a customer profile' : 'isolated'}: it may not ask for a table change`));
    return this.tableReload.request(key);
  }

  /** The counter in this chat's API token now (api/server.ts, sessionToken). */
  tokenEpoch(key: string): number { return this.epochs?.of(key) ?? 0; }

  /** The one person whose turn asks for a notify, by the rules askers() in jobs-edit.ts holds a job
   *  edit to: a turn runs, every message in it is a person's in this chat, the CLI showed it typed, no
   *  background task is open. One sender only, so the yes has one owner. */
  private noticeAsker(key: string, what: string): string {
    const no = (why: string) => new NoticeError(403, `${why}; ${what} is asked for only in a turn of this chat whose every message is from one person in it`);
    const items = personTurn(this.turnOrigin(key), key, () => this.openTasks(key));
    if (typeof items === 'string') throw no(items);
    const k = parseSessionKey(key), same = this.samePerson(k.platform);
    const who = [...new Set(items.map((x) => x.sender))].filter((x, j, all) => !all.slice(0, j).some((y) => same?.(x, y)));
    if (who.length !== 1) throw no(`this turn holds messages from ${who.length} senders`);
    // Telegram's stand-ins (an anonymous admin, a post as the channel) are many people under one id: no one owns the yes.
    if (k.platform === 'telegram' && TELEGRAM_STAND_INS.includes(who[0])) throw no('the sender is Telegram\'s stand-in for an anonymous admin or a channel');
    return who[0];
  }

  /** What this message is to a notify request of its chat: an answer to the one waiting (the
   *  requester's own), a stop of the sends under way (`no <id>` from the requester or an owner), a
   *  bare word that came too soon (`line`), or nothing (undefined: it goes on as before). */
  private noticeAnswer(i: Inbound, key: string, route: Route): { n: Notice; allow: boolean; bare: boolean } | { stop: Notice } | { line: string } | { pass: string } | { ignored: true } | undefined {
    const id = parsePermissionReply(i.text);
    const same = this.samePerson(i.platform);
    const isRequester = (n: Notice) => i.sender === n.requester || !!same?.(i.sender, n.requester);
    if (id && !id.allow) {
      const s = this.notices.sendingIn(key, id.id.toLowerCase());
      if (s && (isRequester(s) || isOwner(i, route))) return { stop: s };
    }
    const w = this.notices.waitingIn(key);
    if (!w || w.shownAt === undefined) return undefined;
    // Someone else's yes or no naming it: not theirs to answer, and not a turn for the agent either.
    if (id && id.id.toLowerCase() === w.id && !isRequester(w)) {
      this.log(`notify ${w.id} answer ignored key=${mask(key)} sender=${mask(i.sender)} reason=not-requester`);
      return { ignored: true };
    }
    const bare = id || i.media.length ? null : parseBareAnswer(i.text, i.botMentions);
    const allow = id?.allow ?? bare;
    if (allow === null || allow === undefined) return undefined;
    const replyTo = i.reply?.ours ? i.reply.id : undefined;
    const named = (replyTo !== undefined && w.lineIds.has(replyTo)) || id !== null;
    // As for a permission request (bareAnswer): a word that replies to or quotes another message is said to
    // that one. Notify's own follow-up lines about this request leave it the bare word it was.
    if (!named && (i.reply || i.quoted !== undefined) && !(replyTo !== undefined && w.followIds.has(replyTo))) return undefined;
    // A bare word while a permission request also waits here is that request's to take, as before.
    if (!named && (this.waitingPermissions().some((x) => x.key === key) || i.isGroup)) return undefined;
    if (!isRequester(w)) return undefined;
    if (!named && w.table) {
      // Never a bare word, however long the list was there: an agent chose when it came (table-reload.ts).
      this.log(`table request ${w.id} bare word not taken key=${mask(key)}`);
      return { pass: this.lineTable(key).tableNamed(w.id) };
    }
    if (!named) {
      // As a permission request's bare word (bareAnswer): not right after another request ended with no
      // answer, and only when the preview was in the chat a while before the word, by the platform's
      // time for it. A word typed before, delivered late, or meant for the agent's question is not taken.
      const minMs = this.opts.bareAnswerMinMs ?? BARE_ANSWER_MIN_MS;
      if (w.spokenAfter) {
        this.log(`notify ${w.id} bare word not taken key=${mask(key)} reason=lines-after-the-preview`);
        return { pass: this.lineTable(key).spokenAfter(w.id, w) };
      }
      if (this.justClosed(key)) {
        this.log(`notify ${w.id} bare word not taken key=${mask(key)} reason=a-request-just-ended`);
        return { line: this.lineTable(key).afterClose(w.id, w) };
      }
      if (i.at === undefined) {
        // Answering again the same way would not help: say what does.
        this.log(`notify ${w.id} bare word not taken key=${mask(key)} reason=message-has-no-time`);
        return { line: this.lineTable(key).noTime(w.id, w) };
      }
      if (Math.min(i.at, Date.now()) - w.shownAt < minMs) {
        this.log(`notify ${w.id} bare word not taken key=${mask(key)} reason=preview-just-posted`);
        return { line: this.lineTable(key).readFirst(w) };
      }
    }
    const n = this.notices.answer(key, { sender: w.requester, isGroup: i.isGroup, replyTo, id: id?.id.toLowerCase(), bare: !named, same });
    return n ? { n, allow, bare: !named } : undefined;
  }

  private async noticeHandled(i: Inbound, key: string, r: Exclude<NonNullable<ReturnType<Orchestrator['noticeAnswer']>>, { pass: string }>): Promise<void> {
    if ('ignored' in r) return;
    if ('line' in r) return this.noticeReply(i, r.line);
    if ('stop' in r) {
      this.notices.stop(key, r.stop.id);
      this.log(`notify ${r.stop.id} stopped key=${mask(key)} sender=${mask(i.sender)}`);
      return this.noticeTold(this.chatOf(key), this.lineTable(key).stopped(r.stop), true).catch((e: Error) => this.log(`notify ${r.stop.id} line failed key=${mask(key)}: ${e.message}`));
    }
    this.noticeAnswered(key, r.n, r.allow, r.bare, i.senderJid);
  }

  /** The requester answered: no cancels; yes says what it was taken for, sends to each target in turn,
   *  then the report. Not awaited: the sends keep the gap between them, minutes for a long list. */
  private noticeAnswered(key: string, n: Notice, allow: boolean, bare: boolean, jid?: string): void {
    const chat = this.chatOf(key);
    const L = this.lineTable(key);
    const tell = (line: string, own = !n.relay) => this.noticeTold(chat, line, own).catch((e: Error) => this.log(`notify ${n.id} line failed key=${mask(key)}: ${e.message}`));
    if (n.table) {
      const route = matchRoute(this.cfg, parseSessionKey(key));
      const owner = n.table.byAgent ? this.instanceOwner(key, n.requester) : !!route && isOwner({ sender: n.requester, isGroup: chat.isGroup }, route);
      void this.tableReload.answered(n, allow, owner).catch((e: Error) => this.log(`table request ${n.id} failed key=${mask(key)}: ${e.message}`));
      return;
    }
    if (!allow) { this.notices.cancel(n); void tell(L.cancel(n, bare)); return; }
    if (n.make) {
      this.notices.accepted(n);
      void tell(L.newProfileTaken(n.id, bare));
      void this.newProfiles.start({ id: n.id, at: this.now(), chat: key, profile: n.profile, requester: n.requester, ...n.make, ...(jid ? { jid } : {}), step: 'yes' });
      return;
    }
    // The yes, the gap and the sends before it take time: the table and the window as they are at the send.
    const still = (t: Target) => {
      if (!this.noticeOn(key, n.profile)) throw new Unreachable('notify is off for this chat');
      if (n.relay && !this.notices.windowOf(t.jid.split('@')[0], key)) throw new Unreachable('the reply window is over');
    };
    const send = async (t: Target) => {
      const { sent, jid } = await this.noticeSendTo(t, n.text, () => still(t));
      const st = sentStatus(sent);
      // A number reached, asked for from a WhatsApp chat: its replies come back to this chat (relayIn).
      if (st !== 'failed' && !t.group && parseSessionKey(key).platform === 'whatsapp') {
        this.notices.openWindow({ recipient: jid.split('@')[0], chat: key, profile: n.profile, requester: n.requester, ...(t.name ? { name: t.name } : {}), id: n.id }, sent?.id);
      }
      return st;
    };
    void tell(L.taken(n, bare));
    void this.notices.dispatch(n, send, (l) => this.log(l))
      .then((r) => tell(L.report(n, r), !n.relay && r.every((x) => !x.error || L.knownReason(x.error))))
      .catch((e: Error) => { this.log(`notify ${n.id} dispatch failed key=${mask(key)}: ${e.message}`); void tell(L.dispatchFailed(n, e.message), false); });
  }

  /** One notify send: the instance's WhatsApp rate limit first, then WhatsApp is asked where the target
   *  is, and the text goes as written. `still` throws when it may not go any more. `jid`: where it went. */
  private async noticeSendTo(t: Target, text: string, still: () => void): Promise<{ sent: Sent | void; jid: string }> {
    const wa = this.senders.whatsapp;
    if (!wa) throw new Error('WhatsApp is not connected');
    let timer: NodeJS.Timeout | undefined;
    // One send at a time for the whole instance (NoticeBook.dispatch): a hung one must not hold the rest.
    // The instance's outgoing limit (max_out_per_min) holds for these too; the wait for a slot is not part of the timeout.
    await this.rateFor('whatsapp').acquire(true);
    still();
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('timed out')), NOTICE_SEND_MS); });
    try {
      // Only now is WhatsApp asked whether it can reach the target, one at a time, after the yes.
      const to = wa.noticeTarget ? await Promise.race([wa.noticeTarget(t.jid), late]) : { jid: t.jid };
      if ('no' in to) throw new Unreachable(to.no);
      // The number may be WhatsApp's own id for a chat a route took since the request.
      if (this.noticeRouted(to.jid)) throw new Unreachable('a chat Angelia routes');
      still();
      return { sent: await Promise.race([wa.send(to.jid, text, undefined, { confirm: true, asWritten: true }), late]), jid: to.jid };
    } finally { clearTimeout(timer); }
  }

  /** A WhatsApp DM from a notify recipient whose reply window is open: false when it has none (it goes
   *  on as an unmatched chat). Otherwise it is taken here, whatever the text says: relayed into the chat
   *  of the request: the window its quote names, or, for a message that quotes nothing of ours, the one chat
   *  with an open window. A quote of a message sent for a chat whose window is not open is shown nowhere
   *  (false: the unmatched way). A quote of something not known (an id the window no longer keeps, a ledger
   *  that moved on), and two or more chats with no quote: no chat is guessed, each is told, once an hour,
   *  without the text. */
  private relayIn(i: Inbound, key: string): boolean {
    const mine = this.notices.openWindows().filter((w) => this.relayOpen(w) && this.waIs(w.recipient, i.sender));
    if (!mine.length) return false;
    const quoted = i.reply?.id, names = (x: ReplyWindow) => quoted !== undefined && x.msgIds.includes(quoted);
    let w = mine.find(names);
    if (!w) {
      const over = this.notices.allWindows().find((x) => names(x) && this.waIs(x.recipient, i.sender));
      if (over) { this.log(`notify ${over.id} relay=quoted-window-over key=${mask(key)} to=${mask(over.chat)}`); return false; }
      // Only a reply to their own message is surely no notification of ours: it counts as no quote.
      if ((!i.reply || i.reply.own) && new Set(mine.map((x) => x.chat)).size === 1) w = mine[0];
    }
    const media = i.media.length > 0 || !!i.mediaNotFetched, text = noticeText(i.text);
    if (!media && !text.trim()) return true;
    if (!w) {
      this.log(`notify relay=ambiguous key=${mask(key)} windows=${mine.length}`);
      if (this.notices.tellUnclear(mine[0].recipient)) for (const x of new Map(mine.map((m) => [m.chat, m])).values()) if (this.relayRoom(x, key)) this.relayLine(x, key, this.lineTable(x.chat).relayUnclear(x));
      return true;
    }
    const L = this.lineTable(w.chat);
    const allowed = this.notices.relayAllowed(w.recipient);
    if (allowed !== 'ok') {
      this.log(`notify ${w.id} relay=over-hour key=${mask(key)} to=${mask(w.chat)}`);
      if (allowed === 'first-over' && this.relayRoom(w, key)) this.relayLine(w, key, L.relayOverHour(w, this.cfg.defaults.notify.relay_per_hour));
      return true;
    }
    if (!this.relayRoom(w, key)) return true;
    // Nothing is downloaded for a chat no route knows (adapters): the kind is named, the file (and its caption) is not passed on.
    if (media) { this.relayLine(w, key, L.relayMedia(w, i.mediaKind ?? 'document', !!text.trim())); return true; }
    // The whole line in one WhatsApp message: a second part would not start with the relay mark, and a
    // reply to it with no note would hand the recipient's text to the agent (take).
    let line: string, n = Math.min(text.length, NOTICE_TEXT_MAX);
    for (;;) {
      line = L.relayed(w, text.slice(0, n), text.length - n);
      if (line.length <= LIMITS.whatsapp || n === 0) break;
      n = Math.max(0, n - (line.length - LIMITS.whatsapp));
      if (n > 0 && /[\uD800-\uDBFF]/.test(text[n - 1])) n -= 1;
    }
    this.relayLine(w, key, line);
    return true;
  }

  /** Room for one more relayed line in this chat this hour (relay_per_chat_hour); the first refusal is told there. */
  private relayRoom(w: ReplyWindow, key: string): boolean {
    const room = this.notices.relayAllowedIn(w.chat);
    if (room === 'ok') return true;
    this.log(`notify ${w.id} relay=chat-over-hour key=${mask(key)} to=${mask(w.chat)}`);
    if (room === 'first-over') this.relayLine(w, key, this.lineTable(w.chat).relayChatOverHour(this.cfg.defaults.notify.relay_per_chat_hour));
    return false;
  }

  /** Post a line of the relay, after the ones before it for the same chat: one slow chat holds up no other. */
  private relayLine(w: ReplyWindow, key: string, line: string): void {
    this.log(`notify ${w.id} relay key=${mask(key)} to=${mask(w.chat)}`);
    const run = (this.relayChains.get(w.chat) ?? Promise.resolve()).then(() => this.relayPost(w, line)).catch((e: Error) => this.log(`notify ${w.id} relay line failed key=${mask(w.chat)}: ${e.message}`))
      .finally(() => { if (this.relayChains.get(w.chat) === run) this.relayChains.delete(w.chat); });
    this.relayChains.set(w.chat, run);
  }

  /** A WhatsApp sender is this phone (digits): by phone or by lid, both ways (a DM may come by either). */
  private waIs(phone: string, sender: string): boolean {
    return phone === sender || this.senders.whatsapp?.lidFor?.(phone) === sender || this.samePerson('whatsapp')(phone, sender);
  }

  /** The sender is one of `owners` (default onboard.owners); on WhatsApp by phone or by lid (waIs). */
  private isOwner(i: Inbound, owners: readonly (string | number)[] = idsOn(this.cfg.onboard?.owners, i.platform)): boolean {
    return owners.some((o) => i.platform === 'whatsapp' ? this.waIs(String(o), i.sender) : String(o) === i.sender);
  }

  /** The chat still has a route to this profile, and the profile still has notify.enabled. */
  private noticeOn(key: string, profile: string): boolean { return this.profileName(key) === profile && !!this.profileFor(key)?.notify?.enabled; }
  /** A window is usable while its chat has a route whose profile, the one it has now, has notify.enabled. */
  private relayOpen(w: ReplyWindow): boolean { return !!this.profileFor(w.chat)?.notify?.enabled; }

  /** A relayed line: posted as written and not as notify's own (so a waiting preview's bare word is not
   *  taken after it: spoke), and kept as `relay <digits>` with its ids, for a reply to it and for
   *  `angelia export` only. Never told (told/noticeTold): no agent ever reads it (session/notes.ts isRelay). */
  private async relayPost(w: ReplyWindow, line: string): Promise<void> {
    // It may have waited behind others: the table and the window as they are now.
    if (!this.relayOpen(w) || !this.notices.windowOf(w.recipient, w.chat)) { this.log(`notify ${w.id} relay line dropped key=${mask(w.chat)} reason=window-over`); return; }
    const keep = (made: Sent[]) => this.notes.add(w.chat, this.map.getActive(w.chat)?.id ?? null, line, relaySource(w.recipient), new Date(this.now()), { seen: true, relay: w.recipient, ids: made.flatMap((m) => (m.id ? [m.id] : [])) });
    let made: Sent[];
    // A post cut after some parts went out: those parts are kept too, so a reply to one is known.
    try { made = await this.outbound.post(this.chatOf(w.chat), line, false, false, undefined, false, false, true, false); }
    catch (e) { const part = (e as { sentMade?: Sent[] }).sentMade ?? []; if (part.length) keep(part); throw e; }
    keep(made);
  }

  /** Relayed lines go from posted-lines.json a week after their window closed, and all of them while
   *  reply_hours is 0. At start, and on the daemon's timer (expireHeld). */
  private dropOldRelays(): void {
    const ms = this.cfg.defaults.notify.reply_hours * HOUR_MS, now = this.now();
    const gone = this.notes.dropRelays((key, recipient, at) => ms > 0 && now < Math.max(at + ms, this.notices.lastWindow(recipient, key)?.until ?? 0) + RELAY_KEEP_MS);
    if (gone) this.log(`notify: ${gone} old relayed line(s) removed`);
  }

  /** A swipe-reply to a recipient's relayed line: is it the ask for an answer to them? Only from the
   *  person whose request opened the window (by phone or lid), typed now, not to the bot by a tag, and
   *  not a command nor an answer that names an open request. Anything else is a message like any other. */
  private relayAsks(i: Inbound, key: string, digits: string): ReplyWindow | undefined {
    const w = this.notices.lastWindow(digits, key);
    if (!w || !i.sender || !w.requester || i.surface === 'app' || i.heldAt !== undefined || i.botMentions?.length) return undefined;
    if (!this.samePerson(i.platform)(i.sender, w.requester) || /^\s*\//.test(i.text)) return undefined;
    const id = parsePermissionReply(i.text)?.id.toLowerCase();
    if (id && (this.notices.waitingIn(key)?.id === id || this.notices.sendingIn(key, id) || this.askId(key, id) !== undefined)) return undefined;
    return w;
  }

  /** The requester's swipe-reply to a relayed line: a notify request for that one recipient, held for
   *  their yes to its preview as the agent's requests are (openNotice). No turn, and nothing is sent here. */
  private async relayAsk(i: Inbound, key: string, w: ReplyWindow): Promise<void> {
    const L = this.lineTable(key);
    const tell = (line: string) => this.noticeTold(i, line).catch((e: Error) => this.log(`notify relay line failed key=${mask(key)}: ${e.message}`));
    const no = (why: string, line: string) => { this.log(`notify ${w.id} relay answer refused key=${mask(key)} reason=${why}`); return tell(line); };
    // A message delivered twice (a restart, a reconnect) makes one request at most.
    if (i.id !== undefined && this.notices.askedBy(key, i.id)) { this.log(`notify ${w.id} relay answer ignored key=${mask(key)} reason=delivered-again`); return; }
    if (!this.relayOpen(w) || !this.notices.windowOf(w.recipient, key)) return no('window-over', L.relayClosed(w));
    if (i.media.length || i.mediaNotFetched || i.mediaFailed) return no('media', L.relayMediaRefused());
    try {
      const target: Target = { key: `whatsapp:${w.recipient}`, jid: `${w.recipient}@s.whatsapp.net`, group: false, ...(w.name ? { name: w.name } : {}) };
      // The chat's profile now, not the one the window was opened under: its caps are the ones that count.
      await this.openNotice(key, this.profileName(key)!, i.sender, [target], i.text.trim(), i.id !== undefined ? { msg: i.id } : {});
    } catch (e) {
      const why = e instanceof NoticeError ? e.why : undefined;
      if (why === 'waiting') {
        this.log(`notify ${w.id} relay answer refused key=${mask(key)} reason=${why}`);
        return this.noticeReply(i, L.relayWaiting(), true).catch((err: Error) => this.log(`notify relay line failed key=${mask(key)}: ${err.message}`));
      }
      if (why === 'cap') return no(why, L.relayOverCap(w));
      if (why === 'long') return no(why, L.relayTooLong(w, (e as NoticeError).over));
      if (why === 'routed') return no(why, L.relayRouted(w));
      if (why === 'empty') return no(why, L.relayEmpty());
      return no((e as Error).message, L.relayFailed(w, (e as Error).message));
    }
  }

  /** On start: a dispatch the last run did not finish, and a request it dropped unanswered, is told in its chat, once. */
  private reportCutNotices(whenUp: (key: string, go: () => void) => void): void {
    let gone: LedgerRow[] = [];
    try { gone = this.notices.dropped(); } catch (e) { this.log(`notify: ledger not read for dropped requests: ${(e as Error).message}`); }
    for (const r of gone) {
      if (!this.profileName(r.chat)) { this.notices.markDropped(r); continue; }
      whenUp(r.chat, () => void this.noticeTold(this.chatOf(r.chat), this.lineTable(r.chat).dropped(r), true)
        .then(() => this.notices.markDropped(r))
        .catch((e: Error) => this.log(`notify ${r.id} dropped line failed key=${mask(r.chat)}: ${e.message}`)));
    }
    let cut;
    try { cut = this.notices.interrupted(); } catch (e) { this.log(`notify: ledger not read for cut dispatches: ${(e as Error).message}`); return; }
    for (const x of cut) {
      if (!this.profileName(x.chat)) { this.notices.markInterrupted(x); continue; }
      whenUp(x.chat, () => void this.noticeTold(this.chatOf(x.chat), this.lineTable(x.chat).interrupted(x), true)
        .then(() => this.notices.markInterrupted(x))
        .catch((e: Error) => this.log(`notify ${x.id} cut line failed key=${mask(x.chat)}: ${e.message}`)));
    }
  }

  /** Whether two sender ids are one person on this platform, called on the adapter itself (its method reads its own lid map). */
  private samePerson(platform: string): (a: string, b: string) => boolean {
    return (a, b) => a === b || !!this.senders[platform]?.samePerson?.(a, b);
  }

  /** A line other than notify's own went to a chat whose request is in the chat: from now on a bare word there is not its answer. */
  private noticeSpoken(key: string): void {
    // From open(), not from the preview: a line sent while the preview is still on its way follows it too.
    const w = this.notices.waitingIn(key);
    if (w) w.spokenAfter = true;
  }
  /** A chat's lines: its route's profile's language, else defaults.language, else English. */
  /** Who answered, for the decision log: a customer's chat is not in the Claude app. */
  private byText(key: string, by: AnsweredBy, plugin?: string): string { const text = byText(by, plugin), p = this.profileFor(key); return p && !inClaudeApp(p) ? withoutApp(text) : text; }
  private lineTable(key: string): LineTable { return linesOf(this.cfg, this.resolveRoute(key)?.profile); }
  /** Notify's own lines: marked by the caller, so they never count as a line after the preview. */
  private noticeTold(i: Inbound, text: string, own = false): Promise<void> { return this.outbound.told(i, text, true, undefined, own); }
  /** A line about the request that waits (why a word was not taken, that it waits): kept as its follow-up. */
  private async noticeReply(i: Inbound, text: string, told = false): Promise<void> {
    const w = this.notices.waitingIn(sessionKey(i));
    // As soon as it is out: it can be replied to while the chat's kept answers still go out after it.
    const keep = (m: Sent) => { if (m.id) w?.followIds.add(m.id); };
    if (told) await this.outbound.told(i, text, true, keep, true);
    else await this.outbound.post(i, text, false, false, undefined, false, false, false, true, undefined, keep);
  }

  /** Is this WhatsApp chat one a route takes, by its number or (a DM routed by it) its lid? */
  private noticeRouted(jid: string): boolean {
    if (this.resolveRoute(`whatsapp:${jid}`)) return true;
    const lid = jid.endsWith('@s.whatsapp.net') ? this.senders.whatsapp?.lidFor?.(jid.split('@')[0]) : undefined;
    return !!lid && !!this.resolveRoute(`whatsapp:${lid}@lid`);
  }

  /** The background tasks a chat's CLI reports open, for a job edit; undefined when it cannot tell
   *  (agy: background commands it does not count, so fail closed). A CLI with no background work
   *  (codex, pi, grok) reads 0. grantNo keeps the strict reading. */
  openTasks(key: string): number | undefined {
    const b = this.origins.get(key)?.brain ?? this.brains.get(key);
    return jobEditOpenTasks(b);
  }

  /** POST /turn-origin/grant: a one-use grant bound to the running turn (one live per turn), or why not. */
  turnGrant(key: string, secret = ''): Grant | { refused: string } {
    const o = this.turnOrigin(key);
    const no = this.grantNo(key, o, secret);
    if (no || !o.running) return { refused: no ?? 'no turn is running in this chat' };
    return this.grants.give(key, o.turn);
  }

  /** POST /turn-origin/check: the grant is used up; valid only while its turn runs and all still holds. */
  turnGrantCheck(key: string, grant: string, secret = ''): { valid: true; turn: string } | { valid: false; reason: string } {
    const g = this.grants.take(key, grant);
    if (!g) return { valid: false, reason: 'no such grant for this chat (used, expired, replaced, or never given)' };
    const o = this.turnOrigin(key);
    if (!o.running || o.turn !== g.turn) return { valid: false, reason: 'the turn the grant was given in is over' };
    const no = this.grantNo(key, o, secret);
    if (no) return { valid: false, reason: no };
    return { valid: true, turn: g.turn };
  }

  /** A prompt from this machine (`angelia turn`, a job). `fromAgent`: the chat's own agent asked, with
   *  its own token. That one is labelled as such and never runs as a CLI command: an agent a member
   *  talked into it must not reach /model or /logout, which only an owner may send. */
  /** `media`: files already in the profile's inbox (`attach`), given to the agent as a chat's are. */
  /** `byOwner`: the owner's own token said `source: owner` (a person at a client, not a script or a job): a person wrote. */
  /** `source`: the owner's token's `source` label (`job <name>` for a job), for GET /turn-origin only. */
  /** The profile's levels for one request. With a job's `grants`, an `ask` a grant covers is approved;
   *  `alone` (a job's own session, which has nobody to ask) refuses any other `ask`. */
  private gateDecision(p: Profile, req: ToolRequest | undefined, grants?: string[], alone = false): Decision {
    const d = decide(permissionPolicy(p), req, { cwd: p.cwd });
    if (d.level !== 'ask') return d;
    if (grants?.length) {
      const g = decide({ default: 'refuse', refuse: [], ask: [], approve: grants }, req, { cwd: p.cwd });
      if (g.level === 'approve') return g;
    }
    return alone ? { level: 'refuse', rule: NOT_GRANTED } : d;
  }

  /**
   * A job's turn in a new session of its profile (`session: new`, ADR 0021), beside the chat's own:
   * print mode, built as a chat's brain is (plugin patches and launch guards included), its requests
   * decided with the job's grants and nobody to ask, stopped after `ms`. Its environment names
   * `job:<chat>`, which no route takes, so it reaches no chat through the API (no `angelia jobs add`
   * in an owner's name while the owner types in the chat): its answer is what reaches the chat, as the
   * job's line. One run per job at a time; the daemon's stop ends it, and the chat is told.
   */
  private jobSession(key: string, name: string, i: Inbound, grants: string[], source: string, ms: number): void {
    const id = `${key} ${source}`;
    if (this.closingDown) { this.log(`shutdown: job session not started key=${key} ${source}`); return; }
    if (this.jobSessions.has(id)) { this.log(`job session skipped key=${key} ${source}: the last run still runs`); return; }
    let b: Brain | undefined, why: ScheduledWhy | undefined;
    const stop = (w: ScheduledWhy) => { why ??= w; void b?.stop(); };
    const say = (text: string) => this.notify(key, text, undefined, { source }).catch((e) => this.log(`job session line failed key=${key} ${source}: ${(e as Error).message}`));
    const done = (async () => {
      const timer = setTimeout(() => stop({ kind: 'timeout', seconds: Math.round(ms / 1000) }), ms);
      try {
        const p = this.cfg.profiles[name];
        const plugin = this.opts.plugins?.platformLaunchGuard(key, name, this.cfg);
        const refused = this.opts.launchGuard?.(name, true) ?? [];
        // The detail stays in the log, as for a chat's launch: it can carry a home path or a pid.
        if (plugin || refused.length) { this.log(`job session launch refused key=${key} ${source}: ${plugin ?? refused.join('; ')}`); throw new ScheduledError({ kind: 'notStarted' }); }
        if (!this.binFor(p)) throw new ScheduledError({ kind: 'notInstalled', bin: profileBin(p) });
        const at = new Date().toISOString();
        const row: SessionRow = { id: randomUUID(), created_at: at, last_used_at: at, turns: 0, started: false, label: source };
        b = this.makeBrain(key, name, row, await this.prepareBrain(key, name, row), { key: `job:${key}` });
        if (why) throw new ScheduledError(why);
        this.log(`job session started key=${key} ${source}`);
        b.start();
        let result: Extract<BrainEvent, { kind: 'result' }> | undefined, denied = 0;
        const told = new Set<string>();
        for await (const e of b.turn(agentText(i, false))) {
          if (e.kind === 'result') { result = e; continue; }
          if (e.kind !== 'permission') continue;
          const d = this.gateDecision(this.levelsNow(key, name, p), e.request, grants, true), allow = d.level === 'approve';
          b.answerPermission(e.id, allow, allow ? undefined : { message: AUTO_DENY_MESSAGE });
          this.log(`job session permission ${allow ? 'approved' : 'refused'} key=${key} ${source} tool=${e.tool} by=${d.rule ?? `default ${d.level}`}`);
          if (d.rule === NOT_GRANTED && !told.has(e.tool)) { told.add(e.tool); await say(this.lineTable(key).scheduledRefused(source, e.tool)); }
          if (!allow && ++denied > AUTO_DENY_MAX) stop({ kind: 'refused', max: AUTO_DENY_MAX });
        }
        if (why) throw new ScheduledError(why);
        if (!result || result.isError) throw result?.reason ? new Error(result.reason) : new ScheduledError({ kind: 'noAnswer' });
        const text = result.text.trim();
        if (isSilent(text)) this.log(`silent key=${key} ${source}${silentNote(text)}`);
        else if (text) await say(text);
      } catch (e) {
        const reason = e instanceof ScheduledError ? e.why : (e as Error).message.split('\n')[0].slice(0, 200);
        this.log(`job session failed key=${key} ${source}: ${(e as Error).message}`);
        await say(this.lineTable(key).scheduledFailed(source, reason));
      } finally {
        clearTimeout(timer);
        await b?.stop();
        this.jobSessions.delete(id);
        void this.compileHeld(name);
      }
    })();
    this.jobSessions.set(id, { stop, done, name });
  }

  /** `jobTurn`: what a job's timer adds to its turn, from the owner's token only (POST /turn): its grants,
   *  and `session: 'new'` to run it in a session of its own (jobSession), with `timeoutMs`. */
  async injectTurn(key: string, text: string, fromAgent = false, fromKey?: string, label = 'scheduled', surface?: 'app', turnId?: string, media: string[] = [], madeHere = false, byOwner = false, source?: string, jobTurn?: { grants?: string[]; session?: 'new'; timeoutMs?: number }, pl: { midturn?: boolean; answerTo?: { key: string; line?: string }; via?: { plugin: string; owner: boolean }; grant?: { digest: string; tool: string; plugin: string } } = {}): Promise<TurnFate> {
    // The plugin says the owner said yes; a turn an agent or another profile asked for is not the owner's.
    const no = pl.grant && (fromAgent || fromKey ? 'not for a turn an agent or another profile asked for (fromAgent, fromKey)' : this.noGrant(key, pl.grant));
    if (no) throw new Error(`grant: ${no}; no turn was started`);
    // A grant is for one turn of its own, never one the text would be typed into.
    const midturn = pl.midturn === true && !pl.grant;
    // Photos still gathering came first: they take their place in the queue before this turn.
    this.bursts.cut(key);
    const k = parseSessionKey(key);
    const app = surface === 'app' && !fromAgent && !fromKey;
    // The owner, in the desk app or at a terminal: a person wrote, so agents may message this chat again.
    if (!fromAgent && !fromKey && (app || byOwner)) this.personWrote(key);
    const senderName = fromKey ? `profile ${this.profileName(fromKey) ?? '?'} (${fromKey})` : fromAgent ? 'this chat\'s agent' : app ? 'the owner, in the desk app' : label;
    const i: Inbound = { ...k, sender: fromKey ? 'profile' : 'local', senderName, text: cleanText(text), isGroup: isGroupChat(k.platform, k.chat), mentioned: true, media, ...(app ? { surface: 'app' as const } : {}), ...(turnId ? { turnId } : {}), ...(pl.via ? { via: pl.via } : {}), ...(pl.answerTo ? { answerTo: pl.answerTo } : {}) };
    // Its kind from who called, never from its text: the API's token and fields decided these.
    // An agent's own job (`by: agent`) comes with the owner's token and a job body (jobTurn) and is
    // fromAgent: it is still recorded as the job it is; askers() refuses a job origin all the same.
    const job = (!fromAgent || jobTurn) && !fromKey && source?.startsWith('job ') ? source.slice(4) : undefined;
    i.origin = fromKey ? { kind: 'profile', sender: `profile ${this.profileName(fromKey) ?? '?'}`, chat: fromKey }
      : app ? { kind: 'app', sender: 'owner (app)', chat: key }
      : job ? { kind: 'job', sender: job, chat: key }
      : { kind: 'turn', sender: fromAgent ? OWN_AGENT : label, chat: key };
    const route = this.resolveRoute(key);
    if (!route) { this.dropped(key, 'reason=unrouted from=plugin-or-api'); return 'dropped'; }
    if (jobTurn?.session === 'new') { this.jobSession(key, route.profile, i, jobTurn.grants ?? [], source ?? label, jobTurn.timeoutMs ?? 600_000); return 'ran'; }
    // Grants only in a session of the job's own (ADR 0021): the chat's session may hold text a member,
    // a peer or another job put there, which a whole-turn grant would act on.
    if (jobTurn?.grants?.length) this.log(`job turn in the chat's session key=${key}: its tools are not granted there (session: new grants them)`);
    // The same cap a chat's own messages have: an agent or a job looping `angelia turn` must not
    // line up model turns without end. The API checks queueFull first and answers 429.
    if (this.queueFull(key)) { this.dropped(key, `reason=queue-full from=${fromKey ? 'peer' : fromAgent ? 'agent' : label}`); return 'dropped'; }
    // Behind the chat's messages that wait to go into its running turn: those came first. Held in the
    // queue's count while it waits, so the cap, /stop and /new see it as a queued turn; shutdown drops it.
    const bare = !fromAgent && isAgentCommand(i);
    // `started`: the queue ran it. A /stop, /new or restart that takes it back first makes it 'dropped' (L3).
    let started = false;
    const run = () => this.queue.enqueue(key, () => { started = true; return this.turn(i, key, route.profile, { bare, ...(madeHere ? { sent: '' } : {}), ...(pl.grant ? { grant: { ...pl.grant } } : {}) }); });
    // `midturn` (a plugin's DaemonRuntime.turn): typed into the chat's running turn as a chat message
    // is (intoTurn), under the same checks; when it cannot go in, queued as below. Never cuts the turn.
    if (midturn && !this.stopping && !this.closingDown) {
      this.midturnTurns.add(i);
      const profile = this.profileFor(key) ?? this.cfg.profiles[route.profile];
      const pt: { run: () => Promise<void>; fate?: TurnFate } = { run };
      const into = this.intoTurn(i, key, route.profile, profile, bare, pt);
      if (into) { await Promise.resolve(into).catch((e) => this.log(`injected turn failed key=${key}: ${(e as Error).message}`)); return pt.fate ?? (started ? 'ran' : 'dropped'); }
    }
    const waiting = this.intoTurnChain.get(key);
    if (waiting) {
      const held = this.queue.hold(key);
      try { await waiting; } finally { held.release(); }
      if (held.dropped) { this.dropped(key, `reason=stopped-while-waiting from=${fromKey ? 'peer' : fromAgent ? 'agent' : label}`); return 'dropped'; }
      if (this.closingDown) { this.log(`shutdown: an injected turn waiting behind the chat's messages dropped key=${key}`); return 'dropped'; }
    }
    // Nobody awaits this for an API caller (it was told "queued" already): a failure ends here, logged.
    await run()
      .catch((e) => this.log(`injected turn failed key=${key}: ${(e as Error).message}`));
    return started ? 'ran' : 'dropped';
  }

  /**
   * `angelia ask`: a question answered in a read-only copy of the chat's session, beside whatever the
   * chat is doing, and returned to the asker (src/brain/ask.ts). Not queued: a question must not
   * wait behind a long turn, and the copy changes nothing the turn could trip on. At most ASK_MAX at
   * once per chat and ASK_TOTAL in all. The chat hears one line only in a DM with one of the
   * instance's owners; anywhere else (a group, a DM with someone else) the question stays in the
   * log, so one profile's topic does not reach other people. `signal`: the asker went away.
   */
  async ask(key: string, text: string, fromKey?: string, signal?: AbortSignal): Promise<string> {
    return this.questioner.ask(key, text, fromKey, signal);
  }

  /** At start: what questions a stopped daemon was answering left behind is removed (Questions.recover). */
  recoverAsks(): void { this.questioner.recover(); }

  /**
   * May the agent of chat `from` ask chat `to` a question (`answer_from`) or give it a task
   * (`accept_from`)? Undefined: yes; else why not, for the asker. Checked before the hourly count, so
   * a refusal costs the pair nothing.
   */
  peerAllowed(kind: 'ask' | 'turn', from: string, to: string): string | undefined {
    const a = this.profileName(from), b = this.profileName(to);
    if (!a || !b) return 'not a routed chat';
    const list = kind === 'ask' ? this.cfg.profiles[b].answer_from : this.cfg.profiles[b].accept_from;
    if (list.includes('*') || list.includes(a)) return undefined;
    this.log(`${kind} refused key=${this.chatKey(to) ?? to} from=${from} reason=not-in-${kind === 'ask' ? 'answer_from' : 'accept_from'}`);
    return kind === 'ask'
      ? `profile ${b} does not answer questions from ${a}; its owner can add it to answer_from`
      : `profile ${b} does not take tasks from ${a}; ask it a question with angelia ask, or its owner can add ${a} to accept_from`;
  }

  /** The session key of the chat `key` reaches: its thread only when the route names that thread.
   *  Undefined when no route takes it. */
  private chatKey(key: string): string | undefined {
    const k = parseSessionKey(key);
    const route = matchRoute(this.cfg, k);
    return route ? sessionKey({ platform: k.platform, chat: k.chat, ...(route.thread !== undefined ? { thread: k.thread } : {}) }) : undefined;
  }

  /** The chat is full: a message from the sender of the last waiting turn goes into that turn (its text
   *  on a new line, its files after that turn's), not dropped. Only a plain message into a plain turn
   *  from the same person: never a CLI command, never one of another sender (the envelope names one). */
  private mergeWaiting(i: Inbound, key: string, bare: boolean): boolean {
    // The daemon stops: the message goes the drop path, not into a turn the stop then discards. A quote
    // or reply would be lost in a merge, so such a message is not merged.
    if (bare || this.stopping || i.quoted !== undefined || i.reply !== undefined) return false;
    const last = this.queue.waitingTags(key).at(-1) as Partial<AdoptWaiting> | undefined;
    const w = last?.inbound;
    if (!w || last.bare || w.sender !== i.sender || w.surface !== i.surface || w.origin !== i.origin || w.heldAt !== undefined) return false;
    // Bounded: no more files than a burst, no more text than MERGE_TEXT_MAX; past that the drop path.
    if (w.media.length + i.media.length > BURST_MAX_FILES || w.text.length + i.text.length > MERGE_TEXT_MAX) return false;
    w.text = [w.text.trim(), i.text.trim()].filter(Boolean).join('\n');
    w.media = [...w.media, ...i.media];
    if (i.mentioned) w.mentioned = true;
    this.log(`merged key=${key} reason=queue-full files=${i.media.length}`);
    return true;
  }

  /** True when the chat already has QUEUE_MAX turns running and waiting. */
  queueFull(key: string): boolean {
    return this.queue.queued(key) >= QUEUE_MAX;
  }

  /**
   * `/angelia-handoff` from a terminal (`angelia handoff`, owner only). In a profile's own folder the
   * terminal's Claude Code session becomes the chat's active one; anywhere else the chat starts a fresh
   * session whose first turn is the brief. A turn running in the chat goes on in the background.
   */
  async handoff(r: HandoffRequest): Promise<HandoffResult> {
    const t = handoffTarget(this.cfg, r.cwd);
    const key = pickChat(t, r.chat);
    const targetBackend = chatBackend(this.cfg, t.profile, key);
    const mode = handoffMode(this.cfg, t, key);
    const summary = r.summary.split(/\s+/).join(' ').trim().replace(/[.\s]+$/, '');
    if (!summary) throw new HandoffError('a one-line summary is needed');
    if (mode === 'session') {
      if (!r.session) throw new HandoffError('no session id: run it inside Claude Code, or pass --session <id>');
      if (this.map.getActive(key)?.id === r.session) throw new HandoffError(`this session is already the active one in ${key}`);
    } else if (!r.brief?.trim()) throw new HandoffError(t.via === 'folder'
      ? `chat ${key} runs ${targetBackend ?? 'another CLI'} instead of Claude Code, so the session does not move: a brief is needed after the summary line`
      : `this folder is not profile ${t.profile}'s own, so the session does not move: a brief is needed after the summary line`);
    const moved = await this.clearForHandoff(key);
    // A session taken over from a terminal is never clean (L1), as /resume.
    if (mode === 'session') { this.sessionLedger.resumed(key); this.map.adopt(key, r.session!, summary, 'claude-code'); }
    else this.map.startNew(key, summary, targetBackend);
    const n = moved ? this.map.position(key, moved) : 0;
    const said = [
      mode === 'session' ? `From the terminal: ${summary}. Continuing here.` : `From the terminal, ${r.project ?? r.cwd}: ${summary}.`,
      ...(moved ? [`A running turn went to the background${n ? `; /resume ${n} shows it` : ''}.`] : []),
    ].join(' ');
    this.log(`handoff key=${key} profile=${t.profile} mode=${mode}${moved ? ` background=${moved.slice(0, 8)}` : ''}`);
    await this.notify(key, said);
    if (mode === 'brief') void this.injectTurn(key, briefTurn(r.project ?? r.cwd, r.brief!), false, undefined, 'terminal handoff', undefined, undefined, [], true)
      .catch((e) => this.log(`handoff brief failed key=${key} ${(e as Error).message}`));
    return { key, profile: t.profile, mode, said };
  }

  /** Free the chat for a handoff. Idle: its session ends, as on /resume. Mid-turn: the pane goes on in
   *  the background, and its session id comes back. A CLI that cannot go on alone refuses the handoff. */
  private async clearForHandoff(key: string): Promise<string | undefined> {
    // The chat moves to another session: a brief set for this one does not go with it.
    this.briefs.delete(key);
    if (this.queue.queued(key) === 0) { await this.dropBrain(key); return undefined; }
    // A turn in the background asks its permissions in the chat; one the owner typed in the app must not.
    if (this.running.get(key)?.surface === 'app') throw new HandoffError(`${key} is answering a turn typed in the desk app. Wait for the answer, or stop it there, then try again.`);
    const b = this.brains.get(key);
    const row = this.map.getActive(key);
    if (!b?.alive || !b.release || !b.backgroundTurn || !row) {
      throw new HandoffError(`${key} is in the middle of a turn, and its agent cannot go on in the background. Wait for the answer, or /stop it there, then try again.`);
    }
    this.cutPrepared(key);
    this.era.set(key, (this.era.get(key) ?? 0) + 1); // the turn being read ends quietly: its chat moved on
    this.handoffEra.set(key, this.era.get(key)!);
    this.brains.delete(key);
    await b.release();
    this.toBackground(key, row.id, b, b.turnSentAt ?? Date.now());
    return row.id;
  }

  private toBackground(key: string, id: string, b: Brain, since: number): void {
    this.background.set(id, { key, brain: b, profile: this.startedFor(key) });
    this.map.setBackground(key, id, new Date(since));
    void this.watchBackground(id);
  }

  /** Read a background turn until it is over: a permission dialog is told to the chat once (it waits
   *  for an answer, with no time limit), and the end of the turn ends the pane. */
  private async watchBackground(id: string): Promise<void> {
    const e = this.background.get(id);
    if (!e?.brain.backgroundTurn) return;
    let result: Extract<BrainEvent, { kind: 'result' }> | undefined;
    try {
      for await (const ev of e.brain.backgroundTurn()) {
        if (ev.kind === 'result') result = ev;
        else if (ev.kind === 'permission') {
          this.log(`background permission key=${e.key} session=${id.slice(0, 8)} tool=${ev.tool}`);
          // Read off the screen, where a command can draw anything: nothing of it is quoted, and the chat is not asked.
          await this.notify(e.key, this.lineTable(e.key).bgPermission(shortId(id)), undefined, { ownLine: true })
            .catch((err) => this.log(`background note failed key=${e.key} ${(err as Error).message}`));
        }
      }
    } catch (err) { this.log(`background watch failed key=${e.key} ${(err as Error).message}`); }
    if (this.background.get(id) !== e || result?.reason === 'released') return; // taken back by /resume
    this.background.delete(id);
    this.map.setBackground(e.key, id, null);
    this.log(`background turn over key=${e.key} session=${id.slice(0, 8)}${result?.isError ? ` reason=${result.reason}` : ''}`);
    await this.end(e.key, e.brain);
    void this.compileHeld(e.profile ?? '');
  }

  /** At startup: take back the background turns a restart cut off from their reader. A pane that is
   *  gone just loses its mark; the session stays in /resume. */
  async restoreBackground(): Promise<void> {
    for (const { key, row } of this.map.background()) {
      if (this.map.crossed(key, row)) { this.map.setBackground(key, row.id, null); continue; } // the pane sweep ends it
      const name = this.profileName(key);
      const since = Date.parse(row.background_since ?? '');
      const prepared = name ? await this.prepareBrain(key, name, row) : undefined;
      const b = name ? this.makeBrain(key, name, row, prepared) : undefined;
      if (b?.adopt && !Number.isNaN(since) && (await b.adopt(since).catch(() => false))) {
        this.log(`background restored key=${key} session=${row.id.slice(0, 8)}`);
        this.toBackground(key, row.id, b, since);
      } else this.map.setBackground(key, row.id, null);
    }
  }

  /** Post into the chat behind a session key (`angelia send`, a cron launcher). `fromKey`: another
   *  profile's agent posted it; the line starts with that profile's name. `o.mentions`: the text is an
   *  agent's or a script's (`angelia send`), not one of Angelia's own lines, so it may tag (SendOptions). */
  /** A plugin's `answerTo` (BeforeTurnResult): the final answer goes to that chat. Only a routed chat of
   *  the same profile, never this one. False when not moved (not set, not allowed, the send failed). */
  private async answerElsewhere(key: string, name: string, profile: Profile, to: BeforeTurnResult['answerTo'], text: string): Promise<'moved' | 'refused' | 'send-failed'> {
    if (!to) return 'refused';
    const target = this.resolveRoute(to.key);
    if (to.key === key || !target || target.profile !== name) { this.log(`answerTo refused key=${key} to=${to.key}: not a routed chat of this profile`); return 'refused'; }
    // Sent as the agent's answer is (media tags, @tags), to the target chat.
    const k = parseSessionKey(to.key);
    const there: Inbound = { ...k, sender: 'local', text: '', isGroup: isGroupChat(k.platform, k.chat), mentioned: true, media: [] };
    try { await this.replyFromAgent(there, text, effectiveProfile(this.cfg.profiles[name] ?? profile, target)); }
    catch (e) { this.log(`answerTo send failed key=${key} to=${to.key}: ${(e as Error).message}; the answer comes here`); return 'send-failed'; }
    this.log(`answer moved key=${key} to=${to.key}`);
    return 'moved';
  }

  /** `o.ownLine`: set by the daemon's own code alone (OriginItem.own_lines, toldOwn). */
  async notify(key: string, text: string, fromKey?: string, o: SendOptions & { source?: string | null; byChat?: boolean; ownLine?: boolean; onSent?: (s: Sent, last: boolean) => void } = {}): Promise<void> {
    await this.postLine(key, text, fromKey, o);
  }

  /** notify, giving back the messages made: the chat's own agent's line (`angelia send`), with the
   *  platform's ids and how far each got; nothing for any other line. */
  async postLine(key: string, text: string, fromKey?: string, o: SendOptions & { source?: string | null; byChat?: boolean; ownLine?: boolean; onSent?: (s: Sent, last: boolean) => void } = {}): Promise<Sent[]> {
    const k = parseSessionKey(key);
    // The agent's own post: its chat's token, no label of a job or script (`source` null).
    const own = !!o.byChat && !fromKey && o.source === null;
    if (own) this.agentPosted(key);
    const said = fromKey ? `[from ${this.profileName(fromKey) ?? fromKey}] ${text}` : text;
    if (await this.opts.plugins?.onNotify(key, said, { fromKey, source: o.source, byChat: o.byChat, mentions: o.mentions }, this.cfg)) {
      // A plugin platform took the line: the agent's own send is still kept for export, with no ids
      // and no ack (the plugin says nothing of either).
      this.keepSent(key, said, fromKey, o.source, own ? { own: true, statuses: {} } : undefined, o.ownLine);
      if (own) this.keepPost(key, text);
      return [];
    }
    const i: Inbound = { ...k, sender: '', text: '', isGroup: isGroupChat(k.platform, k.chat), mentioned: false, media: [] };
    // The agent's own line waits for the platform's ack and is kept, with its ids, for export (B051).
    if (own) { const sent = await this.outbound.postOwn(i, said); this.keepPost(key, text); return sent; }
    await this.outbound.post(i, said, false, !!o.mentions, undefined, false, false, false, false, undefined, o.onSent);
    this.keepSent(key, said, fromKey, o.source, undefined, o.ownLine);
    return [];
  }

  /** The chat's own agent posted to it (its token): a woken turn then needs no waiting line (wokenLine). */
  private agentPosted(key: string): void {
    const chat = this.chatKey(key) ?? key;
    this.agentPostedAt.set(chat, Date.now());
    // idle_new_hours: the session was in use.
    this.idleBook(() => this.map.touch(chat));
  }

  /** The agent's own post, once sent, belongs in a later brief (session/recent.ts). During a turn of the
   *  chat it waits for the turn's end, so the brief stays oldest first: the message, then the post. */
  private keepPost(key: string, text: string): void {
    if (!this.cfg.defaults.session_brief || !text.trim()) return;
    const chat = this.chatKey(key) ?? key;
    if (this.running.has(chat)) { const l = this.postsDuringTurn.get(chat) ?? []; l.push(text); this.postsDuringTurn.set(chat, l); return; }
    this.idleBook(() => this.recent.add(chat, [{ role: 'agent', text }]));
  }

  /** The posts kept back during the chat's turn (keepPost), after its message and answer. */
  private flushPosts(key: string): void {
    const chat = this.chatKey(key) ?? key;
    const l = this.postsDuringTurn.get(chat);
    if (!l) return;
    this.postsDuringTurn.delete(chat);
    this.recent.add(chat, l.map((text) => ({ role: 'agent' as const, text })));
  }

  /** idle_new_hours bookkeeping (a write of sessions.json or recent.json): a failure is logged, never thrown. */
  private idleBook(f: () => void): void {
    try { f(); } catch (e) { this.log(`idle bookkeeping failed: ${(e as Error).message}`); }
  }

  /** What the chat saw, kept for its agent's next turn and for `angelia export` (session/notes.ts).
   *  `source`: who posted it (a peer is always `profile <name>`, Angelia's own lines `angelia`);
   *  `null` when the chat's own agent posted it, which it already knows. */
  private keepSent(key: string, text: string, fromKey?: string, source?: string | null, own?: OwnSend, ownLine = false): void {
    // The agent's own send: kept for export and delivery checks, already seen (it knows what it sent).
    if (own) {
      this.notes.add(key, this.map.getActive(key)?.id ?? null, text, 'agent send', new Date(), { seen: true, statuses: own.statuses, lost: own.lost });
      // A receipt that came while the parts were still going out found no line yet: apply it now.
      const sender = this.senders[parseSessionKey(key).platform];
      for (const id of Object.keys(own.statuses)) {
        const st = sender?.statusOf?.(id);
        if (st) this.notes.setStatus(id, st, key);
      }
      return;
    }
    if (source === null) return;
    const label = fromKey ? `profile ${this.profileName(fromKey) ?? fromKey}` : source ?? 'angelia';
    this.notes.add(key, this.map.getActive(key)?.id ?? null, text, label, new Date(), ownLine && label === 'angelia' ? { ownLine: true } : {});
  }

  /** May profile `name`'s agent read a posted line from `source`? A peer's (`profile <p>`) only when
   *  `name` lists `p` in accept_from; every other source, yes. */
  private peerLineShown(name: string, source: string): boolean {
    const m = /^profile (.+)$/.exec(source);
    if (!m) return true;
    const list = this.cfg.profiles[name]?.accept_from ?? [];
    return list.includes('*') || list.includes(m[1]);
  }

  /** A person wrote in chat `key`: every pair it is in starts counting again (peer_in_a_row). */
  private personWrote(key: string): void {
    if (!this.peerRow.size) return;
    const chat = this.chatKey(key) ?? key;
    for (const pair of this.peerRow.keys()) if (pair.split('\n').includes(chat)) this.peerRow.delete(pair);
  }

  private resolveRoute(key: string): ResolvedRoute | undefined {
    return matchRoute(this.cfg, parseSessionKey(key)) ?? this.opts.plugins?.resolvePlatform(key, this.cfg)?.route;
  }

  private profileName(key: string): string | undefined {
    return this.resolveRoute(key)?.profile;
  }

  /**
   * May the agent of chat `from` message chat `to`? Profiles talk to each other unless one of them is
   * isolated. At most PEER_PER_HOUR messages an hour from one chat to another, so two agents that keep
   * answering each other stop by themselves. Undefined: yes; otherwise the reason, for the asking agent.
   */
  reach(from: string, to: string, now = Date.now()): string | undefined {
    const a = this.profileName(from), b = this.profileName(to);
    if (!a || !b) return 'not a routed chat';
    if (this.cfg.profiles[a].isolated) return `profile ${a} is isolated: it cannot message other profiles`;
    if (this.cfg.profiles[b].isolated) return `profile ${b} is isolated: other profiles cannot message it`;
    // The chats the keys reach: a made-up thread on a chat-wide route must not get its own count.
    const k = `${this.chatKey(from) ?? from}>${this.chatKey(to) ?? to}`;
    const recent = (this.peerSends.get(k) ?? []).filter((t) => t > now - 3600_000);
    if (recent.length >= PEER_PER_HOUR) { this.log(`peer message refused from=${from} to=${to} reason=hourly-limit`); return `${PEER_PER_HOUR} messages to ${b} in the last hour; wait`; }
    // Two agents that answer each other: at most peer_in_a_row turns of the conversation between their
    // chats (a message the other way from the last), until a person writes in one of them or it is quiet
    // for PEER_ROW_QUIET_MS. One way only (a job reporting to another profile) is no loop and never counts.
    // The hourly count alone lets a loop run 30 rounds an hour.
    const max = this.cfg.defaults.peer_in_a_row, fromChat = this.chatKey(from) ?? from, pair = peerPair(fromChat, this.chatKey(to) ?? to);
    const old = this.peerRow.get(pair);
    const row = old && now - old.at < PEER_ROW_QUIET_MS ? old : { n: 0, told: false, last: '', at: now };
    if (max > 0 && row.n >= max && row.last !== fromChat) {
      this.log(`peer message refused from=${from} to=${to} reason=in-a-row (${row.n})`);
      if (!row.told) {
        row.told = true;
        this.peerRow.set(pair, row);
        // Plain words, and no name of the other profile: a group must not learn another chat's topics.
        void this.notify(fromChat, peerRowLine(max)).catch((e) => this.log(`peer limit line failed key=${fromChat} ${(e as Error).message}`));
      }
      return `${max} messages back and forth between your chat and ${b} with no person writing in either; wait until someone writes in one of them`;
    }
    // The notice stays given while the same side goes on one way: only a new exchange may earn a new one.
    this.peerRow.set(pair, { n: row.last === fromChat ? row.n : row.n + 1, told: row.last === fromChat ? row.told : false, last: fromChat, at: now });
    recent.push(now);
    this.peerSends.set(k, recent);
    this.log(`peer message from=${from} (${a}) to=${to} (${b})`);
    return undefined;
  }

  /**
   * Attach a file to the chat behind a session key: `angelia send-media`, a cron launcher, or a
   * `MEDIA:` tag. The path is checked here, once, for every caller. Unless the owner's token asked
   * (`byOwner`), the request is the agent's, and is held to its profile's deny rules as well.
   * `source`: as notify's; `null`, the default, for the agent's own file, which it knows it sent.
   */
  async sendMediaTo(key: string, req: MediaRequest, byOwner = false, source: string | null = null, byChat = false): Promise<Sent> {
    const own = byChat && !byOwner && source === null;
    if (own) this.agentPosted(key);
    const sent = await this.outbound.sendMediaTo(key, req, byOwner, source, own);
    if (own) this.keepPost(key, `[file ${basename(req.fileName ?? req.path)}]${req.caption?.trim() ? ` ${req.caption.trim()}` : ''}`);
    return sent;
  }

  /** A platform reported on a message this daemon sent (WhatsApp's acks and receipts): an agent's own
   *  send moves on in the kept lines (export). Any chat: a receipt may name the chat by another id. */
  deliveryStatus(id: string, status: DeliveryStatus): void {
    if (this.notes.setStatus(id, status)) this.log(`agent send status id=${id} status=${status}`);
  }

  /** Profile behind a session key, if the chat or a virtual platform routes it. */
  profileFor(key: string): Profile | undefined {
    const route = this.resolveRoute(key);
    return route ? effectiveProfile(this.cfg.profiles[route.profile], route) : undefined;
  }

  private rateFor(p: Platform): RateLimiter { return this.outbound.rateFor(p); }
  private reply(i: Inbound, text: string, held = false, mentions = false, plain = false): Promise<void> { return this.outbound.reply(i, text, held, mentions, plain); }
  private told(i: Inbound, text: string, ownLine = false): Promise<void> { return this.outbound.told(i, text, false, undefined, ownLine); }
  private post(i: Inbound, text: string, held = false, mentions = false, ask?: string, plain = false): Promise<Sent[]> { return this.outbound.post(i, text, held, mentions, ask, plain, false, false, false, ask !== undefined ? this.lineTable(sessionKey(i)).buttons() : undefined); }
  flushOwedOn(p: Platform, o: { up?: () => boolean; gapMs?: number; fresh?: boolean } = {}): Promise<number> { return this.outbound.flushOwedOn(p, o); }
  owedDue(p: Platform): number { return this.outbound.owedDue(p); }
  private keepOwed(key: string, text: string): void { this.outbound.keepOwed(key, text); }
  owedCount(p?: Platform): number { return this.outbound.owedCount(p); }
  lateSentCount(p: Platform): number { return this.outbound.lateSentCount(p); }

  /**
   * A direct chat with one of the owners on this platform, where Angelia can tell the owner about the
   * instance itself (a platform that is down): a route of a DM whose chat is an owner (the route's own
   * or onboard's), else a DM with a session whose route names that chat an owner. Never a group.
   */
  ownerChat(p: Platform): string | undefined {
    const instance = idsOn(this.cfg.onboard?.owners, p);
    const bare = (chat: string) => chat.replace(/@.*$/, '');
    const pick = (idsOf: (r: Route) => string[]): string | undefined => {
      for (const r of this.cfg.routes) {
        const chat = String(r.chat);
        if (r.platform === p && r.thread === undefined && !isGroupChat(p, chat) && idsOf(r).includes(bare(chat))) return sessionKey({ platform: p, chat });
      }
      return this.map.keys().find((key) => {
        const k = parseSessionKey(key);
        if (k.platform !== p || k.thread || isGroupChat(k.platform, k.chat)) return false;
        const route = matchRoute(this.cfg, k);
        return !!route && idsOf(route).includes(bare(k.chat));
      });
    };
    // Instance owners first (onboard.owners), matching watchdog.ts, then a route's owner.
    return (instance.length ? pick(() => instance) : undefined) ?? pick((r) => r.owners.map(String));
  }

  private replyFromAgent(i: Inbound, text: string, profile: Profile, held = false, plain = false): Promise<void> {
    // A live table may have taken the file lines away while the turn ran.
    const p = this.tableMoved && profile.media_tags && !this.profileFor(sessionKey(i))?.media_tags ? { ...profile, media_tags: false } : profile;
    return this.outbound.replyFromAgent(i, text, p, held, plain);
  }

  private async notifyUnmatched(i: Inbound): Promise<void> {
    const k = `${i.platform}:${i.chat}`;
    const t = Date.now();
    if ((this.unmatchedNotified.get(k) ?? 0) > t - 3600_000) return;
    if (this.unmatchedNotified.size >= 1000) for (const [c, at] of this.unmatchedNotified) if (at <= t - 3600_000) this.unmatchedNotified.delete(c);
    this.unmatchedNotified.set(k, t);
    await this.reply(i, UNMATCHED_LINE);
  }

  /**
   * A start of a profile in `connectors: all` named fewer connectors as blocked than it drops
   * (ClaudeBrain.checkBlocked, TuiBrain.checkConnectors; logged there): the owner hears it in a direct
   * chat of theirs with this profile (ownerDm), which no one else reaches, once per profile and blocked
   * names while the daemon runs. The once-flag is set after the notice went out, so a notice that
   * failed is given at the next short start. The line names connectors only, never an address. With no
   * such chat, the log line is all.
   */
  private connectorsShort(name: string, text: string, blocked: string[]): void {
    const id = `${name}\0${[...blocked].sort().join('\0')}`;
    if (this.connectorsShortTold.has(id) || this.connectorsShortSending.has(id)) return;
    const key = this.ownerDm(name);
    if (!key) { this.log(`connectors note: profile ${name} has no direct chat with an owner to tell`); return; }
    this.connectorsShortSending.add(id);
    void this.notify(key, `${text}. Check the addresses with: angelia check-config. Said once until the daemon restarts.`)
      .then(() => { this.connectorsShortTold.add(id); }, (e) => this.log(`connectors note: ${(e as Error).message}`))
      .finally(() => this.connectorsShortSending.delete(id));
  }

  /** A direct chat with one of the instance's or the route's owners that reaches this profile, from the
   *  chats that have a session. */
  private ownerDm(name: string): string | undefined {
    return this.map.keys().find((key) => {
      const k = parseSessionKey(key);
      if (isGroupChat(k.platform, k.chat)) return false;
      const route = matchRoute(this.cfg, k);
      return route?.profile === name && [...idsOn(this.cfg.onboard?.owners, k.platform), ...route.owners].map(String).includes(k.chat.replace(/@.*$/, ''));
    });
  }

  private dropBrain(key: string, end = true, restart = false): Promise<void> { return this.pool.dropBrain(key, end, restart); }
  private forget(key: string, end = true, restart = false): Promise<void> { return this.pool.forget(key, end, restart); }
  private end(key: string, b: Brain): Promise<void> { return this.pool.end(key, b); }
  tuiPanes(): { keep: Set<string>; prefixes: string[]; end: Set<string> } { return this.pool.tuiPanes(); }
  idlePanes(now = Date.now()): IdlePane[] { return this.pool.idlePanes(now); }
  mayEndPane(p: IdlePane, now = Date.now()): boolean { return this.pool.mayEndPane(p, now); }
  paneEnded(p: IdlePane): void { this.pool.paneEnded(p); }
  async reapIdle(now = Date.now()): Promise<void> { this.syncEpochs(); await this.oldSessions.sweep(); await this.compileAllHeld(); await this.pool.reapIdle(now); }

  /** `running`: a turn is being answered now, so a client that connects mid-turn can show it. */
  status(): { key: string; alive: boolean; queued: number; running: boolean }[] {
    return [...this.brains].map(([key, b]) => ({ key, alive: b.alive, queued: this.queue.queued(key), running: this.running.has(key) }));
  }

  /** The permission requests waiting for an answer now, every chat, oldest first. */
  waitingPermissions(): ListedPermission[] {
    return [...this.asks].flatMap(([key, m]) => [...m.values()].map((a) => ({ ...a, count: this.covers(key, a) }))).sort((a, b) => a.at.localeCompare(b.at));
  }

  /** The chats whose turn is running now, for the next daemon to tell (cut-turns.ts). The daemon calls
   *  it before the adapters stop, so a stop that hangs into the exit timer cannot skip it; shutdown()
   *  calls it again for a caller that did not. Only turns the chat itself sent: an app-surface turn on a
   *  routed chat (the Desk writing as the owner) would otherwise put the line into a group where nobody
   *  wrote. A waiting turn sits behind a running one on the same key, so its chat is covered by that
   *  entry; the queue keeps no surface, so a waiting turn behind an app turn is not told. */
  /** Look at every chat's pane for a permission dialog no relayed request accounts for (screen-asks.ts).
   *  The daemon calls it every SCAN_MS. */
  scanDialogs(): Promise<void> { return this.screen.scan(); }

  /** Such a dialog: one line in the chat that it waits and where to answer it. Never answered here. */
  private async tellScreen(a: ScreenAlarm): Promise<void> {
    const line = screenAlarmLine(a);
    if (this.profileFor(a.key)?.role !== 'customer') return this.notify(a.key, line);
    await this.notify(a.key, this.customerDialog(a.key, withoutApp(line)));
  }

  /** A dialog only the pane shows, in a customer's chat: a neutral line there, the whole one in the log. */
  private customerDialog(key: string, line: string): string {
    this.log(`permission dialog with no relay key=${key}, a customer's chat: ${line}`);
    return this.lineTable(key).customerDialog();
  }

  /** The chats with a turn running now (a deferred restart waits for them, daemon/deferred-restart.ts). */
  runningKeys(): string[] { return [...this.running.keys()]; }

  /** Turns running and waiting for a chat, held messages included (a deferred restart waits for them). */
  queuedFor(key: string): number { return this.queue.queued(key); }

  private dialogPanes(): { key: string; name: string }[] { return this.pool.dialogPanes(); }

  private adoptTurn(key: string, session: string, since: number, inTime: () => boolean = () => true): Promise<Brain | undefined> {
    return this.pool.adoptTurn(key, session, since, inTime);
  }

  /** A held message waits here at a stop until the cut is made (beforeStop, cutTurns). */
  private untilCut(): Promise<void> { return this.closingDown && !this.cutDone ? this.cut : Promise.resolve(); }

  /**
   * The stop, before the adapters go: no message is typed into a running turn from here on, and one
   * between its Enter and Claude Code's word that it took it is let finish (STOP_ABSORB_MS at most),
   * so cutTurns sees it as typed into the turn, never as one still waiting (the next daemon would run
   * it twice). Then cutTurns.
   */
  /** `counted`: false for a stop no turn can cause (the WhatsApp self-exit, a restart or an update the
   *  owner ran): it does not count toward MAX_RECOVERIES. */
  async beforeStop(owed: string[] = [], counted = true): Promise<void> {
    this.closingDown = true;
    // A burst still gathering goes now: it waits for the cut, as any message that came at the stop.
    this.bursts.cutAll();
    // A job's own session ends with the daemon (its chat told while the chats are still up): bounded.
    const sessions = [...this.jobSessions.values()];
    for (const s of sessions) s.stop({ kind: 'restarted' });
    let stopped: NodeJS.Timeout | undefined;
    if (sessions.length) await Promise.race([Promise.allSettled(sessions.map((s) => s.done)), new Promise<void>((r) => { stopped = setTimeout(r, JOB_SESSION_STOP_MS); })]);
    clearTimeout(stopped);
    if (!this.stopping) {
      const settling = [...this.brains.values()].map((b) => b.stopAbsorbing?.()).filter((p): p is Promise<void> => !!p);
      let timer: NodeJS.Timeout | undefined;
      if (settling.length) await Promise.race([Promise.all(settling), new Promise<void>((r) => { timer = setTimeout(r, this.opts.stopAbsorbMs ?? STOP_ABSORB_MS); })]);
      clearTimeout(timer);
    }
    this.cutTurns(owed, counted);
  }

  /** `owed`: chats owed the cut line that this daemon has not told yet (daemon.ts, a stop while it
   *  starts: the last shutdown's cut list it took, the turns it could not adopt). They go into the cut
   *  list beside this stop's own, so the next daemon tells them. */
  cutTurns(owed: string[] = [], counted = true): void {
    // Once: the daemon calls it before the adapters stop, shutdown() again; by then the readers it let
    // go of are no longer alive, and a second pass would drop the turns it kept for the next daemon.
    if (this.stopping) return;
    this.stopping = true;
    this.cutDone = true;
    this.cutMade();
    this.closingDown = true;
    const state = this.opts.stateDir ?? join(homedir(), '.angelia');
    // Before any reader is let go of (release() forgets its requests): the chats with a request open now.
    this.askedAtStop = new Set([...this.asks].filter(([k, m]) => { const b = this.brains.get(k); return [...m.keys()].some((id) => b?.hasPendingPermission(id)); }).map(([k]) => k));
    const told = [...this.running].filter(([, i]) => i.surface !== 'app');
    const isWaiting = (t: unknown): t is AdoptWaiting => !!t && typeof t === 'object' && 'inbound' in t;
    /** The chat messages waiting for `key`, held ones first (they came before what queued behind them);
     *  one typed in the desk app is not carried: the app shows its own turns, and its owner sends again. */
    const waitingOf = (key: string): AdoptWaiting[] => {
      const held = this.queue.heldTags(key).filter(isWaiting);
      for (const h of held) this.carried.add(h.inbound);
      const all = [...held, ...this.queue.waitingTags(key).filter(isWaiting)];
      // A message queued again after a failed turn (intoTurnAgain) can be older than a held one: when
      // every one says when it was sent, that order (join review). A stable sort keeps ties as they are.
      if (all.every((w) => typeof w.inbound.at === 'number')) all.sort((a, b) => a.inbound.at! - b.inbound.at!);
      const app = all.filter((w) => w.inbound.surface === 'app').length;
      if (app) this.log(`shutdown: ${app} message(s) from the desk app waiting behind the turn not carried key=${key}`);
      return all.filter((w) => w.inbound.surface !== 'app');
    };
    /** Every job still waiting for `key` goes; those that are not chat messages (`angelia turn`, a job, a
     *  peer's turn, a /resume) are not carried, and are counted in the log. */
    const dropRest = (key: string, carried: number): void => {
      const n = this.queue.drop(key);
      if (n > carried) this.log(`shutdown: ${n - carried} waiting turn(s) that are not chat messages (angelia turn, a job, a peer, /resume) dropped key=${key}`);
    };
    // A turn in a tmux pane runs on through the restart: the next daemon reads it again (restoreTurns)
    // instead of telling the chat to send its message again. Its reader stops here, before the adapters
    // do: an answer it took now would go to an adapter that is stopping, and be lost. The Stop marker
    // stays where it is, for the next daemon; so does the hook's last heartbeat (release, restart).
    const adopt: AdoptTurn[] = [];
    for (const [key, inbound] of told) {
      const b = this.brains.get(key), row = this.map.getActive(key);
      // Waiting to try again after an API error: nothing runs in the pane to follow. Cut: the next daemon
      // tells the chat to send the message again.
      if (this.retryWaiting.has(key)) { this.log(`shutdown: a turn waiting to be tried again after an API error is cut key=${key}`); continue; }
      if (!(b?.alive && b.follow && b.adopt && b.release && b.turnSentAt !== undefined && row && this.profileFor(key)?.tui)) continue;
      const all = this.queue.heldTags(key).length + this.queue.waitingTags(key).length;
      const waiting = waitingOf(key);
      // Mid-turn messages: those typed into this turn (its answer answers them, or the turn Claude Code
      // runs next for those it did not take), as the brain and this chat keep them.
      const joined = this.intoTurnTaken.get(key);
      // From here on they are the next daemon's: this turn's end here settles none of them.
      this.intoTurnTaken.delete(key);
      const absorbed = b.midturnState?.();
      const typedKey = b.turnKey?.(), typedKeys = b.turnKeys?.(), typedForm = b.turnForm?.();
      // Counted only when the stop before was close: restarts far apart are not a loop.
      // A stop the turn cannot have caused keeps the count and its time as they were.
      const prev = this.recovered.get(inbound), now = Date.now();
      const recoveries = !counted ? prev?.n ?? 0 : prev && now - prev.at < RECOVERY_WINDOW_MS ? prev.n + 1 : 1, cutAt = counted ? now : prev?.at ?? now;
      // The chat's own background work: a task's end that joins the adopted turn is still the chat's (ADR 0018).
      const work = b.ownWork?.();
      // What the turn gave the chat so far (an adopted one: with what the daemons before gave it).
      const given = b.handoff?.();
      adopt.push({ key, session: row.id, since: b.turnSentAt, inbound, waiting, recoveries, cutAt,
        ...(given?.deliveredAt !== undefined ? { deliveredAt: given.deliveredAt } : {}), ...(given?.sent ? { sent: true } : {}),
        ...(joined?.length ? { joined } : {}), ...(absorbed?.length ? { absorbed } : {}), ...(typedKey ? { typedKey } : {}), ...(typedKeys?.length ? { typedKeys } : {}), ...(typedForm ? { typedForm } : {}),
        ...(work && (work.ids.length || work.teammates.length) ? { work } : {}) });
      // The turn's end is quiet here: the chat moved to the next daemon, as after a handoff.
      this.era.set(key, (this.era.get(key) ?? 0) + 1);
      dropRest(key, all);
      void b.release({ restart: true });
    }
    // Turns taken back at this start whose reader had not started yet (the platform was not up): as they
    // came, with what queued behind them since.
    for (const [key, t] of this.pendingAdopt) {
      if (this.running.has(key) || adopt.some((a) => a.key === key)) continue;
      const b = this.brains.get(key);
      const all = this.queue.heldTags(key).length + this.queue.waitingTags(key).length;
      // Not adopted yet when the stop came: its waiting messages are not in the queue.
      const waiting = this.pendingQueued.has(key) ? waitingOf(key) : [...(t.waiting ?? []).filter((w) => w.inbound.surface !== 'app'), ...waitingOf(key)];
      const joined = this.intoTurnTaken.get(key) ?? t.joined;
      this.intoTurnTaken.delete(key);
      const absorbed = b?.midturnState?.() ?? t.absorbed;
      const typedKey = b?.turnKey?.() ?? t.typedKey, typedKeys = b?.turnKeys?.() ?? t.typedKeys, typedForm = b?.turnForm?.() ?? t.typedForm;
      // Another stop that cut this turn: counted as any other (MAX_RECOVERIES), so a daemon that dies before
      // its platform is up again and again still reaches the cap.
      const now = Date.now();
      const recoveries = !counted ? t.recoveries ?? 1 : t.cutAt === undefined || now - t.cutAt < RECOVERY_WINDOW_MS ? (t.recoveries ?? 1) + 1 : 1;
      const cutAt = counted ? now : t.cutAt ?? now;
      const own = b?.ownWork?.(), work = own && (own.ids.length || own.teammates.length) ? own : t.work;
      adopt.push({ ...t, ...(work ? { work } : {}), recoveries, cutAt, waiting, ...(typedKey ? { typedKey } : {}), ...(typedKeys?.length ? { typedKeys } : {}), ...(typedForm ? { typedForm } : {}), ...(joined?.length ? { joined } : {}), ...(absorbed?.length ? { absorbed } : {}) });
      this.era.set(key, (this.era.get(key) ?? 0) + 1);
      dropRest(key, all);
      if (b?.release) void b.release({ restart: true });
      this.log(`shutdown: an adopted turn that had not started yet goes to the next daemon again key=${key}`);
    }
    // The messages that waited behind a turn not followed, still waiting: carried, with no turn to adopt.
    for (const [key, t] of this.capWaiting) {
      if (this.running.has(key) || adopt.some((a) => a.key === key)) continue;
      const all = this.queue.heldTags(key).length + this.queue.waitingTags(key).length;
      const waiting = waitingOf(key);
      if (!waiting.length) continue;
      adopt.push({ key, session: t.session, since: t.since, inbound: t.inbound, waiting, waitingOnly: true });
      dropRest(key, all);
      this.log(`shutdown: ${waiting.length} message(s) waiting behind a turn not followed go to the next daemon key=${key}`);
    }
    this.pendingAdopt.clear();
    this.pendingQueued.clear();
    const cut = told.map(([k]) => k).filter((k) => !adopt.some((a) => a.key === k));
    // A turn that is not adopted: the messages waiting for a moment in it do not run here any more, nor
    // does the turn Claude Code would run next for those typed into it that it did not take (the stop
    // came while its answer was delivered: its reader had let go, so it is not adopted). Its chat hears
    // the cut line.
    for (const k of cut) {
      const n = this.queue.holding(k);
      if (n) this.log(`shutdown: ${n} message(s) waiting for the running turn dropped key=${k}`);
      const typed = this.intoTurnTaken.get(k)?.length ?? 0;
      if (typed) this.log(`shutdown: ${typed} message(s) typed into a turn that was not adopted are not carried key=${k}`);
    }
    this.cutAdopt = adopt;
    this.cutKeys = [...new Set([...cut, ...owed, ...this.capOwed])];
    try { writeCutTurns(state, this.cutKeys); } catch (e) { this.log(`shutdown: cut turns not written: ${(e as Error).message}`); }
    try { writeAdoptTurns(state, adopt); } catch (e) { this.log(`shutdown: turns to adopt not written: ${(e as Error).message}`); }
  }

  /** A chat message that came in after cutTurns, before the adapters stopped: when its chat's turn goes
   *  to the next daemon, it goes with it, last; otherwise it is not run, and the log says so (the chat
   *  hears the cut line for its running turn, if it had one). */
  private atStop(i: Inbound, key: string, bare: boolean): void {
    // A "yes <id>" or a bare yes or no, while the chat has a request open: it answered a request of
    // this daemon, and the next one asks again. With none open it is a message like any other (an
    // answer to the agent's own question), carried. Open: at the cut (askedAtStop: a reader let go of
    // then forgets its requests), or now (one asked between turns after the cut, by a pane not let go of).
    const answer = parsePermissionReply(i.text) !== null || parseBareAnswer(i.text, i.botMentions) !== null;
    const b = this.brains.get(key), openNow = [...this.asks.get(key)?.keys() ?? []].some((id) => b?.hasPendingPermission(id));
    if (answer && ((this.askedAtStop.has(key) && this.asks.get(key)?.size) || openNow)) { this.log(`shutdown: a permission answer that came as the daemon stops is not carried key=${key}`); return; }
    const a = this.cutAdopt.find((x) => x.key === key);
    if (i.surface === 'app') { this.log(`shutdown: a message that came as the daemon stops is not run key=${key}`); return; }
    if (!a) {
      // A chat with no turn to carry it: it hears the cut line from the next daemon, and sends again.
      this.cutKeys = [...new Set([...this.cutKeys, key])];
      try { writeCutTurns(this.opts.stateDir ?? join(homedir(), '.angelia'), this.cutKeys); } catch (e) { this.log(`shutdown: cut turns not written: ${(e as Error).message}`); }
      this.log(`shutdown: a message that came as the daemon stops is not run; its chat is told by the next daemon key=${key}`);
      return;
    }
    a.waiting = [...(a.waiting ?? []), { inbound: i, bare }];
    try {
      writeAdoptTurns(this.opts.stateDir ?? join(homedir(), '.angelia'), this.cutAdopt);
      this.log(`shutdown: a message that came as the daemon stops goes to the next daemon key=${key}`);
    } catch (e) { this.log(`shutdown: a message that came as the daemon stops is not run key=${key}: ${(e as Error).message}`); }
  }

  /**
   * At startup, before any message or API call can reach a chat: read again each turn the last shutdown
   * left running in a tmux pane (cut-turns.ts, ADOPT_TURNS). The pane's brain holds the chat again, the
   * hook relays at once (its heartbeat starts here, before the chat's platform is open), the requests
   * that were waiting are offered to the chat again, and the answer goes to the message the turn
   * answers. The messages that waited behind it follow, in order, and anything that comes in after
   * queues behind them. `whenUp`: runs once the chat's platform can deliver. Every other pane's old
   * heartbeat goes, so its hook steps aside at once instead of waiting for a daemon that will not read
   * it. Each adoption gets ADOPT_TIMEOUT_MS: a tmux that does not answer must not hold the start (the
   * API and the platforms wait for this). Returns the chats whose turn could not be adopted: they get
   * the cut line. `lost`: the array they are put in as each is known (a stop meanwhile writes them).
   */
  async restoreTurns(whenUp: (key: string, go: () => void) => void = (_k, go) => go(), lost: string[] = []): Promise<string[]> {
    const kept = new Set<string>();
    this.reportCutNotices(whenUp);
    if (this.opts.newProfile) this.newProfiles.resume(whenUp);
    const taken = takeAdoptTurns(this.opts.stateDir ?? join(homedir(), '.angelia'));
    // Pending from the take: the file is gone now, and a stop before each is adopted writes it back (cutTurns).
    for (const t of taken) this.pendingAdopt.set(t.key, t);
    // Read back from a file: who wrote them is the file's word, never trusted (H5).
    for (const t of taken) {
      if (t.inbound) markFromDisk(t.inbound, t.key);
      for (const w of t.waiting ?? []) if (w?.inbound) markFromDisk(w.inbound, t.key);
      for (const j of t.joined ?? []) if (j?.i) markFromDisk(j.i, t.key);
    }
    for (const t of taken) {
      const name = this.profileName(t.key);
      if (this.stopping) break;
      // The message must be the chat's own, and the chat still routed: the file is data, never trusted blind.
      if (!name || sessionKey(t.inbound) !== t.key) { this.pendingAdopt.delete(t.key); this.log(`restart: turn not adopted key=${t.key} (not a routed chat, or not its message)`); lost.push(t.key); continue; }
      // Only messages that waited behind a turn not followed (the recovery cap, below): they run, nothing is adopted.
      if (t.waitingOnly) {
        this.pendingAdopt.delete(t.key);
        this.capWaiting.set(t.key, t);
        const up = new Promise<void>((r) => whenUp(t.key, r));
        this.log(`restart: ${t.waiting?.length ?? 0} waiting message(s) carried key=${t.key}`);
        for (const w of t.waiting ?? []) {
          if (sessionKey(w.inbound) !== t.key) continue;
          void this.queue.enqueue(t.key, async () => { await up; return this.turn(w.inbound, t.key, name, { bare: w.bare }); }, w);
        }
        continue;
      }
      if ((t.recoveries ?? 1) > MAX_RECOVERIES) {
        // Cut by one restart more than a turn is taken back after: it may be what restarts the daemon. It
        // is not followed again, and nothing is ended: its pane goes on, and its answer may still come
        // (read between turns, as an unasked one) or never. The chat is told so once, and what waited
        // behind it runs. Until that line is out the chat stays owed the cut line, and what still waits
        // goes to the next daemon (cutTurns, waitingOnly).
        this.pendingAdopt.delete(t.key);
        this.capOwed.add(t.key);
        this.capWaiting.set(t.key, t);
        this.log(`restart: turn not adopted key=${t.key} (cut by ${t.recoveries} restarts close together; more than ${MAX_RECOVERIES} are not taken back), its pane left running`);
        const up = new Promise<void>((r) => whenUp(t.key, r));
        const typed = (t.joined ?? []).map((j) => j.i.text);
        if (typed.length) this.log(`restart: ${typed.length} message(s) typed into the turn not followed key=${t.key}`);
        void up.then(() => this.notify(t.key, recoveryCapLine(t.recoveries!, typed))).then(() => { this.capOwed.delete(t.key); }, (e) => this.log(`recovery line failed key=${t.key} ${(e as Error).message}`));
        for (const w of t.waiting ?? []) {
          if (sessionKey(w.inbound) !== t.key) continue;
          void this.queue.enqueue(t.key, async () => { await up; return this.turn(w.inbound, t.key, name, { bare: w.bare }); }, w);
        }
        continue;
      }
      const b = await this.adoptWithin(t.key, t.session, t.since);
      if (b === 'timeout' || !b?.follow) this.pendingAdopt.delete(t.key);
      if (b === 'timeout') { this.log(`restart: turn not adopted key=${t.key} (tmux did not answer within ${ADOPT_TIMEOUT_MS / 1000} s)`); lost.push(t.key); continue; }
      if (!b?.follow) { this.log(`restart: turn not adopted key=${t.key} (pane or session gone)`); lost.push(t.key); continue; }
      const n = (b as { name?: unknown }).name;
      if (typeof n === 'string') kept.add(n);
      // Before its reader starts: what was typed into the turn, and whether it may take more.
      b.restoreMidturn?.(t.absorbed ?? []);
      b.restoreTurnKey?.(t.typedKey, t.typedKeys, t.typedForm);
      b.restoreOwnWork?.(t.work);
      if (t.joined?.length) this.intoTurnTaken.set(t.key, t.joined);
      this.recovered.set(t.inbound, { n: t.recoveries ?? 1, at: t.cutAt ?? Date.now() });
      // Read as a turn adopted after a restart: only what is proven the chat's goes to it.
      const follow = b.follow({ adopted: true, ...(t.deliveredAt !== undefined ? { deliveredAt: t.deliveredAt } : {}), sent: t.sent === true });
      this.log(`restart: turn adopted key=${t.key} session=${t.session.slice(0, 8)}${t.waiting?.length ? ` with ${t.waiting.length} waiting` : ''}`);
      const up = new Promise<void>((r) => whenUp(t.key, r));
      void this.queue.enqueue(t.key, async () => {
        await up;
        // Stopped again before the platform came up: cutTurns wrote this turn back for the next daemon.
        if (!this.pendingAdopt.delete(t.key)) return;
        return this.turn(t.inbound, t.key, name, { follow });
      });
      for (const w of t.waiting ?? []) {
        if (sessionKey(w.inbound) !== t.key) continue;
        void this.queue.enqueue(t.key, async () => { await up; return this.turn(w.inbound, t.key, name, { bare: w.bare }); }, w);
      }
      this.pendingQueued.add(t.key);
    }
    this.dropHeartbeats(kept);
    return lost;
  }

  /** adoptTurn within ADOPT_TIMEOUT_MS. One that finishes after its time is let go of again: its chat
   *  already got the cut line. */
  private async adoptWithin(key: string, session: string, since: number): Promise<Brain | undefined | 'timeout'> {
    let late = false;
    // Past its time it sets no brain (adoptTurn, inTime): one a message made since stays as it is.
    const adopting = this.adoptTurn(key, session, since, () => !late).catch(() => undefined).then((b) => {
      if (late) this.log(`restart: an adoption that finished late is not used key=${key}`);
      return late ? undefined : b;
    });
    let timer: NodeJS.Timeout | undefined;
    const out = await Promise.race([adopting, new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), this.opts.adoptTimeoutMs ?? ADOPT_TIMEOUT_MS); })]);
    clearTimeout(timer);
    if (out === 'timeout') late = true;
    return out;
  }

  /** The hook's last heartbeat of every pane but `kept`: after a restart nobody reads those. Under the
   *  state folder this daemon runs on, where its panes keep their files (TuiBrain, `dir`). */
  private dropHeartbeats(kept: Set<string>): void {
    const tui = join(this.opts.stateDir ?? join(homedir(), '.angelia'), 'tui');
    let names: string[];
    try { names = readdirSync(tui); } catch { return; }
    for (const n of names) if (!kept.has(n)) rmSync(join(tui, n, 'permissions', 'relay.json'), { force: true });
  }

  /** Write the hold for unknown chats now; from here on each change is written at once (a stop). */
  flushHeld(): void { this.heldUnmatched.flush(); }

  async shutdown(): Promise<void> {
    this.heldUnmatched.flush();
    // A message waiting for a safe moment in a running turn, or a turn injected behind one, is dropped
    // from here on, never typed (intoTurn, injectTurn).
    await this.beforeStop();
    this.queue.dropAll();
    clearInterval(this.memoryTick);
    this.memory.stop();
    this.questioner.abortAll();
    this.chatInfos.stop();
    // A tmux turn's last heartbeat is kept: its hooks wait for the next daemon (release, restart).
    await Promise.allSettled(this.pendingDrops);
    await Promise.all([...this.brains.keys()].map((k) => this.dropBrain(k, false, true)));
    for (const k of this.resends.keys()) this.dropResend(k, 'the daemon stops');
    // Stopped: an orchestrator used after its shutdown (a test, an embedding) takes turns again.
    this.stopping = false;
  }
}

/** A permission request that waits for an answer, as `GET /permissions` lists it. */
/** A file for `attach`: its path, and where the person picked it when the path is the app's copy. */
export interface AttachFile { path: string; from?: string }

export interface WaitingPermission { key: string; at: string; id: string; tool: string; preview: string; detail?: string; /** Over the tool and its whole input (permission-digest.ts); none when the brain has no whole input. */ digest?: string }
/** One of them as a client gets it. `count`: how many identical requests of one turn an answer covers now, this one among them: 1 or more. */
export type ListedPermission = WaitingPermission & { count: number };
/** One open request as a plugin gets it (DaemonRuntime.permission). `inputTooLarge`: over INPUT_MAX, so no `input`; the digest is there. */
export type OpenPermission = ListedPermission & { input?: unknown; inputTooLarge?: true };
/** What became of an answer that carried the count its client showed. `gone`: no request with that whole id and digest waits.
 *  `count`: it covers more by now, so nothing was answered; `count` is the number now. */
export type AnswerTaken = { ok: true } | { ok: false; reason: 'gone' } | { ok: false; reason: 'count'; count: number };

export interface HandoffRequest {
  /** The terminal's folder: it decides the profile (core/handoff.ts). */
  cwd: string;
  /** The terminal's Claude Code session id; needed when the session itself moves. */
  session?: string;
  /** One line for the chat, and the session's label. */
  summary: string;
  /** For a folder that is not the profile's own: what the chat's agent needs to go on with the work. */
  brief?: string;
  /** The project as the brief names it: path, git branch, last commit. Default: `cwd`. */
  project?: string;
  /** Which of the profile's chats, when it has several: 1-based, or a session key. */
  chat?: string;
}

export interface HandoffResult { key: string; profile: string; mode: 'session' | 'brief'; said: string }

/** Files are handed to the agent by path. A voice note is labelled as such: the agent, not the router, transcribes it. */
/** A first turn worth one retry under a fresh id: the child exited, or a tmux pane died before its
 *  first prompt. The pane case covers an id Claude already holds a transcript for ("Session ID ...
 *  already in use"), which otherwise fails every message until /new (seen 2026-09-29 and -30). */
export function freshRetry(reason: string | undefined): boolean {
  const r = String(reason ?? '');
  return r.startsWith('exit') || r.startsWith(START_EXIT);
}

/** Where questions keep their work files: under compiled/, which every profile's deny floor closes.
 *  Emptied on first use in a process, so a daemon that died mid-question leaves nothing behind. */
/** At most this many requests join one open request (joinDuplicate). */
const JOIN_MAX = 3;
/** How long after a request ended unanswered a plugin's grant can still be for it, and how many a chat keeps. */
const LATE_MS = 24 * 3600_000, LATE_MAX = 20;
/** What the decision log and the joins need of an asked request: its profile, whether the default level
 *  asked it (no rule), the approve rule it falls under, its identity, and the turn that asked it. */
interface AskMeta { name: string; plain: boolean; kind?: string; sig: string; turn: string; request?: ToolRequest; whole: WholeRequest; under: string }
/** A request that ended with no answer (Orchestrator.unanswered). */
interface LateAsk { digest: string; tool: string; under: string; at: number; /** Why it can have no late yes (neverLate). */ never?: string }
/** Who answered an asked request; `timeout`: nobody. In events `plugin` is `app` with the plugin's id. */
type AnsweredBy = 'chat' | 'app' | 'timeout' | 'terminal' | 'plugin';
interface Joined { id: string; tool: string; preview: string; meta: AskMeta }
function byText(by: AnsweredBy, plugin?: string): string {
  return by === 'plugin' ? `plugin ${plugin}` : by === 'chat' ? 'the owner in the chat' : by === 'app' ? 'the owner in the desk app' : by === 'terminal' ? 'the Claude app or the pane' : 'the clock';
}

/** A request's identity for joining duplicates (Orchestrator.joinDuplicate), as the rules read it: its tool
 *  and exact input, keys in order. A request with no input is never joined. */
function sigOf(e: { id: string; tool: string; preview: string; request?: { tool: string; input?: unknown } }): string {
  // No input: the preview is cut and may hide a difference, so the request is its own (its id) and joins nothing.
  return e.request && e.request.input !== undefined ? `${e.request.tool}\u0000${canonicalJson(e.request.input)}` : `${e.tool}\u0000${e.preview}\u0000${e.id}`;
}

/** Where /resends the owner said yes to are kept through a restart (Orchestrator.saveResends). */
const RESENDS_FILE = 'resends.json';
/** A kept /resend whose reset passed longer ago than this is not sent after a restart. */
const RESEND_STALE_MS = 3_600_000;

/** The origin kind of a line posted into the chat (SentNote.source): another profile's, a job's, or
 *  any other (`angelia send` with the owner's or the chat's token, Angelia's own): none is a person's. */
function noteSource(source: string): { kind: 'profile' | 'job' | 'turn'; sender: string } {
  if (source.startsWith('profile ')) return { kind: 'profile', sender: source };
  if (source.startsWith('job ')) return { kind: 'job', sender: source.slice(4) };
  return { kind: 'turn', sender: `a line posted into the chat (${source})` };
}

/** The message as a plugin's reply handler gets it: a copy nothing can change, so what it does with it never
 *  reaches the checks that follow, and without the quote, which the sender's client writes. */
function handlerCopy(i: Inbound): Readonly<Omit<Inbound, 'quoted'>> {
  const { quoted: _sendersText, ...rest } = structuredClone(i);
  for (const v of Object.values(rest)) if (v && typeof v === 'object') Object.freeze(v);
  return Object.freeze(rest);
}

/** A message read back from a file after a restart: its kind is `turn`, whatever sender the file says (H5). */
/** The origin label of a message replayed from the hold for unknown chats. */
export const HELD_ORIGIN = 'held before the chat was routed';

export function markFromDisk(i: Inbound, key: string): Inbound {
  i.origin = { kind: 'turn', sender: 'read back from a file after a restart', chat: key } satisfies OriginTag;
  return i;
}
