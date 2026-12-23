import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import { LINES } from '../src/core/lines.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { PluginReplies, REPLY_GONE_MS, REPLY_IDS_MAX, REPLY_KEEP_MS } from '../src/plugin/replies.js';
import { openAsks } from './asker.js';
import { A, B, pause, setup, until } from './plugin-reply-rig.js';

/** A reply to a message a plugin sent with `trackReplies` (registerReplyHandler), through the orchestrator. */
const ASK = 'aaaa1111-0000-4000-8000-000000000001';

test('send gives the ids, and a reply to one goes to that plugin\'s handler: no turn, no command; ctx says who and what', async (t) => {
  const s = await setup(t, ['one'], { one: { ownerOnly: false, run: async (ctx) => { await ctx.reply(`got ${ctx.text}`); return true; } } });
  const { ids } = await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  assert.deepEqual(ids, ['501']);
  await s.reply(A, 'yes', '501', { quoted: 'Approve?' });
  await s.reply(A, '/status', '501', { sender: '9' });
  assert.deepEqual(s.calls.one.map((c) => [c.key, c.profileName, c.messageId, c.text, c.isOwner, c.inbound.sender]), [[A, 'a', '501', 'yes', true, '7'], [A, 'a', '501', '/status', false, '9']]);
  await until(() => s.sent.length === 3, 'the handler\'s lines');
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

test('only the id in the same chat counts: another chat, a person\'s message, no id, an equal quote, no reply at all go to the agent', async (t) => {
  const s = await setup(t);
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.reply(B, 'other chat', '501');
  await s.reply(A, 'a person\'s', '501', { reply: { id: '501', ours: false }, quoted: 'Approve?' });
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
  await s.reply(A, 'yes', '501');
  assert.equal(s.texts().length, 4, 'the throw\'s own line, then one an hour');
  assert.equal(s.fa.turns.length, 0);
  await s.reply(A, 'yes', '502');
  assert.equal(s.calls.two.length, 1, 'the other plugin goes on');
});

test('a handler past its time: the same line, no turn; timeoutMs is the handler\'s own, at least 100 ms', async (t) => {
  const s = await setup(t, ['one', 'slow'], { one: { timeoutMs: 1, run: () => new Promise(() => {}) }, slow: { timeoutMs: 5000, run: async () => { await pause(300); return true; } } }, {});
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.rt.slow.send(A, 'Slow', { trackReplies: true });
  const began = Date.now();
  await s.reply(A, 'yes', '501');
  const took = Date.now() - began;
  assert.ok(took >= 95 && took < 2500, `${took} ms: its own 1 ms raised to 100, not the default 5000`);
  assert.deepEqual(s.texts().slice(2), [LINES.en.pluginReplyFailed()]);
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

test('a send that fails part way rejects, and a reply to the part that went out gets the line, not the agent', async (t) => {
  const s = await setup(t, ['one'], {}, { send: async (_c, _t, n) => { if (n === 502) throw new Error('refused'); return { id: String(n) }; } });
  await assert.rejects(s.rt.one.send(A, `${'a'.repeat(3000)}\n\n${'b'.repeat(3000)}`, { trackReplies: true }), /refused/);
  await s.reply(A, 'yes', '501');
  assert.equal(s.calls.one.length, 0);
  assert.equal(s.fa.turns.length, 0);
  assert.equal(s.texts().at(-1), LINES.en.pluginReplyFailed());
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

test('ids: a count for each plugin and chat; a dropped one is known as dropped until 48 h after the send, however many follow', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const r = new PluginReplies();
  const live = (key: string, id: string) => r.find(key, id)?.live;
  r.open('two', A).add('keep');
  r.open('one', B).add('other chat');
  const x = r.open('one', A);
  for (let i = 0; i <= REPLY_IDS_MAX; i++) x.add(`m${i}`);
  assert.deepEqual([live(A, 'm0'), live(A, 'm1'), live(A, 'keep'), live(B, 'other chat')], [false, true, true, true]);
  for (let i = REPLY_IDS_MAX + 1; i <= 5 * REPLY_IDS_MAX; i++) x.add(`m${i}`);
  assert.deepEqual([live(A, 'm0'), live(A, `m${4 * REPLY_IDS_MAX}`), live(A, `m${4 * REPLY_IDS_MAX + 1}`)], [false, false, true]);
  t.mock.timers.tick(REPLY_KEEP_MS - 1);
  assert.equal(live(A, 'keep'), true);
  t.mock.timers.tick(1);
  assert.equal(live(A, 'keep'), false);
  t.mock.timers.tick(REPLY_GONE_MS - REPLY_KEEP_MS - 1);
  assert.equal(live(A, 'm0'), false);
  t.mock.timers.tick(1);
  assert.equal(live(A, 'm0'), undefined);
  assert.deepEqual(r.size(), { ids: 0, chats: 0, plugins: 0 }, 'a look-up alone clears what is too old, empty maps too');
});

test('ids: past the bound for all of a plugin\'s, its own oldest are forgotten, no other plugin\'s', () => {
  const r = new PluginReplies(3);
  r.open('two', A).add('keep');
  const x = r.open('one', A), y = r.open('one', B);
  x.add('m0'); y.add('m1'); y.add('m2'); y.add('m3');
  assert.deepEqual([r.find(A, 'm0'), r.find(B, 'm1')?.live, r.find(A, 'keep')?.live], [undefined, true, true]);
  assert.deepEqual(r.size(), { ids: 4, chats: 2, plugins: 2 });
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
