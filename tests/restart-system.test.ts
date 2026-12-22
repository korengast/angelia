import { test } from 'node:test';
import assert from 'node:assert/strict';
// The rig sets ANGELIA_STATE_DIR before daemon.js is first loaded, so the sources come after it, by import().
import { unknown, table, rig } from './owner-rig.js';

const { restartCommand } = await import('../src/daemon/restart.js');
const { RESTART_EXIT } = await import('../src/daemon/watchdog.js');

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
