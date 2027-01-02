import { z } from 'zod';
import { APP_COMMANDS } from '../../core/commands.js';
import type { ChatEvent } from '../../core/events.js';
import type { ChatHistory, HandoffResult, ListedPermission } from '../../core/orchestrator.js';
import type { SessionRow } from '../../core/types.js';
import type { ProfileJson } from '../../instance/profiles.js';
import type { JobsView } from '../../jobs/jobs-view.js';
import type { JobEditRequest, JobEditResult } from '../../jobs/jobs-edit.js';
import { ORIGIN_KINDS, type Grant, type OriginItem, type TurnOrigin } from '../../core/turn-origin.js';
import { NEW_NAME_MAX, PURPOSE_MAX } from '../../core/new-profile.js';
import { NOTICE_STATUSES, NOTICE_TEXT_MAX, type LedgerRow } from '../../core/notices.js';

/**
 * Every route the local API answers, with what it takes and what it gives. The server serves a path
 * only when it is in this table, and `angelia api spec` prints this table as an OpenAPI document, so
 * the published contract and what the daemon does cannot part ways.
 *
 * `stable`: version 1 of the contract. Within version 1 a stable route only gains: a new optional
 * field in, a new field or event type out, a new route. Removing or changing anything stable is
 * version 2 (`api` in `/healthz`). `internal`: there for Angelia's own clients (the desktop app, the
 * CLI), and it may change in any release.
 */
/** The version of the API's contract. A client refuses another. */
export const DESK_API_VERSION = 1;
/** What this daemon adds to version 1, so a client can offer it or say to update. An old daemon
 *  ignores a field it does not know (files sent to it would be dropped without a word). */
export const DESK_FEATURES = ['command', 'files', 'views', 'openapi', 'tool-calls', 'turn-origin', 'permission-digest', 'permission-count', 'job-timers'] as const;

export interface Route {
  method: 'GET' | 'POST';
  path: string;
  summary: string;
  description?: string;
  /** none: no token; owner: the owner's token only; any: the owner's, or an agent's for its own chat
   *  (and for another profile's chat when the daemon allows that, with `from`). */
  token: 'none' | 'owner' | 'any' | 'chat' | 'chat-or-owner';
  stability: 'stable' | 'internal';
  query?: z.ZodObject;
  body?: z.ZodObject;
  /** The 200 answer: a JSON body, or, for a stream, one event's `data`. */
  response: z.ZodType;
  stream?: true;
  /** Error statuses beyond 403 (bad token), each with an `{ error }` body. */
  errors: number[];
  /** A request that succeeds against a daemon with chat `telegram:1` routed to profile `a` (the tests
   *  send it). For GET, the query. */
  example?: Record<string, unknown>;
  /** A realistic 200 answer to show (a test checks it against `response`). For a stream, one event. */
  answer?: unknown;
}

const key = z.string().min(1).describe('A routed chat as `platform:chat`, such as `telegram:123456` or `whatsapp:1203630000…@g.us`; `angelia profiles --json` lists them.');
const from = z.string().optional().describe('An agent writing into another profile\'s chat names its own chat here; its own token then counts. Not for the owner.');
const legacyToken = z.string().optional().meta({ deprecated: true }).describe('The token, for clients that predate the Authorization header. Prefer the header.');
const profile = z.string().describe('A profile name from the routing table.');
const ok = z.object({ ok: z.literal(true) });
/** /send and /send-media, for the chat's own agent's line: what the platform said of it. */
const delivered = {
  ids: z.array(z.string()).optional().describe('The platform\'s message ids, where it names them (the chat\'s own token, no `source`).'),
  status: z.enum(['sent', 'acked', 'delivered', 'read', 'failed']).optional().describe('How far the least delivered part got: `acked` the platform\'s server took it; `sent` handed over with no ack within 10 s, even after the socket was reopened and the message relayed once under the same id (the CLI prints `not confirmed` and exits 1; do not send again before `angelia export` shows its status). In a group, `read` means one member read it, not the owner. A refusal is an error, not this.'),
};

export const ErrorBody = z.object({ error: z.string().describe('Says what went wrong; safe to show.') });

export const SessionRowSchema = z.object({
  id: z.string(),
  created_at: z.string(),
  last_used_at: z.string(),
  turns: z.number(),
  started: z.boolean(),
  label: z.string(),
  backend: z.string().optional().describe('The CLI that owns this session.'),
  model: z.string().optional().describe('A /model override for this session only.'),
  effort: z.string().optional().describe('An /effort override for this session only.'),
  background_since: z.string().optional().describe('A handoff moved the chat on while this session\'s turn was running.'),
});

export const HistoryItemSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  at: z.string().optional().describe('ISO time.'),
  tools: z.array(z.string()).optional().describe('Tools the assistant used in this message, each once.'),
  calls: z.array(z.object({
    id: z.string().describe('The CLI\'s own id of the call.'),
    tool: z.string(),
    what: z.string().describe('One line on what it ran, from its input: a shell command\'s description or the command, a file path, a pattern, a URL. Never a file\'s contents or the tool\'s output. Can be empty.'),
    state: z.enum(['running', 'background', 'done', 'failed', 'stopped']).describe('`running`: no result yet. `background`: it left a task running on its own, not ended yet. `stopped`: a background task was killed, or the call got no result and the conversation went on. New states may appear: show an unknown one as ended.'),
  })).optional().describe('Each tool call of the message, in order, at most 200 (feature `tool-calls`, Claude Code only).'),
});

export const ChatHistorySchema = z.object({
  session: z.string().nullable().describe('The session read; null when the chat has none yet.'),
  supported: z.boolean().describe('False for a CLI whose history Angelia cannot read yet.'),
  items: z.array(HistoryItemSchema),
  more: z.boolean().describe('Older messages exist before the first item.'),
  cursor: z.string().optional().describe('With `more`: pass it as `before` to get the page of older messages. Opaque.'),
});

