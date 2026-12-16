import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { Bursts, BURST_MAX_FILES, burstable, mergeInbound } from '../src/core/burst.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const msg = (text: string, extra: Partial<Inbound> = {}): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [], ...extra });
const photo = (n: number, caption = '', extra: Partial<Inbound> = {}) => msg(caption, { media: [`/x/.inbox/p${n}.jpg`], ...extra });

function setup(burst_ms = 150) {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000, burst_ms } });
  const sent: { chat: string; text: string }[] = [];
  const sender = { send: async (chat: string, text: string) => { sent.push({ chat, text }); } };
  const logs: string[] = [];
  const o = new Orchestrator(cfg, { telegram: sender }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-burst-')), bins: { 'claude-code': FAKE }, log: (l: string) => logs.push(l) });
  return { o, sent, logs };
}

test('burst_ms defaults to 2500 ms and 0 turns it off', () => {
  assert.equal(Config.parse({ profiles: {}, routes: [] }).defaults.burst_ms, 2500);
  assert.throws(() => Config.parse({ profiles: {}, routes: [], defaults: { burst_ms: 60_000 } }));
});

test('burstable: files with no text or a caption from a person; not text, commands or local messages', () => {
  assert.equal(burstable(photo(1)), true);
  assert.equal(burstable(photo(1, 'our trip')), true);
  assert.equal(burstable(msg('hello')), false);
  assert.equal(burstable(photo(1, '/new')), false);
  assert.equal(burstable(photo(1, '', { surface: 'app' })), false);
  assert.equal(burstable(photo(1, '', { sender: 'local' })), false);
  assert.equal(burstable(photo(1, '', { heldAt: 1 })), false);
});

test('mergeInbound keeps every file in order and every caption', () => {
  const m = mergeInbound([photo(1, 'first'), photo(2), msg('second', { media: ['/x/v.mp4'], mentioned: true })]);
  assert.deepEqual(m.media, ['/x/.inbox/p1.jpg', '/x/.inbox/p2.jpg', '/x/v.mp4']);
  assert.equal(m.text, 'first\nsecond');
  assert.equal(m.mentioned, true);
});

test('Bursts: another sender cuts the burst; the file cap starts a new one', async () => {
  const runs: Inbound[] = [];
  const b = new Bursts(() => 10_000, async (i) => { runs.push(i); });
  void b.add('k', photo(1));
  void b.add('k', photo(2, '', { sender: 'u2' }));
  assert.equal(runs.length, 1, 'the first sender\'s burst went at once');
  for (let n = 0; n < BURST_MAX_FILES; n++) void b.add('k', photo(10 + n, '', { sender: 'u2' }));
  assert.equal(runs.length, 2, 'a full burst went when one more file came');
  assert.equal(runs[1].media.length, BURST_MAX_FILES);
  b.cutAll();
  assert.equal(runs.length, 3);
});

test('ten photos and a video in a row are one turn and one reply', async (t) => {
  const { o, sent } = setup(); t.after(() => o.shutdown());
  const all: Promise<void>[] = [];
  for (let n = 0; n < 10; n++) all.push(o.handle(photo(n, n === 0 ? 'from the beach' : '')));
  all.push(o.handle(msg('', { media: ['/x/.inbox/v.mp4'] })));
  await Promise.all(all);
  assert.equal(sent.length, 1, sent.map((s) => s.text).join(' | '));
  for (let n = 0; n < 10; n++) assert.match(sent[0].text, new RegExp(`p${n}\\.jpg`));
  assert.match(sent[0].text, /v\.mp4/);
  assert.match(sent[0].text, /from the beach/);
});

test('a text message ends the burst and goes after it; plain text is not delayed', async (t) => {
  const { o, sent } = setup(5000); t.after(() => o.shutdown());
  const p1 = o.handle(photo(1));
  const p2 = o.handle(photo(2));
  const t0 = Date.now();
  await Promise.all([p1, p2, o.handle(msg('what do you see'))]);
  assert.ok(Date.now() - t0 < 4000, 'nobody waited for the quiet window');
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /p1\.jpg[\s\S]*p2\.jpg/);
  assert.match(sent[1].text, /what do you see/);
});

test('burst_ms 0: every file is its own turn', async (t) => {
  const { o, sent } = setup(0); t.after(() => o.shutdown());
  await Promise.all([o.handle(photo(1)), o.handle(photo(2))]);
  assert.equal(sent.length, 2);
});

test('a full queue merges a message into the last waiting turn of the same sender, not dropping it', async (t) => {
  const { o, sent, logs } = setup(0); t.after(() => o.shutdown());
  const all: Promise<void>[] = [];
  // One running (SLOW) and nine waiting fill the chat (QUEUE_MAX 10).
  all.push(o.handle(msg('SLOW first')));
  for (let n = 0; n < 9; n++) all.push(o.handle(msg(`waiting ${n}`)));
  assert.equal(o.queueFull('telegram:1'), true);
  all.push(o.handle(photo(99, 'late photo')));
  await Promise.all(all);
  assert.ok(!logs.some((l) => /reason=queue-full/.test(l) && /drop/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /merged key=telegram:1 reason=queue-full/.test(l)));
  assert.equal(sent.length, 10);
  assert.match(sent.at(-1)!.text, /waiting 8[\s\S]*late photo[\s\S]*p99\.jpg/);
});

