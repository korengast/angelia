/**
 * The chat lines of notify and of jobs, in each language a profile can choose (`language`). One function a line,
 * keyed by name: every such line is built here and nowhere else. The notify and relay words live in locales/<lang>.yaml (locale.ts); the jobs words are still here. The Hebrew table has every key the
 * English one has (tests/lines.test.ts). Ids stay as they are in every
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
    /** /stop's note of the sends it stopped (the reply's "Stopped." stays English). */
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

const jobsEn = {
  // Jobs: the change line both chats get (jobs-edit.ts), its failure lines, and a run's own lines.
  jobQuoteCut: (start: string, profile: string, name: string): string => `«${start}…» (the start; angelia jobs show ${profile} ${name} shows all)`,
  jobWho: (profile: string, agent: boolean): string => agent ? `profile ${profile}'s agent` : 'the owner',
  jobDesc: (d: JobDesc): string =>
    `${d.when}, ${d.kind} in ${d.to}: ${d.text}${d.tools ? `, tools ${d.tools}` : ''}${d.session ? ', in a session of its own' : ''}${d.agent ? ' (the agent\'s words)' : ''}`,
  jobAdded: (name: string, profile: string, who: string, now: string, enabled: boolean): string =>
    `Job ${name} of ${profile} added by ${who}: ${now}.${enabled ? '' : ' It is disabled.'}`,
  jobChanged: (name: string, profile: string, who: string, now: string, was: string, enabled: boolean): string =>
    `Job ${name} of ${profile} changed by ${who}: now ${now}; was ${was}.${enabled ? '' : ' It is disabled.'}`,
  jobRemoved: (name: string, profile: string, who: string, was: string): string => `Job ${name} of ${profile} removed by ${who}. It was: ${was}.`,
  /** Added after the change line, its leading space included. */
  jobWaiting: (tools: string, name: string, profile: string): string =>
    ` It is off until the owner says yes to its tools ${tools}: the owner turns it on with angelia jobs edit ${name} --profile ${profile} --enable (its tools grant only with --session new, which it has).`,
  jobBack: (b: JobBack): string =>
    'why' in b ? `removed; the old one could not be put back (${b.why})` : b.kind === 'other' ? 'left as it is (another file is in its place now)' : b.kind === 'removed' ? 'removed' : 'put back as it was',
  jobNotPlain: (name: string, profile: string, file: string, back: string): string =>
    `Job ${name} of ${profile}: ${file} was not a plain file of its own right after the daemon wrote it (a link or a second name made in the profile folder), so the file was ${back}. Check the profile folder.`,
  jobTooLate: (name: string, profile: string, failed: string | undefined): string =>
    `Job ${name} of ${profile}: the change in the line above was not made (that line came too late), ${asItWas(failed)}.`,
  jobTimerFailed: (name: string, profile: string, failed: string | undefined): string =>
    `Job ${name} of ${profile}: the change in the line above was not made (its timer could not be installed), ${asItWas(failed)}.`,
  runFailed: (name: string, why: RunWhy, last: string): string =>
    `Scheduled job ${name} failed (${'seconds' in why ? `stopped after ${why.seconds} s` : `exit ${why.code}`})${last ? `: ${last}` : ''}`,
  runMissed: (name: string, at: string | undefined): string =>
    `Scheduled job ${name} missed its time, ${at}: the machine was asleep, off or logged out then, so it does not run.`,
  runNotRun: (name: string, why: string): string => `Scheduled job ${name} did not run: ${why}`,
  runWorksAgain: (name: string, since: string): string => `Scheduled job ${name} works again (it had failed since ${since}).`,
};
const asItWas = (failed: string | undefined): string => failed ? `but the job file could not be put back as it was (${failed}); check it` : 'and the job is as it was';

// A job is משימה (feminine). The job's own words (its text, its schedule, an error) stay as they came.
const HE_KIND: Record<JobDesc['kind'], string> = { turn: 'הנחיה לסוכן', send: 'שליחה', run: 'הרצת פקודה' };
const heAsItWas = (failed: string | undefined): string => failed ? `אבל לא ניתן היה להחזיר את קובץ המשימות כפי שהיה (${ltr(failed)}); יש לבדוק אותו` : 'והמשימה נשארה כפי שהייתה';
const heOff = (enabled: boolean): string => enabled ? '' : ' היא כבויה.';

