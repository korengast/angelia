import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import type { Config } from '../instance/config/schema.js';
import { pathWithBins } from '../brain/locate.js';
import { entry, servicePath, stableNode } from '../daemon/service.js';
import { escapeSpecifiers, systemctl, systemdAvailable, word, type Run } from '../daemon/systemd.js';
import { atParts, cronFields, everySeconds } from './job-rules.js';
import { buildJobPlist, installedJobs, JOB_PREFIX, jobLabel, jobLoaded, jobPin, jobPlistPath, JOBS_FILE, loadJob, sameJob, unloadJob, type Job, type JobTimerInput } from './jobs.js';

/**
 * One job's timer in the operating system: a LaunchAgent on macOS, a systemd user timer on Linux
 * (ADR 0021). `angelia jobs install|remove|list` and the daemon's editor (jobs-edit.ts) all go through
 * this one interface, so the two never install different timers. A timer runs
 * `angelia jobs run <profile> <job> --hash <pin> [--once <at>]`; the daemon still wakes nothing up.
 */
export interface JobTimers {
  /** Which OS timers these are (absent: launchd, or a test's stand-in). */
  kind?: 'launchd' | 'systemd';
  /** The timer a job gets, as written: compared with what `installed` holds. */
  text(cfg: Config, table: string, profile: string, name: string, j: Job): string;
  /** This instance's job timers on disk, by label. Another instance's are never touched. */
  installed(): Map<string, string>;
  /** Write the timer and (re)load it. */
  put(label: string, text: string): void;
  /** Unload it and delete its files. A one-time job's own run calls this on itself. */
  drop(label: string): void;
  loaded(label: string): boolean;
  /** The pin a timer was installed with (`--hash`), read from its text. */
  pin(text: string): string | undefined;
  /** Two timers that do the same, apart from what is read off the installer's shell (PATH, the node
   *  and angelia paths). */
  same(a: string, b: string): boolean;
}

/** What every timer of a job carries, whatever the OS. */
export function timerInput(cfg: Config, table: string, stateDir: string, profile: string, name: string, j: Job, home = homedir()): JobTimerInput {
  const extra = [...pathWithBins(cfg).path.split(delimiter), dirname(process.execPath)];
  return { label: jobLabel(profile, name), node: stableNode(), entry: entry(), profile, job: name, hash: jobPin(j, cfg.profiles[profile]), config: table, stateDir, path: servicePath(process.env, extra), home, cwd: cfg.profiles[profile].cwd, j };
}

/** What a timer is done with; launchctl itself, or a test's stand-in. */
export interface Launchctl { load(label: string): void; unload(label: string): void; loaded(label: string): boolean }

export function launchdTimers(stateDir: string, home = homedir(), ctl: Launchctl = { load: (l) => loadJob(l, home), unload: (l) => unloadJob(l, home), loaded: jobLoaded }): JobTimers {
  // Absolute in the timer, so installed() and remove() find it whatever form the folder was given in.
  stateDir = resolve(stateDir);
  return {
    text: (cfg, table, profile, name, j) => buildJobPlist(timerInput(cfg, table, stateDir, profile, name, j, home)),
    installed: () => installedJobs(stateDir, home),
    put: (label, text) => {
      mkdirSync(dirname(jobPlistPath(label, home)), { recursive: true });
      writeFileSync(jobPlistPath(label, home), text, { mode: 0o644 });
      ctl.load(label);
    },
    drop: (label) => ctl.unload(label),
    loaded: (label) => ctl.loaded(label),
    pin: (text) => /<string>--hash<\/string>\s*<string>([0-9a-f.]+)<\/string>/.exec(text)?.[1],
    same: sameJob,
  };
}

// ---- systemd ----------------------------------------------------------------------------------

/** A time zone name as it may go into a unit: letters, digits, _ + - in parts split by /. */
const ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

/** The zone this process reads an `at:` in (atDate): the timer names it, and gives it to the run as TZ,
 *  so the timer and the run agree whatever zone systemd itself has. Checked before it enters unit text. */
export function jobZone(zone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  let known = false;
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); known = true; } catch { /* below */ }
  if (!ZONE.test(zone) || !known) throw new Error(`time zone "${zone}" cannot go into a systemd timer`);
  return zone;
}

/** A job's systemd text is its service unit, this line, then its timer unit. */
const TIMER_PART = '\n# ---- timer ----\n';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const two = (n: number): string => String(n).padStart(2, '0');

/** A five-field cron schedule as OnCalendar values in `zone`. cron runs on a day of the month OR a
 *  weekday when both are given, systemd only on both: then two values, one for each. */
export function onCalendar(schedule: string, zone: string): string[] {
  const [min, hour, dom, mon, dow] = cronFields(schedule);
  const list = (v: number[] | null, f: (n: number) => string = two): string => (v ? v.map(f).join(',') : '*');
  const at = (days: number[] | null, wd: number[] | null) => `${wd ? `${list(wd, (n) => DAYS[n])} ` : ''}*-${list(mon)}-${list(days)} ${list(hour)}:${list(min)}:00 ${zone}`;
  return dom && dow ? [at(dom, null), at(null, dow)] : [at(dom, dow)];
}

