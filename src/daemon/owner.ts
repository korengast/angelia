import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { STATE_DIR } from './daemon.js';
import { exec } from './launchd.js';
import { isDaemonPid } from './pid.js';
import { serviceInstalled, type ServiceProgram } from './service.js';
import { readUnit, systemctl, unitPath, UNIT, type Run } from './systemd.js';

/**
 * Which unit owns this instance's daemon. `angelia service install` writes a user unit (or a LaunchAgent),
 * but an administrator may run the daemon from a systemd SYSTEM unit instead (`User=angelia`, code and table
 * owned by root). Angelia never writes that unit, and it must never start its own user unit beside it: two
 * daemons then fight over one state folder. Everything that installs, starts or restarts asks here first.
 *
 * Read-only, and works without root: `systemctl show` answers any user. Linux only; elsewhere the owner is
 * the installed service or nobody, as before.
 */
export interface SystemUnit {
  /** Where the unit file is, for messages. */
  file: string;
  /** `User=`; root when it has none. */
  user: string;
  mainPid: number;
  /** ControlGroup=, empty while it does not run. */
  cgroup: string;
  activeState: string;
  /** `systemctl show` as printed, for cleanlyStopped(). */
  show: string;
  /** Restart=, and how long systemd waits before it (RestartSec=). */
  restart: string;
  restartMs: number;
  /** RestartPreventExitStatus= or SuccessExitStatus= is set: which exit comes back is not ours to guess. */
  exitRules: boolean;
  /** What ExecStart= runs; undefined when it names no table or cannot be read. */
  program?: ServiceProgram;
}

/** `user`: the service `angelia service install` wrote (a LaunchAgent on macOS). `unknown`: the check itself
 *  failed, so nobody may assume there is no system unit. */
export type Owner = { kind: 'system'; unit: SystemUnit } | { kind: 'user' } | { kind: 'none' } | { kind: 'unknown'; why: string };

export interface OwnerDeps {
  platform?: NodeJS.Platform;
  /** `systemctl` (the system manager), with the args after it. */
  run?: Run;
  /** systemd is this machine's init (sd_booted(3)): without it there is no system unit to find. */
  booted?: () => boolean;
  me?: { username: string; uid: number; homedir: string };
  /** The home folder of another user, or undefined. */
  homeOf?: (user: string) => string | undefined;
  userInstalled?: () => boolean;
  cgroupOf?: CgroupOf;
  isDaemon?: (pid: number) => boolean;
}

/** `/proc/<pid>/cgroup`, or '' when it cannot be read. */
export type CgroupOf = (pid: number) => string;
export const cgroupOf: CgroupOf = (pid) => { try { return readFileSync(`/proc/${pid}/cgroup`, 'utf8'); } catch { return ''; } };

/** This pid belongs to the system unit: its main process, or one in its cgroup (ExecStart= is a wrapper that
 *  does not exec, so the daemon is a child of the main process). */
export function unitHolds(u: Pick<SystemUnit, 'mainPid' | 'cgroup'>, pid: number, of: CgroupOf = cgroupOf): boolean {
  return pid > 0 && (pid === u.mainPid || (u.cgroup !== '' && of(pid).split('\n').some((l) => l.endsWith(`:${u.cgroup}`))));
}

/** A process of the user manager's angelia.service (`…/user@1001.service/app.slice/angelia.service`). */
export const inUserUnit = (cgroup: string): boolean => cgroup.split('\n').some((l) => l.includes('/user@') && l.endsWith(`/${UNIT}`));


const PROPS = ['LoadState', 'UnitFileState', 'ActiveState', 'Result', 'MainPID', 'ControlGroup', 'FragmentPath', 'User', 'Environment', 'EnvironmentFiles',
  'ExecStart', 'Restart', 'RestartUSec', 'RestartPreventExitStatus', 'SuccessExitStatus'];
export const SHOW_ARGS = ['show', UNIT, ...PROPS.flatMap((p) => ['-p', p])];

/** The daemon asks this too, on its event loop: a bus that hangs must not hold it. */
export const ASK_TIMEOUT_MS = 10_000;
export const systemSystemctl: Run = (args) => exec('systemctl', args, ASK_TIMEOUT_MS);

/** A systemd time span as `systemctl show` prints it ("10s", "1min 30s", "100ms"), in ms; 0 when it is none,
 *  Infinity for "infinity". */
export function spanMs(s: string): number {
  if (s.trim() === 'infinity') return Infinity;
  const day = 86_400_000;
  const unit: Record<string, number> = { us: 0.001, ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: day, w: 7 * day, month: 30.44 * day, y: 365.25 * day };
  return [...s.matchAll(/([\d.]+)(us|ms|month|min|s|h|d|w|y)\b/g)].reduce((n, m) => n + Number(m[1]) * unit[m[2]], 0);
}

