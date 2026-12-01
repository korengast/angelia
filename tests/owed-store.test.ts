import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { OwedStore, OWED_AGE_MS, OWED_CHARS, OWED_MAX, OWED_TOTAL } from '../src/core/session/owed.js';
import { KEPT_DIR } from '../src/core/session/kept-file.js';
import { finalSendError } from '../src/core/deliver/rate.js';
import { STATE_PRIVATE } from '../src/instance/instance.js';
import { STATE_FLOOR } from '../src/capabilities/compile.js';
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
  const s = new OwedStore(join(dir, 'owed.json'), { log: (l) => log.push(l), now: () => now });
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
  const s = new OwedStore(path, { log: (l) => log.push(l) });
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
  const clock = { now: Date.now() };
  const o = new Orchestrator(cfg, { telegram: s }, { stateDir: dir, bins: { 'claude-code': FAKE }, sendRetryMs: [5], owedGapMs: 0, now: () => clock.now, log: (l) => log.push(l) });
  return { o, sent, log, net, dir, clock };
}

test('an answer that failed is on disk; after a restart it goes out when the platform is connected, oldest first, once', async (t) => {
  const first = setup();
  first.net.down = true;
  await first.o.handle(dm('1', 'hello'));
  await first.o.handle(dm('2', 'other chat'));
  await first.o.handle(dm('1', 'again'));
  await first.o.shutdown();
  const file = JSON.parse(readFileSync(join(first.dir, 'kept', 'answers.json'), 'utf8')) as { items: { key: string }[] };
  assert.deepEqual(file.items.map((i) => i.key), ['telegram:1', 'telegram:2', 'telegram:1']);
  assert.equal(statSync(join(first.dir, 'kept', 'answers.json')).mode & 0o777, 0o600);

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
  const { o, log, clock } = setup(undefined, sender); t.after(() => o.shutdown());
  await o.handle(dm('1', 'one'));
  await o.handle(dm('1', 'two'));
  await o.handle(dm('1', 'three'));
  down = false; fails = 99;
  assert.equal(await o.flushOwedOn('telegram'), 1, 'the first went, the second failed');
  assert.equal(o.owedCount(), 2);
  assert.ok(log.some((l) => l.startsWith('late answer failed key=telegram:1')));
  fails = 0;
  assert.equal(await o.flushOwedOn('telegram'), 0, 'the chat waits a minute before a round tries it again');
  clock.now += 60_000;
  assert.equal(await o.flushOwedOn('telegram'), 2);
  const late = sent.filter((s) => s.startsWith(LATE));
  assert.deepEqual(late.map((s) => /echo: .*?(one|two|three)/s.exec(s)?.[1]), ['one', 'two', 'three']);
});

test('a chat the platform refused for good is skipped by later rounds, the others still go; a chat that failed backs off, doubling', async (t) => {
  let down = true;
  const gone = new Set(['1']);
  const fail = new Set<string>();
  const sent: { chat: string; text: string }[] = [];
  const sender = { send: async (chat: string, text: string) => {
    if (down || fail.has(chat)) throw new Error('telegram: network down');
    if (gone.has(chat)) throw Object.assign(new Error('Forbidden: bot was blocked by the user'), { error_code: 403 });
    sent.push({ chat, text });
  } };
  const { o, log, clock } = setup(undefined, sender); t.after(() => o.shutdown());
  await o.handle(dm('1', 'to the gone chat'));
  await o.handle(dm('2', 'to the live chat'));
  down = false; fail.add('2');
  assert.equal(await o.flushOwedOn('telegram'), 0, 'neither went');
  assert.ok(log.some((l) => l.startsWith('late answers held key=telegram:1')));
  assert.equal(o.owedDue('telegram'), 0, 'chat 1 for good, chat 2 for a minute');
  clock.now += 60_000;
  assert.equal(o.owedDue('telegram'), 1);
  assert.equal(await o.flushOwedOn('telegram'), 0, 'chat 2 failed a second time');
  clock.now += 60_000;
  assert.equal(o.owedDue('telegram'), 0, 'now it waits two minutes');
  clock.now += 60_000;
  fail.clear();
  assert.equal(await o.flushOwedOn('telegram'), 1);
  assert.deepEqual(sent.map((s) => s.chat), ['2']);
  assert.equal(o.owedCount(), 1, 'the refused one stays, for its age limit');
  // A round stops when the platform is down again.
  await o.handle(dm('2', 'again')); // goes out: chat 2 works
  down = true; await o.handle(dm('2', 'kept')); down = false;
  assert.equal(await o.flushOwedOn('telegram', { up: () => false }), 0);
  assert.equal(o.owedCount('telegram'), 2);
});

