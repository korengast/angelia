import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// STATE_DIR is read when daemon.js is first imported, so it is set before the imports below.
const state = mkdtempSync(join(tmpdir(), 'angelia-owner-'));
process.env.ANGELIA_STATE_DIR = state;
delete process.env.ANGELIA_SESSION_KEY;
const { daemonOwner, shownEnv, spanMs, SHOW_ARGS } = await import('../src/daemon/owner.js');
const { serviceCommand, serviceStart } = await import('../src/daemon/service.js');
const { chatRestartWay, launchChatRestart, restartCommand, selfRestart } = await import('../src/daemon/restart.js');
const { rootOwnedCode, updateCommand } = await import('../src/daemon/update.js');
const { serviceWanted } = await import('../src/daemon/watchdog-cli.js');
const { askRestartExit, markRunning, offerRestartExit, restartExitOffered, stopExitCode, RESTART_EXIT } = await import('../src/daemon/watchdog.js');
type Owner = ReturnType<typeof daemonOwner>;

const me = { username: 'angelia', uid: 1001, homedir: '/home/angelia' };
/** `systemctl show`, in the shape systemd prints it. */
const show = (o: Record<string, string> = {}): string => Object.entries({
  Restart: 'on-failure', RestartUSec: '10s', RestartPreventExitStatus: '', SuccessExitStatus: '', MainPID: '0', Result: 'success',
  ExecStart: '{ path=/usr/bin/node ; argv[]=/usr/bin/node /opt/angelia/cli.js daemon /etc/angelia/routing.yaml ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }',
  Environment: `PATH=/usr/bin HOME=/home/angelia ANGELIA_STATE_DIR=${state}`, User: 'angelia', LoadState: 'loaded', ActiveState: 'active',
  FragmentPath: '/etc/systemd/system/angelia.service', UnitFileState: 'enabled', ...o,
}).map(([k, v]) => `${k}=${v}`).join('\n');
const NONE = 'Restart=no\nMainPID=0\nLoadState=not-found\nActiveState=inactive\nFragmentPath=\nUnitFileState=';
const own = (out: string, o: { code?: number; user?: boolean; dir?: string; homeOf?: (u: string) => string | undefined; booted?: boolean; platform?: NodeJS.Platform } = {}): Owner =>
  daemonOwner(o.dir ?? state, { platform: o.platform ?? 'linux', booted: () => o.booted ?? true, me, homeOf: o.homeOf ?? (() => undefined), userInstalled: () => o.user ?? false,
    run: (args) => { assert.deepEqual(args, SHOW_ARGS); return { code: o.code ?? 0, out }; } });

test('owner: a system unit owns the daemon while active, failed, restarting or stopped but enabled, also beside a user unit', () => {
  for (const s of [{}, { ActiveState: 'failed', Result: 'exit-code' }, { ActiveState: 'activating' }, { ActiveState: 'inactive' }, { UnitFileState: 'disabled' }])
    for (const user of [false, true]) assert.equal(own(show(s), { user }).kind, 'system', JSON.stringify(s));
  const o = own(show({ MainPID: '42' }));
  assert.ok(o.kind === 'system');
  assert.deepEqual([o.unit.mainPid, o.unit.restart, o.unit.restartMs, o.unit.user], [42, 'on-failure', 10_000, 'angelia']);
  assert.deepEqual(o.unit.program, { node: '/usr/bin/node', entry: '/opt/angelia/cli.js', config: '/etc/angelia/routing.yaml', stateDir: state });
});

test('owner: user only, none, a disabled stopped unit, a masked one, and a machine without systemd', () => {
  assert.equal(own(NONE, { user: true }).kind, 'user');
  assert.equal(own(NONE).kind, 'none');
  assert.equal(own(show({ ActiveState: 'inactive', UnitFileState: 'disabled' }), { user: true }).kind, 'user');
  assert.equal(own(show({ LoadState: 'masked', ActiveState: 'inactive', UnitFileState: 'masked' })).kind, 'none');
  assert.equal(own('boom', { code: 1, booted: false }).kind, 'none');
});

test('owner: a check that fails is unknown, never "none"', () => {
  for (const o of [own('Failed to connect to bus: Permission denied', { code: 1, user: true }), own('', { code: 0 }), own('', { code: 1 }), own(show({ LoadState: 'bad-setting' }))]) assert.equal(o.kind, 'unknown');
  const o = own('Failed to connect to bus: Permission denied', { code: 1 });
  assert.ok(o.kind === 'unknown' && /Permission denied/.test(o.why));
});

