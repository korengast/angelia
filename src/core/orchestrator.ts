import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { dirname, extname, join, basename } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { permissionPolicy, type Config, type Profile, type Route } from '../instance/config/schema.js';
import { decide } from './permission-rules.js';
import type { Inbound, BrainEvent, Platform, SelfPermission, SessionRow, UnaskedAnswer } from './types.js';
import { cleanName, cleanText, isGroupChat, parseSessionKey, sessionKey } from './types.js';
import { matchRoute } from './router/match.js';
import { gate, isOwner, OWNER_COMMANDS } from './router/gate.js';
import { SessionMap } from './session/map.js';
import { KeyedQueue } from './session/queue.js';
import { createBrain, locateBin, profileBin, type Brain, type BackendName } from '../brain/index.js';
import { findTranscripts, LOST_SESSION_LINE, projectFolder, projectsDir } from '../brain/transcripts.js';
import { isApiErrorReason, loginLost, retryableApiError } from '../brain/api-error.js';
import { ChatNotes, sentPreface } from './session/notes.js';
import { OwedStore } from './session/owed.js';
import { KEPT_DIR, readKept, writeKept } from './session/kept-file.js';
import { DecisionLog, logLine, OfferedFile } from './session/decisions.js';
import { AsksFile, type StoredAsk } from './session/asks-file.js';
import { briefText, RecentLog } from './session/recent.js';
import { alwaysCandidates, alwaysKind, offerLine } from './always.js';
import { type IdlePane, openTasksInTranscript, START_EXIT, TEAMMATE_MAX_MS, HELD_REASON, HELD_LOST_REASON, HELD_JOINED_REASON } from '../brain/tui.js';
import { claudeHistory, claudeTranscriptFor, piHistory, type HistoryItem, type HistoryPage } from '../brain/history.js';
import { grokPage, grokReplay } from '../brain/grok-history.js';
import { agyReplay } from '../brain/agy-history.js';
import { codexCursorFor, codexHistory } from '../brain/codex-history.js';
import { claudeTerminalLine, remoteControlName } from '../brain/argv.js';
import { AskError, claudeAskArgv, codexAskArgv, fileAnswer, piAskArgv, piSessionFile, runAsk, textAnswer, type AskReader } from '../brain/ask.js';
import { gatePath, piPolicy, piSandboxed } from '../brain/pi.js';
import { profileCacheDir } from '../brain/cache.js';
import { chunk, LIMITS } from './deliver/chunk.js';
import { assertOrigin, extractMediaTags, resolveMedia, snapshotMedia, MediaError, type Media, type MediaRequest } from './deliver/media.js';
import { finalSendError, ProgressOutbox, RateLimiter } from './deliver/rate.js';
import { failureLine, notDeliveredLine, isLimitText, limitHint, AUTO_DENY_MESSAGE, AUTO_DENY_FAILED_LINE, autoDenyCapLine, dailyCapLine, DENIED_LINE, NO_ANSWER_LINE, UNMATCHED_LINE, NOT_OWNER_LINE, LATE_ANSWER_LINE, LOGIN_LOST_LINE, permissionLine, parsePermissionReply, parseBareAnswer, parseDenyReason, denyMessage, STILL_WAITING_LINE, RESTART_LOST_LINE, JOINED_OTHER_LINE, shortId, READ_FIRST_LINE, whichOneLine, answeredLine, pressedText, afterCloseLine, followsCloseLine, BUTTON_GONE_LINE, PERMISSION_TIMEOUT_LINE, RELEASED_LINE, selfCapLine, heldLine, NOT_RUN, TMUX_STALLED, TMUX_STALLED_LINE, SELF_ASK_LINE, SELF_ASK_UNTIED_LINE, WOKEN_LINE } from './deliver/text.js';
import { parseCommand, HELP, statusText, resumeListText, type AppCommand } from './commands.js';
import { briefTurn, handoffTarget, HandoffError, pickChat } from './handoff.js';
import { runShell } from './shell.js';
import { agyCatalogFromIds, catalog as askCatalog, effortsFor, LABELS, type Catalog } from '../brain/catalog.js';
import { profileEnv, tableSecrets, type ChildEnv } from './env.js';
import { capabilityEnv } from '../capabilities/resolve.js';
import { agentDenyRules, placedPermissions } from '../capabilities/compile.js';
import { API_SOCKET } from '../instance/instance.js';
import { guardMcpLaunch, launchSettingsFile, stateOpenPaths, type McpLaunch } from '../capabilities/compile.js';
import { MAX_INBOUND, SenderQuota, saveInbound } from '../adapters/inbox.js';
import type { ChatEventBody, ChatListener } from './events.js';
import { MAX_RECOVERIES, RECOVERY_WINDOW_MS, recoveryCapLine, takeAdoptTurns, writeAdoptTurns, writeCutTurns, type AdoptTurn, type AdoptWaiting } from './cut-turns.js';
import { ScreenAsks, screenAlarmLine, type ScreenAlarm } from './screen-asks.js';
import type { Switched } from '../instance/switch-backend.js';
import { clockAt, readReset, rejectedReset, RESET_GRACE_MS, resendOfferLine, resetLine, usageLine, type PlanUsage } from './limits.js';

/** `mentions`: the text is the agent's own (an answer, `angelia send`): WhatsApp turns `@<number>` of a
 *  group member into a tag. Off for everything Angelia writes itself and for progress lines. A late
 *  answer (one owed after a failed delivery) tags too: it is the agent's answer, sent once. */
/** `ask`: the text is a permission request's line, and this is the request's id: an adapter with
 *  controls of its own (Telegram's inline buttons) puts Yes and No under the message. */
export interface SendOptions { mentions?: boolean; ask?: string }

/** What a send says of the message it made, where the adapter can: its id in that chat, as a reply to
 *  it will name it, and the platform's own time for it in ms. */
export interface Sent { id?: string; at?: number }

export interface Sender {
  send(chat: string, text: string, thread?: string, o?: SendOptions): Promise<Sent | void>;
  /** Attach a file that already passed `resolveMedia`. Absent on an adapter that cannot. */
  sendMedia?(chat: string, m: Media, thread?: string): Promise<void>;
  typing?(chat: string, on: boolean): Promise<void>;
  /** The chat's own name (a group's subject), for naming a new profile. */
  chatName?(chat: string): Promise<string | undefined>;
  /** A text about to go out as a file, with the rewrite the platform gives its messages (a phone a
   *  WhatsApp group hides). Absent where there is none. */
  hidePhones?(chat: string, text: string): string;
  /** The request a line was sent for with `ask` is over (answered anywhere, timed out, its turn ended):
   *  the controls under that line go. Absent on an adapter that shows none; never throws. */
  askDone?(chat: string, id: string): void;
}

/** A profile made for a new chat: its name, the first turn's prompt, and the workspace commit, which settles later. */
export interface Onboarded { name: string; prompt: string; git?: Promise<string> }
export type { Switched } from '../instance/switch-backend.js';

/** How long restoreTurns waits for one adoption (a tmux call) before it gives the chat the cut line. */
export const ADOPT_TIMEOUT_MS = 5000;
/** How long a stop waits for a message between its Enter and Claude Code's word (beforeStop). */
export const STOP_ABSORB_MS = 10_000;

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
  sessionToken?: (key: string) => string;
  /** Why a profile's agent may not start (capabilities/compile.ts, launchCheck): never compiled, or a
   *  protection its last compile wrote is gone. Asked before a session starts; anything listed stops it. */
  /** Why the profile's agent may not start; `start`: it is about to (it may write, refreshFloor), else a question that writes nothing. */
  launchGuard?: (profile: string, start?: boolean) => string[];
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
  /** /backend: moves a profile to another CLI in the table, compiled, and in the live config (switch-backend.ts). */
  switchBackend?: (profile: string, backend: BackendName) => Switched | Promise<Switched>;
  /** /always: adds one approve rule to a profile's permissions in the table, accepted, and in the live
   *  config (instance/approve-rule.ts). False when the rule was there already. */
  addApproveRule?: (profile: string, rule: string) => boolean | Promise<boolean>;
  /** What a backend offers for /model and /effort (catalog.ts); a test passes its own. */
  catalog?: (backend: BackendName, bin: string | undefined, env: NodeJS.ProcessEnv) => Promise<Catalog>;
}

/** `sent`: the lines posted into the chat past the agent since its last turn, already taken from the
 *  notes, so a retry carries them again. */
/** `midturnFollow`: the turn is the one Claude Code runs by itself for chat messages typed into the turn
 *  before it, which that turn did not take (followAbsorbed): no no-answer line, nothing said when none ran. */
/** `apiRetries`: the tries after an API error made so far (defaults.api_retry_minutes); `retried`: the one under a fresh id. */
/** `brief`: the brief of a new session this turn starts with (takeBrief), kept so a retry carries it again. */
type TurnOptions = { bare?: boolean; preface?: string; brief?: string; retried?: boolean; apiRetries?: number; follow?: AsyncGenerator<BrainEvent>; midturnFollow?: boolean; sent?: string; given?: () => void };

/** The backends /backend offers. */
const SWITCHABLE: BackendName[] = ['claude-code', 'grok', 'codex', 'pi', 'agy'];
/** What a profile gives up on agy, said when /backend agy switches to it (ADR 0017). */
export const AGY_LACKS = 'agy lacks, next to Claude Code: tmux mode (tui: true), chrome: true, the prompt cache, and permission asks for the work of its subagents, swarms, workflows and schedules (they run unasked; each use is logged).';
/** The limit of agy's sandbox, said with AGY_LACKS (red team round 2, docs/security.md). */
export const AGY_TOKEN_NOTE = 'One limit to know: agy must read its own sign-in file, a copy of your Google sign-in for agy (an access token and a long-lived refresh token, for the access Antigravity asked when you signed in), and the network stays open, so a command agy runs can read that token and send it anywhere. Sign out of agy (or revoke it in your Google account) if a profile on agy may have been misused.';
/** How long a CLI's model list is reused before it is asked again. */
const CATALOG_MS = 10 * 60_000;

const DROP_LOG_MS = 10 * 60_000;
/** A bind that failed, in a DM: the reason is in the daemon log, never in the chat. */
/** A /backend that failed: nothing changed, and the reason is in the daemon log only. */
export const BACKEND_FAILED_LINE = 'Nothing changed: the backend could not be switched. The daemon log says why; try again in a moment.';
export const KEPT_NOT_AGAIN_LINE = 'Angelia restarted while a request waited, and the session has not asked it again yet, so your word was not taken. Answer when it asks again, or with its id ("yes <id>").';
export const ALWAYS_FAILED_LINE = 'Nothing changed: the rule could not be added. The daemon log says why; you can add it under the profile\'s permissions.approve in routing.yaml by hand, then /restart confirm.';
export const CONNECT_FAILED_LINE = 'Could not connect this chat to its agent. The daemon log says why.';
/** How far before the arm an add's time may say it was and still use it (see joined). */
const JOIN_CLOCK_SLACK_MS = 60_000;
/** A failed onboarding, in the chat: a fixed line. The error (a lock's pid, an fs error's path) goes to
 *  the daemon log only (review fix C3). */
export const ONBOARD_FAILED_LINE = 'Could not set up an agent for this chat. The daemon log says why.';
/** Messages that may wait behind a chat's running turn. Past it, the chat is told once, and the rest dropped. */
const QUEUE_MAX = 10;
/** The waits between attempts at a failed send: about two minutes in all, enough for a reconnect. */
const SEND_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
/** The line in front of a turn typed again after an API error: the first try may have done part of
 *  the work (a message sent, a file written, a commit) before the call failed. */
export const RETRY_PREFACE = '[Angelia: this message is typed again, because an API call failed on the try before. Check what is already done (messages sent, files changed, commits made), then carry on from there. Do not do it twice.]';
/** Said in the chat when the first retry after an API error failed too, before the longer waits. */
export function apiRetryLine(waits: number[]): string {
  const words = waits.map((m) => (m < 1 ? 'under a minute' : `${Math.round(m)} minute${Math.round(m) === 1 ? '' : 's'}`));
  return `The AI service failed again. Angelia tries your message again in ${words.length > 1 ? `${words.slice(0, -1).join(', ')}, then ${words.at(-1)}` : words[0]}. Messages you send now wait until then; /stop cancels.`;
}
/** The wait before a connect round tries again a chat whose kept answers failed; it doubles with
 *  each failed round, up to OWED_RETRY_MAX_MS. */
const OWED_RETRY_MS = 60_000;
const OWED_RETRY_MAX_MS = 30 * 60_000;
/** Requests one turn may have refused by the profile's levels (permissions) before the turn is stopped. */
const AUTO_DENY_MAX = 10;
/** Requests one turn may have approved by the profile's levels; past it the rest of the turn is asked. */
const AUTO_APPROVE_MAX = 50;
/** Questions (`angelia ask`) one chat answers at the same time; each is a CLI process. */
const ASK_MAX = 2;
/** Questions answered at the same time across all chats. */
const ASK_TOTAL = 4;
/** The tail of a /stop or /new answer that also took back waiting messages. */
function waitingDropped(n: number): string {
  return n ? ` ${n} waiting message${n === 1 ? '' : 's'} dropped.` : '';
}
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
/** More chunks than this and an answer goes as its start plus a file. */
const LONG_ANSWER_PARTS = 4;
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
/** How long a replayed grok conversation is served from memory when no turn of its chat ended. */
const GROK_HISTORY_TTL_MS = 10 * 60_000;
/** History readers that start a CLI, at once, in the whole daemon. */
const HISTORY_SLOTS = 2;

/** A history the CLI could not give (it did not answer, or does not know the session); `status` for the API. */
export class HistoryError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}
/** One page of a chat's history as the API sends it. `supported: false` for a CLI Angelia cannot read yet. */
export type ChatHistory = HistoryPage & { session: string | null; supported: boolean };

/** inbound -> route -> gate -> command or turn -> deliver. One instance per daemon. */
/** The profile as one session runs it: its /model and /effort overrides on top. */
function withOverrides(p: Profile, row: SessionRow): Profile {
  return { ...p, ...(row.model ? { model: row.model } : {}), ...(row.effort ? { effort: row.effort as Profile['effort'] } : {}) };
}

/** The file and size of the messages told their turn joined other work (Orchestrator.joinedTold). */
const JOINED_TOLD_FILE = 'joined-told.json';
const JOINED_TOLD_MAX = 500;
/** One message, the same through a restart (no platform id is kept for every message): a hash of its chat,
 *  sender, time and text. */
function joinedId(i: Inbound): string {
  return createHash('sha256').update(JSON.stringify([i.platform, i.chat, i.thread ?? '', i.sender, i.at ?? 0, i.text])).digest('hex').slice(0, 32);
}

export class Orchestrator {
  readonly map: SessionMap;
  /** The lines posted into each chat past its agent (session/notes.ts). */
  private readonly notes: ChatNotes;
  private queue = new KeyedQueue();
  private brains = new Map<string, Brain>();
  /** Brains let go of without ending them (an idle reap): a tmux pane keeps running and the next
   *  message reattaches it by name. Kept here so that /new, /resume or a backend switch in between
   *  ends the pane too, instead of leaving it running with nobody to reach it. */
  private parked = new Map<string, Brain>();
  /** Panes let go of while a background task or teammate was open (name, and when): the pane reap
   *  keeps them, since a parked brain reads no more of them (TuiBrain.release). */
  private busyPanes = new Map<string, number>();
  /** A restart's pane the reap kept for its open tasks, and why: logged once (mayEndPane). */
  private keptPanes = new Map<string, string>();
  /** When each pane's transcript was first found unreadable (mayEndPane). */
  private unreadSince = new Map<string, number>();
  /** Sessions a handoff moved a chat away from while their turn ran, by session id. Their panes go on
   *  with nobody reading them until the turn is over, or `/resume` takes one back (handoff). */
  private background = new Map<string, { key: string; brain: Brain }>();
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
  private readonly now: () => number;
  /** One outbound bucket per platform: a busy Telegram chat must not slow WhatsApp down. */
  private rates = new Map<Platform, RateLimiter>();
  private unmatchedNotified = new Map<string, number>();
  /** The profiles, with the connectors their start named as blocked, whose owner heard that a start
   *  blocked fewer connectors than it drops (connectorsShort): set once the notice was sent. And the
   *  ones whose notice is on its way. */
  private connectorsShortTold = new Set<string>();
  private connectorsShortSending = new Set<string>();
  /** Drop lines per chat and reason: when the last one was written, and how many were held back since. */
  private drops = new Map<string, { at: number; held: number }>();
  /** Bumped every time a session is deliberately dropped (/stop, /new, /model, a resume). A turn
   *  that was running at the time sees its era go stale, and knows the failure it is about to
   *  report was the user pulling the plug rather than the agent crashing. */
  private era = new Map<string, number>();
  /** The era a handoff moved each chat to: a reader released in that era was taken by the handoff, not
   *  by /stop, /new or a model change, whose own reply already tells the chat. */
  private handoffEra = new Map<string, number>();
  /** The grants /restart last listed per chat, so /restart confirm accepts only what the owner saw. */
  private shownWider = new Map<string, string>();
  /** Answers a chat could not be sent, kept on disk: they go out with the next thing the chat is told,
   *  or when its platform is connected again (flushOwedOn). session/owed.ts has the caps. */
  private readonly owed: OwedStore;
  /** Chats whose kept answers are being sent right now: one sender at a time, so none goes twice. */
  private flushing = new Set<string>();
  /** Per chat, after its kept answers failed in a connect round: how many rounds failed in a row, when
   *  the next round may try it, and whether the platform refused it for good (flushOwedOn). */
  private owedRetry = new Map<string, { n: number; at: number; final: boolean }>();
  /** Kept answers sent, per platform, since the daemon started (the "back" line counts from it). */
  private lateSent = new Map<Platform, number>();
  private catalogs = new Map<string, { at: number; c: Catalog }>();
  /** Clients watching the chats live (the API's event stream), and the message each chat's running
   *  turn answers, so a permission answered from a client can tell the chat it was. */
  private listeners = new Set<ChatListener>();
  private running = new Map<string, Inbound>();
  /** Questions being answered per chat (`ask`), each in its own read-only copy. */
  private asking = new Map<string, number>();
  /** Every question being answered, to stop at shutdown. */
  private questions = new Set<AbortController>();
  /** tmux mode: per chat, the messages being typed into its running turn (intoTurn), as one chain, so
   *  they go in, or into the queue, in the order they came; and how many wait in it. */
  private intoTurnChain = new Map<string, Promise<void>>();
  /** Per chat, the messages typed into its running turn, in order, with the id of the `turn` event
   *  each got: answered by that turn (or the next one Claude Code runs for those it did not take). */
  private intoTurnTaken = new Map<string, { i: Inbound; turn: string }[]>();
  /** The messages that came through handle() as a chat's own turn: only such a running turn takes
   *  more messages (not a job's, a watch's, `angelia turn`'s, a peer's or the app's). */
  private chatTurns = new WeakSet<Inbound>();
  /** Each chat's running turn id, for the `turn` event of a message typed into it. */
  private turnIds = new Map<string, string>();
  /** Set at shutdown: a message waiting for a safe moment in the running turn is dropped, never typed. */
  private closingDown = false;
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
  private shown = new WeakSet<WaitingPermission>();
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

