/**
 * The chat lines of notify, of jobs and of the chat user's commands and permissions, in each language a profile can
 * choose (`language`). One function a line, keyed by name: every such line is built here and nowhere else. The words
 * live in locales/<lang>.yaml (locale.ts); the values and the logic stay here. Ids stay as they are in every
 * language; the Hebrew lines say `כן <id>` and `לא <id>`, and `yes <id>` and `no <id>` work there too.
 */
import type { Config } from '../instance/config/schema.js';
import { BAR, phoneOf, type AnswerForm, type ReplyWindow, type Interrupted, type LedgerRow, type Notice, type Result, type Target } from './notices.js';
import type { Creation, NewProfileWhy } from './new-profile.js';
import { matchRoute } from './router/match.js';
import { parseSessionKey } from './types.js';
import { t, has, type Lang, type Vars } from './locale.js';

export type { Lang };

/** A job as its change line says it: `text` and `tools` already quoted (jobs-edit.ts). */
export interface JobDesc { when: string; kind: 'turn' | 'send' | 'run'; to: string; text: string; tools?: string; session: boolean; token: boolean; agent: boolean }
/** What became of a job file that was not a plain file after the write (jobs-edit.ts). */
export type JobBack = { kind: 'other' | 'removed' | 'restored' } | { kind: 'lost'; why: string };
/** Why a job's command failed: its timeout, or its exit code. */
export type RunWhy = { seconds: number } | { code: number | null };
/** Why Angelia itself ended a scheduled turn in a session of its own, or did not start it (orchestrator, jobSession). */
export type ScheduledWhy = { kind: 'timeout'; seconds: number } | { kind: 'refused'; max: number } | { kind: 'notInstalled'; bin: string } | { kind: 'notStarted' | 'noAnswer' | 'restarted' | 'customer' };

/** The line `key` of one group of lines (`notify`, `jobs`, `chat`, `perm`) in `lang`. */
const scope = (lang: Lang, group: string) => (key: string, vars: Vars = {}): string => t(lang, `${group}.${key}`, vars);

/** A value on one line without the bidi marks and control characters that could open, close or end an isolate: a Hebrew line that puts it in an
 *  isolate (U+2066 or U+2068 … U+2069, written in he.yaml) stays in order whatever the value holds. English lines keep the value. */
const inIsolate = (lang: Lang, s: string): string => lang === 'he' ? s.replace(/[\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\s\p{Cc}]+/gu, ' ').trim() : s;

/** Each `+<digits>` held left to right (LRI … PDI), so a number reads in order inside Hebrew. */
export const ltr = (s: string): string => s.replace(/\+\d+/g, '\u2066$&\u2069');

// A named group always shows its id too, as a named person shows the number: a wrong name cannot hide a wrong target.
const group = (t: Target): string => t.name ? `${t.name} (${t.jid.replace(/@g\.us$/, '')})` : t.jid;
const label = (t: Target): string => t.group ? group(t) : t.name ? `${t.name} (${phoneOf(t)})` : phoneOf(t);
const short = (t: Target): string => t.group ? group(t) : t.name ?? phoneOf(t);
const minutes = (ms: number): number => Math.max(1, Math.round(ms / 60_000));
const reached = (r: Result[]): number => r.filter((x) => !['failed', 'skipped', 'unreachable'].includes(x.status)).length;
const firstLine = (why: string): string => why.split('\n')[0].slice(0, 120);
/** Every line of the text marked with BAR, so nothing in it can pass for a line of Angelia's. */
const body = (text: string): string => text.split('\n').map((l) => BAR + l).join('\n');

/** Every line of the relay starts with it. */
export const RELAY_MARK = '↩️';
/** A quote that may hold a recipient's text: it starts with the mark. WhatsApp may give the emoji back
 *  without its variation selector (U+FE0F), so the arrow alone counts. */
