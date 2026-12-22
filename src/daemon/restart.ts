import { isDaemonPid, pidAlive } from './pid.js';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { STATE_DIR } from './daemon.js';
import { SESSION_ENV } from '../core/env.js';
import { backend, entry, readService, serviceInstalled, serviceLoaded, serviceStart, serviceStop, tableMismatch, type ServiceProgram } from './service.js';
import { configPath } from '../instance/instance.js';
import { loadConfig } from '../instance/config/load.js';
import { effectiveTable } from '../instance/accepted.js';
import { inServiceCgroup, UNIT } from './systemd.js';
import { cgroupOf, daemonOwner, inUserUnit, ROOT_RESTART, unitHolds, USER_DISABLE, userUnitOn, userUnitRefusal, type CgroupOf, type Owner, type SystemUnit } from './owner.js';
import { exec } from './launchd.js';
import { DEFERRED_LINE } from './deferred-restart.js';
import { apiSocket, post } from './api/client.js';
import { askRestartExit, clearRestart, markRestart, restartExitOffered } from './watchdog.js';

/**
 * Stop the running daemon and start a new one in its OWN session.
 *
 * Why it is not `kill` plus a background start: a chat routed to Angelia runs its agent as a child
 * of the daemon. If that agent restarts the daemon the naive way, it kills its own parent, the
 * shutdown reaps the process group, and the new daemon never starts — the gateway stays down and
 * the chat goes silent. So: detach, and refuse outright when the caller is the daemon's own agent.
 */
export async function restartCommand(argv: string[], deps: RestartDeps = {}): Promise<void> {
  try { await restart(argv, deps); } catch (e) {
    // Launched for /restart, nobody reads this process's stderr: leave the reason where the daemon
    // that launched it looks when it sees a failed exit (watchChatRestart).
    if (argv.includes('--from-daemon')) try { writeFileSync(join(STATE_DIR, RESTART_ERROR), (e as Error).message); } catch {}
    throw e;
  }
}

/** What a restart asks the system, replaced in tests. */
export interface RestartDeps {
  owner?: () => Owner;
  exec?: (cmd: string, args: string[]) => { code: number; out: string };
  uid?: number;
  cgroupOf?: CgroupOf;
  /** A user unit is enabled or running beside the system unit. */
  userUnitOn?: () => boolean;
  service?: { program(): ServiceProgram | undefined; stop(): void; start(owner: Owner): void; loaded(): boolean };
}

