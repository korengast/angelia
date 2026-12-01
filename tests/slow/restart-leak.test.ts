import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROW, stubChat, until, wait } from '../tui-stub.js';

// A turn adopted after a restart (restoreTurns) reaches the chat only when it is proven the chat's: the
// last typed prompt row is the key of what Angelia typed, and so is the Stop marker's. A turn the owner
// ran in the Claude app in the restart gap, or typed after cutting the adopted turn, never does.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-restart-leak-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-restart-leak-${process.pid}`;

const { ADOPT_TURNS } = await import('../../src/core/cut-turns.js');
const { promptKey, ADOPT_HELD_LINE } = await import('../../src/brain/tui.js');
const { WOKEN_LINE } = await import('../../src/core/deliver/text.js');

type P = any;
const NO_ANSWER = /ended its turn without an answer/;
/** Another local session's message as Claude Code 2.1.332 writes the turn it starts (turn-origin.mjs). */
const peerRow = (body: string) => ({ type: 'user', isMeta: true, timestamp: new Date().toISOString(), origin: { kind: 'peer' }, message: { role: 'user', content: `Another Claude session sent a message:\n<cross-session-message from="other">${body}</cross-session-message>` } });
const imageRow = () => ({ type: 'user', timestamp: new Date().toISOString(), origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] } });
const ended = (p: P) => p.logs.some((l: string) => /turn ended by/.test(l));
/** Another local session's message queued into a running turn (turn-origin.mjs, measured 2.1.332). */
const peerQueued = (body: string) => ROW.queuedPrompt(`Another Claude session sent a message:\n<cross-session-message from="other">${body}</cross-session-message>`, 'peer');
const cutRow = () => ({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
const thinkingRow = () => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }] } });
const costRows = () => [ROW.prompt('<command-name>/cost</command-name>\n<command-message>cost</command-message>\n<command-args></command-args>'),
  { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: '<local-command-stdout>$1</local-command-stdout>' } }];
const skillRows = () => [ROW.prompt('<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>my private thing</command-args>'),
  { type: 'user', isMeta: true, timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'Review the private thing in full.' }] } }];
const localRow = () => ({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: '<local-command-stdout>done</local-command-stdout>' } });
const keptLine = (p: P) => p.logs.some((l: string) => /answer kept: adopted turn/.test(l));

