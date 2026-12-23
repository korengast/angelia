import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmuxSocketDirs, recordedTmuxBase, tmux, tmuxBase, tmuxSocketDirs, tmuxSocketPath } from '../src/brain/tmux.js';
import { floorMissing, floorWarnings, planProfile, profileFloor, recordTmuxBase, socketWarnings, tmuxGrantWarnings } from '../src/capabilities/compile.js';
import { makeLaunchGuard, refreshAtStart } from '../src/daemon/launch-guard.js';
import { compileDrift } from '../src/capabilities/cli.js';
import { loadConfig } from '../src/instance/config/load.js';
import { selfPrompt } from '../src/daemon/self.js';
import { BACKENDS, Config } from '../src/instance/config/schema.js';
import { sandboxProfile } from '../src/brain/pi-gate.js';
import { tmp } from './tmp.js';

// The floor keeps every agent off the tmux server the panes run on. Nothing here touches that server:
// the live checks start one of their own, in a temp folder.

const uid = process.getuid!();
const has = (bin: string) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;

test('the floor closes the folder of the tmux socket for every backend, on Linux and macOS', () => {
  for (const backend of BACKENDS) for (const platform of ['linux', 'darwin']) {
    const cfg = Config.parse({ profiles: { a: { cwd: '/w/a', backend } }, routes: [] });
    const floor = profileFloor(cfg, 'a', '/s/.angelia', '/home/example', { platform, uid: 1001 });
    const abs = backend === 'claude-code' ? '//' : '/';
    assert.ok(floor.includes(`Read(${abs}tmp/tmux-1001/**)`), `${backend} ${platform}`);
    assert.ok(floor.includes(`Bash(tmux -L angelia:*)`));
    assert.ok(floor.includes(`Bash(tmux -S /tmp/tmux-1001/angelia:*)`));
    assert.ok(!floor.some((r) => /^Bash\(tmux(:\*| \*)?\)$/.test(r)), 'tmux itself stays open');
    // The instance keeper's runbook ends and attaches panes with that command; the folder stays closed to it.
    const keeper = profileFloor(Config.parse({ profiles: { a: { cwd: '/w/a', backend, shared_write: true } }, routes: [] }), 'a', '/s/.angelia', '/home/example', { platform, uid: 1001 });
    assert.ok(!keeper.some((r) => r.startsWith('Bash(tmux')) && keeper.includes(`Read(${abs}tmp/tmux-1001/**)`), `${backend} keeper`);
  }
});

test('the folder follows TMUX_TMPDIR and its links, and /tmp stays closed beside it', (t) => {
  const dir = realpathSync(tmp(t));
  mkdirSync(join(dir, 'real'));
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  const env = { TMUX_TMPDIR: join(dir, 'link') };
  const dirs = tmuxSocketDirs(tmuxBase(env));
  for (const d of [join(dir, 'link'), join(dir, 'real'), '/tmp', realpathSync('/tmp')]) assert.ok(dirs.includes(join(d, `tmux-${uid}`)), d);
  assert.ok(dirs.includes(join(tmuxSocketPath(env), '..')), 'where tmux() finds the server');
  assert.ok(dirs.includes(join(tmuxSocketPath({}), '..')));
});

test('a relative TMUX_TMPDIR is ignored, in the folder and in the calls to tmux', async (t) => {
  const dir = realpathSync(tmp(t)), bin = join(dir, 'tmux');
  writeFileSync(bin, '#!/bin/sh\necho "[$TMUX_TMPDIR]"\n', { mode: 0o755 });
  const env = (d: string) => ({ PATH: process.env.PATH, TMUX_TMPDIR: d });
  assert.equal(tmuxBase(env('rel/x')), undefined);
  assert.equal(tmuxSocketPath(env('rel/x')), tmuxSocketPath({}));
  assert.equal((await tmux(['ls'], { bin, env: env('rel/x') })).out, '[]\n');
  assert.equal((await tmux(['ls'], { bin, env: env(dir) })).out, `[${dir}]\n`);
});