async function restart(argv: string[], deps: RestartDeps): Promise<void> {
  // --from-daemon: launched by the daemon itself for /restart, already detached into its own session
  // (launchChatRestart), so the guards below would refuse the one caller that is safe.
  const fromDaemon = argv.includes('--from-daemon');
  const force = argv.includes('--force') || fromDaemon;
  const rest = argv.filter((a) => a !== '--force' && a !== '--from-daemon');
  // Give the daemon time to deliver "restarting" before it is stopped.
  if (fromDaemon) await wait(3000);
  const pidFile = join(STATE_DIR, 'daemon.pid');
  const old = readPid(pidFile);
  // The daemon the pid file names, if it really is one: a file left by a crash can name a stranger.
  const running = isDaemonPid(old) ? old : 0;

  // The unit that owns the daemon: the user's own, or a system unit this command may only ask (owner.ts).
  const owner = (deps.owner ?? daemonOwner)();
  const service = deps.service ?? { program: () => serviceInstalled() ? readService() : undefined, stop: serviceStop, start: (o: Owner) => serviceStart(o), loaded: serviceLoaded };
  const program = (): ServiceProgram | undefined => owner.kind === 'system' ? owner.unit.program : service.program();

  // The agent of a chat, with a daemon running: the restart waits for this turn to end (and, a while,
  // for other chats' turns), so the answer of the turn that asked reaches its chat (deferred-restart.ts).
  // The daemon is asked with the agent's own token, which names its chat; it holds the restart only
  // while that chat has a turn running. --force too: an agent once told to pass it would still cut its
  // own turn. No running turn there, or a daemon that does not know the call: the old way below.
  const agentKey = fromDaemon ? undefined : process.env.ANGELIA_SESSION_KEY;
  const agentToken = process.env.ANGELIA_API_TOKEN;
  if (agentKey && agentToken && running) {
    const progNow = program();
    const mismatch = progNow !== undefined ? tableMismatch(rest[0], progNow, false, owner.kind === 'system' ? 'system' : undefined) : undefined;
    if (mismatch) throw new Error(mismatch);
    // The same check as below, by the code the new daemon will run, before anything is promised.
    try { loadConfig(startTable(rest[0], progNow, lastConfig())); } catch (e) {
      throw new Error(`the routing table does not load with this version, so no restart was asked for:\n${(e as Error).message}\nFix what angelia check-config names, then restart again.`);
    }
    let held = false;
    try { held = (await post('/restart-after-turn', { key: agentKey, token: agentToken }, apiSocket())).deferred === true; } catch { /* an older daemon, or a token that is not this chat's */ }
    if (held) {
      console.log(`${DEFERRED_LINE} (the daemon waits for this chat's turn to end, then restarts and says so here)`);
      return;
    }
  }

  // Two ways the caller can be the daemon's own agent, and both must be refused.
  // In print mode the agent is a child process, so the pid chain shows it. In tui mode the chain
  // is cut: the session hangs off the tmux server, which is its own session leader. The env var the
  // daemon hands every agent is the signal that survives both, so it is checked first.
  if (!force) {
    const key = process.env.ANGELIA_SESSION_KEY;
    if (key) {
      throw new Error(
        `this command is running as the agent of ${key}, so restarting would cut the chat it answers.\n` +
        'Run angelia restart from a terminal of your own, or pass --force and accept losing this turn\'s reply.',
      );
    }
    if (old && pidAlive(old) && ancestors(process.pid).includes(old)) {
      throw new Error(`this shell runs under daemon ${old}: stopping it would kill this command too.\nRun angelia restart from a terminal of your own.`);
    }
  }

  // After the refusals above, which hold whoever owns the daemon. A failed check stops nothing.
  if (owner.kind === 'unknown') throw new Error(userUnitRefusal(owner));
  const prog = program();
  if (prog !== undefined) {
    const mismatch = tableMismatch(rest[0], prog, fromDaemon, owner.kind === 'system' ? 'system' : undefined);
    if (mismatch) throw new Error(mismatch);
  }
  const config = startTable(rest[0], prog, lastConfig());
  // Loaded here, by the code the new daemon will run, before anything is stopped. The check behind
  // /restart runs in the old daemon, with the old code: after `angelia update` a table that one
  // accepts can fail in the new one, and the daemon would be stopped for a start that cannot work.
  let live;
  try { live = loadConfig(config); } catch (e) {
    throw new Error(`the routing table does not load with this version, so nothing was stopped:\n${(e as Error).message}\nFix what angelia check-config names, then restart again.`);
  }
  // From a terminal nobody saw the list /restart shows: say the new daemon keeps the accepted table.
  if (!fromDaemon) {
    try {
      const { pending } = effectiveTable(live, STATE_DIR);
      if (pending.length) console.log(`note: ${pending.length} change(s) to the routing table are not accepted, so the daemon keeps the accepted table. angelia accept --check lists them; angelia accept takes them.`);
    } catch { /* the daemon says so in its log */ }
  }

  if (owner.kind === 'system') return restartSystemUnit(owner.unit, running, old, deps);

  // Under launchd the service owns the daemon: stop the job, then load it again from the plist on
  // disk, so a rewritten plist takes effect. A daemon still started by hand is stopped first, which
  // is how `angelia service install` hands over to the service.
  if (prog !== undefined) {
    // For the watchdog: a stop that a start does not follow within a few minutes is an outage. For the
    // daemon that stops: this stop is the owner's, and does not count against a running turn.
    markRestart(STATE_DIR);
    service.stop();
    if (running) signal(running);
    for (let i = 0; i < 80 && running && pidAlive(running); i++) await wait(250);
    if (running && pidAlive(running)) throw new Error(`daemon ${running} did not stop; not starting a second one`);
    if (running) console.log(`stopped ${running}`);
    service.start(owner);
    for (let i = 0; i < 60; i++) {
      const now = readPid(pidFile);
      if (now && now !== old && pidAlive(now) && service.loaded()) { clearRestart(STATE_DIR); console.log(`angelia is up under ${backend()!.name}, pid ${now}`); return; }
      await wait(250);
    }
    throw new Error(`the service did not bring the daemon up within 15s. Last lines are in ${join(STATE_DIR, 'daemon.out')}`);
  }

  if (running) {
    // As above: the daemon that stops now does not count this stop against a running turn.
    markRestart(STATE_DIR);
    signal(running);
    for (let i = 0; i < 40 && pidAlive(running); i++) await wait(250);
    if (pidAlive(running)) throw new Error(`daemon ${running} did not stop; not starting a second one`);
    console.log(`stopped ${running}`);
  }

  const out = openSync(join(STATE_DIR, 'daemon.out'), 'a');
  // A forced restart from inside an agent would otherwise hand that one session's identity to the
  // whole new daemon, and from there to every agent it spawns.
  // The daemon reads ~/.angelia/env itself and keeps it out of its environment (core/env.ts).
  const env = { ...process.env };
  for (const k of SESSION_ENV) delete env[k];
  const child = spawn(process.execPath, [entry(), 'daemon', config], {
    cwd: STATE_DIR, env, detached: true, stdio: ['ignore', out, out],
  });
  child.unref();

  // The daemon writes its pid file as it comes up; wait for it so a failed start is not reported as a success.
  for (let i = 0; i < 40; i++) {
    const now = readPid(pidFile);
    if (now && now !== old && pidAlive(now)) { clearRestart(STATE_DIR); console.log(`angelia is up, pid ${now}`); return; }
    await wait(250);
  }
  throw new Error(`the new daemon did not come up within 10s. Last lines are in ${join(STATE_DIR, 'daemon.out')}`);
}