/** The variables of `Environment=` as `systemctl show` prints them: words, quoted where they hold a space. */
export function shownEnv(line: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const m of line.matchAll(/(?:\$?"(?:\\.|[^"\\])*"|\$?'(?:\\.|[^'\\])*'|[^\s"'])+/g)) {
    const w = m[0].replace(/\$?"((?:\\.|[^"\\])*)"|\$?'((?:\\.|[^'\\])*)'/g, (_, a?: string, b?: string) => (a ?? b ?? '').replace(/\\(.)/g, '$1'));
    const i = w.indexOf('=');
    if (i > 0) env[w.slice(0, i)] = w.slice(i + 1);
  }
  return env;
}

/** The daemon's argv from `ExecStart={ path=… ; argv[]=… ; ignore_errors=… }`. systemd joins the words with
 *  spaces and no quotes, so the table is all that follows ` daemon `. `node` is the entry itself when the unit
 *  starts the `angelia` command, whose first line finds node on PATH. */
function shownProgram(execStart: string, stateDir: string): ServiceProgram | undefined {
  const path = /path=(.*?) ; argv\[\]=/.exec(execStart)?.[1];
  const m = /argv\[\]=(.*?) daemon (.+?) ; ignore_errors=/.exec(execStart);
  if (!path || !m) return undefined;
  const words = m[1].split(' ');
  const entry = words.length === 1 ? path : words.at(-1)!, before = words.at(-2);
  const node = before && isAbsolute(before) ? before : path;
  return { node: basename(node) === 'env' ? entry : node, entry, config: m[2], stateDir };
}

const same = (a: string, b: string): boolean => {
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  return resolve(a) === resolve(b) || real(a) === real(b);
};

