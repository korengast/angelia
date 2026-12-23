import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import { LINES } from '../src/core/lines.js';
import { Orchestrator, type Sent } from '../src/core/orchestrator.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { PluginReplies, REPLY_IDS_MAX, REPLY_KEEP_MS } from '../src/plugin/replies.js';
import type { ReplyHandler } from '../src/plugin/types.js';
import type { Inbound } from '../src/core/types.js';
import { openAsks } from './asker.js';
import { brainIn, pause, plugins, until } from './plugin-reply-rig.js';

/** A reply to a message a plugin sent with `trackReplies` (registerReplyHandler), through the orchestrator. */
const A = 'telegram:-1', B = 'telegram:-2';
const ASK = 'aaaa1111-0000-4000-8000-000000000001';

async function setup(t: { after(fn: () => unknown): void }, ids = ['one'], runs: Record<string, ReplyHandler | null> = {}, o2: { timeouts?: object; stateDir?: string; send?: (chat: string, text: string, n: number) => Promise<Sent | void> } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-reply-'));
  const cfg = Config.parse({
    profiles: { a: { cwd } },
    routes: [-1, -2].map((chat) => ({ platform: 'telegram', chat, profile: 'a', mention: 'required', owners: ['7'], allow_from: ['7', '9'] })),
    defaults: { max_out_per_min: 1000, burst_ms: 0 },
  });
  const p = plugins(ids, runs, o2.timeouts);
  const sent: { chat: string; text: string }[] = [], logs: string[] = [];
  let n = 500;
  const send = async (chat: string, text: string) => { sent.push({ chat, text }); const id = ++n; return o2.send ? o2.send(chat, text, id) : { id: String(id) }; };
  const o = new Orchestrator(cfg, { telegram: { send } }, { stateDir: o2.stateDir ?? mkdtempSync(join(tmpdir(), 'angelia-reply-orch-')), plugins: p.reg, bareAnswerMinMs: 0, sendRetryMs: [], chunkGapMs: [0, 0], log: (l) => logs.push(l) });
  t.after(() => o.shutdown());
  await p.start(o);
  const fa = brainIn(o, A), fb = brainIn(o, B);
  const reply = (key: string, text: string, id: string | undefined, extra: Partial<Inbound> = {}): Promise<void> =>
    o.handle({ platform: 'telegram', chat: key.slice(9), sender: '7', text, isGroup: true, mentioned: true, media: [], at: Date.now(), reply: { ...(id ? { id } : {}), ours: true }, ...extra });
  return { ...p, o, cfg, sent, logs, fa, fb, reply, texts: () => sent.map((s) => s.text) };
}

test('send gives the ids, and a reply to one goes to that plugin\'s handler: no turn, no command; ctx says who and what', async (t) => {
  const s = await setup(t, ['one'], { one: { run: async (ctx) => { await ctx.reply(`got ${ctx.text}`); return true; } } });
  const { ids } = await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  assert.deepEqual(ids, ['501']);
  await s.reply(A, 'yes', '501', { quoted: 'Approve?' });
  await s.reply(A, '/status', '501', { sender: '9' });
  assert.deepEqual(s.calls.one.map((c) => [c.key, c.profileName, c.messageId, c.text, c.isOwner, c.inbound.sender]), [[A, 'a', '501', 'yes', true, '7'], [A, 'a', '501', '/status', false, '9']]);
  assert.deepEqual(s.texts(), ['Approve?', 'got yes', 'got /status']);
  assert.deepEqual(s.fa.turns, []);
});

test('without trackReplies send gives nothing back, and a reply is a message for the agent', async (t) => {
  const s = await setup(t);
  assert.equal(await s.rt.one.send(A, 'Just so you know'), undefined);
  assert.equal(await s.rt.one.send(A, 'And this', { trackReplies: false }), undefined);
  await s.reply(A, 'thanks', '501');
  assert.equal(s.calls.one.length, 0);
  assert.equal(s.fa.turns.length, 1);
});

test('only the id in the same chat counts: another chat, a message not ours, no id, an equal quote, no reply at all go to the agent', async (t) => {
  const s = await setup(t);
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.reply(B, 'other chat', '501');
  await s.reply(A, 'not ours', '501', { reply: { id: '501', ours: false }, quoted: 'Approve?' });
  await s.reply(A, 'no id', undefined, { quoted: 'Approve?' });
  await s.reply(A, 'equal quote', '499', { quoted: 'Approve?' });
  await s.reply(A, 'no reply', undefined, { reply: undefined });
  assert.equal(s.calls.one.length, 0);
  assert.deepEqual([s.fa.turns.length, s.fb.turns.length], [4, 1]);
});

test('a chat\'s rules come first: someone the chat does not let in reaches no handler', async (t) => {
  const s = await setup(t);
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.reply(A, 'yes', '501', { sender: '666' });
  assert.equal(s.calls.one.length, 0);
  assert.equal(s.fa.turns.length, 0);
});

