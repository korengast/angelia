import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROW, stubChat, until, wait } from './tui-stub.js';

// A turn adopted after a restart (restoreTurns) reaches the chat only when it is proven the chat's: the
// last typed prompt row is the key of what Angelia typed, and so is the Stop marker's. A turn the owner
// ran in the Claude app in the restart gap, or typed after cutting the adopted turn, never does.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-restart-leak-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-restart-leak-${process.pid}`;

const { ADOPT_TURNS } = await import('../src/core/cut-turns.js');
const { promptKey, ADOPT_HELD_LINE } = await import('../src/brain/tui.js');

type P = any;
const secret = (sent: string[]) => sent.filter((x) => x.includes('SECRET'));
const held = (p: P) => p.logs.some((l: string) => l.startsWith(ADOPT_HELD_LINE));

/** A chat turn at work ('one'), then a restart: the next daemon is up, nothing adopted yet. */
async function across() {
  const one = await stubChat();
  one.onEnter((n: number, p: P) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
  const first = one.say('one');
  await until(() => one.pane()?.enters === 1);
  await wait(300);
  (one.o as any).cutTurns();
  await one.o.shutdown();
  await Promise.race([first, wait(2000)]);
  const kept = JSON.parse(readFileSync(join(one.stateDir, ADOPT_TURNS), 'utf8')).turns[0];
  const two = await stubChat({}, {}, {}, { cwd: one.cwd, stateDir: one.stateDir });
  return { one, two, kept };
}

describe('an adopted turn after a restart', { concurrency: true, timeout: 180_000 }, () => {
  test('J3: the chat turn ended in the gap, then the owner ran a turn in the app: its answer is held', { timeout: 45_000 }, async (t) => {
    const { one, two } = await across();
    t.after(() => two.o.shutdown());
    const p1 = one.pane();
    p1.rows(ROW.result('t1'), ROW.text('Chat answer.'));
    p1.stop('Chat answer.');
    p1.rows(ROW.over(), ROW.prompt('owner private question'), ROW.text('Owner private answer: SECRET.'));
    p1.stop('Owner private answer: SECRET.');
    p1.show('idle');
    assert.deepEqual(await (two.o as any).restoreTurns(), []);
    const p = two.pane();
    p.show('idle');
    await until(() => held(p), 20_000);
    await wait(1500);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
    assert.ok(!p.marked(), 'the owner\'s marker is taken, not left for the reader between turns');
  });

  test('J3b: the owner cuts the adopted turn with Esc and types: nothing of that turn reaches the chat', { timeout: 45_000 }, async (t) => {
    const { two } = await across();
    t.after(() => two.o.shutdown());
    assert.deepEqual(await (two.o as any).restoreTurns(), []);
    const p = two.pane();
    await wait(1000);
    p.rows({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
      ROW.prompt('owner private question'), ROW.text('Owner first look: SECRET one.'), ROW.call('t9'));
    p.show('busy');
    await wait(1200);
    p.rows(ROW.result('t9'), ROW.text('Owner private answer: SECRET.'));
    p.show('idle'); p.stop('Owner private answer: SECRET.');
    await until(() => held(p), 20_000);
    await wait(1500);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('J3c: the owner\'s turn ends with no Stop marker (a failed hook): the quiet pane gives the chat none of its words', { timeout: 45_000 }, async (t) => {
    const { two } = await across();
    t.after(() => two.o.shutdown());
    assert.deepEqual(await (two.o as any).restoreTurns(), []);
    const p = two.pane();
    await wait(800);
    p.rows(ROW.over(), ROW.prompt('owner private question'), ROW.text('Owner private answer: SECRET.'));
    p.show('idle');
    await until(() => p.logs.some((l: string) => /turn ended by the quiet pane/.test(l)), 30_000);
    await wait(800);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('the chat\'s own adopted turn: its progress line and its answer are delivered', { timeout: 45_000 }, async (t) => {
    const { one, two, kept } = await across();
    t.after(() => two.o.shutdown());
    assert.ok(one.pane().typed.includes('one'));
    assert.equal(kept.typedKey, promptKey(one.pane().typed), 'the key of what the turn typed is kept for the next daemon');
    assert.deepEqual(await (two.o as any).restoreTurns(), []);
    assert.equal((two.brain() as any).turnKey(), kept.typedKey, 'and read back by it');
    const p = two.pane();
    await wait(800);
    p.rows(ROW.result('t1'), ROW.text('Halfway there.'), ROW.call('t2'));
    await wait(1200);
    p.rows(ROW.result('t2'), ROW.text('Done: the answer to one.'));
    p.show('idle'); p.stop('Done: the answer to one.');
    await until(() => two.sent.includes('Done: the answer to one.'), 20_000);
    assert.deepEqual(two.sent, ['Halfway there.', 'Done: the answer to one.']);
    assert.ok(!held(p), p.logs.join('\n'));
  });

  test('the chat\'s own turn ended in the gap: its answer is delivered by the next daemon', { timeout: 45_000 }, async (t) => {
    const { one, two } = await across();
    t.after(() => two.o.shutdown());
    const p1 = one.pane();
    p1.rows(ROW.result('t1'), ROW.text('Chat answer.'));
    p1.stop('Chat answer.');
    p1.show('idle');
    assert.deepEqual(await (two.o as any).restoreTurns(), []);
    await until(() => two.sent.includes('Chat answer.'), 20_000);
    assert.deepEqual(two.sent, ['Chat answer.']);
  });

  test('an adopted turn with no key kept (an older daemon\'s file) is held, never delivered blind', { timeout: 45_000 }, async (t) => {
    const one = await stubChat();
    one.onEnter((n: number, p: P) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
    const first = one.say('one');
    await until(() => one.pane()?.enters === 1);
    await wait(300);
    (one.o as any).cutTurns();
    await one.o.shutdown();
    await Promise.race([first, wait(2000)]);
    const path = join(one.stateDir, ADOPT_TURNS);
    const note = JSON.parse(readFileSync(path, 'utf8'));
    delete note.turns[0].typedKey;
    writeFileSync(path, JSON.stringify(note), { mode: 0o600 });
    const two = await stubChat({}, {}, {}, { cwd: one.cwd, stateDir: one.stateDir });
    t.after(() => two.o.shutdown());
    assert.deepEqual(await (two.o as any).restoreTurns(), []);
    const p = two.pane();
    p.rows(ROW.result('t1'), ROW.text('An answer nobody can tie: SECRET.'));
    p.show('idle'); p.stop('An answer nobody can tie: SECRET.');
    await until(() => held(p), 20_000);
    await wait(800);
    assert.deepEqual(secret(two.sent), []);
  });
});
