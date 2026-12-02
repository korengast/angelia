import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROW, stubChat, until, wait } from '../tui-stub.js';

// The incident of 2026-12-02 across a restart (tests/local-command-0418.test.ts has the live cases): an
// adopted turn that ends empty posts no "without an answer" line. When its model wrote text after the cut
// that no answer carried, the chat is told that answer may not have reached it (H2); when it wrote none,
// nothing is posted. And the chat's next message after the owner's /restart is answered.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-localcmd-restart-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-localcmd-restart-${process.pid}`;
const { HELD_LINE, ADOPT_HELD_LINE } = await import('../../src/brain/tui.js');
const { NO_ANSWER_LINE, RESTART_LOST_LINE } = await import('../../src/core/deliver/text.js');

type P = any;
type Shape = 'plain' | 'meta' | 'none';
const iso = () => new Date().toISOString();
const CMD = '<command-name>/restart</command-name>\n<command-message>restart</command-message>\n<command-args></command-args>';
const OUT = '<local-command-stdout>Can\'t restart while Remote Control is connected.</local-command-stdout>';
const caveat = () => ({ type: 'user', isMeta: true, timestamp: iso(), message: { role: 'user', content: '<local-command-caveat>Caveat</local-command-caveat>' } });
const out = (isMeta: boolean) => ({ type: 'user', ...(isMeta ? { isMeta: true } : {}), timestamp: iso(), message: { role: 'user', content: OUT } });
const restartRows = (shape: Shape) => [caveat(), ROW.prompt(CMD, Date.now() - 5000), ...(shape === 'none' ? [] : [out(shape === 'meta')])];
const held = (p: P) => p.logs.some((l: string) => l.startsWith(HELD_LINE) || l.startsWith(ADOPT_HELD_LINE));
const ended = (p: P) => p.logs.some((l: string) => /turn ended by/.test(l));

/** The chat's turn at work ('one'), then a restart. `gap` writes the rows of the restart gap. */
async function across(gap: (p: P) => void) {
  const one = await stubChat();
  one.onEnter((n: number, p: P) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
  const first = one.say('one');
  await until(() => one.pane()?.enters === 1); await wait(300);
  (one.o as any).cutTurns(); await one.o.shutdown(); await Promise.race([first, wait(2000)]);
  gap(one.pane());
  const two = await stubChat({}, {}, {}, { cwd: one.cwd, stateDir: one.stateDir });
  assert.deepEqual(await (two.o as any).restoreTurns(), []);
  return { one, two, p: two.pane() as P };
}

describe('the incident across a restart', { concurrency: true, timeout: 180_000 }, () => {
  for (const shape of ['plain', 'meta', 'none'] as Shape[]) {
    test(`(${shape} output) the answer written in the gap (no marker) is delivered or told lost; then "?" is answered`, { timeout: 45_000 }, async (t) => {
      const { two, p } = await across((p1) => { p1.rows(ROW.result('t1'), ROW.text('Chat answer.'), ...restartRows(shape)); p1.show('idle'); });
      t.after(() => two.o.shutdown());
      await until(() => ended(p), 30_000); await wait(800);
      // The rows of the gap are read when the turn is adopted, not shown again: its answer may be lost.
      assert.deepEqual(two.sent, [RESTART_LOST_LINE]);
      const before = two.sent.length;
      p.logs.length = 0;
      two.onEnter((n: number, pane: P) => { if (n === 1) { pane.rows(pane.prompt(), ROW.text('Here.')); pane.show('idle'); pane.stop('Here.'); } });
      await two.say('?'); await wait(500);
      assert.deepEqual(two.sent.slice(before), ['Here.']);
      assert.ok(!held(p), p.logs.join('\n'));
    });
  }
  test('the answer written in the gap, no /restart (no marker): delivered or told lost, never the no-answer line', { timeout: 45_000 }, async (t) => {
    const { two, p } = await across((p1) => { p1.rows(ROW.result('t1'), ROW.text('Chat answer.')); p1.show('idle'); });
    t.after(() => two.o.shutdown());
    await until(() => ended(p), 30_000); await wait(800);
    assert.deepEqual(two.sent, [RESTART_LOST_LINE]);
  });
  test('the gap answer\'s marker was written, then /restart: the answer is delivered', { timeout: 45_000 }, async (t) => {
    const { two, p } = await across((p1) => { p1.rows(ROW.result('t1'), ROW.text('Chat answer.')); p1.stop('Chat answer.'); p1.rows(...restartRows('meta')); p1.show('idle'); });
    t.after(() => two.o.shutdown());
    await until(() => ended(p), 30_000); await wait(800);
    assert.deepEqual(two.sent, ['Chat answer.']);
  });
  test('an adopted turn proven the chat\'s that ends with no text at all, nothing sent before: the no-answer line (L3)', { timeout: 45_000 }, async (t) => {
    const { two, p } = await across(() => {});
    t.after(() => two.o.shutdown());
    await wait(500);
    p.rows(ROW.result('t1')); p.show('idle'); p.stop('');
    await until(() => ended(p), 30_000); await wait(800);
    assert.deepEqual(two.sent, [NO_ANSWER_LINE]);
  });

  test('P3: the answer written and read before the cut but never sent: the chat is told it may be lost', { timeout: 60_000 }, async (t) => {
    const one = await stubChat();
    one.onEnter((n: number, p: P) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
    const first = one.say('one');
    await until(() => one.pane()?.enters === 1); await wait(300);
    one.pane().rows(ROW.result('t1'), ROW.text('Chat answer.'));
    await wait(1500);
    assert.deepEqual(one.sent, []);
    (one.o as any).cutTurns(); await one.o.shutdown(); await Promise.race([first, wait(2000)]);
    one.pane().show('idle');
    const two = await stubChat({}, {}, {}, { cwd: one.cwd, stateDir: one.stateDir });
    t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns();
    const p = two.pane();
    await until(() => ended(p), 45_000); await wait(800);
    assert.deepEqual(two.sent, [RESTART_LOST_LINE]);
  });

  test('P4: two restarts, a progress line delivered by the second daemon, the turn ends empty in the third: nothing more is posted', { timeout: 90_000 }, async (t) => {
    const one = await stubChat();
    one.onEnter((n: number, p: P) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
    const first = one.say('one');
    await until(() => one.pane()?.enters === 1); await wait(300);
    (one.o as any).cutTurns([], false); await one.o.shutdown(); await Promise.race([first, wait(2000)]);
    const two = await stubChat({}, {}, {}, { cwd: one.cwd, stateDir: one.stateDir });
    await (two.o as any).restoreTurns();
    await wait(1500);
    two.pane().rows(ROW.result('t1'), ROW.text('Progress A, delivered by daemon two.'), ROW.call('t2'));
    await until(() => two.sent.length > 0, 20_000);
    assert.deepEqual(two.sent, ['Progress A, delivered by daemon two.']);
    (two.o as any).cutTurns([], false); await two.o.shutdown(); await wait(1000);
    const three = await stubChat({}, {}, {}, { cwd: one.cwd, stateDir: one.stateDir });
    t.after(() => three.o.shutdown());
    await (three.o as any).restoreTurns();
    const p = three.pane();
    await wait(1000);
    p.rows(ROW.result('t2')); p.show('idle'); p.stop('');
    await until(() => ended(p), 60_000); await wait(800);
    assert.deepEqual(three.sent, []);
  });
});
