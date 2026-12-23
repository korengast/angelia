import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LINES } from '../src/core/lines.js';
import { REPLY_KEEP_MS } from '../src/plugin/replies.js';
import type { ReplyContext } from '../src/plugin/types.js';
import { openAsks } from './asker.js';
import { A, pause, setup, until } from './plugin-reply-rig.js';

/** What a reply handler cannot do to the chat, and what happens to a reply no handler can take. */
const FAILED = LINES.en.pluginReplyFailed();
const ASK = 'aaaa1111-0000-4000-8000-000000000001';

test('the send is over when its text is out: a chat\'s kept answers that go out after it hold neither send nor a reply', async (t) => {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const s = await setup(t, ['one'], {}, { send: async (_c, text, n) => { if (text.startsWith('An answer that could not')) await held; return { id: String(n) }; } });
  (s.o as any).outbound.keepOwed(A, 'an old answer');
  const { ids } = await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  assert.deepEqual(ids, ['501']);
  await until(() => s.sent.length === 2, 'the kept answer under way');
  await s.reply(A, 'yes', '501');
  assert.equal(s.calls.one.length, 1);
  release();
});

test('a line from ctx.reply never holds the handler, whatever the outgoing limit: no failure line', async (t) => {
  let took = -1;
  const s = await setup(t, ['one'], { one: { timeoutMs: 100, run: async (ctx) => { const at = Date.now(); await ctx.reply('done'); took = Date.now() - at; return true; } } }, { defaults: { max_out_per_min: 1 } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.reply(A, 'yes', '501');
  assert.ok(took >= 0 && took < 100);
  assert.ok(s.logs.some((l) => /plugin reply .* handled$/.test(l)));
  assert.deepEqual(s.texts(), ['Approve?'], 'the line waits for the limit');
});

test('the handler\'s lines go out in order after its answer, and one sent later still goes', async (t) => {
  let ctx!: ReplyContext;
  const s = await setup(t, ['one'], { one: { run: async (c) => { ctx = c; await c.reply('1'); await c.reply('2'); return true; } } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.reply(A, 'yes', '501');
  await ctx.reply('3');
  await until(() => s.sent.length === 4, 'three lines');
  assert.deepEqual(s.texts().slice(1), ['1', '2', '3']);
});

test('past its time the chat gets one line: the handler\'s own, before and after, are dropped; and no number of timeouts disables the plugin', async (t) => {
  const s = await setup(t, ['one'], { one: { timeoutMs: 100, run: async (ctx) => { await ctx.reply('early'); await pause(130); await ctx.reply('late'); return true; } } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  for (let n = 0; n < 4; n++) await s.reply(A, 'yes', '501');
  await until(() => s.logs.filter((l) => /line dropped .*handler-failed/.test(l)).length === 4, 'the late lines');
  assert.deepEqual(s.texts(), ['Approve?', FAILED, FAILED, FAILED, FAILED]);
  assert.equal(s.reg.isActive('one'), true);
  assert.equal(s.fa.turns.length, 0);
  assert.ok(!s.log.some((l) => l.includes('Infinity')), s.log.join('\n'));
});

test('ownerOnly is the default: another member\'s reply is a message for the agent, also when the handler could not take it; false lets it in', async (t) => {
  const s = await setup(t, ['one', 'open'], { open: { ownerOnly: false, run: () => true } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.rt.open.send(A, 'Vote?', { trackReplies: true });
  await s.reply(A, 'yes', '501', { sender: '9' });
  assert.deepEqual([s.calls.one.length, s.fa.turns.length], [0, 1]);
  await s.reply(A, 'yes', '502', { sender: '9' });
  assert.deepEqual(s.calls.open.map((c) => c.isOwner), [false]);
  s.reg.fail('one', 'test', new Error('off'));
  await s.reply(A, 'yes', '501', { sender: '9' });
  assert.equal(s.fa.turns.length, 2);
  assert.ok(!s.texts().includes(FAILED));
});

test('the handler gets a frozen copy without the quote, with both times: nothing it does changes what follows', async (t) => {
  const threw: string[] = [];
  const s = await setup(t, ['one'], { one: { run: (ctx) => {
    const i = ctx.inbound as any;
    for (const [k, f] of Object.entries({ sender: () => { i.sender = '666'; }, text: () => { i.text = '/sh id'; }, reply: () => { i.reply.id = 'x'; }, media: () => { i.media.push('/etc/passwd'); } })) try { f(); } catch { threw.push(k); }
    return false;
  } } });
  const before = Date.now();
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  const after = Date.now();
  await s.reply(A, 'hello', '501', { quoted: 'forged', at: 1234 });
  assert.deepEqual(threw, ['sender', 'text', 'reply', 'media']);
  const c = s.calls.one[0];
  assert.equal('quoted' in c.inbound, false);
  assert.ok(c.sentAt >= before && c.sentAt <= after);
  assert.equal(c.at, 1234);
  assert.equal(s.fa.turns.length, 1);
  assert.match(s.fa.turns[0], /forged/, 'the agent\'s text for a reply is as it was');
  assert.match(s.fa.turns[0], /hello$/);
});

test('core calls the handler again for a second reply, also while a call past its time still works: once is the plugin\'s to guard', async (t) => {
  let running = 0, most = 0;
  const s = await setup(t, ['one'], { one: { timeoutMs: 100, run: async () => { most = Math.max(most, ++running); await pause(250); running--; return true; } } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.reply(A, 'yes', '501');
  await s.reply(A, 'yes', '501');
  assert.deepEqual([s.calls.one.length, most], [2, 2]);
});

test('a throw after the handler\'s time is logged and disables the plugin, as one in time does', async (t) => {
  const s = await setup(t, ['one'], { one: { timeoutMs: 100, run: async () => { await pause(150); throw new Error('late boom'); } } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.reply(A, 'yes', '501');
  assert.equal(s.reg.isActive('one'), true);
  await until(() => !s.reg.isActive('one'), 'the late throw');
  assert.equal(s.log.filter((l) => /disabled \(replyHandler\): late boom/.test(l)).length, 1);
});

test('/stop and a yes with the id of an open request go through when the handler fails on that very message', async (t) => {
  const s = await setup(t, ['hang', 'boom'], { hang: { timeoutMs: 100, run: () => new Promise(() => {}) }, boom: { run: () => { throw new Error('x'); } } });
  await s.rt.hang.send(A, 'Approve?', { trackReplies: true });
  await s.rt.boom.send(A, 'Or this?', { trackReplies: true });
  const turn = s.reply(A, `ASK:${ASK}`, undefined, { reply: undefined });
  await until(() => openAsks(s.o, A).length === 1, 'the request');
  await s.reply(A, 'yes aaaa1111', '501');
  await turn;
  assert.deepEqual(s.fa.answers, [[ASK, true]]);
  await s.reply(A, '/stop', '502');
  assert.equal(s.texts().at(-1), LINES.en.stopDone());
  assert.deepEqual([s.calls.hang.length, s.calls.boom.length], [1, 1]);
  assert.ok(!s.texts().includes(FAILED));
});

test('a reply with a tracked id under another author: the line, no handler, no turn; every other message goes on', async (t) => {
  const s = await setup(t, ['one', 'open'], { open: { ownerOnly: false, run: () => true } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  await s.reply(A, 'yes', '501', { reply: { id: '501', ours: false } });
  assert.deepEqual(s.texts().slice(1), [FAILED]);
  assert.deepEqual([s.calls.one.length, s.fa.turns.length], [0, 0]);
  // Another member's forged one is a message like any other of theirs, and costs nobody else anything.
  await s.reply(A, 'yes', '501', { sender: '9', reply: { id: '501', ours: false } });
  await s.reply(A, 'to a person', '77', { reply: { id: '77', ours: false } });
  await s.reply(A, 'no reply', undefined, { reply: undefined });
  assert.equal(s.fa.turns.length, 3);
  await s.reply(A, 'yes', '501');
  assert.equal(s.calls.one.length, 1, 'the real reply still counts');
  assert.equal(s.texts().filter((x) => x === FAILED).length, 1);
});

test('a reply the handler passes on meets the table as it is then', async (t) => {
  let change = () => {};
  const s = await setup(t, ['one'], { one: { run: async () => { change(); return false; } } });
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  const route = s.cfg.routes[0];
  // The sender is no owner any more: a command only an owner may run is refused.
  change = () => { s.cfg.routes[0] = { ...route, owners: ['1'] }; };
  await s.reply(A, '/stop', '501');
  assert.equal(s.texts().at(-1), LINES.en.notOwner());
  s.cfg.routes[0] = route;
  // The chat has no route any more: no turn.
  change = () => { s.cfg.routes.splice(0, 1); };
  await s.reply(A, 'hello', '501');
  assert.equal(s.fa.turns.length, 0);
});

test('a reply to a message whose id expired gets the line, not the agent and not the handler', async (t) => {
  const s = await setup(t);
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + REPLY_KEEP_MS });
  await s.reply(A, 'yes', '501');
  assert.deepEqual(s.texts().slice(1), [FAILED]);
  assert.deepEqual([s.calls.one.length, s.fa.turns.length], [0, 0]);
});

test('a disabled plugin: the line once an hour; /stop and a yes or no with the id of an open request go through', async (t) => {
  let now = 1_000_000;
  const s = await setup(t);
  (s.o as any).now = () => now;
  await s.rt.one.send(A, 'Approve?', { trackReplies: true });
  s.reg.fail('one', 'test', new Error('off'));
  const lines = () => s.texts().filter((x) => x === FAILED).length;
  await s.reply(A, 'yes', '501');
  await s.reply(A, 'yes', '501');
  assert.equal(lines(), 1);
  now += 3600_000;
  await s.reply(A, 'yes', '501');
  assert.equal(lines(), 2);
  const turn = s.reply(A, `ASK:${ASK}`, undefined, { reply: undefined });
  await until(() => openAsks(s.o, A).length === 1, 'the request');
  await s.reply(A, 'yes bbbb2222', '501');
  assert.deepEqual(s.fa.answers, [], 'an id of nothing open is not let through');
  await s.reply(A, 'yes aaaa1111', '501');
  await turn;
  assert.deepEqual(s.fa.answers, [[ASK, true]]);
  await s.reply(A, '/stop', '501');
  assert.equal(s.texts().at(-1), LINES.en.stopDone());
  assert.equal(s.fa.turns.length, 1);
});
