import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// STATE_DIR is read when daemon.js is first imported, so it is set before the imports below.
const state = mkdtempSync(join(tmpdir(), 'angelia-owner-'));
process.env.ANGELIA_STATE_DIR = state;
delete process.env.ANGELIA_SESSION_KEY;
const { daemonOwner, inUserUnit, mayAddWatchdog, shownEnv, spanMs, unitHolds, userUnitOn, yieldsToSystemUnit, SHOW_ARGS } = await import('../src/daemon/owner.js');
const { serviceCommand, serviceStart } = await import('../src/daemon/service.js');
const { chatRestartWay, launchChatRestart, restartCommand, selfRestart } = await import('../src/daemon/restart.js');
const { rootOwnedCode, updateCommand } = await import('../src/daemon/update.js');
const { serviceWanted } = await import('../src/daemon/watchdog-cli.js');
const { askRestartExit, markRunning, offerRestartExit, restartExitOffered, stopExitCode, RESTART_EXIT } = await import('../src/daemon/watchdog.js');
type Owner = ReturnType<typeof daemonOwner>;

const me = { username: 'angelia', uid: 1001, homedir: '/srv/angelia' };
/** `systemctl show`, in the shape systemd prints it. */
const show = (o: Record<string, string> = {}): string => Object.entries({
  Restart: 'on-failure', RestartUSec: '10s', RestartPreventExitStatus: '', SuccessExitStatus: '', MainPID: '0', Result: 'success',
  ExecStart: '{ path=/usr/bin/node ; argv[]=/usr/bin/node /opt/angelia/cli.js daemon /etc/angelia/routing.yaml ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }',
  Environment: `PATH=/usr/bin HOME=/srv/angelia ANGELIA_STATE_DIR=${state}`, User: 'angelia', LoadState: 'loaded', ActiveState: 'active',
  FragmentPath: '/etc/systemd/system/angelia.service', UnitFileState: 'enabled', ...o,
}).map(([k, v]) => `${k}=${v}`).join('\n');
const NONE = 'Restart=no\nMainPID=0\nLoadState=not-found\nActiveState=inactive\nFragmentPath=\nUnitFileState=';
const own = (out: string, o: { code?: number; user?: boolean; dir?: string; homeOf?: (u: string) => string | undefined; booted?: boolean; platform?: NodeJS.Platform; cgroupOf?: (pid: number) => string } = {}): Owner =>
  daemonOwner(o.dir ?? state, { platform: o.platform ?? 'linux', booted: () => o.booted ?? true, me, homeOf: o.homeOf ?? (() => undefined), userInstalled: () => o.user ?? false, cgroupOf: o.cgroupOf ?? (() => ''),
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
  assert.equal(own(show(other), { homeOf: () => '/srv/bob', user: true }).kind, 'user');
  assert.equal(own(show(other)).kind, 'none', 'a user nobody knows');
  assert.equal(own(show({ Environment: 'ANGELIA_STATE_DIR=/srv/second' })).kind, 'none', 'same user, another state folder');
  // The default folder: the unit names none, so it is its user's ~/.angelia, by name or by uid.
  for (const User of ['angelia', '1001']) assert.equal(own(show({ User, Environment: '' }), { dir: '/srv/angelia/.angelia' }).kind, 'system');
  assert.equal(own(show({ User: '', Environment: '' }), { dir: '/srv/angelia/.angelia', homeOf: () => '/root' }).kind, 'none', 'no User= is root');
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
  assert.deepEqual([spanMs('10s'), spanMs('1min 30s'), spanMs('100ms'), spanMs('infinity'), spanMs('1d 2h'), spanMs('1month'), spanMs('1w'), spanMs('')], [10_000, 90_000, 100, Infinity, 93_600_000, 30.44 * 86_400_000, 604_800_000, 0]);
});

const sys = (o: Record<string, string> = {}): Owner => own(show(o));
const unknown: Owner = { kind: 'unknown', why: 'no bus' };

