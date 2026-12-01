import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NO_ANSWER_LINE, WOKEN_LINE } from '../src/core/deliver/text.js';
import { ROW, stubChat, until, wait } from './tui-stub.js';

// Recheck 2 of ADR 0018 (probes A and B): each finding, as a test. Own state dir and socket before the
// brain modules load.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-recheck2-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-recheck2-${process.pid}`;
const { TUI_WOKEN_NOTE, promptKey } = await import('../src/brain/tui.js');
const { guideText } = await import('../src/instance/guide.js');

const taskEnd = (id: string) => ROW.queuedPrompt(`<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n</task-notification>`, 'task-notification');
const secret = (sent: string[]) => sent.filter((x) => x.includes('SECRET'));

test('H1: the launch note and the guide post a woken result only when a chat message (its envelope) started the work', () => {
  const guide = guideText('routing').replace(/\s+/g, ' ');
  for (const text of [TUI_WOKEN_NOTE, guide]) {
    assert.match(text, /angelia send "\$ANGELIA_SESSION_KEY"/);
    assert.match(text, /envelope/);
    assert.match(text, /\[whatsapp group \.\.\.\]/);
    assert.match(text, /only when a chat message/);
    assert.match(text, /Claude app or the pane/);
    assert.match(text, /desk(-app| app)/);
    assert.match(text, /scheduled prompt the owner made/);
    assert.match(text, /never post it to the chat/);
    assert.match(text, /When unsure who started it, do not post/);
    assert.match(text, /\[SILENT\]/);
    assert.doesNotMatch(text, /post its result yourself, once/, 'no rule to post every woken result');
  }
});

