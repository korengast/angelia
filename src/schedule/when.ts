import { cronCalendar, cronFields } from '../jobs/jobs.js';

/** The furthest ahead a one-time task may be set. */
export const MAX_AHEAD_MS = 90 * 86_400_000;

const WALL = (d: Date, tz: string): number => {
  const p: Record<string, number> = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(d)) p[x.type] = Number(x.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
};

/** A "YYYY-MM-DD HH:MM" wall time in `tz` as a moment. Throws on a bad date, an unknown zone, or a time a clock change skips. */
export function zonedDate(at: string, tz: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(at.trim());
  if (!m) throw new Error(`at: "${at}" is not YYYY-MM-DD HH:MM`);
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const g = Date.UTC(y, mo - 1, d, h, mi);
  const u = new Date(g);
  if (u.getUTCFullYear() !== y || u.getUTCMonth() !== mo - 1 || u.getUTCDate() !== d || u.getUTCHours() !== h || u.getUTCMinutes() !== mi) throw new Error(`at: "${at}" is not a real date and time`);
  try {
    // The offset at the guess may differ from the offset at the answer near a clock change: try twice.
    const d1 = new Date(g - (WALL(u, tz) - g));
    for (const c of [d1, new Date(g - (WALL(d1, tz) - d1.getTime()))]) if (WALL(c, tz) === g) return c;
  } catch (e) {
    if (e instanceof RangeError) throw new Error(`unknown time zone ${tz}`);
    throw e;
  }
  throw new Error(`at: "${at}" falls in a clock change in ${tz}, so that local time does not happen; pick another`);
}

/** A refusal message, or undefined when the time is good. */
export function checkWhen(w: { at?: string; cron?: string }, tz: string, now: Date): string | undefined {
  if (!w.at === !w.cron) return 'give one of at or cron';
  if (w.at) {
    const t = zonedDate(w.at, tz).getTime();
    if (t <= now.getTime()) return `at: ${w.at} is in the past`;
    if (t - now.getTime() > MAX_AHEAD_MS) return `at: ${w.at} is more than 90 days ahead`;
    return undefined;
  }
  cronCalendar(w.cron!);
  const [min, , dom, , dow] = cronFields(w.cron!);
  if (min?.length !== 1) return `cron: "${w.cron}" must run once each hour at most; give the minute as one number`;
  // cron runs on either day, a systemd timer only on both: one meaning on both platforms, so one field.
  if (dom && dow) return `cron: "${w.cron}" gives a day of the month and a day of the week; give a day of the month or a day of the week, not both`;
  return undefined;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const pad = (n: number): string => String(n).padStart(2, '0');

/** A five-field cron expression as a systemd OnCalendar value in `tz`: each field as its list of values. */
export function cronToOnCalendar(cron: string, tz: string): string {
  const [min, hour, dom, mon, dow] = cronFields(cron);
  const list = (v: number[] | null, conv: (n: number) => string = pad): string => (v ? v.map(conv).join(',') : '*');
  const wd = dow ? `${list(dow, (n) => DAYS[n])} ` : '';
  return `${wd}*-${list(mon)}-${list(dom)} ${list(hour)}:${list(min)}:00 ${tz}`;
}