const digest = z.string().describe('SHA-256, hex, of `{"input":…,"tool":…}` as JSON with sorted keys and no spaces, over the tool\'s whole input, not the preview. Absent when the CLI gave no whole input, or one with a number that cannot be read exactly (feature `permission-digest`).');
const count = z.number().int().min(1).describe('How many identical requests of one turn one answer covers, this one among them (feature `permission-count`).');
export const WaitingPermissionSchema = z.object({
  key: z.string(), at: z.string(), id: z.string(), tool: z.string(), preview: z.string(), detail: z.string().optional(), digest: digest.optional(), count,
});

export const OriginItemSchema = z.object({
  kind: z.enum(ORIGIN_KINDS).describe('owner: a sender listed in turn_origin.owners. member: any other person. profile: another profile\'s agent. job: a scheduled job. turn: `angelia turn`, a handoff brief, lines posted into the chat, a plugin\'s text, anything read back from a file after a restart, a row the CLI ran that nobody typed. ask: `angelia ask` answered from a copy of the session. app: the owner in the desk or phone app. New kinds may appear: treat an unknown one as not owner.'),
  sender: z.string(), chat: z.string(), at: z.string().describe('ISO time the daemon took it.'),
  brief: z.literal(true).optional().describe('The brief of a new session (this chat\'s last messages, quoted). It bars an owner grant, but not a job change or a notify asked for in the same turn.'),
  own_lines: z.literal(true).optional().describe('Lines of Angelia\'s own posted into this chat (a job added by its agent, a notify preview or report, a restart, a stall), or the fixed line a retried turn starts with. They bar an owner grant, but not a job change or a notify asked for in the same turn.'),
});
const sessionFields = {
  session_clean: z.boolean().describe('Every input the CLI session took since this daemon saw it begin is `owner`. False for a session begun before (a restart, /resume); /new starts a clean one.'),
  session_reason: z.string().optional().describe('The first input that was not an owner\'s, or why the session is not known clean.'),
};
export const TurnOriginSchema = z.union([
  z.object({ running: z.literal(false), ...sessionFields }),
  z.object({ running: z.literal(true), turn: z.string(), started: z.string(), backend: z.string().describe('The CLI running the turn.'),
    pending: z.boolean().describe('The CLI has not shown yet that this turn\'s prompt was typed into an idle session: no grant meanwhile.'),
    items: z.array(OriginItemSchema), ...sessionFields }),
]);
export const GrantSchema = z.object({ grant: z.string(), turn: z.string(), expires: z.string() });

const turnEnvelope = { key: z.string(), at: z.string() };
export const ChatEventSchema = z.discriminatedUnion('type', [
  z.object({ ...turnEnvelope, type: z.literal('turn'), turn: z.string(), text: z.string(), sender: z.string(), surface: z.enum(['chat', 'app']), queued: z.number() })
    .describe('A turn began. `surface: app`: the owner typed it in a client, and the answer goes back to that client only.'),
  z.object({ ...turnEnvelope, type: z.literal('progress'), text: z.string() }).describe('A line the agent said along the way.'),
  z.object({ ...turnEnvelope, type: z.literal('out'), text: z.string() }).describe('A line the chat got (or, for an app turn, would have got).'),
  z.object({ ...turnEnvelope, type: z.literal('permission'), id: z.string(), tool: z.string(), preview: z.string(), detail: z.string().optional(), digest: digest.optional(), count })
    .describe('The agent waits for a yes or no; answer it with POST /permission.'),
  z.object({ ...turnEnvelope, type: z.literal('permission-count'), id: z.string(), count })
    .describe('The open request `id` stands for another number of identical requests now: the agent asked the same again in this turn, or one of them ended by itself.'),
  z.object({ ...turnEnvelope, type: z.literal('permission-answered'), id: z.string(), allow: z.boolean(), by: z.enum(['chat', 'app', 'timeout', 'terminal']), plugin: z.string().optional().describe('With `by: app`: the id of the plugin that gave the answer, in the place of a client of the owner (feature `permission-digest`).') }),
  z.object({ ...turnEnvelope, type: z.literal('turn-end'), turn: z.string(), ok: z.boolean(), reason: z.string().optional(), queued: z.number() }),
]);

const ProfileSchema = z.object({
  name: z.string(),
  backend: z.string(),
  tui: z.boolean(),
  model: z.string().nullable(),
  folder: z.string(),
  role: z.enum(['admin', 'owner', 'customer']).optional().describe('The profile\'s role; absent when it has none.'),
  over_role: z.array(z.string()).optional().describe('The role\'s settings this profile sets otherwise.'),
  chats: z.array(z.object({
    chat: z.string(), session: z.string().nullable(), sessions: z.array(z.string()),
    backend: z.string().optional(), tui: z.boolean().optional(), model: z.string().nullable().optional(),
  })),
  settings: z.record(z.string(), z.unknown()).describe('The table\'s settings for the profile. Its keys may grow. `permission_prompts`: `chat` (requests are asked, or approved by a rule) or `deny` (the default refuses: refused at once, nothing to answer). `permissions`: `{ default, refuse, ask, approve }`, the default (refuse | ask | approve) and the rules that beat it, in Claude Code\'s rule syntax.'),
});

const JobsSchema = z.object({
  file: z.string(),
  jobs: z.array(z.object({
    name: z.string(), when: z.string(), kind: z.enum(['turn', 'send', 'run']), what: z.string(), chat: z.string().nullable(),
    enabled: z.boolean(),
    installed: z.boolean().optional().describe('Its timer is on this machine and enabled (launchd, or a systemd timer on Linux). Absent when that cannot be known; then `timerUnknown` is true. Before the feature `job-timers` it was always there, and always false on Linux.'),
    timerUnknown: z.literal(true).optional(), runs: z.array(z.object({ at: z.string(), result: z.string() })),
    state: z.enum(['done', 'passed']).optional().describe('A one-time (at) job after its moment: done when it ran since, passed when it did not.'),
    chat_token: z.literal(true).optional().describe('A run that gets its chat\'s own token (`chat_token: true`); absent when it is off.'),
  })),
  error: z.string().optional(),
});

