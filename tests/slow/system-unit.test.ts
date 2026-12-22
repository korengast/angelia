import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

// The one test against a real systemd: it writes /etc/systemd/system/angelia.service, so it runs only on a
// throwaway GitHub runner (Linux, passwordless sudo), never on a machine someone uses.
const live = process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true' && !!process.env.ANGELIA_SYSTEMD_VERIFY;
const root = join(import.meta.dirname, '..', '..');
const UNIT_FILE = '/etc/systemd/system/angelia.service';

test('a real system unit: found without root, restarted by a daemon exit, never joined by a user unit', { skip: live ? false : 'writes a system unit: GitHub ubuntu runner only', timeout: 180_000 }, async () => {
  assert.ok(!existsSync(UNIT_FILE), 'no angelia unit on this runner yet');
  const state = mkdtempSync(join(tmpdir(), 'angelia-live-')), table = join(state, 'routing.yaml'), pidFile = join(state, 'daemon.pid');
  writeFileSync(table, `profiles:\n  p: { cwd: ${state} }\nroutes: []\n`);
  writeFileSync(join(state, 'angelia-fake.mjs'), `
import { writeFileSync } from 'node:fs';
import { offerRestartExit, stopExitCode } from ${JSON.stringify(join(root, 'dist', 'daemon', 'watchdog.js'))};
import { launchChatRestart } from ${JSON.stringify(join(root, 'dist', 'daemon', 'restart.js'))};
process.on('SIGTERM', () => process.exit(stopExitCode(${JSON.stringify(state)})));
// /restart from a chat: the restarter is this process's child, in the unit's cgroup.
process.on('SIGUSR2', () => launchChatRestart('telegram:1', ${JSON.stringify(table)}, (why) => writeFileSync(${JSON.stringify(join(state, 'failed'))}, why)));
offerRestartExit(${JSON.stringify(state)});
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
  const env: NodeJS.ProcessEnv = { ...process.env, ANGELIA_STATE_DIR: state };
  delete env.ANGELIA_SESSION_KEY;
  const angelia = (args: string[], path = process.env.PATH) => {
    const r = spawnSync(process.execPath, [join(root, 'dist', 'cli', 'cli.js'), ...args], { env: { ...env, PATH: path }, encoding: 'utf8' });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const sudo = (...a: string[]) => { const r = spawnSync('sudo', ['-n', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, `sudo ${a.join(' ')}: ${r.stderr}`); };
  const pid = () => { try { return readFileSync(pidFile, 'utf8'); } catch { return ''; } };
  const until = async (ok: () => boolean, what: string) => { for (let i = 0; i < 100; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 200)); } assert.fail(what); };
  const install = async (restart: string, env = `Environment="ANGELIA_STATE_DIR=${state}" "NOTE=two words"`) => {
    const file = join(state, 'unit');
    writeFileSync(file, `[Unit]\nDescription=Angelia test\nStartLimitIntervalSec=0\n[Service]\nUser=${userInfo().username}\n${env}\nExecStart=${process.execPath} ${state}/angelia-fake.mjs daemon ${table}\nRestart=${restart}\nRestartSec=1\n[Install]\nWantedBy=multi-user.target\n`);
    sudo('cp', file, UNIT_FILE);
    sudo('systemctl', 'daemon-reload');
    rmSync(pidFile, { force: true });
    sudo('systemctl', 'enable', 'angelia.service');
    sudo('systemctl', 'restart', 'angelia.service');
    await until(() => pid() !== '', 'the unit started');
  };
  // sudo that refuses, as for the daemon's own user on a real server.
  const noSudo = join(state, 'bin');
  mkdirSync(noSudo);
  writeFileSync(join(noSudo, 'sudo'), '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n', { mode: 0o755 });
  const path = `${noSudo}:${process.env.PATH}`;
  try {
    assert.doesNotMatch(angelia(['service', 'status']).out, /system unit/);
    for (const restart of ['on-failure', 'always']) {
      await install(restart);
      assert.match(angelia(['service', 'status']).out, /angelia\.service \(system unit, User=.*\)\nloaded {2}yes/);
      const before = pid(), r = angelia(['restart'], path);
      assert.equal(r.code, 0, `${restart}: ${r.out}`);
      assert.match(r.out, /up under the system unit/);
      assert.notEqual(pid(), before);
    }
    await install('no');
    const before = pid(), r = angelia(['restart'], path);
    assert.match(r.out, /Nothing was stopped\. As root: sudo systemctl restart angelia\.service/);
    assert.equal(pid(), before);
    process.kill(Number(before), 0);
    const bySudo = angelia(['restart']);
    assert.equal(bySudo.code, 0, `the runner may use sudo: ${bySudo.out}`);
    assert.notEqual(pid(), before);
    // The chat path. With Restart=no it goes through the runner's sudo, else the daemon stops itself.
    for (const restart of ['no', 'on-failure']) {
      await install(restart);
      const was = pid();
      process.kill(Number(was), 'SIGUSR2');
      const why = () => { try { return readFileSync(join(state, 'failed'), 'utf8'); } catch { return ''; } };
      await until(() => why() !== '' || pid() !== was, `/restart, Restart=${restart}`);
      assert.equal(why(), '');
      process.kill(Number(pid()), 0);
      assert.match(angelia(['service', 'status']).out, /loaded {2}yes/);
      assert.ok(existsSync(join(state, 'restart-note.json')), 'the note waits for the new daemon');
    }
    // The folder comes from an EnvironmentFile=, which Angelia does not read: sure while it runs, not while stopped.
    const envFile = join(state, 'unit.env');
    writeFileSync(envFile, `ANGELIA_STATE_DIR=${state}\n`);
    await install('on-failure', `EnvironmentFile=${envFile}`);
    const byFile = angelia(['restart'], path);
    assert.equal(byFile.code, 0, byFile.out);
    assert.match(byFile.out, /up under the system unit/);
    sudo('systemctl', 'stop', 'angelia.service');
    assert.match(angelia(['restart'], path).out, /nothing was changed|start it as root: sudo systemctl restart/);
    await install('no');
    // Stopped, and still the owner while it is enabled.
    sudo('systemctl', 'stop', 'angelia.service');
    assert.match(angelia(['service', 'install', table]).out, /not installed or started beside it/);
    assert.match(angelia(['restart'], path).out, /only root can start it/);
    assert.equal(existsSync(join(homedir(), '.config', 'systemd', 'user', 'angelia.service')), false);
  } finally {
    spawnSync('sudo', ['-n', 'systemctl', 'disable', '--now', 'angelia.service']);
    spawnSync('sudo', ['-n', 'rm', '-f', UNIT_FILE]);
    spawnSync('sudo', ['-n', 'systemctl', 'daemon-reload']);
  }
});