test('a long kept answer: when part of it went, only the rest stays, without a second heading; when none went it stays as it was', async (t) => {
  let down = true, failPart2 = false;
  const sent: string[] = [];
  const sender = { send: async (_c: string, text: string) => {
    if (down) throw new Error('telegram: network down');
    if (failPart2 && !text.startsWith(LATE)) throw new Error('telegram: network down');
    sent.push(text);
  } };
  const { o, dir, clock } = setup(undefined, sender); t.after(() => o.shutdown());
  const words = Array.from({ length: 1200 }, (_, n) => `w${n}`).join(' ');
  await o.handle(dm('1', words));
  const file = () => (JSON.parse(readFileSync(join(dir, 'kept', 'answers.json'), 'utf8')) as { items: { text: string }[] }).items;
  const original = file()[0].text;
  assert.ok(original.length > 4096, 'two parts on Telegram');
  // The whole of it fails, twice: the stored text does not change.
  assert.equal(await o.flushOwedOn('telegram'), 0);
  clock.now += 60_000;
  assert.equal(await o.flushOwedOn('telegram'), 0);
  assert.equal(file()[0].text, original);
  assert.ok(!file()[0].text.includes(LATE));
  // The first part goes, the second fails: only the rest stays, no heading in it.
  down = false; failPart2 = true;
  clock.now += 10 * 60_000;
  assert.equal(await o.flushOwedOn('telegram'), 0);
  assert.equal(sent.length, 1);
  const rest = file()[0].text;
  assert.ok(rest.length < original.length && original.endsWith(rest.trim().slice(-50)));
  assert.ok(!rest.includes(LATE));
  failPart2 = false;
  clock.now += 10 * 60_000;
  assert.equal(await o.flushOwedOn('telegram'), 1);
  assert.equal(sent.filter((s) => s.startsWith(LATE)).length, 2, 'one heading per round that sent');
  assert.equal(o.owedCount(), 0);
});

test('a kept file read back is held to the limits: no route, too many, too long, a future time; null or a folder does not stop the start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-owed-'));
  const path = join(dir, 'owed.json');
  const now = 5_000_000;
  const items = [
    { id: 'a', key: 'telegram:gone', text: 'x', at: now - 1 },
    ...Array.from({ length: OWED_MAX + 2 }, (_, n) => ({ id: `b${n}`, key: 'telegram:1', text: `t${n}`, at: now - 100 + n })),
    { id: 'c', key: 'telegram:2', text: 'y'.repeat(OWED_CHARS + 5), at: now + 3600_000 },
    { id: 'd', key: 'telegram:2', text: 5, at: now },
  ];
  writeFileSync(path, JSON.stringify({ version: 1, items }));
  const log: string[] = [];
  const s = new OwedStore(path, { log: (l) => log.push(l), now: () => now, routed: (k) => k !== 'telegram:gone' });
  assert.equal(s.count('telegram:gone'), 0);
  assert.ok(log.some((l) => l === 'owed answer dropped key=telegram:gone reason=no route reaches this chat'));
  assert.equal(s.count('telegram:1'), OWED_MAX);
  assert.equal(s.first('telegram:1')!.text, 't0', 'the oldest are kept');
  const c = s.first('telegram:2')!;
  assert.equal(c.text.length, OWED_CHARS);
  assert.equal(c.at, now, 'a time in the future is taken as now');
  assert.equal(s.count('telegram:2'), 1, 'an item of the wrong shape is left out');
  assert.equal(new OwedStore(path, { now: () => now }).count(), OWED_MAX + 1, 'the cleaned list is what is on disk');
  // null, a folder, an unreadable file: logged, and the store starts empty.
  writeFileSync(path, 'null');
  assert.equal(new OwedStore(path, { log: (l) => log.push(l) }).count(), 0);
  assert.match(log.at(-1)!, /^owed\.json could not be read \(not the expected content\)/);
  const d2 = mkdtempSync(join(tmpdir(), 'angelia-owed-'));
  mkdirSync(join(d2, 'owed.json'));
  assert.equal(new OwedStore(join(d2, 'owed.json'), { log: (l) => log.push(l) }).count(), 0);
  assert.match(log.at(-1)!, /not a plain file/);
  const d3 = mkdtempSync(join(tmpdir(), 'angelia-owed-'));
  writeFileSync(join(d3, 'owed.json'), '{"items":[]}');
  chmodSync(join(d3, 'owed.json'), 0o000);
  assert.equal(new OwedStore(join(d3, 'owed.json'), { log: (l) => log.push(l) }).count(), 0);
  chmodSync(d3, 0o500); // nor can it be moved aside
  try { assert.equal(new OwedStore(join(d3, 'owed.json'), { log: (l) => log.push(l) }).count(), 0); } finally { chmodSync(d3, 0o700); }
});