/** A RestartSec= past this (or `infinity`) leaves the chats without a daemon for too long. */
const LONGEST_GAP_MS = 5 * 60_000;

/** How systemd answers when the daemon stops itself: `clean` when it starts again after exit 0, `code` when only
 *  after a failure, undefined when it does not, or when exit rules of the unit's own decide. */
export function selfRestart(u: Pick<SystemUnit, 'restart' | 'exitRules' | 'restartMs'>): 'clean' | 'code' | undefined {
  if (u.exitRules || u.restartMs > LONGEST_GAP_MS) return undefined;
  return u.restart === 'always' || u.restart === 'on-success' ? 'clean' : u.restart === 'on-failure' ? 'code' : undefined;
}

/**
 * Restart a daemon that a systemd system unit owns. The user unit is never touched. As root: systemctl. As
 * the daemon's own user, first what needs no right at all: the daemon stops itself and the unit's Restart=
 * brings it back (never a `systemctl stop`, after which systemd does not). Else sudo, only where a rule
 * already allows this very command without a password (`-n` never asks). Else nothing is stopped, and the
 * error names the command for root.
 */
async function restartSystemUnit(unit: SystemUnit, running: number, old: number, deps: RestartDeps): Promise<void> {
  const run = deps.exec ?? exec, root = (deps.uid ?? process.getuid?.()) === 0;
  const pidFile = join(STATE_DIR, 'daemon.pid'), of = deps.cgroupOf ?? cgroupOf;
  // Root cannot ask for the user's own units; the check after the start covers it.
  const leftover = !root && (deps.userUnitOn ?? userUnitOn)();
  // Whose commands these are matters: root's `systemctl --user` would ask root's own manager.
  const cleanUp = (pid: number) => {
    const byUnit = inUserUnit(of(pid));
    return [`As ${unit.user}:`, ...(byUnit || leftover ? [USER_DISABLE] : []), ...(pid && !byUnit ? [`kill ${pid}`] : []), 'Then as root:', ROOT_RESTART].join('\n');
  };
  // A daemon beside the unit (an old user unit, or one started by hand) holds the state folder, and the unit
  // cannot start until it is gone. Stopping it is only safe with the right to start the unit, so root decides.
  if (running && !unitHolds(unit, running, of)) {
    throw new Error(`the daemon that runs (pid ${running}) is not the one of the system unit ${unit.file} (${unit.mainPid ? `pid ${unit.mainPid}` : `not running, ${unit.activeState}`}), which owns this instance. Nothing was stopped. Stop the extra one, then restart the unit.\n${cleanUp(running)}`);
  }
  if (leftover) throw new Error(`a user unit is enabled or running beside the system unit ${unit.file}, and would take the daemon's place during a restart. Nothing was stopped. As ${unit.user}: ${USER_DISABLE}\nThen restart again.`);
  // A mark written by root would be a file the daemon's own user cannot read.
  const mark = () => { if (!root || unit.user === 'root' || unit.user === '0') markRestart(STATE_DIR); };
  // Behind a wrapper the exit code systemd sees is the wrapper's, so only a main process stops itself.
  const wrapped = running !== unit.mainPid;
  const how = running && !wrapped ? selfRestart(unit) : undefined;
  let gapMs = 0;
  if (root) {
    mark();
    const r = run('systemctl', ['restart', UNIT]);
    if (r.code !== 0) throw new Error(`systemctl restart ${UNIT} failed: ${r.out || `exit ${r.code}`}`);
  } else if (how === 'clean' || (how === 'code' && restartExitOffered(STATE_DIR, running))) {
    mark();
    if (how === 'code') askRestartExit(STATE_DIR, running);
    signal(running);
    gapMs = unit.restartMs;
    // Past the 20 s after which a stop that hangs exits anyway (daemon.ts).
    for (let i = 0; i < 100 && pidAlive(running); i++) await wait(250);
    if (pidAlive(running)) throw new Error(`daemon ${running} did not stop within 25s. As root: ${ROOT_RESTART}`);
    console.log(`stopped ${running}; systemd starts it again${unit.restartMs ? ` in ${Math.ceil(unit.restartMs / 1000)}s` : ''}`);
  } else {
    // The rule must name the command as it is run here. `-l` only asks; sudo's own refusal starts with "sudo:".
    const allowed = run('sudo', ['-n', '-l', 'systemctl', 'restart', UNIT]).code === 0;
    if (allowed) mark();
    const r = allowed ? run('sudo', ['-n', 'systemctl', 'restart', UNIT]) : undefined;
    if (r && r.code !== 0 && !/^sudo:/m.test(r.out)) throw new Error(`${ROOT_RESTART} failed: ${r.out || `exit ${r.code}`}`);
    if (!r || r.code !== 0) {
      if (allowed) clearRestart(STATE_DIR);
      const why = !running ? 'the daemon is not running, and only root can start it'
        : how === 'code' ? 'the running daemon is of a version that cannot ask systemd for a restart by itself'
          : wrapped ? 'the unit starts the daemon through another process, so its exit code might not reach systemd'
          : unit.restartMs > LONGEST_GAP_MS ? 'the unit waits too long (RestartSec=) before it starts a stopped daemon again'
          : unit.exitRules ? 'the unit has exit status rules of its own, so a daemon that stops might not come back'
            : `the unit has Restart=${unit.restart}, so a daemon that stops does not come back`;
      throw new Error(`the systemd system unit ${unit.file} runs this daemon, and this user may not restart it: ${why}. Nothing was stopped. As root: ${ROOT_RESTART}`);
    }
  }
  for (let end = Date.now() + gapMs + 30_000; Date.now() < end;) {
    const now = readPid(pidFile);
    if (now && now !== running && pidAlive(now)) {
      // Only the unit's own daemon is a restart: systemd knows the main pid before that process can write its file.
      const o = (deps.owner ?? daemonOwner)();
      if (o.kind === 'system' && unitHolds(o.unit, now, of)) { clearRestart(STATE_DIR); console.log(`angelia is up under the system unit ${UNIT}, pid ${now}`); return; }
      // The file may still hold what it held before, a pid a crash left that some other process has now.
      if (o.kind === 'system' && now !== old && isDaemonPid(now)) throw new Error(`another daemon (pid ${now}) took the place of the one of the system unit ${unit.file} during the restart. Stop it, then restart the unit.\n${cleanUp(now)}`);
    }
    await wait(250);
  }
  throw new Error(`the system unit did not bring the daemon up. See: systemctl status ${UNIT}. As root: ${ROOT_RESTART}`);
}

