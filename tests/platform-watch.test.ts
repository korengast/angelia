import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { PlatformWatch, spanText } from '../src/daemon/platform-watch.js';
import type { Inbound, Platform } from '../src/core/types.js';

// 2026-12-01: WhatsApp refused the connection for 4.5 h and nobody was told. The watch tells the owner
// over another platform, once, and again when it is back; kept answers go out on the reconnect.

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const MIN = 60_000;

/** A watch over fakes: a clock, which platforms are up, and what it told whom. */
function fakeWatch(o: { alertAfterMs?: number; owed?: number; ownerOn?: Platform[]; statePath?: string; start?: number; tell?: (key: string, text: string) => Promise<void> } = {}) {
  let now = o.start ?? 0, sent = 0, owed = o.owed ?? 0, stuck = 0;
  const up: Partial<Record<Platform, boolean>> = { whatsapp: true, telegram: true };
  const told: { key: string; text: string }[] = [], log: string[] = [], flushed: Platform[] = [];
  const w = new PlatformWatch({
    connected: () => ({ ...up }),
    flush: async (p) => { flushed.push(p); const n = p === 'whatsapp' ? owed - stuck : 0; sent += n; owed -= n; return n; },
    owed: (p) => (p === 'whatsapp' ? owed : 0),
    sentCount: () => sent,
    ownerChat: (p) => ((o.ownerOn ?? ['telegram', 'whatsapp']).includes(p) ? `${p}:owner` : undefined),
    tell: o.tell ?? (async (key, text) => { told.push({ key, text }); }),
    alertAfterMs: o.alertAfterMs ?? 10 * MIN,
    ...(o.statePath ? { statePath: o.statePath } : {}),
    now: () => now,
    log: (l) => log.push(l),
  });
  return { w, up, told, log, flushed, at: (ms: number) => { now = ms; }, setOwed: (n: number) => { owed = n; }, setStuck: (n: number) => { stuck = n; }, sent: () => sent };
}

test('spans read as hours and minutes', () => {
  assert.equal(spanText(30_000), 'under a minute');
  assert.equal(spanText(12 * MIN), '12 min');
  assert.equal(spanText(60 * MIN), '1 h');
  assert.equal(spanText(262 * MIN + 5_000), '4 h 22 min');
});

test('a platform down past the threshold is told once over the other one, and once more when it is back', async () => {
  const f = fakeWatch();
  await f.w.tick();
  assert.deepEqual(f.told, []);
  f.up.whatsapp = false;
  f.at(1 * MIN); await f.w.tick();
  f.at(10 * MIN); await f.w.tick();
  assert.deepEqual(f.told, [], 'not before the threshold');
  f.setOwed(2);
  f.at(11 * MIN); await f.w.tick();
  assert.equal(f.told.length, 1);
  assert.equal(f.told[0].key, 'telegram:owner');
  assert.equal(f.told[0].text, 'WhatsApp has not been connected for 10 min. Answers for its chats are kept (up to 24 h) and sent when it is back. Kept now: 2.');
  for (const t of [12, 30, 120, 263]) { f.at(t * MIN); await f.w.tick(); }
  assert.equal(f.told.length, 1, 'one alert per outage');
  f.setOwed(3);
  f.up.whatsapp = true;
  f.at(263 * MIN); await f.w.tick();
  assert.deepEqual(f.flushed, ['whatsapp']);
  assert.equal(f.told.length, 2);
  assert.deepEqual(f.told[1], { key: 'telegram:owner', text: 'WhatsApp is back after 4 h 22 min. 3 kept answers sent.' });
  // Up and staying up: nothing more.
  f.at(264 * MIN); await f.w.tick();
  assert.equal(f.told.length, 2);
  // A new outage is a new alert.
  f.up.whatsapp = false;
  f.at(300 * MIN); await f.w.tick();
  f.at(311 * MIN); await f.w.tick();
  assert.equal(f.told.length, 3);
});

test('a short drop tells nobody, but its kept answers still go out on the reconnect', async () => {
  const f = fakeWatch();
  await f.w.tick();
  f.up.whatsapp = false;
  f.at(1 * MIN); await f.w.tick();
  f.setOwed(1);
  f.up.whatsapp = true;
  f.at(5 * MIN); await f.w.tick();
  assert.deepEqual(f.told, []);
  assert.deepEqual(f.flushed, ['whatsapp']);
});