/** The service and timer units of one job (`systemctl --user`). An `at:` timer is Persistent, so a
 *  time missed while the machine was off fires at the next start and the run says it was missed
 *  (past 12 h) or runs it; a recurring one is not, so a run missed while off is not made up, as on
 *  launchd. A time missed asleep fires at the wake on both. */
export function buildJobUnits(i: JobTimerInput, zone = jobZone()): string {
  const values = [i.path, i.home, i.stateDir, i.config, i.cwd, i.node, i.entry, i.profile, i.job, i.hash, i.j.at ?? ''];
  if (values.some((v) => v !== undefined && /[\n\r]/.test(v))) throw new Error('a value with a line break cannot go into a systemd unit');
  const out = `append:${escapeSpecifiers(join(i.stateDir, 'jobs.out'))}`;
  const env = [`PATH=${i.path}`, `HOME=${i.home}`, `ANGELIA_STATE_DIR=${i.stateDir}`, `ANGELIA_CONFIG=${i.config}`, `TZ=${zone}`];
  const args = [i.node, i.entry, 'jobs', 'run', i.profile, i.job, '--hash', i.hash, ...(i.j.at ? ['--once', i.j.at] : [])];
  const at = i.j.at ? atParts(i.j.at) : undefined;
  const when = i.j.every
    ? [`OnActiveSec=${everySeconds(i.j.every)}s`, `OnUnitActiveSec=${everySeconds(i.j.every)}s`]
    : at ? [`OnCalendar=${at.Year}-${two(at.Month)}-${two(at.Day)} ${two(at.Hour)}:${two(at.Minute)}:00 ${zone}`, 'Persistent=true']
      : onCalendar(i.j.schedule!, zone).map((c) => `OnCalendar=${c}`);
  const head = `[Unit]\nDescription=Angelia job ${i.label}\n# Written by angelia jobs from ${escapeSpecifiers(join(i.cwd, JOBS_FILE))}. Change the file and install again, not this.\n`;
  const service = `${head}\n[Service]\nType=oneshot\nWorkingDirectory=${escapeSpecifiers(i.cwd)}\nEnvironment=${env.map((v) => word(v)).join(' ')}\nExecStart=${args.map((a, n) => word(a, n > 0)).join(' ')}\nStandardOutput=${out}\nStandardError=${out}\n`;
  const timer = `${head}\n[Timer]\n${when.join('\n')}\nAccuracySec=1s\n\n[Install]\nWantedBy=timers.target\n`;
  return `${service}${TIMER_PART}${timer}`;
}

/** Where a user's units are, and in it the folder of links that `systemctl --user enable` makes for a timer. */
const userUnits = (home: string): string => join(home, '.config', 'systemd', 'user');
const WANTS = 'timers.target.wants';

