import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '../instance/config/load.js';
import { effectiveTable } from '../instance/accepted.js';
import type { Config } from '../instance/config/schema.js';
import { STATE_DIR, envFile } from '../daemon/daemon.js';
import { configPath } from '../instance/instance.js';
import { apiCall, jobCall, ownerToken, post, textArg } from '../daemon/api/client.js';
import { sessionToken } from '../daemon/api/server.js';
import { epochsNow } from '../core/session/epochs.js';
import { sessionKey } from '../core/types.js';
import { chatLines } from '../core/lines.js';
import {
  jobChat, jobLabel, logJob,
  atDate, jobFailing, jobWhat, jobWhen, profileJobSandboxed, lockJob, safeLabel, onceRan, onceState, readJobs, recordOnce, runJob, setJobFailing, pinOfJob, jobPin, tokenNoChat, unpinnedToken, AT_EARLY_MS, AT_GRACE_MS, JobEarly, JobMissed, JOBS_FILE,
  type Deliver, type Job,
} from './jobs.js';
import { NO_TIMERS, osTimers, type JobTimers } from './timers.js';
import type { JobPatch } from './jobs-edit.js';
import { lastRuns } from './jobs-view.js';
import { jobGrants, TOOLS_NEED_NEW } from './job-rules.js';

/** What a job delivers: its own definition (`send:`, `turn:`) with the owner's token, as written in
 *  the table's folder and pinned at install; a command's output with the chat's token, so the daemon
 *  holds its MEDIA: lines to the profile's rules like anything else the agent could have written. A
 *  turn goes with the owner's token and what its run found (grants, its own session, by its agent). */
const jobDeliver = (chatToken: (key: string) => string): Deliver => async (kind, key, text, asChat, source, turn) => {
  if (turn) {
    await post('/turn', { token: ownerToken(), key, text, ...(source ? { source } : {}), job: { grants: turn.grants, ...(turn.session ? { session: turn.session } : {}), by_agent: turn.byAgent, timeout_seconds: turn.timeoutSeconds } });
    return;
  }
  if (!asChat) { await apiCall(kind, key, text, source); return; }
  await post(`/${kind}`, { token: chatToken(key), key, text, ...(source ? { source } : {}) });
};

const EDIT_USAGE = `       angelia jobs add <job> (--every <30m|2h|1d> | --schedule "<cron>" | --at "YYYY-MM-DD HH:MM") (--turn <text> | --send <text> | --run "<command>")
                        [--chat <platform:chat>] [--timeout <seconds>] [--disable] [--profile <p>]
                        [--tool <rule>]... [--no-tools] [--session new|chat]   (a turn: its tools, its own session)
                        [--chat-token | --no-chat-token]   (a run, the owner only: the chat's own token for the command)
       angelia jobs edit <job> [any of the flags above] [--enable | --disable]
       angelia jobs rm <job> [--profile <p>]
         a chat's agent changes its own profile's jobs; the owner's terminal names --profile.
         --turn and --send take - (read stdin) or @file (one word naming an existing file).`;

const USAGE = `usage: angelia jobs [profile...]            list jobs and whether their timers match
       angelia jobs install [profile...]    write and load the timers (all profiles when none named)
       angelia jobs remove <profile> [job]  unload and delete timers
       angelia jobs show <profile> <job>    one job in full, as the file has it
       angelia jobs run <profile> <job>     run one job now
${EDIT_USAGE}`;

/** The flags of add and edit, by the field of the job they set. */
const EDIT_FLAGS: Record<string, keyof JobPatch> = { '--every': 'every', '--schedule': 'schedule', '--at': 'at', '--turn': 'turn', '--send': 'send', '--run': 'run', '--chat': 'chat' };

