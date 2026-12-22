import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// STATE_DIR is read when daemon.js is first imported, so it is set before the imports below.
export const state = mkdtempSync(join(tmpdir(), 'angelia-owner-'));
process.env.ANGELIA_STATE_DIR = state;
delete process.env.ANGELIA_SESSION_KEY;
const { daemonOwner, SHOW_ARGS } = await import('../src/daemon/owner.js');
const { restartCommand } = await import('../src/daemon/restart.js');
export type Owner = ReturnType<typeof daemonOwner>;

export const me = { username: 'angelia', uid: 1001, homedir: '/srv/angelia' };
/** `systemctl show`, in the shape systemd prints it. */
export const show = (o: Record<string, string> = {}): string => Object.entries({
  Restart: 'on-failure', RestartUSec: '10s', RestartPreventExitStatus: '', SuccessExitStatus: '', MainPID: '0', Result: 'success',
  ExecStart: '{ path=/usr/bin/node ; argv[]=/usr/bin/node /opt/angelia/cli.js daemon /etc/angelia/routing.yaml ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }',
  Environment: `PATH=/usr/bin HOME=/srv/angelia ANGELIA_STATE_DIR=${state}`, User: 'angelia', LoadState: 'loaded', ActiveState: 'active',
  FragmentPath: '/etc/systemd/system/angelia.service', UnitFileState: 'enabled', ...o,
}).map(([k, v]) => `${k}=${v}`).join('\n');
export const NONE = 'Restart=no\nMainPID=0\nLoadState=not-found\nActiveState=inactive\nFragmentPath=\nUnitFileState=';
export const own = (out: string, o: { code?: number; user?: boolean; dir?: string; homeOf?: (u: string) => string | undefined; booted?: boolean; platform?: NodeJS.Platform; cgroupOf?: (pid: number) => string; isDaemon?: (pid: number) => boolean; uid?: number } = {}): Owner =>
  daemonOwner(o.dir ?? state, { platform: o.platform ?? 'linux', booted: () => o.booted ?? true, me: o.uid === undefined ? me : { ...me, username: 'someone', uid: o.uid }, isDaemon: o.isDaemon ?? (() => true), homeOf: o.homeOf ?? (() => undefined), userInstalled: () => o.user ?? false, cgroupOf: o.cgroupOf ?? (() => ''),
    run: (args) => { assert.deepEqual(args, SHOW_ARGS); return { code: o.code ?? 0, out }; } });

export const sys = (o: Record<string, string> = {}): Owner => own(show(o));
export const unknown: Owner = { kind: 'unknown', why: 'no bus' };
export const SYSTEM_CG = '0::/system.slice/angelia.service', USER_CG = '0::/user.slice/user-1001.slice/user@1001.service/app.slice/angelia.service';

// ---- the restart itself, against a stand-in daemon and a stand-in systemd ----

export const table = join(state, 'routing.yaml');
writeFileSync(table, `profiles:\n  p: { cwd: ${state} }\nroutes: []\n`);
export const pidFile = join(state, 'daemon.pid');
const watchdogJs = join(import.meta.dirname, '..', 'src', 'daemon', 'watchdog.ts');
// The real one's part in this: its pid file, its offer, and the exit code it stops with.
writeFileSync(join(state, 'angelia-fake.mts'), `
import { writeFileSync } from 'node:fs';
import { offerRestartExit, stopExitCode } from ${JSON.stringify(watchdogJs)};
process.on('SIGTERM', () => process.exit(stopExitCode(${JSON.stringify(state)})));
if (process.env.FAKE_OLD !== '1') offerRestartExit(${JSON.stringify(state)});
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
export const root = join(import.meta.dirname, '..');
/** `born` hears of the process at once, as systemd knows its main pid at the fork, before the pid file is there. */
export async function daemon(old = false, born: (c: ChildProcess) => void = () => {}): Promise<ChildProcess> {
  const c = spawn(process.execPath, ['--import', 'tsx', join(state, 'angelia-fake.mts'), 'daemon'], { cwd: root, stdio: 'ignore', env: { ...process.env, FAKE_OLD: old ? '1' : '' } });
  born(c);
  for (let i = 0; i < 150; i++) { try { if (readFileSync(pidFile, 'utf8') === String(c.pid)) return c; } catch { /* not yet */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('the stand-in daemon did not start');
}
/** Runs `angelia restart` under a unit with this Restart=, where `allow` says what sudo permits. */
export async function rig(o: { restart: string; allow?: boolean; uid?: number; old?: boolean; stopped?: boolean; stray?: boolean; exitRules?: string; leftover?: boolean; stale?: number; thief?: boolean; wrapper?: boolean; cgroup?: string }) {
  const calls: string[] = [];
  const kids: ChildProcess[] = [];
  let exit: number | null | undefined;
  const first = o.stopped ? undefined : await daemon(o.old);
  if (first) kids.push(first);
  else writeFileSync(pidFile, String(o.stale ?? 0));
  // systemd: Restart= answers the exit of the main process.
  first?.once('exit', (code) => { exit = code; if (o.restart === 'always' || (o.restart === 'on-failure' && code !== 0)) void daemon(false, (c) => kids.push(c)).catch(() => { /* the restart reports it */ }); });
  const exec = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'sudo' && !o.allow) return { code: 1, out: 'sudo: a password is required' };
    if (args.includes('-l')) return { code: 0, out: '/usr/bin/systemctl restart angelia.service' };
    first?.removeAllListeners('exit'); first?.kill('SIGKILL');
    void daemon(false, (c) => kids.push(c)).catch(() => { /* the restart reports it */ });
    return { code: 0, out: '' };
  };
  let error = '';
  try {
    await restartCommand([table], { exec, uid: o.uid ?? 1001, userUnitOn: () => o.leftover ?? false, cgroupOf: () => o.cgroup ?? '', owner: () => own(show({
      Restart: o.restart, RestartUSec: '100ms', ControlGroup: o.wrapper ? '/system.slice/angelia.service' : '',
      // systemd's main process: the first one, then the one it started (not a thief's).
      MainPID: o.stray || !first && kids.length === 0 ? '0' : o.wrapper ? '1' : o.thief && kids.length > 1 ? '0' : String(kids.at(-1)!.pid), SuccessExitStatus: o.exitRules ?? '',
      ActiveState: o.stopped ? 'failed' : 'active', ExecStart: `{ path=/usr/bin/node ; argv[]=/usr/bin/node /opt/cli.js daemon ${table} ; ignore_errors=no }` }), { cgroupOf: () => o.cgroup ?? '' }) });
  } catch (e) { error = (e as Error).message; }
  const same = !!first && first.exitCode === null && first.signalCode === null;
  for (const k of kids) { k.removeAllListeners('exit'); k.kill('SIGKILL'); }
  return { calls, error, exit, same };
}