test('the temporary file never follows a planted link, and damaged copies older than 7 days are deleted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-owed-'));
  const target = join(dir, 'target.txt');
  writeFileSync(target, 'keep me');
  symlinkSync(target, join(dir, 'owed.json.tmp'));
  const s = new OwedStore(join(dir, 'owed.json'));
  s.add('telegram:1', 'x');
  assert.equal(readFileSync(target, 'utf8'), 'keep me');
  assert.ok(!lstatSync(join(dir, 'owed.json')).isSymbolicLink());
  const now = Date.now();
  writeFileSync(join(dir, `owed.json.damaged-${now - 8 * 24 * 3600_000}`), 'old');
  writeFileSync(join(dir, `owed.json.damaged-${now - 3600_000}`), 'recent');
  new OwedStore(join(dir, 'owed.json'), { now: () => now });
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('damaged')), [`owed.json.damaged-${now - 3600_000}`]);
});

test('the kept folder is in the deny floor: the file, its temporary and damaged copies', () => {
  assert.ok(STATE_PRIVATE.dirs.includes(KEPT_DIR));
  assert.ok(STATE_FLOOR.includes(`${KEPT_DIR}/**`));
});

test('a 428 (the socket closed under the send) is a connection\'s failure, not a refusal; a new connection tries refused chats again', async (t) => {
  assert.equal(finalSendError(Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } })), false);
  assert.equal(finalSendError(Object.assign(new Error('x'), { output: { statusCode: 440 } })), false);
  assert.equal(finalSendError(Object.assign(new Error('Forbidden'), { error_code: 403 })), true);
  let mode: 'down' | '428' | '403' | 'ok' = 'down';
  const sent: string[] = [];
  const sender = { send: async (_c: string, text: string) => {
    if (mode === 'down') throw new Error('telegram: network down');
    if (mode === '428') throw Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } });
    if (mode === '403') throw Object.assign(new Error('Forbidden: bot was blocked by the user'), { error_code: 403 });
    sent.push(text);
  } };
  const { o, log, clock } = setup(undefined, sender); t.after(() => o.shutdown());
  await o.handle(dm('1', 'hello'));
  mode = '428';
  assert.equal(await o.flushOwedOn('telegram'), 0);
  assert.ok(!log.some((l) => l.startsWith('late answers held')), 'not marked refused');
  clock.now += 60_000;
  assert.equal(o.owedDue('telegram'), 1, 'tried again after the wait');
  mode = '403';
  assert.equal(await o.flushOwedOn('telegram'), 0);
  clock.now += 3600_000;
  assert.equal(o.owedDue('telegram'), 0, 'refused for good');
  mode = 'ok';
  assert.equal(await o.flushOwedOn('telegram', { fresh: true }), 1, 'a new connection tries it again');
});

test('a stale wait or refusal mark does not outlive the chat\'s answers or a message that went to it', async (t) => {
  let mode: 'down' | '403' | 'ok' = 'down';
  const sender = { send: async () => {
    if (mode === 'down') throw new Error('telegram: network down');
    if (mode === '403') throw Object.assign(new Error('Forbidden'), { error_code: 403 });
  } };
  const { o, clock } = setup(undefined, sender); t.after(() => o.shutdown());
  await o.handle(dm('1', 'first'));
  mode = '403';
  await o.flushOwedOn('telegram');
  assert.equal(o.owedDue('telegram'), 0);
  // The answer ages out; a new outage keeps a new one: the old mark does not skip it.
  clock.now += 25 * 3600_000;
  assert.equal(o.owedCount(), 0);
  mode = 'down';
  await o.handle(dm('1', 'second'));
  assert.equal(o.owedDue('telegram'), 1);
  // A mark, then a message that goes out to the chat: the mark is gone.
  mode = '403';
  await o.flushOwedOn('telegram');
  assert.equal(o.owedDue('telegram'), 0);
  mode = 'down';
  await o.handle(dm('1', 'third')); // kept too
  mode = 'ok';
  await o.notify('telegram:1', 'a line that goes out');
  assert.equal(o.owedCount(), 0, 'the message carried the kept answers');
  mode = 'down';
  await o.handle(dm('1', 'fourth'));
  assert.equal(o.owedDue('telegram'), 1);
});