/** Written by the daemon before a /restart, read and removed by the daemon that replaces it, so the
 *  chat that asked hears the restart finished. Older than ten minutes is stale and ignored. */
export const RESTART_NOTE = 'restart-note.json';
/** Written by a /restart that failed; read by the daemon that launched it, if that one still runs. */
export const RESTART_ERROR = 'restart-error.txt';
const NOTE_TTL_MS = 10 * 60_000;

/** Who runs the restarter of a /restart. `user-unit`: a transient unit of its own. `system-unit`: a plain child
 *  in the daemon's cgroup; it dies with the daemon it stops, and by then systemd holds the restart. */
export type ChatRestartWay = { kind: 'user-unit' | 'system-unit' | 'detached' } | { kind: 'refuse'; why: string };
export function chatRestartWay(owner: Owner, inService = inServiceCgroup()): ChatRestartWay {
  if (owner.kind === 'unknown') return { kind: 'refuse', why: userUnitRefusal(owner)! };
  if (owner.kind === 'system') return { kind: 'system-unit' };
  return { kind: inService && owner.kind === 'user' ? 'user-unit' : 'detached' };
}

/**
 * /restart from a chat. The one thing that must not happen is what `/sh angelia restart` would do:
 * run the restart as a child of the daemon it stops, so it dies with it and nothing starts again.
 * So the restart runs in its own session (detached: setsid), and survives its parent's exit. The
 * caller has already checked the routing table; a table that does not load never gets this far.
 */
