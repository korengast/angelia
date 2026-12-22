/**
 * The chat lines of notify, of jobs and of the chat user's commands and permissions, in each language a profile can
 * choose (`language`). One function a line, keyed by name: every such line is built here and nowhere else. The words
 * live in locales/<lang>.yaml (locale.ts); the values and the logic stay here. Ids stay as they are in every
 * language; the Hebrew lines say `כן <id>` and `לא <id>`, and `yes <id>` and `no <id>` work there too.
 */
import type { Config } from '../instance/config/schema.js';
import { BAR, phoneOf, type AnswerForm, type ReplyWindow, type Interrupted, type LedgerRow, type Notice, type Result, type Target } from './notices.js';
import { matchRoute } from './router/match.js';
import { parseSessionKey } from './types.js';
import { t, has, type Lang } from './locale.js';

export type { Lang };

/** A job as its change line says it: `text` and `tools` already quoted (jobs-edit.ts). */
export interface JobDesc { when: string; kind: 'turn' | 'send' | 'run'; to: string; text: string; tools?: string; session: boolean; agent: boolean }
/** What became of a job file that was not a plain file after the write (jobs-edit.ts). */
export type JobBack = { kind: 'other' | 'removed' | 'restored' } | { kind: 'lost'; why: string };
/** Why a job's command failed: its timeout, or its exit code. */
export type RunWhy = { seconds: number } | { code: number | null };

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
  const L = (s: string): string => he ? ltr(s) : s;
  const n = (key: string, vars: Record<string, string | number> = {}): string => t(lang, `notify.${key}`, vars);
  return {
    /** Who, how long and how to answer (`form`) come first; the text last, each line marked, so it cannot pass for any of them. */
    preview: (x: Pick<Notice, 'id' | 'targets' | 'text'>, approveMs: number, form: AnswerForm): string =>
      n('preview', {
        id: x.id, recipients: n('recipients', { count: x.targets.length }), targets: x.targets.map((y) => L(label(y))).join(', '),
        how: n('how.' + form, { id: x.id }), minutes: n('minutes', { count: minutes(approveMs) }),
        length: x.text.length, mark: BAR.trim(), body: body(x.text),
      }),
    report: (x: Notice, r: Result[]): string =>
      n('report', {
        id: x.id, reached: reached(r), total: r.length,
        items: r.map((y) => `${L(short(y.target))}: ${n('status.' + y.status)}${y.error ? ` (${has(lang, 'notify.reason.' + y.error) ? n('reason.' + y.error) : L(y.error)})` : ''}.`).join(' '),
      }),
    expired: (x: Notice): string => n('expired', { id: x.id }),
    cancel: (x: Notice, bare = false): string => n(bare ? 'cancelBare' : 'cancel', { id: x.id }),
    taken: (x: Notice, bare: boolean): string => n(bare ? 'takenBare' : 'taken', { id: x.id, count: x.targets.length }),
    stopped: (x: Notice): string => n('stopped', { id: x.id }),
    /** /stop's note of the sends it stopped. */
    stopAll: (ids: string[]): string => n('stopAll', { count: ids.length, ids: ids.join(', ') }),
    readFirst: (): string => n('readFirst'),
    noTime: (id: string): string => n('noTime', { id }),
    afterClose: (id: string): string => n('afterClose', { id }),
    spokenAfter: (id: string): string => n('spokenAfter', { id }),
    dropped: (r: Pick<LedgerRow, 'id'>): string => n('dropped', { id: r.id }),
    dispatchFailed: (x: Notice, why: string): string => n('dispatchFailed', { id: x.id, why: L(firstLine(why)) }),
    interrupted: (x: Interrupted): string => n('interrupted', { id: x.id, done: x.done, total: x.total, rest: x.total - x.done }),

    // The reply relay: a recipient's message in the chat of the request (↩️), and why an answer to one was not asked for (↪️).
    // Only the daemon's parts are held left to right in Hebrew, never the text.
    /** The text, already cleaned and cut; `more`: the characters cut off it. Every line marked, as the preview's. */
    relayed: (w: Who, text: string, more: number): string => n(more ? 'relayedMore' : 'relayed', { mark: RELAY_MARK, who: L(whoFull(w)), body: body(text), more }),
    relayMedia: (w: Who, kind: RelayKind, caption: boolean): string => n(caption ? 'relayMediaCaption' : 'relayMedia', { mark: RELAY_MARK, who: L(whoFull(w)), kind: n('kind.' + kind) }),
    relayOverHour: (w: Who, k: number): string => n('relayOverHour', { mark: RELAY_MARK, who: L(whoFull(w)), n: k }),
    relayChatOverHour: (k: number): string => n('relayChatOverHour', { mark: RELAY_MARK, n: k }),
    /** Two or more chats have an open window: the text is shown in none, and no other chat is named. */
    relayUnclear: (w: Who): string => n('relayUnclear', { mark: RELAY_MARK, who: L(whoFull(w)) }),
    relayFailed: (w: Who, why: string): string => n('relayFailed', { who: L(whoShort(w)), why: L(firstLine(why)) }),
    relayClosed: (w: Who): string => n('relayClosed', { who: L(whoShort(w)) }),
    relayOverCap: (w: Who): string => n('relayOverCap', { who: L(whoShort(w)) }),
    relayWaiting: (): string => n('relayWaiting'),
    relayRouted: (w: Who): string => n('relayRouted', { who: L(whoShort(w)) }),
    relayMediaRefused: (): string => n('relayMediaRefused'),
    relayEmpty: (): string => n('relayEmpty'),
    relayTooLong: (w: Who, over: number): string => n('relayTooLong', { who: L(whoShort(w)), over }),
  };
};