test('a very long answer sent as text and a file: nothing out keeps the full text; the text out and the file failed keeps only the rest', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  let down = true, fileFails = true;
  const sent: string[] = [], files: number[] = [];
  const sender = {
    send: async (_c: string, text: string) => { if (down) throw new Error('telegram: network down'); sent.push(text); },
    sendMedia: async (_c: string, m: { bytes: number }) => { if (down || fileFails) throw new Error('telegram: network down'); files.push(m.bytes); },
  };
  const dir = mkdtempSync(join(tmpdir(), 'angelia-owed-long-'));
  const clock = { now: Date.now() };
  const o = new Orchestrator(cfg, { telegram: sender }, { stateDir: dir, bins: { 'claude-code': FAKE }, sendRetryMs: [5], owedGapMs: 0, chunkGapMs: [0, 0], now: () => clock.now });
  t.after(() => o.shutdown());
  const words = Array.from({ length: 5000 }, (_, n) => `w${n}`).join(' ');
  const file = () => (JSON.parse(readFileSync(join(dir, 'kept', 'answers.json'), 'utf8')) as { items: { text: string }[] }).items;
  // Nothing went out: the full answer is kept, not the cut list.
  await o.handle(dm('1', words));
  const original = file()[0].text;
  assert.ok(original.length > 4 * 4096, 'more than four parts: sent as a start and a file');
  assert.ok(original.includes('w4999'), 'the full answer is kept');
  assert.ok(!original.includes("more messages' worth"), 'not the cut list');
  down = false; fileFails = false;
  assert.equal(await o.flushOwedOn('telegram'), 1);
  // The start goes as text and the file fails: only what the file stood for is kept, and the start is
  // not sent again.
  fileFails = true; sent.length = 0;
  await o.handle(dm('1', words));
  assert.equal(sent.length, 4, 'the start and the note');
  const rest = file()[0].text;
  assert.ok(rest.length < original.length && rest.includes('w4999') && !rest.includes(' w0 '));
  assert.ok(!rest.includes(LATE) && !rest.includes("more messages' worth"));
  sent.length = 0;
  clock.now += 60_000;
  assert.equal(await o.flushOwedOn('telegram'), 1);
  assert.ok(!sent.some((s) => s.includes('echo:')), 'the start of the answer did not go out twice');
  assert.equal(o.owedCount(), 0);
});

test('a very long kept answer goes as plain text parts: no file is promised, so none can be missing', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  let down = true;
  const sent: string[] = [];
  let files = 0;
  const sender = {
    send: async (_c: string, text: string) => { if (down) throw new Error('telegram: network down'); sent.push(text); },
    sendMedia: async () => { files++; throw new Error('upload failed'); },
  };
  const o = new Orchestrator(cfg, { telegram: sender }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-owed-plain-')), bins: { 'claude-code': FAKE }, sendRetryMs: [5], owedGapMs: 0, chunkGapMs: [0, 0] });
  t.after(() => o.shutdown());
  await o.handle(dm('1', Array.from({ length: 5000 }, (_, n) => `w${n}`).join(' ')));
  down = false;
  assert.equal(await o.flushOwedOn('telegram'), 1);
  assert.equal(files, 0, 'no file tried');
  assert.ok(sent.length > 4);
  assert.ok(sent[0].startsWith(LATE));
  assert.ok(!sent.some((s) => s.includes("more messages' worth") || s.includes('attached file')));
  assert.ok(sent.at(-1)!.includes('w4999'));
  assert.equal(o.owedCount(), 0);
});

test('a chat that took some of its answers in a round starts its wait count again', async (t) => {
  let down = true, failFrom = Infinity, sends = 0;
  const sender = { send: async () => { if (down) throw new Error('telegram: network down'); if (++sends >= failFrom) throw new Error('telegram: network down'); } };
  const { o, clock } = setup(undefined, sender); t.after(() => o.shutdown());
  for (const w of ['one', 'two', 'three']) await o.handle(dm('1', w));
  // Two rounds with nothing out: the wait is 2 min.
  await o.flushOwedOn('telegram');
  clock.now += 60_000;
  await o.flushOwedOn('telegram');
  clock.now += 60_000;
  assert.equal(o.owedDue('telegram'), 0);
  clock.now += 60_000;
  // A round where the first goes and the second fails: the count starts again, so 1 min, not 4.
  down = false; sends = 0; failFrom = 2;
  assert.equal(await o.flushOwedOn('telegram'), 1);
  clock.now += 60_000;
  assert.equal(o.owedDue('telegram'), 1);
});