test('service install and every start of the user unit refuse beside a system unit, --force too, and when the check fails', async () => {
  for (const args of [['install'], ['install', '--force']]) {
    await assert.rejects(serviceCommand(args, () => sys()), /system unit \/etc\/systemd\/system\/angelia\.service .*not installed or started/);
    await assert.rejects(serviceCommand(args, () => unknown), /could not tell .*no bus/);
  }
  assert.throws(() => serviceStart(sys(), '/nowhere'), /not installed or started/);
  assert.throws(() => serviceStart(unknown, '/nowhere'), /could not tell/);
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
  const by = (restart: string, exitRules = false, restartMs = 10_000) => selfRestart({ restart, exitRules, restartMs });
  assert.deepEqual(['always', 'on-success', 'on-failure', 'no', 'on-abnormal'].map((r) => by(r)), ['clean', 'clean', 'code', undefined, undefined]);
  assert.equal(by('always', true), undefined);
  assert.deepEqual([by('always', false, Infinity), by('always', false, 86_400_000)], [undefined, undefined], 'nobody waits a day for the daemon');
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
/** `born` hears of the process at once, as systemd knows its main pid at the fork, before the pid file is there. */
async function daemon(old = false, born: (c: ChildProcess) => void = () => {}): Promise<ChildProcess> {
  const c = spawn(process.execPath, ['--import', 'tsx', join(state, 'angelia-fake.mts'), 'daemon'], { cwd: root, stdio: 'ignore', env: { ...process.env, FAKE_OLD: old ? '1' : '' } });
  born(c);
  for (let i = 0; i < 150; i++) { try { if (readFileSync(pidFile, 'utf8') === String(c.pid)) return c; } catch { /* not yet */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('the stand-in daemon did not start');
}
/** Runs `angelia restart` under a unit with this Restart=, where `allow` says what sudo permits. */
async function rig(o: { restart: string; allow?: boolean; uid?: number; old?: boolean; stopped?: boolean; stray?: boolean; exitRules?: string; leftover?: boolean; thief?: boolean; wrapper?: boolean; cgroup?: string }) {
  const calls: string[] = [];
  const kids: ChildProcess[] = [];
  let exit: number | null | undefined;
  const first = o.stopped ? undefined : await daemon(o.old);
  if (first) kids.push(first);
  else writeFileSync(pidFile, '0');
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
  assert.match(lines[1], /^sudo env PATH=\/usr\/bin:"\$PATH" npm_config_prefix=\S+\/opt \/usr\/bin\/node \S+cli\.js update$/);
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

// ---- the review of PR #117 ----

const SYSTEM_CG = '0::/system.slice/angelia.service', USER_CG = '0::/user.slice/user-1001.slice/user@1001.service/app.slice/angelia.service';

test('M1: a new daemon that is not the system unit\'s is no restart: it fails and says how to stop it', async () => {
  const r = await rig({ restart: 'always', thief: true, cgroup: USER_CG });
  assert.match(r.error, /another daemon \(pid \d+\) took the place/);
  assert.match(r.error, /As angelia:\nsystemctl --user disable --now angelia\.service\nThen as root:\nsudo systemctl restart angelia\.service$/);
});

test('M1: an enabled user unit beside the system unit stops the restart before the daemon does', async () => {
  const r = await rig({ restart: 'always', leftover: true, allow: true });
  assert.match(r.error, /Nothing was stopped\. As angelia: systemctl --user disable --now angelia\.service/);
  assert.deepEqual([r.same, r.calls], [true, []]);
});

test('M1: a user-unit daemon gives way only to a system unit that surely owns the folder and does not hold it', () => {
  const up = sys({ MainPID: '42', ControlGroup: '/system.slice/angelia.service' });
  assert.equal(yieldsToSystemUnit(up, 7, () => USER_CG), true);
  assert.equal(yieldsToSystemUnit(up, 42, () => SYSTEM_CG), false, 'the unit\'s main process');
  assert.equal(yieldsToSystemUnit(up, 43, () => SYSTEM_CG), false, 'its child behind a wrapper');
  assert.equal(yieldsToSystemUnit(up, 7, () => '0::/user.slice/session-1.scope'), false, 'started by hand: as before');
  assert.equal(yieldsToSystemUnit(sys({ MainPID: '7' }), 7, () => USER_CG), false);
  for (const o of [unknown, { kind: 'user' }, { kind: 'none' }] as Owner[]) assert.equal(yieldsToSystemUnit(o, 7, () => USER_CG), false, o.kind);
});

test('M1: runDaemon exits 0 there and leaves the pid file alone; with an unknown owner it starts as before', () => {
  const src = (f: string) => JSON.stringify(join(root, 'src', 'daemon', f));
  const start = (owner: Owner) => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-y-'));
    const script = join(dir, 'go.mts');
    writeFileSync(script, `import { runDaemon } from ${src('daemon.ts')};\nawait runDaemon('/no/table.yaml', { owner: () => (${JSON.stringify(owner)}), cgroupOf: () => ${JSON.stringify(USER_CG)} });\n`);
    const r = spawnSync(process.execPath, ['--import', 'tsx', script], { cwd: root, encoding: 'utf8', timeout: 15_000, env: { ...process.env, ANGELIA_STATE_DIR: dir } });
    return { code: r.status, out: r.stdout + r.stderr, pid: existsSync(join(dir, 'daemon.pid')) };
  };
  const y = start(sys({ MainPID: '1' }));
  assert.deepEqual([y.code, y.pid], [0, false], y.out);
  assert.match(y.out, /user unit does not start/);
  const n = start(unknown);
  assert.equal(n.pid, true, 'it went on to its own start');
  assert.doesNotMatch(n.out, /user unit does not start/);
});

test('M1: a user unit counts when it is enabled on disk (no bus needed) or running, and only for this instance', () => {
  const home = mkdtempSync(join(tmpdir(), 'angelia-h-')), dir = join(home, '.config', 'systemd', 'user');
  const no = () => ({ code: 1, out: 'Failed to connect to bus' });
  assert.equal(userUnitOn(state, home, no), false, 'no unit');
  mkdirSync(join(dir, 'default.target.wants'), { recursive: true });
  writeFileSync(join(dir, 'angelia.service'), `# angelia: ${JSON.stringify({ config: '/c', node: '/n', entry: '/e', stateDir: state })}\n`);
  assert.equal(userUnitOn(state, home, no), false, 'on disk only');
  for (const [out, on] of [['active', true], ['activating', true], ['inactive', false]] as const) assert.equal(userUnitOn(state, home, (a) => { assert.deepEqual(a, ['is-active', 'angelia.service']); return { code: 3, out }; }), on, out);
  symlinkSync(join(dir, 'angelia.service'), join(dir, 'default.target.wants', 'angelia.service'));
  assert.equal(userUnitOn(state, home, no), true);
  assert.equal(userUnitOn('/srv/other', home, no), false);
});

test('M2: the user-unit restart decides the owner once: a check that would fail after the stop cannot leave it down', async () => {
  const first = await daemon();
  const asked: string[] = [];
  let next: ChildProcess | undefined;
  const owner = (): Owner => { asked.push('owner'); return asked.length === 1 ? { kind: 'user' } : unknown; };
  const svc = { start: () => { void daemon().then((c) => { next = c; }); } } as unknown as Parameters<typeof serviceStart>[2];
  try {
    await restartCommand([table], { owner, service: {
      program: () => ({ node: '/n', entry: '/e', config: table, stateDir: state }), stop: () => { first.kill('SIGTERM'); }, start: (o) => serviceStart(o, '/nowhere', svc), loaded: () => true,
    } });
    assert.deepEqual(asked, ['owner']);
    assert.notEqual(readFileSync(pidFile, 'utf8'), String(first.pid), 'a new daemon came up');
  } finally { first.kill('SIGKILL'); await new Promise((r) => setTimeout(r, 200)); next?.kill('SIGKILL'); }
});

test('L1: a unit that sets its folder in a wrapper script is known by the daemon that runs in it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-p-'));
  writeFileSync(join(dir, 'daemon.pid'), '77');
  const wrap = { Environment: 'PATH=/usr/bin', ControlGroup: '/system.slice/angelia.service' };
  assert.equal(own(show({ ...wrap, MainPID: '77' }), { dir, user: true }).kind, 'system', 'its main process');
  assert.equal(own(show({ ...wrap, MainPID: '70' }), { dir, user: true, cgroupOf: () => SYSTEM_CG }).kind, 'system', 'a child in its cgroup');
  assert.equal(own(show({ ...wrap, MainPID: '70' }), { dir, user: true, cgroupOf: () => USER_CG }).kind, 'user');
  assert.equal(unitHolds({ mainPid: 0, cgroup: '' }, 0), false, 'nothing runs');
});

test('L4: the extra daemon\'s command is for the user, and is kill unless the user unit runs it; a wrapped daemon is not extra', async () => {
  const hand = await rig({ restart: 'always', stray: true });
  assert.match(hand.error, /As angelia:\nkill \d+\nThen as root:\nsudo systemctl restart/);
  assert.doesNotMatch(hand.error, /--user/);
  assert.match((await rig({ restart: 'always', stray: true, cgroup: USER_CG })).error, /As angelia:\nsystemctl --user disable --now angelia\.service\nThen as root:/);
  const wrapped = await rig({ restart: 'always', wrapper: true, cgroup: SYSTEM_CG });
  assert.match(wrapped.error, /through another process.*Nothing was stopped/);
  assert.equal(wrapped.same, true);
});

test('L5: a systemctl that hangs is an unknown owner, not a hung daemon; so is a home folder nobody can look up', async () => {
  const { exec } = await import('../src/daemon/launchd.js');
  const t = Date.now(), r = exec('sleep', ['30'], 200);
  assert.deepEqual([r.code, r.out], [1, 'no answer from sleep in 0.2s']);
  assert.ok(Date.now() - t < 10_000);
  const o = own(r.out, { code: r.code });
  assert.ok(o.kind === 'unknown' && /no answer from sleep/.test(o.why));
  assert.equal(own(show({ User: 'bob', Environment: '' }), { homeOf: () => { throw new Error('timed out'); } }).kind, 'unknown');
});

test('L7: the daemon adds the user watchdog timer only when no system unit is there, for sure', () => {
  assert.deepEqual(([sys(), unknown, { kind: 'user' }, { kind: 'none' }] as Owner[]).map(mayAddWatchdog), [false, false, true, true]);
  assert.deepEqual([inUserUnit(USER_CG), inUserUnit(SYSTEM_CG), inUserUnit('')], [true, false, false]);
});

test('L2, L3: the root steps fit the copy: by hand outside git and npm, the running entry when none is there, folder names quoted', () => {
  const base = mkdtempSync('/tmp/angelia-u-'), opt = join(base, 'opt', 'angelia');
  mkdirSync(join(opt, 'dist', 'cli'), { recursive: true });
  writeFileSync(join(opt, 'package.json'), '{"name":"angelia-gateway"}');
  writeFileSync(join(opt, 'dist', 'cli', 'cli.js'), '');
  const at = (node: string, entry: string) => sys({ ExecStart: `{ path=${node} ; argv[]=${node} ${entry} daemon /etc/r.yaml ; ignore_errors=no }` });
  const said = rootOwnedCode(join(base, 'lib', 'node_modules', 'angelia-gateway'), at('/usr/bin/node', join(opt, 'dist', 'cli', 'cli.js')), 'linux', () => false)!;
  assert.match(said, /cannot update that copy.*As root, replace it by hand: .*sudo systemctl restart angelia\.service$/);
  assert.doesNotMatch(said, /cli\.js update/);
  const modules = join(base, 'lib', 'node_modules');
  mkdirSync(modules, { recursive: true });
  const none = rootOwnedCode(join(modules, 'angelia-gateway'), { kind: 'none' }, 'linux', () => false)!;
  assert.ok(none.includes(` ${process.argv[1]} update`), none);
  const npm = join(modules, 'angelia-gateway');
  mkdirSync(join(npm, 'dist', 'cli'), { recursive: true });
  writeFileSync(join(npm, 'package.json'), '{}');
  writeFileSync(join(npm, 'dist', 'cli', 'cli.js'), '');
  const odd = rootOwnedCode(npm, at('/opt/no$(id)de/bin/node', join(npm, 'dist', 'cli', 'cli.js')), 'linux', () => false)!;
  assert.ok(odd.includes(`sudo env PATH='/opt/no$(id)de/bin':"$PATH" npm_config_prefix=`), odd);
});
