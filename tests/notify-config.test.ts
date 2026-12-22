import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Config } from '../src/instance/config/schema.js';
import { configNotes, configWarnings } from '../src/instance/config/load.js';

const parse = (notify: object | undefined, defaults: object = {}) =>
  Config.parse({ profiles: { m: { cwd: '/x', ...(notify ? { notify } : {}) } }, routes: [], defaults });

test('notify: defaults and limits', () => {
  const c = parse({ enabled: true });
  assert.deepEqual(c.profiles.m.notify, { enabled: true, groups: false, max_recipients: 20, daily_cap: 20 });
  assert.throws(() => parse({ enabled: true, daily_cap: 0 }));
  assert.throws(() => parse({ enabled: true, daily_cap: 1001 }));
  assert.deepEqual(c.defaults.notify, { daily_cap: 30, gap_seconds: 20, approve_minutes: 10, reply_hours: 0, relay_per_hour: 30, relay_per_chat_hour: 100 });
  assert.equal(parse(undefined).profiles.m.notify, undefined);
  assert.throws(() => parse({ enabled: true, bogus: 1 }));
  assert.throws(() => parse({ enabled: true, max_recipients: 101 }));
  assert.throws(() => parse({ enabled: true, max_recipients: 0 }));
  assert.throws(() => parse(undefined, { notify: { daily_cap: 1001 } }));
  assert.throws(() => parse(undefined, { notify: { gap_seconds: 3601 } }));
  assert.throws(() => parse(undefined, { notify: { approve_minutes: 0 } }));
  assert.throws(() => parse(undefined, { notify: { bogus: 1 } }));
  assert.equal(parse(undefined, { notify: { reply_hours: 0 } }).defaults.notify.reply_hours, 0);
  assert.equal(parse(undefined, { notify: { reply_hours: 720 } }).defaults.notify.reply_hours, 720);
  assert.throws(() => parse(undefined, { notify: { reply_hours: 721 } }));
  assert.throws(() => parse(undefined, { notify: { reply_hours: 1.5 } }));
  assert.throws(() => parse(undefined, { notify: { relay_per_hour: 0 } }));
  assert.throws(() => parse(undefined, { notify: { relay_per_hour: 1001 } }));
  assert.throws(() => parse(undefined, { notify: { relay_per_chat_hour: 0 } }));
});

test('check-config: notes a notify profile, warns on a high cap or a short gap', () => {
  assert.ok(configNotes(parse({ enabled: true })).some((l) => l.includes('profiles.m') && l.includes('notify')));
  assert.ok(!configNotes(parse({ enabled: false })).some((l) => l.includes('notify')));
  assert.ok(configNotes(parse({ enabled: true }, { notify: { reply_hours: 48 } })).some((l) => l.includes('relayed into the chat that asked for 48 h') && l.includes('defaults.notify.reply_hours: 0 turns this off')));
  assert.ok(configNotes(parse({ enabled: true })).some((l) => l.includes('are not relayed (defaults.notify.reply_hours above 0 turns that on)')));
  const w = configWarnings(parse(undefined, { notify: { daily_cap: 101, gap_seconds: 4 } }));
  assert.ok(w.some((l) => l.includes('defaults.notify.daily_cap')));
  assert.ok(w.some((l) => l.includes('defaults.notify.gap_seconds')));
  assert.ok(!configWarnings(parse(undefined)).some((l) => l.includes('defaults.notify')));
});