/** `getent passwd`, which also knows users that are not in /etc/passwd. Throws when it gives no answer. */
function homeOf(user: string): string | undefined {
  const r = spawnSync('getent', ['passwd', user], { encoding: 'utf8', timeout: ASK_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if (r.error) throw r.error;
  return r.status === 0 ? r.stdout.split(':')[5] || undefined : undefined;
}

/** The system unit that owns the daemon of `stateDir`: enabled in any state, else one that runs, starts or stops.
 *  One that is disabled and failed is over: `disable --now` leaves it "failed" until a reset-failed. undefined: there is none, or it serves another instance. */
function systemOwner(stateDir: string, d: OwnerDeps): Owner | undefined {
  if (!(d.booted ?? (() => existsSync('/run/systemd/system')))()) return undefined;
  const r = (d.run ?? systemSystemctl)(SHOW_ARGS);
  const p: Record<string, string> = {};
  for (const l of r.out.split('\n')) { const i = l.indexOf('='); if (i > 0) p[l.slice(0, i)] = p[l.slice(0, i)] ? `${p[l.slice(0, i)]}\n${l.slice(i + 1)}` : l.slice(i + 1); }
  if (r.code !== 0 || !p.LoadState || !p.ActiveState) return { kind: 'unknown', why: `systemctl show ${UNIT} failed: ${r.code !== 0 && r.out ? r.out.split('\n')[0] : `exit ${r.code}`}` };
  const active = p.ActiveState !== 'inactive' && p.ActiveState !== 'failed';
  if (!active && !p.UnitFileState?.startsWith('enabled')) return undefined;
  if (p.LoadState === 'not-found' || (p.LoadState === 'masked' && !active)) return undefined;
  const file = p.FragmentPath || `/etc/systemd/system/${UNIT}`;
  if (p.LoadState !== 'loaded' && p.LoadState !== 'masked') return { kind: 'unknown', why: `the system unit ${file} does not load (${p.LoadState})` };

  // Whose is it: the state folder decides, since that is what two daemons would fight over.
  const me = d.me ?? userInfo();
  const user = p.User || 'root';
  const mine = user === me.username || user === String(me.uid);
  const env = shownEnv(p.Environment ?? '');
  const named = env.ANGELIA_STATE_DIR ?? /(?:^|[\s=])ANGELIA_STATE_DIR=(\S+)/.exec(p.ExecStart ?? '')?.[1];
  let home: string | undefined = env.HOME ?? (mine ? me.homedir : undefined);
  if (!named && home === undefined) {
    try { home = (d.homeOf ?? homeOf)(user); } catch (e) { return { kind: 'unknown', why: `the home folder of ${user}, who runs the system unit ${file}, is not known (${(e as Error).message})` }; }
  }
  const main = { mainPid: Number(p.MainPID) || 0, cgroup: p.ControlGroup ?? '' };
  // The daemon of this folder runs in the unit: proof, where the unit does not name its folder (a wrapper script,
  // an EnvironmentFile=). A pid left by a crash can by now be another user's daemon, or no daemon at all.
  const proved = () => {
    if (!mine && me.uid !== 0) return false;
    let pid = 0;
    try { pid = Number(readFileSync(join(stateDir, 'daemon.pid'), 'utf8').trim()) || 0; } catch { /* none */ }
    // isDaemonPid says no to the caller's own pid, and here the daemon asks about itself.
    return unitHolds(main, pid, d.cgroupOf) && (pid === process.pid || (d.isDaemon ?? isDaemonPid)(pid));
  };
  const theirs = named ?? (home && join(home, '.angelia')), here = !!theirs && same(theirs, stateDir);
  if (named ? !here : !(here && !p.EnvironmentFiles) && !proved()) {
    // Its folder may be set in a file Angelia does not read (it can hold secrets), ~/.angelia included.
    if (!named && p.EnvironmentFiles && (mine || here)) return { kind: 'unknown', why: `the system unit ${file} runs as ${user} with an EnvironmentFile=, which can set the state folder, and its daemon does not run now. If it serves ${stateDir}, start it as root: ${ROOT_RESTART}. To make it known while it is stopped, root adds Environment=ANGELIA_STATE_DIR=<folder> to the unit` };
    return undefined;
  }
  return { kind: 'system', unit: {
    file, user, ...main, activeState: p.ActiveState, show: r.out,
    restart: p.Restart || 'no', restartMs: spanMs(p.RestartUSec ?? ''), exitRules: !!(p.RestartPreventExitStatus || p.SuccessExitStatus),
    program: shownProgram(p.ExecStart ?? '', stateDir),
  } };
}

export function daemonOwner(stateDir = STATE_DIR, d: OwnerDeps = {}): Owner {
  const sys = (d.platform ?? process.platform) === 'linux' ? systemOwner(stateDir, d) : undefined;
  return sys ?? ((d.userInstalled ?? (() => serviceInstalled(undefined, stateDir)))() ? { kind: 'user' } : { kind: 'none' });
}

export const ROOT_RESTART = `sudo systemctl restart ${UNIT}`;

/** Why the user unit must not be written, enabled or started now, or undefined when it may. */
export function userUnitRefusal(o: Owner): string | undefined {
  if (o.kind === 'unknown') return `could not tell whether a systemd system unit runs this daemon (${o.why}), so nothing was changed: a second daemon beside it would break both. Check: systemctl status ${UNIT}`;
  if (o.kind !== 'system') return undefined;
  return `the systemd system unit ${o.unit.file} (User=${o.unit.user}) runs this instance's daemon, so the user unit is not installed or started beside it. To restart the daemon: angelia restart, or as root: ${ROOT_RESTART}\nTo use the user unit instead, first run as root: sudo systemctl disable --now ${UNIT}`;
}

/** Must this daemon give way? Only one the user manager started, and only when a system unit surely owns the
 *  folder and does not hold this process. "unknown" is no reason: a healthy daemon must not stop for it. */
export function yieldsToSystemUnit(o: Owner, pid = process.pid, of: CgroupOf = cgroupOf): boolean {
  return o.kind === 'system' && !unitHolds(o.unit, pid, of) && inUserUnit(of(pid));
}

/** The daemon sets up the user watchdog timer by itself: not beside a system unit, nor when nobody can tell. */
export const mayAddWatchdog = (o: Owner): boolean => userUnitRefusal(o) === undefined;

/** Command for the daemon's own user, not for root: root's `systemctl --user` asks root's manager. */
export const USER_DISABLE = `systemctl --user disable --now ${UNIT}`;

/** A user unit of this instance that is enabled or running: beside a system unit it would take the state folder
 *  in the moment a restart leaves it free. Enabled is read from the link on disk, since a daemon in a system unit
 *  often has no user bus to ask. */
export function userUnitOn(stateDir = STATE_DIR, home = homedir(), run: Run = systemctl): boolean {
  let theirs: string | undefined;
  try { theirs = readUnit(readFileSync(unitPath(home), 'utf8'))?.stateDir; } catch { return false; }
  if (!theirs || !same(theirs, stateDir)) return false;
  try { lstatSync(join(unitPath(home), '..', 'default.target.wants', UNIT)); return true; } catch { /* not enabled */ }
  return /^(active|activating)$/m.test(run(['is-active', UNIT]).out);
}