const HandoffSchema = ok.extend({ key: z.string(), profile: z.string(), mode: z.enum(['session', 'brief']), said: z.string() });

const sourceField = z.string().max(60).optional().describe('Who posted, as the chat\'s agent is told (printable, no [ ] or ·). The owner\'s token without it is `owner`; another profile\'s agent is always `profile <name>`; the chat\'s own token may not claim owner, angelia or profile.');
const fileItem = z.union([z.string().min(1), z.object({ path: z.string().min(1), from: z.string().min(1).optional() })]);
/** Files one app turn may carry. */
export const TURN_FILES_MAX = 10;
/** Owner-only views of a profile, for Angelia's desktop app. Their shapes may change in any release. */
const view = z.looseObject({}).describe('A view for Angelia\'s desktop app; its shape may change in any release.');

/** POST /job; the server reads the body through it. */
export const JobEditBody = z.object({
  action: z.enum(['add', 'edit', 'rm']),
  name: z.string().min(1).max(40).describe('The job\'s name: letters, digits, - and _.'),
  key: z.string().optional().describe('An agent\'s token: its own chat, as ANGELIA_SESSION_KEY holds it. The job is its profile\'s.'),
  profile: z.string().optional().describe('The owner\'s token: the profile whose job it is (required then).'),
  job: z.object({
    schedule: z.string().optional().describe('Five-field cron; replaces every: and at: on edit.'),
    every: z.string().optional().describe('30m, 2h, 1d; replaces schedule: and at: on edit.'),
    at: z.string().optional().describe('Once, at a local date and time, "YYYY-MM-DD HH:MM", in the future; replaces schedule: and every: on edit. A one-time turn counts once on its own date toward the turn limit; a send or run, none.'),
    chat: z.string().optional().describe('A chat routed to the profile; needed when it has several.'),
    turn: z.string().optional(), send: z.string().optional(), run: z.string().optional(),
    timeout_seconds: z.number().positive().optional(), enabled: z.boolean().optional(),
    tools: z.array(z.string().min(1)).max(50).optional().describe('A turn\'s permission rules it may use without being asked; replaces the list, [] clears it. Granted only with session: new (a job with tools and no session: new is refused). An agent\'s job never gets grants, whoever asked: one whose tools the profile does not already approve waits, off, for the owner\'s edit, which grants them.'),
    session: z.enum(['new', 'chat']).optional().describe('A turn: `new` runs it in a session of its own, `chat` (the default) in the chat\'s.'),
    chat_token: z.boolean().optional().describe('A run: true gives the command its chat\'s own token (`ANGELIA_API_TOKEN`, `ANGELIA_SESSION_KEY`) outside a sandbox too, so it acts as that chat\'s agent; the job\'s `chat` is written with it (the profile\'s one chat when none is given). false takes it away. true is for the owner\'s token only: 403 for an agent, as is its change or removal of a job that has it. An edit without it, other than `enabled: false`, is refused (409) when the file has it and no timer carries this very job: it is not known then if the owner set it.'),
  }).strict().optional().describe('add: the job; edit: the fields to change (one action given replaces the other two).'),
  token: legacyToken,
});
const JobEditSchema = ok.extend({
  action: z.enum(['add', 'edit', 'rm']), profile: z.string(), job: z.string(),
  when: z.string().optional(), chat: z.string().optional(), what: z.string().optional(),
  timer: z.string().describe('installed, removed, or why there is none.'),
  told: z.array(z.string()).describe('The chats told of the change: the owner\'s, and the profile\'s.'),
  commit: z.string().describe('What happened in git.'),
  warnings: z.array(z.string()).describe('What failed after a change that was made (a chat not told, no commit); the change stands.'),
  notes: z.array(z.string()).describe('What the owner should know of the job\'s `chat_token`, where nothing failed: its script changed, the timer\'s pin does not cover its code, or the field went with the mark of an agent\'s job.'),
});

/** What a job's timer adds to its turn (POST /turn `job`, ADR 0021). */
export const TurnJobBody = z.object({
  grants: z.array(z.string().min(1)).max(50).optional().describe('Permission rules the turn may use without being asked (the job\'s `tools:`, as its run found them granted).'),
  session: z.literal('new').optional().describe('Run in a new session of the profile, beside the chat\'s own; its answer is posted to the chat.'),
  by_agent: z.boolean().optional().describe('The job is its agent\'s (`by: agent`): the prompt is labelled as the chat\'s agent\'s, never as the owner\'s.'),
  timeout_seconds: z.number().positive().max(86_400).optional().describe('With session: new, when it is stopped. Default 600.'),
}).strict();