export const hasRelayMark = (quoted: string): boolean => /^\s*\u21a9/.test(quoted);
/** A recipient as the relay lines name them: the name, and always the number. */
type Who = Pick<ReplyWindow, 'recipient' | 'name'>;
const whoFull = (w: Who): string => w.name ? `${w.name} (+${w.recipient})` : `+${w.recipient}`;
const whoShort = (w: Who): string => w.name ?? `+${w.recipient}`;
/** A file a recipient sent, as the adapter names its kind. */
export type RelayKind = 'image' | 'document' | 'audio' | 'video';
/** The notify and relay lines of one language: the words come from locales/<lang>.yaml, the values from here. */
const notifyLines = (lang: Lang) => {
  const he = lang === 'he';
  const held = (s: string): string => he ? ltr(s) : s;
  const n = scope(lang, 'notify');
  // A request for a new profile, or a changed routing table, waits and is answered as a notification is; its lines have words of their own.
  const of = (x: { make?: unknown; table?: unknown } | undefined) => x?.make ? scope(lang, 'profileNew') : x?.table ? scope(lang, 'table') : n;
  // About a bare word: a table request takes none, so it has no such line (Orchestrator.noticeAnswer).
  const word = (x: { make?: unknown } | undefined) => x?.make ? scope(lang, 'profileNew') : n;
  return {
    /** Who, how long and how to answer (`form`) come first; the text last, each line marked, so it cannot pass for any of them. */
    preview: (x: Pick<Notice, 'id' | 'targets' | 'text'>, approveMs: number, form: AnswerForm): string =>
      n('preview', {
        id: x.id, recipients: n('recipients', { count: x.targets.length }), targets: x.targets.map((y) => held(label(y))).join(', '),
        how: n('how.' + form, { id: x.id }), minutes: n('minutes', { count: minutes(approveMs) }),
        length: x.text.length, mark: BAR.trim(), body: body(x.text),
      }),
    report: (x: Notice, r: Result[]): string =>
      n('report', {
        id: x.id, reached: reached(r), total: r.length,
        items: r.map((y) => `${held(short(y.target))}: ${n('status.' + y.status)}${y.error ? ` (${has(lang, 'notify.reason.' + y.error) ? n('reason.' + y.error) : held(y.error)})` : ''}.`).join(' '),
      }),
    /** Is this result's reason one of Angelia's own words, not an error's text? */
    knownReason: (e: string): boolean => has(lang, 'notify.reason.' + e),
    expired: (x: Notice): string => of(x)('expired', { id: x.id }),
    cancel: (x: Notice, bare = false): string => of(x)(bare ? 'cancelBare' : 'cancel', { id: x.id }),
    taken: (x: Notice, bare: boolean): string => n(bare ? 'takenBare' : 'taken', { id: x.id, count: x.targets.length }),
    stopped: (x: Notice): string => n('stopped', { id: x.id }),
    /** /stop's note of the sends it stopped. */
    stopAll: (ids: string[]): string => n('stopAll', { count: ids.length, ids: ids.join(', ') }),
    readFirst: (x?: Pick<Notice, 'make'>): string => word(x)('readFirst'),
    noTime: (id: string, x?: Pick<Notice, 'make'>): string => word(x)('noTime', { id }),
    afterClose: (id: string, x?: Pick<Notice, 'make'>): string => word(x)('afterClose', { id }),
    spokenAfter: (id: string, x?: Pick<Notice, 'make'>): string => word(x)('spokenAfter', { id }),
    dropped: (r: Pick<LedgerRow, 'id' | 'make' | 'table'>): string => of(r)('dropped', { id: r.id }),
    dispatchFailed: (x: Notice, why: string): string => n('dispatchFailed', { id: x.id, why: held(firstLine(why)) }),
    interrupted: (x: Interrupted): string => n('interrupted', { id: x.id, done: x.done, total: x.total, rest: x.total - x.done }),

    // The reply relay: a recipient's message in the chat of the request (↩️), and why an answer to one was not asked for (↪️).
    // Only the daemon's parts are held left to right in Hebrew, never the text.
    /** The text, already cleaned and cut; `more`: the characters cut off it. Every line marked, as the preview's. */
    relayed: (w: Who, text: string, more: number): string => n(more ? 'relayedMore' : 'relayed', { mark: RELAY_MARK, who: held(whoFull(w)), body: body(text), more }),
    relayMedia: (w: Who, kind: RelayKind, caption: boolean): string => n(caption ? 'relayMediaCaption' : 'relayMedia', { mark: RELAY_MARK, who: held(whoFull(w)), kind: n('kind.' + kind) }),
    relayOverHour: (w: Who, k: number): string => n('relayOverHour', { mark: RELAY_MARK, who: held(whoFull(w)), n: k }),
    relayChatOverHour: (k: number): string => n('relayChatOverHour', { mark: RELAY_MARK, n: k }),
    /** Two or more chats have an open window: the text is shown in none, and no other chat is named. */
    relayUnclear: (w: Who): string => n('relayUnclear', { mark: RELAY_MARK, who: held(whoFull(w)) }),
    relayFailed: (w: Who, why: string): string => n('relayFailed', { who: held(whoShort(w)), why: held(firstLine(why)) }),
    relayClosed: (w: Who): string => n('relayClosed', { who: held(whoShort(w)) }),
    relayOverCap: (w: Who): string => n('relayOverCap', { who: held(whoShort(w)) }),
    relayWaiting: (): string => n('relayWaiting'),
    relayRouted: (w: Who): string => n('relayRouted', { who: held(whoShort(w)) }),
    relayMediaRefused: (): string => n('relayMediaRefused'),
    relayEmpty: (): string => n('relayEmpty'),
    relayTooLong: (w: Who, over: number): string => n('relayTooLong', { who: held(whoShort(w)), over }),
  };
};