export function launchChatRestart(key: string, configPath: string, onFail: (why: string) => void, stateDir = STATE_DIR, way: ChatRestartWay = chatRestartWay(daemonOwner(stateDir))): void {
  if (way.kind === 'refuse') { onFail(way.why); return; }
  writeFileSync(join(stateDir, RESTART_NOTE), JSON.stringify({ key, at: new Date().toISOString() }));
  try { unlinkSync(join(stateDir, RESTART_ERROR)); } catch {}
  const env = { ...process.env };
  for (const k of SESSION_ENV) delete env[k];
  const detached = (): ChildProcess => {
    // Opened here and closed once the child holds its own copy: the systemd path never needs it, and every
    // /restart must not leave one more descriptor open in the daemon.
    const out = openSync(join(stateDir, 'daemon.out'), 'a');
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [entry(), 'restart', '--from-daemon', configPath], {
        cwd: stateDir, env, detached: true, stdio: ['ignore', out, out],
      });
    } finally { closeSync(out); }
    watchChatRestart(child, onFail, stateDir, { signalIsSuccess: way.kind === 'system-unit' });
    child.unref();
    return child;
  };
  // Only the service's own daemon: one started by hand from an agent's shell is in that shell's scope,
  // and a restarter unit would kill the detached daemon it starts when that scope ends.
  if (way.kind !== 'user-unit') { detached(); return; }
  // Under systemd the service's KillMode kills every process it started, setsid or not, so the
  // restarter is a transient unit of its own. --wait: the client exits with the restart's own code,
  // so a failed restart still reaches the chat; a successful one kills the client with the daemon.
  const child = spawn('systemd-run', restartUnitArgv({ node: process.execPath, entry: entry(), config: configPath, stateDir, env }), { stdio: 'ignore' });
  // No fallback to the detached spawn here: inside the service's cgroup that restarter would be killed by its own
  // `systemctl stop`, and Restart=on-failure does not start a unit after a stop, so the daemon would stay down.
  // Failing keeps this daemon up and tells the chat why.
  child.once('error', (e: NodeJS.ErrnoException) => {
    try { unlinkSync(join(stateDir, RESTART_NOTE)); } catch {}
    onFail(e.code === 'ENOENT'
      ? 'systemd-run not found: a restart from inside the service would stop the daemon for good, so it keeps running. Run angelia restart from your own shell'
      : `could not start the restart: ${e.message}`);
  });
  watchChatRestart(child, onFail, stateDir, { signalIsSuccess: true });
}

/** The `systemd-run` argv that runs `angelia restart --from-daemon` as its own transient unit, outside
 *  the daemon's cgroup. Output goes to daemon.out as the service's does (verbatim: `systemd-run -p` stores it
 *  as given, so `%` is not doubled as in the unit file), and only the variables the restarter needs are carried: the new
 *  daemon reads ~/.angelia/env itself, and nothing secret belongs on a command line. systemd-run expands `$VAR`
 *  in the arguments of the command it runs, so `$` is doubled in those words (not in the program path, which is never
 *  expanded); `-p` and `--setenv` values are taken as given. */