/** POST /notify; the server reads the body through it (and checks that `names`, when given, is as long as `targets`). */
export const NotifyBody = z.object({
  key,
  targets: z.array(z.string()).min(1).describe('Each `whatsapp:<8 to 15 digits>` (E.164 without +, for example `whatsapp:15551234567`) or `whatsapp:<id>@g.us`.'),
  names: z.array(z.string()).optional().describe('A name for each target, in order (`\'\'` for none), shown in the preview beside the number; exactly as many as `targets`. No digits, `+` or parentheses.'),
  text: z.string().describe(`1 to ${NOTICE_TEXT_MAX} characters, sent as written once bidi, zero-width and control characters are taken out; the preview must fit one message of the chat.`),
  token: legacyToken,
});
/** POST /profile/new. */
export const NewProfileBody = z.object({
  key,
  name: z.string().describe(`The group's name, and the profile's (in lower case, with hyphens): 1 to ${NEW_NAME_MAX} letters, digits, spaces and - _ & '.`),
  purpose: z.string().optional().describe(`What the profile is for, shown in the preview and given to the new agent: at most ${PURPOSE_MAX} characters.`),
  token: legacyToken,
});
/** POST /reload. */
export const ReloadBody = z.object({ key: key.optional(), token: legacyToken });
export const ReloadAnswerSchema = z.object({
  status: z.enum(['applied', 'nothing', 'asked', 'waiting', 'restart']).describe('`applied`: live now; nothing in it needed a yes. `nothing`: the daemon runs on the table as it is. `asked`: the changes are in a chat, for an owner\'s yes. `waiting`: the same changes are there already. `restart`: nothing was taken, since some of them need a restart.'),
  changes: z.number().optional().describe('`applied`: how many.'),
  waiting: z.number().optional().describe('`applied`: how many profiles take it only once nothing of theirs runs (a turn, a job, a command): the asking agent\'s own too, when it reaches it.'),
  where: z.enum(['here', 'owner']).optional().describe('`asked`: in the asking chat, or in an owner\'s own.'),
  fields: z.array(z.string()).optional().describe('`restart`: the fields that need one, with no value and no name.'),
});
export const LedgerRowSchema = z.object({
  id: z.string(), at: z.number().describe('Epoch milliseconds.'), profile: z.string(), chat: z.string().describe('The chat of the request.'),
  requester: z.string().describe('The platform sender whose turn asked, and whose answer counted.'),
  sha256: z.string().describe('Of the text; the text itself is never kept.'), length: z.number(),
  answer: z.enum(['open', 'yes', 'no', 'expired', 'failed', 'interrupted', 'dropped', 'window', 'superseded']).describe('`superseded`: over with no answer, since a newer list of table changes took its place or the chat\'s route changed. `open`: the request was made. `failed`: the preview could not be posted, so nobody could answer. `interrupted`: a restart cut the sends, and the chat was told. `dropped`: a restart dropped it before an answer, and the chat was told. `window`: a reply window opened or refreshed (no text; sha256 and length empty; requester: who asked for the send that opened it); kept in the ledger, never listed by GET /notify.'),
  make: z.string().optional().describe('A request of `angelia profile new`: the name asked for. It has no targets.'),
  table: z.literal(true).optional().describe('A request to take a changed routing table (`/reload`, `angelia reload`). It has no targets.'),
  target: z.string().optional(), status: z.enum(NOTICE_STATUSES).optional().describe('With `target`: sent, acked, delivered, read, failed, unreachable (not on WhatsApp, not a member) or skipped (stopped, a daily cap).'),
  error: z.string().optional(), targets: z.array(z.string()).optional().describe('A `yes` row without `target`: the start of the sends, every target. A `no`, `expired` or `failed` row: every target of the request. An `interrupted` row: the targets not reached.'),
  msg: z.string().optional().describe('An `open` row of a request that a person\'s reply to a relayed line made: that reply\'s platform message id.'),
  recipient: z.string().optional().describe('A `window` row: the recipient, digits only.'), until: z.number().optional().describe('A `window` row: when it closes, epoch milliseconds.'),
  name: z.string().optional().describe('A `window` row: the name the request gave the recipient.'), msgIds: z.array(z.string()).optional().describe('A `window` row: the platform ids of the daemon\'s messages to the recipient under it, at most 20.'),
});

