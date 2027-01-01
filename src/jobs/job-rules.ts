import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { effectiveProfile, permissionPolicy, type Config, type Profile, type Route } from '../instance/config/schema.js';
import { codexSandboxed } from '../brain/codex-config.js';
import { decide, parseRule, type Level, type ToolRequest } from '../core/permission-rules.js';
import { isOwner } from '../core/router/gate.js';
import { matchRoute } from '../core/router/match.js';
import { listedOwner } from '../core/turn-origin.js';
import { isGroupChat, parseSessionKey } from '../core/types.js';
import { placeRule, profilePermissions } from '../capabilities/compile.js';
import type { Job } from './jobs.js';

/**
 * What a job may be: its schedule read (cron and intervals, as launchd takes them), and the limits a
 * job written by a profile's own agent is held to (`angelia jobs add|edit|rm`, ADR 0016). Nothing here
 * reads the job file or touches launchd: jobs.ts runs jobs, jobs-edit.ts writes them.
 */

export type Cal = Partial<Record<'Minute' | 'Hour' | 'Day' | 'Month' | 'Weekday', number>>;
const FIELDS: { key: keyof Cal; min: number; max: number }[] = [
  { key: 'Minute', min: 0, max: 59 }, { key: 'Hour', min: 0, max: 23 }, { key: 'Day', min: 1, max: 31 },
  { key: 'Month', min: 1, max: 12 }, { key: 'Weekday', min: 0, max: 7 },
];
const DAYS: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MAX_ENTRIES = 300;

function field(text: string, f: typeof FIELDS[number]): number[] | null {
  if (text === '*') return null;
  const out = new Set<number>();
  for (const part of text.toLowerCase().split(',')) {
    const m = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`schedule: cannot read "${part}"`);
    const num = (s: string) => {
      const v = f.key === 'Weekday' && s in DAYS ? DAYS[s] : Number(s);
      if (!Number.isInteger(v) || v < f.min || v > f.max) throw new Error(`schedule: ${s} is outside ${f.key.toLowerCase()} ${f.min}-${f.max}`);
      return v;
    };
    const [lo, hi] = m[1] === '*' ? [f.min, f.max] : m[1].includes('-') ? m[1].split('-').map(num) : [num(m[1]), m[2] ? f.max : num(m[1])];
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1 || lo > hi) throw new Error(`schedule: bad range "${part}"`);
    for (let v = lo; v <= hi; v += step) out.add(f.key === 'Weekday' && v === 7 ? 0 : v);
  }
  return [...out].sort((a, b) => a - b);
}

/** A five-field cron expression's values per field (minute, hour, day, month, weekday 0-6), null for
 *  every. Names (`mon-fri`), lists, ranges and steps; the one reader for launchd and systemd. */
export function cronFields(expr: string): (number[] | null)[] {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`schedule: five fields (minute hour day month weekday), got "${expr}"`);
  const out = FIELDS.map((f, i) => field(parts[i], f));
  // Vixie cron: a day or weekday field that starts with * counts as unrestricted when the two are
  // combined, so a step like */2 with a weekday runs only on days that match both (AND), while two
  // plain fields run on either (OR). A * field that covers every value is simply "every". launchd's
  // calendar and systemd's OnCalendar pairs can only OR, so an AND of two real restrictions is refused.
  const full = (i: number) => out[i]!.length === (i === 4 ? 7 : FIELDS[i].max - FIELDS[i].min + 1);
  for (const i of [2, 4]) if (out[i] && parts[i].startsWith('*') && full(i)) out[i] = null;
  if (out[2] && out[4] && (parts[2].startsWith('*') || parts[4].startsWith('*'))) {
    throw new Error(`schedule: "${expr}" runs in cron only on days that match both the day of the month and the weekday; that cannot be a timer here. Give one of the two as *`);
  }
  return out;
}

/** A five-field cron expression as launchd calendar entries: one dict per combination of the
 *  restricted fields, a missing key meaning "every". */
export function cronCalendar(expr: string): Cal[] {
  let out: Cal[] = [{}];
  cronFields(expr).forEach((vals, i) => {
    const f = FIELDS[i];
    if (!vals) return;
    out = out.flatMap((c) => vals.map((v) => ({ ...c, [f.key]: v })));
    if (out.length > MAX_ENTRIES) throw new Error(`schedule: "${expr}" makes more than ${MAX_ENTRIES} timer entries; use every: instead`);
  });
  return out;
}