/** The lines of `angelia profile new` (new-profile.ts) that notify has no word for. */
const newProfileLines = (lang: Lang) => {
  const q = scope(lang, 'profileNew');
  type C = Pick<Creation, 'id' | 'name'>;
  const vars = (c: C) => ({ id: c.id, name: inIsolate(lang, c.name) });
  return {
    /** How to answer comes before the purpose, whose every line is marked, so it cannot pass for any of the rest. */
    newProfilePreview: (x: C & { profile: string; purpose?: string }, approveMs: number, form: AnswerForm): string =>
      q('preview', { ...vars(x), profile: inIsolate(lang, x.profile), how: q('how.' + form, { id: x.id }), minutes: t(lang, 'notify.minutes', { count: minutes(approveMs) }) })
      + (x.purpose ? '\n' + q('purpose', { mark: BAR.trim(), body: body(x.purpose) }) : ''),
    newProfileTaken: (id: string, bare: boolean): string => q(bare ? 'takenBare' : 'taken', { id }),
    newProfileRefused: (c: C, why: NewProfileWhy): string => q('refused', { id: c.id, why: q('reason.' + why) }),
    /** WhatsApp did not answer, and lists no such group. */
    newProfileNoGroup: (c: C): string => q('noGroup', vars(c)),
    /** The create was answered after we gave up on it. */
    newProfileLate: (c: C): string => q('late', vars(c)),
    /** WhatsApp did not answer, and cannot be asked: the group may exist. */
    newProfileUnknown: (c: C): string => q('unknown', vars(c)),
    /** The group exists, its profile does not. */
    newProfileHalf: (c: C): string => q('half', vars(c)),
    newProfileMade: (c: C, profile: string): string => q('made', { ...vars(c), profile: inIsolate(lang, profile) }),
    newProfileInvited: (c: C, profile: string): string => q('invited', { ...vars(c), profile: inIsolate(lang, profile) }),
    newProfileNoLink: (c: C, profile: string): string => q('noLink', { ...vars(c), profile: inIsolate(lang, profile) }),
    newProfileNoTmux: (profile: string, why: 'missing' | 'old'): string => q(why === 'old' ? 'oldTmux' : 'noTmux', { profile: inIsolate(lang, profile) }),
    newProfileInvite: (c: C, link: string): string => q('invite', { ...vars(c), link }),
  };
};

