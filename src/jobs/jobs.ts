import { spawn } from 'node:child_process';
import { isSilent, silentNote } from '../core/deliver/silent.js';
import { createHash } from 'node:crypto';
import { accessSync, appendFileSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { KEPT_DIR } from '../core/session/kept-file.js';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { Config, Profile } from '../instance/config/schema.js';
import { sessionKey } from '../core/types.js';
import { chatLines } from '../core/lines.js';
import { profileEnv, tableSecrets } from '../core/env.js';
import { capabilityEnv } from '../capabilities/resolve.js';
import { INSTANCE_DIR } from '../instance/instance.js';
import { LAUNCH_FILES, agentDenyRules, launchCheck, profilePermissions, stateOpenPaths } from '../capabilities/compile.js';
import { SANDBOX_EXEC, sandboxProblem, sandboxProfile } from '../brain/pi-gate.js';
import { tmuxSocketPath } from '../brain/tmux.js';
import { domain, escXml, launchctl } from '../daemon/launchd.js';
import { agentJobProblem, atDate, jobGrants, turnCaps, jobLimits, atParts, cronCalendar, everySeconds, profileJobSandboxed, type Cal } from './job-rules.js';

export { atDate, cronCalendar, everySeconds, jobSandboxed, profileJobSandboxed } from './job-rules.js';
import { pidAlive } from '../daemon/pid.js';

/**
 * Scheduled jobs (design §4). A profile keeps its jobs in `angelia-jobs.yaml` in its own folder, so
 * they move with it and are version controlled. `angelia jobs install` turns each one into an
 * operating-system timer (a LaunchAgent on macOS, a systemd user timer on Linux: timers.ts) that runs `angelia jobs run <profile> <job>`.
 *
 * The daemon still contains no scheduler: it never wakes anything up. The OS does the timing, the
 * profile holds the definitions, and delivery goes through the daemon's loopback API like
 * `angelia send` and `angelia turn`.
 *
 * A timer runs the definition it was installed with. The plist carries a hash of the job, and a
 * run refuses a job that changed since: an agent that edits the file cannot change what a timer
 * does until someone installs again and sees the list. The hash cannot cover what a script loads
 * (a module next to it, a Makefile), so on a profile whose agent is sandboxed a `run:` job runs in
 * the same sandbox: whatever the agent wrote, the job can do no more than the agent could.
 */

export const JOBS_FILE = 'angelia-jobs.yaml';
export const JOB_PREFIX = 'angelia.job.';

/** A letter or _ first: a name YAML would read as a number, a boolean or null (123, true, 1e3, 0x10)
 *  would not be found again under its own text. */
export const JOB_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/;
/** And none YAML (1.2, as the yaml package reads it) takes for a boolean or null, in any case. */
const YAML_WORDS = /^(true|false|null)$/i;
export const jobNameOk = (n: string): boolean => JOB_NAME.test(n) && !YAML_WORDS.test(n);
export const JOB_NAME_RULE = 'job names: 1 to 40 letters, digits, - and _, starting with a letter or _, and not true, false or null';

export const Job = z.object({
  /** Five-field cron: minute hour day-of-month month day-of-week. Lists, ranges and steps work. */
  schedule: z.string().optional(),
  /** Or a fixed interval: 30m, 2h, 1d. */
  every: z.string().regex(/^[1-9]\d*[mhd]$/, 'every: a number above 0 and m, h or d (30m, 2h, 1d)').optional(),
  /** Or once, at a local date and time: "2026-11-12 09:00". The timer removes itself after it runs. */
  at: z.string().optional(),
  /** Where the result goes. Defaults to the profile's one routed chat. */
  chat: z.string().optional(),
  /** Exactly one of these three. */
  turn: z.string().min(1).optional(),
  send: z.string().min(1).optional(),
  run: z.string().min(1).optional(),
  /** For `run`: seconds before the command is stopped. */
  timeout_seconds: z.number().positive().default(600),
  enabled: z.boolean().default(true),
  /** `agent`: the profile's own agent wrote it (`angelia jobs add|edit`): it is held to the profile's
   *  job limits at every run, and delivers with the chat's own token. An owner's edit drops the mark. */
  by: z.literal('agent').optional(),
  /** For `turn`: permission rules its turn may use without being asked (ADR 0021). Grants only when an
   *  owner vouched for the job (no `by: agent`), and only with `session: new` (ADR 0021). At most 50
   *  and timeout_seconds at most 86400 for a turn: job, checked on add, edit and run, not on read, so a
   *  file valid in 0.4.35 still loads (turnCaps). */
  tools: z.array(z.string().min(1)).optional(),
  /** For `turn`: `new` runs it in a new session of the profile, beside the chat's own (print mode, at
   *  most timeout_seconds); its answer is posted to the chat. Default: the chat's own session. */
  session: z.literal('new').optional(),
  /** For `run`: the command gets its chat's own API token, also outside a sandbox, and so acts as that
   *  chat's agent. The owner's to set: an agent's change with it, or to a job that has it, is refused.
   *  Needs `chat` written, so the pin holds whose token it is when the routes change: checked on add,
   *  edit, install and run, not on read, so one such job does not stop the others (tokenNoChat). */
  chat_token: z.boolean().optional(),
  /** Written by the daemon on an agent's change, never by hand: the chat it was asked in and the people
   *  of that turn (platform:id). Checked again at every run (jobs.ask_from, the route's owners). */
  asked_in: z.string().optional(),
  asked_by: z.array(z.string()).optional(),
}).strict().superRefine((j, ctx) => {
  if ([j.schedule, j.every, j.at].filter(Boolean).length !== 1) ctx.addIssue({ code: 'custom', message: 'give one of schedule, every or at' });
  if ([j.turn, j.send, j.run].filter(Boolean).length !== 1) ctx.addIssue({ code: 'custom', message: 'give exactly one of turn, send or run' });
  if (j.at) { try { atDate(j.at); } catch (e) { ctx.addIssue({ code: 'custom', message: (e as Error).message }); } }
  if (j.schedule) { try { cronCalendar(j.schedule); } catch (e) { ctx.addIssue({ code: 'custom', message: (e as Error).message }); } }
  if (!j.turn && (j.tools !== undefined || j.session)) ctx.addIssue({ code: 'custom', message: 'tools and session go with a turn: job only' });
  if (!j.run && j.chat_token !== undefined) ctx.addIssue({ code: 'custom', message: 'chat_token goes with a run: job only (a turn: or send: runs no command to give it to)' });
  if ((j.asked_in === undefined) !== (j.asked_by === undefined)) ctx.addIssue({ code: 'custom', message: 'asked_in and asked_by go together' });
});
export type Job = z.infer<typeof Job>;

export const JobsFile = z.object({ jobs: z.record(z.string().refine(jobNameOk, JOB_NAME_RULE), Job).default({}) }).strict();

export interface ProfileJobs { profile: string; file: string; jobs: Record<string, Job> }

export function readJobs(cfg: Config, profile: string): ProfileJobs {
  const p = cfg.profiles[profile];
  if (!p) throw new Error(`unknown profile "${profile}"`);
  const file = join(p.cwd, JOBS_FILE);
  if (!existsSync(file)) return { profile, file, jobs: {} };
  const parsed = JobsFile.safeParse(parse(readFileSync(file, 'utf8')) ?? {});
  if (!parsed.success) throw new Error(`${file}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'file'}: ${i.message}`).join('; ')}`);
  for (const [name, j] of Object.entries(parsed.data.jobs)) {
    if (j.run && !p.shell) throw new Error(`${file}: job ${name} runs a command, and profile ${profile} does not have shell: true`);
    jobChat(cfg, profile, name, j);
  }
  return { profile, file, jobs: parsed.data.jobs };
}

/** The chat a job reports to: its own `chat`, which must be routed to this profile, or the one chat routed to it. */
export function jobChat(cfg: Config, profile: string, name: string, j: Job): string {
  const mine = cfg.routes.filter((r) => r.profile === profile).map((r) => sessionKey(r));
  if (j.chat) {
    if (!mine.includes(j.chat)) throw new Error(`job ${name}: chat ${j.chat} is not routed to profile ${profile} (routed: ${mine.join(', ') || 'none'})`);
    return j.chat;
  }
  if (mine.length !== 1) throw new Error(`job ${name}: profile ${profile} has ${mine.length} routed chats; name one with chat:`);
  return mine[0];
}

/** What a job does, in one line; a command on a sandboxed profile says it runs in the agent's sandbox,
 *  one with chat_token: true that it gets the chat's token, and one the agent wrote says so. */
export function jobWhat(j: Job, sandboxed?: boolean): string {
  const body = j.turn ? `turn "${j.turn.slice(0, 50)}"` : j.send ? `send "${j.send.slice(0, 50)}"` : `run ${j.run!.slice(0, 60)}${sandboxed ? ' (sandboxed)' : ''}${j.chat_token ? ' (with the chat\'s token)' : ''}`;
  return j.by === 'agent' ? `${body} (by its agent)` : body;
}
export const jobWhen = (j: Pick<Job, 'every' | 'schedule' | 'at'>): string => (j.every ? `every ${j.every}` : j.at ? `at ${j.at}` : `cron ${j.schedule}`);

/** `chat_token` counts only when it is on: off and not written are the same job, with the same hash. */
export function jobHash(j: Job): string {
  const { enabled: _e, chat_token, ...rest } = j;
  const what = chat_token ? { ...rest, chat_token } : rest;
  return createHash('sha256').update(JSON.stringify(what, Object.keys(what).sort())).digest('hex').slice(0, 16);
}

/**
 * The files a `run:` line names that sit in the profile's folder or its add_dirs: the places its
 * agent may write without being asked (measured on claude 2.1.280: under acceptEdits a script there
 * is written with no prompt, while .claude/ and .mcp.json always ask). A job that runs one of them
 * would run whatever the agent was talked into writing, so the pin covers their content too.
 */
export const jobScripts = (j: Job, p: Profile, home = homedir()): string[] => jobFiles(j, p, home).pinned;

/** The files a `run:` line names: `pinned`, in the profile's own folders, and `outside` them. */
function jobFiles(j: Job, p: Profile, home: string): { pinned: string[]; outside: string[] } {
  if (!j.run) return { pinned: [], outside: [] };
  const roots = [p.cwd, ...p.add_dirs].map((d) => resolve(d.startsWith('~/') ? join(home, d.slice(2)) : d));
  const pinned = new Set<string>(), outside = new Set<string>();
  const abs = (w: string, from: string) => resolve(from, w.startsWith('~/') ? join(home, w.slice(2)) : w);
  // `cd scripts && python3 card.py` is the common shape: a word is read from the last folder cd named.
  let at = p.cwd;
  const words = j.run.split(/[\s;|&<>()]+/).map((w) => w.replace(/^["']|["']$/g, ''));
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === 'cd' && words[i + 1]) { at = abs(words[++i], at); continue; }
    if (!w || w.startsWith('-') || !(w.includes('/') || /\.(sh|py|mjs|cjs|js|ts|rb|pl)$/.test(w))) continue;
    const f = abs(w, at);
    const mine = roots.some((r) => { const rel = relative(r, f); return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel); });
    try { if (statSync(f).isFile()) (mine ? pinned : outside).add(f); } catch { /* not a file here: nothing to pin */ }
  }
  return { pinned: [...pinned].sort(), outside: [...outside].sort() };
}

/** Why a job with chat_token: true and no chat written is not taken, installed or run. */
export const tokenNoChat = (j: Job): string | undefined => (j.chat_token && !j.chat ? 'chat_token: true needs the job\'s chat written too (chat: <platform:chat>), so its timer holds whose token the command gets' : undefined);

/** What the owner hears of a job with chat_token: true whose code the timer's pin does not hold: whoever
 *  can write that code runs it with the chat's token. A file this user can neither write nor replace
 *  in its folder (/usr/bin/python3) is not named. Undefined when the pin covers what the command names; what a script loads is never seen. */
export function unpinnedToken(j: Job, p: Profile, name: string, home = homedir()): string | undefined {
  if (!j.run || !j.chat_token) return undefined;
  const { pinned, outside } = jobFiles(j, p, home);
  const writable = (f: string) => { try { accessSync(f, constants.W_OK); return true; } catch { return false; } };
  const open = outside.filter((f) => writable(f) || writable(dirname(f)));
  if (pinned.length && !open.length) return undefined;
  return `job ${name} has chat_token: true, and its timer's pin does not cover ${open.length ? open.join(', ') : 'any file its command runs'}: whoever can change that code runs it with the token of ${j.chat}; keep the script in the profile's folder and name it in run:`;
}

/** What a timer is installed with and checked against: the job's definition, and the content of
 *  every script of its own it runs. A job that runs none has the definition's hash alone. */
export function jobPin(j: Job, p: Profile, home = homedir()): string {
  const scripts = jobScripts(j, p, home);
  if (!scripts.length) return jobHash(j);
  const h = createHash('sha256');
  for (const f of scripts) h.update(f).update('\0').update(readFileSync(f)).update('\0');
  return `${jobHash(j)}.${h.digest('hex').slice(0, 16)}`;
}

/** A pin (or the hash alone) was made from this definition, whatever its scripts held then. */
export const pinOfJob = (pin: string | undefined, j: Job): boolean => pin?.split('.')[0] === jobHash(j);

// ---- one-time jobs ----------------------------------------------------------------------------

/** How early a timer may fire and still run: the clock may be a little off from launchd's. */
export const AT_EARLY_MS = 60_000;
/** How late a one-time job's timer still runs it. launchd makes up a time missed in sleep at the
 *  wake, so a night asleep still delivers; a weekend with the lid shut is a reminder whose moment is
 *  gone. A time missed while the Mac was off or logged out is not made up: the timer would fire a
 *  year later, and is refused then. */
export const AT_GRACE_MS = 12 * 3600_000;

/** A one-time job whose moment has passed: its timer has fired (or will on wake) and is not installed again. */
export const jobPast = (j: Job, now = new Date()): boolean => !!j.at && atDate(j.at) <= now;

/** A timer that fired before its job's date (launchd has no year, so a date over a year out fires
 *  a year early): refused, and its timer kept for the real date. */
export class JobEarly extends Error {}
/** A one-time job whose timer fired more than AT_GRACE_MS after its moment: refused. */
export class JobMissed extends Error {}

/** What `runJob` returns for a job that ran (a command that failed included), as jobs.log keeps it. */
export const JOB_RAN = /^(sent to |turn queued in |ran, |failed )/;

/** A one-time job after its moment: `done` when it ran for that date (its record, or failing that a
 *  run in jobs.log since then), else `passed`. Nothing for any other job. */
export function onceState(j: Job, runs: { at: string; result: string }[], now = new Date(), ran?: { at?: unknown }): 'done' | 'passed' | undefined {
  if (!j.enabled || !jobPast(j, now)) return undefined;
  if (typeof ran?.at === 'string' && sameMoment(ran.at, j.at!)) return 'done';
  const from = atDate(j.at!).getTime() - AT_EARLY_MS;
  return runs.some((r) => Date.parse(r.at) >= from && JOB_RAN.test(r.result)) ? 'done' : 'passed';
}

/** Two at: strings name the same moment ("2026-11-10 09:00" and "2026-11-10T09:00"). */
function sameMoment(a: string, b: string): boolean {
  try { return atDate(a).getTime() === atDate(b).getTime(); } catch { return a === b; }
}

const ONCE_FILE = 'jobs-once.jsonl';

/** The one-time jobs that ran, by `profile/job`: the date each ran for, and when. jobs.log is read
 *  from its end only, so a run there drops out of sight as the log grows; this keeps it. One JSON
 *  line per run, appended; a later line for the same job wins. */
export function onceRan(stateDir: string): Record<string, { at?: unknown; ran?: unknown }> {
  const out: Record<string, { at?: unknown; ran?: unknown }> = {};
  let text = '';
  try { text = readFileSync(join(stateDir, ONCE_FILE), 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    try {
      const v: unknown = JSON.parse(line);
      if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { key?: unknown }).key === 'string') {
        const { key, at, ran } = v as { key: string; at?: unknown; ran?: unknown };
        out[key] = { at, ran };
      }
    } catch { /* a torn or foreign line */ }
  }
  return out;
}

/** Notes that a one-time job ran for its date. One short line appended with O_APPEND, so two jobs
 *  finishing at once cannot lose each other's line (a read-modify-write file could). */
export function recordOnce(stateDir: string, key: string, at: string, now = new Date()): void {
  try {
    appendFileSync(join(stateDir, ONCE_FILE), `${JSON.stringify({ key, at, ran: now.toISOString() })}\n`, { mode: 0o600 });
  } catch { /* jobs.log still has the run */ }
}

// ---- plists -----------------------------------------------------------------------------------

/** launchd labels stay ASCII; a profile name that is not (a Hebrew one, say) gets a short hash so two never collide. */
export function jobLabel(profile: string, job: string): string {
  const safe = profile.replace(/[^A-Za-z0-9_-]/g, '_');
  const id = safe === profile ? safe : `${safe.replace(/_+/g, '_')}${createHash('sha256').update(profile).digest('hex').slice(0, 8)}`;
  return `${JOB_PREFIX}${id}.${job}`;
}
export const jobPlistPath = (label: string, home = homedir()): string => join(home, 'Library', 'LaunchAgents', `${label}.plist`);

export interface JobTimerInput { label: string; node: string; entry: string; profile: string; job: string; hash: string; config: string; stateDir: string; path: string; home: string; cwd: string; j: Job }

export function buildJobPlist(i: JobTimerInput): string {
  const env: Record<string, string> = { PATH: i.path, HOME: i.home, ANGELIA_STATE_DIR: i.stateDir, ANGELIA_CONFIG: i.config };
  // launchd calendars have no year: an `at` timer would fire every year, so it removes itself after its
  // run. Its date goes in its arguments (--once), so it knows that even when the file has changed.
  const at = i.j.at ? atParts(i.j.at) : undefined;
  const cal: Cal[] = at ? [{ Month: at.Month, Day: at.Day, Hour: at.Hour, Minute: at.Minute }] : i.j.schedule ? cronCalendar(i.j.schedule) : [];
  const when = i.j.every
    ? `  <key>StartInterval</key><integer>${everySeconds(i.j.every)}</integer>`
    : `  <key>StartCalendarInterval</key>\n  <array>\n${cal.map((c) => `    <dict>${Object.entries(c).map(([k, v]) => `<key>${k}</key><integer>${v}</integer>`).join('')}</dict>`).join('\n')}\n  </array>`;
  const out = join(i.stateDir, 'jobs.out');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by angelia jobs install from ${escXml(join(i.cwd, JOBS_FILE))}. Change the file and install again, not this. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${escXml(i.label)}</string>
  <key>ProgramArguments</key>
  <array>
${[i.node, i.entry, 'jobs', 'run', i.profile, i.job, '--hash', i.hash, ...(i.j.at ? ['--once', i.j.at] : [])].map((a) => `    <string>${escXml(a)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key><string>${escXml(i.cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${k}</key><string>${escXml(v)}</string>`).join('\n')}
  </dict>
${when}
  <key>StandardOutPath</key><string>${escXml(out)}</string>
  <key>StandardErrorPath</key><string>${escXml(out)}</string>
</dict>
</plist>
`;
}

const stripPath = (plist: string): string => plist
  .replace(/<key>PATH<\/key><string>[^<]*<\/string>/, '')
  .replace(/(<key>ProgramArguments<\/key>\s*<array>\s*)<string>[^<]*<\/string>\s*<string>[^<]*<\/string>/, '$1');
/** Two job plists do the same thing: equal apart from what is read off the installer's shell (the
 *  PATH, and which node and angelia paths it resolves to). */
export function sameJob(a: string, b: string): boolean { return stripPath(a) === stripPath(b); }

const plistState = (plist: string): string | undefined => /<key>ANGELIA_STATE_DIR<\/key><string>([^<]*)<\/string>/.exec(plist)?.[1].replace(/&amp;/g, '&');

/** Job plists on disk that belong to this instance, by label. Another instance's are never touched. */
export function installedJobs(stateDir: string, home = homedir()): Map<string, string> {
  const dir = join(home, 'Library', 'LaunchAgents');
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    if (!f.startsWith(JOB_PREFIX) || !f.endsWith('.plist')) continue;
    const text = readFileSync(join(dir, f), 'utf8');
    if (plistState(text) === resolve(stateDir)) out.set(f.slice(0, -'.plist'.length), text);
  }
  return out;
}

// ---- running ----------------------------------------------------------------------------------

/** `asChat`: the text came from code the agent could have written (a `run:` job's output), so it is
 *  sent with the chat's own token and held to the profile's rules, never with the owner's. */
/** `source`: who posted, for the chat's agent at its next turn: `job <name>` for every line a job sends. */
/** `turn`: a job's turn, always with the owner's token: its grants, its own session, and whether its
 *  agent wrote it (then the prompt is labelled as the agent's, as with the chat's own token). */
export interface Deliver { (kind: 'send' | 'turn', key: string, text: string, asChat?: boolean, source?: string, turn?: JobTurn): Promise<void> }
export interface JobTurn { grants: string[]; session?: 'new'; byAgent: boolean; timeoutSeconds: number }

/** The sandbox a profile's job runs in: the deny rules its agent is held to, writes only in the folders
 *  its agent writes (its own, add_dirs, the extra folders compile gave it) and temp, Angelia's tmux
 *  server closed, and no program started outside the sandbox on its behalf (`open`, Apple Events).
 *  Throws when the sandbox cannot be used here. */
export function jobSandbox(cfg: Config, profile: string, stateDir?: string, home = homedir()): string {
  if (process.platform !== 'darwin') throw new Error(`profile ${profile} is sandboxed, and a job's sandbox is macOS only for now; its run: jobs do not run here`);
  // The job stands on the same rules as its agent: a profile whose agent would not be started (never
  // compiled, a deny rule gone, the sandbox switched off) does not run its jobs either.
  const refused = launchCheck(cfg, profile, stateDir, home);
  if (refused.length) throw new Error(`profile ${profile}'s agent would not be started (${refused.join('; ')}), so its run: jobs do not run either; angelia compile ${profile} --write`);
  const p = cfg.profiles[profile];
  const abs = (d: string) => resolve(p.cwd, d.startsWith('~/') ? join(home, d.slice(2)) : d);
  const dirs = [...new Set([p.cwd, ...p.add_dirs, ...profilePermissions(p.cwd).dirs].map(abs))];
  const rules = agentDenyRules(cfg, profile, stateDir, home);
  // The files that decide the next launch and the job's own folders, closed to the job itself.
  const launch = LAUNCH_FILES.map((f) => `Edit(/${join(p.cwd, f)})`);
  // Every rule here is absolute already: the compile's own (pathRule), the floor, and the owner's,
  // placed once as Claude Code reads them (agentDenyRules, placeRule). Placing them again here read an
  // absolute `/cwd/x` as `cwd/x` inside the folder and closed nothing (review 2).
  const deny = [...rules, ...launch];
  // The state folder closed but for what this profile reaches (stateClosedRules), new files included.
  const state = resolve(stateDir ?? INSTANCE_DIR);
  const sb = sandboxProfile(deny, home, { writable: dirs, sockets: [tmuxSocketPath()], noLaunch: true, closed: { dir: state, open: [...stateOpenPaths(cfg, profile, state, home), ...dirs] } });
  const problem = sandboxProblem(sb);
  if (problem) throw new Error(`the sandbox for profile ${profile}'s jobs does not work here: ${problem}`);
  return sb;
}

/** One run of a job: what the timer calls, and `angelia jobs run` by hand. Returns a log line.
 *  `chatToken`: the job's chat token, put in the command's environment so a script can `angelia send`
 *  to its own chat (inside the sandbox the owner's token file is closed). */
/** `quietFailure`: a failed command is not said in the chat (its job failed before, and that was said: jobFailing). */
export async function runJob(cfg: Config, profile: string, name: string, deliver: Deliver, opts: { hash?: string; env?: NodeJS.ProcessEnv; secrets?: Record<string, string>; stateDir?: string; chatToken?: (key: string) => string; now?: Date; quietFailure?: boolean } = {}): Promise<string> {
  const { jobs } = readJobs(cfg, profile);
  const j = jobs[name];
  if (!j) throw new Error(`profile ${profile} has no job "${name}"`);
  // A timer installed before scripts were pinned carries the definition's hash alone: it still runs, and
  // the next install pins its scripts too. One installed since carries the pin, and a changed script
  // fails it. A job its agent wrote, or one with chat_token, was always installed with the pin, so only
  // the pin passes.
  const noChat = tokenNoChat(j);
  if (noChat) throw new Error(`job ${name} does not run: ${noChat}; or take the field out: angelia jobs edit ${name} --profile ${profile} --no-chat-token`);
  const pin = jobPin(j, cfg.profiles[profile]);
  if (opts.hash && opts.hash !== pin && (j.by === 'agent' || j.chat_token || opts.hash !== jobHash(j))) {
    // The hash does not tell which field changed, so the token is named and never called new.
    const token = j.chat_token && j.by !== 'agent' ? `: ${pinOfJob(opts.hash, j) ? 'its script changed' : 'its definition in the file is another one'}, and once installed it runs with the token of ${j.chat} (chat_token: true)` : '';
    throw new Error(`job ${profile}/${name}, or a script it runs, changed since it was installed${token}; if that change was yours, run angelia jobs install ${profile}`);
  }
  if (j.at) {
    const late = (opts.now ?? new Date()).getTime() - atDate(j.at).getTime();
    if (late < -AT_EARLY_MS) throw new JobEarly(`job ${profile}/${name} is due at ${j.at}, not before`);
    // Only a timer is held to the grace: a run by hand is the owner asking for it now.
    if (opts.hash && late > AT_GRACE_MS) throw new JobMissed(`job ${profile}/${name} was due at ${j.at}; its timer fired more than ${AT_GRACE_MS / 3600_000} h after that (the machine was asleep, off or logged out then), so it does not run`);
  }
  // The table's limits hold at every run, not only when the agent wrote the job: the owner may have
  // lowered one, or taken the profile's run: jobs away, since.
  const mine = j.by === 'agent';
  // The daemon never writes the two together: someone edited the file by hand.
  if (mine && j.chat_token) throw new Error(`job ${name} does not run: the file has chat_token: true on a job marked by: agent; the owner takes the field out, or runs angelia jobs edit ${name} --profile ${profile} --chat-token`);
  if (mine) {
    // The owner switched agent jobs off (or the profile now keeps the instance): what the agent wrote stops.
    const p = cfg.profiles[profile];
    if (!jobLimits(p).agentEdit || p.shared_write) throw new Error(`job ${name} was written by the profile's agent, and profile ${profile}'s agent jobs are off now (jobs.agent_edit${p.shared_write ? ', shared_write' : ''}); the owner removes the job or turns them back on`);
    const problem = agentJobProblem(cfg, profile, j, name, jobs, opts.now);
    if (problem) throw new Error(`job ${name} was written by the profile's agent and is past what the table allows now: ${problem}`);
  }
  // Who asked (an agent's job) and its tools, as the table and the routes are now (ADR 0021).
  const g = jobGrants(cfg, profile, j);
  if (g.problem) throw new Error(`job ${name} does not run: ${g.problem}`);
  const cap = turnCaps(j);
  if (cap) throw new Error(`job ${name} does not run: ${cap}`);
  if (g.waiting.length) throw new Error(`job ${name} waits for the owner's yes to its tools ${g.waiting.join(', ')}; the owner turns it on with angelia jobs edit ${name} --profile ${profile} --enable`);
  const chat = jobChat(cfg, profile, name, j);
  const source = `job ${name}`;
  // A job the agent wrote says what the agent wrote: with the chat's own token, as the agent's own
  // angelia send and turn would (MEDIA: lines held to the profile's rules, a turn never a CLI command,
  // and labelled as the agent's, not as the owner's scheduled prompt).
  if (j.send) { await deliver('send', chat, j.send, mine || undefined, source); return `sent to ${chat}`; }
  if (j.turn) {
    await deliver('turn', chat, j.turn, undefined, source, { grants: g.grants, ...(j.session ? { session: j.session } : {}), byAgent: mine, timeoutSeconds: j.timeout_seconds });
    return `turn queued in ${chat}${j.session ? ' (a session of its own)' : ''}${g.note ? `; ${g.note}` : ''}`;
  }
  // What the profile's agent gets: no bot token, no billing variable, and only its own secrets.
  const env = profileEnv(opts.env ?? process.env, opts.secrets ?? {}, tableSecrets(cfg), capabilityEnv(cfg, profile)).env;
  const sandbox = profileJobSandboxed(cfg, profile) ? jobSandbox(cfg, profile, opts.stateDir) : undefined;
  // Inside the sandbox the owner's token file is closed: the chat's own token lets a script reach its
  // chat. Outside, a script keeps the owner's file, as it always had; one the agent wrote is handed
  // the chat's token too, so its own angelia send speaks as the agent and not as the owner. So is one
  // whose owner asked for it (chat_token: true): these two variables, and nothing else changes for it.
  if ((sandbox || mine || j.chat_token) && opts.chatToken) Object.assign(env, { ANGELIA_API_TOKEN: opts.chatToken(chat), ANGELIA_SESSION_KEY: chat });
  const r = await runCommand(j.run!, cfg.profiles[profile].cwd, j.timeout_seconds * 1000, env, sandbox);
  // A script that prints its environment (env, set -x, a crash) would post the token it was given. The
  // exact text only: one it encodes or splits goes through.
  const given = env.ANGELIA_API_TOKEN;
  if (given) { r.out = r.out.replaceAll(given, '[chat token]'); r.err = r.err.replaceAll(given, '[chat token]'); }
  if (r.code !== 0) {
    const why = r.timedOut ? `stopped after ${j.timeout_seconds} s` : `exit ${r.code}`;
    const last = r.err.trim().split('\n').pop()?.slice(0, 300) ?? '';
    if (!opts.quietFailure) await deliver('send', chat, chatLines(cfg, chat).runFailed(name, r.timedOut ? { seconds: j.timeout_seconds } : { code: r.code }, last), true, source);
    return `failed ${why}`;
  }
  const text = r.out.trim();
  if (!text || isSilent(text)) return `ran, nothing to send${text ? silentNote(text) : ''}`;
  await deliver('send', chat, text, true, source);
  return `ran, sent ${text.length} chars to ${chat}`;
}

function runCommand(cmd: string, cwd: string, ms: number, env: NodeJS.ProcessEnv, sandbox?: string): Promise<{ code: number; out: string; err: string; timedOut: boolean }> {
  return new Promise((done) => {
    // ANGELIA_SANDBOX tells Angelia's own CLI, run inside, that an unreadable state folder is the sandbox.
    const [bin, args] = sandbox ? [SANDBOX_EXEC, ['-p', sandbox, '/bin/sh', '-c', cmd]] : ['/bin/sh', ['-c', cmd]];
    const child = spawn(bin, args, { cwd, env: { ...env, ANGELIA_JOB: '1', ...(sandbox ? { ANGELIA_SANDBOX: 'job' } : {}) }, detached: true });
    let out = '', err = '', timedOut = false;
    // Decoded as text by the stream, so a character split across two chunks is not broken in half.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { if (out.length < 60_000) out += d; });
    child.stderr.on('data', (d: string) => { if (err.length < 20_000) err += d; });
    const group = (sig: NodeJS.Signals) => { try { process.kill(-child.pid!, sig); } catch {} };
    // SIGTERM first, so a job can clean up; a job that ignores it gets SIGKILL after a grace, or a
    // hung job would hold angelia jobs run, and its timer, forever.
    let kill: NodeJS.Timeout | undefined;
    const t = setTimeout(() => { timedOut = true; group('SIGTERM'); kill = setTimeout(() => group('SIGKILL'), Math.min(5000, Math.max(500, ms))); }, ms);
    const end = () => { clearTimeout(t); clearTimeout(kill); };
    child.on('error', (e) => { end(); done({ code: 127, out, err: String(e), timedOut }); });
    child.on('close', (code) => { end(); done({ code: code ?? 1, out, err, timedOut }); });
  });
}

// ---- one run at a time, one failure notice ----------------------------------------------------

/** How long past a job's own timeout a lock still counts: a run is stopped at its timeout, and a
 *  one-time job waits a few minutes more for a daemon that is down. Older, the lock is a leftover
 *  (a crash, a pid used again by something else). */
const LOCK_SLACK_MS = 5 * 60_000;
/** Under kept/, which every profile is denied (STATE_PRIVATE): no agent can plant a link there. */
const RUNNING_DIR = join(KEPT_DIR, 'jobs-running');
const FAILING_DIR = join(KEPT_DIR, 'jobs-failing');

/** A small file's text, never through a link; undefined when it is not there or not a plain file. */
function readPlain(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) return undefined;
    const buf = Buffer.alloc(256);
    return buf.subarray(0, readSync(fd, buf, 0, 256, 0)).toString('utf8');
  } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
}