test("owner: another user's or another instance's system unit is not ours", () => {
  const other = { User: 'bob', Environment: 'PATH=/usr/bin' };
  assert.equal(own(show(other), { homeOf: () => '/home/bob', user: true }).kind, 'user');
  assert.equal(own(show(other)).kind, 'none', 'a user nobody knows');
  assert.equal(own(show({ Environment: 'ANGELIA_STATE_DIR=/srv/second' })).kind, 'none', 'same user, another state folder');
  // The default folder: the unit names none, so it is its user's ~/.angelia, by name or by uid.
  for (const User of ['angelia', '1001']) assert.equal(own(show({ User, Environment: '' }), { dir: '/home/angelia/.angelia' }).kind, 'system');
  assert.equal(own(show({ User: '', Environment: '' }), { dir: '/home/angelia/.angelia', homeOf: () => '/root' }).kind, 'none', 'no User= is root');
  // Root asks about the instance of the unit's user.
  assert.equal(own(show({ User: 'bob' })).kind, 'system', 'the state folder decides');
  assert.equal(own(show({ Environment: '', EnvironmentFiles: '/etc/angelia.env (ignore_errors=no)' })).kind, 'unknown', 'the folder may be named in a file we do not read');
  const link = join(mkdtempSync(join(tmpdir(), 'angelia-l-')), 'state');
  symlinkSync(state, link);
  assert.equal(own(show({ Environment: `ANGELIA_STATE_DIR=${link}` })).kind, 'system', 'through a link');
});

test('owner: macOS never asks systemctl', () => {
  const ask = (user: boolean) => daemonOwner(state, { platform: 'darwin', booted: () => { throw new Error('asked'); }, run: () => { throw new Error('asked'); }, userInstalled: () => user }).kind;
  assert.deepEqual([ask(true), ask(false)], ['user', 'none']);
});

test('what systemctl show prints is read back: quoted variables and time spans', () => {
  assert.deepEqual(shownEnv(`A=1 "B=two words" C="x y" 'D=q'`), { A: '1', B: 'two words', C: 'x y', D: 'q' });
  assert.deepEqual([spanMs('10s'), spanMs('1min 30s'), spanMs('100ms'), spanMs('infinity')], [10_000, 90_000, 100, 0]);
});

const sys = (o: Record<string, string> = {}): Owner => own(show(o));
const unknown: Owner = { kind: 'unknown', why: 'no bus' };

test('service install and every start of the user unit refuse beside a system unit, --force too, and when the check fails', async () => {
  for (const args of [['install'], ['install', '--force']]) {
    await assert.rejects(serviceCommand(args, () => sys()), /system unit \/etc\/systemd\/system\/angelia\.service .*not installed or started/);
    await assert.rejects(serviceCommand(args, () => unknown), /could not tell .*no bus/);
  }
  assert.throws(() => serviceStart('/nowhere', sys()), /not installed or started/);
  assert.throws(() => serviceStart('/nowhere', unknown), /could not tell/);
});

test('/restart from a chat: never a user unit under a system owner, refused when the check fails', () => {
  assert.equal(chatRestartWay(sys(), true).kind, 'system-unit');
  assert.equal(chatRestartWay({ kind: 'user' }, true).kind, 'user-unit');
  assert.equal(chatRestartWay({ kind: 'user' }, false).kind, 'detached');
  assert.equal(chatRestartWay({ kind: 'none' }, true).kind, 'detached');
  const said: string[] = [];
  launchChatRestart('k', '/c.yaml', (w) => said.push(w), state, chatRestartWay(unknown, true));
  assert.match(said[0], /could not tell/);
  assert.equal(existsSync(join(state, 'restart-note.json')), false);
});

test('which exits a unit answers with a new daemon', () => {
  const by = (restart: string, exitRules = false) => selfRestart({ restart, exitRules });
  assert.deepEqual(['always', 'on-success', 'on-failure', 'no', 'on-abnormal'].map((r) => by(r)), ['clean', 'clean', 'code', undefined, undefined]);
  assert.equal(by('always', true), undefined);
});

test('the restart exit code is for the pid that was asked, for a short while', () => {
  const s = mkdtempSync(join(tmpdir(), 'angelia-x-'));
  markRunning(s, 7);
  assert.equal(restartExitOffered(s, 7), false, 'a daemon that has not said so (an older one)');
  offerRestartExit(s, 7);
  assert.deepEqual([restartExitOffered(s, 7), restartExitOffered(s, 8)], [true, false]);
  assert.equal(stopExitCode(s, 7), 0, 'a plain stop');
  askRestartExit(s, 7, 1000);
  assert.deepEqual([stopExitCode(s, 7, 2000), stopExitCode(s, 8, 2000), stopExitCode(s, 7, 1000 + 10 * 60_000)], [RESTART_EXIT, 0, 0]);
});

// ---- the restart itself, against a stand-in daemon and a stand-in systemd ----

