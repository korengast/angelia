/**
 * The chat lines of notify and of jobs, in each language a profile can choose (`language`). One function a line,
 * keyed by name: every such line is built here and nowhere else. The Hebrew table has every key the
 * English one has (tests/lines.test.ts). Ids stay as they are in every
 * language; the Hebrew lines say `כן <id>` and `לא <id>`, and `yes <id>` and `no <id>` work there too.
 */
import type { Config } from '../instance/config/schema.js';
import { BAR, phoneOf, type AnswerForm, type ReplyWindow, type Interrupted, type LedgerRow, type Notice, type NoticeStatus, type Result, type Target } from './notices.js';
import { matchRoute } from './router/match.js';
import { parseSessionKey } from './types.js';

export type Lang = 'en' | 'he';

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
/** A quote that holds a recipient's text, by the shape `relayed` gives it in every language: the mark, one
 *  line of who, then a marked line. WhatsApp may give the emoji back without its variation selector (U+FE0F). */
export const isRelayedText = (quoted: string): boolean => /^\s*\u21a9\ufe0f?[^\n]*\n\s*\u2503/.test(quoted);
/** A recipient as the relay lines name them: the name, and always the number. */
type Who = Pick<ReplyWindow, 'recipient' | 'name'>;
const whoFull = (w: Who): string => w.name ? `${w.name} (+${w.recipient})` : `+${w.recipient}`;
const whoShort = (w: Who): string => w.name ?? `+${w.recipient}`;
/** A file a recipient sent, as the adapter names its kind. */
export type RelayKind = 'image' | 'document' | 'audio' | 'video';
const KIND_EN: Record<RelayKind, string> = { audio: 'a voice note', image: 'an image', video: 'a video', document: 'a file' };
const KIND_HE: Record<RelayKind, string> = { audio: 'הודעה קולית', image: 'תמונה', video: 'סרטון', document: 'קובץ' };

/** How the chat of the request answers: `dm` takes a bare word; `group` a reply or `yes <id>`; `tag`
 *  (a group with mention: required) a reply, or `yes <id>` that tags the bot, or the gate drops it. */
const HOW: Record<AnswerForm, (id: string) => string> = {
  dm: (id) => `Reply yes to send, or no to cancel (or yes ${id}, no ${id}).`,
  group: (id) => `Reply to this message with yes to send or no to cancel, or write yes ${id} or no ${id}.`,
  tag: (id) => `Reply to this message with yes to send or no to cancel, or tag me and write yes ${id} or no ${id}.`,
};

