import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Config } from '../src/instance/config/schema.js';
import { configNotes } from '../src/instance/config/load.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { idleHours, idleDue, idleLength, idleNeutral } from '../src/core/idle-reset.js';
import { SessionMap } from '../src/core/session/map.js';
import { RecentLog } from '../src/core/session/recent.js';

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

test('idleLength: minutes under an hour, else whole hours', () => {
  assert.equal(idleLength(30 * 60_000), '30 min');
  assert.equal(idleLength(13.7 * H), '13 h');
});

test('SessionMap: a CLI command typed as is does not move the idle clock; touch and undoIdleReset', () => {
  const m = new SessionMap(join(mkdtempSync(join(tmpdir(), 'angelia-map-')), 'sessions.json'));
  const a = m.startNew('k', '', 'claude-code');
  m.recordTurn('k', a.id, 'x', 'claude-code');
  a.last_used_at = at(0);
  m.recordTurn('k', a.id, '/compact', 'claude-code', false);
  assert.equal(a.last_used_at, at(0));
  m.touch('k');
  assert.notEqual(a.last_used_at, at(0));
  const b = m.startNew('k', '', 'claude-code');
  assert.equal(m.undoIdleReset('k', a.id, b.id), true);
  assert.equal(m.getActive('k')!.id, a.id);
  assert.equal(m.undoIdleReset('k', a.id, b.id), false);
});

test('check-config notes a route that sets its own limit, off included', () => {
  const cfg = Config.parse({ profiles: { a: { cwd: '/tmp', idle_new_hours: 6 } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a', idle_new_hours: 0 }, { platform: 'telegram', chat: 2, profile: 'a', idle_new_hours: 2 }] });
  const notes = configNotes(cfg).filter((n) => n.includes('idle_new_hours'));
  assert.ok(notes.some((n) => n.startsWith('routes[0] (telegram 1): idle_new_hours 0: off')), notes.join('\n'));
  assert.ok(notes.some((n) => n.startsWith('routes[1] (telegram 2): idle_new_hours 2: a turn after 2 h')), notes.join('\n'));
});

test('idleNeutral: only commands that read or tidy the session', () => {
  assert.equal(idleNeutral('/compact'), true);
  assert.equal(idleNeutral('/cost now'), true);
  assert.equal(idleNeutral('/deploy staging'), false);
  assert.equal(idleNeutral('hello'), false);
});

test('RecentLog.dropLoneUser: a message a failed turn kept alone goes once it is answered again', () => {
  const r = new RecentLog(mkdtempSync(join(tmpdir(), 'angelia-recent-')), () => {});
  r.add('k', [{ role: 'user', who: 'A', text: 'one' }, { role: 'agent', text: 'ans' }]);
  r.add('k', [{ role: 'user', who: 'A', text: 'two' }]);
  r.dropLoneUser('k', 'one');
  assert.equal(r.of('k').length, 3);
  r.dropLoneUser('k', 'two');
  assert.deepEqual(r.of('k').map((x) => x.text), ['one', 'ans']);
});