test('a full queue still drops a message from another sender', async (t) => {
  const { o, logs } = setup(0); t.after(() => o.shutdown());
  const all: Promise<void>[] = [];
  all.push(o.handle(msg('SLOW first')));
  for (let n = 0; n < 9; n++) all.push(o.handle(msg(`waiting ${n}`)));
  all.push(o.handle(msg('me too', { sender: 'u9' })));
  await Promise.all(all);
  assert.ok(logs.some((l) => /reason=queue-full/.test(l) && !/merged/.test(l)), logs.join('\n'));
});

test('Bursts: a mentioned file and an unmentioned one never share a burst (each passes its own mention gate)', () => {
  const runs: Inbound[] = [];
  const b = new Bursts(() => 10_000, async (i) => { runs.push(i); });
  void b.add('k', photo(1, 'private for the group'));
  void b.add('k', photo(2, '@bot what is this', { mentioned: true }));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].mentioned, false);
  b.cutAll();
  assert.equal(runs[1].mentioned, true);
  assert.deepEqual(runs[1].media, ['/x/.inbox/p2.jpg']);
});

test('a mention-only group: an unmentioned photo does not ride along on a mentioned one', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: -5, profile: 'a', allow_from: ['*'] }], defaults: { max_out_per_min: 1000, burst_ms: 150 } });
  const sent: { chat: string; text: string }[] = [];
  const logs: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (chat: string, text: string) => { sent.push({ chat, text }); } } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-burst-')), bins: { 'claude-code': FAKE }, log: (l: string) => logs.push(l) });
  t.after(() => o.shutdown());
  const g = { chat: '-5', isGroup: true };
  await Promise.all([o.handle(photo(1, 'private for the group', g)), o.handle(photo(2, '@bot what is this', { ...g, mentioned: true }))]);
  assert.equal(sent.length, 1, sent.map((s) => s.text).join(' | '));
  assert.doesNotMatch(sent[0].text, /p1\.jpg|private for the group/);
  assert.match(sent[0].text, /p2\.jpg/);
});

test('Bursts: a file still downloading holds the burst past the quiet window, then it joins', async () => {
  const runs: Inbound[] = [];
  const b = new Bursts(() => 40, async (i) => { runs.push(i); });
  void b.add('k', photo(1));
  const release = b.hold('k', 'u1');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(runs.length, 0, 'the quiet window passed while the video downloaded');
  void b.add('k', msg('', { media: ['/x/v.mp4'] }));
  release();
  release(); // twice is once
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].media, ['/x/.inbox/p1.jpg', '/x/v.mp4']);
});

test('Bursts: a hold of another sender does not keep a burst open', async () => {
  const runs: Inbound[] = [];
  const b = new Bursts(() => 30, async (i) => { runs.push(i); });
  void b.add('k', photo(1));
  const release = b.hold('k', 'u2');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(runs.length, 1);
  release();
});

test('orchestrator: a slow download from the same sender stays in one turn', async (t) => {
  const { o, sent } = setup(100); t.after(() => o.shutdown());
  const p1 = o.handle(photo(1));
  const release = o.fileComing(msg(''));
  await new Promise((r) => setTimeout(r, 300));
  const p2 = o.handle(msg('', { media: ['/x/.inbox/v.mp4'] }));
  release();
  await Promise.all([p1, p2]);
  assert.equal(sent.length, 1, sent.map((s) => s.text).join(' | '));
  assert.match(sent[0].text, /p1\.jpg[\s\S]*v\.mp4/);
});

test('desk app Stop and New drop an open burst, counted as waiting', async (t) => {
  for (const name of ['stop', 'new'] as const) {
    const { o, sent } = setup(300); t.after(() => o.shutdown());
    const p = o.handle(photo(1));
    void o.handle(photo(2));
    const said = await o.appCommand('telegram:1', name);
    assert.match(said, /1 waiting message dropped/, `${name}: ${said}`);
    await p;
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!sent.some((s) => /p1\.jpg/.test(s.text)), `${name}: the photos ran after ${name}`);
  }
});

test('a file that could not be downloaded stays in the burst as a caption line', async (t) => {
  assert.equal(burstable(msg('[the image sent could not be downloaded]', { mediaFailed: true })), true);
  const { o, sent } = setup(); t.after(() => o.shutdown());
  await Promise.all([o.handle(photo(1)), o.handle(msg('[the image sent could not be downloaded]', { mediaFailed: true })), o.handle(photo(3))]);
  assert.equal(sent.length, 1, sent.map((s) => s.text).join(' | '));
  assert.match(sent[0].text, /p1\.jpg[\s\S]*p3\.jpg/);
});

test('a full queue does not merge a quoted message or past the file cap', async (t) => {
  const { o, sent, logs } = setup(0); t.after(() => o.shutdown());
  const all: Promise<void>[] = [];
  all.push(o.handle(msg('SLOW first')));
  for (let n = 0; n < 9; n++) all.push(o.handle(msg(`waiting ${n}`)));
  all.push(o.handle(msg('what about this one', { quoted: 'an earlier line' })));
  all.push(o.handle(msg('', { media: Array.from({ length: BURST_MAX_FILES + 1 }, (_, n) => `/x/.inbox/q${n}.jpg`) })));
  await Promise.all(all);
  assert.ok(!logs.some((l) => /merged/.test(l)), logs.join('\n'));
  assert.ok(!sent.some((s) => /what about this one|q0\.jpg/.test(s.text)));
});