/** The lines of a routing table taken with no restart (table-reload.ts). */
const tableLines = (lang: Lang) => {
  const tb = scope(lang, 'table');
  const list = (names: string[]) => names.map((x) => inIsolate(lang, x)).join(', ');
  return {
    /** How to answer comes before the changes, whose every line is marked: a value in the table is anyone's text.
     *  `cut`: a value is shown in part. */
    tablePreview: (id: string, changes: string[], free: string[], approveMs: number, form: AnswerForm, cut = false): string =>
      tb('preview', { id, count: changes.length + free.length, how: tb('how.' + (form === 'tag' ? 'tag' : 'reply'), { id }), minutes: t(lang, 'notify.minutes', { count: minutes(approveMs) }), mark: BAR.trim(), cut: cut ? tb('cut') : '', body: body([...changes, ...free.map((l) => `${l} ${tb('noYes')}`)].join('\n')) }),
    /** A bare yes or no while a list waits: passed to the agent, never taken for the list. */
    tableNamed: (id: string): string => tb('named', { id }),
    tableNothing: (): string => tb('nothing'),
    tableRestart: (changes: string[], more = 0): string => tb('restart', { body: body([...changes, ...(more ? [tb('more', { count: more })] : [])].join('\n')) }),
    tableChanged: (): string => tb('changed'),
    tableSuperseded: (id: string): string => tb('superseded', { id }),
    /** In a group others read too: the list went to the owner's own chat, or there is none. */
    tableInPrivate: (): string => tb('inPrivate'),
    tableNoPrivate: (): string => tb('noPrivate'),
    tableNotOwner: (): string => tb('notOwner'),
    tableFailed: (why: string): string => tb('failed', { why: inIsolate(lang, why) }),
    tableHalf: (why: string): string => tb('half', { why: inIsolate(lang, why) }),
    tableTooLong: (): string => tb('tooLong'),
    tableWaits: (): string => tb('waits'),
    /** `running`, `kept`, `ended`, `closed`: profile names. `gone`: chats no route takes any more. */
    tableLive: (r: { count: number; running: string[]; kept: string[]; ended: string[]; gone: number; closed: string[]; waiting?: string[]; problems: boolean }): string =>
      tb('live', { count: r.count }) + (r.running.length ? tb('running', { names: list(r.running) }) : '') + (r.kept.length ? tb('kept', { names: list(r.kept) }) : '')
      + (r.ended.length ? tb('ended', { names: list(r.ended) }) : '') + (r.gone ? tb('gone', { count: r.gone }) : '') + (r.closed.length ? tb('closed', { names: list(r.closed) }) : '') + (r.waiting?.length ? tb('waiting', { names: list(r.waiting) }) : '') + (r.problems ? tb('problems') : ''),
    tableNotCompiled: (profile: string, file?: string, folder = ''): string => tb(file ? 'emptyFile' : 'notCompiled', { profile: inIsolate(lang, profile), file: inIsolate(lang, file ?? ''), folder: inIsolate(lang, folder) }), // to an owner, once per closing: `file` is in the way
    tableStartLater: (): string => tb('startLater'),
    /** `live`, and what went in with no list shown before. */
    tableTook: (live: string, changes: string[], more = 0): string => tb('took', { live, body: body([...changes, ...(more ? [tb('more', { count: more })] : [])].join('\n')) }),
    /** To an owner: changes accepted on the host went live because an agent (of `profile`), or a terminal, asked. */
    tableByAgent: (count: number, profile: string | undefined, waiting: string[] = []): string => tb(profile === undefined ? 'byTerminal' : 'byAgent', { count, profile: inIsolate(lang, profile ?? '') }) + (waiting.length ? tb('waiting', { names: list(waiting) }) : ''),
    /** To an owner: a session goes on with rights the table took away. `end`: how to end it. */
    tableOverdue: (profile: string, chat: string, min: number, end: { stop: true } | { pane?: string }): string =>
      tb('overdue', { profile: inIsolate(lang, profile), chat: inIsolate(lang, chat), minutes: t(lang, 'notify.minutes', { count: min }), end: 'stop' in end ? tb('endStop') : end.pane !== undefined ? tb('endPane', { pane: end.pane }) : tb('endRestart') }),
    tableWorkEnded: (): string => tb('workEnded'),
    tableStillBusy: (): string => tb('stillBusy'),
    tableAskRefused: (id: string): string => tb('askRefused', { id }),
    tableOldSettings: (): string => tb('oldSettings'),
  };
};

/** The jobs lines of one language: the change line both chats get (jobs-edit.ts), its failure lines, and a run's own lines.
 *  Only the daemon's own parts are held left to right in Hebrew: never the agent's quoted words, nor a command's output. */
