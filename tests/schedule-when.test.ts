import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zonedDate, checkWhen, cronToOnCalendar } from '../src/schedule/when.js';

test('zonedDate: Jerusalem winter and summer', () => {
  assert.equal(zonedDate('2026-12-01 09:00', 'Asia/Jerusalem').toISOString(), '2026-12-01T07:00:00.000Z');
  assert.equal(zonedDate('2026-07-01T09:00', 'Asia/Jerusalem').toISOString(), '2026-07-01T06:00:00.000Z');
});
test('zonedDate: DST gap throws', () => assert.throws(() => zonedDate('2027-03-26 02:30', 'Asia/Jerusalem'), /clock change/));
test('zonedDate: bad zone throws', () => assert.throws(() => zonedDate('2026-12-01 09:00', 'Mars/Base'), /time zone/));
test('zonedDate: malformed throws', () => assert.throws(() => zonedDate('2026-02-30 09:00', 'UTC'), /at:/));
test('checkWhen: limits', () => {
  const now = new Date('2026-11-28T10:00:00Z'), tz = 'UTC';
  assert.match(checkWhen({ at: '2026-11-28 09:00' }, tz, now)!, /past/);
  assert.equal(checkWhen({ at: '2027-02-26 10:00' }, tz, now), undefined);           // exactly 90 days
  assert.match(checkWhen({ at: '2027-02-26 10:01' }, tz, now)!, /90 days/);
  assert.match(checkWhen({ cron: '*/15 * * * *' }, tz, now)!, /once each hour/);
  assert.match(checkWhen({ cron: '0,30 9 * * *' }, tz, now)!, /once each hour/);
  assert.equal(checkWhen({ cron: '0 9 * * 1' }, tz, now), undefined);
  assert.match(checkWhen({}, tz, now)!, /at or cron/);
  assert.match(checkWhen({ at: '2026-12-01 09:00', cron: '0 9 * * 1' }, tz, now)!, /at or cron/);
});
test('cronToOnCalendar', () => {
  assert.equal(cronToOnCalendar('0 9 * * 1', 'Asia/Jerusalem'), 'Mon *-*-* 09:00:00 Asia/Jerusalem');
  assert.equal(cronToOnCalendar('30 8 1 * *', 'UTC'), '*-*-01 08:30:00 UTC');
  assert.equal(cronToOnCalendar('0 9 * * 1-5', 'UTC'), 'Mon,Tue,Wed,Thu,Fri *-*-* 09:00:00 UTC');
  assert.equal(cronToOnCalendar('0 */6 * * *', 'UTC'), '*-*-* 00,06,12,18:00:00 UTC');
});
test('cron: names, steps in a range, and the guide example pass on both platforms', () => {
  const now = new Date('2026-11-28T10:00:00Z');
  assert.equal(cronToOnCalendar('30 9 * * mon-fri', 'UTC'), 'Mon,Tue,Wed,Thu,Fri *-*-* 09:30:00 UTC');
  assert.equal(cronToOnCalendar('0 9 * * SUN,sat', 'UTC'), 'Sun,Sat *-*-* 09:00:00 UTC');
  assert.equal(cronToOnCalendar('0 9-17/2 * * *', 'UTC'), '*-*-* 09,11,13,15,17:00:00 UTC');
  assert.equal(checkWhen({ cron: '30 9 * * mon-fri' }, 'UTC', now), undefined);
  assert.equal(checkWhen({ cron: '0 9-17/2 * * *' }, 'UTC', now), undefined);
});
test('cron: a day of the month and a day of the week together are refused (cron ORs them, systemd ANDs)', () => {
  assert.match(checkWhen({ cron: '0 9 1 * mon' }, 'UTC', new Date('2026-11-28T10:00:00Z'))!, /day of the month or a day of the week/);
});