export function everySeconds(every: string): number {
  const n = Number(every.slice(0, -1));
  return n * ({ m: 60, h: 3600, d: 86400 } as const)[every.slice(-1) as 'm' | 'h' | 'd'];
}

/** A one-time job's date and time as written: "YYYY-MM-DD HH:MM", local time. Read as it stands, not
 *  trimmed: the file keeps the text as given, and the timer's --once carries that same text. */
export function atParts(at: string): { Year: number; Month: number; Day: number; Hour: number; Minute: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(at);
  if (!m) throw new Error(`at: "${at}" is not YYYY-MM-DD HH:MM`);
  const [Year, Month, Day, Hour, Minute] = m.slice(1).map(Number);
  // Feb 30 or 24:00 is no date on any clock; checked in UTC, which has no clock changes.
  const u = new Date(Date.UTC(Year, Month - 1, Day, Hour, Minute));
  if (u.getUTCFullYear() !== Year || u.getUTCMonth() !== Month - 1 || u.getUTCDate() !== Day || u.getUTCHours() !== Hour || u.getUTCMinutes() !== Minute) throw new Error(`at: "${at}" is not a real date and time`);
  return { Year, Month, Day, Hour, Minute };
}

/** A one-time job's moment, in local time: "YYYY-MM-DD HH:MM". */
export function atDate(at: string): Date {
  const { Year, Month, Day, Hour, Minute } = atParts(at);
  const date = new Date(Year, Month - 1, Day, Hour, Minute);
  if (date.getFullYear() !== Year || date.getMonth() !== Month - 1 || date.getDate() !== Day || date.getHours() !== Hour || date.getMinutes() !== Minute) {
    throw new Error(`at: "${at}" falls in a clock change in ${Intl.DateTimeFormat().resolvedOptions().timeZone}, the time zone used here, so that local time does not happen; pick another`);
  }
  return date;
}

/** Is the profile's agent held by an OS sandbox? Then so is its `run:` job: the script it runs sits
 *  in a folder that agent may write, and a timer outside the sandbox would run whatever it wrote. */
export function jobSandboxed(p: Profile): boolean {
  return p.backend === 'claude-code' ? !!p.sandbox : p.backend === 'codex' ? codexSandboxed(p) : p.backend === 'pi' || p.backend === 'agy' ? p.sandbox !== false : false;
}

/** Is any chat of the profile held by an OS sandbox? Then every `run:` job of the profile is (ADR 0019,
 *  point 7): the scripts sit in the one profile folder, so a job aimed at an unsandboxed sibling chat
 *  (a grok route) must not run outside the sandbox what a sandboxed agent there could write. */
export function profileJobSandboxed(cfg: Config, profile: string): boolean {
  const p = cfg.profiles[profile];
  if (!p) return false;
  if (jobSandboxed(p)) return true;
  return cfg.routes.some((r) => r.profile === profile && jobSandboxed(effectiveProfile(p, r)));
}

// ---- runs per day -----------------------------------------------------------------------------

/** The most times a job can start in one calendar day. An interval: a day's length over it, rounded
 *  up (every 7h starts 4 times on some days). A cron schedule: the minutes it fires on its busiest day,
 *  counted on every date of a 28-year calendar (the cycle of weekdays and leap years). A day-of-month
 *  and a weekday given together count as either one matching, as cron reads them: never fewer runs
 *  than launchd makes. A one-time (at:) job: 0 here, as it starts once in all, not each day; the
 *  daily caps count it on its own date (agentJobProblem). */