  constructor(private readonly cfg: Config, private readonly senders: Partial<Record<Platform, Sender>>, private readonly opts: OrchestratorOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.inQuota = new SenderQuota(undefined, this.now);
    const dir = opts.stateDir ?? join(homedir(), '.angelia');
    this.stateDir = dir;
    this.log = opts.log ?? (() => {});
    this.map = new SessionMap(join(dir, 'sessions.json'), (line) => this.log(line));
    this.notes = new ChatNotes(join(dir, 'posted-lines.json'), (line) => this.log(line));
    this.decisions = new DecisionLog(dir, { log: (line) => this.log(line), now: this.now });
    this.offered = new OfferedFile(dir, (line) => this.log(line));
    this.asksFile = new AsksFile(dir, (line) => this.log(line));
    this.recent = new RecentLog(dir, (line) => this.log(line));
    // session_brief off: messages kept by an earlier run go too.
    if (!cfg.defaults.session_brief) this.recent.drop();
    for (const a of this.asksFile.load()) {
      let m = this.restoredAsks.get(a.key);
      if (!m) this.restoredAsks.set(a.key, m = new Map());
      m.set(a.id, a);
      // A reply to its line before the pane offers it again is not a message for the agent.
      this.keepLines(a.key, a.id, a.lines.map((id) => ({ id })));
    }
    this.owed = new OwedStore(join(dir, KEPT_DIR, 'answers.json'), { log: (line) => this.log(line), now: this.now, routed: (key) => !!this.profileFor(key) });
    this.screen = new ScreenAsks({ panes: () => this.dialogPanes(), tell: (a) => this.tellScreen(a), log: (l) => this.log(l), env: () => this.childEnv().env });
  }

  async handle(raw: Inbound): Promise<void> {
    // The quote is someone else's text as much as the message is: cleaned the same way, so a `\r` in it
    // cannot start a line of its own when the turn is pasted into a pane.
    const i = { ...raw, text: cleanText(raw.text), ...(raw.senderName !== undefined ? { senderName: cleanText(raw.senderName) } : {}), ...(raw.quoted !== undefined ? { quoted: cleanText(raw.quoted) } : {}) };
    const g = gate(i, matchRoute(this.cfg, i));
    const key = sessionKey(i);
    if (!g.ok) {
      // An owner armed a profile for this chat's platform: the chat goes to it, whatever unmatched says.
      // The bot was just added here and the chat is being routed (joined): the message waits for that,
      // then goes through the gate again. Run, not awaited, from the queue: its own turn queues behind.
      if (g.reason === 'unmatched' && this.joining.has(key)) {
        return this.queue.enqueue(key, async () => { void this.handle(raw).catch((e: Error) => this.log(`handle error key=${key}: ${e.message}`)); });
      }
      if (g.reason === 'unmatched' && this.connectable(i)) return this.queue.enqueue(key, () => this.connect(i, key));
      return this.notRouted(i, key, g.reason);
    }
    const { route } = g;
    const profile = this.cfg.profiles[route.profile];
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
    const perm = parsePermissionReply(i.text);
    if (perm) {
      const b = this.brains.get(key);
      if (b?.hasPendingPermission(perm.id)) {
        if (!isOwner(i, route)) { this.log(`permission reply ignored key=${key} sender=${i.sender} reason=not-owner`); return this.reply(i, NOT_OWNER_LINE); }
        const full = this.askId(key, perm.id);
        if (b.answerPermission(perm.id, perm.allow)) this.answered(key, full ?? perm.id, perm.allow, 'chat', undefined, i.sender);
        else return this.reply(i, LATE_ANSWER_LINE);
        return;
      }
    }
    // "no <id> <reason>", or "no, <reason>" as a reply to the request's own message: a refusal whose
    // words reach the agent (denyMessage). Only for a request open here, and only from an owner;
    // anything else is a message like any other.
    const why = perm || i.media.length ? null : parseDenyReason(i.text);
    if (why && await this.denyWithReason(i, key, route, why)) return;
    // No await for any other message: its place in the chat's queue is taken at once, as before.
    const word = perm || i.media.length ? null : parseBareAnswer(i.text, i.botMentions);
    if (word !== null && await this.bareAnswer(i, key, route, word)) return;
    const cmd = parseCommand(i.text);
    if (cmd && OWNER_COMMANDS.has(cmd.name) && !isOwner(i, route)) {
      this.log(`${cmd.name} refused key=${key} sender=${i.sender} reason=not-owner`);
      return this.reply(i, NOT_OWNER_LINE);
    }
    if (cmd?.name === 'sh') return this.shell(i, key, route.profile, profile, cmd.script);
    if (cmd) return this.command(i, key, route.profile, cmd, isOwner(i, route));
    // A slash at the start goes to the CLI as its own command (`/compact`, `/clear`, `/add-dir`, a
    // custom one) only from an owner, or for a command the profile opens to everyone. From anyone else
    // it is a message like any other, in the envelope: in tmux mode the CLI's commands reach plugins,
    // MCP, permissions and the user-wide default model.
    const bare = isAgentCommand(i) && (isOwner(i, route) || profile.agent_commands.includes(agentCommandName(i.text)));
    if (isAgentCommand(i) && !bare) this.log(`agent command sent as text key=${key} sender=${i.sender} reason=not-owner`);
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
    const into = this.intoTurn(i, key, route.profile, profile, bare);
    if (into) { await into; return; }
    this.chatTurns.add(i);
    await this.queue.enqueue(key, () => this.turn(i, key, route.profile, { bare }), { inbound: i, bare } satisfies AdoptWaiting);
  }

  private async command(i: Inbound, key: string, profileName: string, cmd: NonNullable<ReturnType<typeof parseCommand>>, owner: boolean): Promise<void> {
    switch (cmd.name) {
      case 'help': return this.reply(i, HELP);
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
      case 'status': return this.reply(i, this.statusOf(key, profileName, owner));
      case 'new': { const n = this.queue.drop(key); const r = this.dropResend(key, 'new session'); return this.reply(i, await this.newSession(key) + waitingDropped(n) + (r ? ' The message set to go again at the limit\'s reset will not.' : '')); }
      case 'stop': { const n = this.queue.drop(key); const r = this.dropResend(key, 'stopped'); return this.reply(i, await this.stop(key) || n || r ? 'Stopped.' + waitingDropped(n) + (r ? ' The message set to go again at the limit\'s reset will not.' : '') : 'Nothing running.'); }
      case 'model': return this.modelCommand(i, key, profileName, cmd.value);
      case 'effort': return this.effortCommand(i, key, profileName, cmd.value);
      case 'backend': return this.backendCommand(i, key, profileName, cmd.value);
      case 'resend': return this.reply(i, this.resendCommand(key, cmd.value));
      case 'log': return this.reply(i, this.logCommand(key, profileName, cmd.value));
      case 'always': return this.reply(i, await this.alwaysCommand(i, key, profileName, cmd.value));
      case 'resume': {
        if (!cmd.selector) return this.reply(i, resumeListText(this.map, key));
        await this.dropBrain(key);
        const row = this.map.setActive(key, cmd.selector);
        if (!row) return this.reply(i, 'No such session.');
        const bg = this.background.get(row.id);
        if (!bg || bg.key !== key || !bg.brain.follow) return this.reply(i, `Resumed ${row.id.slice(0, 8)} · ${row.label || '(no label)'}`);
        // Its turn still runs: read it here again, so a waiting permission can be answered and the answer arrives.
        this.background.delete(row.id);
        this.map.setBackground(key, row.id, null);
        const follow = bg.brain.follow();
        this.brains.set(key, bg.brain);
        this.log(`background taken back key=${key} session=${row.id.slice(0, 8)}`);
        await this.reply(i, `Resumed ${row.id.slice(0, 8)} · ${row.label || '(no label)'}. Its turn is still running; the answer comes here.`);
        return this.queue.enqueue(key, () => this.turn(i, key, profileName, { follow }));
      }
    }
  }

  /** `owner`: also the line that resumes a Claude Code session at a terminal. It names folders on
   *  this machine, and /status is open to everyone in a group. */
  private statusOf(key: string, profileName: string, owner: boolean): string {
    const row = this.map.getActive(key);
    const p = this.cfg.profiles[profileName];
    const terminal = owner && row?.started && p && (row.backend ?? p.backend) === 'claude-code'
      ? claudeTerminalLine(withOverrides(p, row), row.id, undefined, this.terminalMcp(profileName, p.cwd))
      : undefined;
    const off = this.brains.get(key)?.midturnOff;
    const b = this.brains.get(key);
    const backend = row?.backend ?? p?.backend;
    // The plan's usage and a set resend are the owner's to see: /status is open to a group's members.
    const usage = owner ? (b?.alive ? b.usage : undefined) ?? this.usage.get(`${profileName} ${backend}`) : undefined;
    const resend = owner && this.resends.get(key)?.timer ? `\nYour message goes again at ${clockAt(this.resends.get(key)!.at)}, when the usage limit resets (/resend off cancels).` : '';
    return statusText(this.map, key, profileName, b?.alive ?? false, this.queue.queued(key), terminal) + (off ? `\nMid-turn messages: ${off}.` : '') + (usage ? `\n${usageLine(usage)}` : '') + resend;
  }

  private async newSession(key: string): Promise<string> {
    await this.dropBrain(key);
    // A fresh start is what /new asks for: no brief of the old conversation, and none of its messages kept.
    this.briefs.delete(key);
    this.recent.forget(key);
    // Answers the hourly cap held back are the old conversation's: sent later, they would land in the
    // new one. A /stop keeps them (the conversation goes on at the next message).
    const held = this.held.get(key);
    if (held) { this.held.delete(key); this.log(`held answers dropped key=${key} reason=new-session count=${held.list.length}`); }
    return `New session ${this.map.startNew(key).id.slice(0, 8)} started.`;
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
      void this.told(r.i, 'The usage limit has reset: your message goes to the agent again now.').catch(() => {});
      void this.queue.enqueue(key, () => this.turn(r.i, key, r.name, {}), { inbound: r.i, bare: false } satisfies AdoptWaiting).catch((e) => this.log(`resend failed key=${key}: ${(e as Error).message}`));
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
      const entry = { i: r.i, name: r.name, at: r.at };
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
    return dailyCapLine(profile.max_auto_approvals_per_day ?? this.cfg.defaults.max_auto_approvals_per_day, name);
  }

  /** /log [N]: the chat's last permission decisions from the decision log, newest last. */
  private logCommand(key: string, name: string, value?: string): string {
    const n = Math.min(Math.max(Number.parseInt(value ?? '', 10) || 15, 1), 50);
    const rows = this.decisions.recent(name, key, n);
    if (!rows.length) return 'No permission decisions in this chat yet.';
    return [`Last ${rows.length} permission decision${rows.length === 1 ? '' : 's'} in this chat:`, ...rows.map((e) => logLine(e))].join('\n');
  }

  /**
   * The brief this turn starts with, if any (defaults.session_brief): one set for the chat (/backend), or,
   * for a Claude Code session about to start with no transcript anywhere (the brain then starts it fresh
   * under the same id, LOST_SESSION_LINE), the chat's last messages. Taken once.
   */
  private takeBrief(key: string, row: SessionRow, profile: Profile, cold: boolean): string | undefined {
    if (!this.cfg.defaults.session_brief) { this.briefs.delete(key); return undefined; }
    if (this.briefs.has(key) && !this.recent.of(key).length) { this.briefs.delete(key); return undefined; }
    const why = this.briefs.get(key);
    if (why) {
      // Kept until a turn that carries it answers (runTurn): a turn that fails takes it again next time.
      const set = briefText(this.recent.of(key), why);
      if (set) this.log(`session brief key=${key} reason=set items=${this.recent.of(key).length}`);
      return set || undefined;
    }
    if (!cold || !row.started || (row.backend ?? profile.backend) !== 'claude-code' || !this.opts.transcripts) return undefined;
    const root = this.opts.transcripts === true ? projectsDir() : this.opts.transcripts;
    if (findTranscripts(row.id, root).length) return undefined;
    const brief = briefText(this.recent.of(key), 'the earlier conversation was not found on disk');
    if (brief) this.log(`session brief key=${key} reason=lost-transcript items=${this.recent.of(key).length}`);
    return brief || undefined;
  }

  /** End the chat's agent, and with it any turn it runs. False when nothing was running. */
  private async stop(key: string): Promise<boolean> {
    if (!this.brains.get(key)?.alive) return false;
    await this.dropBrain(key);
    return true;
  }

