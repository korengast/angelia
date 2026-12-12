import { test } from 'node:test';
import assert from 'node:assert/strict';
import { profileFloor } from '../src/capabilities/compile.js';
import { claudeArgv, claudeTuiArgv } from '../src/brain/argv.js';
import { selfPrompt } from '../src/daemon/self.js';
import { Config, Profile } from '../src/instance/config/schema.js';

const cfg = Config.parse({ profiles: { a: { cwd: '/tmp/a' } }, routes: [] });

test('Linux floor hides the systemd user bus; darwin does not', () => {
  const linux = profileFloor(cfg, 'a', '/s/.angelia', '/home/example', { platform: 'linux', uid: 1001 });
  assert.ok(linux.includes('Read(//run/user/1001/bus)'));
  assert.ok(linux.includes('Read(//run/user/1001/systemd/**)'));
  const mac = profileFloor(cfg, 'a', '/s/.angelia', '/home/example', { platform: 'darwin', uid: 501 });
  assert.ok(!mac.some((r) => r.includes('/run/user/')));
});

test('both launch paths disallow the built-in scheduling tools once', () => {
  const p = Profile.parse({ cwd: '/tmp' });
  const tui = claudeTuiArgv({ ...p, tui: true }, { id: 'x', started: false }, 'claude', '/s.json', 'n');
  for (const a of [claudeArgv(p, { id: 'x', started: false }), tui]) {
    const d = a.filter((x) => x.startsWith('--disallowed-tools='));
    assert.equal(d.length, 1);
    assert.ok(d[0].includes('CronCreate') && d[0].includes('ScheduleWakeup'));
  }
});

test('the self prompt points at angelia schedule', () => {
  const t = selfPrompt({ profile: 'ops', table: '/t', instance: '/nonexistent-instance' });
  assert.ok(t.includes('angelia schedule') && t.includes("never the CLI's built-in scheduling"));
});
