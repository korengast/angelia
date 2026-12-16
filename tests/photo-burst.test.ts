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