/** One quoted word of a unit, read back (word() in systemd.ts). */
const unword = (s: string): string => s.replace(/%%/g, '%').replace(/\\(["\\])/g, '$1');
const unitState = (text: string): string | undefined => {
  const m = /"ANGELIA_STATE_DIR=((?:[^"\\]|\\.)*)"/.exec(text);
  return m ? unword(m[1]) : undefined;
};
const stripShell = (text: string): string => text
  .replace(/"PATH=(?:[^"\\]|\\.)*" /, '')
  .replace(/ "TZ=(?:[^"\\]|\\.)*"/, '')
  .replace(/^(ExecStart=)"(?:[^"\\]|\\.)*" "(?:[^"\\]|\\.)*" /m, '$1');

export function systemdTimers(stateDir: string, home = homedir(), run: Run = systemctl, zone?: string): JobTimers {
  stateDir = resolve(stateDir); // as written into the unit, so installed() matches it
  const dir = userUnits(home);
  const unit = (label: string, kind: 'service' | 'timer') => join(dir, `${label}.${kind}`);
  const step = (args: string[]) => {
    const r = run(args);
    if (r.code !== 0) throw new Error(`systemctl --user ${args.join(' ')} failed: ${r.out || `exit ${r.code}`}`);
  };
  return {
    kind: 'systemd',
    text: (cfg, table, profile, name, j) => buildJobUnits(timerInput(cfg, table, stateDir, profile, name, j, home), zone === undefined ? undefined : jobZone(zone)),
    installed: () => {
      const out = new Map<string, string>();
      if (!existsSync(dir)) return out;
      for (const f of readdirSync(dir)) {
        if (!f.startsWith(JOB_PREFIX) || !f.endsWith('.timer')) continue;
        const label = f.slice(0, -'.timer'.length);
        let service: string, timer: string;
        try { service = readFileSync(unit(label, 'service'), 'utf8'); timer = readFileSync(unit(label, 'timer'), 'utf8'); } catch { continue; }
        if (unitState(service) === resolve(stateDir)) out.set(label, `${service}${TIMER_PART}${timer}`);
      }
      return out;
    },
    put: (label, text) => {
      const at = text.indexOf(TIMER_PART);
      if (at < 0) throw new Error(`not a job timer: ${label}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(unit(label, 'service'), text.slice(0, at), { mode: 0o644 });
      writeFileSync(unit(label, 'timer'), text.slice(at + TIMER_PART.length), { mode: 0o644 });
      step(['daemon-reload']);
      step(['enable', `${label}.timer`]);
      // A timer that ran already keeps its old schedule until it is started again.
      step(['restart', `${label}.timer`]);
    },
    // The timer first: a one-time job's own run calls this, and stopping its timer does not stop it.
    drop: (label) => {
      run(['disable', '--now', `${label}.timer`]);
      for (const kind of ['timer', 'service'] as const) if (existsSync(unit(label, kind))) unlinkSync(unit(label, kind));
      run(['daemon-reload']);
    },
    loaded: (label) => run(['is-active', '--quiet', `${label}.timer`]).code === 0,
    pin: (text) => /^ExecStart=.* "--hash" "([0-9a-f.]+)"/m.exec(text)?.[1],
    same: (a, b) => stripShell(a) === stripShell(b),
  };
}

/** Do this user's timers fire? A running user manager keeps this folder, also for a daemon that is a system unit and has no way to its
 *  bus. With linger the manager comes with the boot. With neither, no timer runs, whatever the files say. */
const timersRun = (): boolean => existsSync(`/run/user/${process.getuid?.() ?? -1}/systemd`) || lingers();
const lingers = (): boolean => { try { return existsSync(join('/var/lib/systemd/linger', userInfo().username)); } catch { return false; } };
/** The names in a folder, none when it is not there; undefined when it cannot be read. */
const namesIn = (dir: string): Set<string> | undefined => { try { return new Set(readdirSync(dir)); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? new Set() : undefined; } };

/** Is the timer of job `label` on this machine, and enabled? Read from the files alone, as the daemon may be a system unit, where
 *  `systemctl --user` answers nobody while the user's timers run. On Linux the unit files are not enough: `put` writes them before
 *  `enable`, which may fail, and only the link that `enable` makes has the timer started at a boot. Enabled is no more than that: one that
 *  was stopped by hand, or never started, does not fire until then. Undefined when it cannot be known: the files
 *  cannot be read, or no user timer runs here (the job may be called from cron, as NO_TIMERS says). */
export function timerKnown(stateDir: string, home = homedir(), platform: string = process.platform, running: () => boolean = timersRun): (label: string) => boolean | undefined {
  if (platform === 'darwin') { const have = launchdTimers(stateDir, home).installed(); return (label) => have.has(label); }
  const dir = userUnits(home), files = platform === 'linux' ? namesIn(dir) : undefined, enabled = namesIn(join(dir, WANTS));
  if (!files || !enabled || !running()) return () => undefined;
  const have = systemdTimers(stateDir, home).installed();
  const unreadable = (file: string): boolean => {
    if (!files.has(file)) return false;
    try { readFileSync(join(dir, file)); return false; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ENOENT'; }
  };
  return (label) => (have.has(label) ? enabled.has(`${label}.timer`) : unreadable(`${label}.service`) || unreadable(`${label}.timer`) ? undefined : false);
}

/** timerKnown for a client that asks of one profile after the other: read once for all of them, and again after `keepMs`, or as soon as a
 *  timer came or went (its folder changed). */
export function timerReader(stateDir: string, home = homedir(), read = () => timerKnown(stateDir, home), now: () => number = Date.now, keepMs = 5000): () => (label: string) => boolean | undefined {
  const dirs = [userUnits(home), join(userUnits(home), WANTS), dirname(jobPlistPath('x', home))];
  const changed = () => dirs.map((d) => { try { return statSync(d).mtimeMs; } catch { return 0; } }).join();
  let kept: { at: number; of: string; timer: (label: string) => boolean | undefined } | undefined;
  return () => {
    const at = now(), of = changed();
    if (!kept || kept.of !== of || at - kept.at >= keepMs) kept = { at, of, timer: read() };
    return kept.timer;
  };
}

/** This machine's timers: launchd on macOS, the systemd user manager on Linux when one answers.
 *  Undefined anywhere else: the job file is still written, and cron can call `angelia jobs run`. */
export function osTimers(stateDir: string, home = homedir(), platform: string = process.platform, run: Run = systemctl): JobTimers | undefined {
  if (platform === 'darwin') return launchdTimers(stateDir, home);
  if (platform === 'linux' && systemdAvailable(run)) return systemdTimers(stateDir, home, run);
  return undefined;
}

export const NO_TIMERS = 'this machine has neither launchd nor a systemd user manager; call angelia jobs run <profile> <job> from cron';