/** The jobs lines of one language: the change line both chats get (jobs-edit.ts), its failure lines, and a run's own lines.
 *  Only the daemon's own parts are held left to right in Hebrew: never the agent's quoted words, nor a command's output. */
const jobsLines = (lang: Lang) => {
  const L = (s: string): string => lang === 'he' ? ltr(s) : s;
  const j = (key: string, vars: Record<string, string | number> = {}): string => t(lang, `jobs.${key}`, vars);
  const off = (enabled: boolean): string => enabled ? '' : j('off');
  const asItWas = (failed: string | undefined): string => failed ? j('asItWasFailed', { failed: L(failed) }) : j('asItWas');
  return {
    jobQuoteCut: (start: string, profile: string, name: string): string => j('quoteCut', { start, profile, name }),
    jobWho: (profile: string, agent: boolean): string => agent ? j('whoAgent', { profile }) : j('whoOwner'),
    jobDesc: (d: JobDesc): string =>
      j('desc', {
        when: L(d.when), kind: j('kind.' + d.kind), to: L(d.to), text: d.text,
        tools: d.tools ? j('descTools', { tools: d.tools }) : '', session: d.session ? j('descSession') : '', agent: d.agent ? j('descAgent') : '',
      }),
    // Job and profile names hold no `+`: nothing in them to hold left to right.
    jobAdded: (name: string, profile: string, who: string, now: string, enabled: boolean): string => j('added', { name, profile, who, now, off: off(enabled) }),
    jobChanged: (name: string, profile: string, who: string, now: string, was: string, enabled: boolean): string =>
      j('changed', { name, profile, who, now, was, off: off(enabled) }),
    jobRemoved: (name: string, profile: string, who: string, was: string): string => j('removed', { name, profile, who, was }),
    /** Added after the change line, its leading space included. */
    jobWaiting: (tools: string, name: string, profile: string): string => j('waiting', { tools, name, profile }),
    jobBack: (b: JobBack): string => 'why' in b ? j('back.lost', { why: L(b.why) }) : j('back.' + b.kind),
    jobNotPlain: (name: string, profile: string, file: string, back: string): string => j('notPlain', { name, profile, file, back }),
    jobTooLate: (name: string, profile: string, failed: string | undefined): string => j('tooLate', { name, profile, asItWas: asItWas(failed) }),
    jobTimerFailed: (name: string, profile: string, failed: string | undefined): string => j('timerFailed', { name, profile, asItWas: asItWas(failed) }),
    runFailed: (name: string, why: RunWhy, last: string): string =>
      j('runFailed', { name, why: 'seconds' in why ? j('runWhy.seconds', { seconds: why.seconds }) : j('runWhy.code', { code: String(why.code) }), last: last ? `: ${last}` : '' }),
    runMissed: (name: string, at: string | undefined): string => j('runMissed', { name, at: L(`${at}`) }),
    runNotRun: (name: string, why: string): string => j('runNotRun', { name, why: L(why) }),
    runWorksAgain: (name: string, since: string): string => j('runWorksAgain', { name, since: L(since) }),
  };
};

/** The lines a chat user reads from commands and from the plumbing (stop, resume, stall, scheduled turns). */
const chatUserLines = (lang: Lang) => {
  const c = (key: string, vars: Record<string, string | number> = {}): string => t(lang, `chat.${key}`, vars);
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
    stall: (minutes: number, max: number): string => c('stall', { minutes, max }),
    scheduledRefused: (source: string, tool: string): string => c('scheduledRefused', { source, tool }),
    scheduledFailed: (source: string, reason: string): string => c('scheduledFailed', { source, reason }),
  };
};

/** The permission lines a chat user reads. Ids and tool names are not held left to right: they hold no `+<digits>` from the daemon. */
const permLines = (lang: Lang) => {
  const p = (key: string, vars: Record<string, string | number> = {}): string => t(lang, `perm.${key}`, vars);
  return {
    permission: (shortId: string, tool: string, preview: string): string => p('request', { id: shortId, tool, preview }),
    permAnswered: (allow: boolean, where: 'pane' | 'app'): string => p(`answered.${allow ? 'allowed' : 'denied'}.${where}`),
    deniedNoReason: (backend: string): string => p('deniedNoReason', { backend }),
    permJoined: (shortId: string, count: number): string => p('joined', { id: shortId, count }),
    /** `joined` identical requests answered with the first: `joined + 1` in all. */
    joinReceipt: (allow: boolean, shortId: string, joined: number): string => p(allow ? 'joinAllowed' : 'joinDenied', { id: shortId, joined, total: joined + 1, count: joined }),
    selfAsk: (untied: boolean): string => p(untied ? 'selfAskUntied' : 'selfAsk'),
    stillWaiting: (): string => p('stillWaiting'),
  };
};

export type LineTable = ReturnType<typeof notifyLines> & ReturnType<typeof jobsLines> & ReturnType<typeof chatUserLines> & ReturnType<typeof permLines>;
const table = (lang: Lang): LineTable => ({ ...notifyLines(lang), ...jobsLines(lang), ...chatUserLines(lang), ...permLines(lang) });
export const LINES: Record<Lang, LineTable> = { en: table('en'), he: table('he') };
/** The language of a chat's lines: its route's profile's, else defaults.language, else English. */
export const langOf = (cfg: Pick<Config, 'profiles' | 'defaults'>, profile: string | undefined): Lang =>
  (profile ? cfg.profiles[profile]?.language : undefined) ?? cfg.defaults.language ?? 'en';
/** The lines of a chat by its key, from the routing table alone (a process with no daemon: jobs). */
export const chatLines = (cfg: Config, key: string): LineTable => LINES[langOf(cfg, matchRoute(cfg, parseSessionKey(key))?.profile)];
