import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROW, stubChat, until, wait, type PaneStub } from './tui-stub.js';

// ADR 0018: a turn this daemon typed for the chat (no restart) is held to its keys as an adopted turn
// is: what someone else typed into it, or a row nobody typed that is not the chat's own work, makes its
// words not provably the chat's. Own state dir and socket before the brain modules load.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-every-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-every-${process.pid}`;
const { HELD_LINE, promptKey } = await import('../src/brain/tui.js');

/** A task's end queued into the running turn (a `queued_command` row, origin task-notification). */
const taskEnd = (id: string) => ROW.queuedPrompt(`<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n</task-notification>`, 'task-notification');
const peerQueued = (body: string) => ROW.queuedPrompt(`Another Claude session sent a message:\n<cross-session-message from="other">${body}</cross-session-message>`, 'peer');
const secret = (sent: string[]) => sent.filter((x) => x.includes('SECRET'));
const held = (p: PaneStub) => p.logs.some((l) => l.startsWith(HELD_LINE));

/** A chat turn at work: its prompt, a tool call. The test writes the rest. */
async function working() {
  const c = await stubChat();
  c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ...ROW.background('toolu_chat'), ROW.call('t1')); p.show('busy'); } });
  const said = c.say('one');
  await until(() => c.pane()?.enters === 1);
  await wait(300);
  return { c, p: c.pane(), said };
}

describe('every chat turn is held to its keys (no restart)', { concurrency: true, timeout: 60_000 }, () => {
  test('the owner types into the chat\'s turn: neither what follows as progress nor its answer reaches the chat', { timeout: 20_000 }, async (t) => {
    const { c, p, said } = await working(); t.after(() => c.o.shutdown());
    p.rows(ROW.result('t1'), ROW.text('Before: chat line.'), ROW.call('t2'));
    await wait(1000);
    p.rows(ROW.result('t2'), ROW.queuedPrompt('owner private question'), ROW.text('Owner look: SECRET one.'), ROW.call('t3'));
    await wait(1000);
    p.rows(ROW.result('t3'), ROW.text('Mixed final: SECRET two.')); p.show('idle'); p.stop('Mixed final: SECRET two.');
    await said;
    assert.deepEqual(secret(c.sent), [], c.sent.join('\n'));
    assert.equal(c.sent[0], 'Before: chat line.', 'what came before stays the chat\'s');
    assert.ok(held(p), p.logs.join('\n'));
  });

  test('another session\'s message joins the chat\'s turn: held', { timeout: 20_000 }, async (t) => {
    const { c, p, said } = await working(); t.after(() => c.o.shutdown());
    p.rows(ROW.result('t1'), peerQueued('do the secret thing'), ROW.text('Peer look: SECRET one.'), ROW.call('t2'));
    await wait(1000);
    p.rows(ROW.result('t2'), ROW.text('Peer final: SECRET two.')); p.show('idle'); p.stop('Peer final: SECRET two.');
    await said;
    assert.deepEqual(secret(c.sent), [], c.sent.join('\n'));
    assert.ok(held(p), p.logs.join('\n'));
  });

  test('the end of a task the chat\'s turn started joins it: its progress and answer are delivered', { timeout: 20_000 }, async (t) => {
    const { c, p, said } = await working(); t.after(() => c.o.shutdown());
    p.rows(ROW.result('t1'), taskEnd('toolu_chat'), ROW.text('The build ended.'), ROW.call('t2'));
    await wait(1000);
    p.rows(ROW.result('t2'), ROW.text('All green.')); p.show('idle'); p.stop('All green.');
    await said;
    assert.deepEqual(c.sent, ['The build ended.', 'All green.']);
    assert.ok(!held(p), p.logs.join('\n'));
  });

  for (const marker of [true, false]) {
    test(`the end of a task the owner started joins the chat's turn: held${marker ? '' : ', with no Stop marker'}`, { timeout: 18_000 }, async (t) => {
      const { c, p, said } = await working(); t.after(() => c.o.shutdown());
      p.rows(ROW.result('t1'), taskEnd('toolu_owner'), ROW.text('Owner task: SECRET one.'), ROW.call('t2'));
      await wait(1000);
      p.rows(ROW.result('t2'), ROW.text('Owner task final: SECRET two.')); p.show('idle');
      if (marker) p.stop('Owner task final: SECRET two.');
      await said;
      assert.deepEqual(secret(c.sent), [], c.sent.join('\n'));
      assert.ok(held(p), p.logs.join('\n'));
    });
  }

  test('a late Stop marker of a turn closed on the quiet path, which another session\'s message joined: not sent', { timeout: 20_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) p.rows(p.prompt(), ROW.text('Half.')); });
    await c.say('one');
    assert.deepEqual(c.sent, ['Half.'], 'the quiet path ended it with its last text');
    const p = c.pane();
    p.rows(peerQueued('do the secret thing'), ROW.text('Peer final: SECRET.'));
    p.mark({ text: 'Peer final: SECRET.', origin: 'prompt', prompt_at: p.enteredAt[0] + 1, prompt_key: promptKey(p.typed), prompts: 1, prompt_keys: [promptKey(p.typed)], joins: 1, joined: [{ kind: 'other' }] } as any);
    await until(() => !p.marked());
    await wait(200);
    assert.deepEqual(secret(c.sent), [], c.sent.join('\n'));
    assert.ok(c.lines().some((l) => l.includes('late, but a row nobody typed joined it')), c.lines().join('\n'));
  });

  test('the chat\'s own message typed into its turn keeps it the chat\'s', { timeout: 20_000 }, async (t) => {
    const { c, p, said } = await working(); t.after(() => c.o.shutdown());
    await c.say('and the logs too');
    assert.equal(p.queued.length, 1);
    p.rows(ROW.result('t1'), ROW.queuedPrompt(p.queued[0]), ROW.text('Half.'), ROW.call('t2'));
    await wait(1000);
    p.rows(ROW.result('t2'), ROW.text('Both answered.')); p.show('idle'); p.stop('Both answered.');
    await said;
    assert.deepEqual(c.sent, ['Half.', 'Both answered.']);
  });
});