  /** tmux mode: the chat's message may go into the turn that runs now (TuiBrain.absorb). Only a message
   *  for the model (no command), to a plain chat turn of the same chat, with nothing waiting before it. */
  private intoTurnAllowed(i: Inbound, key: string, profile: Profile, bare: boolean): boolean {
    if (!profile.tui || profile.midturn === false || bare || i.surface === 'app') return false;
    const r = this.running.get(key);
    // Only a turn of the chat's own: one typed in the desk app, a job's, a watch's, `angelia turn`'s or
    // another profile's is not this chat's conversation (and may answer [SILENT] to all of it).
    if (!r || !this.chatTurns.has(r) || r.surface === 'app' || r.sender === 'profile' || r.sender === 'local') return false;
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
  private intoTurn(i: Inbound, key: string, name: string, profile: Profile, bare: boolean): Promise<unknown> | null {
    const prev = this.intoTurnChain.get(key);
    if (!prev && !this.intoTurnAllowed(i, key, profile, bare)) return null;
    // Held in the queue's count while it waits: /stop and /new take it back as they take back a queued
    // turn, and their reply counts it; at shutdown it is dropped (closingDown).
    const held = this.queue.hold(key, { inbound: i, bare } satisfies AdoptWaiting);
    const step = (prev ?? Promise.resolve()).then(async (): Promise<{ run?: Promise<unknown> }> => {
      try {
        // At a stop, before the cut is made, it waits held, so cutTurns carries it (untilCut).
        const gone = async (): Promise<boolean> => {
          // Checked again after each wait: one that began before the stop must still wait for the cut.
          do await this.untilCut(); while (this.closingDown && !this.cutDone);
          if (held.dropped && this.carried.has(i)) { this.log(`restart: a message waiting for the running turn goes to the next daemon key=${key}`); return true; }
          if (this.closingDown || this.stopping) { this.log(`shutdown: a message waiting for the running turn dropped key=${key}`); return true; }
          if (held.dropped) { this.dropped(key, 'reason=stopped-while-waiting-for-the-turn'); return true; }
          return false;
        };
        if (await gone()) return {};
        const b = this.brains.get(key);
        const into = this.running.get(key) ? this.turnIds.get(key) : undefined;
        if (this.intoTurnAllowed(i, key, profile, bare) && b?.absorb && await b.absorb(agentText(i, false), this.msgId(i))) {
          this.log(`message went into the running turn key=${key} sender=${i.sender}`);
          // The turn ended as Claude Code took it: no turn here answers it, and an entry kept now would be
          // taken for the next turn's. Claude Code runs it as a turn of its own; the reader between turns
          // sends that answer (an unasked one).
          if (!this.running.get(key) || this.turnIds.get(key) !== into) { this.log(`midturn: the turn ended as the message was taken; its answer comes as an unasked one key=${key}`); return {}; }
          const turn = i.turnId ?? randomUUID();
          let taken = this.intoTurnTaken.get(key);
          if (!taken) this.intoTurnTaken.set(key, taken = []);
          taken.push({ i: { ...i, turnId: turn }, turn });
          // The clients show it as a message of the turn it went into; its answer is that turn's.
          this.emit(key, { type: 'turn', turn, text: i.text, sender: i.senderName ?? i.sender, surface: 'chat', queued: this.queue.queued(key), ...(into ? { into } : {}) });
          return {};
        }
        if (await gone()) return {};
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
   * - With no reply, only where the word can be meant for nobody but Angelia: a private chat, or a
   *   message that mentions the bot. Then: not while a request of
   *   the chat ended a moment ago without the chat's answer (BARE_AFTER_CLOSE_MS); not with several
   *   open; and only when the one open was in the chat BARE_ANSWER_MIN_MS before the word was sent, by
   *   the platform's time for the message (none: not taken). What it was taken for is said back.
   */
  private async bareAnswer(i: Inbound, key: string, route: Route, allow: boolean): Promise<boolean> {
    if (!isOwner(i, route)) return false;
    const waiting = () => { const b = this.brains.get(key); return [...(this.asks.get(key)?.values() ?? [])].filter((a) => b?.hasPendingPermission(a.id)); };
    const take = async (ask: WaitingPermission) => {
      if (this.brains.get(key)?.answerPermission(ask.id, allow)) { this.answered(key, ask.id, allow, 'chat', undefined, i.sender); return true; }
      await this.reply(i, LATE_ANSWER_LINE);
      return false;
    };
    if (i.reply || i.quoted !== undefined) {
      const id = i.reply?.ours && i.reply.id !== undefined ? this.lines.get(key)?.get(i.reply.id) : undefined;
      if (id === undefined) return false;
      const ask = waiting().find((a) => a.id === id);
      if (ask) await take(ask);
      else { this.log(`permission reply ignored key=${key} reason=replied-to-request-not-open id=${shortId(id)}`); await this.reply(i, LATE_ANSWER_LINE); }
      return true;
    }
    const open = () => waiting().filter((a) => this.posted.has(a));
    const recent = () => this.justClosed(key);
    // Requests kept from before a restart that the session has not offered again yet are open too: a
    // bare word may be meant for one of them, so it is never passed to the agent, nor taken for another.
    const kept = [...(this.restoredAsks.get(key)?.values() ?? [])].filter((a) => this.asksFile.fresh(a));
    if (!open().length && !recent() && !kept.length) return false;
    // In a group a bare word may be said to someone, and is not Angelia's unless it names her.
    if (i.isGroup && !i.mentioned) return false;
    if (kept.length && !recent()) {
      const all = [...open(), ...kept];
      if (all.length > 1) { await this.reply(i, whichOneLine(all)); return true; }
      this.log(`permission reply ignored key=${key} reason=kept-request-not-offered-again id=${shortId(kept[0].id)}`);
      await this.reply(i, KEPT_NOT_AGAIN_LINE);
      return true;
    }
    const now = open();
    if (recent()) {
      this.log(`permission reply ignored key=${key} reason=a-request-just-ended`);
      await this.reply(i, afterCloseLine(now.length > 0, !!this.senders[i.platform]?.askDone));
      return true;
    }
    if (!now.length) return false;
    if (now.length > 1) { await this.reply(i, whichOneLine(now)); return true; }
    const at = this.posted.get(now[0])!;
    if (at.noBare) {
      this.log(`permission reply ignored key=${key} reason=request-beside-one-that-ended id=${shortId(now[0].id)}`);
      await this.reply(i, followsCloseLine(!!this.senders[i.platform]?.askDone));
      return true;
    }
    // The message's time by its platform, never later than now (a clock ahead of ours), against the
    // line's time by the same platform where the send gave it: that is in whole seconds, so the line
    // counts as there from the end of its second. With no time on the message, nothing says when it
    // was typed: not taken.
    if (i.at === undefined || Math.min(i.at, Date.now()) - (at.platform !== undefined ? at.platform + 999 : at.local) < (this.opts.bareAnswerMinMs ?? BARE_ANSWER_MIN_MS)) {
      this.log(`permission reply ignored key=${key} reason=${i.at === undefined ? 'message-has-no-time' : 'request-just-posted'} id=${shortId(now[0].id)}`);
      await this.reply(i, READ_FIRST_LINE);
      return true;
    }
    // The word named no request: the chat is told which one it was taken for.
    if (await take(now[0])) await this.reply(i, answeredLine(allow, now[0])).catch((e) => this.log(`permission receipt failed key=${key} ${(e as Error).message}`));
    return true;
  }

  /** A refusal with a reason (handle): true when it answered a request, or was told why it did not. */
  private async denyWithReason(i: Inbound, key: string, route: Route, why: { id?: string; reason: string }): Promise<boolean> {
    const b = this.brains.get(key);
    let id: string | undefined;
    if (why.id !== undefined) {
      if (!b?.hasPendingPermission(why.id)) return false;
      id = why.id;
    } else {
      // No id: only as a reply to a request's own line.
      if (!i.reply?.ours || i.reply.id === undefined) return false;
      id = this.lines.get(key)?.get(i.reply.id);
      if (id === undefined) return false;
    }
    if (!isOwner(i, route)) {
      if (why.id === undefined) return false;
      this.log(`permission reply ignored key=${key} sender=${i.sender} reason=not-owner`);
      await this.reply(i, NOT_OWNER_LINE);
      return true;
    }
    const full = this.askId(key, id) ?? id;
    if (b?.hasPendingPermission(id) && b.answerPermission(id, false, { message: denyMessage(why.reason) })) {
      this.log(`permission denied with a reason key=${key} id=${shortId(full)} chars=${why.reason.length}`);
      this.answered(key, full, false, 'chat', why.reason, i.sender);
      // pi, grok and agy take no words with a no: the agent hears a plain denial.
      const backend = this.map.getActive(key)?.backend ?? this.cfg.profiles[route.profile]?.backend;
      if (backend && backend !== 'claude-code' && backend !== 'codex') await this.reply(i, `Denied. The reason was not passed on: ${LABELS[backend as BackendName] ?? backend} takes no words with a no, so the agent heard a plain denial.`).catch(() => {});
      return true;
    }
    await this.reply(i, LATE_ANSWER_LINE);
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
    const tell = (line: string) => this.notify(key, line).catch((e) => this.log(`app command note failed key=${key} ${(e as Error).message}`));
    this.log(`app command key=${key} ${name}`);
    switch (name) {
      case 'status': return this.statusOf(key, profile, true);
      case 'new': {
        const n = this.queue.drop(key);
        this.dropResend(key, 'new session from the desk app');
        const said = await this.newSession(key);
        await tell(`${said.slice(0, -1)} from the desk app.${waitingDropped(n)}`);
        return said + waitingDropped(n);
      }
      case 'stop': {
        const chatTurn = this.running.get(key)?.surface !== 'app' && this.running.has(key);
        const n = this.queue.drop(key);
        const r = this.dropResend(key, 'stopped from the desk app');
        if (!await this.stop(key) && !n && !r) return 'Nothing running.';
        if (chatTurn || n) await tell('Stopped from the desk app.' + waitingDropped(n));
        return 'Stopped.' + waitingDropped(n);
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
      if (!this.cfg.onboard?.owners.includes(i.sender)) { this.dropped(key, `reason=unmatched-not-owner sender=${i.sender}`); return; }
      if (i.isGroup && !i.mentioned && this.cfg.onboard?.mention !== 'any') { this.dropped(key, 'reason=unmatched-not-mentioned'); return; }
      // An arm waits for this platform's next new chat: an owner's unmentioned line in a group the bot is
      // in must neither take it (connectable) nor make a new profile instead (review fix C1).
      if (i.isGroup && !i.mentioned && this.armedFor(i.platform)) { this.dropped(key, 'reason=unmatched-armed-not-mentioned'); return; }
      return inQueue ? this.onboard(i, key) : this.queue.enqueue(key, () => this.onboard(i, key));
    }
    // The sender is named when it is the reason, so an allow list missing someone can be fixed.
    this.dropped(key, `reason=${reason}${reason === 'sender' ? ` sender=${i.sender}` : ''}`);
    if (reason === 'unmatched' && this.cfg.defaults.unmatched === 'reply') await this.notifyUnmatched(i);
  }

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
    if (!a || !a.owners.includes(i.sender)) return false;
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
    this.log(`onboarded key=${key} profile=${made.name}`);
    const name = made.name;
    void made.git?.then((g) => this.log(`onboard git key=${key} profile=${name} ${g}`));
    await this.reply(i, `New chat. I made a profile for it, named ${made.name}. Its agent will ask what this chat is for.`);
    return this.turn(i, key, made.name, { preface: made.prompt });
  }

  /** The backend's catalog, asked of the CLI at most every ten minutes. Kept per profile: a CLI lists
   *  the models its keys reach, and each profile is given its own keys. */
  private async catalogFor(profileName: string, key?: string): Promise<Catalog> {
    const p = this.cfg.profiles[profileName];
    const bin = this.binFor(p);
    const k = `${profileName} ${p.backend} ${bin ?? ''}`;
    // agy: the running session's own list, when this chat has one (no `agy models` run), kept as the
    // catalog: /model and /effort end the session, and the next command still has the list.
    if (p.backend === 'agy' && key) {
      const b = this.brains.get(key) ?? this.parked.get(key);
      const ids = (b as { availableModels?: string[] } | undefined)?.availableModels;
      if (ids?.length) { const c = agyCatalogFromIds(ids); this.catalogs.set(k, { at: Date.now(), c }); return c; }
    }
    const hit = this.catalogs.get(k);
    if (hit && Date.now() - hit.at < CATALOG_MS) return hit.c;
    const c = await (this.opts.catalog ?? askCatalog)(p.backend, bin, this.childEnv(profileName).env);
    if (c.models.length) this.catalogs.set(k, { at: Date.now(), c });
    return c;
  }

  /** What this chat runs with now, and where that comes from. */
  private current(key: string, profileName: string, what: 'model' | 'effort'): { value?: string; from: string } {
    const row = this.map.getActive(key);
    if (row?.[what]) return { value: row[what], from: 'this session' };
    const v = this.cfg.profiles[profileName]?.[what];
    return v ? { value: v, from: `profile ${profileName}` } : { from: 'default' };
  }

  private async modelCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> {
    const p = this.cfg.profiles[profileName];
    const c = await this.catalogFor(profileName, key);
    const cli = LABELS[p.backend];
    if (!value) {
      const cur = this.current(key, profileName, 'model');
      const def = c.models.find((m) => m.isDefault)?.id;
      const now = cur.value ? `${cur.value} (${cur.from})` : `${cli}'s default${def ? `, ${def}` : ''}`;
      const list = c.models.length ? c.models.map((m) => `• ${m.id}${m.isDefault ? ' (default)' : ''}`).join('\n') : `(${cli} did not list its models)`;
      return this.reply(i, [`Model: ${now}`, '', `${cli} models:`, list, ...(c.note ? [c.note] : []), '', 'Set for this session: /model <name>. Back to the profile\'s: /model default'].join('\n'));
    }
    const clear = /^(default|reset|none)$/i.test(value);
    // agy: a full id names its effort too (gemini-x-low); the model is the id without it, and the effort
    // it names is set with it, as /effort would.
    let effort: string | undefined;
    if (p.backend === 'agy' && !clear) {
      const m = /^(.+)-(low|medium|high|xhigh)$/.exec(value);
      if (m && (c.anyModel || c.models.some((x) => x.id === m[1]))) { value = m[1]; effort = m[2]; }
    }
    if (!clear && !c.anyModel && !c.models.some((m) => m.id === value)) {
      return this.reply(i, `${cli} has no model ${value}. Choose one of: ${c.models.map((m) => m.id).join(', ')}.`);
    }
    if (effort) {
      const { levels } = effortsFor(c, value);
      if (!levels.includes(effort)) return this.reply(i, `${cli} has no ${value} at effort ${effort}. Its efforts: ${levels.join(', ')}.`);
    }
    this.map.ensureActive(key);
    this.map.setOverride(key, { model: clear ? null : value, ...(effort ? { effort } : {}) });
    await this.dropBrain(key); // the next message respawns with the override; the session id is kept
    return this.reply(i, clear ? 'model back to the profile default.' : `model set to ${value}${effort ? ` at effort ${effort}` : ''} for this session.`);
  }

  private async effortCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> {
    const p = this.cfg.profiles[profileName];
    const c = await this.catalogFor(profileName, key);
    const model = this.current(key, profileName, 'model').value;
    const { levels, defaultLevel } = effortsFor(c, model);
    const forWhat = model ?? c.models.find((m) => m.isDefault)?.id ?? `${LABELS[p.backend]}'s default model`;
    if (!value) {
      const cur = this.current(key, profileName, 'effort');
      const list = levels.map((l) => `${l}${l === defaultLevel ? ' (default)' : ''}`).join(', ');
      return this.reply(i, [`Effort: ${cur.value ? `${cur.value} (${cur.from})` : `the default${defaultLevel ? `, ${defaultLevel}` : ''}`}`, `Levels for ${forWhat}: ${list}`, '', 'Set for this session: /effort <level>. Back to the profile\'s: /effort default'].join('\n'));
    }
    const clear = /^(default|reset|none)$/i.test(value);
    const level = value.toLowerCase();
    if (!clear && !levels.includes(level)) return this.reply(i, `effort for ${forWhat} is one of ${levels.join(', ')}, or default.`);
    this.map.ensureActive(key);
    this.map.setOverride(key, { effort: clear ? null : level });
    await this.dropBrain(key);
    return this.reply(i, clear ? 'effort back to the profile default.' : `effort set to ${level} for this session.`);
  }

  private async backendCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> {
    const p = this.cfg.profiles[profileName];
    const installed = (b: BackendName) => !!(this.opts.bins?.[b] ?? locateBin(backendBin(p, b), this.opts.env ?? process.env));
    const others = this.cfg.routes.filter((r) => r.profile === profileName).length - 1;
    if (!value) {
      const rows = SWITCHABLE.map((b) => `• ${b} (${LABELS[b]})${b === p.backend ? ' — now' : installed(b) ? '' : ' — not installed'}`);
      return this.reply(i, [`Backend of profile ${profileName}: ${p.backend} (${LABELS[p.backend]})`, '', ...rows, '', `Switch: /backend <name>. It changes the profile${others > 0 ? ` for all ${others + 1} chats that use it` : ''} and starts a fresh session.`].join('\n'));
    }
    const b = value.toLowerCase() as BackendName;
    if (!SWITCHABLE.includes(b)) return this.reply(i, `No backend ${value}. Choose one of: ${SWITCHABLE.join(', ')}.`);
    if (b === p.backend) return this.reply(i, `Profile ${profileName} already runs on ${LABELS[b]}.`);
    if (!installed(b)) return this.reply(i, `${LABELS[b]} is not installed on this computer, so nothing changed.`);
    if (!this.opts.switchBackend) return this.reply(i, 'This daemon cannot change the routing table. Edit backend in routing.yaml, then angelia compile and angelia restart.');
    const from = p.backend;
    let done: Switched;
    try { done = await this.opts.switchBackend(profileName, b); }
    catch (e) {
      this.log(`backend switch failed key=${key} profile=${profileName} to=${b} ${(e as Error).message}`);
      // A fixed line: the error can hold a pid (a lock) or a path (an fs error). The log has it.
      return this.reply(i, BACKEND_FAILED_LINE);
    }
    this.log(`backend switched key=${key} profile=${profileName} to=${b} sender=${i.sender}`);
    // Every chat on this profile: its running CLI is the old one. Each starts on the new one at its next message.
    const chats = new Set(this.cfg.routes.filter((r) => r.profile === profileName).map((r) => `${r.platform}:${r.chat}`));
    for (const k of new Set([...this.brains.keys(), ...this.parked.keys()])) {
      const s = parseSessionKey(k);
      if (chats.has(`${s.platform}:${s.chat}`)) await this.dropBrain(k);
    }
    // A session not started yet is reused at the next message: its /model and /effort were for the old CLI.
    for (const k of this.map.keys()) {
      const s = parseSessionKey(k);
      if (chats.has(`${s.platform}:${s.chat}`) && !this.map.getActive(k)?.started) this.map.setOverride(k, { model: null, effort: null });
    }
    const row = this.map.startNew(key);
    // Each chat's new session on the new CLI starts with that chat's last messages (session_brief).
    if (this.cfg.defaults.session_brief) {
      for (const k of this.recent.keys()) {
        const s = parseSessionKey(k);
        if (!chats.has(`${s.platform}:${s.chat}`)) continue;
        if (this.recent.of(k).length) this.briefs.set(k, `the profile moved from ${LABELS[from]} to ${LABELS[b]} (/backend)`);
      }
    }
    return this.reply(i, [
      `Profile ${profileName} now runs on ${LABELS[b]}. New session ${row.id.slice(0, 8)} started.${this.briefs.has(key) ? ' Its first turn gets the last messages of this chat as a brief.' : ''}`,
      ...(done.removed.length ? [`Taken off the profile, they belonged to ${LABELS[from]}: ${done.removed.join(', ')}.`] : []),
      ...(done.restored.length ? [`Put back on the profile, as it was on ${LABELS[b]} before: ${done.restored.join(', ')}.`] : []),
      ...(others > 0 ? [`${others} other chat${others > 1 ? 's on this profile switch' : ' on this profile switches'} at their next message.`] : []),
      // The switch takes the model off, and pi's own default provider may have no login here.
      ...(b === 'pi' ? ['Pick a model with /model: pi\'s own default may be a provider with no login here.'] : []),
      ...(b === 'agy' ? [AGY_LACKS, AGY_TOKEN_NOTE] : []),
      ...done.notes.map((n) => `Note: ${n}`),
    ].join('\n'));
  }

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

  private async brainFor(key: string, name: string): Promise<Brain> {
    const b = this.brains.get(key);
    if (b?.alive) return b;
    const next = this.makeBrain(key, name, this.map.ensureActive(key, '', this.cfg.profiles[name].backend));
    next.start();
    this.brains.set(key, next);
    this.parked.delete(key); // the same pane, reattached by name
    return next;
  }

  /** The MCP launch from a Claude profile's guard and the compile's settings file of it, for the
   *  terminal line (so it names no address); nothing when the guard has none. */
  private terminalMcp(name: string, cwd: string): { mcp?: McpLaunch; settingsFile?: string } {
    const state = this.opts.stateDir ?? join(homedir(), '.angelia');
    const mcp = guardMcpLaunch(state, name, cwd);
    return mcp ? { mcp, settingsFile: launchSettingsFile(state, name, mcp.settings) } : {};
  }

  /** A brain for one session of a chat, with its listeners, not started. */
  private makeBrain(key: string, name: string, row: SessionRow): Brain {
    const profile = this.cfg.profiles[name];
    const effective = withOverrides(profile, row);
    const env = this.childEnv(name);
    // The chat's own API token is a secret like the capability ones: in tmux mode it reaches the
    // pane through the private file, never a command line.
    const api = this.opts.sessionToken?.(key);
    const state = this.opts.stateDir ?? join(homedir(), '.angelia');
    // The MCP launch from the guard, never from the record in the agent's own folder (connectors fix2 N1),
    // and its keys by a file in the state folder, so print mode's command line names no address.
    const mcp = profile.backend === 'claude-code' ? guardMcpLaunch(state, name, effective.cwd) : undefined;
    const b = createBrain(effective, { id: row.id, started: row.started }, {
      bin: this.binFor(profile), env: { ...env.env, ANGELIA_SESSION_KEY: key, ...(api ? { ANGELIA_API_TOKEN: api } : {}) },
      hostEnv: this.childEnv().env, granted: api ? [...env.granted, 'ANGELIA_API_TOKEN'].sort() : env.granted, withheld: env.withheld,
      permissionTimeoutMs: this.cfg.defaults.permission_timeout_minutes * 60_000,
      system: this.opts.selfPrompt?.(name),
      projectsDir: this.opts.transcripts === true ? projectsDir() : this.opts.transcripts,
      apiSocket: join(this.opts.stateDir ?? join(homedir(), '.angelia'), API_SOCKET),
      profileName: name,
      stateOpen: stateOpenPaths(this.cfg, name, this.opts.stateDir ?? join(homedir(), '.angelia')),
      ...(profile.backend === 'claude-code' ? { mcp, mcpSettingsFile: mcp ? launchSettingsFile(state, name, mcp.settings) : undefined } : {}),
      // Only a session that may take messages into a running turn gets the PreToolUse hook (intoTurnAllowed).
      midturn: profile.tui && profile.midturn !== false,
      ...(this.opts.blockedCheckMs !== undefined ? { blockedCheckMs: this.opts.blockedCheckMs } : {}),
    });
    b.on('log', (line: string) => this.log(`${line} key=${key}`));
    b.on('connectors-short', (text: string, blocked: string[] = []) => this.connectorsShort(name, text, blocked));
    // A prompt nobody answered is denied; the chat hears it, or the turn just seems to go wrong.
    b.on('permission-timeout', (id: string) => {
      this.log(`permission timed out key=${key} id=${id.slice(0, 8)}`);
      this.answered(key, id, false, 'timeout');
      // An app turn's request was never in the chat, so neither is its timeout; the client has the event.
      if (this.running.get(key)?.surface === 'app') return;
      void this.notify(key, `${PERMISSION_TIMEOUT_LINE} (${shortId(id)})`).catch((e) => this.log(`permission timeout note: ${(e as Error).message}`));
    });
    // tmux mode, between turns: an answer no turn waits for (a late one, or to a turn the agent started itself).
    b.on('unasked', (a: UnaskedAnswer) => { void this.unasked(key, a); });
    // tmux mode, between turns: a permission of a turn the agent started by itself goes the profile's
    // way, as one in a chat turn does (TuiBrain.betweenTurns).
    b.on('self-permission', (e: SelfPermission) => { void this.selfPermission(key, b, e).catch((err) => this.log(`permission between turns failed key=${key} ${(err as Error).message}`)); });
    b.on('self-permission-answered', (e: { id: string; allow: boolean }) => {
      if (!this.asks.get(key)?.has(e.id)) return;
      this.answered(key, e.id, e.allow, 'terminal');
      void this.notify(key, `Permission ${e.allow ? 'allowed' : 'denied'} in the Claude app or the pane.`, undefined, { source: null }).catch((err) => this.log(`permission note failed key=${key} ${(err as Error).message}`));
    });
    return b;
  }

  /**
   * A permission request between the chat's turns of a turn nobody typed here (TuiBrain.betweenTurns),
   * with what ties that turn to the chat (`e.work`). The pane is the chat's session, so the levels
   * decide a turn tied to the chat's own work as in a chat turn: refuse and approve at once (the same
   * caps per turn), ask in the chat, where only an owner answers (yes <id>, a bare word, a button). Work
   * a peer's turn started (sender `profile`, as in runTurn) is refused at once but never approved: it is
   * asked. A turn nothing ties to the chat's work (a scheduled prompt, another session's message, one
   * the hook could not place: it may be the owner's own in the Claude app) is always asked, under its
   * own line; the levels act on it at once neither way.
   */
  private async selfPermission(key: string, b: Brain, e: SelfPermission): Promise<void> {
    const profile = this.profileFor(key);
    if (!profile) { b.answerPermission(e.id, false); this.log(`permission between turns denied key=${key} tool=${e.tool} reason=not-routed`); return; }
    const name = this.profileName(key) ?? '';
    const d = decide(permissionPolicy(profile), e.request, { cwd: profile.cwd });
    const turn = e.work === 'chat' ? 'a turn the agent started by itself' : e.work === 'peer' ? 'a turn tied to a peer\'s work' : 'a turn nothing ties to the chat\'s work';
    const by = `${d.rule ? `by=${d.rule}` : `by=default ${d.level}${d.unchecked ? ', rules not checkable on this request' : ''}`} (between turns, ${turn})`;
    let n = this.selfCounts.get(key);
    if (!n || n.turn !== e.turn) this.selfCounts.set(key, n = { turn: e.turn, approved: 0, denied: 0 });
    let capped = false;
    const chat = this.chatOf(key);
    if (e.work === 'none') { if (d.level !== 'ask') this.log(`permission asked key=${key} tool=${e.tool} ${by}: nothing ties it to the chat's work, so the levels do not ${d.level} it at once`); }
    else if (d.level === 'refuse') {
      if (++n.denied > AUTO_DENY_MAX) {
        this.log(`permission auto-denied ${AUTO_DENY_MAX} times key=${key} between turns: session stopped`);
        await this.stop(key);
        await this.told(chat, autoDenyCapLine(AUTO_DENY_MAX)).catch(() => {});
        return;
      }
      if (b.answerPermission(e.id, false, { message: AUTO_DENY_MESSAGE })) { this.log(`permission auto-denied key=${key} tool=${e.tool} ${by}`); this.decisions.add(name, { key, decision: 'refused', tool: e.tool, what: e.preview, by: 'rule, between turns', ...(d.rule ? { rule: d.rule } : {}) }); this.denied.add(key); }
      else {
        this.log(`permission auto-deny failed key=${key} tool=${e.tool}: no hook waits for it (between turns)`);
        await this.reply(chat, AUTO_DENY_FAILED_LINE).catch((err) => this.log(`notice failed key=${key} ${(err as Error).message}`));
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
    const meta: AskMeta = { name, plain: !d.rule && d.level === 'ask', sig: sigOf(e), kind: alwaysKind(e.request), turn: `self ${e.turn}` };
    if (await this.joinDuplicate(key, e, meta, chat)) return;
    let open = this.asks.get(key);
    if (!open) this.asks.set(key, open = new Map());
    const ask: WaitingPermission = { key, at: new Date().toISOString(), id: e.id, tool: e.tool, preview: e.preview, ...(e.detail ? { detail: e.detail } : {}) };
    open.set(e.id, ask);
    this.askMeta.set(ask, meta);
    this.emit(key, { type: 'permission', id: e.id, tool: e.tool, preview: e.preview, ...(e.detail ? { detail: e.detail } : {}) });
    const was = this.takeRestored(key, e);
    try {
      this.shown.add(ask);
      const detail = e.detail && !was ? await this.post(chat, e.detail) : [];
      const cap = capped ? this.capLine(key, name, profile) : undefined;
      const lead = was ? STILL_WAITING_LINE : `${cap ? `${cap}\n` : ''}${e.work === 'none' ? SELF_ASK_UNTIED_LINE : SELF_ASK_LINE}`;
      const line = await this.post(chat, `${lead}\n${permissionLine(e.id, e.tool, e.preview)}`, false, false, e.id);
      const platform = line.at(-1)?.at;
      this.posted.set(ask, was ? { local: was.local, ...(was.platform !== undefined ? { platform: was.platform } : {}), ...(was.noBare || this.justClosed(key) ? { noBare: true as const } : {}) } : { local: Date.now(), ...(platform !== undefined ? { platform } : {}), ...(this.justClosed(key) ? { noBare: true as const } : {}) });
      this.keepLines(key, e.id, [...(was?.lines.map((id) => ({ id })) ?? []), ...detail, ...line]);
    } catch (err) { this.log(`permission line failed key=${key} ${(err as Error).message}`); }
    this.saveAsks();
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
      const end = (list: typeof joined, why: string | undefined) => { for (const t of list) this.emit(key, { type: 'turn-end', turn: t.turn, ok: !why, ...(why ? { reason: why } : {}), queued: this.queue.queued(key) }); };
      end(taken, failed);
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
      const f = await this.turnOnce(last, key, name, { follow: b.followAbsorbed(), midturnFollow: true });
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
    this.denied.delete(key);
    const turn = i.turnId ?? randomUUID();
    this.turnIds.set(key, turn);
    this.emit(key, { type: 'turn', turn, text: i.text, sender: i.senderName ?? i.sender, surface: i.surface ?? 'chat', queued: this.queue.queued(key) });
    let failed: string | undefined = 'exception';
    try { failed = await this.runTurn(i, key, name, o); }
    finally {
      if (this.running.get(key) === i) {
        this.running.delete(key);
        // Requests the turn left open (a /stop, a crash) are gone with it. One the brain still holds (asked
        // between turns, its hook waiting) stays: the chat can still answer it.
        const b = this.brains.get(key), open = this.asks.get(key);
        for (const [id, ask] of open ?? []) {
          if (b?.alive && b.hasPendingPermission(id)) continue;
          open!.delete(id);
          this.joins.get(key)?.delete(id);
          this.askOver(key, ask);
          if (this.posted.has(ask)) this.closed.set(key, Date.now());
        }
        if (!open?.size) this.asks.delete(key);
      }
      this.lastTurn.set(key, i);
      // A woken turn that began after this turn's Enter and ended while it ran gets its line now, unless
      // the agent posted meanwhile (wokenLine). One that began before the Enter was dropped (beforeEnter).
      const woken = this.wokenPending.get(key);
      if (woken !== undefined && !this.running.has(key)) {
        this.wokenPending.delete(key);
        void this.wokenLine(key, woken);
      }
      this.emit(key, { type: 'turn-end', turn, ok: !failed, ...(failed ? { reason: failed } : {}), queued: this.queue.queued(key) });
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

  /** One turn; returns why it failed, or undefined when the agent answered. */
  private async runTurn(i: Inbound, key: string, name: string, o: TurnOptions = {}): Promise<string | undefined> {
    const { bare = false, preface, retried = false, follow } = o;
    const app = i.surface === 'app';
    const profile = this.cfg.profiles[name];
    const sender = this.senders[i.platform];
    const era = this.era.get(key) ?? 0;
    const row = this.map.ensureActive(key, i.text, profile.backend);
    if (!this.brains.get(key)?.alive && !this.binFor(profile)) {
      // Said plainly, not as the generic failure line: nothing is wrong with the chat or the session,
      // and no retry will help until the CLI is installed or `bin:` points at it.
      this.log(`turn failed key=${key} reason=${profileBin(profile)} not found`);
      await this.told(i, `This chat's agent (${profileBin(profile)}) is not installed where Angelia can find it. Nothing was sent to it. Run angelia check-config on the host.`);
      return 'cli not found';
    }
    // A session starts only with the protections its last compile wrote. An edit that removed a deny
    // rule or turned the sandbox off, by an agent or by hand, stops here instead of widening the next launch.
    const refused = this.brains.get(key)?.alive ? [] : this.opts.launchGuard?.(name, true) ?? [];
    if (refused.length) {
      this.log(`launch refused key=${key} profile=${name}: ${refused.join('; ')}`);
      // Only a fixed line reaches the chat (groups too): a refusal can carry a deny rule with a home
      // path, a raw file error or a lock holder's pid, so the detail stays in the log (review fix M1).
      const why = refused[0] === 'never compiled' ? 'its profile was never compiled, so it has no deny rules yet'
        : refused.every((r) => r.startsWith('deny ') || r.startsWith('sandbox off')) ? `${refused.length} of its protections were changed outside Angelia`
        : 'its protections could not be checked (the daemon log says why)';
      await this.told(i, `This chat's agent was not started: ${why}. Nothing was sent to it. The owner can fix it with: angelia compile --write ${name}`);
      return 'launch refused';
    }
    // Asked before the brain starts: whether this start finds the conversation gone (takeBrief).
    const cold = !this.brains.get(key)?.alive;
    const b = await this.brainFor(key, name);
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
    const before = [preface, brief, sent].filter(Boolean).join('\n\n');
    const text = before ? `${before}\n\n${agentText(i, bare)}` : agentText(i, bare);
    // A turn another profile asked for (sender `profile`): what it starts is a peer's work (TurnFlags.peer).
    const events = follow ?? b.turn(text, { app, msg: this.msgId(i), ...(i.sender === 'profile' ? { peer: true } : {}) });
    if (!app) await sender?.typing?.(i.chat, true);
    let result: Extract<BrainEvent, { kind: 'result' }> | undefined;
    // The agent showed it has the message: it said something, or asked for a permission.
    let reached = false;
    // Progress lines never hold the turn: they queue, merge while the bucket is full, and give way
    // to the answer and to permission prompts (deliver/rate.ts).
    const progress = new ProgressOutbox(this.rateFor(i.platform), (t) => this.replyFromAgent(i, t, profile, true),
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
        void this.reply(i, `Nothing new from the agent for ${Math.round(idle / 60_000)} minutes. It may be stuck; Angelia stops it at ${this.cfg.defaults.turn_stall_minutes} minutes, or send /stop now.`).catch(() => {});
      }
    }, tickMs) : undefined;
    watch?.unref?.();
    try {
      for await (const e of events) {
        lastEvent = mono();
        if (e.kind === 'progress' || e.kind === 'permission') reached = true;
        if (e.kind === 'progress') {
          // A client sees each line at once; the chat gets them through the rate limit. An app turn's
          // lines go to the client only, so they never reach the outbox.
          this.emit(key, { type: 'progress', text: e.text });
          if (!app) progress.push(e.text);
        }
        // A line that cannot be delivered must not end the turn: the agent works on, the answer is
        // what matters, and a permission line nobody saw times out as a no.
        else if (e.kind === 'notice') {
          // A lost conversation: the chat hears whether its last messages went with this turn, or go
          // with the next (a backend that finds the loss only as the turn starts).
          let text = e.text;
          if (text === LOST_SESSION_LINE && this.cfg.defaults.session_brief) {
            const n = this.recent.of(key).length;
            if (brief) text += ' The new session got the last messages of this chat as a brief.';
            else if (n && !bare) { this.briefs.set(key, 'the earlier conversation was not found on disk'); text += ' Your next message takes the last messages of this chat to it as a brief.'; }
          }
          await this.reply(i, text).catch((err) => this.log(`notice failed key=${key} ${(err as Error).message}`));
        }
        else if (e.kind === 'permission') {
          // The profile's levels (permissions, or the older permission_prompts): refuse, approve, or ask.
          const d = decide(permissionPolicy(profile), e.request, { cwd: profile.cwd });
          const by = d.rule ? `by=${d.rule}` : `by=default ${d.level}${d.unchecked ? ', rules not checkable on this request' : ''}`;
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
              await this.reply(i, AUTO_DENY_FAILED_LINE).catch((err) => this.log(`notice failed key=${key} ${(err as Error).message}`));
            }
            continue;
          }
          // A turn another profile asked for (accept_from, `angelia turn` with its token) is never
          // approved by the levels: an agent in another chat may have been talked into it. Asked instead.
          if (d.level === 'approve' && i.sender === 'profile') this.log(`permission asked key=${key} tool=${e.tool} ${by}: a peer's turn is never auto-approved`);
          else if (d.level === 'approve') {
            // Approved at once, nothing posted. Past the cap in one turn the rest are asked: an agent in a
            // loop of approved requests is worth a look from the owner.
            if (++autoApproved > AUTO_APPROVE_MAX) {
              if (autoApproved === AUTO_APPROVE_MAX + 1) this.log(`permission auto-approved ${AUTO_APPROVE_MAX} times key=${key}: the rest of the turn is asked`);
            } else if ((capped = this.overDailyCap(name, profile, key, e))) {
              // Asked below, with a line saying why.
            } else if (b.answerPermission(e.id, true)) {
              this.log(`permission auto-approved key=${key} tool=${e.tool} ${by}`);
              this.decisions.add(name, { key, decision: 'approved', tool: e.tool, what: e.preview, ...(d.rule ? { rule: d.rule } : {}) });
              continue;
            } else {
              // No hook waits for it (tmux mode), or a dialog read off the screen: asked as before.
              this.log(`permission auto-approve failed key=${key} tool=${e.tool}: asked instead`);
            }
          } else if (d.rule) this.log(`permission asked key=${key} tool=${e.tool} ${by}`);
          const meta: AskMeta = { name, plain: !d.rule && d.level === 'ask', sig: sigOf(e), kind: alwaysKind(e.request), turn: `chat ${this.turnIds.get(key) ?? ''}` };
          // The same request as one open in this turn: answered with that one, no line of its own.
          if (await this.joinDuplicate(key, e, meta, app ? undefined : i)) continue;
          let open = this.asks.get(key);
          if (!open) this.asks.set(key, open = new Map());
          const ask: WaitingPermission = { key, at: new Date().toISOString(), id: e.id, tool: e.tool, preview: e.preview, ...(e.detail ? { detail: e.detail } : {}) };
          open.set(e.id, ask);
          this.askMeta.set(ask, meta);
          this.emit(key, { type: 'permission', id: e.id, tool: e.tool, preview: e.preview, ...(e.detail ? { detail: e.detail } : {}) });
          if (app) continue;
          // Asked before a restart, and offered again by the pane: its first line still answers it.
          const was = this.takeRestored(key, e);
          try {
            this.shown.add(ask);
            const detail = e.detail && !was ? await this.post(i, e.detail) : [];
            const cap = capped ? this.capLine(key, name, profile) : undefined;
            const lead = was ? STILL_WAITING_LINE : cap;
            const line = await this.post(i, `${lead ? `${lead}\n` : ''}${permissionLine(e.id, e.tool, e.preview)}`, false, false, e.id);
            const platform = line.at(-1)?.at;
            this.posted.set(ask, was ? { local: was.local, ...(was.platform !== undefined ? { platform: was.platform } : {}), ...(was.noBare || this.justClosed(key) ? { noBare: true as const } : {}) } : { local: Date.now(), ...(platform !== undefined ? { platform } : {}), ...(this.justClosed(key) ? { noBare: true as const } : {}) });
            this.keepLines(key, e.id, [...(was?.lines.map((id) => ({ id })) ?? []), ...detail, ...line]);
          } catch (err) { this.log(`permission line failed key=${key} ${(err as Error).message}`); }
          this.saveAsks();
        }
        else if (e.kind === 'permission-answered') {
          if (!this.asks.get(key)?.has(e.id)) continue;
          this.answered(key, e.id, e.allow, 'terminal');
          if (!app) await this.reply(i, `Permission ${e.allow ? 'allowed' : 'denied'} in the Claude app or the pane.`).catch(() => {});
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
      if (!app) await sender?.typing?.(i.chat, false);
      if (b.usage) this.usage.set(`${name} ${profile.backend}`, b.usage);
    }
    if (reached || (result && !result.isError) || result?.reason === TMUX_STALLED) given?.();
    // What the agent said along the way and the rate limit held back goes in front of the answer.
    const unsent = await progress.close();
    if (stalled) {
      // Progress lines the rate limit held back never went out, so they go as the agent's words and may
      // tag; the same on the failure path below.
      if (unsent.length) await this.replyFromAgent(i, unsent.join('\n\n'), profile).catch(() => {});
      await this.told(i, `The agent gave no output for ${this.cfg.defaults.turn_stall_minutes} minutes, so Angelia stopped it. Send your message again, or /new for a fresh session.`).catch(() => {});
      return 'stalled';
    }
    if (overDenied) {
      if (unsent.length) await this.replyFromAgent(i, unsent.join('\n\n'), profile).catch(() => {});
      await this.told(i, autoDenyCapLine(AUTO_DENY_MAX)).catch(() => {});
      return 'denied';
    }
    // No turn ran for messages typed into the last one (Claude Code took them after all, unseen): nothing to say.
    if (o.midturnFollow && result?.isError && result.reason === 'nothing to follow') return undefined;
    // None of them was given to the model (no row from their Enter on): each is typed again as a turn of
    // its own (turn(), intoTurnAgain), which answers it. Nothing to say to the chat before that.
    if (o.midturnFollow && result?.isError && result.reason === NOT_RUN) return NOT_RUN;
    if (!result || result.isError) {
      // Released while the message waited for the prompt: it was never typed. Every release moves the
      // era on first (clearForHandoff, dropBrain), so this comes before the check for a stop below, or
      // the message would be lost without a word. One fixed line (review fix L3).
      // Only a handoff: /stop, /new and /model release the reader too, and their own reply says what happened.
      if (result?.reason === 'released' && result.keep && this.handoffEra.get(key) === (this.era.get(key) ?? 0)) {
        this.log(`turn failed key=${key} reason=released`);
        if (unsent.length) await this.replyFromAgent(i, unsent.join('\n\n'), profile).catch(() => {});
        await this.told(i, RELEASED_LINE).catch(() => {});
        return 'released';
      }
      const stopped = (this.era.get(key) ?? 0) !== era;
      this.log(`turn failed key=${key} reason=${stopped ? 'stopped by the user' : result?.reason ?? 'exception'}`);
      // /stop, /new and a model change all kill the child mid-turn on purpose. The chat was already
      // told what happened; a failure line on top of it reads like a bug that is not there.
      if (stopped) return 'stopped';
      if (result?.reason === TMUX_STALLED) {
        // The message reached the session; only the reading stopped. Its answer comes late (unasked).
        if (unsent.length) await this.replyFromAgent(i, unsent.join('\n\n'), profile).catch(() => {});
        await this.told(i, TMUX_STALLED_LINE).catch(() => {});
        return TMUX_STALLED;
      }
      if (result?.keep) {
        // The message never reached a session that is alive and busy with work of its own (tmux mode):
        // the session is not ended for it, since its background agents live in it. The chat sends again.
        if (unsent.length) await this.replyFromAgent(i, unsent.join('\n\n'), profile).catch(() => {});
        await this.told(i, notDeliveredLine(result.reason));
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
        if (unsent.length) await this.replyFromAgent(i, unsent.join('\n\n'), profile).catch(() => {});
        const wait = waits[tries];
        // Logged first: angelia health pairs this line with the `turn failed` just before it (RETRY_PAIR_MS).
        this.log(`api error key=${key}, the same turn again in ${Math.round(wait / 1000)} s (try ${tries + 1} of ${waits.length})`);
        // The first wait is short and quiet; before a longer one the chat hears what happens, once.
        if (tries === 1) await this.told(i, apiRetryLine(this.cfg.defaults.api_retry_minutes.slice(1))).catch(() => {});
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
        return this.runTurn(i, key, name, { ...o, preface: again, follow: undefined, midturnFollow: false, apiRetries: tries + 1 });
      }
      if (!retried && !row.started && freshRetry(result?.reason)) {
        // First turn of a brand-new session died: retry exactly once with a fresh id, per plan E.
        // Once. A deterministic failure - not logged in, a flag this build rejects, no tmux - fails
        // the retry the same way, and an unbounded loop mints sessions and spawns processes as fast
        // as the machine allows while the chat hears nothing at all.
        await this.forget(key);
        this.map.startNew(key, i.text);
        this.log(`retry with fresh session key=${key}`);
        return this.runTurn(i, key, name, { ...o, retried: true });
      }
      await this.forget(key);
      if (unsent.length) await this.replyFromAgent(i, unsent.join('\n\n'), profile);
      // Out of usage: say so, when it resets, and how to switch model, instead of "something broke".
      if (result?.text && isLimitText(result.text)) await this.told(i, [result.text, ...this.limitLines(i, key, name, profile, result.text, b, true)].join('\n'));
      // The retry failed the same way: what to do about it, not the CLI's own words.
      else if (isApiErrorReason(result?.reason) && loginLost(result?.reason ?? '')) await this.told(i, LOGIN_LOST_LINE);
      else await this.told(i, failureLine(result?.reason, homedir(), i.isGroup));
      return result?.reason ?? 'exception';
    }
    // Backends that mint their own conversation id (grok) report it after the first turn;
    // the row takes that id so the next spawn can resume it.
    const id = b.backendSessionId && b.backendSessionId !== row.id ? this.map.rename(key, row.id, b.backendSessionId) : row.id;
    this.map.recordTurn(key, id, i.text, profile.backend);
    // The brief reached a session that answered: it is spent.
    if (o.brief) this.briefs.delete(key);
    // Kept for the brief of a later new session (session/recent.ts): the message and what the agent said.
    if (this.cfg.defaults.session_brief && !bare && !follow) {
      const said = result.text?.trim() === '[SILENT]' || (result.text && isLimitText(result.text)) ? '' : (result.text || unsent.join('\n\n'));
      const who = i.sender === 'local' ? 'A scheduled turn' : i.sender === 'profile' ? 'Another profile' : cleanName(i.senderName ?? i.sender);
      this.recent.add(key, [{ role: 'user', who, text: i.text }, { role: 'agent', text: said }]);
    }
    // Delivery can fail on its own - a platform hiccup, a chat that no longer exists. That must not
    // escape the turn: the queue entry would reject and the agent child would be left running with
    // nobody holding it.
    // Set before a line of Angelia's own is sent (the no-answer line, "Denied", "/x done.", the usage
    // limit and its hint): when that send fails, the line is not kept for later.
    let own = false, limited = false;
    const status = (line: string): Promise<void> => { own = true; return this.told(i, line); };
    // The CLI often sends its answer as a last progress line too: never deliver it twice.
    const tail = unsent.length && unsent[unsent.length - 1] === result.text ? unsent.slice(0, -1) : unsent;
    const fresh = unsent.length > 0 || result.text !== progress.lastSent;
    try {
      // The agent's "nothing to say" (an answer of exactly [SILENT], as a job run already takes it):
      // nothing is posted, not even the no-answer line. Progress lines sent before it stay; unsent ones still go.
      if (result.text?.trim() === '[SILENT]') {
        this.log(`silent key=${key}`);
        if (tail.length) await this.replyFromAgent(i, tail.join('\n\n'), profile);
      } else if (result.text && isLimitText(result.text)) {
        limited = true;
        this.log(`usage limit key=${key}`);
        if (tail.length) await this.replyFromAgent(i, tail.join('\n\n'), profile);
        own = true; // the limit is the CLI's line, not the agent's answer
        if (fresh) await this.reply(i, result.text);
        await status(this.limitLines(i, key, name, profile, result.text, b, result.isError).join('\n'));
      } else if (result.text && fresh) await this.replyFromAgent(i, [...tail, result.text].join('\n\n'), profile);
      else if (tail.length) await this.replyFromAgent(i, tail.join('\n\n'), profile);
      // A turn held as not proven the chat's, or adopted after a restart (tmux, HELD_REASON): no failure, so
      // never the no-answer line, nor a bare command's "done" line. One adopted whose model wrote after the
      // cut: its answer may be lost. A live one the chat's message joined: the chat is told to send it again,
      // once per message (joinedTold, carried through a restart).
      else if (!result.text && result.reason === HELD_LOST_REASON) { if (!progress.lastSent) await status(RESTART_LOST_LINE); else this.log(`held, no answer line key=${key}`); }
      // After a denial, the denied line first (as before): the turn stopped there.
      else if (!result.text && result.reason?.startsWith('held') && !bare && this.denied.has(key)) await status(DENIED_LINE);
      else if (!result.text && result.reason === HELD_JOINED_REASON && !o.midturnFollow && !this.wasToldJoined(i)) { this.tellJoined(i); await status(JOINED_OTHER_LINE); }
      else if (!result.text && result.reason === HELD_JOINED_REASON) this.log(`held, joined line already given or a follow key=${key}`);
      else if (!result.text && result.reason === HELD_REASON) this.log(`held, no answer line key=${key}`);
      else if (!result.text && !progress.lastSent && bare) await status(`${i.text.trim().split(/\s/)[0]} done.`);
      // Nothing new for the chat at all. After a denial the chat is told whatever was said before it; with
      // no denial, only when nothing at all reached the chat this turn (a progress line is an answer of
      // sorts).
      else if (!result.text && !bare && this.denied.has(key)) await status(DENIED_LINE);
      else if (!result.text && !bare && !progress.lastSent && !o.midturnFollow) {
        // Counted in the log: the line means a turn ended with nothing for the chat, which is either an
        // agent that said nothing or a turn whose end was read wrong (tmux mode logs how it ended).
        this.log(`no answer key=${key}`);
        await status(NO_ANSWER_LINE);
      }
    } catch (err) {
      // Kept, and sent with the next thing this chat is told: the answer exists, the platform was down.
      // Only the agent's words are kept. A line of Angelia's own described the turn as it ended; sent
      // later, under "An answer that could not be delivered earlier", it reads as the agent's answer.
      this.log(`deliver failed key=${key} ${(err as Error).message}${own ? ' (a status line of Angelia: dropped, not kept for later)' : ''}`);
      // A send that failed before any part went out says nothing of what is left: then it is the whole
      // answer. Never the usage limit: of a limited turn only the agent's lines before it are kept.
      const rest = (err as { unsent?: string }).unsent ?? (limited ? tail.join('\n\n') : result.text);
      if (rest && !own) this.keepOwed(key, rest);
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
    if (a.answer === 'waiting') return this.wokenLine(key, a.since ?? 0, a.beforeEnter === true);
    const what = a.answer === 'late' ? 'late answer' : a.answer === 'midturn' ? 'mid-turn answer' : 'self-started answer';
    const text = a.text.trim();
    const no = (why: string): void => this.log(`${what} not delivered key=${key} reason=${why} chars=${text.length}`);
    try {
      const profile = this.profileFor(key);
      if (!profile) return no('not-routed');
      if (!text || text === '[SILENT]') return no(text ? 'silent' : 'empty');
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
          await this.told(chat, selfCapLine(max)).catch((e) => this.log(`self-started limit line failed key=${key} ${(e as Error).message}`));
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
      await this.told(this.chatOf(key), WOKEN_LINE);
      // Only once it went out: a platform that was down leaves the next one free to say it (L3).
      this.wokenToldAt.set(chat, now);
      this.log(`woken turn: waiting line sent key=${key}`);
    } catch (err) { this.log(`woken turn: waiting line failed key=${key} ${(err as Error).message}`); }
  }

  private async sendUnasked(key: string, to: Inbound, text: string, profile: Profile, what: string): Promise<void> {
    try {
      await this.replyFromAgent(to, text, profile);
      this.log(`${what} delivered key=${key} chars=${text.length}`);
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

  /** A chat's sessions for a client: the active id, and every session it has had, last used first. */
  sessionsOf(key: string): { active: string | null; sessions: SessionRow[] } {
    return { active: this.map.getActive(key)?.id ?? null, sessions: this.map.list(key, Number.MAX_SAFE_INTEGER) };
  }

  /** A chat's conversation, from the CLI's own transcript: `session` (the active one when absent), last
   *  `limit` messages. Undefined when the chat never had that session: an id from anywhere else is never
   *  turned into a path. `supported: false` for a CLI whose transcripts Angelia cannot read yet. */
  historyOf(key: string, session?: string, limit?: number, before?: string): ChatHistory | undefined | Promise<ChatHistory | undefined> {
    const p = this.profileFor(key);
    if (!p) return undefined;
    const id = session ?? this.map.getActive(key)?.id;
    if (!id) return { session: null, supported: true, items: [], more: false };
    const row = this.map.list(key, Number.MAX_SAFE_INTEGER).find((r) => r.id === id);
    if (!row) return undefined;
    const backend = row.backend ?? p.backend;
    // agy replays its conversation over ACP as grok does (agy-history.ts); the same cache serves both.
    if (backend === 'grok' || backend === 'agy') {
      if (!row.started) return { session: id, supported: true, items: [], more: false };
      return this.grokHistory(key, row).then((r) => ({ session: id, supported: true, ...grokPage(r.items, { limit, before, cut: r.cut }) }));
    }
    if (backend === 'codex') {
      if (!row.started) return { session: id, supported: true, items: [], more: false };
      if (before !== undefined && !codexCursorFor(before, id)) return Promise.reject(new HistoryError('that cursor is not one for this session', 400));
      const route = matchRoute(this.cfg, parseSessionKey(key))!;
      const profile = this.cfg.profiles[route.profile];
      return this.historySlot(() => codexHistory(withOverrides(profile, row), id, { limit, before, bin: this.binFor(profile), env: this.childEnv(route.profile).env }))
        .then((page) => {
          if (!page) throw new HistoryError('Codex did not give this session\'s history');
          return { session: id, supported: true, ...page };
        });
    }
    if (backend === 'pi') {
      const path = piSessionFile(id, this.opts.cliHome);
      return { session: id, supported: true, ...(path ? piHistory(path, { limit, before }) : { items: [], more: false }) };
    }
    if (backend !== 'claude-code') return { session: id, supported: false, items: [], more: false };
    const root = typeof this.opts.transcripts === 'string' ? this.opts.transcripts : projectsDir();
    const path = claudeTranscriptFor(p.cwd, id, root);
    return { session: id, supported: true, ...(path ? claudeHistory(path, { limit, before }) : { items: [], more: false }) };
  }

  /** Replayed grok conversations by session id, kept until a turn of that chat ends (a replay starts
   *  grok and takes seconds), or GROK_HISTORY_TTL_MS. One replay at a time per session; `grokGen` moves
   *  on at every turn end, and a replay that started before it is not kept. */
  private grokCache = new Map<string, { items: HistoryItem[]; cut: boolean; at: number }>();
  private grokLoads = new Map<string, Promise<{ items: HistoryItem[]; cut: boolean }>>();
  private grokGen = new Map<string, number>();

  private grokHistory(key: string, row: SessionRow): Promise<{ items: HistoryItem[]; cut: boolean }> {
    const id = row.id;
    const hit = this.grokCache.get(id);
    // A terminal resume can add to a session the daemon never sees: a cached copy goes stale after a while.
    if (hit && Date.now() - hit.at < GROK_HISTORY_TTL_MS) return Promise.resolve(hit);
    let load = this.grokLoads.get(id);
    if (!load) {
      const route = matchRoute(this.cfg, parseSessionKey(key))!;
      const profile = this.cfg.profiles[route.profile];
      const gen = this.grokGen.get(id) ?? 0;
      const cli = (row.backend ?? profile.backend) === 'agy' ? 'agy' : 'grok';
      const opts = { bin: this.binFor(profile), env: this.childEnv(route.profile).env };
      const replay = cli === 'agy'
        ? () => agyReplay(withOverrides(profile, row), id, { ...opts, stateDir: this.opts.stateDir ?? join(homedir(), '.angelia'), profileName: route.profile })
        : () => grokReplay(withOverrides(profile, row), id, opts);
      const started = this.historySlot(replay)
        .then((r) => {
          if (!r) { this.log(`${cli} history: no replay key=${key} session=${id.slice(0, 8)}`); throw new HistoryError(`${cli} did not replay this session`); }
          if ((this.grokGen.get(id) ?? 0) === gen) this.grokCache.set(id, { ...r, at: Date.now() });
          return r;
        })
        .finally(() => { if (this.grokLoads.get(id) === started) this.grokLoads.delete(id); });
      this.grokLoads.set(id, load = started);
    }
    return load;
  }

  /** A turn of this chat ended: every grok session it has may have changed (the turn's own, after a
   *  rename or a /new during the turn, too). */
  private dropGrokHistory(key: string): void {
    for (const r of this.map.list(key, Number.MAX_SAFE_INTEGER)) {
      if (!this.grokCache.has(r.id) && !this.grokLoads.has(r.id)) continue;
      this.grokGen.set(r.id, (this.grokGen.get(r.id) ?? 0) + 1);
      this.grokCache.delete(r.id);
      this.grokLoads.delete(r.id);
    }
  }

  /** History readers that start a CLI (grok, Codex) run HISTORY_SLOTS at a time in the whole daemon. */
  private historyRunning = 0;
  private historyWaiting: (() => void)[] = [];
  private async historySlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.historyRunning >= HISTORY_SLOTS) await new Promise<void>((r) => this.historyWaiting.push(r));
    this.historyRunning++;
    try { return await fn(); } finally { this.historyRunning--; this.historyWaiting.shift()?.(); }
  }

  /** Watch every chat live (core/events.ts). Returns the way to stop. */
  onEvent(fn: ChatListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** The full id of an open request of this chat that `prefix` names, as the brains match it. */
  private askId(key: string, prefix: string): string | undefined {
    const p = prefix.toLowerCase();
    const hits = [...(this.asks.get(key)?.keys() ?? [])].filter((id) => id.toLowerCase().startsWith(p));
    return hits.length === 1 ? hits[0] : undefined;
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
    if (id === undefined) return { text: BUTTON_GONE_LINE, over: true };
    const b = this.brains.get(key), ask = this.asks.get(key)?.get(id);
    if (!ask || !b?.hasPendingPermission(id)) return { text: BUTTON_GONE_LINE, over: true };
    if (!isOwner(i, g.route)) { this.log(`permission reply ignored key=${key} sender=${i.sender} reason=not-owner`); return { text: NOT_OWNER_LINE, over: false }; }
    const at = this.posted.get(ask);
    if (!at || Date.now() - at.local < (this.opts.bareAnswerMinMs ?? BARE_ANSWER_MIN_MS)) {
      this.log(`permission reply ignored key=${key} reason=request-just-posted id=${shortId(id)}`);
      return { text: READ_FIRST_LINE, over: false };
    }
    if (!b.answerPermission(id, allow)) return { text: LATE_ANSWER_LINE, over: true };
    this.answered(key, id, allow, 'chat', undefined, i.sender);
    return { text: pressedText(allow, ask), over: true };
  }

  /** `sender`: who answered in the chat; the desk app is the owner's own. */
  private answered(key: string, id: string, allow: boolean, by: 'chat' | 'app' | 'timeout' | 'terminal', reason?: string, sender?: string): void {
    const ask = this.asks.get(key)?.get(id);
    this.asks.get(key)?.delete(id);
    const meta = ask && this.askMeta.get(ask);
    const owner = by === 'app' || (by === 'chat' && sender !== undefined && this.instanceOwner(key, sender));
    if (ask && meta) {
      this.decisions.add(meta.name, {
        key, decision: by === 'timeout' ? 'timed out' : allow ? 'allowed' : 'denied', tool: ask.tool, what: ask.preview, by: byText(by),
        ...(reason ? { reason } : {}), ...(meta.kind ? { kind: meta.kind } : {}), ...(meta.plain ? { plain: true as const } : {}), ...(owner ? { owner: true as const } : {}),
      });
    }
    this.askOver(key, ask);
    // Ended with no answer from the chat: a bare word typed for it may still be on its way.
    if (by !== 'chat' && ask && this.posted.has(ask)) {
      this.closed.set(key, Date.now());
      // And the requests open beside it: the word typed for this one may come while they still wait.
      for (const other of this.asks.get(key)?.values() ?? []) { const at = this.posted.get(other); if (at) at.noBare = true; }
    }
    if (!allow) this.denied.add(key);
    this.emit(key, { type: 'permission-answered', id, allow, by });
    const joined = this.answerJoined(key, id, allow, by, reason, meta || undefined);
    // The receipt says how many requests the one answer answered.
    if (joined && (by === 'chat' || by === 'app')) void this.notify(key, `${allow ? 'Allowed' : 'Denied'} with request ${shortId(id)}: ${joined} identical request${joined === 1 ? '' : 's'} joined to it (${joined + 1} in all).`, undefined, { source: null }).catch((e) => this.log(`join receipt failed key=${key} ${(e as Error).message}`));
    if (allow && owner && meta?.kind && meta.plain) this.offerAlways(key, meta.name, meta.kind);
  }

  /** The instance's owner: onboard.owners, or an owner the chat's route names. A DM's own user is not
   *  one by being there: a route may give someone else a private chat with a profile. */
  private instanceOwner(key: string, sender: string): boolean {
    const k = parseSessionKey(key);
    const route = matchRoute(this.cfg, k);
    // An id means something only on its own platform: onboard.owners counts here only where a route of
    // this platform names that id an owner, or is that id's own private chat.
    const bare = (x: string) => x.replace(/@.*$/, '');
    const here = this.cfg.routes.filter((r) => r.platform === k.platform);
    const known = new Set(here.flatMap((r) => [...r.owners.map(String), ...(!isGroupChat(r.platform, String(r.chat)) ? [bare(String(r.chat))] : [])]));
    const owners = [...(this.cfg.onboard?.owners ?? []).map(String).filter((o) => known.has(o) || known.has(bare(o))), ...(route?.owners ?? []).map(String)];
    return owners.includes(sender) || owners.includes(bare(sender));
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
    void this.notify(key, offerLine(c), undefined, { source: null }).catch((e) => this.log(`always offer not sent key=${key}: ${(e as Error).message}`));
  }

  /** /always [code]: the offers this profile has earned, or the owner's yes to one. Private chats only. */
  private async alwaysCommand(i: Inbound, key: string, name: string, value?: string): Promise<string> {
    if (i.isGroup || isGroupChat(i.platform, i.chat)) return 'Not in a group: send /always in your private chat with the bot.';
    // The instance's owner only (or the desk app): a private chat a route gives someone else is theirs,
    // and the rule would act on the owner's profile.
    if (i.surface !== 'app' && !this.instanceOwner(key, i.sender)) { this.log(`/always refused key=${key} sender=${i.sender} reason=not-the-instance-owner`); return NOT_OWNER_LINE; }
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
  private async joinDuplicate(key: string, e: { id: string; tool: string; preview: string; request?: { tool: string; input?: unknown } }, meta: AskMeta, to?: Inbound): Promise<boolean> {
    const sig = sigOf(e), b = this.brains.get(key);
    const first = [...(this.asks.get(key)?.values() ?? [])].find((a) => a.id !== e.id && this.askMeta.get(a)?.sig === sig && this.askMeta.get(a)?.turn === meta.turn && b?.hasPendingPermission(a.id));
    if (!first) return false;
    let m = this.joins.get(key);
    const list = m?.get(first.id) ?? [];
    if (list.length >= JOIN_MAX) { this.log(`permission not joined key=${key} id=${shortId(e.id)} to=${shortId(first.id)}: ${JOIN_MAX} joined already, asked on its own`); return false; }
    if (!m) this.joins.set(key, m = new Map());
    list.push({ id: e.id, tool: e.tool, preview: e.preview, meta });
    m.set(first.id, list);
    this.log(`permission joined key=${key} id=${shortId(e.id)} to=${shortId(first.id)}: the same request is open`);
    if (to) await this.post(to, `The agent asked the same again: request ${shortId(first.id)} now stands for ${list.length + 1} identical requests, and one answer answers all of them.`).catch((err) => this.log(`join line failed key=${key} ${(err as Error).message}`));
    return true;
  }

  /** The requests joined to one that ended get its answer: the owner's (chat, app) or the clock's no.
   *  One answered in the pane or the app's own dialog answered only itself: the others are asked. */
  /** Returns how many joined requests the answer reached. Each gets its own line in the decision log. */
  private answerJoined(key: string, id: string, allow: boolean, by: 'chat' | 'app' | 'timeout' | 'terminal', reason?: string, first?: AskMeta): number {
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
      const ok = b?.answerPermission(j.id, allow, !allow && reason ? { message: denyMessage(reason) } : {}) ?? false;
      this.log(`permission joined key=${key} id=${shortId(j.id)} ${ok ? (allow ? 'allowed' : 'denied') : 'not answered (no longer waiting)'} with ${shortId(id)}`);
      if (!ok) continue;
      n++;
      this.decisions.add((first ?? j.meta).name, { key, decision: by === 'timeout' ? 'timed out' : allow ? 'allowed' : 'denied', tool: j.tool, what: j.preview, by: `${byText(by)}, joined to request ${shortId(id)}`, ...(reason ? { reason } : {}) });
    }
    return n;
  }

  /** A joined request whose first was answered in the pane: asked in the chat as a request of its own,
   *  answered and logged like any other. */
  private async askAlone(key: string, j: Joined): Promise<void> {
    if (!this.brains.get(key)?.hasPendingPermission(j.id)) return;
    let open = this.asks.get(key);
    if (!open) this.asks.set(key, open = new Map());
    const ask: WaitingPermission = { key, at: new Date().toISOString(), id: j.id, tool: j.tool, preview: j.preview };
    open.set(j.id, ask);
    this.askMeta.set(ask, j.meta);
    this.emit(key, { type: 'permission', id: j.id, tool: j.tool, preview: j.preview });
    try {
      this.shown.add(ask);
      const line = await this.post(this.chatOf(key), permissionLine(j.id, j.tool, j.preview), false, false, j.id);
      const platform = line.at(-1)?.at;
      this.posted.set(ask, { local: Date.now(), ...(platform !== undefined ? { platform } : {}), ...(this.justClosed(key) ? { noBare: true as const } : {}) });
      this.keepLines(key, j.id, line);
    } catch (err) { this.log(`permission line failed key=${key} ${(err as Error).message}`); }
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
    if (!this.listeners.size) return;
    const e = { key, at: new Date().toISOString(), ...body } as Parameters<ChatListener>[0];
    for (const fn of this.listeners) {
      try { fn(e); } catch (err) { this.log(`event listener failed key=${key} ${(err as Error).message}`); }
    }
  }

  /** A permission request answered from a client on this machine (the owner). The first answer wins,
   *  from here or from the chat; a chat whose turn it was is told it was answered elsewhere. False when
   *  nothing with that id is waiting. */
  answerPermission(key: string, id: string, allow: boolean): boolean {
    const b = this.brains.get(key);
    if (!b?.hasPendingPermission(id)) return false;
    const full = this.askId(key, id);
    if (!b.answerPermission(id, allow)) return false;
    this.answered(key, full ?? id, allow, 'app');
    const i = this.running.get(key);
    if (i && i.surface !== 'app') void this.reply(i, `Permission ${allow ? 'allowed' : 'denied'} from the desk app.`).catch((e) => this.log(`permission note failed key=${key} ${(e as Error).message}`));
    return true;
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
    const where = { stateDir: this.opts.stateDir };
    const checked = files.map(({ path, from }) => {
      if (from !== undefined) assertOrigin(from, where);
      const m = resolveMedia({ path }, platform, where);
      if (m.bytes > MAX_INBOUND) throw new MediaError(`too big: ${Math.round(m.bytes / 1e6)} MB, limit ${MAX_INBOUND >> 20} MB`);
      return m.path;
    });
    const saved: string[] = [];
    try {
      for (const path of checked) {
        const dest = await saveInbound(this.cfg.profiles[profile].cwd, extname(path), createReadStream(path));
        if (!dest) throw new MediaError(`too big: limit ${MAX_INBOUND >> 20} MB`);
        saved.push(dest);
      }
    } catch (e) {
      for (const f of saved) rmSync(f, { force: true });
      throw e;
    }
    this.log(`attach key=${key} files=${saved.length}`);
    return saved;
  }

  /** A prompt from this machine (`angelia turn`, a job). `fromAgent`: the chat's own agent asked, with
   *  its own token. That one is labelled as such and never runs as a CLI command: an agent a member
   *  talked into it must not reach /model or /logout, which only an owner may send. */
  /** `media`: files already in the profile's inbox (`attach`), given to the agent as a chat's are. */
  /** `byOwner`: the owner's own token said `source: owner` (a person at a client, not a script or a job): a person wrote. */
  async injectTurn(key: string, text: string, fromAgent = false, fromKey?: string, label = 'scheduled', surface?: 'app', turnId?: string, media: string[] = [], madeHere = false, byOwner = false): Promise<void> {
    const k = parseSessionKey(key);
    const app = surface === 'app' && !fromAgent && !fromKey;
    // The owner, in the desk app or at a terminal: a person wrote, so agents may message this chat again.
    if (!fromAgent && !fromKey && (app || byOwner)) this.personWrote(key);
    const senderName = fromKey ? `profile ${this.profileName(fromKey) ?? '?'} (${fromKey})` : fromAgent ? 'this chat\'s agent' : app ? 'the owner, in the desk app' : label;
    const i: Inbound = { ...k, sender: fromKey ? 'profile' : 'local', senderName, text: cleanText(text), isGroup: isGroupChat(k.platform, k.chat), mentioned: true, media, ...(app ? { surface: 'app' as const } : {}), ...(turnId ? { turnId } : {}) };
    const route = matchRoute(this.cfg, i);
    if (!route) return;
    // The same cap a chat's own messages have: an agent or a job looping `angelia turn` must not
    // line up model turns without end. The API checks queueFull first and answers 429.
    if (this.queueFull(key)) { this.dropped(key, `reason=queue-full from=${fromKey ? 'peer' : fromAgent ? 'agent' : label}`); return; }
    // Behind the chat's messages that wait to go into its running turn: those came first. Held in the
    // queue's count while it waits, so the cap, /stop and /new see it as a queued turn; shutdown drops it.
    const waiting = this.intoTurnChain.get(key);
    if (waiting) {
      const held = this.queue.hold(key);
      try { await waiting; } finally { held.release(); }
      if (held.dropped) { this.dropped(key, `reason=stopped-while-waiting from=${fromKey ? 'peer' : fromAgent ? 'agent' : label}`); return; }
      if (this.closingDown) { this.log(`shutdown: an injected turn waiting behind the chat's messages dropped key=${key}`); return; }
    }
    // Nobody awaits this for an API caller (it was told "queued" already): a failure ends here, logged.
    await this.queue.enqueue(key, () => this.turn(i, key, route.profile, { bare: !fromAgent && isAgentCommand(i), ...(madeHere ? { sent: '' } : {}) }))
      .catch((e) => this.log(`injected turn failed key=${key}: ${(e as Error).message}`));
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
    // Counted on the chat the key reaches: a made-up thread on a chat-wide route is the same chat.
    const canon = this.chatKey(key);
    if (!canon) throw new AskError('not a routed chat', 404);
    if (fromKey && this.chatKey(fromKey) === canon) throw new AskError('ask another chat; your own session is you', 400);
    const k = parseSessionKey(key);
    const sender = fromKey ? `profile ${this.profileName(fromKey) ?? '?'} (${fromKey})` : 'the owner, from this machine';
    const i: Inbound = { ...k, sender: fromKey ? 'profile' : 'local', senderName: sender, text: cleanText(text), isGroup: isGroupChat(k.platform, k.chat), mentioned: true, media: [] };
    const route = matchRoute(this.cfg, i)!;
    const profile = this.cfg.profiles[route.profile];
    if (fromKey) {
      const no = this.peerAllowed('ask', fromKey, key);
      if (no) throw new AskError(no, 403);
    }
    // Grok Build cannot be held read-only by its flags (measured 2026-10-04): later, in an OS sandbox.
    if (profile.backend === 'grok') throw new AskError('asking a grok profile is not supported yet; give it a task with angelia turn', 501);
    // agy has no fork of a conversation: --conversation and session/resume both write into the
    // chat's own, and its subagents run tools unasked (ADR 0017), so no read-only copy is held.
    if (profile.backend === 'agy') throw new AskError(`profile ${route.profile} cannot answer here now`, 501, 'an agy profile takes no questions: agy cannot fork the chat\'s conversation into a read-only copy');
    const bin = this.binFor(profile);
    if (!bin) throw new AskError(`profile ${route.profile} cannot answer here now`, 502, `${profileBin(profile)} not installed`);
    // A copy of the session starts here: a real start (launchGuard).
    const refused = this.opts.launchGuard?.(route.profile, true) ?? [];
    if (refused.length) throw new AskError(`profile ${route.profile} cannot answer here now`, 409, refused.join('; '));
    if ((this.asking.get(canon) ?? 0) >= ASK_MAX) throw new AskError(`this chat is already answering ${ASK_MAX} questions; ask again in a minute`, 429);
    if (this.questions.size >= ASK_TOTAL) throw new AskError(`${ASK_TOTAL} questions are being answered already; ask again in a minute`, 429);
    const row = this.map.getActive(canon);
    const effective = row ? withOverrides(profile, row) : profile;
    const session = row?.started ? row.id : undefined;
    const system = this.opts.selfPrompt?.(route.profile);
    // No capability secrets: the copy has no shell to use them with.
    const env = this.childEnv().env;
    // Work files of a copy (Codex's answer, pi's fork of the session) go in the state folder, which
    // every agent's rules close: never temp, where any sandboxed agent may read a transcript copy.
    const state = this.opts.stateDir ?? join(homedir(), '.angelia');
    let argv: string[], read: AskReader | undefined;
    const work = mkdtempSync(join(askRoot(state), 'q-'));
    try {
      if (profile.backend === 'codex') {
        // A project .codex/config.toml merges with these overrides (measured: it can open a writable
        // folder) and its MCP servers are not switched off here; the chat itself checks it at start.
        if (existsSync(join(profile.cwd, '.codex', 'config.toml'))) throw new AskError(`profile ${route.profile} cannot answer here now`, 409, 'a project .codex/config.toml');
        // Other profiles' cache folders stay closed, as for the chat's own agent (codex.ts start()).
        const cache = dirname(profileCacheDir(state, 'codex', route.profile));
        const out = join(work, 'answer.txt');
        try { argv = codexAskArgv(effective, session, bin, system, [...placedPermissions(profile.cwd).deny, `Read(${cache})`, `Edit(${cache})`], out); }
        catch (e) { throw e instanceof AskError ? e : new AskError(`profile ${route.profile} cannot answer here now`, 502, (e as Error).message); }
        read = fileAnswer(out);
      } else if (profile.backend === 'pi') {
        const file = session ? piSessionFile(session) : undefined;
        // A chat with a session whose file cannot be found would be answered blind: say so instead.
        if (session && !file) throw new AskError(`profile ${route.profile} cannot answer here now`, 409, 'its pi session file was not found');
        argv = piAskArgv(effective, file ? { file, into: join(work, 'fork') } : undefined, bin, system, gatePath());
        // The gate in plan mode: reads only, held to the profile's deny rules (in its sandbox, if any),
        // and, as for the chat's own agent, the other profiles' caches closed.
        const policy = piPolicy({ ...profile, permission_mode: 'plan' }, piSandboxed(profile) ? profileCacheDir(state, 'pi', route.profile) : undefined);
        Object.assign(env, { ANGELIA_PI_POLICY: JSON.stringify(policy) });
        if (policy.sandbox) delete env.SSH_AUTH_SOCK;
        read = textAnswer;
      } else {
        argv = claudeAskArgv(effective, session, bin, system);
      }
    } catch (e) {
      rmSync(work, { recursive: true, force: true });
      if (e instanceof AskError && e.detail) this.log(`ask failed key=${canon} ${e.message}: ${e.detail}`);
      throw e;
    }
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    this.questions.add(stop);
    this.asking.set(canon, (this.asking.get(canon) ?? 0) + 1);
    this.log(`ask key=${canon} from=${fromKey ?? 'owner'} session=${row?.started ? row.id.slice(0, 8) : 'fresh'}`);
    try {
      const answer = await runAsk(argv, profile.cwd, env, agentText(i, false), undefined, stop.signal, read);
      // A DM is with an owner when its chat id (the person's id, without the platform's suffix) is one
      // of the instance's or the route's owners. A DM nobody can place stays quiet.
      const bare = k.chat.replace(/@.*$/, '');
      const owner = [...(this.cfg.onboard?.owners ?? []), ...route.owners].map(String).includes(bare);
      if (fromKey && !i.isGroup && owner) {
        // Format characters (bidi overrides, zero-width) out, cut by character, never mid-emoji.
        const short = Array.from(new Intl.Segmenter().segment(i.text.replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim()), (g) => g.segment);
        const line = `📨 ${this.profileName(fromKey) ?? 'another profile'} asked: ${short.length > 80 ? `${short.slice(0, 79).join('')}…` : short.join('')} (answered)`;
        // Not awaited: a paced outbox must not hold the answer.
        void this.notify(canon, line).catch((e) => this.log(`ask note failed key=${canon} ${(e as Error).message}`));
      }
      return answer;
    } catch (e) {
      if (e instanceof AskError && e.detail) this.log(`ask failed key=${canon} ${e.message}: ${e.detail}`);
      throw e;
    } finally {
      rmSync(work, { recursive: true, force: true });
      signal?.removeEventListener('abort', onAbort);
      this.questions.delete(stop);
      const n = (this.asking.get(canon) ?? 1) - 1;
      if (n > 0) this.asking.set(canon, n); else this.asking.delete(canon);
    }
  }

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
    const summary = r.summary.split(/\s+/).join(' ').trim().replace(/[.\s]+$/, '');
    if (!summary) throw new HandoffError('a one-line summary is needed');
    if (t.mode === 'session') {
      if (!r.session) throw new HandoffError('no session id: run it inside Claude Code, or pass --session <id>');
      if (this.map.getActive(key)?.id === r.session) throw new HandoffError(`this session is already the active one in ${key}`);
    } else if (!r.brief?.trim()) throw new HandoffError(`this folder is not profile ${t.profile}'s own, so the session does not move: a brief is needed after the summary line`);
    const moved = await this.clearForHandoff(key);
    if (t.mode === 'session') this.map.adopt(key, r.session!, summary, 'claude-code');
    else this.map.startNew(key, summary);
    const n = moved ? this.map.position(key, moved) : 0;
    const said = [
      t.mode === 'session' ? `From the terminal: ${summary}. Continuing here.` : `From the terminal, ${r.project ?? r.cwd}: ${summary}.`,
      ...(moved ? [`A running turn went to the background${n ? `; /resume ${n} shows it` : ''}.`] : []),
    ].join(' ');
    this.log(`handoff key=${key} profile=${t.profile} mode=${t.mode}${moved ? ` background=${moved.slice(0, 8)}` : ''}`);
    await this.notify(key, said);
    if (t.mode === 'brief') void this.injectTurn(key, briefTurn(r.project ?? r.cwd, r.brief!), false, undefined, 'terminal handoff', undefined, undefined, [], true)
      .catch((e) => this.log(`handoff brief failed key=${key} ${(e as Error).message}`));
    return { key, profile: t.profile, mode: t.mode, said };
  }

  /** Free the chat for a handoff. Idle: its session ends, as on /resume. Mid-turn: the pane goes on in
   *  the background, and its session id comes back. A CLI that cannot go on alone refuses the handoff. */
  private async clearForHandoff(key: string): Promise<string | undefined> {
    if (this.queue.queued(key) === 0) { await this.dropBrain(key); return undefined; }
    // A turn in the background asks its permissions in the chat; one the owner typed in the app must not.
    if (this.running.get(key)?.surface === 'app') throw new HandoffError(`${key} is answering a turn typed in the desk app. Wait for the answer, or stop it there, then try again.`);
    const b = this.brains.get(key);
    const row = this.map.getActive(key);
    if (!b?.alive || !b.release || !b.backgroundTurn || !row) {
      throw new HandoffError(`${key} is in the middle of a turn, and its agent cannot go on in the background. Wait for the answer, or /stop it there, then try again.`);
    }
    this.era.set(key, (this.era.get(key) ?? 0) + 1); // the turn being read ends quietly: its chat moved on
    this.handoffEra.set(key, this.era.get(key)!);
    this.brains.delete(key);
    await b.release();
    this.toBackground(key, row.id, b, b.turnSentAt ?? Date.now());
    return row.id;
  }

  private toBackground(key: string, id: string, b: Brain, since: number): void {
    this.background.set(id, { key, brain: b });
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
          await this.notify(e.key, `The background turn of session ${id.slice(0, 8)} is waiting for a permission. Answer it in the Claude app or in its pane; the chat cannot, since only the screen says what it asks.`)
            .catch((err) => this.log(`background note failed key=${e.key} ${(err as Error).message}`));
        }
      }
    } catch (err) { this.log(`background watch failed key=${e.key} ${(err as Error).message}`); }
    if (this.background.get(id) !== e || result?.reason === 'released') return; // taken back by /resume
    this.background.delete(id);
    this.map.setBackground(e.key, id, null);
    this.log(`background turn over key=${e.key} session=${id.slice(0, 8)}${result?.isError ? ` reason=${result.reason}` : ''}`);
    await this.end(e.key, e.brain);
  }

  /** At startup: take back the background turns a restart cut off from their reader. A pane that is
   *  gone just loses its mark; the session stays in /resume. */
  async restoreBackground(): Promise<void> {
    for (const { key, row } of this.map.background()) {
      const name = this.profileName(key);
      const since = Date.parse(row.background_since ?? '');
      const b = name ? this.makeBrain(key, name, row) : undefined;
      if (b?.adopt && !Number.isNaN(since) && (await b.adopt(since).catch(() => false))) {
        this.log(`background restored key=${key} session=${row.id.slice(0, 8)}`);
        this.toBackground(key, row.id, b, since);
      } else this.map.setBackground(key, row.id, null);
    }
  }

  /** Post into the chat behind a session key (`angelia send`, a cron launcher). `fromKey`: another
   *  profile's agent posted it; the line starts with that profile's name. `o.mentions`: the text is an
   *  agent's or a script's (`angelia send`), not one of Angelia's own lines, so it may tag (SendOptions). */
  async notify(key: string, text: string, fromKey?: string, o: SendOptions & { source?: string | null; byChat?: boolean } = {}): Promise<void> {
    const k = parseSessionKey(key);
    // The agent's own post: its chat's token, no label of a job or script (`source` null).
    if (o.byChat && !fromKey && o.source === null) this.agentPosted(key);
    const said = fromKey ? `[from ${this.profileName(fromKey) ?? fromKey}] ${text}` : text;
    await this.reply({ ...k, sender: '', text: '', isGroup: isGroupChat(k.platform, k.chat), mentioned: false, media: [] }, said, false, !!o.mentions);
    this.keepSent(key, said, fromKey, o.source);
  }

  /** The chat's own agent posted to it (its token): a woken turn then needs no waiting line (wokenLine). */
  private agentPosted(key: string): void {
    this.agentPostedAt.set(this.chatKey(key) ?? key, Date.now());
  }

  /** What the chat saw, kept for its agent's next turn and for `angelia export` (session/notes.ts).
   *  `source`: who posted it (a peer is always `profile <name>`, Angelia's own lines `angelia`);
   *  `null` when the chat's own agent posted it, which it already knows. */
  private keepSent(key: string, text: string, fromKey?: string, source?: string | null): void {
    if (source === null) return;
    const label = fromKey ? `profile ${this.profileName(fromKey) ?? fromKey}` : source ?? 'angelia';
    this.notes.add(key, this.map.getActive(key)?.id ?? null, text, label);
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

  private profileName(key: string): string | undefined {
    return matchRoute(this.cfg, parseSessionKey(key))?.profile;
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
  async sendMediaTo(key: string, req: MediaRequest, byOwner = false, source: string | null = null, byChat = false): Promise<void> {
    if (byChat && !byOwner && source === null) this.agentPosted(key);
    const { platform: p, chat, thread } = parseSessionKey(key);
    const sender = this.senders[p];
    if (!sender?.sendMedia) throw new MediaError(`${p}: this adapter cannot send files`);
    let deny: string[] | undefined;
    if (!byOwner) {
      const name = this.profileName(key);
      if (!name) throw new MediaError('not a routed chat');
      deny = agentDenyRules(this.cfg, name, this.opts.stateDir ?? join(homedir(), '.angelia'));
    }
    const m = resolveMedia(req, p, { stateDir: this.opts.stateDir, deny });
    const snap = snapshotMedia(m);
    try {
      await this.rateFor(p).acquire(true);
      await sender.sendMedia(chat, snap.media, thread);
    } finally { snap.cleanup(); }
    this.log(`media key=${key} kind=${m.kind} bytes=${m.bytes}`);
    this.keepSent(key, `[file: ${basename(req.path)}]${req.caption ? ` ${req.caption}` : ''}`, undefined, source);
  }

  /** Profile behind a session key, if the chat is routed. */
  profileFor(key: string): Profile | undefined {
    const route = matchRoute(this.cfg, parseSessionKey(key));
    return route ? this.cfg.profiles[route.profile] : undefined;
  }

  private rateFor(p: Platform): RateLimiter {
    let r = this.rates.get(p);
    if (!r) this.rates.set(p, r = new RateLimiter(this.cfg.defaults.max_out_per_min, this.opts.chunkGapMs));
    return r;
  }

  /** `held`: the caller already took the first chunk's slot (a progress batch). `mentions`: the agent's
   *  own words, which may tag group members (SendOptions); every other line goes as written. */
  private async reply(i: Inbound, text: string, held = false, mentions = false, plain = false): Promise<void> { await this.post(i, text, held, mentions, undefined, plain); }

  /** A line of Angelia's own that ends or replaces a turn's answer (no answer, denied, the failure
   *  line, the agent not found or not started, a stall, a limit): said to the chat and recorded as
   *  `angelia`, so the agent reads at its next turn what the chat was told in its name. Not recorded:
   *  permission prompts and their answers, the stall warning, a notice, and the router's own answers to
   *  a sender, which are about the chat and not said for the agent. */
  private async told(i: Inbound, text: string): Promise<void> {
    await this.reply(i, text);
    this.keepSent(sessionKey(i), text, undefined, 'angelia');
  }

  /** `reply`, giving back what each part's send said of its message (nothing for a line that went to
   *  no platform). `ask`: the line is that permission request's (SendOptions). */
  /** `plain`: every part as text, never the start and a file (a kept answer: a file that failed would
   *  leave a "the whole answer is in the attached file" line with no file, round after round). */
  private async post(i: Inbound, text: string, held = false, mentions = false, ask?: string, plain = false): Promise<Sent[]> {
    const made: Sent[] = [];
    // `held` is a batch of progress lines, which a client already saw as they came.
    if (!held) this.emit(sessionKey(i), { type: 'out', text });
    if (i.surface === 'app') return made;
    const sender = this.senders[i.platform];
    if (!sender) throw new Error(`${i.platform} is not set up in the routing table`);
    const all = chunk(text, LIMITS[i.platform]);
    let parts = all;
    // A very long answer as a hundred messages would hold the platform's bucket for minutes, every
    // other chat behind it: the start goes as text, the whole of it as a file.
    const whole = all.length > LONG_ANSWER_PARTS && sender.sendMedia && !plain ? text : undefined;
    if (whole) parts = [...all.slice(0, LONG_ANSWER_PARTS - 1), `… ${all.length - LONG_ANSWER_PARTS + 1} more messages' worth: the whole answer is in the attached file.`];
    // What did not go out, so a kept answer is not sent twice: from the full text, never the cut list
    // (whose last line names a file). Nothing out: the text as it was. `sentParts`: parts that went.
    const failed = (e: unknown, sentParts: number): unknown => {
      const err = e as { unsent?: string; sentParts?: number };
      // With a file, the cut list's first parts are the full text's; the note and the file stand for the rest.
      err.unsent = sentParts ? all.slice(whole ? Math.min(sentParts, LONG_ANSWER_PARTS - 1) : sentParts).join('\n\n') : text;
      err.sentParts = sentParts;
      return e;
    };
    // Progress lines are not tried again: a later batch or the answer carries on, and a retry would
    // hold the answer, and every message behind it, for minutes.
    const send = <T>(f: () => Promise<T>) => (held ? f() : this.retrySend(f));
    for (let n = 0; n < parts.length; n++) {
      if (!(held && n === 0)) await this.rateFor(i.platform).acquire(n === 0);
      // A request's controls go under the last part, where its "Reply yes or no" is.
      const o: SendOptions = ask !== undefined && n === parts.length - 1 ? { mentions, ask } : { mentions };
      try { made.push((await send(() => sender.send(i.chat, parts[n], i.thread, o))) ?? {}); }
      catch (e) { throw failed(e, n); }
    }
    if (whole) {
      const dir = mkdtempSync(join(tmpdir(), 'angelia-answer-'));
      const path = join(dir, 'answer.md');
      try {
        writeFileSync(path, sender.hidePhones?.(i.chat, whole) ?? whole, { mode: 0o600 });
        await this.rateFor(i.platform).acquire(true);
        await this.retrySend(() => sender.sendMedia!(i.chat, { path, kind: 'document', mime: 'text/markdown', bytes: statSync(path).size, fileName: 'answer.md' }, i.thread));
      } catch (e) { throw failed(e, parts.length); } // the start went as text: only the rest is left
      finally { rmSync(dir, { recursive: true, force: true }); }
    }
    // The chat took a message: a connect round's wait or "refused for good" for it is over.
    this.owedRetry.delete(sessionKey(i));
    // Delivered: an answer this chat could not get earlier goes out now, once, as the agent's words
    // (a MEDIA: line attaches its file, as it would have).
    if (!held) await this.flushOwed(i);
    return made;
  }

  /**
   * The answers kept for this chat, oldest first, each under "An answer that could not be delivered
   * earlier". Each leaves the store only once it went out; the first that fails stops the round and
   * stays. When some of its parts went out, only the rest stays (without the heading, which went);
   * when none did, it stays as it was. A round already running for the chat (the sends below come
   * back through post) is left to finish, so two rounds never send the same answer.
   * `ok: false`: a send failed; `final`: refused for good (a 4xx: the chat is gone, the bot blocked).
   */
  private async flushOwed(i: Inbound): Promise<{ sent: number; ok: boolean; final?: boolean }> {
    const key = sessionKey(i);
    if (!this.owed.count(key)) { this.owedRetry.delete(key); return { sent: 0, ok: true }; }
    if (this.flushing.has(key)) return { sent: 0, ok: true };
    this.flushing.add(key);
    let sent = 0;
    try {
      const route = matchRoute(this.cfg, i);
      for (let item = this.owed.first(key); item; item = this.owed.first(key)) {
        const late = `An answer that could not be delivered earlier:\n\n${item.text}`;
        try { await (route ? this.replyFromAgent(i, late, this.cfg.profiles[route.profile], false, true) : this.reply(i, late, false, false, true)); }
        catch (e) {
          const { unsent, sentParts } = e as { unsent?: string; sentParts?: number };
          if (unsent && sentParts) this.owed.update(item.id, unsent);
          this.log(`late answer failed key=${key} ${(e as Error).message}`);
          return { sent, ok: false, final: finalSendError(e) };
        }
        this.owed.remove(item.id);
        sent++;
        this.lateSent.set(i.platform, (this.lateSent.get(i.platform) ?? 0) + 1);
        this.log(`late answer delivered key=${key} chars=${item.text.length}`);
      }
      this.owedRetry.delete(key);
      return { sent, ok: true };
    } finally { this.flushing.delete(key); }
  }

  /**
   * The platform is connected (again, or at the daemon's start, or a later tick while answers wait):
   * every chat of it with answers kept gets them now, chat by chat, `gapMs` apart (the platform's rate
   * limit paces the sends too). A chat whose send fails keeps its answers and waits OWED_RETRY_MS,
   * doubling with each failed round up to OWED_RETRY_MAX_MS, before a round tries it again; one the
   * platform refused for good (a 4xx) is not tried by a round again until the platform connects anew
   * (`fresh`) or the chat takes a message. `up`: the round stops when the platform is down again.
   * Returns how many answers went out.
   */
  async flushOwedOn(p: Platform, o: { up?: () => boolean; gapMs?: number; fresh?: boolean } = {}): Promise<number> {
    const gapMs = o.gapMs ?? this.opts.owedGapMs ?? 1_000;
    // A new connection (`fresh`): every chat of the platform is tried again, "refused for good" too.
    if (o.fresh) for (const k of this.owedRetry.keys()) if (parseSessionKey(k).platform === p) this.owedRetry.delete(k);
    for (const k of this.owedRetry.keys()) if (!this.owed.count(k)) this.owedRetry.delete(k);
    let n = 0, first = true;
    for (const key of this.owed.keys()) {
      if (parseSessionKey(key).platform !== p) continue;
      const wait = this.owedRetry.get(key);
      if (wait && (wait.final || wait.at > this.now())) continue;
      if (o.up && !o.up()) break;
      if (!first && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
      first = false;
      const r = await this.flushOwed(this.chatOf(key));
      n += r.sent;
      if (!r.ok) {
        // A chat that took some of its answers this round starts its count again.
        const k = (r.sent ? 0 : wait?.n ?? 0) + 1;
        this.owedRetry.set(key, { n: k, at: this.now() + Math.min(OWED_RETRY_MS * 2 ** (k - 1), OWED_RETRY_MAX_MS), final: !!r.final });
        if (r.final) this.log(`late answers held key=${key}: the platform refused the chat; tried again with its next message or the platform's next connect`);
      }
    }
    return n;
  }

  /** Answers a connect round may try now (flushOwedOn), for one platform's chats. */
  owedDue(p: Platform): number {
    const now = this.now();
    return this.owed.keys().filter((k) => parseSessionKey(k).platform === p).filter((k) => { const w = this.owedRetry.get(k); return !w || (!w.final && w.at <= now); }).length;
  }

  /** Keep an answer the chat could not be sent. The first one after the chat had none starts clean: a
   *  connect round's wait or refusal mark left from answers that are gone (aged out) does not hold it. */
  private keepOwed(key: string, text: string): void {
    if (!this.owed.count(key)) this.owedRetry.delete(key);
    this.owed.add(key, text);
  }

  /** Answers kept, for one platform's chats or in all. */
  owedCount(p?: Platform): number {
    return p ? this.owed.keys().filter((k) => parseSessionKey(k).platform === p).reduce((n, k) => n + this.owed.count(k), 0) : this.owed.count();
  }

  /** Kept answers sent on a platform since the daemon started. */
  lateSentCount(p: Platform): number { return this.lateSent.get(p) ?? 0; }

  /**
   * A direct chat with one of the owners on this platform, where Angelia can tell the owner about the
   * instance itself (a platform that is down): a route of a DM whose chat is an owner (the route's own
   * or onboard's), else a DM with a session whose route names that chat an owner. Never a group.
   */
  ownerChat(p: Platform): string | undefined {
    const owners = (r: Route) => [...(this.cfg.onboard?.owners ?? []), ...r.owners].map(String);
    const bare = (chat: string) => chat.replace(/@.*$/, '');
    for (const r of this.cfg.routes) {
      const chat = String(r.chat);
      if (r.platform === p && r.thread === undefined && !isGroupChat(p, chat) && owners(r).includes(bare(chat))) return sessionKey({ platform: p, chat });
    }
    return this.map.keys().find((key) => {
      const k = parseSessionKey(key);
      if (k.platform !== p || k.thread || isGroupChat(k.platform, k.chat)) return false;
      const route = matchRoute(this.cfg, k);
      return !!route && owners(route).includes(bare(k.chat));
    });
  }

  /**
   * One send, tried again when the platform is down for a moment: WhatsApp between a close and its
   * reconnect, Telegram's network or its 429 (its own wait is used), a server error. A refusal that
   * will not change (finalSendError: a 4xx other than the connection's 401, 408, 428, 429 and 440; a
   * chat that is gone, a bot that was blocked) is not.
   */
  private async retrySend<T>(send: () => Promise<T>): Promise<T> {
    const waits = this.opts.sendRetryMs ?? SEND_RETRY_MS;
    for (let n = 0; ; n++) {
      try { return await send(); }
      catch (e) {
        // Telegram (grammY) gives error_code, WhatsApp (Baileys, a Boom error) output.statusCode.
        const err = e as { parameters?: { retry_after?: number } };
        if (finalSendError(e) || n >= waits.length) throw e;
        const wait = err.parameters?.retry_after ? Math.min(err.parameters.retry_after * 1000, 300_000) : waits[n];
        this.log(`send failed, again in ${Math.round(wait / 1000)} s: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  /**
   * The agent's own words. With `media_tags` on for the profile, a `MEDIA:<absolute path>` line is
   * pulled out and the file is attached; the rest goes as text. Off by default: the road should not
   * read meaning into the brain's text unless this chat asked it to.
   */
  private async replyFromAgent(i: Inbound, text: string, profile: Profile, held = false, plain = false): Promise<void> {
    // A progress batch (`held`) never tags: the answer that follows may tag the same member again.
    const mentions = !held;
    // An app turn's answer stays with the client; a file line in it is left as text there.
    if (!profile.media_tags || i.surface === 'app') return this.reply(i, text, held, mentions, plain);
    const { text: rest, media } = extractMediaTags(text);
    if (rest) await this.reply(i, rest, held, mentions, plain);
    for (const req of media) {
      try { await this.sendMediaTo(sessionKey(i), req); }
      catch (e) {
        this.log(`media failed key=${sessionKey(i)} ${(e as Error).message}`);
        // Angelia's own line: when it cannot be sent either it is logged and dropped. Thrown on, it
        // would be kept as an answer the chat is owed, and posted later as the agent's words.
        await this.reply(i, e instanceof MediaError ? `Could not attach that file: ${e.message}` : 'Could not attach that file.')
          .catch((err) => this.log(`media failure line not sent key=${sessionKey(i)} ${(err as Error).message}`));
      }
    }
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
      return route?.profile === name && [...(this.cfg.onboard?.owners ?? []), ...route.owners].map(String).includes(k.chat.replace(/@.*$/, ''));
    });
  }

  /** `end: false` is "we are done with it for now": a backend that can survive on its own keeps
   *  the session running (and visible in the Claude app) and is reattached on the next message. */
  private async dropBrain(key: string, end = true, restart = false): Promise<void> {
    this.era.set(key, (this.era.get(key) ?? 0) + 1);
    await this.forget(key, end, restart);
  }

  /** Let go of a brain and always end its process first. Deleting the map entry alone leaves a
   *  child running with no owner: it survives the turn, the reap and the daemon itself. */
  private async forget(key: string, end = true, restart = false): Promise<void> {
    const b = this.brains.get(key);
    this.brains.delete(key);
    const parked = this.parked.get(key);
    if (end && parked && parked !== b) { this.parked.delete(key); await this.end(key, parked); }
    if (!b?.alive) return;
    if (!end && b.release) {
      const name = (b as { name?: unknown }).name;
      if (typeof name === 'string') { if (b.openTaskCount?.()) this.busyPanes.set(name, Date.now()); else this.busyPanes.delete(name); }
      try { await b.release(restart ? { restart } : undefined); this.parked.set(key, b); return; }
      catch (err) { this.log(`release failed key=${key} ${(err as Error).message}`); }
    }
    await this.end(key, b);
  }

  private async end(key: string, b: Brain): Promise<void> {
    try { await b.stop(); } catch (err) {
      this.log(`stop failed key=${key} ${(err as Error).message}`);
      try { b.kill(); } catch { /* already gone */ }
    }
  }

  /** The tmux sessions this daemon stands behind (each chat's active session on a tui profile, and every
   *  brain it holds), and the name prefixes of its tui profiles: a pane with one of those prefixes and
   *  none of these names is an orphan (brain/tui.ts, sweepPanes). */
  tuiPanes(): { keep: Set<string>; prefixes: string[] } {
    const keep = new Set<string>();
    for (const b of [...this.brains.values(), ...this.parked.values(), ...[...this.background.values()].map((e) => e.brain)]) { const n = (b as { name?: unknown }).name; if (typeof n === 'string') keep.add(n); }
    for (const key of this.map.keys()) {
      const p = this.profileFor(key);
      const row = this.map.getActive(key);
      if (p?.tui && p.backend === 'claude-code' && row) keep.add(remoteControlName(p, { id: row.id, started: row.started }));
    }
    const prefixes = Object.values(this.cfg.profiles).filter((p) => p.tui && p.backend === 'claude-code').map((p) => remoteControlName(p, { id: '', started: false }));
    return { keep, prefixes: [...new Set(prefixes)] };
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
      const p = this.profileFor(key);
      if (!name || held.has(name) || out.has(name) || !p?.tui || p.backend !== 'claude-code') return;
      if (now - (this.busyPanes.get(name) ?? -Infinity) < TEAMMATE_MAX_MS) return;
      const bin = this.binFor(p);
      out.set(name, { name, key, ...(bin ? { bin } : {}), ...(transcript ? { transcript } : {}) });
    };
    for (const [key, b] of this.parked) add(key, nameOf(b), (b as { transcriptFile?: string }).transcriptFile);
    const root = typeof this.opts.transcripts === 'string' ? this.opts.transcripts : projectsDir();
    for (const key of this.map.keys()) {
      const p = this.profileFor(key);
      const row = this.map.getActive(key);
      if (p && row) add(key, remoteControlName(p, { id: row.id, started: row.started }), join(root, projectFolder(p.cwd), `${row.id}.jsonl`));
    }
    return [...out.values()];
  }

  /** Asked right before the pane reap ends a pane: no brain took its chat since the list was made, and
   *  nothing runs or waits there. Its transcript shows no background shell, subagent or teammate open;
   *  a transcript that cannot be read keeps it, for TEAMMATE_MAX_MS at the most. */
  mayEndPane(p: IdlePane, now = Date.now()): boolean {
    if (this.brains.has(p.key) || this.running.has(p.key) || this.queue.queued(p.key) !== 0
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
    if (this.keptPanes.get(p.name) !== why) { this.keptPanes.set(p.name, why); this.log(`tmux: pane ${p.name} key=${p.key} kept: ${why}`); }
    if (this.keptPanes.size > 200) this.keptPanes.delete(this.keptPanes.keys().next().value!);
    return false;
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
    const limit = this.cfg.defaults.idle_exit_minutes * 60_000;
    for (const [key, b] of this.brains) {
      // A request waiting for the owner (one asked between turns, tmux mode) is work too: reaping would
      // take it from the chat; it times out by itself.
      // So is a background task or a teammate still at work: print mode would end it, and a pane let go
      // of forgets it, so its report stays unread.
      if (b.alive && now - b.lastUsedAt > limit && this.queue.queued(key) === 0 && !b.pendingPermissionCount && !b.openTaskCount?.()) { this.log(`reap key=${key}`); await this.dropBrain(key, false); }
    }
  }

  /** `running`: a turn is being answered now, so a client that connects mid-turn can show it. */
  status(): { key: string; alive: boolean; queued: number; running: boolean }[] {
    return [...this.brains].map(([key, b]) => ({ key, alive: b.alive, queued: this.queue.queued(key), running: this.running.has(key) }));
  }

  /** The permission requests waiting for an answer now, every chat, oldest first. */
  waitingPermissions(): WaitingPermission[] {
    return [...this.asks.values()].flatMap((m) => [...m.values()]).sort((a, b) => a.at.localeCompare(b.at));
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
    await this.notify(a.key, screenAlarmLine(a));
  }

  /** The chats with a turn running now (a deferred restart waits for them, daemon/deferred-restart.ts). */
  runningKeys(): string[] { return [...this.running.keys()]; }

  /** Turns running and waiting for a chat, held messages included (a deferred restart waits for them). */
  queuedFor(key: string): number { return this.queue.queued(key); }

  /** Each chat's tmux pane, for a permission dialog no relay accounts for: the active session of every
   *  chat on a tui profile. Not one read in the background, nor one whose turn is read now (each reader
   *  tells its own chat). */
  private dialogPanes(): { key: string; name: string }[] {
    const away = new Set([...this.background.values()].map((e) => (e.brain as { name?: unknown }).name));
    const out: { key: string; name: string }[] = [];
    for (const key of this.map.keys()) {
      const p = this.profileFor(key);
      const row = this.map.getActive(key);
      if (this.running.has(key) || !p?.tui || p.backend !== 'claude-code' || !row) continue;
      const name = remoteControlName(p, { id: row.id, started: row.started });
      if (!away.has(name)) out.push({ key, name });
    }
    return out;
  }

  /** At startup: a turn the last shutdown cut off from its reader, in a pane that runs on (a tui
   *  session). The brain holds the chat again, as after `/resume`, and `follow` reads the turn for it.
   *  Undefined when the pane is gone or the chat's session is another one now. A brain a message made
   *  alive first is the same pane, by name: it is taken, unless a turn of its own runs in it already. */
  private async adoptTurn(key: string, session: string, since: number, inTime: () => boolean = () => true): Promise<Brain | undefined> {
    const name = this.profileName(key), row = this.map.getActive(key);
    if (!name || !row || row.id !== session) return undefined;
    const held = this.brains.get(key);
    if (held?.alive && this.running.has(key)) return undefined;
    const b = held?.alive ? held : this.makeBrain(key, name, row);
    if (!b.adopt || !b.follow || !(await b.adopt(since).catch(() => false))) return undefined; // never started: nothing to end
    // Too late (restoreTurns gave the chat the cut line): never in place of a brain made since.
    if (!inTime()) return undefined;
    this.brains.set(key, b);
    this.parked.delete(key);
    return b;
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
      if (!(b?.alive && b.follow && b.adopt && b.release && b.turnSentAt !== undefined && row && this.cfg.profiles[this.profileName(key) ?? '']?.tui)) continue;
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
    const taken = takeAdoptTurns(this.opts.stateDir ?? join(homedir(), '.angelia'));
    // Pending from the take: the file is gone now, and a stop before each is adopted writes it back (cutTurns).
    for (const t of taken) this.pendingAdopt.set(t.key, t);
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

  async shutdown(): Promise<void> {
    // A message waiting for a safe moment in a running turn, or a turn injected behind one, is dropped
    // from here on, never typed (intoTurn, injectTurn).
    await this.beforeStop();
    for (const a of this.questions) a.abort();
    // A tmux turn's last heartbeat is kept: its hooks wait for the next daemon (release, restart).
    await Promise.all([...this.brains.keys()].map((k) => this.dropBrain(k, false, true)));
    for (const k of this.resends.keys()) this.dropResend(k, 'the daemon stops');
    // Stopped: an orchestrator used after its shutdown (a test, an embedding) takes turns again.
    this.stopping = false;
  }
}

/** A permission request that waits for an answer, as `GET /permissions` lists it. */
/** A file for `attach`: its path, and where the person picked it when the path is the app's copy. */
export interface AttachFile { path: string; from?: string }

export interface WaitingPermission { key: string; at: string; id: string; tool: string; preview: string; detail?: string }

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

const AUDIO_EXT = /\.(ogg|opus|oga|m4a|mp3|wav|aac|flac|amr)$/i;

/** Files are handed to the agent by path. A voice note is labelled as such: the agent, not the router, transcribes it. */
/** A first turn worth one retry under a fresh id: the child exited, or a tmux pane died before its
 *  first prompt. The pane case covers an id Claude already holds a transcript for ("Session ID ...
 *  already in use"), which otherwise fails every message until /new (seen 2026-09-29 and -30). */
export function freshRetry(reason: string | undefined): boolean {
  const r = String(reason ?? '');
  return r.startsWith('exit') || r.startsWith(START_EXIT);
}

export function mediaLine(path: string): string {
  return AUDIO_EXT.test(path) ? `\n[voice note: ${path}]` : `\n[file: ${path}]`;
}

/** A message that starts with a slash is a command for the agent's own CLI (`/compact`, a custom
 *  command). The CLI matches those at the start of the message, so the envelope would hide them.
 *  Router commands are dispatched before this and never reach here. */
export function isAgentCommand(i: Pick<Inbound, 'text' | 'media'>): boolean {
  return i.media.length === 0 && /^\/[a-zA-Z]/.test(i.text.trim());
}

/** `/compact now` -> `compact`. */
export function agentCommandName(text: string): string {
  return text.trim().slice(1).split(/\s/)[0].toLowerCase();
}

/** The executable profile `p` would run on CLI `b`: its own `bin` on its CLI; on another, the one /backend
 *  kept under `backends.<cli>.bin` when the profile last left that CLI (switch-backend.ts), else the
 *  default name. A CLI reachable only through that kept path would otherwise count as not installed. */
export function backendBin(p: Profile, b: BackendName): string {
  return b === p.backend ? profileBin(p) : profileBin({ ...p, backend: b, bin: p.backends?.[b]?.bin });
}

/** What the agent is given for a turn: the envelope plus the message, or, when the router allowed it
 *  (`bare`), a CLI command as typed. */
export function agentText(i: Inbound, bare = isAgentCommand(i)): string {
  if (bare && isAgentCommand(i)) return i.text.trim();
  return envelope(i) + quoteBlock(i.quoted) + '\n\n' + quoteLookalikes(i.text) + i.media.map(mediaLine).join('');
}

/** At most this many characters of a quoted message reach the agent: a reply to a long answer must
 *  not send that answer whole again. */
export const QUOTE_MAX = 2000;

/** The line above a quote. The quoted text and its author come from the sender's app, which can send
 *  anything (a modified client can forge the quote), so the agent is told the author is not verified.
 *  The self prompt (daemon/self.ts) says the same. */
export const QUOTE_LABEL = "Replying to (quoted by the sender's app; author not verified):";

/** The message a reply quotes, under the envelope, with every line behind ">", so no line of it can
 *  pose as an envelope. Any line break counts, not only `\n`: handle() cleans the quote, and this does
 *  not rely on it. Cut at QUOTE_MAX characters (whole code points, so no emoji is split), with "…". */
function quoteBlock(quoted: string | undefined): string {
  let q = quoted?.trim();
  if (!q) return '';
  const chars = Array.from(q);
  if (chars.length > QUOTE_MAX) q = chars.slice(0, QUOTE_MAX).join('').trimEnd() + '…';
  return '\n' + QUOTE_LABEL + '\n' + q.split(/\r\n|[\r\n\v\f\u0085\u2028\u2029]/).map((l) => `> ${l}`).join('\n');
}

/** A line in the sender's own text shaped like one Angelia writes (an envelope, a `[file: …]` or
 *  `[voice note: …]` line) is quoted with ">", so a member cannot pose as the owner in a second
 *  envelope, or hand the agent a file line pointing at a key. The self prompt tells the agent so. */
export function quoteLookalikes(text: string): string {
  return text.split('\n').map((l) => (/^\s*\[\s*(whatsapp|telegram|desk\s*app|file\s*:|voice note\s*:)/i.test(l) ? `> ${l}` : l)).join('\n');
}


/** The first line of a turn. A chat message's starts with its platform (`[whatsapp group …]`); a turn the
 *  owner typed in the desk app starts with `[desk app`, so it can never read as a chat message: the
 *  agent posts the result of work a chat message started, and never of the owner's (ADR 0018). */
export function envelope(i: Inbound): string {
  const kind = i.isGroup ? 'group' : 'dm';
  const name = i.senderName ? cleanName(i.senderName) : '';
  const who = name ? `${name} (${i.sender})` : i.sender;
  const chat = `${i.platform} ${kind} ${i.chat}${i.thread ? ` thread ${i.thread}` : ''}`;
  if (i.surface === 'app') return `[desk app · the owner (local) · session of ${chat}]`;
  return `[${chat} · ${who}]`;
}

/** Where questions keep their work files: under compiled/, which every profile's deny floor closes.
 *  Emptied on first use in a process, so a daemon that died mid-question leaves nothing behind. */
/** At most this many requests join one open request (joinDuplicate). */
const JOIN_MAX = 3;
/** What the decision log and the joins need of an asked request: its profile, whether the default level
 *  asked it (no rule), the approve rule it falls under, its identity, and the turn that asked it. */
interface AskMeta { name: string; plain: boolean; kind?: string; sig: string; turn: string }
interface Joined { id: string; tool: string; preview: string; meta: AskMeta }
function byText(by: 'chat' | 'app' | 'timeout' | 'terminal'): string {
  return by === 'chat' ? 'the owner in the chat' : by === 'app' ? 'the owner in the desk app' : by === 'terminal' ? 'the Claude app or the pane' : 'the clock';
}

/** A request's identity for joining duplicates (Orchestrator.joinDuplicate): its tool and exact input,
 *  keys in order. A request with no input is never joined. */
function sigOf(e: { id: string; tool: string; preview: string; request?: { tool: string; input?: unknown } }): string {
  const canon = (v: unknown): string => Array.isArray(v) ? `[${v.map(canon).join(',')}]`
    : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`
    : JSON.stringify(v ?? null);
  // No input: the preview is cut and may hide a difference, so the request is its own (its id) and joins nothing.
  return e.request && e.request.input !== undefined ? `${e.request.tool}\u0000${canon(e.request.input)}` : `${e.tool}\u0000${e.preview}\u0000${e.id}`;
}

/** Where /resends the owner said yes to are kept through a restart (Orchestrator.saveResends). */
const RESENDS_FILE = 'resends.json';
/** A kept /resend whose reset passed longer ago than this is not sent after a restart. */
const RESEND_STALE_MS = 3_600_000;

const cleared = new Set<string>();
function askRoot(stateDir: string): string {
  const root = join(stateDir, 'compiled', 'ask');
  if (!cleared.has(root)) { rmSync(root, { recursive: true, force: true }); cleared.add(root); }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}