export function restartUnitArgv(o: { node: string; entry: string; config: string; stateDir: string; env: NodeJS.ProcessEnv; now?: number }): string[] {
  const log = `append:${o.stateDir}/daemon.out`;
  const setenv = ['PATH', 'HOME', 'LANG', 'ANGELIA_STATE_DIR', 'XDG_RUNTIME_DIR'].flatMap((k) => (o.env[k] ? [`--setenv=${k}=${o.env[k]}`] : []));
  return ['--user', '--wait', '--collect', '--quiet', `--unit=angelia-restart-${o.now ?? Date.now()}`,
    '-p', `StandardOutput=${log}`, '-p', `StandardError=${log}`, `--working-directory=${o.stateDir}`, ...setenv,
    // argv[0] is still $-expanded at exec; only the program path is not. Cosmetic: the ps name, a journal 'unset variable' line.
    o.node, ...[o.entry, 'restart', '--from-daemon', o.config].map((w) => w.replace(/\$/g, '$$$$'))];
}

/**
 * A /restart that succeeds kills this daemon, so only a failure is ever seen here: the restart
 * refused (a table that is not the service's), or the old daemon would not stop. Then this daemon is
 * still the one running and the chat that asked must hear it, not wait for a "back up" that never
 * comes. The note is dropped too, so a later start does not announce a restart nobody finished.
 */
export function watchChatRestart(child: Pick<ChildProcess, 'once'>, onFail: (why: string) => void, stateDir = STATE_DIR, o: { signalIsSuccess?: boolean } = {}): void {
  child.once('exit', (code: number | null, signal: string | null) => {
    // Under systemd the `systemd-run --wait` client is in this daemon's cgroup: a good restart stops the
    // service and the client dies by signal, while a failed one leaves the daemon up and exits non-zero.
    if (code === 0 || (o.signalIsSuccess && code === null)) return;
    let why = '';
    try { why = readFileSync(join(stateDir, RESTART_ERROR), 'utf8').trim(); unlinkSync(join(stateDir, RESTART_ERROR)); } catch {}
    try { unlinkSync(join(stateDir, RESTART_NOTE)); } catch {}
    onFail(why || (signal ? `the restart was killed by ${signal}` : `the restart exited with code ${code}`));
  });
}

export function takeRestartNote(stateDir = STATE_DIR, now = Date.now()): { key: string } | undefined {
  const path = join(stateDir, RESTART_NOTE);
  let note: { key?: string; at?: string };
  try { note = JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; }
  try { unlinkSync(path); } catch {}
  if (!note.key || !note.at || now - Date.parse(note.at) > NOTE_TTL_MS) return undefined;
  return { key: note.key };
}

function readPid(path: string): number {
  try { return Number(readFileSync(path, 'utf8').trim()) || 0; } catch { return 0; }
}


/** The config the daemon was last started with, recorded in status.json. */
/**
 * The table the new daemon will start with, as an absolute path: the one checked before anything
 * stops must be that one. Under launchd it is the plist's, even when /restart passes the running
 * daemon's own table (after `angelia service install <new table>` those differ, on purpose). A
 * daemon started by hand gets the table given, else the one the running daemon uses; it is spawned
 * in the state folder, so a relative path is resolved here, once.
 */
export function startTable(given: string | undefined, prog: ServiceProgram | undefined, last: string | undefined): string {
  return resolve(configPath(prog?.config ?? given ?? last));
}

function lastConfig(): string | undefined {
  try {
    const s = JSON.parse(readFileSync(join(STATE_DIR, 'status.json'), 'utf8')) as { config?: string };
    return s.config && existsSync(s.config) ? s.config : undefined;
  } catch { return undefined; }
}

function ancestors(pid: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < 10 && pid > 1; i++) {
    const r = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' });
    const parent = Number((r.stdout ?? '').trim());
    if (!parent) break;
    out.push(parent);
    pid = parent;
  }
  return out;
}

/** SIGTERM to a daemon that may already be on its way out (the service stop sent one first): gone
 *  is fine, anything else is not. */
function signal(pid: number): void {
  try { process.kill(pid, 'SIGTERM'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
}