test('each plugin gets replies to its own messages only; one with no handler leaves the reply to the agent', async (t) => {
  const s = await setup(t, ['one', 'two', 'mute'], { mute: null });
  await s.rt.one.send(A, 'from one', { trackReplies: true });
  await s.rt.two.send(A, 'from two', { trackReplies: true });
  await s.rt.mute.send(A, 'from mute', { trackReplies: true });
  await s.reply(A, 'to two', '502');
  assert.deepEqual([s.calls.one.length, s.calls.two.length], [0, 1]);
  await s.reply(A, 'to mute', '503');
  assert.deepEqual([s.calls.one.length, s.calls.two.length, s.fa.turns.length], [0, 1, 1]);
});

test('anything but true passes the reply on as today: a turn', async (t) => {
  const s = await setup(t, ['one'], { one: { run: () => 'yes' as never } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.reply(A, 'what is this?', '501');
  assert.equal(s.calls.one.length, 1);
  assert.equal(s.fa.turns.length, 1);
  assert.match(s.fa.turns[0], /what is this\?/);
});

test('while a permission request waits, the reply answers the plugin and not the request', async (t) => {
  const s = await setup(t);
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  const turn = s.reply(A, `ASK:${ASK}`, undefined, { reply: undefined });
  await until(() => openAsks(s.o, A).length === 1, 'the request');
  await s.reply(A, 'yes', '501');
  await s.reply(A, 'yes aaaa1111', '501');
  assert.equal(s.calls.one.length, 2);
  assert.deepEqual(s.fa.answers, []);
  await s.reply(A, 'yes aaaa1111', undefined, { reply: undefined });
  await turn;
  assert.deepEqual(s.fa.answers, [[ASK, true]]);
});

test('a file with a caption, or one not downloaded, is no answer', async (t) => {
  const s = await setup(t);
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  const f = join(mkdtempSync(join(tmpdir(), 'angelia-reply-f-')), 'a.txt');
  writeFileSync(f, 'x');
  await s.reply(A, 'yes', '501', { media: [f] });
  await s.reply(A, 'yes\n[a photo was sent and not downloaded]', '501', { mediaFailed: true });
  assert.equal(s.calls.one.length, 0);
  assert.equal(s.fa.turns.length, 2);
});

test('a handler that throws: the chat gets one line, the agent nothing; so for a later reply too, the plugin being disabled', async (t) => {
  const s = await setup(t, ['one', 'two'], { one: { run: () => { throw new Error('boom'); } } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.rt.two.send(A, 'Other', { trackReplies: true });
  await s.reply(A, 'yes', '501');
  assert.deepEqual(s.texts().slice(2), [LINES.en.pluginReplyFailed()]);
  assert.equal(s.reg.isActive('one'), false);
  await s.reply(A, 'yes', '501');
  assert.equal(s.calls.one.length, 1);
  assert.equal(s.texts().length, 4);
  assert.equal(s.fa.turns.length, 0);
  await s.reply(A, 'yes', '502');
  assert.equal(s.calls.two.length, 1, 'the other plugin goes on');
});

test('a handler past its time: the same line, no turn; timeoutMs is the handler\'s own, at least 100 ms', async (t) => {
  const s = await setup(t, ['one', 'slow'], { one: { timeoutMs: 1, run: () => new Promise(() => {}) }, slow: { timeoutMs: 5000, run: async () => { await pause(300); return true; } } }, { timeouts: { hookMs: 100 } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.rt.slow.send(A, 'Slow', { trackReplies: true });
  const began = Date.now();
  await s.reply(A, 'yes', '501');
  assert.ok(Date.now() - began >= 95);
  assert.deepEqual(s.texts().slice(2), [LINES.en.pluginReplyFailed()]);
  assert.equal(s.reg.isActive('one'), true, 'one slow call does not disable it');
  await s.reply(A, 'yes', '502');
  assert.equal(s.texts().length, 3, 'inside its own limit');
  assert.equal(s.fa.turns.length, 0);
});

test('a long text: every part\'s id is given, and a reply to any of them counts', async (t) => {
  const s = await setup(t);
  const { ids } = await s.rt.one.send(A, `${'a'.repeat(3000)}\n\n${'b'.repeat(3000)}\n\n${'c'.repeat(3000)}`, { trackReplies: true });
  assert.deepEqual(ids, ['501', '502', '503']);
  for (const id of ids) await s.reply(A, 'yes', id);
  assert.deepEqual(s.calls.one.map((c) => c.messageId), ids);
  assert.equal(s.fa.turns.length, 0);
});

test('a reply to the first part while the second still goes out waits for the send: the plugin has the ids when its handler runs', async (t) => {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let known: string[] | undefined, seen: string[] | undefined;
  const s = await setup(t, ['one'], { one: { run: () => { seen = known; return true; } } }, { send: async (_c, _t, n) => { if (n === 502) await held; return { id: String(n) }; } });
  const sending = (async () => { known = (await s.rt.one.send(A, `${'a'.repeat(3000)}\n\n${'b'.repeat(3000)}`, { trackReplies: true })).ids; })();
  await until(() => s.sent.length === 2, 'the second part under way');
  const answered = s.reply(A, 'yes', '501');
  await pause(30);
  assert.equal(s.calls.one.length, 0);
  release();
  await Promise.all([sending, answered]);
  assert.deepEqual(seen, ['501', '502']);
  assert.equal(s.fa.turns.length, 0);
});

test('a send that fails part way rejects, and a reply to the part that went out is a message for the agent', async (t) => {
  const s = await setup(t, ['one'], {}, { send: async (_c, _t, n) => { if (n === 502) throw new Error('refused'); return { id: String(n) }; } });
  await assert.rejects(s.rt.one.send(A, `${'a'.repeat(3000)}\n\n${'b'.repeat(3000)}`, { trackReplies: true }), /refused/);
  await s.reply(A, 'yes', '501');
  assert.equal(s.calls.one.length, 0);
  assert.equal(s.fa.turns.length, 1);
});

test('a message replayed from the hold for unknown chats is never an answer', async (t) => {
  const s = await setup(t);
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.reply(A, 'yes', '501', { heldAt: Date.now() - 1000 });
  assert.equal(s.calls.one.length, 0);
  assert.equal(s.fa.turns.length, 1);
});

test('after a restart (same state folder) a reply to an older message is a message for the agent; so after the plugins stop', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'angelia-reply-state-'));
  const s = await setup(t, ['one'], {}, { stateDir });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.reg.stopAll();
  assert.equal(s.reg.matchReply(A, '501'), undefined);
  await s.o.shutdown();
  const again = await setup(t, ['one'], {}, { stateDir });
  await again.reply(A, 'yes', '501');
  assert.equal(again.calls.one.length, 0);
  assert.equal(again.fa.turns.length, 1);
});

test('messages that are no such reply keep their order around one that a handler holds', async (t) => {
  let release!: () => void;
  const s = await setup(t, ['one'], { one: { run: () => new Promise<boolean>((r) => { release = () => r(true); }) } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  const held = s.reply(A, 'yes', '501');
  const rest = [s.reply(A, 'first', '400'), s.reply(A, 'second', undefined, { reply: undefined })];
  await Promise.all(rest);
  await until(() => s.calls.one.length === 1, 'the handler');
  assert.deepEqual(s.fa.turns.map((x) => /first|second/.exec(x)?.[0]), ['first', 'second']);
  release();
  await held;
  assert.equal(s.fa.turns.length, 2);
});

test('the ids are bounded for each plugin on its own, and expire', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const r = new PluginReplies();
  const other = r.open('two', A);
  other.add('keep');
  const x = r.open('one', A);
  for (let i = 0; i <= REPLY_IDS_MAX; i++) x.add(`m${i}`);
  assert.equal(r.find(A, 'm0'), undefined, 'the oldest is gone');
  assert.equal(r.find(A, 'm1')?.pluginId, 'one');
  assert.equal(r.find(A, 'keep')?.pluginId, 'two');
  t.mock.timers.tick(REPLY_KEEP_MS - 1);
  assert.ok(r.find(A, 'm1'));
  t.mock.timers.tick(1);
  assert.equal(r.find(A, 'm1'), undefined);
  assert.equal(r.find(A, 'keep'), undefined);
});

test('through the loader: features has reply-handler; a second handler or one with no run() disables the plugin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-reply-load-'));
  const write = (id: string, body: string) => {
    const d = join(dir, 'plugins', id);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'package.json'), JSON.stringify({ name: id, version: '1.0.0', type: 'module', main: 'index.js', angelia: { apiVersion: 1 } }));
    writeFileSync(join(d, 'index.js'), `export default { apiVersion: 1, register(api) { ${body} } };\n`);
  };
  write('good', "if (!api.features.includes('reply-handler')) throw new Error('no'); api.registerReplyHandler({ run: () => true });");
  write('twice', 'api.registerReplyHandler({ run: () => true }); api.registerReplyHandler({ run: () => true });');
  write('empty', 'api.registerReplyHandler({});');
  const cfg = Config.parse({ plugins: { good: true, twice: true, empty: true }, profiles: { a: { cwd: dir } }, routes: [] });
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'daemon', stateDir: dir });
  assert.deepEqual(reg.statusList().map((x) => [x.id, x.state, x.error]), [
    ['empty', 'failed', 'a reply handler needs a run(ctx) function'], ['good', 'loaded', undefined], ['twice', 'failed', 'a reply handler is already registered'],
  ]);
});

test('the daemon hands onSent on to the orchestrator, as the tests\' own runtime does', () => {
  const src = readFileSync(new URL('../src/daemon/daemon.ts', import.meta.url), 'utf8');
  assert.match(src, /send: \(key, text, o, onSent\) => orch\.notify\(key, text, o\?\.fromKey, \{ \.\.\.o, onSent \}\)/);
});