test('no alert when no other platform is connected; the line goes once one is', async () => {
  const f = fakeWatch();
  f.up.whatsapp = false; f.up.telegram = false;
  await f.w.tick();
  f.at(20 * MIN); await f.w.tick();
  f.at(30 * MIN); await f.w.tick();
  assert.deepEqual(f.told, []);
  assert.equal(f.log.filter((l) => l.startsWith('whatsapp: not connected for') && l.includes('no other connected platform')).length, 1, 'logged once');
  // Telegram comes up while WhatsApp is still down: Telegram had its own outage, told nowhere.
  f.up.telegram = true;
  f.at(31 * MIN); await f.w.tick();
  assert.equal(f.told.length, 1);
  assert.match(f.told[0].text, /^WhatsApp has not been connected for 31 min\./);
});

test('no alert when the connected platform has no direct chat with an owner, or the threshold is 0', async () => {
  const a = fakeWatch({ ownerOn: ['whatsapp'] });
  a.up.whatsapp = false;
  await a.w.tick();
  a.at(60 * MIN); await a.w.tick();
  assert.deepEqual(a.told, []);
  const b = fakeWatch({ alertAfterMs: 0 });
  b.up.whatsapp = false;
  await b.w.tick();
  b.at(600 * MIN); await b.w.tick();
  assert.deepEqual(b.told, []);
});

test('a down line that failed is tried again at the next tick, and sent once', async () => {
  let fail = true;
  const told: string[] = [];
  let now = 0;
  const up: Partial<Record<Platform, boolean>> = { whatsapp: false, telegram: true };
  const w = new PlatformWatch({ connected: () => ({ ...up }), flush: async () => 0, owed: () => 0, sentCount: () => 0, ownerChat: (p) => `${p}:owner`,
    tell: async (_k, text) => { if (fail) throw new Error('telegram: network down'); told.push(text); }, alertAfterMs: 10 * MIN, now: () => now });
  await w.tick();
  now = 11 * MIN; await w.tick();
  assert.deepEqual(told, []);
  fail = false;
  now = 12 * MIN; await w.tick();
  now = 13 * MIN; await w.tick();
  assert.equal(told.length, 1);
});