const jobsLines = (lang: Lang) => {
  const held = (s: string): string => lang === 'he' ? ltr(s) : s;
  const j = scope(lang, 'jobs');
  const off = (enabled: boolean): string => enabled ? '' : j('off');
  const asItWas = (failed: string | undefined): string => failed ? j('asItWasFailed', { failed: held(failed) }) : j('asItWas');
  return {
    jobQuoteCut: (start: string, profile: string, name: string): string => j('quoteCut', { start, profile, name }),
    jobWho: (profile: string, agent: boolean): string => agent ? j('whoAgent', { profile }) : j('whoOwner'),
    jobDesc: (d: JobDesc): string =>
      j('desc', {
        when: held(d.when), kind: j('kind.' + d.kind), to: held(d.to), text: d.text,
        tools: d.tools ? j('descTools', { tools: d.tools }) : '', session: d.session ? j('descSession') : '', token: d.token ? j('descToken') : '', agent: d.agent ? j('descAgent') : '',
      }),
    // Job and profile names hold no `+`: nothing in them to hold left to right.
    jobAdded: (name: string, profile: string, who: string, now: string, enabled: boolean): string => j('added', { name, profile, who, now, off: off(enabled) }),
    jobChanged: (name: string, profile: string, who: string, now: string, was: string, enabled: boolean): string =>
      j('changed', { name, profile, who, now, was, off: off(enabled) }),
    jobRemoved: (name: string, profile: string, who: string, was: string): string => j('removed', { name, profile, who, was }),
    /** Added after the change line, its leading space included. */
    jobWaiting: (tools: string, name: string, profile: string): string => j('waiting', { tools, name, profile }),
    jobBack: (b: JobBack): string => 'why' in b ? j('back.lost', { why: held(b.why) }) : j('back.' + b.kind),
    jobNotPlain: (name: string, profile: string, file: string, back: string): string => j('notPlain', { name, profile, file, back }),
    jobTooLate: (name: string, profile: string, failed: string | undefined): string => j('tooLate', { name, profile, asItWas: asItWas(failed) }),
    jobTimerFailed: (name: string, profile: string, failed: string | undefined): string => j('timerFailed', { name, profile, asItWas: asItWas(failed) }),
    runFailed: (name: string, why: RunWhy, last: string): string =>
      j('runFailed', { name, why: 'seconds' in why ? j('runWhy.seconds', { seconds: why.seconds }) : j('runWhy.code', { code: String(why.code) }), last: last ? `: ${last}` : '' }),
    runMissed: (name: string, at: string | undefined): string => j('runMissed', { name, at: held(`${at}`) }),
    runNotRun: (name: string, why: string): string => j('runNotRun', { name, why: held(why) }),
    runWorksAgain: (name: string, since: string): string => j('runWorksAgain', { name, since: held(since) }),
  };
};