const en = {
  /** Who, how long and how to answer (`form`) come first; the text last, each line marked, so it cannot pass for any of them. */
  preview: (n: Pick<Notice, 'id' | 'targets' | 'text'>, approveMs: number, form: AnswerForm): string =>
    `📨 Notification ${n.id} to ${n.targets.length} recipient${n.targets.length === 1 ? '' : 's'}: ${n.targets.map(label).join(', ')}.\n`
    + HOW[form](n.id)
    + ` It expires in ${minutes(approveMs)} minutes.\n`
    + `The text, ${n.text.length} characters, each line marked ${BAR.trim()}:\n`
    + body(n.text) + '\n┗ end of the text',
  report: (n: Notice, r: Result[]): string =>
    `📨 Notification ${n.id}: sent to ${reached(r)} of ${r.length}. `
    + r.map((x) => `${short(x.target)}: ${x.status}${x.error ? ` (${x.error})` : ''}.`).join(' '),
  expired: (n: Notice): string => `📨 Notification ${n.id} expired with no answer. Nothing was sent.`,
  cancel: (n: Notice, bare = false): string => `📨 ${bare ? `Your "no" was taken for notification ${n.id}: cancelled` : `Notification ${n.id} cancelled`}. Nothing was sent.`,
  taken: (n: Notice, bare: boolean): string =>
    `📨 ${bare ? `Your "yes" was taken for notification ${n.id}` : `Notification ${n.id}: yes`}. Sending to ${n.targets.length} now; write no ${n.id} to stop the rest.`,
  stopped: (n: Notice): string => `📨 Notification ${n.id}: stopped. The recipients not reached yet are skipped.`,
  /** /stop's note of the sends it stopped (the reply's "Stopped." stays English). */
  stopAll: (ids: string[]): string => `Notification${ids.length > 1 ? 's' : ''} ${ids.join(', ')}: the recipients not reached yet are skipped.`,
  readFirst: (): string => '📨 That notification only just arrived, or your answer has no time on it, so it was not taken. Read the notification, then answer again.',
  noTime: (id: string): string => `📨 Your answer has no time on it, so it was not taken as a bare yes or no. Reply to notification ${id}, or write yes ${id} or no ${id}.`,
  afterClose: (id: string): string => `📨 A request here just ended, so a bare yes or no is not taken now. Reply to notification ${id}, or write yes ${id} or no ${id}.`,
  spokenAfter: (id: string): string => `📨 More messages came after notification ${id}, so a bare yes or no may be meant for them: it was not taken for the notification. To answer it, reply to it, or write yes ${id} or no ${id}.`,
  dropped: (r: Pick<LedgerRow, 'id'>): string => `📨 Notification ${r.id} was dropped by a restart before an answer. Nothing was sent; ask again if it is still wanted.`,
  dispatchFailed: (n: Notice, why: string): string => `📨 Notification ${n.id}: the sends stopped on an error (${firstLine(why)}). The recipients not reached yet were not sent to.`,
  interrupted: (x: Interrupted): string =>
    `📨 Notification ${x.id}: a restart cut the sends. Reached ${x.done} of ${x.total}; the other ${x.total - x.done} were not sent.`,

  // The reply relay: a recipient's message in the chat of the request (↩️), and why an answer to one was not asked for (↪️).
  /** The text, already cleaned and cut; `more`: the characters cut off it. Every line marked, as the preview's. */
  relayed: (w: Who, text: string, more: number): string => `${RELAY_MARK} ${whoFull(w)} answered:\n${body(text)}\n┗${more ? ` ${more} more characters not shown` : ''}`,
  relayMedia: (w: Who, kind: RelayKind, caption: boolean): string => `${RELAY_MARK} ${whoFull(w)} sent ${KIND_EN[kind]}${caption ? ' with a caption' : ''}; ${caption ? 'neither is' : 'it is not'} passed on.`,
  relayOverHour: (w: Who, n: number): string => `${RELAY_MARK} ${whoFull(w)} sent more than ${n} messages this hour: the rest of this hour's are not passed on.`,
  relayChatOverHour: (n: number): string => `${RELAY_MARK} More than ${n} replies from recipients came to this chat this hour: the rest of this hour's are not passed on.`,
  /** Two or more chats have an open window: the text is shown in none, and no other chat is named. */
  relayUnclear: (w: Who): string => `${RELAY_MARK} ${whoFull(w)} answered a notification, but it is not clear which one, so the answer is not shown. Ask them to reply to the notification itself.`,
  relayFailed: (w: Who, why: string): string => `↪️ Not sent to ${whoShort(w)}: ${firstLine(why)}.`,
  relayClosed: (w: Who): string => `↪️ Not sent: the reply window of ${whoShort(w)} is over. Send a new notification to write to them again.`,
  relayOverCap: (w: Who): string => `↪️ Not sent to ${whoShort(w)}: the daily cap of notifications is reached.`,
  relayWaiting: (): string => '↪️ Not sent: another notification waits for an answer here. Answer it first, then reply again.',
  relayRouted: (w: Who): string => `↪️ Not sent to ${whoShort(w)}: Angelia has a chat with this number now.`,
  relayMediaRefused: (): string => '↪️ Not sent: an answer to a recipient is text only.',
  relayEmpty: (): string => '↪️ Not sent: the answer has no text.',
  relayTooLong: (w: Who, over: number): string => `↪️ Not sent to ${whoShort(w)}: the text is too long. Shorten it by ${over} characters.`,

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
export type LineTable = typeof en;
const asItWas = (failed: string | undefined): string => failed ? `but the job file could not be put back as it was (${failed}); check it` : 'and the job is as it was';

// Every status and reason is said of the notification (התראה): one subject, one gender.
const HE_STATUS: Record<NoticeStatus, string> = {
  sent: 'נשלחה', acked: 'נשלחה ✓', delivered: 'נמסרה ✓✓', read: 'נקראה', failed: 'נכשלה', unreachable: 'לא הגיעה', skipped: 'דולגה',
};
// The reasons the daemon itself gives; any other (a platform's error) stays as it came.
const HE_REASON: Record<string, string> = {
  stopped: 'נעצרה', 'daily cap': 'המכסה היומית נוצלה', 'timed out': 'עבר הזמן', 'not on WhatsApp': 'המספר לא בוואטסאפ', 'a chat Angelia routes': "צ'אט ש-Angelia מנתבת",
  'notify is off for this chat': "ההתראות כבויות בצ'אט הזה", 'the reply window is over': 'חלון התשובות נסגר',
};
/** The answer with its id, in Hebrew; the English words work too and are not said. */
const heIds = (id: string): string => `"כן ${id}" או "לא ${id}"`;
const HE_HOW: Record<AnswerForm, (id: string) => string> = {
  dm: (id) => `ענו "כן" כדי לשלוח או "לא" כדי לבטל. אפשר גם לכתוב ${heIds(id)}.`,
  group: (id) => `השיבו להודעה הזו "כן" כדי לשלוח או "לא" כדי לבטל. אפשר גם לכתוב ${heIds(id)}.`,
  tag: (id) => `השיבו להודעה הזו "כן" כדי לשלוח או "לא" כדי לבטל. אפשר גם לתייג אותי ולכתוב ${heIds(id)}.`,
};
const heWrite = (id: string): string => `כדי לענות, השיבו להודעה של התראה ${id}, או כתבו ${heIds(id)}.`;
const BARE_HE = '"כן" או "לא" בלי מזהה';
const heTo = (n: number): string => n === 1 ? 'לנמען אחד' : `ל-${n} נמענים`;

// A job is משימה (feminine). The job's own words (its text, its schedule, an error) stay as they came.
const HE_KIND: Record<JobDesc['kind'], string> = { turn: 'הנחיה לסוכן', send: 'שליחה', run: 'הרצת פקודה' };
const heAsItWas = (failed: string | undefined): string => failed ? `אבל לא ניתן היה להחזיר את קובץ המשימות כפי שהיה (${ltr(failed)}); בדקו אותו` : 'והמשימה נשארה כפי שהייתה';
const heOff = (enabled: boolean): string => enabled ? '' : ' היא כבויה.';

const he: LineTable = {
  preview: (n, approveMs, form) => {
    const m = minutes(approveMs);
    return `📨 התראה ${n.id} ${heTo(n.targets.length)}: ${n.targets.map((t) => ltr(label(t))).join(', ')}.\n`
      + HE_HOW[form](n.id)
      + ` הבקשה תפוג בעוד ${m === 1 ? 'דקה' : `${m} דקות`}.\n`
      + `הטקסט, ${n.text.length} תווים, כל שורה מסומנת ${BAR.trim()}:\n`
      + body(n.text) + '\n┗ סוף הטקסט';
  },
  report: (n, r) =>
    `📨 התראה ${n.id}: נשלחה ל-${reached(r)} מתוך ${r.length}. `
    + r.map((x) => `${ltr(short(x.target))}: ${HE_STATUS[x.status]}${x.error ? ` (${HE_REASON[x.error] ?? ltr(x.error)})` : ''}.`).join(' '),
  expired: (n) => `📨 התראה ${n.id} פגה בלי תשובה. שום דבר לא נשלח.`,
  cancel: (n, bare) => `📨 ${bare ? `ה"לא" שלך נקלט עבור התראה ${n.id}, והיא בוטלה` : `התראה ${n.id} בוטלה`}. שום דבר לא נשלח.`,
  taken: (n, bare) =>
    `📨 ${bare ? `ה"כן" שלך נקלט עבור התראה ${n.id}` : `התראה ${n.id}: כן`}. היא נשלחת עכשיו ${heTo(n.targets.length)}. כדי לעצור את השאר, כתבו "לא ${n.id}".`,
  stopped: (n) => `📨 התראה ${n.id} נעצרה. היא לא תישלח לנמענים שנותרו.`,
  stopAll: (ids) => ids.length > 1 ? `התראות ${ids.join(', ')} נעצרו. הן לא יישלחו לנמענים שנותרו.` : `התראה ${ids.join(', ')} נעצרה. היא לא תישלח לנמענים שנותרו.`,
  readFirst: () => '📨 ההתראה הגיעה רק עכשיו, או שאין חותמת זמן על התשובה שלך, ולכן התשובה לא נקלטה. קראו את ההתראה וענו שוב.',
  noTime: (id) => `📨 אין חותמת זמן על התשובה שלך, ולכן ${BARE_HE} לא נקלט. ${heWrite(id)}`,
  afterClose: (id) => `📨 בקשה אחרת הסתיימה כאן הרגע, ולכן ${BARE_HE} לא נקלט עכשיו. ${heWrite(id)}`,
  spokenAfter: (id) => `📨 אחרי התראה ${id} נשלחו כאן עוד הודעות, וייתכן שהתשובה מיועדת להן. לכן ${BARE_HE} לא נקלט עבור ההתראה. ${heWrite(id)}`,
  dropped: (r) => `📨 התראה ${r.id} בוטלה בהפעלה מחדש, לפני שהתקבלה תשובה. שום דבר לא נשלח. אפשר לבקש שוב אם עדיין צריך.`,
  dispatchFailed: (n, why) => `📨 התראה ${n.id}: השליחה נעצרה בגלל שגיאה (${ltr(firstLine(why))}). היא לא נשלחה לנמענים שנותרו.`,
  interrupted: (x) => `📨 התראה ${x.id}: הפעלה מחדש קטעה את השליחה. ההתראה הגיעה ל-${x.done} מתוך ${x.total}, ולא נשלחה לשאר.`,

  // A recipient's gender is not known, so no verb is said of them. Only the daemon's parts are held left to right, never the text.
  relayed: (w, text, more) => `${RELAY_MARK} תשובה מאת ${ltr(whoFull(w))}:\n${body(text)}\n┗${more ? ` עוד ${more} תווים לא מוצגים` : ''}`,
  relayMedia: (w, kind, caption) => `${RELAY_MARK} ${KIND_HE[kind]}${caption ? ' עם כיתוב' : ''} מאת ${ltr(whoFull(w))}. ${caption ? 'התוכן והכיתוב לא מועברים' : 'התוכן לא מועבר'} לכאן.`,
  relayOverHour: (w, n) => `${RELAY_MARK} יותר מ-${n} הודעות בשעה הזו מאת ${ltr(whoFull(w))}: שאר ההודעות של השעה הזו לא מועברות.`,
  relayChatOverHour: (n) => `${RELAY_MARK} יותר מ-${n} תשובות מנמענים הגיעו לצ'אט הזה בשעה הזו: שאר התשובות של השעה הזו לא מועברות.`,
  relayUnclear: (w) => `${RELAY_MARK} התקבלה תשובה להתראה מאת ${ltr(whoFull(w))}, אבל לא ברור לאיזו התראה, ולכן התשובה לא מוצגת. בקשו תשובה חוזרת כתגובה להודעת ההתראה עצמה.`,
  relayFailed: (w, why) => `↪️ לא נשלח אל ${ltr(whoShort(w))}: ${ltr(firstLine(why))}.`,
  relayClosed: (w) => `↪️ לא נשלח: חלון התשובות של ${ltr(whoShort(w))} נסגר. כדי לכתוב שוב, שלחו התראה חדשה.`,
  relayOverCap: (w) => `↪️ לא נשלח אל ${ltr(whoShort(w))}: המכסה היומית של ההתראות נוצלה.`,
  relayWaiting: () => '↪️ לא נשלח: התראה אחרת מחכה כאן לתשובה. ענו עליה קודם, ואז השיבו שוב.',
  relayRouted: (w) => `↪️ לא נשלח אל ${ltr(whoShort(w))}: ל-Angelia יש עכשיו צ'אט עם המספר הזה.`,
  relayMediaRefused: () => '↪️ לא נשלח: לנמען אפשר לענות רק בטקסט.',
  relayEmpty: () => '↪️ לא נשלח: בתשובה אין טקסט.',
  relayTooLong: (w, over) => `↪️ לא נשלח אל ${ltr(whoShort(w))}: הטקסט ארוך מדי. קצרו אותו ב-${over} תווים.`,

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
    `משימה ${name} של ${profile}: ${file} לא היה קובץ רגיל משלו מיד אחרי ש-Angelia כתבה אותו (נוצר לו קישור או שם שני בתיקיית הפרופיל), ולכן הקובץ ${back}. בדקו את תיקיית הפרופיל.`,
  jobTooLate: (name, profile, failed) => `משימה ${name} של ${profile}: השינוי שבשורה הקודמת לא בוצע (השורה הגיעה מאוחר מדי), ${heAsItWas(failed)}.`,
  jobTimerFailed: (name, profile, failed) => `משימה ${name} של ${profile}: השינוי שבשורה הקודמת לא בוצע (לא ניתן היה להתקין את הטיימר שלה), ${heAsItWas(failed)}.`,
  runFailed: (name, why, last) =>
    `המשימה המתוזמנת ${name} נכשלה (${'seconds' in why ? `נעצרה אחרי ${why.seconds} שניות` : `קוד יציאה ${why.code}`})${last ? `: ${last}` : ''}`,
  runMissed: (name, at) => `המשימה המתוזמנת ${name} החמיצה את הזמן שלה, ${ltr(`${at}`)}: באותו זמן המחשב היה כבוי, במצב שינה או מנותק מהמשתמש, ולכן היא לא תרוץ.`,
  runNotRun: (name, why) => `המשימה המתוזמנת ${name} לא הורצה: ${ltr(why)}`,
  runWorksAgain: (name, since) => `המשימה המתוזמנת ${name} עובדת שוב (היא נכשלה מאז ${ltr(since)}).`,
};

export const LINES: Record<Lang, LineTable> = { en, he };
/** The language of a chat's lines: its route's profile's, else defaults.language, else English. */
export const langOf = (cfg: Pick<Config, 'profiles' | 'defaults'>, profile: string | undefined): Lang =>
  (profile ? cfg.profiles[profile]?.language : undefined) ?? cfg.defaults.language ?? 'en';
/** The lines of a chat by its key, from the routing table alone (a process with no daemon: jobs). */
export const chatLines = (cfg: Config, key: string): LineTable => LINES[langOf(cfg, matchRoute(cfg, parseSessionKey(key))?.profile)];
