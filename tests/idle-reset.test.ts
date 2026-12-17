import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Config } from '../src/instance/config/schema.js';
import { configNotes } from '../src/instance/config/load.js';
import { idleHours, idleDue } from '../src/core/idle-reset.js';

const H = 3_600_000;
const at = (ms: number) => new Date(ms).toISOString();

test('idleHours: route over profile over defaults; 0 on a route turns it off', () => {
  assert.equal(idleHours({}, {}), 0);
  assert.equal(idleHours({ idle_new_hours: 12 }, {}), 12);
  assert.equal(idleHours({ idle_new_hours: 12 }, { idle_new_hours: 6 }), 6);
  assert.equal(idleHours({ idle_new_hours: 12 }, { idle_new_hours: 6 }, { idle_new_hours: 2 }), 2);
  assert.equal(idleHours({ idle_new_hours: 12 }, { idle_new_hours: 6 }, { idle_new_hours: 0 }), 0);
});

test('idleDue: past the limit on a started row only', () => {
  const now = 100 * H;
  const row = { started: true, last_used_at: at(now - 12 * H - 1) };
  assert.equal(idleDue(row, 12, now), true);
  assert.equal(idleDue({ ...row, last_used_at: at(now - 12 * H) }, 12, now), false, 'exactly the limit is not past it');
  assert.equal(idleDue({ ...row, started: false }, 12, now), false);
  assert.equal(idleDue(undefined, 12, now), false);
  assert.equal(idleDue(row, 0, now), false);
});

test('schema: idle_new_hours in defaults, profile and route; out of range refused; noted per profile', () => {
  const cfg = Config.parse({ profiles: { a: { cwd: '/tmp', idle_new_hours: 6 }, b: { cwd: '/tmp' } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a', idle_new_hours: 0 }], defaults: { idle_new_hours: 12 } });
  assert.equal(cfg.defaults.idle_new_hours, 12);
  assert.equal(cfg.profiles.a.idle_new_hours, 6);
  assert.equal(cfg.routes[0].idle_new_hours, 0);
  assert.throws(() => Config.parse({ profiles: {}, routes: [], defaults: { idle_new_hours: 9000 } }));
  assert.throws(() => Config.parse({ profiles: {}, routes: [], defaults: { idle_new_hours: -1 } }));
  const notes = configNotes(cfg);
  assert.ok(notes.some((n) => n.startsWith('profiles.a: idle_new_hours 6:') && n.includes('brief')), notes.join('\n'));
  assert.ok(notes.some((n) => n.startsWith('profiles.b: idle_new_hours 12:')), notes.join('\n'));
  const off = configNotes(Config.parse({ profiles: { a: { cwd: '/tmp' } }, routes: [], defaults: { idle_new_hours: 12, session_brief: false } }));
  assert.ok(off.some((n) => n.startsWith('profiles.a: idle_new_hours 12:') && n.includes('session_brief: false')), off.join('\n'));
});