/** The lines a chat user reads from commands and from the plumbing (stop, resume, stall, scheduled turns). */
const chatUserLines = (lang: Lang, app: boolean) => {
  const c = scope(lang, 'chat');
  return {
    stopDone: (): string => c('stopDone'),
    stopDoneApp: (): string => c('stopDoneApp'),
    nothingRunning: (): string => c('nothingRunning'),
    newSession: (id: string, app: boolean): string => c(app ? 'newSessionApp' : 'newSession', { id }),
    /** The tail of a /stop or /new answer that also took back waiting messages; empty for none. */
    waitingDropped: (n: number): string => n ? c('waitingDropped', { count: n }) : '',
    resendDropped: (): string => c('resendDropped'),
    noSession: (): string => c('noSession'),
    resumed: (id: string, label: string, running: boolean): string => c(running ? 'resumedRunning' : 'resumed', { id, label: label || c('noLabel') }),
    resumeOtherBackend: (id: string, found: string, cur: string, foundKey: string): string => c('resumeOtherBackend', { id, found, cur, foundKey }),
    resumeCrossed: (id: string, customer: boolean): string => c(customer ? 'resumeCrossedCustomer' : 'resumeCrossed', { id }),
    commandFailed: (): string => c('commandFailed'),
    pluginReplyFailed: (): string => c('pluginReplyFailed'),
    stall: (minutes: number, max: number): string => c('stall', { minutes: c('minutes', { count: minutes }), max: c('minutes', { count: max }) }),
    resumeNone: (): string => c('resumeNone'),
    /** One row of the /resume list; `turns` and `label` as the row has them, `diff`: the row's other backend, if any. */
    resumeRow: (n: number, id: string, active: boolean, turns: number, diff: string, label: string): string =>
      c('resumeRow', { n, id, star: active ? ' *' : '', turns: c('resumeTurns', { count: turns }), diff, label: inIsolate(lang, label) || c('noLabel') }),
    stallStop: (max: number): string => c('stallStop', { max: c('minutes', { count: max }) }),
    /** A background turn waits for a permission only the screen shows: `id` is the session's short id. */
    bgPermission: (id: string): string => c(app ? 'bgPermission' : 'bgPermissionPane', { id }),
    scheduledRefused: (source: string, tool: string): string => c('scheduledRefused', { source, tool }),
    scheduledWhy: (why: ScheduledWhy): string => c('scheduledWhy.' + why.kind, { ...why }),
    /** `reason`: Angelia's own, or the text the CLI or the system gave, which stays as it came (but for the bare words our CLI readers put for one). */
    scheduledFailed: (source: string, reason: ScheduledWhy | string): string =>
      c('scheduledFailed', { source, reason: typeof reason !== 'string' ? c('scheduledWhy.' + reason.kind, { ...reason }) : has(lang, 'chat.scheduledCli.' + reason) ? c('scheduledCli.' + reason) : reason }),
  };
};

/** A request's id as the chat is shown it. */
export const shortId = (id: string): string => id.slice(0, 8);
/** What a request is about, on one line and cut at `max` characters. */
const start = (preview: string, max = 60): string => { const what = preview.replace(/\s+/g, ' ').trim(); return what.length > max ? `${what.slice(0, max)}…` : what; };
/** A request as the answers to a bare word name it. */
export type Asked = { id: string; tool: string; preview: string };