test('the socket folders are made with mode 700, and one that is not right is named', (t) => {
  const dir = realpathSync(tmp(t)), at = join(dir, `tmux-${uid}`);
  const own = (r: string[]) => r.filter((x) => x.startsWith(dir));
  assert.deepEqual(own(makeTmuxSocketDirs(dir)), []);
  assert.equal(statSync(at).mode & 0o777, 0o700);
  assert.deepEqual(own(makeTmuxSocketDirs(dir)), [], 'there already');
  const gone = own(makeTmuxSocketDirs(join(dir, 'gone')));
  assert.match(gone.join(), /cannot be made \(ENOENT\)/);
  assert.ok(!existsSync(join(dir, 'gone')), 'a base that is not there is not made');
  rmSync(at, { recursive: true });
  writeFileSync(at, '');
  assert.match(own(makeTmuxSocketDirs(dir)).join(), /is not a folder/);
  // Another owner: a folder of this user, asked for as the folder of uid 1.
  mkdirSync(join(dir, 'tmux-1'));
  assert.match(own(makeTmuxSocketDirs(dir, 1)).join(), new RegExp(`belongs to uid ${uid}, not 1`));
});

/** One compiled profile in a temp state folder, and `set` to give this process a TMUX_TMPDIR for the test. */
function compiled(t: { after(fn: () => unknown): void }) {
  const dir = realpathSync(tmp(t as never)), cwd = join(dir, 'p'), state = join(dir, 'state');
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  mkdirSync(state);
  const cfg = Config.parse({ profiles: { p: { cwd } }, routes: [] });
  const compile = () => planProfile(cfg, 'p', { stateDir: state, home: dir });
  compile().apply();
  const was = process.env.TMUX_TMPDIR;
  const set = (v?: string) => { if (v === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = v; };
  t.after(() => set(was));
  const deny = (): string[] => JSON.parse(readFileSync(join(cwd, '.claude', 'settings.json'), 'utf8')).permissions.deny;
  return { dir, cwd, state, cfg, compile, set, deny };
}

test('the floor comes from the daemon\'s TMUX_TMPDIR, not from the shell that compiles', (t) => {
  const { dir, state, cfg, compile, set, deny } = compiled(t);
  const base = join(dir, 'sockets'), rule = `Read(~/sockets/tmux-${uid}/**)`;
  mkdirSync(base);
  const guard = makeLaunchGuard(cfg, state, () => {}, dir);
  set(base);
  assert.ok(!compile().changes.some((c) => c.includes('sockets/')), 'a shell with the variable adds nothing before a daemon has it');
  assert.ok(!floorWarnings(cfg, state, dir).join().includes('sockets/'), 'and check-config reports nothing no start adds');
  assert.deepEqual(guard('p', true), []);
  assert.ok(deny().includes(rule), 'the daemon\'s start adds it');
  set();
  assert.deepEqual(compile().changes.filter((c) => c.includes('tmux')), [], 'a shell without the variable takes nothing out');
  assert.deepEqual(floorMissing(cfg, 'p', state, dir), []);
  assert.deepEqual(guard('p', true), [], 'a daemon without the variable');
  assert.equal(recordedTmuxBase(state), undefined);
  assert.ok(compile().changes.includes(`- deny ${rule}`), 'the next compile takes the old rule out');
});

test('a start logs one line for a socket folder that cannot be made, and only once', (t) => {
  const { dir, state, cfg, set } = compiled(t), log: string[] = [];
  set(join(dir, 'gone'));
  const guard = makeLaunchGuard(cfg, state, (l) => log.push(l), dir);
  assert.deepEqual(guard('p', true), []);
  assert.deepEqual(guard('p', true), []);
  assert.equal(log.filter((l) => l.includes(join(dir, 'gone')) && l.includes('cannot be made')).length, 1);
});

const ours = (r: string) => r.includes(`/tmux-${uid}/`) || r.startsWith('Bash(tmux ');
/** A compiled profile as an older version left it: neither the settings, the record nor the guard know the rules. */
function asBefore(cwd: string, state: string, name: string) {
  for (const f of [join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'angelia-capabilities.json'), join(state, 'compiled', `${name}.json`)]) {
    if (!existsSync(f)) continue;
    const x = JSON.parse(readFileSync(f, 'utf8'));
    const holder = x.permissions?.deny ? x.permissions : x;
    assert.ok(holder.deny.some(ours), f);
    holder.deny = holder.deny.filter((r: string) => !ours(r));
    if (x.sandbox?.filesystem) delete x.sandbox.filesystem;
    if (x.denyRead) x.denyRead = [];
    writeFileSync(f, JSON.stringify(x));
  }
}

