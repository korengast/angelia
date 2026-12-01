/**
 * A CLI's usage limit: when it resets, read from the CLI's own words or events, and how the chat is
 * told. Plain parsing, no model. The reset is shown in this host's time zone: the daemon runs on the
 * owner's own computer (a server sets its zone, docs/linux-server.md).
 */

/** A reset this far in the past still counts (the CLI's clock and this one differ a little); one further
 *  back is no reset of this limit. */
export const RESET_GRACE_MS = 5 * 60_000;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The UTC epoch of a wall-clock time in an IANA zone (undefined: this host's zone). Two passes of the
 *  zone's offset, so a time near a clock change lands on the side the zone gives it. */
export function zonedEpoch(y: number, mo: number, d: number, h: number, mi: number, zone?: string): number {
  if (!zone) return new Date(y, mo, d, h, mi).getTime();
  const guess = Date.UTC(y, mo, d, h, mi);
  const offset = (at: number): number => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
      .formatToParts(at).map((x) => [x.type, x.value]));
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute)) - at;
  };
  const first = guess - offset(guess);
  return guess - offset(first);
}

function validZone(z: string | undefined): string | undefined {
  if (!z) return undefined;
  try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return z; } catch { return undefined; }
}

/** The parts of a date in a zone (undefined: this host's). */
function partsIn(at: number, zone?: string): { y: number; mo: number; d: number } {
  if (!zone) { const t = new Date(at); return { y: t.getFullYear(), mo: t.getMonth(), d: t.getDate() }; }
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(at).map((x) => [x.type, x.value]));
  return { y: Number(p.year), mo: Number(p.month) - 1, d: Number(p.day) };
}

function hour(h: number, ampm: string | undefined): number {
  if (!ampm) return h;
  const pm = /^p/i.test(ampm);
  return (h % 12) + (pm ? 12 : 0);
}

/** "2 hours 15 minutes", "2h 15m", "23h13m5s", "45 minutes", "1 day": milliseconds, or undefined. */
function spanMs(s: string): number | undefined {
  const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
  let total = 0, any = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi)) {
    const u = m[2].toLowerCase();
    total += Number(m[1]) * unit[u.startsWith('mi') || u === 'm' ? 'm' : u[0]];
    any = true;
  }
  return any ? total : undefined;
}

/**
 * When a usage limit resets, as epoch milliseconds, from the CLI's limit line, or undefined when the
 * line names no time. Forms read (from Claude Code, Codex, Gemini and agy): an epoch after `|`
 * ("…limit reached|1764000000"); "resets 3pm", "resets at 15:30", "resets Dec 3, 9am", each with an
 * optional "(Europe/London)"; "try again at 3:15 PM", "try again at Dec 3rd, 2026 9:15 AM"; "in 2
 * hours", "retry in 23h13m5s", "resets after 45 minutes". A time of day already past is tomorrow's.
 */
export function readReset(text: string, now = Date.now()): number | undefined {
  const epoch = /\|\s*(\d{10}|\d{13})\b/.exec(text);
  if (epoch) {
    const n = Number(epoch[1]);
    const ms = epoch[1].length === 10 ? n * 1000 : n;
    if (ms >= now - RESET_GRACE_MS) return ms;
  }
  const zone = validZone(/\(([A-Za-z_]+(?:\/[A-Za-z_+-]+){1,2}|UTC)\)/.exec(text)?.[1]);
  // A date and time: "Dec 3, 9am", "Dec 3rd, 2026 9:15 AM", "Oct 9 at 10am".
  const dated = /(?:resets?|try again|available)\s+(?:at|on)?\s*([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})?,?\s*(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?/i.exec(text);
  if (dated && MONTHS.includes(dated[1].toLowerCase())) {
    const mo = MONTHS.indexOf(dated[1].toLowerCase());
    const h = hour(Number(dated[4]), dated[6]), mi = Number(dated[5] ?? 0);
    const day = Number(dated[2]);
    if (h < 24 && mi < 60 && day >= 1) {
      const today = partsIn(now, zone);
      let y = dated[3] ? Number(dated[3]) : today.y;
      let at = zonedEpoch(y, mo, day, h, mi, zone);
      if (!dated[3] && at < now - 86_400_000) at = zonedEpoch(++y, mo, day, h, mi, zone);
      // A date that does not exist (Feb 30) rolls over into another: no reset was read.
      const got = partsIn(at, zone);
      if (got.mo !== mo || got.d !== day) return undefined;
      return at >= now - RESET_GRACE_MS ? at : undefined;
    }
  }
  // A time of day: "resets 3pm", "resets at 15:30", "try again at 3:15 PM".
  const timed = /(?:resets?|try again|available)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?(?![\d:]|\s*(?:days?|hours?|hrs?|h\b|minutes?|mins?|m\b|seconds?|s\b))/i.exec(text);
  if (timed && (timed[2] !== undefined || timed[3] !== undefined)) {
    const h = hour(Number(timed[1]), timed[3]), mi = Number(timed[2] ?? 0);
    if (h < 24 && mi < 60) {
      const t = partsIn(now, zone);
      let at = zonedEpoch(t.y, t.mo, t.d, h, mi, zone);
      if (at < now - RESET_GRACE_MS) at = zonedEpoch(t.y, t.mo, t.d + 1, h, mi, zone);
      return at;
    }
  }
  // A span: "in 2 hours 15 minutes", "retry in 23h13m5s", "after 45 minutes".
  const span = /\b(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])(?:\s*,?\s*(?:and\s+)?)?){1,4})/i.exec(text);
  if (span) {
    const ms = spanMs(span[1]);
    if (ms !== undefined && ms > 0 && ms <= 31 * 86_400_000) return now + ms;
  }
  return undefined;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "15:00", "tomorrow 09:00" or "Wed 3 Dec 09:00", in this host's time zone. */