export const ROUTES: Route[] = [
  {
    method: 'GET', path: '/healthz', summary: 'Is the daemon up, and which API version and features it has', token: 'none', stability: 'stable',
    description: 'A client checks `api` and refuses a version it does not know. `features` lists what this daemon adds to the version.',
    response: z.object({ ok: z.literal(true), api: z.literal(1), features: z.array(z.string()) }), errors: [],
    answer: { ok: true, api: 1, features: ['command', 'files', 'views', 'openapi', 'tool-calls'] },
  },
  {
    method: 'GET', path: '/openapi.json', summary: 'This document, as the running daemon has it', token: 'none', stability: 'stable',
    description: 'Read it before calling: it matches the installed version. `angelia api spec` prints the same.',
    response: z.looseObject({ openapi: z.string() }), errors: [],
  },
  {
    method: 'POST', path: '/send', summary: 'Post a line into a routed chat', token: 'any', stability: 'stable',
    description: 'A line `MEDIA:<absolute path>` in the text attaches that file (not from another profile\'s agent). The chat\'s agent reads the line at its next turn, with who posted it, unless the chat\'s own token posts it with no `source`. '
      + 'Another profile\'s agent may post when neither profile is isolated and the hourly limit between profiles allows it; the line says who sent it.',
    body: z.object({ key, text: z.string().min(1), from, source: sourceField, token: legacyToken }),
    response: ok.extend({ media: z.number().optional().describe('Files attached from MEDIA: lines.'), ...delivered }),
    errors: [400, 404], example: { key: 'telegram:1', text: 'The backup finished.' }, answer: { ok: true },
  },
  {
    method: 'POST', path: '/send-media', summary: 'Attach a file to a routed chat', token: 'any', stability: 'stable',
    description: 'An agent\'s token works for its own chat only, and attaches only what its profile may read. Audio goes as a voice note unless `voice` is false.',
    body: z.object({
      key, path: z.string().min(1).describe('Absolute path.'), caption: z.string().optional(), voice: z.boolean().optional(),
      file_name: z.string().optional().describe('The name a document is sent under.'), source: sourceField, token: legacyToken,
    }),
    response: ok.extend(delivered), errors: [400, 404], answer: { ok: true },
  },
  {
    method: 'POST', path: '/turn', summary: 'Type a prompt into a chat\'s session', token: 'any', stability: 'stable',
    description: 'Queued; the answer goes to the chat, or, with `reply: caller`, to the event stream only. Watch `/events` for the turn id. '
      + 'An agent\'s prompt is plain text, never a CLI command. Another profile\'s agent may give a task only when the target lists it in `accept_from`. '
      + '429: the chat already holds 10 turns, running and waiting; try again after it answers.',
    body: z.object({
      key, text: z.string().optional().describe('Required unless files are given.'), from,
      reply: z.literal('caller').optional().describe('Owner only: the answer comes back as events, never to the chat; the agent sees the prompt as the owner\'s, typed in an app.'),
      plain: z.boolean().optional().describe('With reply: caller, a text starting with / stays a message.'),
      files: z.array(fileItem).min(1).max(TURN_FILES_MAX).optional().describe('With reply: caller only: files for the agent, copied into the profile\'s inbox.'),
      source: z.string().max(60).optional().describe('Owner\'s token: who asks (a job sends `job <name>`). Only `owner` counts as a person writing, which lets two profiles\' agents message this chat again (peer_in_a_row); a script, a watch or a job does not.'),
      job: TurnJobBody.optional().describe('Owner\'s token only: what `angelia jobs run` adds to a job\'s turn (ADR 0021).'),
      token: legacyToken,
    }),
    response: ok.extend({ queued: z.literal(true), turn: z.string().describe('The id the turn\'s events carry.') }),
    errors: [400, 404, 429], example: { key: 'telegram:1', text: 'Summarise today\'s mail.' }, answer: { ok: true, queued: true, turn: '7f0c2a9e-5b1d-4c3e-9a47-2e8f6d1b0c55' },
  },
  {
    method: 'POST', path: '/ask', summary: 'Ask a chat\'s agent a question and wait for the answer', token: 'any', stability: 'stable',
    description: 'A read-only copy of the chat\'s session answers: it reads files and nothing else, and keeps nothing. Up to ten minutes. '
      + 'The chat does not get the answer. A DM with an owner gets one line saying a question was asked; a group gets nothing. '
      + 'Another profile\'s agent may ask only when the target lists it in `answer_from`, neither profile is isolated, and the hourly limit between profiles allows it.',
    body: z.object({ key, text: z.string().min(1), from, token: legacyToken }),
    response: z.object({ answer: z.string() }), errors: [400, 404, 409, 429, 501, 502, 504],
    answer: { answer: 'Two things: the dentist at 10:30, and the invoice for March is due.' },
  },
  {
    method: 'GET', path: '/events', summary: 'The live event stream', token: 'owner', stability: 'stable', stream: true,
    description: 'Server-sent events: each `data:` line is one JSON event below. Comment lines (`: ping`) keep an idle stream alive. '
      + 'A client that stops reading is cut off; it reconnects and reads what it missed from `/history`. New event types may appear: ignore unknown ones.',
    query: z.object({ key: key.optional().describe('Only this chat\'s events.') }),
    response: ChatEventSchema, errors: [404], example: { key: 'telegram:1' },
    answer: { key: 'telegram:1', at: '2026-10-10T09:15:02.311Z', type: 'turn-end', turn: '7f0c2a9e-5b1d-4c3e-9a47-2e8f6d1b0c55', ok: true, queued: 0 },
  },
  {
    method: 'GET', path: '/profiles', summary: 'Profiles, their chats and their sessions', token: 'owner', stability: 'stable',
    response: z.object({ version: z.literal(1), profiles: z.array(ProfileSchema) }), errors: [], example: {},
    answer: { version: 1, profiles: [{ name: 'mail', backend: 'claude-code', tui: false, model: null, folder: '/Users/example/.angelia/workspace/profiles/mail',
      chats: [{ chat: 'telegram:123456', session: '3b9e1f4a-8c2d-4e6f-a1b3-5d7c9e0f2a48', sessions: ['3b9e1f4a-8c2d-4e6f-a1b3-5d7c9e0f2a48'] }], settings: { permission_mode: 'acceptEdits', effort: null } }] },
  },
  {
    method: 'GET', path: '/sessions', summary: 'A chat\'s sessions, last used first', token: 'owner', stability: 'stable',
    query: z.object({ key }), response: z.object({ active: z.string().nullable(), sessions: z.array(SessionRowSchema) }),
    errors: [404], example: { key: 'telegram:1' },
    answer: { active: '3b9e1f4a-8c2d-4e6f-a1b3-5d7c9e0f2a48', sessions: [{ id: '3b9e1f4a-8c2d-4e6f-a1b3-5d7c9e0f2a48', created_at: '2026-10-09T07:00:12.000Z', last_used_at: '2026-10-10T09:15:02.000Z', turns: 14, started: true, label: 'mail and calendar', backend: 'claude-code' }] },
  },
  {
    method: 'GET', path: '/history', summary: 'A chat\'s conversation, from the CLI\'s own record', token: 'owner', stability: 'stable',
    description: 'Angelia keeps no copy of messages: each CLI\'s own session files are read. The first page holds the newest messages; '
      + 'within a page, items are oldest first. For older messages, pass the page\'s `cursor` as `before`.',
    query: z.object({
      key, session: z.string().optional().describe('Default: the active session.'),
      limit: z.string().regex(/^\d+$/).optional().describe('Messages per page.'),
      before: z.string().optional().describe('The `cursor` of a page you have: you get the messages just before (older than) that page.'),
    }),
    response: ChatHistorySchema, errors: [400, 404, 500, 502], example: { key: 'telegram:1' },
    answer: { session: '3b9e1f4a-8c2d-4e6f-a1b3-5d7c9e0f2a48', supported: true, more: true, cursor: '183422', items: [
      { role: 'user', text: 'What is on today?', at: '2026-10-10T09:14:40.000Z' },
      { role: 'assistant', text: 'Two things: the dentist at 10:30, and the invoice for March is due.', at: '2026-10-10T09:15:01.000Z', tools: ['Read'] }] },
  },
  {
    method: 'GET', path: '/permissions', summary: 'Permission requests waiting now, every chat, oldest first', token: 'owner', stability: 'stable',
    response: z.object({ permissions: z.array(WaitingPermissionSchema) }), errors: [], example: {},
    answer: { permissions: [{ key: 'telegram:123456', at: '2026-10-10T09:20:00.000Z', id: 'k3v9q', tool: 'Bash', preview: 'git push origin main', count: 1 }] },
  },
  {
    method: 'POST', path: '/permission', summary: 'Answer a permission request', token: 'owner', stability: 'stable',
    description: 'The first answer wins (chat, client or the CLI\'s own dialog). Without `digest`, `id` may be the start of one request\'s id; a whole id names its own request also when another id begins with it. With `digest`, the request is answered only when `id` is its whole id and it has that digest: a client that shows the owner a request sends the digest it showed (check for the feature `permission-digest` first: an older daemon ignores the field). 409: nothing with that id, or with that id and digest, waits; nothing was answered. `count` (with `digest`; feature `permission-count`): how many identical requests the client showed that this yes covers; when it covers more by now, 409 with the number now as `count`, and nothing was answered. Without it, and for a no, the answer goes to all of them, however many.',
    body: z.object({ key, id: z.string().min(1), allow: z.boolean(), digest: z.string().optional(), count: z.number().int().min(1).optional(), token: legacyToken }), response: ok, errors: [400, 404, 409], answer: { ok: true },
  },
  {
    method: 'GET', path: '/jobs', summary: 'A profile\'s scheduled jobs and their last runs', token: 'owner', stability: 'stable',
    query: z.object({ profile }), response: JobsSchema, errors: [404], example: { profile: 'a' },
    answer: { file: '/Users/example/.angelia/workspace/profiles/mail/angelia-jobs.yaml', jobs: [{ name: 'morning-card', when: '0 8 * * mon-fri', kind: 'turn',
      what: 'Write today\'s card.', chat: 'telegram:123456', enabled: true, installed: true, runs: [{ at: '2026-10-10T08:00:03.000Z', result: 'ok' }] }] },
  },
  {
    method: 'POST', path: '/memory/dream', summary: 'Run one profile\'s memory dream now (`angelia memory dream`)', token: 'owner', stability: 'internal',
    description: 'Runs the profile\'s dream inside the daemon and waits for it (it can take minutes). `result`: done, nothing new, too large or failed. 404: no such profile; 409: a dream of the profile is running.',
    body: z.object({ profile, token: legacyToken }), response: z.object({ result: z.enum(['done', 'nothing new', 'too large', 'failed']) }), errors: [400, 404, 409],
    answer: { result: 'done' },
  },
  {
    method: 'POST', path: '/job', summary: 'Add, change or remove one scheduled job (`angelia jobs add|edit|rm`)', token: 'any', stability: 'internal',
    description: 'An agent\'s token changes its own profile\'s jobs, within the profile\'s limits (`jobs:` in the routing table), only when the owner turned that on (`jobs.agent_edit: true`, off by default), never the jobs of the profile that keeps the instance; the owner\'s token any profile\'s, without limits. '
      + 'The daemon writes the job file, installs that job\'s timer, tells the owner\'s chat and the profile\'s chat, and commits the file. 403: the agent may not change its jobs, or this one (`chat_token`); 409: the job exists (add), the file does not load, it is not known who set the job\'s `chat_token`, or no owner\'s chat is set; 429: 12 changes in the profile in the last hour; 502: the owner\'s chat could not be told within 20 seconds, so nothing changed.',
    body: JobEditBody, response: JobEditSchema, errors: [400, 403, 404, 409, 429, 500, 502],
    answer: { ok: true, action: 'add', profile: 'mail', job: 'digest', when: 'every 8h', chat: 'telegram:123456', what: 'turn "Summarise the new mail." (by its agent)', timer: 'installed', told: ['whatsapp:15551234567@s.whatsapp.net', 'telegram:123456'], commit: 'committed 3f2a1bc and pushed', warnings: [], notes: [] },
  },
  {
    method: 'POST', path: '/restart-after-turn', summary: 'Restart once this chat\'s running turn is over (`angelia restart` from an agent)', token: 'chat', stability: 'internal',
    description: 'Only a chat\'s own token, with its own chat as key: the chat is the token\'s, never the caller\'s word. `deferred: false` when that chat has no turn running, '
      + 'and nothing is held; the command then goes the old way. Otherwise the daemon restarts after that turn ends, waiting up to 10 minutes for other chats\' turns, and says so in the chat.',
    body: z.object({ key, token: legacyToken }), response: z.object({ deferred: z.boolean() }), errors: [403, 404],
    answer: { deferred: true },
  },
  {
    method: 'GET', path: '/turn-origin', summary: 'Who started the turn running now in this chat, and every message taken into it (feature `turn-origin`)', token: 'chat', stability: 'stable',
    description: 'Only a chat\'s own token (`ANGELIA_API_TOKEN`), with its own chat as key; the owner\'s token is refused. For a helper outside the agent that must act only in turns an owner started. '
      + 'The daemon builds each item from its own facts (the platform sender against turn_origin.owners, the API token and fields that made a turn), never from the message\'s text. '
      + '`items` holds every input the turn took: messages typed into a running tmux turn, lines posted into the chat, a brief, a plugin\'s text, and each question (`angelia ask`) answered from a copy of the session meanwhile. '
      + '`session_clean` says whether every input of the CLI session since it began was an owner\'s. Also served on the turn-origin socket (turn_origin.socket). '
      + 'It proves who wrote into the session; it does not prove what the agent read. See docs/security.md, "Turn origin".',
    query: z.object({ key }), response: TurnOriginSchema, errors: [404],
    answer: { running: true, turn: '6f1c2a90-3b1e-4c55-9d1e-0a6b8f1e2c33', started: '2026-12-06T10:00:00.000Z', backend: 'claude-code', pending: false, session_clean: true, items: [{ kind: 'owner', sender: '15551234567@s.whatsapp.net', chat: 'whatsapp:120363000000000000@g.us', at: '2026-12-06T10:00:00.000Z' }] },
  },
  {
    method: 'POST', path: '/turn-origin/grant', summary: 'A one-use grant bound to the running turn, when every message in it is an owner\'s', token: 'chat', stability: 'stable',
    description: 'Only a chat\'s own token, with its own chat as key, and `secret`: the `ANGELIA_TURN_SECRET` of the CLI process running the chat (new for each process, so a process of an earlier session holds a stale one). '
      + '409, with the reason, unless: the secret matches, turn_origin.owners is set, a turn runs, every item is `owner`, the turn is not `pending`, `session_clean` is true, the CLI reports its background tasks and none is open, '
      + 'and the profile is kept for it: every route a DM with a listed owner, `isolated`, no folder shared with another profile, sandboxed with the owner\'s token closed to it. '
      + 'One live grant per turn: a new one replaces the last. It is checked once with POST /turn-origin/check; it dies when its turn ends, at a restart, and after 10 minutes.',
    body: z.object({ key, secret: z.string().min(1).describe('ANGELIA_TURN_SECRET from the agent\'s environment'), token: legacyToken }), response: GrantSchema, errors: [400, 404, 409],
    answer: { grant: 'q3V0b2tlbi1leGFtcGxlLW9ubHktMTIzNDU2', turn: '6f1c2a90-3b1e-4c55-9d1e-0a6b8f1e2c33', expires: '2026-12-06T10:10:00.000Z' },
  },
  {
    method: 'POST', path: '/turn-origin/check', summary: 'Use a grant: valid once, only while the turn it was given in still runs and is still all owners\'', token: 'chat', stability: 'stable',
    description: 'Only a chat\'s own token, with its own chat as key, and the same `secret` (ANGELIA_TURN_SECRET) the grant was asked with: the helper passes it along as it does the key and token. Also served on the turn-origin socket for a helper. The grant is used up by this call whatever the answer. Invalid when its turn ended, when anything a grant needs stopped holding (a non-owner input, an `ask`, an open background task), when it expired, was replaced or was used. '
      + '`valid` holds at this moment only: the helper keeps its action short, or checks a fresh grant again before a later step.',
    body: z.object({ key, grant: z.string().min(1), secret: z.string().min(1).describe('ANGELIA_TURN_SECRET, passed along by the helper'), token: legacyToken }),
    response: z.union([z.object({ valid: z.literal(true), turn: z.string() }), z.object({ valid: z.literal(false), reason: z.string() })]), errors: [400, 404],
    answer: { valid: true, turn: '6f1c2a90-3b1e-4c55-9d1e-0a6b8f1e2c33' },
  },
  {
    method: 'POST', path: '/worktree', summary: 'A git worktree made, listed or removed by the daemon for a sandboxed agent (`angelia worktree`)', token: 'chat', stability: 'internal',
    description: 'Only a chat\'s own token, with its own chat as key. `add` takes `repo` (an absolute folder in a repo inside the profile\'s own folders) and `branch`, '
      + 'optional `from`; the worktree goes next to the repo as `<repo>-<branch>`, made with hooks and fsmonitor off and no files checked out: `next` is the command the agent runs in its sandbox to check them out. The repo\'s parent folder must be inside the profile\'s folders too. `list` and `remove` (`name`) see only the worktrees made for this profile.',
    body: z.object({ key, op: z.enum(['add', 'list', 'remove']), repo: z.string().optional(), branch: z.string().optional(), from: z.string().optional(), name: z.string().optional(), token: legacyToken }),
    response: z.object({ ok: z.literal(true), path: z.string().optional(), branch: z.string().optional(), next: z.string().optional(), worktrees: z.array(z.object({ profile: z.string(), repo: z.string(), path: z.string(), branch: z.string(), at: z.string() })).optional() }),
    errors: [400, 404], answer: { ok: true, path: '/Users/example/projects/app-fix-login', branch: 'fix-login', next: 'cd /Users/example/projects/app-fix-login && git reset -q --hard' },
  },
  {
    method: 'POST', path: '/notify', summary: 'Ask to send a WhatsApp text to numbers or groups, after the requester\'s yes (`angelia notify`)', token: 'chat', stability: 'internal',
    description: 'Only a chat\'s own token, with its own chat as key; the owner\'s token is refused, since no person\'s turn runs to own the yes. The profile needs `notify.enabled`. '
      + 'The daemon posts a preview in the chat and sends only after the one person whose turn asked answers yes there, within `defaults.notify.approve_minutes`; then it posts a report. '
      + 'WhatsApp is asked nothing before the yes: a number not on WhatsApp, or a group the bot is not in, shows as `unreachable` in the report. '
      + '400: a bad body, target, name or text, a routed chat as target, a preview too long for one message, or a group when `notify.groups` is off. 403: notify is off, or the running turn is not one person\'s in this chat. 404: the chat is not routed. 429: a request of this chat already waits, or the request would pass the instance\'s or the profile\'s daily cap. 503: the ledger cannot be written.',
    body: NotifyBody, response: ok, // Not the id: the chat's agent has no use for it, and with it could write the answer itself.
    errors: [400, 404, 429, 503], answer: { ok: true },
  },
  {
    method: 'POST', path: '/profile/new', summary: 'Ask for a new profile with a WhatsApp group of its own, after the owner\'s yes (`angelia profile new`)', token: 'chat', stability: 'internal',
    description: 'Only a chat\'s own token, with its own chat as key; the owner\'s token is refused, since no person\'s turn runs to own the yes. The profile needs `new_profiles.enabled`, and the one person whose turn asks must be in `onboard.owners`. '
      + 'The daemon posts a preview in the chat; after that person\'s yes it creates the group, the profile and its route, live with no restart, and says in the chat what came of it. The new profile\'s settings come from the `onboard:` block. '
      + '400: a bad body, name or purpose, a taken name, a Telegram chat, no `onboard:` block, or a routing table that does not load or is not accepted. 403: the setting is off, a customer or isolated profile, a requester who is no owner, or a running turn that is not one person\'s in this chat. 404: the chat is not routed. 429: a request of this chat already waits, or the daily limit is reached. 503: WhatsApp is not connected, or the ledger cannot be written.',
    body: NewProfileBody, response: ok, errors: [400, 404, 429, 503], answer: { ok: true },
  },
  {
    method: 'POST', path: '/reload', summary: 'Take the changed routing table with no restart, after the owner\'s yes (`angelia reload`)', token: 'chat-or-owner', stability: 'internal',
    description: 'A chat\'s own token with its own chat as key, or the owner\'s token with no key (a terminal). Neither is a yes. At once go live: changes that grant nothing (a model, an effort, `mention`) of the asking agent\'s own profile or its own chat\'s route, and changes an owner accepted on the host; an owner is told of the latter. '
      + 'For any other, the daemon posts the list in a chat that only owners read (of the instance, or of that chat by its route), and one answers it there by a reply or its id; the yes is for exactly the tables the list was made from. A table with a change that needs a restart is not taken at all. '
      + '400: the table does not load, a profile\'s files cannot be compiled, or there is no direct chat with an owner. 403: a customer or isolated profile, or an owner said no to a list of this asker in the last hour. 404: the chat is not routed. 429: too many calls or lists in an hour, or another request waits in that chat, which an agent\'s never replaces. 503: the table is being written by another process.',
    body: ReloadBody, response: ReloadAnswerSchema, errors: [400, 403, 404, 429, 503], answer: { status: 'asked', where: 'here' },
  },
  {
    method: 'GET', path: '/notify', summary: 'The notify ledger, newest last (`angelia notify --list`)', token: 'owner', stability: 'internal',
    description: 'One row for each target, one at the start of the sends, and one for a request answered no, expired or cut by a restart. Read from `~/.angelia/notify.jsonl` and the `notify.jsonl.1` it moves to past 1 MB.',
    query: z.object({ limit: z.string().regex(/^\d+$/).optional().describe('Rows, the newest; default 50, at most 1000.') }),
    response: z.object({ rows: z.array(LedgerRowSchema) }), errors: [404], example: {}, answer: { rows: [] },
  },
  {
    method: 'GET', path: '/status', summary: 'The daemon\'s own state', token: 'owner', stability: 'internal',
    response: view, errors: [404], example: {},
  },
  {
    method: 'POST', path: '/command', summary: 'A chat command pressed in a client', token: 'owner', stability: 'internal',
    body: z.object({ key, command: z.enum(APP_COMMANDS), token: legacyToken }), response: ok.extend({ text: z.string() }), errors: [400, 404],
    example: { key: 'telegram:1', command: 'status' },
  },
  {
    method: 'POST', path: '/handoff', summary: 'Move a terminal session to its chat (`angelia handoff`)', token: 'owner', stability: 'internal',
    body: z.object({
      cwd: z.string(), summary: z.string(), session: z.string().optional(), brief: z.string().optional(), project: z.string().optional(),
      chat: z.string().optional(), token: legacyToken,
    }),
    response: HandoffSchema, errors: [400, 404],
  },
  ...(['/instructions', '/memory', '/skills', '/capabilities'] as const).map((path): Route => ({
    method: 'GET', path, summary: `A profile's ${path.slice(1)}, for the desktop app`, token: 'owner', stability: 'internal',
    query: z.object({ profile }), response: view, errors: [400, 404], example: { profile: 'a' },
  })),
  ...(['/files', '/file'] as const).map((path): Route => ({
    method: 'GET', path, summary: path === '/files' ? 'A folder of a profile, for the desktop app' : 'One file of a profile, for the desktop app',
    token: 'owner', stability: 'internal',
    query: z.object({ profile, path: path === '/files' ? z.string().optional().describe('A folder relative to the profile folder; default: the folder itself.') : z.string().describe('Relative to the profile folder.') }),
    response: path === '/files' ? z.array(z.object({ name: z.string(), kind: z.enum(['dir', 'file']) })) : view, errors: [400, 404], example: path === '/files' ? { profile: 'a' } : { profile: 'a', path: 'CLAUDE.md' },
  })),
  {
    method: 'GET', path: '/skill', summary: 'One skill\'s text, for the desktop app', token: 'owner', stability: 'internal',
    query: z.object({ profile, name: z.string() }), response: view, errors: [400, 404],
  },
];

