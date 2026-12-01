import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NO_ANSWER_LINE, WOKEN_LINE } from '../src/core/deliver/text.js';
import { ROW, stubChat, until, wait, type PaneStub } from './tui-stub.js';

// The fresh review of 0.4.18 (ADR 0018): each finding, as a test. Own state dir and socket before the
// brain modules load.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-review0416-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-review0416-${process.pid}`;

const taskEnd = (id: string) => ROW.queuedPrompt(`<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n</task-notification>`, 'task-notification');
const msg = (text: string, id: string) => ({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'text', text }] } });
const secret = (sent: string[]) => sent.filter((x) => x.includes('SECRET'));
const taken = async (p: PaneStub) => { await until(() => !p.marked()); await wait(150); };

describe('review of 0.4.18', { concurrency: true, timeout: 60_000 }, () => {
  test('H1: the chat\'s message queued into a turn the owner began just before the Enter: none of that turn reaches the chat', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) p.rows(p.prompt(), ROW.text('First.')); });
    await c.say('zero');
    c.onPaste((n, p) => { if (n === 2) p.rows(ROW.prompt('owner private question'), ROW.call('o1')); });
    c.onEnter((n, p) => { if (n === 2) p.show('busy'); });
    const said = c.say('chat question two');
    await until(() => c.pane()?.enters === 2);
    const p = c.pane();
    await wait(900);
    p.rows(ROW.result('o1'), ROW.queuedPrompt(p.typed), ROW.text('Owner after join: SECRET one.'), ROW.call('o2'));
    await wait(1200);
    p.rows(ROW.result('o2'), ROW.text('Final: SECRET three.')); p.show('idle'); p.stop('Final: SECRET three.');
    await said;
    assert.deepEqual(secret(c.sent), [], c.sent.join('\n'));
  });

  test('H1: a woken turn that began before the Enter ends in the same poll as the chat\'s prompt row: its text is dropped, the chat\'s answer goes', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) p.rows(p.prompt(), ROW.text('First.')); });
    await c.say('zero');
    c.onPaste((n, p) => { if (n === 2) p.rows(ROW.over(), ROW.notification('toolu_owner'), ROW.call('w1')); });
    c.onEnter((n, p) => { if (n === 2) p.show('busy'); });
    const said = c.say('chat question two');
    await until(() => c.pane()?.enters === 2);
    const p = c.pane();
    await wait(900);
    p.rows(ROW.result('w1'), ROW.text('Owner task look: SECRET mid.'), ROW.call('w2'), ROW.result('w2'), ROW.text('Owner task final: SECRET end.'), ROW.over(), p.prompt(), ROW.call('t1'));
    p.mark({ text: 'Owner task final: SECRET end.', origin: 'notification', origin_ids: ['toolu_owner'] });
    await wait(1200);
    p.rows(ROW.result('t1'), ROW.text('Chat answer.')); p.show('idle'); p.stop('Chat answer.');
    await said;
    assert.deepEqual(c.sent, ['First.', 'Chat answer.']);
  });

  test('M1: 21 of the chat\'s own tasks end inside its turn: its answer is delivered', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    const ids = Array.from({ length: 21 }, (_, i) => `toolu_c${i}`);
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ...ids.flatMap((id) => ROW.background(id)), ROW.call('t0')); p.show('busy'); } });
    const said = c.say('run them all');
    await until(() => c.pane()?.enters === 1);
    const p = c.pane();
    await wait(900);
    const rows: object[] = [];
    ids.forEach((id, i) => rows.push(ROW.result(`t${i}`), taskEnd(id), ROW.call(`t${i + 1}`)));
    p.rows(...rows);
    await wait(900);
    p.rows(ROW.result('t21'), ROW.text('All 21 passed.')); p.show('idle'); p.stop('All 21 passed.');
    await said;
    assert.deepEqual(c.sent, ['All 21 passed.']);
  });

  test('M2: the answer goes on in a new message after the output limit\'s note: both parts reach the chat', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
    const said = c.say('write the long report');
    await until(() => c.pane()?.enters === 1);
    const p = c.pane();
    await wait(900);
    p.rows(ROW.result('t1'), msg('Part one.', 'm1'), { type: 'user', isMeta: true, message: { role: 'user', content: 'Output token limit hit. Resume directly.' } }, msg('Part two.', 'm2'));
    p.show('idle'); p.stop('Part two.');
    await said;
    assert.deepEqual(c.sent, ['Part one.', 'Part two.']);
  });

  test('H2: the chat\'s background work is kept through a release (0600, no link followed), and its end joining the next turn is the chat\'s', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => {
      if (n === 1) { p.rows(p.prompt(), ...ROW.background('toolu_chat'), ROW.text('Started.')); p.stop('Started.'); }
      if (n === 2) { p.rows(p.prompt(), ROW.call('t1'), ROW.result('t1'), taskEnd('toolu_chat'), ROW.text('The build ended: green.')); p.stop('The build ended: green.'); }
    });
    await c.say('start the build');
    const b1 = c.brain();
    const file = join(b1.dir, 'own-work.json');
    await (c.o as any).dropBrain(c.key, false); // the idle reap or a shutdown: released, the pane lives on
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).ids, ['toolu_chat']);
    await c.say('and now?');
    assert.notEqual(c.brain(), b1, 'a new brain of the same session');
    assert.deepEqual(c.sent, ['Started.', 'The build ended: green.']);
    // A link planted at the file is not followed; stop() removes the file with the session.
    const b2 = c.brain();
    await b2.stop();
    assert.equal(existsSync(file), false);
    const elsewhere = join(b2.dir, 'elsewhere.json');
    writeFileSync(elsewhere, JSON.stringify({ ids: ['toolu_planted'] }));
    symlinkSync(elsewhere, file);
    const { TuiBrain } = await import('../src/brain/tui.js');
    const b3 = new TuiBrain(b2.profile, b2.session, { bin: '/bin/false' }) as any;
    assert.deepEqual(b3.ownWork().ids, []);
    assert.ok(lstatSync(file).isSymbolicLink());
  });

  test('L1: a woken turn found as the chat\'s next turn is typed: it began before that turn\'s Enter, so it gets no line, whatever that turn said', { timeout: 18_000 }, async (t) => {
    for (const posted of [false, true]) {
      const c = await stubChat(); t.after(() => c.o.shutdown());
      c.onEnter((n, p) => {
        if (n === 1) { p.rows(p.prompt(), ...ROW.background('toolu_1'), ROW.text('Started.')); p.stop('Started.'); }
        // The next turn gives no answer (recheck 2 L4: an answer after the woken turn makes its line noise).
        if (n === 2) p.rows(p.prompt());
      });
      await c.say('start the build');
      const p = c.pane();
      c.brain().stopIdle();
      p.rows(ROW.notification('toolu_1'), ROW.text('Done.'));
      p.mark({ text: 'Done.', origin: 'notification', origin_ids: ['toolu_1'], at: Date.now() });
      if (posted) await c.o.notify(c.key, 'The build is done.', undefined, { mentions: true, source: null, byChat: true });
      await c.say('and now?');
      await wait(200);
      await until(() => c.sent.length === 2 + (posted ? 1 : 0));
      await wait(300);
      // The woken turn began before this turn's Enter: this turn read it, so no line (final review L1).
      assert.deepEqual(c.sent, posted ? ['Started.', 'The build is done.', NO_ANSWER_LINE] : ['Started.', NO_ANSWER_LINE]);
      assert.ok(!c.sent.includes(WOKEN_LINE));
    }
  });

  test('L2: a post labelled with a source (a job) is not the agent\'s; L3: the 30 minutes start only once the line went out', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ...ROW.background('toolu_1'), ROW.text('Started.')); p.stop('Started.'); } });
    await c.say('start the build');
    const o = c.o as any, p = c.pane();
    // The platform is down when the line is said: it is not counted as said.
    const told = o.told;
    o.told = async () => { throw new Error('platform down'); };
    // Inside the woken turn, a job posts with the chat's token and its label.
    p.rows(ROW.notification('toolu_1'), ROW.call('j1'));
    await c.o.notify(c.key, 'job output', undefined, { mentions: true, source: 'job nightly', byChat: true });
    p.rows(ROW.result('j1'), ROW.text('Done.')); p.stop('Done.');
    await taken(p);
    await until(() => c.log.some((l) => l.includes('waiting line failed')));
    assert.equal(o.wokenToldAt.size, 0);
    o.told = told;
    p.mark({ text: 'Done again.', origin: 'notification', origin_ids: ['toolu_1'] });
    await until(() => c.sent.includes(WOKEN_LINE));
    assert.deepEqual(c.sent, ['Started.', 'job output', WOKEN_LINE], 'the job\'s post did not stand for the agent\'s');
  });
});
