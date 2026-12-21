/**
 * The chat lines of notify, in each language a profile can choose (`language`). One function a line,
 * keyed by name: every such line is built here and nowhere else. The Hebrew table has every key the
 * English one has (tests/lines.test.ts). Ids, `yes <id>` and `no <id>` stay as they are in every language.
 */
import { BAR, phoneOf, type AnswerForm, type Interrupted, type LedgerRow, type Notice, type NoticeStatus, type Result, type Target } from './notices.js';

export type Lang = 'en' | 'he';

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
};
export type LineTable = typeof en;

// Every status and reason is said of the notification (התראה): one subject, one gender.
const HE_STATUS: Record<NoticeStatus, string> = {
  sent: 'נשלחה', acked: 'נשלחה ✓', delivered: 'נמסרה ✓✓', read: 'נקראה', failed: 'נכשלה', unreachable: 'לא הגיעה', skipped: 'דולגה',
};
// The reasons the daemon itself gives; any other (a platform's error) stays as it came.
const HE_REASON: Record<string, string> = {
  stopped: 'נעצרה', 'daily cap': 'המכסה היומית', 'timed out': 'עבר הזמן', 'not on WhatsApp': 'לא בוואטסאפ', 'a chat Angelia routes': "צ'אט ש-Angelia מנתבת",
};
const heAlso = (id: string): string => `(גם כן ${id} או לא ${id})`;
const HE_HOW: Record<AnswerForm, (id: string) => string> = {
  dm: (id) => `ענו כן כדי לשלוח, או לא כדי לבטל (או yes ${id}, no ${id}, וגם כן ${id}, לא ${id}).`,
  group: (id) => `השיבו להודעה הזו כן כדי לשלוח או לא כדי לבטל, או כתבו yes ${id} או no ${id} ${heAlso(id)}.`,
  tag: (id) => `השיבו להודעה הזו כן כדי לשלוח או לא כדי לבטל, או תייגו אותי וכתבו yes ${id} או no ${id} ${heAlso(id)}.`,
};
const heWrite = (id: string): string => `השיבו להתראה ${id}, או כתבו yes ${id} או no ${id} ${heAlso(id)}.`;
const BARE_HE = '"כן" או "לא" בלי מזהה';

const he: LineTable = {
  preview: (n, approveMs, form) => {
    const m = minutes(approveMs);
    return `📨 התראה ${n.id} ל${n.targets.length === 1 ? 'נמען אחד' : `-${n.targets.length} נמענים`}: ${n.targets.map((t) => ltr(label(t))).join(', ')}.\n`
      + HE_HOW[form](n.id)
      + ` הבקשה תפוג בעוד ${m === 1 ? 'דקה' : `${m} דקות`}.\n`
      + `הטקסט, ${n.text.length} תווים, כל שורה מסומנת ${BAR.trim()}:\n`
      + body(n.text) + '\n┗ סוף הטקסט';
  },
  report: (n, r) =>
    `📨 התראה ${n.id}: נשלחה ל-${reached(r)} מתוך ${r.length}. `
    + r.map((x) => `${ltr(short(x.target))}: ${HE_STATUS[x.status]}${x.error ? ` (${HE_REASON[x.error] ?? ltr(x.error)})` : ''}.`).join(' '),
  expired: (n) => `📨 התראה ${n.id} פגה בלי תשובה. שום דבר לא נשלח.`,
  cancel: (n, bare) => `📨 ${bare ? `ה"לא" שלך נקלט עבור התראה ${n.id}: בוטלה` : `התראה ${n.id} בוטלה`}. שום דבר לא נשלח.`,
  taken: (n, bare) =>
    `📨 ${bare ? `ה"כן" שלך נקלט עבור התראה ${n.id}` : `התראה ${n.id}: כן`}. שולח עכשיו ל-${n.targets.length}; כתבו no ${n.id} (או לא ${n.id}) כדי לעצור את השאר.`,
  stopped: (n) => `📨 התראה ${n.id}: נעצרה. מי שעוד לא קיבל אותה ידולג.`,
  stopAll: (ids) => `${ids.length > 1 ? 'התראות' : 'התראה'} ${ids.join(', ')}: מי שעוד לא קיבל ${ids.length > 1 ? 'אותן' : 'אותה'} ידולג.`,
  readFirst: () => '📨 ההתראה רק הגיעה, או שלתשובה שלך אין חותמת זמן, ולכן התשובה לא נקלטה. קראו את ההתראה ואז ענו שוב.',
  noTime: (id) => `📨 לתשובה שלך אין חותמת זמן, ולכן היא לא נקלטה כ${BARE_HE}. ${heWrite(id)}`,
  afterClose: (id) => `📨 בקשה כאן הסתיימה הרגע, ולכן ${BARE_HE} לא נקלטים עכשיו. ${heWrite(id)}`,
  spokenAfter: (id) => `📨 אחרי התראה ${id} הגיעו עוד הודעות, אז ${BARE_HE} אולי מיועדים להן: זה לא נקלט עבור ההתראה. כדי לענות עליה, ${heWrite(id)}`,
  dropped: (r) => `📨 התראה ${r.id} בוטלה בהפעלה מחדש לפני שהתקבלה תשובה. שום דבר לא נשלח; בקשו שוב אם עדיין צריך.`,
  dispatchFailed: (n, why) => `📨 התראה ${n.id}: השליחה נעצרה בגלל שגיאה (${ltr(firstLine(why))}). למי שעוד לא קיבל אותה היא לא נשלחה.`,
  interrupted: (x) => `📨 התראה ${x.id}: הפעלה מחדש קטעה את השליחה. הגיעה ל-${x.done} מתוך ${x.total}; ל-${x.total - x.done} האחרים היא לא נשלחה.`,
};

export const LINES: Record<Lang, LineTable> = { en, he };
export const lines = (lang: Lang): LineTable => LINES[lang];