export function runsPerDay(j: Pick<Job, 'every' | 'schedule'>): number {
  if (j.every) return Math.ceil(86_400 / everySeconds(j.every));
  if (!j.schedule) return 0;
  // Entries that share a date part fire on the same days: their minutes are pooled once.
  const byDate = new Map<string, { month?: number; day?: number; weekday?: number; minutes: Set<number> }>();
  for (const c of cronCalendar(j.schedule)) {
    const k = `${c.Month ?? '*'}/${c.Day ?? '*'}/${c.Weekday ?? '*'}`;
    let g = byDate.get(k);
    if (!g) byDate.set(k, g = { month: c.Month, day: c.Day, weekday: c.Weekday, minutes: new Set() });
    for (const h of c.Hour === undefined ? HOURS : [c.Hour]) for (const m of c.Minute === undefined ? MINUTES : [c.Minute]) g.minutes.add(h * 60 + m);
  }
  const groups = [...byDate.values()];
  const seen = new Set<string>();
  let most = 0;
  for (let t = Date.UTC(2028, 0, 1); t < Date.UTC(2056, 0, 1); t += 86_400_000) {
    const d = new Date(t);
    const month = d.getUTCMonth() + 1, day = d.getUTCDate(), weekday = d.getUTCDay();
    const k = `${month}/${day}/${weekday}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const hits = groups.filter((g) => (g.month === undefined || g.month === month)
      && (g.day !== undefined && g.weekday !== undefined ? g.day === day || g.weekday === weekday : (g.day === undefined || g.day === day) && (g.weekday === undefined || g.weekday === weekday)));
    const full = hits.find((g) => g.minutes.size === 1440);
    const n = full ? 1440 : hits.length === 1 ? hits[0].minutes.size : new Set(hits.flatMap((g) => [...g.minutes])).size;
    if (n > most) most = n;
    if (most === 1440) break;
  }
  return most;
}
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 60 }, (_, i) => i);

// ---- what a profile's own agent may schedule --------------------------------------------------

/** The limits on jobs a profile's agent writes, as the table sets them (`jobs:` on the profile). */
export interface JobLimits {
  /** May the agent add, change and remove its profile's jobs at all? */
  agentEdit: boolean;
  /** Most starts a day, by kind, of all the jobs its agent wrote together (the owner's do not count). */
  turn: number;
  send: number;
  run: number;
  /** May a run: job of an agent that is neither sandboxed nor runs every command unasked be added? */
  runUnsandboxed: boolean;
  /** Most jobs its agent wrote, enabled or not. */
  jobsMax: number;
}

/** turn: each start is a model turn the owner pays for: three a day (every 8 hours) by default.
 *  send: a fixed line, so more than hourly is noise in a chat other people read: 24.
 *  run: a script that posts only what it prints: every 5 minutes at most, 288. */
export const JOB_LIMIT_DEFAULTS = { turn_runs_per_day: 3, send_runs_per_day: 24, run_runs_per_day: 288, agent_jobs_max: 10 } as const;
/** The longest text of a turn: or send: an agent writes. */
export const JOB_TEXT_MAX = 4000;
/** The longest a run: an agent writes may run, in seconds. */
export const JOB_TIMEOUT_MAX = 3600;

export function jobLimits(p: Profile): JobLimits {
  const j = p.jobs;
  return {
    // A profile other people talk to is where an agent is most likely to be talked into a job.
    agentEdit: j?.agent_edit ?? false,
    turn: j?.turn_runs_per_day ?? JOB_LIMIT_DEFAULTS.turn_runs_per_day,
    send: j?.send_runs_per_day ?? JOB_LIMIT_DEFAULTS.send_runs_per_day,
    run: j?.run_runs_per_day ?? JOB_LIMIT_DEFAULTS.run_runs_per_day,
    runUnsandboxed: j?.run_unsandboxed ?? false,
    jobsMax: j?.agent_jobs_max ?? JOB_LIMIT_DEFAULTS.agent_jobs_max,
  };
}

/** Does a run: job of this profile's agent give it no power it does not already have? The profile's
 *  sandbox holds the job too (profileJobSandboxed: any chat of the profile sandboxed, ADR 0019 point 7),
 *  or every chat's agent already runs every command without asking (Claude Code in bypassPermissions,
 *  on the profile and on each route's own backend: a route on another CLI may ask first). Anywhere else
 *  a script the agent wrote, run by a timer, would run a command nobody approved; the owner opts in with
 *  jobs.run_unsandboxed. */
export function runNoNewPower(cfg: Config, profile: string): boolean {
  const p = cfg.profiles[profile];
  if (!p) return false;
  if (profileJobSandboxed(cfg, profile) || jobLimits(p).runUnsandboxed) return true;
  const unasked = (q: Profile) => q.backend === 'claude-code' && q.permission_mode === 'bypassPermissions';
  return unasked(p) && cfg.routes.every((r) => r.profile !== profile || unasked(effectiveProfile(p, r)));
}

/** The interpreters a run: an agent writes may start, and the flags each may take (none that runs
 *  code given on the command line, loads a module by name, or reads a startup file). */
const INTERPRETERS: Record<string, string[]> = { python3: ['-I', '-u', '-B'], node: [], bash: [], sh: [] };
/** One word of a run: an agent writes: no quote, no $, no glob, no redirection, no separator, no ~. */
const WORD = /^[A-Za-z0-9_.,:=@%+/-]+$/;
const SCRIPT = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;
const CD_SCRIPTS = 'cd scripts && ';

export interface RunShape { interpreter: string; flags: string[]; /** Relative to the profile folder: scripts/<file>. */ script: string; args: string[] }

/**
 * A run: line an agent may write: `<python3|node|bash|sh> scripts/<file> [plain args]`, or the same
 * after `cd scripts && ` with the file named from there. Single spaces between words; every word plain
 * (WORD); no `..`, no absolute path, no home. Throws with what to change.
 */
export function runShape(run: string): RunShape {
  const fromScripts = run.startsWith(CD_SCRIPTS);
  const line = fromScripts ? run.slice(CD_SCRIPTS.length) : run;
  const words = line.split(' ');
  const how = `a run: line is <python3|node|bash|sh> scripts/<file> [plain arguments], or cd scripts && <python3|node|bash|sh> <file> [plain arguments]`;
  if (words.some((w) => !w)) throw new Error(`${how}: one space between words`);
  const bad = words.find((w) => !WORD.test(w));
  if (bad !== undefined) throw new Error(`${how}: "${bad.slice(0, 40)}" holds a character a plain argument may not (quotes, $, globs, redirection, ;, &, | and ~ are not allowed)`);
  const [interpreter, ...rest] = words;
  if (!Object.hasOwn(INTERPRETERS, interpreter)) throw new Error(`${how}: it starts with ${interpreter.slice(0, 40)}`);
  const flags: string[] = [];
  while (rest[0]?.startsWith('-')) {
    if (!INTERPRETERS[interpreter].includes(rest[0])) throw new Error(`${how}: ${interpreter} may take ${INTERPRETERS[interpreter].join(' ') || 'no flags'} here, not ${rest[0]}`);
    flags.push(rest.shift()!);
  }
  const file = rest.shift();
  if (!file) throw new Error(`${how}: no script named`);
  const script = fromScripts ? `scripts/${file}` : file;
  if (!script.startsWith('scripts/') || !SCRIPT.test(script.slice('scripts/'.length))) throw new Error(`${how}: the script must be a file in the profile's scripts/ folder, not ${file.slice(0, 60)}`);
  for (const w of [script, ...rest]) {
    if (w.split('/').some((s) => s === '..' || s === '.')) throw new Error(`${how}: no . or .. in a path (${w.slice(0, 60)})`);
    if (/(^|[=:,@])\//.test(w)) throw new Error(`${how}: no absolute path (${w.slice(0, 60)})`);
  }
  return { interpreter, flags, script, args: rest };
}

/** The script of a run: line, as the disk names it: inside the profile's own scripts/ folder after
 *  every link is followed (the folder itself may not be a link out of the profile), and a file. */
export function runScript(run: string, cwd: string): string {
  const { script } = runShape(run);
  const real = (p: string, what: string) => { try { return realpathSync.native(p); } catch { throw new Error(`${what} does not exist`); } };
  const root = real(cwd, 'the profile folder');
  const dir = real(join(cwd, 'scripts'), 'the profile\'s scripts/ folder');
  if (!inside(dir, root)) throw new Error('the profile\'s scripts/ folder leads out of the profile folder');
  const file = real(join(cwd, script), script);
  if (!inside(file, dir)) throw new Error(`${script} leads out of the scripts/ folder`);
  if (!statSync(file).isFile()) throw new Error(`${script} is not a file`);
  return file;
}

const kindOf = (j: Job): 'turn' | 'send' | 'run' => (j.turn ? 'turn' : j.send ? 'send' : 'run');

/** A one-time job's local date, "YYYY-MM-DD". */
const atDay = (at: string): string => { const a = atParts(at); return `${a.Year}-${String(a.Month).padStart(2, '0')}-${String(a.Day).padStart(2, '0')}`; };
/** A one-time job whose moment is gone (done or passed): it never runs again. */
const onceGone = (j: Job, now: Date): boolean => { try { return !!j.at && atDate(j.at) <= now; } catch { return false; } };

const inside = (p: string, dir: string): boolean => { const rel = relative(dir, p); return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel); };

/** Said to an agent for a job with chat_token: true, and at a run of one marked as its agent's. */
export const CHAT_TOKEN_OWNER = 'chat_token is the owner\'s to set, and a job that has it is the owner\'s to change; ask the owner';

/**
 * Why a job may not be one its profile's agent wrote, or undefined when it may. Checked when the agent
 * writes it and again at every run (the owner may lower a limit later). The text checks are the ones
 * every line from the chat's agent gets on its way (the API, the orchestrator): this only refuses
 * early what would be refused or turned into text there. The daemon's own checks still run when the
 * job delivers, with the chat's token.
 */
export function agentJobProblem(cfg: Config, profile: string, j: Job, name: string, all: Record<string, Job>, now = new Date()): string | undefined {
  const p = cfg.profiles[profile];
  const lim = jobLimits(p);
  const kind = kindOf(j);
  // The daemon never writes the two together: someone edited the file by hand.
  if (j.chat_token) return CHAT_TOKEN_OWNER;
  // Per profile, not per job: fifty jobs of three turns each would be 150 turns a day. The other jobs
  // its agent wrote, of this kind and enabled, count; the owner's do not, nor a one-time job whose
  // moment is gone (done or passed: it never runs again).
  const others = Object.entries(all).filter(([n, o]) => n !== name && o.by === 'agent' && !onceGone(o, now));
  const mine = others.length + 1;
  if (mine > lim.jobsMax) return `profile ${profile}'s agent may keep at most ${lim.jobsMax} jobs of its own (with this one, ${mine}); remove one with angelia jobs rm, or the owner sets profiles.${profile}.jobs.agent_jobs_max in the routing table`;
  const same = others.filter(([, o]) => o.enabled && kindOf(o) === kind);
  const cap = lim[kind];
  // A one-time job counts once on its own date, beside every recurring job of its kind (else a flood of
  // one-time sends would pass the daily cap: only the hourly change count would bound it). The busiest
  // date is the one checked: the new job's own when it is one-time, else the date most of them share.
  const recurring = same.filter(([, o]) => !o.at);
  const onceTurns = same.filter(([, o]) => !!o.at);
  const byDay = new Map<string, [string, Job][]>();
  for (const e of onceTurns) byDay.set(atDay(e[1].at!), [...(byDay.get(atDay(e[1].at!)) ?? []), e]);
  const ownDay = j.enabled && j.at ? atDay(j.at) : undefined;
  const day = ownDay ?? [...byDay.entries()].sort((a, b) => b[1].length - a[1].length)[0]?.[0];
  const sameDay = day ? byDay.get(day) ?? [] : [];
  const starts = (x: Job) => (x.at ? 1 : runsPerDay(x));
  const n = (j.enabled ? starts(j) : 0) + recurring.reduce((sum, [, o]) => sum + runsPerDay(o), 0) + sameDay.length;
  if (n > cap) {
    const each = [...recurring.map(([o, x]) => `${o} ${runsPerDay(x)}`), ...sameDay.map(([o]) => `${o} once on ${day}`)].join(', ');
    const own = j.every ? `every ${j.every} starts up to ${runsPerDay(j)}` : j.at ? `at ${j.at} starts once that day` : `"${j.schedule}" starts up to ${runsPerDay(j)}`;
    return `the ${kind}: jobs profile ${profile}'s agent wrote may start at most ${cap} times a day together; ${own}${each ? `, and the others ${each}` : ''}. Remove or slow one, or the owner sets profiles.${profile}.jobs.${kind}_runs_per_day in the routing table`;
  }
  const text = j.turn ?? j.send;
  if (text !== undefined) {
    if (text.length > JOB_TEXT_MAX) return `a ${kind}: text is at most ${JOB_TEXT_MAX} characters (this one has ${text.length}); put the detail in a file the agent reads`;
    // oxlint-disable-next-line no-control-regex -- refusing control characters is the point
    if (/[\x00-\x08\x0b-\x1f\x7f\u2028\u2029]/.test(text)) return `a ${kind}: text may hold line breaks and tabs, no other control characters`;
    // A chat's agent never sends its CLI a command (the API's rule for /turn from an agent's token).
    if (j.turn && /^\s*\//.test(text)) return 'a turn: text is a message for the agent, never a CLI command; do not start it with /';
  }
  if (j.timeout_seconds > JOB_TIMEOUT_MAX) return `timeout_seconds is at most ${JOB_TIMEOUT_MAX} for a job the agent writes`;
  if (j.run) {
    if (!p.shell) return `profile ${profile} does not have shell: true, so it has no run: jobs`;
    if (!runNoNewPower(cfg, profile)) return `profile ${profile}'s agent is not sandboxed and asks before commands, and a timer would run its script without asking; the owner can allow it with profiles.${profile}.jobs.run_unsandboxed: true, or the agent can ask the owner to add the job`;
    try { runScript(j.run, p.cwd); } catch (e) { return (e as Error).message; }
  }
  return undefined;
}

// ---- who may ask, and tools (ADR 0021) --------------------------------------------------------

/** May `who` (platform:sender) ask the profile's agent to change its jobs, in chat `chat`: an owner of
 *  that chat's route (in a DM, its one person), or a sender in the profile's jobs.ask_from. */
export function mayAsk(cfg: Config, profile: string, chat: string, who: string): boolean {
  const route = jobRoute(cfg, profile, chat);
  const at = who.indexOf(':');
  if (!route || at < 1) return false;
  const platform = who.slice(0, at), sender = who.slice(at + 1);
  return ownerIn(route, chat, platform, sender) || listedOwner(cfg.profiles[profile].jobs?.ask_from, platform, sender);
}

const jobRoute = (cfg: Config, profile: string, chat: string): Route | undefined => {
  let route: Route | undefined;
  try { route = matchRoute(cfg, parseSessionKey(chat)); } catch { return undefined; }
  return route?.profile === profile ? route : undefined;
};
const ownerIn = (route: Route, chat: string, platform: string, sender: string): boolean => {
  const k = parseSessionKey(chat);
  return k.platform === platform && isOwner({ sender, isGroup: isGroupChat(k.platform, k.chat) }, route);
};

/**
 * A sample request a permission rule stands for: its literal start (`Bash(git status:*)` is the
 * command `git status`), a path placed as the profile's rules place it (`//x` absolute, `~/x` home,
 * `/x` and `x` in the profile folder), a whole MCP server as one of its tools. Enough to read a
 * declared tool against the profile's refuse, ask and approve rules (toolLevel).
 */
export function ruleToRequest(rule: string, cwd: string, home = homedir()): ToolRequest {
  const m = /^([^()\s]+)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!m || m[2] === undefined) {
    const tool = m?.[1] ?? rule, parts = tool.split('__');
    return { tool: tool.startsWith('mcp__') && (parts.length === 2 || (parts.length === 3 && parts[2] === '*')) ? `mcp__${parts[1]}__tool` : tool };
  }
  const [, tool, spec] = m;
  const lit = spec.split('*')[0].trimEnd().replace(/(.)\/+$/, '$1');
  // `Bash(git status:*)`, the older prefix form, stands for `git status`.
  if (tool === 'Bash') return { tool, input: { command: lit.replace(/:$/, '') } };
  if (tool === 'WebFetch') return { tool, input: { url: `https://${lit.replace(/^domain:/, '')}` } };
  const path = spec.startsWith('//') ? lit.slice(1) || '/' : lit === '~' || lit.startsWith('~/') ? home + lit.slice(1) : join(cwd, lit);
  return { tool, input: { file_path: path.length > 1 ? path.replace(/\/+$/, '') : path } };
}

const SEVERITY: Record<Level, number> = { approve: 0, ask: 1, refuse: 2 };

/** The level a declared tool has in the profile: its sample request's, raised to that of each refuse
 *  or ask rule of the profile it would cover (`Bash(*)` covers `Bash(rm *)`). On Claude Code the
 *  profile's own .claude/settings*.json count first: what they deny never runs, what they allow is
 *  never asked, so Angelia's gate never sees either. */
export function toolLevel(p: Profile, rule: string): Level {
  const pol = permissionPolicy(p), ctx = { cwd: p.cwd }, sample = ruleToRequest(rule, p.cwd);
  if (p.backend === 'claude-code') {
    const own = profilePermissions(p.cwd), placed = (rules: string[]) => rules.flatMap((r) => placeRule(r, p.cwd));
    const hit = (rules: string[]) => decide({ default: 'refuse', refuse: [], ask: [], approve: placed(rules) }, sample, ctx).level === 'approve';
    if (hit(own.deny)) return 'refuse';
    if (hit(own.allow)) return 'approve';
  }
  let l = decide(pol, sample, ctx).level;
  for (const lv of ['refuse', 'ask'] as const) {
    for (const r of pol[lv]) {
      if (SEVERITY[lv] > SEVERITY[l] && decide({ default: 'refuse', refuse: [], ask: [], approve: [rule] }, ruleToRequest(r, p.cwd), ctx).level === 'approve') l = lv;
    }
  }
  return l;
}

/**
 * What a job's turn may use without being asked, checked when it is written and at every run.
 * `problem`: it may not run at all (a tool the profile refuses, or for a job its agent wrote: the chat
 * it was asked in no longer routes here, or someone who asked may no longer ask). `waiting`: the tools
 * at `ask` that wait for the owner's yes (the owner's edit vouches for the job). `grants`: the tools of
 * an owner's job with `session: new`; an agent's job never has any, whoever asked. `note`: an owner's
 * job with tools: and no session: new (valid in 0.4.35; refused on add and edit now) runs without them.
 */
/** Said for an owner's job with tools: and no session: new, in `angelia jobs` and at every run. */
export const TOOLS_NEED_NEW = 'tools need session: new; running without grants';

/** A job's tools grant only in a session of its own: a job with tools: and no session: new is refused
 *  when added or edited, by the owner or its agent, so it is never silently without them. */
export const needsNewSession = (j: { tools?: string[]; session?: string }, name: string, profile: string): string | undefined =>
  j.tools?.length && j.session !== 'new' ? `its tools grant only in a session of its own: add --session new (angelia jobs edit ${name} --profile ${profile} --session new), or clear them with --no-tools` : undefined;

/** Caps that hold for a turn: job only (POST /turn takes no more); a run: job may wait longer. */
export function turnCaps(j: { turn?: string; tools?: string[]; timeout_seconds: number }): string | undefined {
  if (!j.turn) return undefined;
  if (j.timeout_seconds > 86_400) return `timeout_seconds: at most 86400 for a turn: job (it is ${j.timeout_seconds})`;
  if ((j.tools?.length ?? 0) > 50) return `tools: at most 50 rules (it has ${j.tools!.length})`;
  return undefined;
}

export function jobGrants(cfg: Config, profile: string, j: Job): { grants: string[]; waiting: string[]; problem?: string; note?: string } {
  const p = cfg.profiles[profile];
  const tools = j.tools ?? [];
  const asked = j.by === 'agent' && j.asked_in !== undefined ? { chat: j.asked_in, by: j.asked_by ?? [] } : undefined;
  if (asked) {
    if (!jobRoute(cfg, profile, asked.chat)) return { grants: [], waiting: [], problem: `it was asked for in ${asked.chat}, which no longer routes to profile ${profile}` };
    const gone = asked.by.find((w) => !mayAsk(cfg, profile, asked.chat, w));
    if (gone) return { grants: [], waiting: [], problem: `${gone}, who asked for it, may no longer ask for jobs there (an owner of that chat, or profiles.${profile}.jobs.ask_from)` };
  }
  for (const rule of tools) {
    const bad = parseRule(rule);
    if (typeof bad === 'string') return { grants: [], waiting: [], problem: `tools: ${bad}` };
    if (toolLevel(p, rule) === 'refuse') return { grants: [], waiting: [], problem: `the profile refuses ${rule}` };
  }
  // Only the owner's own edit vouches (ADR 0021). Who asked in a chat turn is no proof: a loop an
  // earlier turn left running, or text planted in the session, can make an agent's change while an
  // owner types. An agent's job gets no grants at all; tools its profile approves need none, and a
  // rule judged by one sample request may cover more than it shows (Bash(git commit:*) covers --force).
  if (j.by === 'agent') return { grants: [], waiting: tools.filter((r) => toolLevel(p, r) !== 'approve') };
  // Grants hold only in a session of the job's own: the chat's session may hold text nobody vouched for.
  if (j.session === 'new') return { grants: tools, waiting: [] };
  return { grants: [], waiting: [], ...(tools.length ? { note: TOOLS_NEED_NEW } : {}) };
}
