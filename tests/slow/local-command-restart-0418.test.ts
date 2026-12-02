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
/** The chat's answer reached it, or the chat was told it may not have (H2). */
const toldOrDelivered = (sent: string[], answer: string) => sent.includes(answer) || sent.includes(RESTART_LOST_LINE);

describe('the incident across a restart', { concurrency: true, timeout: 180_000 }, () => {
  for (const shape of ['plain', 'meta', 'none'] as Shape[]) {
    test(`(${shape} output) the answer written in the gap (no marker) is delivered or told lost; then "?" is answered`, { timeout: 45_000 }, async (t) => {
      const { two, p } = await across((p1) => { p1.rows(ROW.result('t1'), ROW.text('Chat answer.'), ...restartRows(shape)); p1.show('idle'); });
      t.after(() => two.o.shutdown());
      await until(() => ended(p), 30_000); await wait(800);
      assert.ok(!two.sent.includes(NO_ANSWER_LINE), two.sent.join('\n'));
      assert.ok(toldOrDelivered(two.sent, 'Chat answer.'), two.sent.join('\n'));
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
    assert.ok(!two.sent.includes(NO_ANSWER_LINE), two.sent.join('\n'));
    assert.ok(toldOrDelivered(two.sent, 'Chat answer.'), two.sent.join('\n'));
  });
  test('the gap answer\'s marker was written, then /restart: the answer is delivered', { timeout: 45_000 }, async (t) => {
    const { two, p } = await across((p1) => { p1.rows(ROW.result('t1'), ROW.text('Chat answer.')); p1.stop('Chat answer.'); p1.rows(...restartRows('meta')); p1.show('idle'); });
    t.after(() => two.o.shutdown());
    await until(() => ended(p), 30_000); await wait(800);
    assert.deepEqual(two.sent, ['Chat answer.']);
  });
  test('an adopted turn that ends with no text at all: nothing is posted', { timeout: 45_000 }, async (t) => {
    const { two, p } = await across(() => {});
    t.after(() => two.o.shutdown());
    await wait(500);
    p.rows(ROW.result('t1')); p.show('idle'); p.stop('');
    await until(() => ended(p), 30_000); await wait(800);
    assert.deepEqual(two.sent, []);
  });
});