/** `angelia jobs add|edit|rm`: through the daemon, which checks, writes, installs and tells (jobs-edit.ts). */
async function jobEdit(action: 'add' | 'edit' | 'rm', argv: string[]): Promise<void> {
  const job: JobPatch = {};
  const words: string[] = [];
  let profile: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value\n${EDIT_USAGE}`); return v; };
    if (a === '--profile') profile = value();
    else if (a === '--timeout') { const n = Number(value()); if (!(n > 0)) throw new Error('--timeout: a number of seconds'); job.timeout_seconds = n; }
    else if (a === '--enable') job.enabled = true;
    else if (a === '--tool') job.tools = [...(job.tools ?? []), value().trim()];
    else if (a === '--no-tools') job.tools = [];
    else if (a === '--session') { const v = value(); if (v !== 'new' && v !== 'chat') throw new Error('--session: new (a session of its own) or chat (the chat\'s own)'); job.session = v; }
    else if (a === '--disable') job.enabled = false;
    else if (a === '--chat-token') job.chat_token = true;
    else if (a === '--no-chat-token') job.chat_token = false;
    else if (a in EDIT_FLAGS) {
      const field = EDIT_FLAGS[a];
      let v = value();
      // As angelia send reads its text: - is stdin, @file a file only when it is one word naming a
      // file that exists; a text that starts with a mention (@name …) is the text.
      if (field === 'turn' || field === 'send') v = textArg([v]);
      (job as Record<string, string>)[field] = v.trim();
    } else if (a.startsWith('--')) throw new Error(`unknown flag ${a}\n${EDIT_USAGE}`);
    else words.push(a);
  }
  if (words.length !== 1) throw new Error(EDIT_USAGE.replace(/^ {7}/, 'usage: '));
  if (action === 'rm' && Object.keys(job).length) throw new Error('angelia jobs rm takes the job\'s name only (and --profile from a terminal)');
  const r = await jobCall({ action, name: words[0], ...(profile ? { profile } : {}), ...(action === 'rm' ? {} : { job }) });
  const done = action === 'add' ? 'added' : action === 'rm' ? 'removed' : 'changed';
  console.log(`${done} job ${String(r.job)} of profile ${String(r.profile)}${r.when ? `: ${String(r.when)} → ${String(r.chat)}, ${String(r.what)}` : ''}`);
  console.log(`timer: ${String(r.timer)}`);
  const told = (r.told as string[] | undefined) ?? [];
  console.log(`told: ${told.length ? told.join(', ') : 'nobody'}`);
  console.log(`commit: ${String(r.commit)}`);
  const warnings = (r.warnings as string[] | undefined) ?? [];
  for (const w of warnings) console.log(`warning: ${w}`);
  for (const n of (r.notes as string[] | undefined) ?? []) console.log(`note: ${n}`);
  // The change stands; what failed after it is for the caller to see and act on.
  if (warnings.length) process.exitCode = 1;
}

function tableOf(argv: string[]): { table: string; words: string[] } {
  const at = argv.indexOf('--config');
  const table = resolve(configPath(at >= 0 ? argv[at + 1] : undefined));
  const words = argv.filter((a, i) => !(at >= 0 && (i === at || i === at + 1)));
  return { table, words };
}

/** Where timers and their log live, and the time now: the real ones, or a test's. */
export interface Place { stateDir: string; home: string; now?: Date }
const here = (): Place => ({ stateDir: STATE_DIR, home: homedir() });

/** What a timer does, without what is copied from the installer's shell: comparing that would call a
 *  timer out of date merely because another shell looked at it. */
const same = (t: JobTimers | undefined, a: string | undefined, b: string | undefined): boolean => !!t && !!a && !!b && t.same(a, b);

/** `t` undefined: this machine has no timers, so none is installed and each job wants one. */
function plan(cfg: Config, table: string, profile: string, at: Place, t: JobTimers | undefined) {
  const { jobs, file } = readJobs(cfg, profile);
  const want = new Map<string, { plist: string; name: string; j: Job }>();
  // A one-time job after its moment gets no timer, and says whether it ran.
  const past = new Map<string, { name: string; j: Job; state: 'done' | 'passed' }>();
  const runs = lastRuns(at.stateDir);
  const ran = onceRan(at.stateDir);
  for (const [name, j] of Object.entries(jobs)) {
    if (!j.enabled) continue;
    const label = jobLabel(profile, name);
    const once = onceState(j, runs.get(`${profile}/${name}`) ?? [], at.now, ran[`${profile}/${name}`]);
    if (once) { past.set(label, { name, j, state: once }); continue; }
    want.set(label, { name, j, plist: t ? t.text(cfg, table, profile, name, j) : '' });
  }
  const prefix = jobLabel(profile, '');
  const have = new Map([...(t?.installed() ?? [])].filter(([l]) => l.startsWith(prefix)));
  return { file, jobs, want, have, past };
}

/** This machine's timers, or why there are none. */
const needTimers = (at: Place): JobTimers => {
  const t = osTimers(at.stateDir, at.home);
  if (!t) throw new Error(`angelia jobs installs launchd timers (macOS) or systemd user timers (Linux), and ${NO_TIMERS}.`);
  return t;
};

/** `angelia jobs install`: each profile's timers made to match its file. Returns the lines it says. */
export function installTimers(cfg: Config, table: string, profiles: string[], at: Place = here(), t: JobTimers = needTimers(at)): string[] {
  const out: string[] = [];
  let skipped = 0;
  for (const profile of profiles) {
    const { want, have, past } = plan(cfg, table, profile, at, t);
    for (const label of have.keys()) {
      if (want.has(label)) continue;
      t.drop(label);
      setJobFailing(at.stateDir, label, undefined);
      const p = past.get(label);
      out.push(p ? `removed ${label}: at ${p.j.at} has passed${p.state === 'done' ? '' : ', and it did not run (missed)'}` : `removed ${label}`);
    }
    for (const [label, w] of want) {
      const noChat = tokenNoChat(w.j);
      if (noChat) { skipped++; out.push(`not installed ${label}: ${noChat}; or take the field out: angelia jobs edit ${w.name} --profile ${profile} --no-chat-token`); continue; }
      if (same(t, have.get(label), w.plist) && t.loaded(label)) continue;
      t.put(label, w.plist);
      // A timer written anew starts with a clean slate: its next failure is said again.
      setJobFailing(at.stateDir, label, undefined);
      out.push(`installed ${label}: ${jobWhen(w.j)} → ${jobChat(cfg, profile, w.name, w.j)}, ${jobWhat(w.j, profileJobSandboxed(cfg, profile))}`);
      // What differs from the timer before, as far as its pin tells: not whether the token is new.
      if (w.j.chat_token && w.j.by !== 'agent') {
        const was = have.get(label), pin = was && t.pin(was);
        const runs = `chat token: ${profile}/${w.name} runs with the token of ${w.j.chat} and acts as its agent (chat_token: true)`;
        if (!pinOfJob(pin, w.j)) out.push(`${runs}; ${was ? 'its timer before was made from another definition' : 'it had no timer before'}; if you did not ask for the token, angelia jobs edit ${w.name} --profile ${profile} --no-chat-token`);
        else if (pin !== jobPin(w.j, cfg.profiles[profile])) out.push(`${runs}; its script changed since its timer before; if that change was not yours, read the script now`);
        const loose = unpinnedToken(w.j, cfg.profiles[profile], w.name);
        if (loose) out.push(`warning: ${loose}`);
      }
    }
  }
  out.push(skipped ? `Timers match the job files, except ${skipped} not installed.` : 'Timers match the job files.');
  return out;
}

/** An ISO time as the owner reads it: local, to the minute. */
const localTime = (iso: string): string => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('sv-SE').slice(0, 16); };

/** How long a one-time timer waits for a daemon that is down, and how often it tries. */
const DOWN_WAIT_MS = 2 * 60_000, DOWN_TRY_MS = 5000;

/** `angelia jobs run`: one run, logged, and from a timer said in the chat when it did not run. A
 *  one-time job's timer (`hash` and `once`, its date, given) is removed after it fires, whatever
 *  happened, except when it fired before that date. The date comes from the timer, not the file: a
 *  file that broke or changed since must not keep a timer that would fire again every year. */
export async function runAndReport(cfg: Config, profile: string, job: string, hash: string | undefined, d: { stateDir: string; deliver: Deliver; unload: (label: string) => void; once?: string; print?: (line: string) => void; now?: Date; secrets?: Record<string, string>; chatToken?: (key: string) => string; downWaitMs?: number }): Promise<string> {
  // Read before the run, so a file edited during it cannot turn a run that happened into a failure.
  let def: Job | undefined;
  try { def = readJobs(cfg, profile).jobs[job]; } catch { /* runJob says what is wrong */ }
  // A timer installed before --once existed still names an at: job through the file.
  const once = hash ? (d.once ?? def?.at) : undefined;
  // Last, after the log and the chat line: a timer's bootout of its own label stops this process.
  const done = () => { if (once && safeLabel(jobLabel(profile, job))) d.unload(jobLabel(profile, job)); };
  const log = (line: string) => logJob(d.stateDir, `${profile}/${job} ${line}`);
  // Where a timer's refusal is said: the job's chat, or with no job to read, the profile's one chat.
  const chat = (): string | undefined => {
    if (def) return jobChat(cfg, profile, job, def);
    const mine = cfg.routes.filter((r) => r.profile === profile).map((r) => sessionKey(r));
    return mine.length === 1 ? mine[0] : undefined;
  };
  // A one-time timer has no next time: a daemon that is down for a moment (a restart, an update) is
  // waited for, per message, so the run itself is never repeated.
  const deliver: Deliver = !once ? d.deliver : async (...args) => {
    const until = Date.now() + (d.downWaitMs ?? DOWN_WAIT_MS);
    for (;;) {
      try { return await d.deliver(...args); } catch (e) {
        if (!/the daemon is not running/.test((e as Error).message) || Date.now() >= until) throw e;
        await new Promise((r) => setTimeout(r, Math.min(DOWN_TRY_MS, Math.max(1, until - Date.now()))));
      }
    }
  };
  let late = 0;
  try { if (once) late = (d.now ?? new Date()).getTime() - atDate(once).getTime(); } catch { /* not a date: the run below says what is wrong */ }
  const label = jobLabel(profile, job);
  // Taken in the run below, after the timer's own date is checked: an early or missed fire never waits on it.
  let lock: ReturnType<typeof lockJob> = { none: 'not taken' };
  // A failure is said once: while the job fails again and again, the chat hears nothing more until a
  // run works, which is said in one line. A one-time job has no next run, so it keeps no such mark.
  const failing = once || !def ? undefined : jobFailing(d.stateDir, label);
  const source = `job ${job}`;
  let line: string;
  try {
    // The timer's own date first, before the file is checked: a year-early fire stays quiet and
    // keeps its timer even when the file changed since.
    if (late < -AT_EARLY_MS) throw new JobEarly(`job ${profile}/${job} is due at ${once}, not before`);
    if (late > AT_GRACE_MS) throw new JobMissed(`job ${profile}/${job} was due at ${once}; its timer fired more than ${AT_GRACE_MS / 3600_000} h after that, so it does not run`);
    // One run of a job at a time: a timer that fires while the last run still works (a slow command, a
    // run by hand) skips, and says so in the log only. No job by that name (or a file that does not
    // load): no lock and no mark, since the name came from the command line; runJob says what is wrong.
    lock = def ? lockJob(d.stateDir, label, def.timeout_seconds * 1000 + DOWN_WAIT_MS) : { none: 'no such job' };
    if ('none' in lock && def) log(`no lock (${lock.none}); runs without one`);
    if ('heldBy' in lock) {
      const said = `skipped: the last run still runs${lock.heldBy ? ` (pid ${lock.heldBy})` : ''}`;
      log(said);
      d.print?.(said);
      // A one-time job's timer still goes: the run that holds the lock is that job's run.
      done();
      return said;
    }
    line = await runJob(cfg, profile, job, deliver, { hash, secrets: d.secrets, stateDir: d.stateDir, chatToken: d.chatToken, now: d.now, quietFailure: !!failing });
  } catch (e) {
    if ('release' in lock) lock.release();
    const msg = (e as Error).message;
    // A year-early fire is launchd's, not news: logged, and the timer kept for the real date.
    if (hash && e instanceof JobEarly) { log(`early: ${msg}`); d.print?.(`early: ${msg}`); return `early: ${msg}`; }
    log(`${e instanceof JobMissed ? 'missed' : 'error'}: ${msg}${hash && failing ? ` (not said in the chat: failing since ${failing})` : ''}`);
    // A timer has nobody watching its output: say it in the chat, when there is one to say it to.
    if (hash && !failing) {
      // As the chat, never the owner: the message can echo text the job printed (a daemon error
      // quoting a MEDIA: path), and the owner's token would attach it past the profile's rules.
      try {
        const to = chat();
        if (to) { const L = chatLines(cfg, to); await deliver('send', to, e instanceof JobMissed ? L.runMissed(job, once ?? def?.at) : L.runNotRun(job, msg), true, source); if (!once && def) setJobFailing(d.stateDir, label, (d.now ?? new Date()).toISOString()); }
      } catch { /* the log line is all we can do; the next failure tries to say it again */ }
    }
    done();
    throw e;
  }
  if ('release' in lock) lock.release();
  if (line.startsWith('failed ')) {
    // runJob said it in the chat, unless it was failing already.
    if (failing) line = `${line} (not said in the chat: failing since ${failing})`;
    else if (!once && def) setJobFailing(d.stateDir, label, (d.now ?? new Date()).toISOString());
  } else if (failing) {
    setJobFailing(d.stateDir, label, undefined);
    try { const to = chat(); if (to) await deliver('send', to, chatLines(cfg, to).runWorksAgain(job, localTime(failing)), true, source); }
    catch { /* the job's own output went; this line is only a courtesy */ }
  }
  log(line);
  // Before the unload, which may end this process: the list says done from this, after the log moves on.
  const at = once ?? def?.at;
  if (at) recordOnce(d.stateDir, `${profile}/${job}`, at, d.now);
  d.print?.(line);
  done();
  return line;
}

export async function jobsCommand(argv: string[]): Promise<void> {
  // A chat's agent runs these, on its own token: no table read here, the daemon has it.
  if (argv[0] === 'add' || argv[0] === 'edit' || argv[0] === 'rm') return jobEdit(argv[0], argv.slice(1));
  const { table, words } = tableOf(argv);
  const [sub, ...all] = words;
  // --hash and --once are what a timer passes to jobs run. Taken out here for every subcommand, so they
  // are never read as a profile name, and refused anywhere they mean nothing.
  let rest = all;
  const take = (flag: string): string | undefined => {
    const at = rest.indexOf(flag);
    if (at < 0) return undefined;
    if (sub !== 'run') throw new Error(`${flag} is what a timer passes to angelia jobs run; it means nothing to jobs ${sub ?? ''}`.trim());
    const v = rest[at + 1];
    rest = rest.filter((_, i) => i !== at && i !== at + 1);
    return v;
  };
  const hash = take('--hash');
  const onceAt = take('--once');
  // A job runs on the table the owner accepted, as the daemon does (instance/accepted.ts): a timer
  // must not take a sandbox an agent switched off in the table, or a secret it added.
  // The chats' token counters before the table: a chat that moved in between is then refused by one or the other,
  // and one that moves while the job runs does not get the old profile's output.
  const epochs = epochsNow(STATE_DIR), chatToken = (key: string) => sessionToken(ownerToken(), key, epochs(key));
  const live = loadConfig(table);
  const cfg = sub === 'run' ? effectiveTable(live, STATE_DIR).cfg : live;
  const names = (list: string[]) => {
    for (const n of list) if (!cfg.profiles[n]) throw new Error(`unknown profile "${n}"`);
    return list.length ? list : Object.keys(cfg.profiles);
  };

  switch (sub) {
    case 'run': {
      const [profile, job] = rest;
      if (!profile || !job) throw new Error(USAGE);
      // Printed from inside: a one-time timer's unload comes after, and may end this process.
      await runAndReport(cfg, profile, job, hash, {
        once: onceAt, stateDir: STATE_DIR, deliver: jobDeliver(chatToken), secrets: envFile(STATE_DIR), chatToken,
        print: (line) => console.log(line),
        unload: (label) => { console.log(`${profile}/${job}: one-time job, its timer is removed`); osTimers(STATE_DIR)?.drop(label); },
      });
      return;
    }
    case 'show': {
      const [profile, job] = rest;
      if (!profile || !job) throw new Error(USAGE);
      names([profile]);
      console.log(showJob(cfg, profile, job));
      return;
    }
    case 'install': {
      for (const line of installTimers(cfg, table, names(rest))) console.log(line);
      return;
    }
    case 'remove': {
      const t = needTimers(here());
      const [profile, job] = rest;
      if (!profile) throw new Error(USAGE);
      names([profile]);
      const prefix = jobLabel(profile, job ?? '');
      const labels = [...t.installed().keys()].filter((l) => (job ? l === prefix : l.startsWith(prefix)));
      for (const l of labels) { t.drop(l); setJobFailing(STATE_DIR, l, undefined); console.log(`removed ${l}`); }
      if (!labels.length) console.log('no timers to remove');
      return;
    }
    case undefined: case 'list': default: {
      const list = sub && sub !== 'list' ? [sub, ...rest] : rest;
      const { lines, drift } = jobsState(cfg, table, names(list));
      console.log(lines.join('\n') || `No jobs. A profile's jobs go in ${JOBS_FILE} in its folder; angelia guide jobs explains.`);
      if (drift) { console.log(`\n${drift} out of step. angelia jobs install brings the timers in line.`); process.exitCode = 1; }
    }
  }
}

