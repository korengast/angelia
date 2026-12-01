import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { OwedStore, OWED_AGE_MS, OWED_CHARS, OWED_MAX, OWED_TOTAL } from '../src/core/session/owed.js';
import type { Inbound } from '../src/core/types.js';

// Answers a chat could not be sent while its platform was down (2026-12-01: WhatsApp 405 for 4.5 h):
// kept on disk, sent when the platform is back, never twice.

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const LATE = 'An answer that could not be delivered earlier:';
const dm = (chat: string, text: string): Inbound => ({ platform: 'telegram', chat, sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });

test('owed answers are written to a 0600 file and read back by a new store (a restart)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-owed-'));
  const path = join(dir, 'owed.json');
  const a = new OwedStore(path);
  assert.ok(a.add('telegram:1', 'one'));
  assert.ok(a.add('telegram:1', 'two'));
  assert.ok(a.add('whatsapp:g@g.us', 'three'));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const b = new OwedStore(path);
  assert.equal(b.count(), 3);
  assert.deepEqual(b.keys(), ['telegram:1', 'whatsapp:g@g.us']);
  assert.equal(b.first('telegram:1')!.text, 'one', 'oldest first');
  b.remove(b.first('telegram:1')!.id);
  assert.equal(new OwedStore(path).first('telegram:1')!.text, 'two', 'a removal is on disk too');
});

test('owed answers are capped per chat and in all, cut when very long, and dropped with a log line past the age limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-owed-'));
  const log: string[] = [];
  let now = 1_000_000;
  const s = new OwedStore(join(dir, 'owed.json'), (l) => log.push(l), () => now);
  for (let n = 0; n < OWED_MAX; n++) assert.ok(s.add('telegram:1', `a${n}`));
  assert.equal(s.add('telegram:1', 'one too many'), false);
  assert.match(log.at(-1)!, /^owed answer dropped key=telegram:1 reason=5 kept for this chat already chars=12$/);
  for (let n = 0; s.count() < OWED_TOTAL; n++) s.add(`telegram:${100 + Math.floor(n / OWED_MAX)}`, 'x');
  assert.equal(s.add('telegram:9999', 'over the total'), false);
  assert.match(log.at(-1)!, /reason=100 kept in all already/);
  assert.equal(s.count(), OWED_TOTAL);
  // A day later, every one of them goes, one line each.
  now += OWED_AGE_MS;
  log.length = 0;
  assert.equal(s.first('telegram:1'), undefined);
  assert.equal(s.count(), 0);
  assert.equal(log.length, OWED_TOTAL);
  assert.match(log[0], /^owed answer dropped key=telegram:1 reason=older than 24 h chars=2$/);
  assert.ok(s.add('telegram:1', 'y'.repeat(OWED_CHARS + 10)));
  const kept = s.first('telegram:1')!.text;
  assert.equal(kept.length, OWED_CHARS);
  assert.ok(kept.endsWith('[cut: too long to keep]'));
});

test('a damaged owed file is moved aside and the store starts empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-owed-'));
  const path = join(dir, 'owed.json');
  writeFileSync(path, '{"items": [');
  const log: string[] = [];
  const s = new OwedStore(path, (l) => log.push(l));
  assert.equal(s.count(), 0);
  assert.ok(!existsSync(path));
  assert.ok(readdirSync(dir).some((f) => f.startsWith('owed.json.damaged-')));
  assert.match(log[0], /^owed\.json could not be read/);
});

/** One DM chat on the fake CLI, a sender that can be made to fail, and the state folder kept. */
function setup(dir = mkdtempSync(join(tmpdir(), 'angelia-owed-orch-')), sender?: { send: (c: string, text: string) => Promise<void> }) {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }, { platform: 'telegram', chat: 2, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: { chat: string; text: string }[] = [], log: string[] = [];
  const net = { down: false };
  const s = sender ?? { send: async (chat: string, text: string) => { if (net.down) throw new Error('telegram: network down'); sent.push({ chat, text }); } };
  const o = new Orchestrator(cfg, { telegram: s }, { stateDir: dir, bins: { 'claude-code': FAKE }, sendRetryMs: [5], owedGapMs: 0, log: (l) => log.push(l) });
  return { o, sent, log, net, dir };
}

