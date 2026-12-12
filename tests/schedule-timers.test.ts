import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { systemdTimerFiles, taskTimers, taskUnit } from '../src/schedule/timers.js';
import type { Task } from '../src/schedule/store.js';

const base: Task = { id: 'ab12', profile: 'p', key: 'k', creator: 'c', group: 'g', tz: 'Asia/Jerusalem', prompt: 'x', tools: [], state: 'active', created: '2026-11-28T00:00:00Z' };
const atTask: Task = { ...base, at: '2026-12-01 09:00' };
const cronTask: Task = { ...base, cron: '0 9 * * 1' };

test('systemd files: at task', () => {
  const f = systemdTimerFiles(atTask, ['/n', '/e']);
  assert.match(f.timer, /^OnCalendar=2026-12-01 09:00:00 Asia\/Jerusalem$/m);
  assert.match(f.timer, /^Persistent=true$/m);
  assert.match(f.service, /^Type=oneshot$/m);
  assert.match(f.service, /^ExecStart="\/n" "\/e" "schedule" "run" "ab12"$/m);
});

test('systemd service carries environment, working directory and log', () => {
  const s = systemdTimerFiles(atTask, ['/n', '/e'], { path: '/usr/bin', home: '/h', stateDir: '/s', config: '/c/50%/r.yaml' }).service;
  assert.match(s, /^Environment="PATH=\/usr\/bin" "HOME=\/h" "ANGELIA_STATE_DIR=\/s" "ANGELIA_CONFIG=\/c\/50%%\/r\.yaml"$/m);
  assert.match(s, /^WorkingDirectory=\/h$/m);
  assert.match(s, /^StandardOutput=append:\/s\/tasks\.log$/m);
  assert.match(s, /^StandardError=append:\/s\/tasks\.log$/m);
});

test('systemd files: cron task', () => {
  assert.match(systemdTimerFiles(cronTask, ['/n', '/e']).timer, /^OnCalendar=Mon \*-\*-\* 09:00:00 Asia\/Jerusalem$/m);
});

test('linux install and remove', () => {
  const home = mkdtempSync(join(tmpdir(), 'tt-'));
  const calls: string[][] = [];
  const run = (a: string[]) => { calls.push(a); return { code: 0, out: '' }; };
  const t = taskTimers('linux', home, run);
  const dir = join(home, '.config', 'systemd', 'user');
  const u = taskUnit('ab12');
  calls.length = 0;
  t.install(atTask);
  assert.ok(existsSync(join(dir, `${u}.timer`)) && existsSync(join(dir, `${u}.service`)));
  assert.deepEqual(calls.filter((c) => c[0] !== 'show-environment'), [['daemon-reload'], ['enable', '--now', `${u}.timer`]]);
  calls.length = 0;
  t.remove('ab12');
  assert.deepEqual(calls, [['disable', '--now', `${u}.timer`], ['daemon-reload']]);
  assert.ok(!existsSync(join(dir, `${u}.timer`)) && !existsSync(join(dir, `${u}.service`)));
});

test('darwin: a cron task in another zone is refused', () => {
  const t = taskTimers('darwin', mkdtempSync(join(tmpdir(), 'tt-')), () => ({ code: 0, out: '' }));
  assert.throws(() => t.install({ ...cronTask, tz: 'Pacific/Kiritimati' }), /time zone of this Mac/);
});

test('no launchd or systemd: refused', () => {
  assert.throws(() => taskTimers('linux', '/nonexistent', () => ({ code: 1, out: '' })).install(atTask), /need launchd or systemd --user/);
  assert.throws(() => taskTimers('win32').install(atTask), /need launchd or systemd --user/);
});