/** Each profile's jobs and whether its timers match the file; `drift` counts the ones that do not. */
/** `missing`: count a job with no timer as drift (default). Off for the Linux commit gate: a
 *  deployment may fire jobs from timers or cron of its own, which Angelia does not see. */
export function jobsState(cfg: Config, table: string, profiles: string[], at: Place = here(), t: JobTimers | undefined = osTimers(at.stateDir, at.home), opts: { missing?: boolean } = {}): { lines: string[]; drift: number } {
  const lines: string[] = [];
  let drift = 0;
  for (const profile of profiles) {
    let p;
    try { p = plan(cfg, table, profile, at, t); } catch (e) { lines.push(`${profile}: ${(e as Error).message}`); drift++; continue; }
    if (!Object.keys(p.jobs).length && !p.have.size) continue;
    lines.push(`${profile}  (${join(cfg.profiles[profile].cwd, JOBS_FILE)})`);
    for (const [name, j] of Object.entries(p.jobs)) {
      const label = jobLabel(profile, name);
      // A one-time job after its moment is done or passed, and a timer still left for it is drift.
      const once = p.past.get(label)?.state;
      // An agent's job with ask-level tools (on in 0.4.35) throws at every fire now: it waits for the owner.
      const waits = j.enabled && !once ? jobGrants(cfg, profile, j).waiting : [];
      const state = !j.enabled ? 'disabled' : once ?? (waits.length ? 'waiting for owner' : !p.have.has(label) ? 'not installed' : !same(t, p.have.get(label), p.want.get(label)?.plist) ? 'out of date' : 'installed');
      if (waits.length) drift++;
      if ((state === 'not installed' && opts.missing !== false) || state === 'out of date' || ((state === 'disabled' || once) && p.have.has(label))) drift++;
      const note = waits.length ? ` (its tools ${waits.join(', ')} wait for the owner's yes: angelia jobs edit ${name} --profile ${profile} --enable)` : j.turn && j.tools?.length && j.session !== 'new' && j.by !== 'agent' ? ` (${TOOLS_NEED_NEW})` : '';
      lines.push(`  ${name.padEnd(18)} ${jobWhen(j).padEnd(22)} ${state.padEnd(13)} ${jobWhat(j, profileJobSandboxed(cfg, profile))}${note}`);
    }
    for (const label of p.have.keys()) if (![...p.want.keys()].includes(label) && !Object.keys(p.jobs).some((n) => jobLabel(profile, n) === label)) { lines.push(`  ${label}: a timer with no job in the file (angelia jobs install removes it)`); drift++; }
  }
  return { lines, drift };
}

/** `angelia jobs show <profile> <job>`: one job in full (the whole turn:, send: or run:, which the
 *  list and the owner's line only start), so the owner can read every word an agent wrote. */
export function showJob(cfg: Config, profile: string, name: string): string {
  const { jobs, file } = readJobs(cfg, profile);
  const j = jobs[name];
  if (!j) throw new Error(`profile ${profile} has no job "${name}"`);
  const [kind, text] = j.turn !== undefined ? ['turn', j.turn] : j.send !== undefined ? ['send', j.send] : ['run', j.run!];
  let chat: string;
  try { chat = jobChat(cfg, profile, name, j); } catch (e) { chat = (e as Error).message; }
  return [
    `${profile}/${name}  (${file})`,
    `when: ${jobWhen(j)}${j.enabled ? '' : ' (disabled)'}`,
    `chat: ${chat}`,
    ...(j.by === 'agent' ? ['by: its agent'] : []),
    ...(kind === 'run' ? [`timeout: ${j.timeout_seconds} s`] : []),
    ...(j.chat_token ? [`chat_token: true (the command gets the token of ${chat} and acts as its agent)`] : []),
    `${kind}: (${text.length} characters, in full below)`,
    text,
  ].join('\n');
}
