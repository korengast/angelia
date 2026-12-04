import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paneEnvArgs } from '../src/brain/tui.js';
import { childEnv } from '../src/brain/argv.js';

const hasTmux = spawnSync('tmux', ['-V']).status === 0;

test('paneEnvArgs: pins every GIT_CONFIG_* entry of the child env', () => {
  const a = paneEnvArgs(childEnv({ PATH: '/bin', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'cat' }));
  for (const kv of ['GIT_CONFIG_COUNT=2', 'GIT_CONFIG_KEY_0=core.pager', 'GIT_CONFIG_KEY_1=safe.bareRepository', 'GIT_CONFIG_VALUE_1=explicit', 'PATH=/bin']) assert.ok(a.includes(kv), kv);
  assert.deepEqual(paneEnvArgs({}), []);
});

test('pane: a tmux server started without the safe git setting still gives the new pane safe.bareRepository=explicit', { skip: !hasTmux && 'no tmux' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-panegit-'));
  const sock = join(mkdtempSync('/tmp/apg-'), 's');
  const out = join(dir, 'out');
  // The server's own env has no GIT_CONFIG_* at all, as one started before an upgrade.
  const serverEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir};
  const tm = (args: string[]) => spawnSync('tmux', ['-S', sock, '-f', '/dev/null', ...args], { env: serverEnv, encoding: 'utf8' });
  try {
    const k = tm(['new-session', '-d', '-s', 'keep', 'sleep 30']);
    assert.equal(k.status, 0, k.stderr);
    const pinned = paneEnvArgs(childEnv({ PATH: serverEnv.PATH, HOME: dir }));
    const r = tm(['new-session', '-d', '-s', 'p', ...pinned, `git config --get safe.bareRepository > ${out} 2>&1`]);
    assert.equal(r.status, 0, r.stderr);
    for (let i = 0; i < 50 && !(existsSync(out) && readFileSync(out, 'utf8')); i++) await new Promise((res) => setTimeout(res, 100));
    assert.equal(readFileSync(out, 'utf8').trim(), 'explicit');
  } finally {
    tm(['kill-server']);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pane: a tmux server whose env has more GIT_CONFIG_* entries than ours (a later one saying all) still gives explicit (review 3, L8)', { skip: !hasTmux && 'no tmux' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-panegit-'));
  const sock = join(mkdtempSync('/tmp/apg-'), 's');
  const out = join(dir, 'out');
  const serverEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'cat', GIT_CONFIG_KEY_1: 'core.pager', GIT_CONFIG_VALUE_1: 'less',
    GIT_CONFIG_KEY_2: 'safe.bareRepository', GIT_CONFIG_VALUE_2: 'all' };
  const tm = (args: string[]) => spawnSync('tmux', ['-S', sock, '-f', '/dev/null', ...args], { env: serverEnv, encoding: 'utf8' });
  try {
    const k = tm(['new-session', '-d', '-s', 'keep', 'sleep 30']);
    assert.equal(k.status, 0, k.stderr);
    const pinned = paneEnvArgs(childEnv({ PATH: serverEnv.PATH, HOME: dir }));
    assert.ok(pinned.includes('GIT_CONFIG_COUNT=1'), pinned.join(' '));
    const r = tm(['new-session', '-d', '-s', 'p', ...pinned, `git config --get-all safe.bareRepository > ${out} 2>&1`]);
    assert.equal(r.status, 0, r.stderr);
    for (let i = 0; i < 50 && !(existsSync(out) && readFileSync(out, 'utf8')); i++) await new Promise((res) => setTimeout(res, 100));
    // The server's third entry is past our count, so git never reads it.
    assert.equal(readFileSync(out, 'utf8').trim(), 'explicit');
  } finally {
    tm(['kill-server']);
    rmSync(dir, { recursive: true, force: true });
  }
});