describe('recheck 2 of 0.4.17', { concurrency: true, timeout: 60_000 }, () => {
  for (const marker of [true, false]) {
    test(`M1${marker ? '' : ' (no marker)'}: the chat's own teammate reports into its open turn: the turn goes on, and is delivered`, { timeout: 18_000 }, async (t) => {
      const c = await stubChat(); t.after(() => c.o.shutdown());
      c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ...ROW.teammate('toolu_ann', 'ann'), ROW.call('t1')); p.show('busy'); } });
      const said = c.say('ask ann to check the build');
      await until(() => c.pane()?.enters === 1);
      const p = c.pane();
      await wait(900);
      p.rows(ROW.result('t1'), ROW.teammateMessage('ann', 'build is green'), ROW.text('Ann reported.'), ROW.call('t2'));
      await wait(1200);
      p.rows(ROW.result('t2'), ROW.text('Done: green.')); p.show('idle');
      if (marker) p.stop('Done: green.');
      await said;
      assert.deepEqual(c.sent, ['Ann reported.', 'Done: green.']);
    });
  }

  test('M1 (Q1c): a task started after the teammate\'s report is the chat\'s; its end joining the next chat turn is delivered', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ...ROW.teammate('toolu_ann', 'ann'), ROW.call('t1')); p.show('busy'); } });
    const said = c.say('ask ann to check the build');
    await until(() => c.pane()?.enters === 1);
    const p = c.pane();
    await wait(900);
    p.rows(ROW.result('t1'), ROW.teammateMessage('ann', 'build is green'), ...ROW.background('toolu_after'), ROW.text('Started deploy.')); p.show('idle'); p.stop('Started deploy.');
    await said;
    assert.ok(c.brain().ours.has('toolu_after'));
    c.onEnter((n, pp) => { if (n === 2) { pp.rows(ROW.over(), pp.prompt(), ROW.call('u1')); pp.show('busy'); } });
    const said2 = c.say('is the deploy done?');
    await until(() => p.enters === 2);
    await wait(900);
    p.rows(ROW.result('u1'), taskEnd('toolu_after'), ROW.text('Deploy ended.'), ROW.call('u2'));
    await wait(1200);
    p.rows(ROW.result('u2'), ROW.text('Yes, deployed.')); p.show('idle'); p.stop('Yes, deployed.');
    await said2;
    assert.deepEqual(c.sent, ['Started deploy.', 'Deploy ended.', 'Yes, deployed.']);
  });

  for (const stopFirst of [true, false]) {
    test(`L1 (${stopFirst ? 'W1' : 'W2'}): the chat's own task ends right after its turn's last text${stopFirst ? ', both Stops in one burst' : ', no Stop of the chat turn'}: the chat's text is its answer`, { timeout: 18_000 }, async (t) => {
      const c = await stubChat(); t.after(() => c.o.shutdown());
      c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ...ROW.background('toolu_c'), ROW.call('t1')); p.show('busy'); } });
      const said = c.say('run the build and tell me the plan');
      await until(() => c.pane()?.enters === 1);
      const p = c.pane();
      await wait(900);
      p.rows(ROW.result('t1'), ROW.text('Here is the plan.'));
      if (stopFirst) p.stop('Here is the plan.'); else { p.show('idle'); await wait(900); }
      p.rows(ROW.over(), ROW.notification('toolu_c'), ROW.text('[SILENT]')); p.stop('[SILENT]'); p.show('idle');
      await said;
      assert.deepEqual(c.sent, ['Here is the plan.']);
    });
  }

  test('L2: text proven the chat\'s, read in the same poll before the owner types into the turn, is still a progress line', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
    const said = c.say('chat question');
    await until(() => c.pane()?.enters === 1);
    const p = c.pane();
    await wait(900);
    p.rows(ROW.result('t1'), ROW.text('Proven line.'), ROW.call('t2'), ROW.result('t2'), ROW.queuedPrompt('owner private question'), ROW.text('Owner look: SECRET one.'), ROW.call('t3'));
    await wait(1200);
    p.rows(ROW.result('t3'), ROW.text('Final: SECRET two.')); p.show('idle'); p.stop('Final: SECRET two.');
    await said;
    assert.equal(c.sent[0], 'Proven line.');
    assert.deepEqual(secret(c.sent), [], c.sent.join('\n'));
  });

  test('L3 (C1): a slash command that Claude Code writes under another name (a plugin skill) is the turn\'s own', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(ROW.prompt('<command-message>mattpocock-skills:tdd</command-message>\n<command-name>/mattpocock-skills:tdd</command-name>\n<command-args>the parser</command-args>'),
      { type: 'user', isMeta: true, timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'Do TDD on the parser.' }] } }, ROW.text('Working on it.'), ROW.call('t1')); p.show('busy'); } });
    const said = c.say('/tdd the parser');
    await until(() => c.pane()?.enters === 1);
    const p = c.pane();
    await wait(1100);
    p.rows(ROW.result('t1'), ROW.text('TDD done.')); p.show('idle'); p.stop('TDD done.');
    await said;
    assert.deepEqual(c.sent, ['Working on it.', 'TDD done.']);
  });

  test('L4 (D1): a woken turn ends just before the next chat turn, which answers: no waiting line', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ...ROW.background('toolu_c'), ROW.text('Started.')); p.stop('Started.'); } });
    await c.say('run the build');
    const p = c.pane();
    c.brain().stopIdle();
    p.rows(ROW.over(), ROW.notification('toolu_c'), ROW.text('Build passed.')); p.stop('Build passed.');
    c.onEnter((n, pp) => { if (n === 2) { pp.rows(ROW.over(), pp.prompt(), ROW.text('Yes, it passed.')); pp.stop('Yes, it passed.'); } });
    await c.say('did it pass?');
    await wait(300);
    assert.deepEqual(c.sent, ['Started.', 'Yes, it passed.']);
    assert.ok(!c.sent.includes(WOKEN_LINE));
    assert.ok(c.log.some((l) => l.includes('reason=a turn of the chat answered after it')), c.log.join('\n'));
  });

  test('L5: after "no answer", a late marker of that turn is dropped once a newer message of the chat runs', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => {
      if (n === 1) p.rows(p.prompt(), ROW.call('x'));
      if (n === 2) { p.rows(ROW.over(), p.prompt(), ROW.text('Second.')); p.stop('Second.'); }
    });
    await c.say('first');
    const p = c.pane(), first = p.typed;
    assert.equal(c.sent[0], NO_ANSWER_LINE);
    // The first turn's Stop comes after all, just as the chat's next message is typed.
    c.brain().stopIdle();
    p.rows(ROW.text('Late first.'));
    p.mark({ text: 'Late first.', origin: 'prompt', prompt_at: p.enteredAt[0] + 1, prompt_key: promptKey(first), prompts: 1, prompt_keys: [promptKey(first)], joins: 0 });
    await c.say('second');
    assert.deepEqual(c.sent, [NO_ANSWER_LINE, 'Second.']);
    assert.ok(c.log.some((l) => /late answer not delivered .*reason=a newer message of the chat is queued or running/.test(l)), c.log.join('\n'));
  });

  test('L7: a late marker whose list of prompts holds one Angelia did not type is not delivered', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) p.rows(p.prompt(), ROW.text('Half.')); });
    await c.say('one');
    const p = c.pane();
    p.rows(ROW.text('Late: SECRET.'));
    p.mark({ text: 'Late: SECRET.', origin: 'prompt', prompt_at: p.enteredAt[0] + 1, prompt_key: promptKey(p.typed), prompts: 1, prompt_keys: [promptKey('owner private'), promptKey(p.typed)], joins: 0 });
    await until(() => !p.marked());
    await wait(200);
    assert.deepEqual(secret(c.sent), []);
    assert.ok(c.lines().some((l) => l.includes('late, but the prompt the hook read is not the one Angelia typed')), c.lines().join('\n'));
  });
});