test('an answer that failed is on disk; after a restart it goes out when the platform is connected, oldest first, once', async (t) => {
  const first = setup();
  first.net.down = true;
  await first.o.handle(dm('1', 'hello'));
  await first.o.handle(dm('2', 'other chat'));
  await first.o.handle(dm('1', 'again'));
  await first.o.shutdown();
  const file = JSON.parse(readFileSync(join(first.dir, 'owed.json'), 'utf8')) as { items: { key: string }[] };
  assert.deepEqual(file.items.map((i) => i.key), ['telegram:1', 'telegram:2', 'telegram:1']);
  assert.equal(statSync(join(first.dir, 'owed.json')).mode & 0o777, 0o600);

  // The next daemon, same state folder.
  const { o, sent, log } = setup(first.dir); t.after(() => o.shutdown());
  assert.equal(o.owedCount('telegram'), 3);
  assert.equal(o.owedCount('whatsapp'), 0);
  assert.equal(await o.flushOwedOn('telegram'), 3);
  assert.deepEqual(sent.map((s) => s.chat), ['1', '1', '2']);
  assert.ok(sent.every((s) => s.text.startsWith(LATE)));
  assert.match(sent[0].text, /hello/);
  assert.match(sent[1].text, /again/);
  assert.equal(o.owedCount(), 0);
  assert.equal(o.lateSentCount('telegram'), 3);
  assert.equal(log.filter((l) => l.startsWith('late answer delivered key=telegram:1')).length, 2);
  // Nothing twice: neither another connect nor the next message sends them again.
  assert.equal(await o.flushOwedOn('telegram'), 0);
  sent.length = 0;
  await o.handle(dm('1', '/status'));
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].text.startsWith(LATE));
});

test('a connect and the next message at the same time send a kept answer once', async (t) => {
  let slow = false, down = true;
  const sent: string[] = [];
  const sender = { send: async (_c: string, text: string) => { if (down) throw new Error('telegram: network down'); if (slow) await new Promise((r) => setTimeout(r, 30)); sent.push(text); } };
  const { o } = setup(undefined, sender); t.after(() => o.shutdown());
  await o.handle(dm('1', 'hello'));
  await o.handle(dm('1', 'two'));
  down = false; slow = true;
  await Promise.all([o.handle(dm('1', '/status')), o.flushOwedOn('telegram'), o.flushOwedOn('telegram')]);
  assert.equal(sent.filter((s) => s.startsWith(LATE)).length, 2, sent.join('\n---\n'));
  assert.equal(sent.filter((s) => s.startsWith(LATE) && s.includes('hello')).length, 1);
  assert.equal(o.owedCount(), 0);
});

test('a flush stops at the first send that fails and keeps that answer and the rest', async (t) => {
  let fails = 0, down = true;
  const sent: string[] = [];
  const sender = { send: async (_c: string, text: string) => { if (down || (text.startsWith(LATE) && text.includes('two') && fails-- > 0)) throw new Error('telegram: network down'); sent.push(text); } };
  const { o, log } = setup(undefined, sender); t.after(() => o.shutdown());
  await o.handle(dm('1', 'one'));
  await o.handle(dm('1', 'two'));
  await o.handle(dm('1', 'three'));
  down = false; fails = 99;
  assert.equal(await o.flushOwedOn('telegram'), 1, 'the first went, the second failed');
  assert.equal(o.owedCount(), 2);
  assert.ok(log.some((l) => l.startsWith('late answer failed key=telegram:1')));
  fails = 0;
  assert.equal(await o.flushOwedOn('telegram'), 2);
  const late = sent.filter((s) => s.startsWith(LATE));
  assert.deepEqual(late.map((s) => /echo: .*?(one|two|three)/s.exec(s)?.[1]), ['one', 'two', 'three']);
});

test('a chat that refuses its kept answer does not hold back the next chat\'s; two failing in a row stop the round', async (t) => {
  let down = true;
  const gone = new Set(['1']);
  const sent: { chat: string; text: string }[] = [];
  const sender = { send: async (chat: string, text: string) => {
    if (down) throw new Error('telegram: network down');
    if (gone.has(chat)) throw Object.assign(new Error('Forbidden: bot was blocked by the user'), { error_code: 403 });
    sent.push({ chat, text });
  } };
  const { o } = setup(undefined, sender); t.after(() => o.shutdown());
  await o.handle(dm('1', 'to the gone chat'));
  await o.handle(dm('2', 'to the live chat'));
  down = false;
  assert.equal(await o.flushOwedOn('telegram'), 1);
  assert.deepEqual(sent.map((s) => s.chat), ['2']);
  assert.equal(o.owedCount(), 1, 'the refused one stays, for its age limit');
  // Both chats failing: the round stops after two.
  gone.add('2');
  down = true;
  await o.handle(dm('2', 'again'));
  down = false;
  assert.equal(await o.flushOwedOn('telegram'), 0);
  assert.equal(o.owedCount(), 2);
});
