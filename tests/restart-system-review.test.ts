import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// The rig sets ANGELIA_STATE_DIR before daemon.js is first loaded, so the sources come after it, by import().
import { show, own, sys, unknown, SYSTEM_CG, USER_CG, table, pidFile, root, daemon, rig, state, type Owner } from './owner-rig.js';

const { serviceStart } = await import('../src/daemon/service.js');
const { restartCommand } = await import('../src/daemon/restart.js');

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

test('L4: the extra daemon\'s command is for the user, and is kill unless the user unit runs it; a wrapped daemon is not extra', async () => {
  const hand = await rig({ restart: 'always', stray: true });
  assert.match(hand.error, /As angelia:\nkill \d+\nThen as root:\nsudo systemctl restart/);
  assert.doesNotMatch(hand.error, /--user/);
  assert.match((await rig({ restart: 'always', stray: true, cgroup: USER_CG })).error, /As angelia:\nsystemctl --user disable --now angelia\.service\nThen as root:/);
  const wrapped = await rig({ restart: 'always', wrapper: true, cgroup: SYSTEM_CG });
  assert.match(wrapped.error, /through another process.*Nothing was stopped/);
  assert.equal(wrapped.same, true);
});

test('recheck M1: a pid file left by a crash, whose pid some other process has now, does not fail a good restart', async () => {
  const stranger = spawn('sleep', ['60'], { stdio: 'ignore' });
  try {
    for (const o of [{ allow: true }, { uid: 0 }]) assert.equal((await rig({ restart: 'always', stopped: true, stale: stranger.pid, ...o })).error, '');
    assert.equal(stranger.exitCode, null);
  } finally { stranger.kill('SIGKILL'); }
});

test('recheck L2: with an EnvironmentFile= even ~/.angelia is only sure while the daemon runs; stopped, the message names the way', async () => {
  const home = mkdtempSync(join(tmpdir(), 'angelia-ef-')), dir = join(home, '.angelia');
  mkdirSync(dir);
  const unit = { Environment: `HOME=${home}`, EnvironmentFiles: '/etc/angelia/env (ignore_errors=no)', MainPID: '77' };
  assert.equal(own(show(unit), { dir, user: true }).kind, 'unknown', 'no pid file');
  writeFileSync(join(dir, 'daemon.pid'), '77');
  assert.equal(own(show(unit), { dir, user: true }).kind, 'system', 'the server layout, running');
  for (const ActiveState of ['inactive', 'failed']) {
    const o = own(show({ ...unit, ActiveState, MainPID: '0' }), { dir, user: true });
    assert.equal(o.kind, 'unknown', ActiveState);
    await assert.rejects(restartCommand([table], { owner: () => o }), (e: Error) => /nothing was changed/.test(e.message) && e.message.includes('start it as root: sudo systemctl restart angelia.service'));
  }
  assert.equal(own(show({ ...unit, Environment: `ANGELIA_STATE_DIR=${dir}`, MainPID: '0', ActiveState: 'failed' }), { dir }).kind, 'system', 'named: sure while stopped too');
});