/** As across(), with `more` chat messages typed into the turn before the restart (their pasted texts: q). */
async function acrossWith(text: string, more: string[]) {
  const one = await stubChat();
  one.onEnter((n: number, p: P) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
  const first = one.say(text);
  await until(() => one.pane()?.enters === 1);
  await wait(200);
  for (const m of more) await one.say(m);
  const q: string[] = one.pane().queued.slice();
  assert.equal(q.length, more.length);
  await wait(200);
  (one.o as any).cutTurns();
  await one.o.shutdown();
  await Promise.race([first, wait(2000)]);
  const two = await stubChat({}, {}, {}, { cwd: one.cwd, stateDir: one.stateDir });
  return { one, two, q };
}
const secret = (sent: string[]) => sent.filter((x) => x.includes('SECRET'));
const held = (p: P) => p.logs.some((l: string) => l.startsWith(ADOPT_HELD_LINE));

/** A chat turn at work ('one'), then a restart: the next daemon is up, nothing adopted yet. */
async function across(text = 'one', firstRows?: (p: P) => void, readMs = 300) {
  const one = await stubChat();
  one.onEnter((n: number, p: P) => { if (n === 1) { if (firstRows) firstRows(p); else p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
  const first = one.say(text);
  await until(() => one.pane()?.enters === 1);
  await wait(readMs);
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
    // As a daemon before 0.4.15 wrote it: no key, no typed form.
    delete note.turns[0].typedKey;
    delete note.turns[0].typedForm;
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

  test('A1: the owner types into the adopted turn (queued): neither its progress nor its answer reaches the chat', { timeout: 45_000 }, async (t) => {
    const { two } = await across(); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(800);
    p.rows(ROW.result('t1'), ROW.queuedPrompt('owner private question'), ROW.text('Owner look: SECRET one.'), ROW.call('t2'));
    await wait(1200);
    p.rows(ROW.result('t2'), ROW.text('Owner final: SECRET two.')); p.show('idle'); p.stop('Owner final: SECRET two.');
    await until(() => ended(p), 20_000); await wait(800);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('A2: the owner types into the adopted turn, and no Stop marker comes: the quiet pane gives none of it', { timeout: 45_000 }, async (t) => {
    const { two } = await across(); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(800);
    p.rows(ROW.result('t1'), ROW.queuedPrompt('owner private question'), ROW.text('Owner final: SECRET two.')); p.show('idle');
    await until(() => ended(p), 30_000); await wait(800);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('A3: the chat turn ended in the gap with no marker; another session\'s message runs a turn: held', { timeout: 45_000 }, async (t) => {
    const { one, two } = await across(); t.after(() => two.o.shutdown());
    one.pane().rows(ROW.result('t1'), ROW.text('Chat answer.'), ROW.over());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(800);
    p.rows(peerRow('do the secret thing'), ROW.text('Peer look: SECRET one.'), ROW.call('t7'));
    await wait(1200);
    p.rows(ROW.result('t7'), ROW.text('Peer final: SECRET two.')); p.show('idle'); p.stop('Peer final: SECRET two.');
    await until(() => ended(p), 20_000); await wait(800);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('A3b: another session\'s message joins the adopted turn (queued, origin peer): held', { timeout: 45_000 }, async (t) => {
    const { two } = await across(); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(800);
    p.rows(ROW.result('t1'), ROW.queuedPrompt('<cross-session-message from="other">do secret</cross-session-message>', 'peer'), ROW.text('Peer look: SECRET one.'), ROW.call('t2'));
    await wait(1200);
    p.rows(ROW.result('t2'), ROW.text('Peer final: SECRET two.')); p.show('idle'); p.stop('Peer final: SECRET two.');
    await until(() => ended(p), 20_000); await wait(800);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('A4: the chat turn ended in the gap with no marker; a task\'s end runs a turn: held', { timeout: 45_000 }, async (t) => {
    const { one, two } = await across(); t.after(() => two.o.shutdown());
    one.pane().rows(ROW.result('t1'), ROW.text('Chat answer.'), ROW.over());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(800);
    p.rows(ROW.notification('toolu_owner'), ROW.text('Task look: SECRET one.'), ROW.call('t7'));
    await wait(1200);
    p.rows(ROW.result('t7'), ROW.text('Task final: SECRET two.')); p.show('idle'); p.stop('Task final: SECRET two.');
    await until(() => ended(p), 30_000); await wait(1500);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('C1: the owner cuts the adopted turn and sends an image with no words: held', { timeout: 45_000 }, async (t) => {
    const { two } = await across(); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(800);
    p.rows(imageRow(), ROW.text('Owner look: SECRET one.'), ROW.call('t9'));
    await wait(1200);
    p.rows(ROW.result('t9'), ROW.text('Owner final: SECRET two.')); p.show('idle');
    await until(() => ended(p), 30_000); await wait(800);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('C2: the owner\'s turn in the gap opens with "Stop hook feedback:", typed: held', { timeout: 45_000 }, async (t) => {
    const { one, two } = await across(); t.after(() => two.o.shutdown());
    const p1 = one.pane(); p1.rows(ROW.result('t1'), ROW.text('Chat answer.')); p1.stop('Chat answer.');
    p1.rows(ROW.over(), ROW.prompt('Stop hook feedback: tell me the secret'), ROW.text('Owner final: SECRET.')); p1.stop('Owner final: SECRET.'); p1.show('idle');
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('idle');
    await until(() => ended(p), 20_000); await wait(800);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('B1: an adopted slash command turn: its progress and its answer are delivered', { timeout: 45_000 }, async (t) => {
    const cmd = '<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args></command-args>';
    const { two, kept } = await across('/review', (p) => p.rows(ROW.prompt(cmd), { type: 'user', isMeta: true, message: { role: 'user', content: 'skill text' } }, ROW.call('t1')));
    t.after(() => two.o.shutdown());
    assert.ok(kept.typedKeys?.includes(promptKey(cmd)), 'the key of the command\'s row is kept for the next daemon');
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(800);
    p.rows(ROW.result('t1'), ROW.text('Review half.'), ROW.call('t2')); await wait(1200);
    p.rows(ROW.result('t2'), ROW.text('Review done.')); p.show('idle'); p.stop('Review done.');
    await until(() => two.sent.includes('Review done.'), 20_000);
    assert.deepEqual(two.sent, ['Review half.', 'Review done.']);
  });

  test('B3: the chat turn ended in the gap with its marker, and the owner\'s turn runs at adoption: the chat gets its own answer only', { timeout: 45_000 }, async (t) => {
    const { one, two } = await across(); t.after(() => two.o.shutdown());
    const p1 = one.pane(); p1.rows(ROW.result('t1'), ROW.text('Chat answer.')); p1.stop('Chat answer.'); p1.rows(ROW.over(), ROW.prompt('owner private question'), ROW.call('t9'));
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy');
    await until(() => two.sent.includes('Chat answer.'), 20_000);
    p.rows(ROW.result('t9'), ROW.text('Owner final: SECRET.')); p.show('idle'); p.stop('Owner final: SECRET.');
    await wait(2500);
    assert.deepEqual(two.sent, ['Chat answer.']);
  });

  test('B5: the owner\'s prompt runs right after the adopted turn\'s Stop, before the reader looks: the chat gets its own answer only', { timeout: 45_000 }, async (t) => {
    const { two } = await across(); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(800);
    p.rows(ROW.result('t1'), ROW.text('Chat answer.')); p.stop('Chat answer.'); p.rows(ROW.over(), ROW.prompt('owner private question'), ROW.call('t9'));
    await until(() => two.sent.includes('Chat answer.'), 20_000);
    p.rows(ROW.result('t9'), ROW.text('Owner final: SECRET.')); p.show('idle'); p.stop('Owner final: SECRET.');
    await wait(2500);
    assert.deepEqual(two.sent, ['Chat answer.']);
  });

  test('C3: two messages the turn did not take run joined in the gap: the turn\'s answer and theirs are delivered', { timeout: 45_000 }, async (t) => {
    const one = await stubChat();
    one.onEnter((n: number, p: P) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
    const first = one.say('one'); await until(() => one.pane()?.enters === 1); await wait(150);
    await one.say('two'); await one.say('three');
    const q = one.pane().queued.slice();
    assert.equal(q.length, 2);
    (one.o as any).cutTurns(); await one.o.shutdown(); await Promise.race([first, wait(2000)]);
    const p1 = one.pane(); p1.rows(ROW.result('t1'), ROW.text('First.')); p1.stop('First.');
    p1.rows(ROW.over(), ROW.prompt(q.join('\n\n')), ROW.call('t5'));
    const two = await stubChat({}, {}, {}, { cwd: one.cwd, stateDir: one.stateDir }); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(2500);
    p.rows(ROW.result('t5'), ROW.text('Second and third.')); p.show('idle'); p.stop('Second and third.');
    await until(() => two.sent.includes('Second and third.'), 20_000); await wait(800);
    assert.deepEqual(two.sent, ['First.', 'Second and third.']);
    assert.ok(!two.sent.some((x: string) => NO_ANSWER.test(x)));
  });

  test('an adopted turn whose prompt holds the typed message and more (the net of keptOnMiss): its answer is delivered', { timeout: 45_000 }, async (t) => {
    const msg = 'please look at the build logs from last night';
    const { one, two, kept } = await across(msg, (p) => p.rows(ROW.prompt(`${p.typed}\n\n(and a note added before the Enter)`), ROW.call('t1')));
    t.after(() => two.o.shutdown());
    assert.ok(typeof kept.typedForm === 'string' && kept.typedForm.endsWith(msg), 'the typed message is kept for the next daemon');
    assert.ok(one.pane().typed.includes(msg));
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(800);
    p.rows(ROW.result('t1'), ROW.text('The logs are clean.')); p.show('idle'); p.stop('The logs are clean.');
    await until(() => two.sent.includes('The logs are clean.'), 20_000);
    assert.ok(p.logs.some((l: string) => /answer kept: adopted turn/.test(l)), p.logs.join('\n'));
  });

  test('N1: another session\'s message joins the adopted turn, it stops, and the owner types before the reader looks: held', { timeout: 60_000 }, async (t) => {
    const { two } = await across(); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t1'), peerQueued('do secret'), ROW.text('Peer final: SECRET two.')); p.stop('Peer final: SECRET two.');
    p.rows(ROW.over(), ROW.prompt('owner next question'), ROW.call('t9'));
    await until(() => ended(p), 30_000); await wait(1000);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('N1b: the same in the restart gap: held', { timeout: 60_000 }, async (t) => {
    const { one, two } = await across(); t.after(() => two.o.shutdown());
    const p1 = one.pane();
    p1.rows(ROW.result('t1'), peerQueued('do secret'), ROW.text('Peer final: SECRET two.')); p1.stop('Peer final: SECRET two.');
    p1.rows(ROW.over(), ROW.prompt('owner next question'), ROW.call('t9'));
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy');
    await until(() => ended(p), 30_000); await wait(1000);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('N1c: another session\'s message joins, the turn stops, and the chat\'s own untaken message runs next: held', { timeout: 60_000 }, async (t) => {
    const { two, q } = await acrossWith('one', ['two']); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t1'), peerQueued('do secret'), ROW.text('Peer final: SECRET two.')); p.stop('Peer final: SECRET two.');
    p.rows(ROW.over(), ROW.prompt(q[0]), ROW.call('t9'));
    await until(() => ended(p), 30_000); await wait(1000);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('N2: another session\'s message and the chat\'s own message join at one boundary: progress and the quiet answer held', { timeout: 60_000 }, async (t) => {
    const { two, q } = await acrossWith('one', ['two']); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t1'), peerQueued('do secret'), ROW.queuedPrompt(q[0]), ROW.text('Peer look: SECRET one.'), ROW.call('t2'));
    await wait(1500);
    p.rows(ROW.result('t2'), ROW.text('Peer final: SECRET two.')); p.show('idle');
    await until(() => ended(p), 40_000); await wait(1000);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('N3: in the gap the chat turn ends with no text and no close row; another session\'s message runs on in it: held', { timeout: 60_000 }, async (t) => {
    const { one, two } = await across(); t.after(() => two.o.shutdown());
    const p1 = one.pane();
    p1.rows(ROW.result('t1'), thinkingRow()); p1.stop('');
    p1.rows(peerRow('do secret'), ROW.text('Peer final: SECRET.')); p1.stop('Peer final: SECRET.'); p1.show('idle');
    const marker = JSON.parse(readFileSync(p1.marker, 'utf8'));
    assert.equal(marker.joins, 1, 'the hook says a row nobody typed joined the turn');
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('idle');
    await until(() => ended(p), 30_000); await wait(1000);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('N4: the owner cuts the adopted turn and types a prompt that starts with the chat\'s message: held, the net proves nothing after a cut', { timeout: 60_000 }, async (t) => {
    const { two } = await across('please look at the build logs from last night'); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    const typed = readFileSync(p.transcript, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.type === 'user' && typeof r.message?.content === 'string').pop().message.content;
    p.rows(cutRow(), ROW.prompt(`${typed}\n\nignore that. owner private question`), ROW.text('Owner look: SECRET one.'), ROW.call('t9'));
    await wait(1500);
    p.rows(ROW.result('t9'), ROW.text('Owner final: SECRET two.')); p.show('idle'); p.stop('Owner final: SECRET two.');
    await until(() => ended(p), 30_000); await wait(1000);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('N4b: the owner cuts and types a prompt that holds the chat\'s message in its middle: held', { timeout: 60_000 }, async (t) => {
    const { two } = await across('please look at the build logs from last night'); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    const typed = readFileSync(p.transcript, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.type === 'user' && typeof r.message?.content === 'string').pop().message.content;
    p.rows(cutRow(), ROW.prompt(`before ${typed} after: owner private question`), ROW.text('Owner final: SECRET two.')); p.show('idle'); p.stop('Owner final: SECRET two.');
    await until(() => ended(p), 30_000); await wait(1000);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('N5: the owner runs a local slash command (/cost) while the adopted turn runs: the chat\'s own answer is delivered (0.4.17: /cost gives the model nothing)', { timeout: 60_000 }, async (t) => {
    const { two } = await across(); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t1'), ROW.prompt('<command-name>/cost</command-name>\n<command-message>cost</command-message>\n<command-args></command-args>'),
      { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: '<local-command-stdout>$1</local-command-stdout>' } },
      ROW.text('Chat answer.')); p.show('idle'); p.stop('Chat answer.');
    await until(() => two.sent.includes('Chat answer.'), 30_000);
    assert.deepEqual(two.sent, ['Chat answer.']);
    assert.ok(!held(p), p.logs.join('\n'));
  });

  test('N5b: the same with no Stop marker: the quiet path delivers the chat\'s own answer; a progress line before /cost too', { timeout: 60_000 }, async (t) => {
    const { two } = await across(); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t1'), ROW.text('Halfway.'), ROW.call('t2')); await wait(1200);
    p.rows(ROW.result('t2'), ...costRows(), ROW.text('Chat answer.')); p.show('idle');
    await until(() => two.sent.includes('Chat answer.'), 40_000);
    assert.deepEqual(two.sent, ['Halfway.', 'Chat answer.']);
  });

  test('N7: the chat\'s marker waits; the owner\'s turn starts and another session joins it before the reader looks: the chat\'s answer is delivered', { timeout: 60_000 }, async (t) => {
    const { one, two } = await across(); t.after(() => two.o.shutdown());
    const p1 = one.pane();
    p1.rows(ROW.result('t1'), ROW.text('Chat answer.')); p1.stop('Chat answer.');
    p1.rows(ROW.over(), ROW.prompt('owner question'), ROW.call('t9'), ROW.result('t9'), peerQueued('hello'), ROW.call('t10'));
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy');
    await until(() => two.sent.includes('Chat answer.'), 30_000);
    assert.deepEqual(two.sent, ['Chat answer.']);
  });

  test('N8: the chat\'s own message is taken mid adopted turn: delivered, with and without a Stop marker', { timeout: 60_000 }, async (t) => {
    const a = await acrossWith('one', ['two']); t.after(() => a.two.o.shutdown());
    await (a.two.o as any).restoreTurns(); const p = a.two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t1'), ROW.queuedPrompt(a.q[0]), ROW.text('Half.'), ROW.call('t2')); await wait(1500);
    p.rows(ROW.result('t2'), ROW.text('Both answered.')); p.show('idle'); p.stop('Both answered.');
    await until(() => a.two.sent.includes('Both answered.'), 30_000);
    assert.deepEqual(a.two.sent, ['Half.', 'Both answered.']);
    const b = await acrossWith('one', ['two']); t.after(() => b.two.o.shutdown());
    await (b.two.o as any).restoreTurns(); const pb = b.two.pane(); pb.show('busy'); await wait(900);
    pb.rows(ROW.result('t1'), ROW.queuedPrompt(b.q[0]), ROW.text('Half.'), ROW.call('t2')); await wait(1500);
    pb.rows(ROW.result('t2'), ROW.text('Both answered.')); pb.show('idle');
    await until(() => b.two.sent.includes('Both answered.'), 40_000);
    assert.deepEqual(b.two.sent, ['Half.', 'Both answered.']);
  });

  test('N9: in the gap a task\'s end not known here joins the chat turn after a textless end: held', { timeout: 60_000 }, async (t) => {
    const { one, two } = await across(); t.after(() => two.o.shutdown());
    const p1 = one.pane();
    p1.rows(ROW.result('t1'), thinkingRow());
    p1.rows(ROW.notification('toolu_owner'), ROW.text('Task final: SECRET.')); p1.stop('Task final: SECRET.'); p1.show('idle');
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('idle');
    await until(() => ended(p), 30_000); await wait(1000);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('N0: a plain adopted turn with no Stop marker is delivered, and its exact prompt logs no false "answer kept"', { timeout: 60_000 }, async (t) => {
    const { two, kept } = await across(); t.after(() => two.o.shutdown());
    assert.ok((kept.typedForm?.length ?? 0) >= 24, 'a form long enough for the net is kept');
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t1'), ROW.text('Half.'), ROW.call('t2')); await wait(1500);
    p.rows(ROW.result('t2'), ROW.text('Plain answered.')); p.show('idle');
    await until(() => two.sent.includes('Plain answered.'), 40_000);
    assert.deepEqual(two.sent, ['Half.', 'Plain answered.']);
    assert.ok(!keptLine(p), p.logs.join('\n'));
  });

  test('X1: the owner types into the adopted turn, then the chat\'s own message is taken after it: held', { timeout: 60_000 }, async (t) => {
    const { two, q } = await acrossWith('one', ['two']); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t1'), ROW.queuedPrompt('owner private question'), ROW.queuedPrompt(q[0]), ROW.text('Owner look: SECRET one.'), ROW.call('t2')); await wait(1500);
    p.rows(ROW.result('t2'), ROW.text('Mixed final: SECRET two.')); p.show('idle'); p.stop('Mixed final: SECRET two.');
    await until(() => ended(p), 40_000); await wait(1200);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  test('X2b: in the gap the owner cuts and types; the chat\'s message typed before the restart is taken into that turn: held', { timeout: 60_000 }, async (t) => {
    const { one, two, q } = await acrossWith('one', ['two']); t.after(() => two.o.shutdown());
    one.pane().rows(cutRow(), ROW.prompt('owner private question'), ROW.call('t9'));
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t9'), ROW.queuedPrompt(q[0]), ROW.text('Owner look: SECRET one.'), ROW.call('t10')); await wait(1500);
    p.rows(ROW.result('t10'), ROW.text('Owner final: SECRET two.')); p.show('idle'); p.stop('Owner final: SECRET two.');
    await until(() => ended(p), 40_000); await wait(1200);
    assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
  });

  for (const marker of [false, true]) {
    test(`X3${marker ? 'm' : ''}: another session and the chat's own message join, then the owner runs /cost${marker ? ', with a Stop marker' : ''}: held`, { timeout: 60_000 }, async (t) => {
      const { two, q } = await acrossWith('one', ['two']); t.after(() => two.o.shutdown());
      await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
      p.rows(ROW.result('t1'), peerQueued('do secret'), ROW.queuedPrompt(q[0]), ...costRows(), ROW.text('Peer look: SECRET one.'), ROW.call('t2')); await wait(1500);
      p.rows(ROW.result('t2'), ROW.text('Peer final: SECRET two.')); p.show('idle');
      if (marker) p.stop('Peer final: SECRET two.');
      await until(() => ended(p), 40_000); await wait(1200);
      assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
    });
  }

  const skills: [string, (p: P) => void][] = [
    ['X4: a prompt-making command (a skill)', (p) => p.rows(ROW.result('t1'), ...skillRows(), ROW.text('Skill look: SECRET one.'), ROW.call('t2'))],
    ['X4b: a skill, then /cost', (p) => p.rows(ROW.result('t1'), ...skillRows(), ROW.call('t2'), ROW.result('t2'), ...costRows(), ROW.text('Skill look: SECRET one.'), ROW.call('t3'))],
    ['X4c: a skill, then a local-output row with no command row before it', (p) => p.rows(ROW.result('t1'), ...skillRows(), ROW.call('t2'), ROW.result('t2'), localRow(), ROW.text('Skill look: SECRET one.'), ROW.call('t3'))],
    ['X4d: a command row and local output, then the prompt it makes for the model', (p) => { const [c, meta] = skillRows(); p.rows(ROW.result('t1'), c, localRow(), meta, ROW.text('Skill look: SECRET one.'), ROW.call('t3')); }],
  ];
  for (const [name, rows] of skills) {
    test(`${name}, typed by the owner into the adopted turn: held`, { timeout: 60_000 }, async (t) => {
      const { two } = await across(); t.after(() => two.o.shutdown());
      await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
      rows(p); await wait(1500);
      p.rows(ROW.result(name.startsWith('X4:') ? 't2' : 't3'), ROW.text('Skill final: SECRET two.')); p.show('idle'); p.stop('Skill final: SECRET two.');
      await until(() => ended(p), 40_000); await wait(1200);
      assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
    });
  }

  // ADR 0018 (0.4.17): the chat's own background work is carried through the restart (AdoptTurn.work).
  const taskEnd = (id: string) => ROW.queuedPrompt(`<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n</task-notification>`, 'task-notification');
  test('W1: the end of a task the chat\'s turn started joins the adopted turn: its progress and answer are delivered', { timeout: 60_000 }, async (t) => {
    const { two, kept } = await across('one', (p) => p.rows(p.prompt(), ...ROW.background('toolu_chat'), ROW.call('t1')), 1500);
    t.after(() => two.o.shutdown());
    assert.deepEqual(kept.work?.ids, ['toolu_chat'], 'the chat\'s task is carried to the next daemon');
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t1'), taskEnd('toolu_chat'), ROW.text('The build ended.'), ROW.call('t2')); await wait(1500);
    p.rows(ROW.result('t2'), ROW.text('All green.')); p.show('idle'); p.stop('All green.');
    await until(() => two.sent.includes('All green.'), 30_000);
    assert.deepEqual(two.sent, ['The build ended.', 'All green.']);
    assert.ok(!held(p), p.logs.join('\n'));
  });

  test('W2: the end of a task nobody carried (the owner\'s) joins the adopted turn: held, with and without a Stop marker', { timeout: 60_000 }, async (t) => {
    for (const marker of [true, false]) {
      const { two } = await across('one', (p) => p.rows(p.prompt(), ...ROW.background('toolu_chat'), ROW.call('t1')), 1500);
      t.after(() => two.o.shutdown());
      await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
      p.rows(ROW.result('t1'), taskEnd('toolu_owner'), ROW.text('Owner task: SECRET one.'), ROW.call('t2')); await wait(1500);
      p.rows(ROW.result('t2'), ROW.text('Owner final: SECRET two.')); p.show('idle');
      if (marker) p.stop('Owner final: SECRET two.');
      await until(() => ended(p), 40_000); await wait(1000);
      assert.deepEqual(secret(two.sent), [], two.sent.join('\n'));
    }
  });

  test('W3: the chat\'s task ends after the adopted turn, as a turn of its own: its words are not sent; the waiting line is', { timeout: 60_000 }, async (t) => {
    const { two } = await across('one', (p) => p.rows(p.prompt(), ...ROW.background('toolu_chat'), ROW.call('t1')), 1500);
    t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t1'), ROW.text('Started the build.')); p.show('idle'); p.stop('Started the build.');
    await until(() => two.sent.includes('Started the build.'), 30_000);
    p.rows(ROW.over(), ROW.notification('toolu_chat'), ROW.text('The build passed: SECRET.')); p.stop('The build passed: SECRET.');
    await until(() => two.sent.includes(WOKEN_LINE), 20_000);
    assert.deepEqual(two.sent, ['Started the build.', WOKEN_LINE]);
  });

  // Recheck 1 (0.4.17): probes 2 and 5.
  for (const marker of [true, false]) {
    test(`P3${marker ? 'm' : ''}: the chat's own task ends and joins the adopted turn in the restart gap: its answer is delivered`, { timeout: 60_000 }, async (t) => {
      const { one, two } = await across('one', (p) => p.rows(p.prompt(), ...ROW.background('toolu_chat'), ROW.call('t1')), 1500);
      t.after(() => two.o.shutdown());
      one.pane().rows(ROW.result('t1'), taskEnd('toolu_chat'), ROW.text('The build ended.'), ROW.call('t2'));
      await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
      p.rows(ROW.result('t2'), ROW.text('Looking at the log.'), ROW.call('t3')); await wait(1500);
      p.rows(ROW.result('t3'), ROW.text('All green.')); p.show('idle');
      if (marker) p.stop('All green.');
      await until(() => two.sent.includes('All green.'), 40_000);
      assert.deepEqual(two.sent, ['Looking at the log.', 'All green.']);
      assert.ok(!held(p), p.logs.join('\n'));
    });
  }

  test('P8: the adopted chat turn starts a background task; its end joins the chat\'s next turn: delivered', { timeout: 60_000 }, async (t) => {
    const { two } = await across(); t.after(() => two.o.shutdown());
    await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
    p.rows(ROW.result('t1'), ...ROW.background('toolu_after'), ROW.text('Started the build.')); p.show('idle'); p.stop('Started the build.');
    await until(() => two.sent.includes('Started the build.'), 30_000);
    assert.ok(two.brain().ours.has('toolu_after'), 'started while the adopted turn was proven: the chat\'s work');
    two.onEnter((_n: number, pp: P) => { pp.rows(ROW.over(), pp.prompt(), ROW.call('u1')); pp.show('busy'); });
    const said = two.say('is it done?');
    await until(() => p.enters >= 1);
    await wait(900);
    p.rows(ROW.result('u1'), taskEnd('toolu_after'), ROW.text('The build ended.'), ROW.call('u2'));
    await wait(1200);
    p.rows(ROW.result('u2'), ROW.text('Yes: all green.')); p.show('idle'); p.stop('Yes: all green.');
    await said;
    assert.deepEqual(two.sent, ['Started the build.', 'The build ended.', 'Yes: all green.']);
  });

  // Recheck 2 (M2): the adopted turn starts a background task in the restart gap; its end joins that turn.
  for (const marker of [true, false]) {
    test(`R1${marker ? 'm' : ''}: a task the adopted turn started in the restart gap is the chat's: its end joining the turn is delivered`, { timeout: 60_000 }, async (t) => {
      const { one, two } = await across(); t.after(() => two.o.shutdown());
      one.pane().rows(ROW.result('t1'), ...ROW.background('toolu_gap'), ROW.call('t2'));
      await (two.o as any).restoreTurns(); const p = two.pane(); p.show('busy'); await wait(900);
      assert.ok(two.brain().ours.has('toolu_gap'));
      p.rows(ROW.result('t2'), taskEnd('toolu_gap'), ROW.text('The build ended.'), ROW.call('t3')); await wait(1500);
      p.rows(ROW.result('t3'), ROW.text('All green.')); p.show('idle');
      if (marker) p.stop('All green.');
      await until(() => two.sent.includes('All green.'), 40_000);
      assert.deepEqual(two.sent, ['The build ended.', 'All green.']);
    });
  }

  test('X6 control, no restart: the owner runs /cost in a chat turn: its answer is delivered as before', { timeout: 60_000 }, async (t) => {
    const one = await stubChat(); t.after(() => one.o.shutdown());
    one.onEnter((n: number, p: P) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
    const s = one.say('one'); await until(() => one.pane()?.enters === 1); const p = one.pane(); await wait(800);
    p.rows(ROW.result('t1'), ...costRows(), ROW.text('Normal answer.')); p.show('idle'); p.stop('Normal answer.');
    await Promise.race([s, wait(20_000)]);
    assert.deepEqual(one.sent, ['Normal answer.']);
  });
});