const table = join(state, 'routing.yaml');
writeFileSync(table, `profiles:\n  p: { cwd: ${state} }\nroutes: []\n`);
const pidFile = join(state, 'daemon.pid');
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
const root = join(import.meta.dirname, '..');
async function daemon(old = false): Promise<ChildProcess> {
  const c = spawn(process.execPath, ['--import', 'tsx', join(state, 'angelia-fake.mts'), 'daemon'], { cwd: root, stdio: 'ignore', env: { ...process.env, FAKE_OLD: old ? '1' : '' } });
  for (let i = 0; i < 150; i++) { try { if (readFileSync(pidFile, 'utf8') === String(c.pid)) return c; } catch { /* not yet */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('the stand-in daemon did not start');
}
/** Runs `angelia restart` under a unit with this Restart=, where `allow` says what sudo permits. */
async function rig(o: { restart: string; allow?: boolean; uid?: number; old?: boolean; stopped?: boolean; stray?: boolean; exitRules?: string }) {
  const calls: string[] = [];
  const kids: ChildProcess[] = [];
  let exit: number | null | undefined;
  const first = o.stopped ? undefined : await daemon(o.old);
  if (first) kids.push(first);
  else writeFileSync(pidFile, '0');
  // systemd: Restart= answers the exit of the main process.
  first?.once('exit', (code) => { exit = code; if (o.restart === 'always' || (o.restart === 'on-failure' && code !== 0)) void daemon().then((c) => kids.push(c)); });
  const exec = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'sudo' && !o.allow) return { code: 1, out: 'sudo: a password is required' };
    if (args.includes('-l')) return { code: 0, out: '/usr/bin/systemctl restart angelia.service' };
    first?.removeAllListeners('exit'); first?.kill('SIGKILL');
    void daemon().then((c) => kids.push(c));
    return { code: 0, out: '' };
  };
  let error = '';
  try {
    await restartCommand([table], { exec, uid: o.uid ?? 1001, owner: () => own(show({
      Restart: o.restart, RestartUSec: '100ms', MainPID: o.stray || !first ? '0' : String(first.pid), SuccessExitStatus: o.exitRules ?? '',
      ActiveState: o.stopped ? 'failed' : 'active', ExecStart: `{ path=/usr/bin/node ; argv[]=/usr/bin/node /opt/cli.js daemon ${table} ; ignore_errors=no }` })) });
  } catch (e) { error = (e as Error).message; }
  const same = !!first && first.exitCode === null && first.signalCode === null;
  for (const k of kids) { k.removeAllListeners('exit'); k.kill('SIGKILL'); }
  return { calls, error, exit, same };
}

test('restart, Restart=always: the daemon exits cleanly and systemd brings it back; no command is run', async () => {
  const r = await rig({ restart: 'always' });
  assert.deepEqual([r.error, r.exit, r.calls], ['', 0, []]);
});

test('restart, Restart=on-failure: the daemon exits with the restart code, so systemd brings it back', async () => {
  const r = await rig({ restart: 'on-failure' });
  assert.deepEqual([r.error, r.exit, r.calls], ['', RESTART_EXIT, []]);
});

test('restart with no permission stops nothing and names the root command', async () => {
  for (const o of [{ restart: 'no' }, { restart: 'on-failure', old: true }, { restart: 'always', exitRules: '75' }]) {
    const r = await rig(o);
    assert.match(r.error, /Nothing was stopped\. As root: sudo systemctl restart angelia\.service$/, JSON.stringify(o));
    assert.equal(r.same, true, 'the daemon still runs');
    assert.deepEqual(r.calls, ['sudo -n -l systemctl restart angelia.service'], 'asked, never tried');
  }
});

test('restart by sudo only where it is already allowed, also for a failed unit; root needs no sudo', async () => {
  const sudo = ['sudo -n -l systemctl restart angelia.service', 'sudo -n systemctl restart angelia.service'];
  assert.deepEqual(await rig({ restart: 'no', allow: true }).then((r) => [r.error, r.calls]), ['', sudo]);
  assert.deepEqual(await rig({ restart: 'always', stopped: true, allow: true }).then((r) => [r.error, r.calls]), ['', sudo]);
  assert.match((await rig({ restart: 'always', stopped: true })).error, /not running, and only root can start it/);
  assert.deepEqual(await rig({ restart: 'always', uid: 0 }).then((r) => [r.error, r.calls]), ['', ['systemctl restart angelia.service']]);
});

test('restart with a stray daemon beside the system unit, or a failed check, stops nothing', async () => {
  const r = await rig({ restart: 'always', stray: true, allow: true });
  assert.match(r.error, /is not the one of the system unit .*Nothing was stopped/);
  assert.deepEqual([r.same, r.calls], [true, []]);
  await assert.rejects(restartCommand([table], { owner: () => unknown, exec: () => { throw new Error('ran'); } }), /could not tell/);
});