/** The lock of one job's run: `<state>/kept/jobs-running/<label>.lock`, holding the pid. Taken with
 *  O_EXCL (which never follows a link), so two runs that start together cannot both have it. Returns
 *  release(), or the pid of the run that holds it, or `none` when no lock can be had here (the run
 *  goes on without one: a lock that cannot be written must not stop every job). A lock whose pid is
 *  gone, or older than the job can run, is taken over: moved aside under a name of its own first, and
 *  checked there, so of two runs that both found it stale only one takes it. */
export function lockJob(stateDir: string, label: string, maxMs: number, now = Date.now()): { release: () => void } | { heldBy: number } | { none: string } {
  if (!safeLabel(label)) return { none: 'not a job name' };
  const dir = join(stateDir, RUNNING_DIR);
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { return { none: (e as Error).message }; }
  const path = join(dir, `${label}.lock`);
  for (let n = 0; n < 3; n++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
      return { release: () => { if (readPlain(path)?.trim() === String(process.pid)) { try { unlinkSync(path); } catch { /* gone already */ } } } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return { none: (e as Error).message };
    }
    const held = readPlain(path)?.trim();
    let age = Infinity;
    try { age = now - lstatSync(path).mtimeMs; } catch { continue; /* went meanwhile: try again */ }
    const pid = Number(held) || 0;
    if (pid && pidAlive(pid) && age < maxMs + LOCK_SLACK_MS) return { heldBy: pid };
    // Stale. Moved aside first: if what was moved is not the lock judged stale (another run took it over
    // between the look and the move), it goes back, unless a third already holds the name.
    const aside = `${path}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
    try { renameSync(path, aside); } catch { continue; }
    if (readPlain(aside)?.trim() !== held) { try { linkSync(aside, path); } catch { /* the name is taken: that run holds it */ } }
    try { unlinkSync(aside); } catch { /* gone */ }
  }
  return { heldBy: 0 };
}

/** A label that is one plain file name: never a path, never `..`. A job name from the command line
 *  reaches here unchecked (jobLabel), so every path made from a label is checked first. */
export const safeLabel = (label: string): boolean => /^[A-Za-z0-9_.-]+$/.test(label) && label !== '.' && label !== '..';

const failingPath = (stateDir: string, label: string): string | undefined => (safeLabel(label) ? join(stateDir, FAILING_DIR, label) : undefined);

/** When a job's failure was last said in its chat, if it has not succeeded since. */
export function jobFailing(stateDir: string, label: string): string | undefined {
  const path = failingPath(stateDir, label);
  const at = path === undefined ? undefined : readPlain(path);
  return at === undefined ? undefined : at.trim() || 'earlier';
}

/** `failing`: a failure was said in the chat (an ISO time), or the job succeeded, or its timer was
 *  installed or removed (undefined). Written aside and renamed into place, never through a link. */
export function setJobFailing(stateDir: string, label: string, failing: string | undefined): void {
  const path = failingPath(stateDir, label);
  if (path === undefined) return;
  try {
    if (failing === undefined) { unlinkSync(path); return; }
    if (readPlain(path)) return;
    const dir = join(stateDir, FAILING_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    try { unlinkSync(tmp); } catch { /* not there */ }
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, failing); } finally { closeSync(fd); }
    renameSync(tmp, path);
  } catch { /* none to remove, or not written: at worst one notice more */ }
}

/** One line in jobs.log. A line break in the text (an error quoting what a job printed) becomes a
 *  space, so the text cannot add a line of its own, such as a run that never happened. */
export function logJob(stateDir: string, line: string): void {
  try { mkdirSync(stateDir, { recursive: true }); appendFileSync(join(stateDir, 'jobs.log'), `${new Date().toISOString()} ${line.replace(/[\r\n]+/g, ' ')}\n`, { mode: 0o600 }); } catch {}
}

// ---- launchd -----------------------------------------------------------------------------------

export function loadJob(label: string, home = homedir()): void {
  launchctl(['bootout', `${domain()}/${label}`]);
  const r = launchctl(['bootstrap', domain(), jobPlistPath(label, home)]);
  if (r.code !== 0) throw new Error(`launchctl bootstrap ${label} failed: ${r.out || `exit ${r.code}`}`);
}
/** The plist goes first: a job that unloads itself is stopped by its own bootout, and must not leave
 *  a file behind for launchd to load at the next login. */
export function unloadJob(label: string, home = homedir()): void {
  try {
    if (existsSync(jobPlistPath(label, home))) unlinkSync(jobPlistPath(label, home));
  } finally {
    launchctl(['bootout', `${domain()}/${label}`]);
  }
}
export function jobLoaded(label: string): boolean {
  return launchctl(['print', `${domain()}/${label}`]).code === 0;
}