/** The permission lines a chat user reads. Ids and tool names are not held left to right: they hold no `+<digits>` from the daemon. */
const permLines = (lang: Lang, app: boolean) => {
  const p = scope(lang, 'perm');
  const pressed = (allow: boolean, ask: Pick<Asked, 'tool' | 'preview'>): string => p(allow ? 'pressedAllowed' : 'pressedDenied', { tool: inIsolate(lang, ask.tool), what: inIsolate(lang, start(ask.preview)) });
  return {
    permission: (shortId: string, tool: string, preview: string): string => p('request', { id: shortId, tool, preview }),
    /** `id`: the plugin's, for `plugin`. */
    permAnswered: (allow: boolean, where: 'pane' | 'app' | 'plugin', id = ''): string => p(`answered.${allow ? 'allowed' : 'denied'}.${where === 'pane' && !app ? 'paneOnly' : where}`, where === 'plugin' ? { id } : {}),
    deniedNoReason: (backend: string): string => p('deniedNoReason', { backend }),
    permJoined: (shortId: string, count: number): string => p('joined', { id: shortId, count }),
    /** `joined` identical requests answered with the first: `joined + 1` in all. */
    joinReceipt: (allow: boolean, shortId: string, joined: number): string => p(allow ? 'joinAllowed' : 'joinDenied', { id: shortId, joined, total: joined + 1, count: joined }),
    selfAsk: (untied: boolean): string => p(untied ? (app ? 'selfAskUntied' : 'selfAskUntiedPane') : 'selfAsk'),
    stillWaiting: (): string => p('stillWaiting'),
    /** `shortId`: the request that timed out. */
    keptNotAgain: (): string => p('keptNotAgain'),
    notOwner: (): string => p('notOwner'),
    permTimeout: (shortId: string): string => p('timeout', { id: shortId }),
    /** A turn that ended well with nothing new for the chat after a denial (Grok Build ends its turn so; Claude Code, Codex and pi can too): one line, so the chat knows the turn is over. */
    denied: (): string => p('denied'),
    /** A chat answer to a request no hook waits for any more: Claude asks in its own dialog instead. */
    lateAnswer: (): string => p(app ? 'lateAnswer' : 'lateAnswerPane'),
    /** A bare answer, or a press, on a request posted a moment ago (or a bare answer whose platform gave it no time). */
    permReadFirst: (): string => p('readFirst'),
    /** A press on a button of a request that is over: answered, timed out, or from before a restart. */
    buttonGone: (): string => p('buttonGone'),
    /** A customer's chat: a dialog on the pane that only the owner can see and answer. */
    customerDialog: (): string => p('customerDialog'),
    autoDenyFailed: (): string => p(app ? 'autoDenyFailed' : 'autoDenyFailedPane'),
    /** permission_prompts: deny, past the cap in one turn: the agent kept asking, so the turn was stopped. */
    autoDenyCap: (max: number): string => p('autoDenyCap', { max }),
    /** The first request asked on a day the profile's approvals are used up (max_auto_approvals_per_day). */
    dailyCap: (max: number, profile: string): string => p('dailyCap', { max, profile }),
    /** A bare answer with several requests open: which they are, and the two ways to say which one. */
    whichOne: (open: Asked[]): string => p('whichOne', { count: open.length, list: open.map((r) => `${shortId(r.id)} ${r.tool}: ${start(r.preview)}`).join('\n') }),
    /** The answer to a press on a request's button (Bot API: at most 200 characters). */
    pressed,
    /** What a bare answer was taken for, said back to the chat. */
    answered: (allow: boolean, ask: Asked): string => p('receipt', { pressed: pressed(allow, ask), id: shortId(ask.id) }),
    /** A bare word just after a request ended with no answer from the chat: it may have been typed for that one, so it answers nothing. `open`: a request waits now; `buttons`: its line has them. */
    permAfterClose: (open: boolean, buttons: boolean): string => open ? p('afterCloseOpen', { button: buttons ? p('button') : '' }) : p('afterCloseNone'),
    followsClose: (buttons: boolean): string => p('followsClose', { button: buttons ? p('button') : '' }),
    /** The one message that offers an "always" rule. */
    offer: (kind: string, code: string, yes: number, no: number, mcp: boolean): string =>
      p('offer', { kind: inIsolate(lang, kind), code, yes, no: no ? p('offerNo', { count: no }) : '', mcp: mcp ? p('offerMcp') : '' }),
    /** The labels of the Yes and No buttons under a request (Telegram). */
    buttons: (): { yes: string; no: string } => ({ yes: p('yes'), no: p('no') }),
  };
};

export type LineTable = ReturnType<typeof notifyLines> & ReturnType<typeof newProfileLines> & ReturnType<typeof tableLines> & ReturnType<typeof jobsLines> & ReturnType<typeof chatUserLines> & ReturnType<typeof permLines>;
/** `app`: the chat's tmux session is in the Claude app, so a line may send the owner there. */
const table = (lang: Lang, app = true): LineTable => ({ ...notifyLines(lang), ...newProfileLines(lang), ...tableLines(lang), ...jobsLines(lang), ...chatUserLines(lang, app), ...permLines(lang, app) });
export const LINES: Record<Lang, LineTable> = { en: table('en'), he: table('he') };
/** The same for a customer profile's chat, which is not in the Claude app (brain/argv.ts, inClaudeApp). */
const PANE_LINES: Record<Lang, LineTable> = { en: table('en', false), he: table('he', false) };
/** The lines of a profile's chats. */
export const linesOf = (cfg: Pick<Config, 'profiles' | 'defaults'>, profile: string | undefined): LineTable =>
  (profile && cfg.profiles[profile]?.role === 'customer' ? PANE_LINES : LINES)[langOf(cfg, profile)];
/** The language of a chat's lines: its route's profile's, else defaults.language, else English. */
export const langOf = (cfg: Pick<Config, 'profiles' | 'defaults'>, profile: string | undefined): Lang =>
  (profile ? cfg.profiles[profile]?.language : undefined) ?? cfg.defaults.language ?? 'en';
/** The lines of a chat by its key, from the routing table alone (a process with no daemon: jobs). */
export const chatLines = (cfg: Config, key: string): LineTable => linesOf(cfg, matchRoute(cfg, parseSessionKey(key))?.profile);