const jobsHe: typeof jobsEn = {
  // Only the daemon's own parts are held left to right: never the agent's quoted words, nor a command's output.
  jobQuoteCut: (start, profile, name) => `«${start}…» (ההתחלה; angelia jobs show ${profile} ${name} מציג הכול)`,
  jobWho: (profile, agent) => agent ? `הסוכן של פרופיל ${profile}` : 'הבעלים',
  jobDesc: (d) =>
    `${ltr(d.when)}, ${HE_KIND[d.kind]} ב-${ltr(d.to)}: ${d.text}${d.tools ? `, כלים ${d.tools}` : ''}${d.session ? ', בסשן משלה' : ''}${d.agent ? ' (המילים של הסוכן)' : ''}`,
  // Job and profile names hold no `+`: nothing in them to hold left to right.
  jobAdded: (name, profile, who, now, enabled) => `משימה ${name} של ${profile} נוספה על ידי ${who}: ${now}.${heOff(enabled)}`,
  jobChanged: (name, profile, who, now, was, enabled) => `משימה ${name} של ${profile} שונתה על ידי ${who}: עכשיו ${now}; קודם ${was}.${heOff(enabled)}`,
  jobRemoved: (name, profile, who, was) => `משימה ${name} של ${profile} הוסרה על ידי ${who}. היא הייתה: ${was}.`,
  jobWaiting: (tools, name, profile) =>
    ` היא כבויה עד שהבעלים יאשרו את הכלים שלה, ${tools}. להפעלה, הבעלים מריצים angelia jobs edit ${name} --profile ${profile} --enable (הכלים ניתנים רק עם --session new, וההגדרה הזו כבר קיימת).`,
  jobBack: (b) =>
    'why' in b ? `הוסר; לא ניתן היה להחזיר את הקודם (${ltr(b.why)})` : b.kind === 'other' ? 'נשאר כפי שהוא (קובץ אחר נמצא במקומו עכשיו)' : b.kind === 'removed' ? 'הוסר' : 'הוחזר כפי שהיה',
  jobNotPlain: (name, profile, file, back) =>
    `משימה ${name} של ${profile}: מיד אחרי ש-Angelia כתבה את ${file}, הקובץ היה קישור או שהיה לו שם נוסף בתיקיית הפרופיל. לכן הקובץ ${back}. יש לבדוק את תיקיית הפרופיל.`,
  jobTooLate: (name, profile, failed) => `משימה ${name} של ${profile}: השינוי שבשורה הקודמת לא בוצע (השורה הגיעה מאוחר מדי), ${heAsItWas(failed)}.`,
  jobTimerFailed: (name, profile, failed) => `משימה ${name} של ${profile}: השינוי שבשורה הקודמת לא בוצע (לא ניתן היה להתקין את הטיימר שלה), ${heAsItWas(failed)}.`,
  runFailed: (name, why, last) =>
    `המשימה המתוזמנת ${name} נכשלה (${'seconds' in why ? `נעצרה אחרי ${why.seconds} שניות` : `קוד יציאה ${why.code}`})${last ? `: ${last}` : ''}`,
  runMissed: (name, at) => `המשימה המתוזמנת ${name} החמיצה את הזמן שלה, ${ltr(`${at}`)}: באותו זמן המחשב היה כבוי או במצב שינה, או שהמשתמש לא היה מחובר, ולכן היא לא תרוץ.`,
  runNotRun: (name, why) => `המשימה המתוזמנת ${name} לא הורצה: ${ltr(why)}`,
  runWorksAgain: (name, since) => `המשימה המתוזמנת ${name} עובדת שוב (היא נכשלה מאז ${ltr(since)}).`,
};

export type LineTable = ReturnType<typeof notifyLines> & typeof jobsEn;
const table = (lang: Lang): LineTable => ({ ...notifyLines(lang), ...(lang === 'he' ? jobsHe : jobsEn) });
export const LINES: Record<Lang, LineTable> = { en: table('en'), he: table('he') };
/** The language of a chat's lines: its route's profile's, else defaults.language, else English. */
export const langOf = (cfg: Pick<Config, 'profiles' | 'defaults'>, profile: string | undefined): Lang =>
  (profile ? cfg.profiles[profile]?.language : undefined) ?? cfg.defaults.language ?? 'en';
/** The lines of a chat by its key, from the routing table alone (a process with no daemon: jobs). */
export const chatLines = (cfg: Config, key: string): LineTable => LINES[langOf(cfg, matchRoute(cfg, parseSessionKey(key))?.profile)];
