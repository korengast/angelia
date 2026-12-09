import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Inbound } from '../src/core/types.js';

// Heavy stubChat tmux-timeout and stop-adoption tests split out of restart-final.test.ts to stay
// well below the 20 s per-file limit on macOS CI. Its own state folder, set before the first import.
const state = mkdtempSync(join(tmpdir(), 'angelia-rf-tmux-'));
process.env.ANGELIA_STATE_DIR = state;
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-restart-final-tmux-${process.pid}`;

const { ADOPT_TURNS } = await import('../src/core/cut-turns.js');
const { TMUX_STALLED_LINE } = await import('../src/core/deliver/text.js');
const { ROW, stubChat, until, wait } = await import('./tui-stub.js');

test('a tmux call that timed out is told apart, and the reader polls again instead of ending a live turn', { timeout: 45_000 }, async () => {
  const one = await stubChat();
  one.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
  const turn = one.say('one');
  await until(() => one.pane()?.enters === 1);
  const b = one.brain();
  // Once the turn's reader runs (its heartbeat), not while the Enter is checked.
  await until(() => !!b.beating, 10_000);
  await wait(800);
  const real = b.capture.bind(b);
  // Two in a row (each a TMUX_TIMEOUT_MS of 30 s in real life): fewer than TMUX_STALLS.
  let slow = 2;
  b.capture = async (l?: number) => { if (slow > 0) { slow--; b.captureTimedOut = true; return ''; } b.captureTimedOut = false; return real(l); };
  // tmux answers nothing in time meanwhile, has-session neither: taken for a dead pane, the turn would end.
  const tm = b.tm.bind(b);
  b.tm = async (a: string[]) => (a[0] === 'has-session' && slow > 0 ? { code: 1, out: '', err: '', timedOut: true } : tm(a));
  await until(() => slow === 0, 10_000);
  one.pane().rows(ROW.result('t1'), ROW.text('Done.'));
  one.pane().stop('Done.');
  await turn;
  assert.deepEqual(one.sent, ['Done.']);
  assert.ok(b.up !== false, 'not taken for a pane that died');
  await one.o.shutdown();
});

test('three tmux calls in a row that time out: the reader gives up with a clear line, the pane is kept, and the answer still comes, late', { timeout: 45_000 }, async () => {
  const one = await stubChat();
  one.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
  const turn = one.say('one');
  await until(() => one.pane()?.enters === 1);
  const b = one.brain();
  await until(() => !!b.beating, 10_000);
  await wait(800);
  const real = b.capture.bind(b);
  let slow = true;
  b.capture = async (l?: number) => { if (slow) { b.captureTimedOut = true; return ''; } b.captureTimedOut = false; return real(l); };
  const tm = b.tm.bind(b);
  b.tm = async (a: string[]) => (a[0] === 'has-session' && slow ? { code: 1, out: '', err: '', timedOut: true } : tm(a));
  await turn;
  assert.deepEqual(one.sent, [TMUX_STALLED_LINE]);
  assert.ok(one.pane().logs.some((l) => /3 tmux calls in a row timed out; the turn's reader gives up and the pane is kept/.test(l)), one.pane().logs.join('\n'));
  assert.ok(b.up !== false, 'not taken for a pane that died');
  assert.equal(b.turnSentAt, undefined);
  // tmux answers again, and the turn ends: its answer reaches the chat, late.
  slow = false;
  one.pane().rows(ROW.result('t1'), ROW.text('Done.'));
  one.pane().stop('Done.');
  await until(() => one.sent.length === 2, 10_000);
  assert.equal(one.sent[1], 'Done.');
  await one.o.shutdown();
});

test('a stop while a message typed into the turn waits for Claude Code\'s word: it goes as typed into the turn, never as waiting too', { timeout: 45_000 }, async () => {
  const one = await stubChat();
  one.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
  void one.say('one');
  await until(() => one.pane()?.enters === 1);
  await wait(150);
  // Claude Code writes that it queued the message a second after the Enter.
  one.pane().slowRow(1200);
  const two = one.say('two');
  await until(() => one.pane().lockedAtEnter.length === 1, 10_000);
  // The Enter is pressed and the word is not in yet: the stop starts here.
  await (one.o as any).beforeStop();
  const kept = JSON.parse(readFileSync(join(one.stateDir, ADOPT_TURNS), 'utf8')).turns[0];
  assert.deepEqual(kept.waiting.map((w: { inbound: Inbound }) => w.inbound.text), [], 'not also waiting: the next daemon would run it again');
  assert.deepEqual(kept.joined.map((j: { i: Inbound }) => j.i.text), ['two']);
  await one.o.shutdown();
  await Promise.race([two, wait(2000)]);
});