export function clockAt(at: number, now = Date.now()): string {
  const t = new Date(at), n = new Date(now);
  const hm = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  const day = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  if (day(t) === day(n)) return hm;
  const tomorrow = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1);
  if (day(t) === day(tomorrow)) return `tomorrow ${hm}`;
  return `${t.toLocaleDateString('en-GB', { weekday: 'short' })} ${t.getDate()} ${t.toLocaleDateString('en-GB', { month: 'short' })} ${hm}`;
}

/** The line under a usage limit that says when it resets. */
export function resetLine(at: number, now = Date.now()): string {
  return `The limit resets at ${clockAt(at, now)}.`;
}

/** The offer to send the message again once the limit resets: the owner says yes with /resend. */
export function resendOfferLine(at: number, now = Date.now()): string {
  return `Send /resend and Angelia sends your message again at ${clockAt(at, now)}, once.`;
}

/** One window of a plan's usage, as the CLI reports it. `usedPct`: 0-100. `resetsAt`: epoch ms. */
export interface UsageWindow { name: string; usedPct?: number; resetsAt?: number; status?: string }
/** What the CLI last said of its plan's usage, and when it said it. */
export interface PlanUsage { at: number; windows: UsageWindow[] }

const WINDOW_NAMES: Record<string, string> = { five_hour: '5-hour', seven_day: '7-day', seven_day_opus: '7-day Opus', seven_day_sonnet: '7-day Sonnet', overage: 'extra usage' };

/** A fraction (0-1) or a percent (1-100) as a percent, or undefined. */
function percent(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.round(n <= 1 ? n * 100 : Math.min(n, 100));
}

/** Seconds or milliseconds since the epoch, or an ISO string, as epoch ms. */
function epochMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v) { const t = Date.parse(v); return Number.isFinite(t) ? t : undefined; }
  return undefined;
}

/** Claude Code's stream line `{"type":"rate_limit_event","rate_limit_info":{…}}` (print mode): the window
 *  it names, how much is used, and when it resets. Undefined for any other line. */
export function claudeUsageWindow(line: unknown): UsageWindow | undefined {
  const l = line as { type?: unknown; rate_limit_info?: Record<string, unknown> } | null;
  if (!l || l.type !== 'rate_limit_event' || !l.rate_limit_info || typeof l.rate_limit_info !== 'object') return undefined;
  const r = l.rate_limit_info;
  const kind = typeof r.rateLimitType === 'string' ? r.rateLimitType : 'plan';
  const used = percent(r.utilization);
  const resets = epochMs(r.resetsAt);
  return { name: WINDOW_NAMES[kind] ?? kind.replace(/_/g, ' '), ...(used !== undefined ? { usedPct: used } : {}), ...(resets !== undefined ? { resetsAt: resets } : {}), ...(typeof r.status === 'string' ? { status: r.status } : {}) };
}

/** Codex's `account/rateLimits/updated` notification (app-server): its primary and secondary windows. */
export function codexUsage(params: unknown, now = Date.now()): PlanUsage | undefined {
  const rl = (params as { rateLimits?: Record<string, unknown> } | null)?.rateLimits;
  if (!rl || typeof rl !== 'object') return undefined;
  const windows: UsageWindow[] = [];
  for (const k of ['primary', 'secondary']) {
    const w = rl[k] as Record<string, unknown> | null | undefined;
    if (!w || typeof w !== 'object') continue;
    const mins = typeof w.windowDurationMins === 'number' ? w.windowDurationMins : undefined;
    const name = mins === undefined ? k : mins % 1440 === 0 ? `${mins / 1440}-day` : mins % 60 === 0 ? `${mins / 60}-hour` : `${mins}-minute`;
    // Codex's RateLimitWindow.usedPercent is a percent (0-100), never a fraction: 0.5 is half a percent.
    const raw = w.usedPercent ?? w.used_percent;
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
    const used = Number.isFinite(n) && n >= 0 ? Math.round(Math.min(n, 100)) : undefined;
    const resets = epochMs(w.resetsAt ?? w.resets_at);
    windows.push({ name, ...(used !== undefined ? { usedPct: used } : {}), ...(resets !== undefined ? { resetsAt: resets } : {}) });
  }
  return windows.length ? { at: now, windows } : undefined;
}

/** A window joins what is known: the same name replaces its older reading. */
export function withWindow(u: PlanUsage | undefined, w: UsageWindow, now = Date.now()): PlanUsage {
  return { at: now, windows: [...(u?.windows ?? []).filter((x) => x.name !== w.name), w] };
}

/** The reset of a window the CLI marked as refused (status `rejected`), if one is. */
export function rejectedReset(u: PlanUsage | undefined, now = Date.now()): number | undefined {
  const r = u?.windows.filter((w) => w.status === 'rejected' && w.resetsAt !== undefined && w.resetsAt > now).map((w) => w.resetsAt!);
  return r?.length ? Math.max(...r) : undefined;
}

/** The /status line for a plan's usage: "Plan usage (as of 14:02): 5-hour 62%, resets 17:00 · 7-day 30%". */
export function usageLine(u: PlanUsage, now = Date.now()): string {
  const parts = u.windows.map((w) => [w.name, w.usedPct !== undefined ? `${w.usedPct}%` : w.status === 'rejected' ? 'limit reached' : undefined, w.resetsAt !== undefined && w.resetsAt > now ? `resets ${clockAt(w.resetsAt, now)}` : undefined].filter(Boolean).join(' ').replace(/ (resets)/, ', $1'));
  return `Plan usage (as the CLI last said, ${clockAt(u.at, now)}): ${parts.join(' · ')}`;
}
