import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// The rig sets ANGELIA_STATE_DIR before daemon.js is first loaded, so the sources come after it, by import().
import { show, own, NONE, sys, unknown, SYSTEM_CG, USER_CG, state, type Owner } from './owner-rig.js';

const { daemonOwner, inUserUnit, mayAddWatchdog, shownEnv, spanMs, unitHolds, userUnitOn, yieldsToSystemUnit } = await import('../src/daemon/owner.js');
const { serviceCommand, serviceStart } = await import('../src/daemon/service.js');
const { chatRestartWay, launchChatRestart, selfRestart } = await import('../src/daemon/restart.js');
const { rootOwnedCode, updateCommand } = await import('../src/daemon/update.js');
const { serviceWanted } = await import('../src/daemon/watchdog-cli.js');
const { askRestartExit, markRunning, offerRestartExit, restartExitOffered, stopExitCode, RESTART_EXIT } = await import('../src/daemon/watchdog.js');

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
  assert.match(lines[1], /^sudo env PATH=\/usr\/bin:\/usr\/local\/sbin:\S+:\/bin npm_config_prefix=\S+\/opt \/usr\/bin\/node \S+cli\.js update$/);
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


test('M1: a user-unit daemon gives way only to a system unit that surely owns the folder and does not hold it', () => {
  const up = sys({ MainPID: '42', ControlGroup: '/system.slice/angelia.service' });
  assert.equal(yieldsToSystemUnit(up, 7, () => USER_CG), true);
  assert.equal(yieldsToSystemUnit(up, 42, () => SYSTEM_CG), false, 'the unit\'s main process');
  assert.equal(yieldsToSystemUnit(up, 43, () => SYSTEM_CG), false, 'its child behind a wrapper');
  assert.equal(yieldsToSystemUnit(up, 7, () => '0::/user.slice/session-1.scope'), false, 'started by hand: as before');
  assert.equal(yieldsToSystemUnit(sys({ MainPID: '7' }), 7, () => USER_CG), false);
  for (const o of [unknown, { kind: 'user' }, { kind: 'none' }] as Owner[]) assert.equal(yieldsToSystemUnit(o, 7, () => USER_CG), false, o.kind);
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

test('L1: a unit that sets its folder in a wrapper script is known by the daemon that runs in it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-p-'));
  writeFileSync(join(dir, 'daemon.pid'), '77');
  const wrap = { Environment: 'PATH=/usr/bin', ControlGroup: '/system.slice/angelia.service' };
  assert.equal(own(show({ ...wrap, MainPID: '77' }), { dir, user: true }).kind, 'system', 'its main process');
  assert.equal(own(show({ ...wrap, MainPID: '70' }), { dir, user: true, cgroupOf: () => SYSTEM_CG }).kind, 'system', 'a child in its cgroup');
  assert.equal(own(show({ ...wrap, MainPID: '70' }), { dir, user: true, cgroupOf: () => USER_CG }).kind, 'user');
  assert.equal(unitHolds({ mainPid: 0, cgroup: '' }, 0), false, 'nothing runs');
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
  assert.ok(odd.includes(`sudo env PATH='/opt/no$(id)de/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' npm_config_prefix=`), odd);
});

// ---- the recheck of PR #117 ----

test('recheck L1: a unit that is disabled and failed owns nothing; enabled and failed it does', () => {
  const s = { ActiveState: 'failed', Result: 'exit-code' };
  assert.equal(own(show({ ...s, UnitFileState: 'disabled' }), { user: true }).kind, 'user');
  assert.equal(own(show({ ...s, UnitFileState: 'disabled' })).kind, 'none');
  assert.equal(own(show(s)).kind, 'system');
  assert.equal(own(show({ ActiveState: 'activating', UnitFileState: 'disabled' })).kind, 'system', 'between two tries of Restart=');
});

test('recheck L3: the pid proves the unit only for its own user (or root), and only when it is a daemon', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-p3-'));
  const unit = show({ Environment: 'PATH=/usr/bin', MainPID: '77' });
  writeFileSync(join(dir, 'daemon.pid'), '77');
  assert.equal(own(unit, { dir }).kind, 'system');
  assert.equal(own(unit, { dir, isDaemon: () => false }).kind, 'none', 'a pid left by a crash');
  assert.equal(own(unit, { dir, uid: 2000 }).kind, 'none', "another user's daemon has that pid now");
  assert.equal(own(unit, { dir, uid: 0 }).kind, 'system', 'root asks for the instance');
  assert.equal(own(show({ MainPID: '77', Environment: 'ANGELIA_STATE_DIR=/srv/second' }), { dir }).kind, 'none', 'a unit that names another folder');
  // The daemon asks about itself, and isDaemonPid says no to the caller's own pid.
  writeFileSync(join(dir, 'daemon.pid'), String(process.pid));
  assert.equal(own(show({ Environment: 'PATH=/usr/bin', MainPID: String(process.pid) }), { dir, isDaemon: () => false }).kind, 'system');
});

test('recheck L4, L5: the root command for a unit that starts the angelia command, with a fixed PATH', () => {
  const program = (path: string, argv: string) => { const o = sys({ ExecStart: `{ path=${path} ; argv[]=${argv} daemon /etc/r.yaml ; ignore_errors=no }` }); assert.ok(o.kind === 'system'); return [o.unit.program?.node, o.unit.program?.entry]; };
  assert.deepEqual(program('/usr/bin/angelia', '/usr/bin/angelia'), ['/usr/bin/angelia', '/usr/bin/angelia']);
  assert.deepEqual(program('/usr/bin/env', '/usr/bin/env node /o/cli.js'), ['/o/cli.js', '/o/cli.js']);
  assert.deepEqual(program('/usr/bin/env', '/usr/bin/env A=1 /n/node /o/cli.js'), ['/n/node', '/o/cli.js']);
  assert.deepEqual(program('/n/node', '/n/node --no-warnings /o/cli.js'), ['/n/node', '/o/cli.js']);
  const base = mkdtempSync('/tmp/angelia-u-'), code = join(base, 'lib', 'node_modules', 'angelia-gateway'), bin = join(base, 'bin', 'angelia');
  mkdirSync(join(code, 'dist', 'cli'), { recursive: true });
  mkdirSync(join(base, 'bin'));
  writeFileSync(join(code, 'package.json'), '{}');
  writeFileSync(join(code, 'dist', 'cli', 'cli.js'), '');
  symlinkSync(join(code, 'dist', 'cli', 'cli.js'), bin);
  const o = sys({ ExecStart: `{ path=${bin} ; argv[]=${bin} daemon /etc/r.yaml ; ignore_errors=no }` });
  const line = rootOwnedCode(code, o, 'linux', () => false)!.split('\n')[1];
  assert.match(line, new RegExp(`^sudo env PATH=${base}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin npm_config_prefix=\\S+ ${bin} update$`));
  assert.doesNotMatch(line, /\$PATH/);
});