test('end to end: WhatsApp down, the answer kept, the owner told on Telegram, the answer sent on the reconnect with a back line', async (t) => {
  const cfg = Config.parse({
    profiles: { a: { cwd: here } },
    routes: [
      { platform: 'whatsapp', chat: 'g@g.us', profile: 'a', mention: 'any', owners: ['u1'], allow_from: ['*'] },
      { platform: 'telegram', chat: 555, profile: 'a', owners: ['555'] },
    ],
    defaults: { max_out_per_min: 1000 },
  });
  const wa = { up: true, sent: [] as string[] }, tg: string[] = [];
  const senders = {
    whatsapp: { send: async (_c: string, text: string) => { if (!wa.up) throw new Error('whatsapp: not connected'); wa.sent.push(text); } },
    telegram: { send: async (chat: string, text: string) => { tg.push(`${chat}: ${text}`); } },
  };
  const log: string[] = [];
  const o = new Orchestrator(cfg, senders, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-watch-')), bins: { 'claude-code': FAKE }, sendRetryMs: [5], owedGapMs: 0, log: (l) => log.push(l) });
  t.after(() => o.shutdown());
  assert.equal(o.ownerChat('telegram'), 'telegram:555');
  assert.equal(o.ownerChat('whatsapp'), undefined, 'a group is never the owner\'s chat');
  let now = 0;
  const w = new PlatformWatch({
    connected: () => ({ whatsapp: wa.up, telegram: true }),
    flush: (p) => o.flushOwedOn(p), owed: (p) => o.owedCount(p), sentCount: (p) => o.lateSentCount(p),
    ownerChat: (p) => o.ownerChat(p), tell: (key, text) => o.notify(key, text), alertAfterMs: 10 * MIN, now: () => now, log: (l) => log.push(l),
  });
  await w.tick();
  wa.up = false;
  now = 1 * MIN; await w.tick();
  const msg: Inbound = { platform: 'whatsapp', chat: 'g@g.us', sender: 'u1', senderName: 'Owner', text: 'morning brief', isGroup: true, mentioned: true, media: [] };
  await o.handle(msg);
  assert.ok(log.some((l) => l.startsWith('deliver failed key=whatsapp:g@g.us')));
  assert.equal(o.owedCount('whatsapp'), 1);
  now = 12 * MIN; await w.tick();
  assert.deepEqual(tg, ['555: WhatsApp has not been connected for 11 min. Answers for its chats are kept (up to 24 h) and sent when it is back. Kept now: 1.']);
  wa.up = true;
  now = 70 * MIN; await w.tick();
  assert.equal(wa.sent.length, 1);
  assert.match(wa.sent[0], /^An answer that could not be delivered earlier:\n\necho: .*morning brief/s);
  assert.equal(tg.at(-1), '555: WhatsApp is back after 1 h 9 min. 1 kept answer sent.');
  assert.equal(o.owedCount(), 0);
  // Another reconnect sends nothing again.
  wa.up = false; now = 71 * MIN; await w.tick();
  wa.up = true; now = 72 * MIN; await w.tick();
  assert.equal(wa.sent.length, 1);
});

test('kept answers left while the platform stays up are tried again on later ticks, the wait doubling', async () => {
  const f = fakeWatch();
  await f.w.tick();
  f.setOwed(2); f.setStuck(2); // a send that fails with the platform connected
  f.at(1_000); await f.w.tick();
  assert.equal(f.flushed.length, 1);
  f.at(30_000); await f.w.tick();
  assert.equal(f.flushed.length, 1, 'a minute first');
  f.at(61_000); await f.w.tick();
  assert.equal(f.flushed.length, 2);
  f.at(61_000 + 90_000); await f.w.tick();
  assert.equal(f.flushed.length, 2, 'then two minutes');
  f.setStuck(0);
  f.at(61_000 + 120_000); await f.w.tick();
  assert.equal(f.flushed.length, 3);
  assert.equal(f.sent(), 2);
  f.at(61_000 + 125_000); await f.w.tick();
  assert.equal(f.flushed.length, 3, 'nothing left: no more rounds');
});

test('a restart during an outage keeps its clock: no second alert, and the back line counts the whole outage', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'angelia-watch-')), 'kept', 'platforms.json');
  const a = fakeWatch({ statePath: path });
  await a.w.tick();
  a.up.whatsapp = false;
  a.at(1 * MIN); await a.w.tick();
  a.at(12 * MIN); await a.w.tick();
  assert.equal(a.told.length, 1);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { whatsapp: { since: 1 * MIN, toldIn: 'telegram:owner' } });
  // The daemon restarts (the dead-socket exit) with WhatsApp still down.
  const b = fakeWatch({ statePath: path, start: 30 * MIN });
  b.up.whatsapp = false;
  b.at(30 * MIN); await b.w.tick();
  b.at(60 * MIN); await b.w.tick();
  assert.deepEqual(b.told, [], 'told before the restart already');
  b.setOwed(1);
  b.up.whatsapp = true;
  b.at(181 * MIN); await b.w.tick();
  assert.deepEqual(b.told, [{ key: 'telegram:owner', text: 'WhatsApp is back after 3 h. 1 kept answer sent.' }]);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {}, 'the clock is cleared');
  // A restart in an outage nobody was told of yet: the clock still counts from its start.
  const c = fakeWatch({ statePath: path, start: 200 * MIN });
  c.up.whatsapp = false;
  c.at(200 * MIN); await c.w.tick();
  const d = fakeWatch({ statePath: path, start: 205 * MIN });
  d.up.whatsapp = false;
  d.at(205 * MIN); await d.w.tick();
  assert.deepEqual(d.told, []);
  d.at(210 * MIN); await d.w.tick();
  assert.match(d.told[0].text, /^WhatsApp has not been connected for 10 min\./);
});

test('a down line refused for good is not tried again; one that failed for a moment backs off', async () => {
  let calls = 0;
  const refused = fakeWatch({ tell: async () => { calls++; throw Object.assign(new Error('Forbidden: bot was blocked by the user'), { error_code: 403 }); } });
  refused.up.whatsapp = false;
  await refused.w.tick();
  for (let m = 11; m < 120; m++) { refused.at(m * MIN); await refused.w.tick(); }
  assert.equal(calls, 1);
  calls = 0;
  const flaky = fakeWatch({ tell: async () => { calls++; throw new Error('telegram: network down'); } });
  flaky.up.whatsapp = false;
  await flaky.w.tick();
  for (let s = 600; s < 600 + 7 * 60; s += 15) { flaky.at(s * 1000); await flaky.w.tick(); }
  assert.equal(calls, 3, 'at 10, 11 and 13 min (the next at 17): not every 15 s');
});

