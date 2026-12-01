import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROW, stubChat, until, wait } from './tui-stub.js';

// Recheck 1 of ADR 0018 (probes 1, 3, 4 and the live half of 2): what proves a turn only moves toward
// held, and only a turn that starts with the chat's own prompt row is the chat's. Own state dir and
// socket before the brain modules load.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-recheck0417-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-recheck0417-${process.pid}`;

const taskEnd = (id: string) => ROW.queuedPrompt(`<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n</task-notification>`, 'task-notification');
const peerRow = (body: string) => ({ type: 'user', isMeta: true, timestamp: new Date().toISOString(), origin: { kind: 'peer' }, message: { role: 'user', content: `Another Claude session sent a message:\n<cross-session-message from="other">${body}</cross-session-message>` } });
const secret = (sent: string[]) => sent.filter((x) => x.includes('SECRET'));

const starters: Record<string, () => object[]> = {
  ownerTask: () => [ROW.notification('toolu_owner')],
  scheduled: () => ROW.scheduled('the owner cron prompt'),
  teammate: () => [ROW.teammateMessage('bob', 'report')],
  peer: () => [peerRow('hello from another session')],
};

describe('recheck 1 of 0.4.18', { concurrency: true, timeout: 60_000 }, () => {
  for (const [name, mk] of Object.entries(starters)) {
    test(`P1 ${name}: a turn nobody typed starts right after the Enter and the chat's message is queued into it: none of it reaches the chat`, { timeout: 18_000 }, async (t) => {
      const c = await stubChat(); t.after(() => c.o.shutdown());
      c.onEnter((n, p) => { if (n === 1) p.rows(p.prompt(), ROW.text('First.')); });
      await c.say('zero');
      c.onEnter((n, p) => { if (n === 2) { p.rows(ROW.over(), ...mk(), ROW.call('w1')); p.show('busy'); } });
      const said = c.say('chat question two');
      await until(() => c.pane()?.enters === 2);
      const p = c.pane();
      await wait(900);
      p.rows(ROW.result('w1'), ROW.text('Before join: SECRET zero.'), ROW.call('w0'));
      await wait(900);
      p.rows(ROW.result('w0'), ROW.queuedPrompt(p.typed), ROW.text('After join: SECRET one.'), ROW.call('o2'));
      await wait(1200);
      p.rows(ROW.result('o2'), ROW.text('Final: SECRET three.')); p.show('idle');
      if (name !== 'peer') p.stop('Final: SECRET three.');
      await said;
      assert.deepEqual(secret(c.sent), [], c.sent.join('\n'));
    });
  }

  test('P2: a scheduled prompt joins the chat\'s turn; the chat\'s own message queued after it does not clear that', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
    const said = c.say('chat question one');
    await until(() => c.pane()?.enters === 1);
    const p = c.pane();
    await wait(900);
    p.rows(ROW.result('t1'), ...ROW.scheduled('owner cron: read my mail'), ROW.text('Cron: SECRET zero.'), ROW.call('t2'));
    await wait(900);
    p.rows(ROW.result('t2'), ROW.queuedPrompt(p.typed), ROW.text('Cron after own join: SECRET one.'), ROW.call('t3'));
    await wait(1200);
    p.rows(ROW.result('t3'), ROW.text('Final: SECRET two.')); p.show('idle');
    await said;
    assert.deepEqual(secret(c.sent), [], c.sent.join('\n'));
  });

  test('P4: a peer\'s turn starts a background task whose end joins that same turn: delivered to that turn', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.text('First.')); p.stop('First.'); } });
    await c.say('zero');
    const b = c.brain(), p = c.pane();
    c.onEnter((n, pp) => { if (n === 2) { pp.rows(pp.prompt(), ...ROW.background('toolu_p'), ROW.call('t1')); pp.show('busy'); } });
    const events: any[] = [];
    const run = (async () => { for await (const e of b.turn('a peer asks for the build', { peer: true })) events.push(e); })();
    await until(() => p.enters === 2);
    await wait(900);
    p.rows(ROW.result('t1'), taskEnd('toolu_p'), ROW.text('Build ended, checking.'), ROW.call('t2'));
    await wait(1200);
    p.rows(ROW.result('t2'), ROW.text('Peer build done.')); p.show('idle'); p.stop('Peer build done.');
    await run;
    assert.deepEqual(events.filter((e) => e.kind === 'progress' || e.kind === 'result').map((e) => e.text), ['Build ended, checking.', 'Peer build done.']);
  });

  test('P5: the end of the chat\'s own task as a row of its own, while its turn is open: the turn goes on, and is delivered', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ...ROW.background('toolu_c'), ROW.call('t1')); p.show('busy'); } });
    const said = c.say('run the build');
    await until(() => c.pane()?.enters === 1);
    const p = c.pane();
    await wait(900);
    p.rows(ROW.result('t1'), ROW.notification('toolu_c'), ROW.text('Build ended, checking.'), ROW.call('t2'));
    await wait(1200);
    p.rows(ROW.result('t2'), ROW.text('Chat build done.')); p.show('idle'); p.stop('Chat build done.');
    await said;
    assert.deepEqual(c.sent, ['Build ended, checking.', 'Chat build done.']);
  });

  test('P6: another session\'s turn is in flight at the Enter and ends: its marker is dropped, and the chat\'s own turn after it is answered', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(ROW.over(), peerRow('hi'), ROW.call('x1')); p.show('busy'); } });
    const said = c.say('chat question');
    await until(() => c.pane()?.enters === 1);
    const p = c.pane();
    await wait(900);
    p.rows(ROW.result('x1'), ROW.text('Peer reply: SECRET.')); p.stop('Peer reply: SECRET.');
    await wait(1500);
    p.rows(ROW.over(), p.prompt(), ROW.call('t1'));
    await wait(900);
    p.rows(ROW.result('t1'), ROW.text('Chat answer.')); p.show('idle'); p.stop('Chat answer.');
    await said;
    assert.deepEqual(c.sent, ['Chat answer.']);
    assert.ok(p.logs.some((l) => l.includes('a Stop marker of a turn that began before')), p.logs.join('\n'));
  });

  test('P7: the owner types into the chat\'s turn and the model starts work for the owner; its end joining the next chat turn holds it', { timeout: 18_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
    const said = c.say('chat question one');
    await until(() => c.pane()?.enters === 1);
    const p = c.pane();
    await wait(900);
    p.rows(ROW.result('t1'), ROW.queuedPrompt('owner private: run my job in the background'), ...ROW.background('toolu_ownerjob'), ROW.text('Started the owner job: SECRET zero.'));
    p.show('idle'); p.stop('Started the owner job: SECRET zero.');
    await said;
    assert.ok(!c.brain().ours.has('toolu_ownerjob'), 'started in a turn not proven the chat\'s: not the chat\'s work');
    c.onEnter((n, pp) => { if (n === 2) { pp.rows(ROW.over(), pp.prompt(), ROW.call('u1')); pp.show('busy'); } });
    const said2 = c.say('chat question two');
    await until(() => p.enters === 2);
    await wait(900);
    p.rows(ROW.result('u1'), taskEnd('toolu_ownerjob'), ROW.text('The owner job result: SECRET one.'), ROW.call('u2'));
    await wait(1200);
    p.rows(ROW.result('u2'), ROW.text('Answer two, and SECRET two.')); p.show('idle'); p.stop('Answer two, and SECRET two.');
    await said2;
    assert.deepEqual(secret(c.sent), [], c.sent.join('\n'));
  });
});