test('after an update the daemon\'s start brings every compiled profile up to date, and only adds', { skip: uid === 0 && 'root writes everywhere' }, (t) => {
  const dir = realpathSync(tmp(t)), state = join(dir, 'state'), table = join(dir, 'routing.yaml');
  const cwd = (n: string) => join(dir, n), file = (n: string) => join(cwd(n), '.claude', 'settings.json');
  for (const n of ['a', 'b', 'c', 'never']) mkdirSync(join(cwd(n), '.claude'), { recursive: true });
  mkdirSync(state);
  writeFileSync(table, `profiles:\n${['a', 'b', 'c', 'never'].map((n) => `  ${n}: {cwd: ${cwd(n)}}`).join('\n')}\nroutes: []\n`);
  const cfg = loadConfig(table), self = (profile: string) => selfPrompt({ profile, table, instance: state });
  for (const n of ['a', 'b', 'c']) { planProfile(cfg, n, { stateDir: state, home: dir, self }).apply(); asBefore(cwd(n), state, n); }
  const check = (n: string) => compileDrift(cfg, table, [n], { stateDir: state, home: dir });
  assert.notEqual(check('a'), '');
  // What is missing gets a line of its own in check-config, not the one about secrets and other folders.
  const lines = floorWarnings(cfg, state, dir).filter((w) => w.startsWith('profiles.a:'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /keep its agent off Angelia's own tmux server.*restart Angelia/);
  // A rule of a compile that the floor no longer has stays: only a compile takes one out.
  const old = 'Read(//gone/by/now)';
  for (const f of [file('a'), join(state, 'compiled', 'a.json')]) {
    const x = JSON.parse(readFileSync(f, 'utf8'));
    (x.permissions ?? x).deny.push(old);
    writeFileSync(f, JSON.stringify(x));
  }
  const b = readFileSync(file('b'), 'utf8'), log: string[] = [];
  chmodSync(join(cwd('b'), '.claude'), 0o500);
  try { refreshAtStart(cfg, state, (l) => log.push(l), dir); } finally { chmodSync(join(cwd('b'), '.claude'), 0o755); }
  assert.ok(JSON.parse(readFileSync(file('a'), 'utf8')).permissions.deny.includes(old));
  assert.equal(check('c'), '');
  assert.equal(readFileSync(file('b'), 'utf8'), b, 'the one that cannot be written is as it was');
  assert.ok(!existsSync(file('never')), 'one the owner has not compiled is left alone');
  assert.deepEqual(log.map((l) => l.replace(/again: .*/, 'again')), ['floor refresh: b: its deny rules could not be added now, and its next start tries again', 'floor refresh: missing deny rules added to a, c']);
  log.length = 0;
  refreshAtStart(cfg, state, (l) => log.push(l), dir);
  assert.deepEqual(log, ['floor refresh: missing deny rules added to b']);
  assert.equal(check('b'), '');
  assert.deepEqual(floorWarnings(cfg, state, dir).filter((w) => w.includes('own tmux server')), []);
});

test('the kept TMUX_TMPDIR is written as a new file of mode 600, never through a link', (t) => {
  const dir = realpathSync(tmp(t)), at = join(dir, 'tmux-tmpdir'), other = join(dir, 'other');
  writeFileSync(other, 'x');
  symlinkSync(other, at);
  recordTmuxBase(dir, { TMUX_TMPDIR: '/var/sockets' });
  assert.equal(readFileSync(other, 'utf8'), 'x');
  assert.equal(recordedTmuxBase(dir), '/var/sockets');
  assert.equal(statSync(at).mode & 0o777, 0o600);
  recordTmuxBase(dir, {});
  assert.ok(!existsSync(at));
});

test('a profile compiled before gets the rules at its next start, with no compile', (t) => {
  const { dir, cwd, state, cfg } = compiled(t);
  asBefore(cwd, state, 'p');
  assert.ok(floorMissing(cfg, 'p', state, dir).some(ours));
  const guard = makeLaunchGuard(cfg, state, () => {}, dir);
  assert.deepEqual(guard('p', true), []);
  assert.deepEqual(floorMissing(cfg, 'p', state, dir), []);
  if (process.platform === 'linux') {
    const dr = JSON.parse(readFileSync(join(cwd, '.claude', 'settings.json'), 'utf8')).sandbox.filesystem.denyRead;
    for (const d of tmuxSocketDirs()) assert.ok(dr.includes(d), `denyRead ${d}`);
  }
});

test('check-config: every Unix socket opened, by the files the profile loads, the last one deciding', (t) => {
  const dir = realpathSync(tmp(t)), home = join(dir, 'home'), managed = join(dir, 'managed.json');
  for (const d of ['home/.claude', 'cfg', 'on/.claude', 'off/.claude', 'cust/.claude']) mkdirSync(join(dir, d), { recursive: true });
  const cfg = Config.parse({ profiles: { on: { cwd: join(dir, 'on'), sandbox: true }, off: { cwd: join(dir, 'off') }, cust: { cwd: join(dir, 'cust'), sandbox: true, role: 'customer' } }, routes: [] });
  const put = (f: string, on: boolean) => writeFileSync(join(dir, f), JSON.stringify({ sandbox: { network: { allowAllUnixSockets: on } } }));
  const who = (env: NodeJS.ProcessEnv = {}) => socketWarnings(cfg, home, env, 'linux', managed).map((w) => w.split(':')[0]);
  assert.deepEqual(who(), []);
  put('home/.claude/settings.json', true);
  assert.deepEqual(who(), ['profiles.on'], 'not the unsandboxed one, and not the customer, which does not load the user\'s file');
  assert.deepEqual(who({ CLAUDE_CONFIG_DIR: join(dir, 'cfg') }), [], 'CLAUDE_CONFIG_DIR moves the user\'s file');
  put('on/.claude/settings.json', false);
  assert.deepEqual(who(), [], 'the project\'s wins over the user\'s');
  put('on/.claude/settings.local.json', true);
  assert.deepEqual(who(), ['profiles.on'], 'the local one over the project\'s');
  put('managed.json', false);
  assert.deepEqual(who(), [], 'the managed one over all');
  put('managed.json', true);
  assert.deepEqual(who(), ['profiles.on', 'profiles.cust']);
  // What the line says is open differs: only on macOS is Angelia's own server.
  const [mac] = socketWarnings(cfg, home, {}, 'darwin', managed), [linux] = socketWarnings(cfg, home, {}, 'linux', managed);
  assert.match(mac, /Angelia's own tmux server too.*a deny rule does not close a socket.*sandbox\.network\.allowUnixSockets, which works on macOS/);
  assert.match(linux, /deny rules hide its own tmux server/);
  assert.doesNotMatch(linux, /allowUnixSockets/);
});

test('check-config: a grant at or below the socket folder is named; one beside it is not', (t) => {
  const { dir, cwd, state, cfg } = compiled(t), at = tmuxSocketDirs()[0], local = join(cwd, '.claude', 'settings.local.json');
  const warn = () => tmuxGrantWarnings(cfg, state, dir, {});
  assert.deepEqual(warn(), []);
  for (const s of [
    { sandbox: { filesystem: { allowRead: [at] } } },
    { sandbox: { filesystem: { allowRead: [`/${at}/angelia`] } } },
    { sandbox: { filesystem: { allowWrite: [`${at}/**`] } } },
    { permissions: { additionalDirectories: [at] } },
    { permissions: { allow: [`Edit(/${at}/**)`] } },
  ]) {
    writeFileSync(local, JSON.stringify(s));
    assert.match(warn().join(), /^profiles\.p: .*folder of Angelia's tmux socket/, JSON.stringify(s));
  }
  assert.ok(floorWarnings(cfg, state, dir).some((w) => w.includes("folder of Angelia's tmux socket")), 'check-config prints it');
  writeFileSync(local, JSON.stringify({ sandbox: { filesystem: { allowRead: ['/tmp/other', '/tmp'] } } }));
  assert.deepEqual(warn(), []);
  assert.equal(tmuxGrantWarnings(Config.parse({ profiles: { p: { cwd, add_dirs: [at] } }, routes: [] }), state, dir, {}).length, 1, 'add_dirs');
});

/** A tmux server of its own in `dir`, and the floor's Read rules for its folder. Its name is its own too: a
 *  client that cannot read $TMUX_TMPDIR falls back to /tmp, where the default name is the live server. */
const PROBE = `angelia-test-floor-${process.pid}`;
function server(t: { after(fn: () => unknown): void }, dir: string) {
  const env = { PATH: process.env.PATH, HOME: dir, TMUX_TMPDIR: dir };
  const sock = ['-L', PROBE, '-f', '/dev/null'];
  execFileSync('tmux', [...sock, 'new-session', '-d', '-s', 'probe', 'sleep 60'], { env });
  t.after(() => spawnSync('tmux', [...sock, 'kill-server'], { env }));
  const list = ['tmux', '-L', PROBE, 'list-sessions'];
  assert.equal(spawnSync(list[0], list.slice(1), { env }).status, 0, 'outside a sandbox the server answers');
  const cfg = Config.parse({ profiles: { a: { cwd: join(dir, 'w'), backend: 'pi' } }, routes: [] });
  mkdirSync(join(dir, 'state'));
  recordTmuxBase(join(dir, 'state'), env);
  const rules = profileFloor(cfg, 'a', join(dir, 'state'), dir).filter((r) => r.startsWith('Read(') && r.includes(`/tmux-${uid}/`));
  return { env, list, rules };
}

test('macOS: under Angelia\'s own sandbox (pi, agy, jobs) made from the rules, the socket folder is closed', { skip: process.platform !== 'darwin' || !has('tmux') }, (t) => {
  // A short path: a socket's is at most 104 bytes.
  const { env, list, rules } = server(t, realpathSync(execFileSync('mktemp', ['-d', '/tmp/atf.XXXXXX'], { encoding: 'utf8' }).trim()));
  t.after(() => execFileSync('rm', ['-rf', env.TMUX_TMPDIR]));
  assert.equal(spawnSync('/usr/bin/sandbox-exec', ['-p', sandboxProfile([], env.HOME), ...list], { env }).status, 0, 'the same sandbox without the rules does not close it');
  assert.notEqual(spawnSync('/usr/bin/sandbox-exec', ['-p', sandboxProfile(rules, env.HOME), ...list], { env }).status, 0);
});

// bwrap as Claude Code calls it for a denied folder: the disk read-only, then an empty tmpfs on the folder.
// Not Claude Code itself: docs/security.md says what was measured there.
const bwrapRuns = () => process.platform === 'linux' && has('tmux') && spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', 'true']).status === 0;
test('Linux: with the folder hidden by bwrap, the socket folder is closed', { skip: !process.env.ANGELIA_BWRAP_TEST && !bwrapRuns() && 'needs Linux, tmux and a bwrap that starts' }, (t) => {
  const { env, list, rules } = server(t, realpathSync(execFileSync('mktemp', ['-d', '/tmp/atf.XXXXXX'], { encoding: 'utf8' }).trim()));
  t.after(() => execFileSync('rm', ['-rf', env.TMUX_TMPDIR]));
  const base = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-net', '--unshare-pid'];
  assert.equal(spawnSync('bwrap', [...base, ...list], { env }).status, 0, 'the same sandbox without the rule does not close it');
  // Only the server's own folder: whether /tmp's is there is up to the machine.
  const hide = rules.map((r) => r.slice('Read('.length, -'/**)'.length)).filter((d) => d.startsWith(`${env.HOME}/`)).flatMap((d) => ['--tmpfs', realpathSync(d)]);
  assert.ok(hide.length >= 2);
  assert.notEqual(spawnSync('bwrap', [...base, ...hide, ...list], { env }).status, 0);
});