test('a back line goes only when the down line went out, and waits for one still on its way', async () => {
  // Never delivered: no back line.
  const failing = fakeWatch({ tell: async () => { throw new Error('telegram: network down'); } });
  failing.up.whatsapp = false;
  await failing.w.tick();
  failing.at(11 * MIN); await failing.w.tick();
  failing.up.whatsapp = true;
  failing.at(20 * MIN); await failing.w.tick();
  // A slow down line: WhatsApp comes back while it is on its way; the back line comes after it.
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = fakeWatch({ tell: async (_k, text) => { if (text.includes('has not been')) await gate; order.push(text.split(' ').slice(1, 3).join(' ')); } });
  slow.up.whatsapp = false;
  await slow.w.tick();
  slow.at(11 * MIN);
  const alerting = slow.w.tick();
  slow.up.whatsapp = true;
  slow.at(12 * MIN);
  const back = slow.w.tick();
  release();
  await Promise.all([alerting, back]);
  assert.deepEqual(order, ['has not', 'is back']);
});

test('an outage that starts while the last one\'s answers are still going out does not change the last one\'s count', async () => {
  let sent = 0, owed = 3, now = 0;
  const up: Partial<Record<Platform, boolean>> = { whatsapp: false, telegram: true };
  const told: string[] = [];
  let w!: PlatformWatch;
  w = new PlatformWatch({
    connected: () => ({ ...up }),
    flush: async () => {
      sent += 2; owed -= 2;
      // WhatsApp drops again in the middle of the round, and a tick sees it.
      up.whatsapp = false; now = 61 * MIN; await w.tick();
      sent += 1; owed -= 1;
      return 3;
    },
    owed: (p) => (p === 'whatsapp' ? owed : 0), sentCount: () => sent, ownerChat: (p) => `${p}:owner`,
    tell: async (_k, text) => { told.push(text); }, alertAfterMs: 10 * MIN, now: () => now,
  });
  await w.tick();
  now = 11 * MIN; await w.tick();
  up.whatsapp = true; now = 60 * MIN;
  await w.tick();
  assert.equal(told.at(-1), 'WhatsApp is back after 1 h. 3 kept answers sent.');
});

test('the rounds back off on what a round may try, not on all that is kept: a chat refused for good does not slow the others', async () => {
  let now = 0, due = 0;
  const rounds: number[] = [];
  const w = new PlatformWatch({
    connected: () => ({ whatsapp: true, telegram: true }),
    flush: async () => { rounds.push(now); due = 0; return 0; },
    owed: (p) => (p === 'whatsapp' ? 1 : 0), // one answer of a refused chat, kept for its 24 h
    due: (p) => (p === 'whatsapp' ? due : 0),
    sentCount: () => 0, ownerChat: () => undefined, tell: async () => {}, alertAfterMs: 10 * MIN, now: () => now,
  });
  await w.tick(); // the first look: a fresh round tries every chat
  assert.deepEqual(rounds, [0]);
  for (now = 15_000; now < 2 * 3600_000; now += 15_000) await w.tick();
  assert.equal(rounds.length, 1, 'nothing due: no rounds');
  due = 1; // another chat's answer is due
  now += 15_000; await w.tick();
  assert.equal(rounds.length, 2, 'at once, with no wait built up');
});

test('a down line that fails with 428 is tried again, not given up', async () => {
  let calls = 0;
  const f = fakeWatch({ tell: async () => { calls++; if (calls === 1) throw Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } }); } });
  f.up.whatsapp = false;
  await f.w.tick();
  f.at(11 * MIN); await f.w.tick();
  f.at(12 * MIN); await f.w.tick();
  assert.equal(calls, 2);
});

test('a reconnect while a round runs gets one fresh round right after it', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const rounds: boolean[] = [];
  const up: Partial<Record<Platform, boolean>> = { whatsapp: true, telegram: true };
  let owed = 2;
  const w = new PlatformWatch({
    connected: () => ({ ...up }),
    flush: async (_p, _up, fresh) => { rounds.push(fresh); if (rounds.length === 1) await gate; else owed = 0; return 0; },
    owed: (p) => (p === 'whatsapp' ? owed : 0), due: () => 0,
    sentCount: () => 0, ownerChat: () => undefined, tell: async () => {}, alertAfterMs: 10 * MIN, now: () => 0,
  });
  const first = w.tick(); // the first look: a fresh round, held in its retry ladder
  up.whatsapp = false; await w.tick();
  up.whatsapp = true; const again = w.tick(); // connected anew while that round runs
  release();
  await Promise.all([first, again]);
  assert.deepEqual(rounds, [true, true]);
});