/** The route for a method and path, or undefined: the server answers 404 for anything not here. */
export function routeFor(method: string | undefined, path: string): Route | undefined {
  return ROUTES.find((r) => r.method === method && r.path === path);
}

// The schemas above describe the daemon's own types: a change to one that the schema does not follow
// fails the build here.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
function same<T extends true>(): T | void { /* compile-time only */ }
same<Same<z.infer<typeof SessionRowSchema>, SessionRow>>();
same<Same<z.infer<typeof ChatHistorySchema>, ChatHistory>>();
same<Same<z.infer<typeof WaitingPermissionSchema>, ListedPermission>>();
same<Same<z.infer<typeof ChatEventSchema>, ChatEvent>>();
same<Same<Omit<z.infer<typeof ProfileSchema>, 'settings'>, ProfileJson>>();
same<Same<z.infer<typeof JobsSchema>, JobsView>>();
same<Same<Omit<z.infer<typeof JobEditBody>, 'token' | 'key'>, JobEditRequest>>();
same<Same<Omit<z.infer<typeof JobEditSchema>, 'ok'>, JobEditResult>>();
same<Same<Omit<z.infer<typeof HandoffSchema>, 'ok'>, HandoffResult>>();
same<Same<z.infer<typeof OriginItemSchema>, OriginItem>>();
same<Same<z.infer<typeof TurnOriginSchema>, TurnOrigin>>();
same<Same<z.infer<typeof GrantSchema>, Grant>>();
same<Same<z.infer<typeof LedgerRowSchema>, LedgerRow>>();