test('the watchdog asks the system unit, not the user unit', () => {
  const s = mkdtempSync(join(tmpdir(), 'angelia-w-'));
  const no = () => false, asked = () => { throw new Error('asked the user unit'); };
  assert.equal(serviceWanted(sys({ ActiveState: 'failed', Result: 'exit-code' }), asked, s), true);
  assert.equal(serviceWanted(sys({ ActiveState: 'inactive' }), asked, s), false, 'stopped on purpose');
  assert.equal(serviceWanted({ kind: 'none' }, no, s), false);
  assert.equal(serviceWanted(unknown, no, s), false);
  markRunning(s);
  assert.equal(serviceWanted(sys({ ActiveState: 'inactive' }), asked, s), true, 'exited without a stop through Angelia');
  assert.equal(serviceWanted(unknown, no, s), true);
});

test('update: root-owned code is refused with the exact root steps; a copy the unit does not run too; macOS is not asked', () => {
  const pkg = (prefix: string) => {
    const d = join(prefix, 'lib', 'node_modules', 'angelia-gateway');
    mkdirSync(join(d, 'dist', 'cli'), { recursive: true });
    writeFileSync(join(d, 'package.json'), '{"name":"angelia-gateway"}');
    writeFileSync(join(d, 'dist', 'cli', 'cli.js'), '');
    return d;
  };
  const base = mkdtempSync('/tmp/angelia-u-'), theirs = pkg(join(base, 'opt')), mine = pkg(join(base, 'home'));
  const entry = join(theirs, 'dist', 'cli', 'cli.js');
  const o = sys({ ExecStart: `{ path=/usr/bin/node ; argv[]=/usr/bin/node ${entry} daemon /etc/r.yaml ; ignore_errors=no }` });
  const locked = (p: string) => !p.includes('/opt/');
  const said = rootOwnedCode(theirs, o, 'linux', locked)!;
  assert.match(said, /cannot write to .*Nothing was changed\. As root:/);
  const lines = said.split('\n');
  assert.match(lines[1], /^sudo env "PATH=\/usr\/bin:\$PATH" npm_config_prefix=\S+\/opt \/usr\/bin\/node \S+cli\.js update$/);
  assert.equal(lines[2], 'sudo systemctl restart angelia.service');
  assert.match(rootOwnedCode(mine, o, 'linux', locked)!, /cannot write to .*\/opt\//, 'the copy the unit runs decides, not the one on PATH');
  assert.match(rootOwnedCode(mine, o, 'linux', () => true)!, /runs the copy in .*\/opt\/.*would go to .*\/home\//);
  assert.equal(rootOwnedCode(theirs, o, 'linux', () => true), undefined);
  assert.equal(rootOwnedCode(theirs, { kind: 'user' }, 'linux', () => true), undefined);
  assert.match(rootOwnedCode(theirs, { kind: 'user' }, 'linux', locked)!, /Then restart the daemon/);
  assert.equal(rootOwnedCode(theirs, o, 'darwin', () => false), undefined);
});

test('angelia update under a system unit with root-owned code stops before it fetches or writes anything', { skip: process.getuid?.() === 0 ? 'root can write everywhere' : false }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'angelia-u-')), modules = join(base, 'lib', 'node_modules'), code = join(modules, 'angelia-gateway'), bin = join(base, 'bin');
  mkdirSync(join(code, 'dist', 'cli'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(code, 'package.json'), '{"name":"angelia-gateway"}');
  writeFileSync(join(code, 'dist', 'cli', 'cli.js'), '');
  for (const c of ['npm', 'git']) { writeFileSync(join(bin, c), `#!/bin/sh\necho "${c} $*" >> ${join(base, 'calls')}\necho ${modules}\n`); chmodSync(join(bin, c), 0o755); }
  for (const d of [code, modules]) chmodSync(d, 0o555);
  const was = { path: process.env.PATH, platform: process.platform };
  process.env.PATH = `${bin}:${was.path}`;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    await assert.rejects(updateCommand([], () => sys({ ExecStart: `{ path=/usr/bin/node ; argv[]=/usr/bin/node ${join(code, 'dist', 'cli', 'cli.js')} daemon /etc/r.yaml ; ignore_errors=no }` })), /Nothing was changed\. As root:/);
    assert.equal(readFileSync(join(base, 'calls'), 'utf8'), 'npm root -g\n', 'no clone, no build, no install');
  } finally {
    process.env.PATH = was.path;
    Object.defineProperty(process, 'platform', { value: was.platform });
    for (const d of [modules, code]) chmodSync(d, 0o755);
  }
});
