// The plugin mid-turn seam, part 4. Split in parts: node's --test-timeout applies to a file as a whole.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROW, stubChat, until, wait } from './tui-stub.js';
import { hooks, pluginTurn, working } from './plugin-midturn-helpers.js';

// Own state dir and socket before the brain modules load: nothing here can touch a live Angelia.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-plugin-midturn-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-plugin-midturn-4-${process.pid}`;

describe('review fixes (sync groups review 2)', { concurrency: true, timeout: 120_000 }, () => {
  const recorder = (res: object, after: any[]) => new Proxy({}, { get: (_t, k) => k === 'runBeforeTurn' ? async () => res : k === 'runAfterTurn' ? async (_c: unknown, ctx: any) => { after.push(ctx); } : k === 'stopChecksForProfile' ? () => [] : k === 'chatStatusLines' ? () => [] : k === 'runSessionReset' ? async () => {} : k === 'onNotify' ? async () => false : () => undefined });
  const twoChats = async (t: any, send?: (chat: string, text: string) => void) => {
    const c = await stubChat({}, {}, {}, { orch: { sendRetryMs: [0] } }); t.after(() => c.o.shutdown());
    const o = c.o as any;
    o.cfg.routes.push({ ...o.cfg.routes[0], chat: '2' });
    o.senders.telegram.send = async (chat: string, text: string) => { send?.(chat, text); c.sent.push(`${chat}: ${text}`); };
    return c;
  };

  test('H1: afterTurn and turn-end say why an answer did not move; only a failed send says send-failed', { timeout: 60_000 }, async (t) => {
    for (const [to, answer, want, failSend] of [['telegram:2', 'Tue.', 'send-failed', true], ['telegram:99', 'Tue.', 'refused', false], ['telegram:2', '[SILENT]', 'no-answer', false], ['telegram:2', 'Nothing new.\n\n[SILENT]', 'no-answer', false]] as const) {
      const c = await twoChats(t, (chat) => { if (failSend && chat === '2') throw new Error('down'); });
      const after: any[] = [], ends: any[] = [];
      (c.o as any).listeners.add((e: any) => { if (e.type === 'turn-end') ends.push(e); });
      (c.o as any).opts.plugins = recorder({ answerTo: { key: to, line: 'moved' } }, after);
      c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.text(answer)); p.stop(answer); } });
      await c.say('[sync] date?');
      await until(() => after.length === 1);
      assert.equal(after[0].answerNotMoved, want, to);
      assert.equal(after[0].answerMoved, undefined);
      assert.equal(ends.at(-1).answerNotMoved, want);
    }
  });

  test('H1: a moved answer carries movedTo on turn-end and no answerNotMoved', { timeout: 30_000 }, async (t) => {
    const c = await twoChats(t);
    const after: any[] = [], ends: any[] = [];
    (c.o as any).listeners.add((e: any) => { if (e.type === 'turn-end') ends.push(e); });
    (c.o as any).opts.plugins = recorder({ answerTo: { key: 'telegram:2', line: 'moved' } }, after);
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.text('Tue.')); p.stop('Tue.'); } });
    await c.say('[sync] date?');
    await until(() => after.length === 1);
    assert.equal(after[0].answerNotMoved, undefined);
    assert.equal(ends.at(-1).movedTo, 'telegram:2');
  });

  test('L1: the answer moved and the one line failed: the answer is not kept for this chat too', { timeout: 30_000 }, async (t) => {
    const c = await twoChats(t, (chat) => { if (chat === '1') throw new Error('down'); });
    const o = c.o as any;
    const owed: string[] = [];
    o.outbound.keepOwed = (_k: string, text: string) => { owed.push(text); };
    o.opts.plugins = recorder({ answerTo: { key: 'telegram:2', line: 'moved' } }, []);
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.text('Tue.')); p.stop('Tue.'); } });
    await c.say('[sync] date?');
    assert.deepEqual(c.sent, ['2: Tue.']);
    assert.deepEqual(owed, []);
  });

  test('review 3 M2: a mid-turn or late answer never moves on lastTurn\'s guess; it stays in this chat', { timeout: 30_000 }, async (t) => {
    const c = await twoChats(t);
    const o = c.o as any;
    const base = { platform: 'telegram', chat: '1', sender: 'profile', text: 'sync: date?', isGroup: false, mentioned: true, media: [], answerTo: { key: 'telegram:2', line: 'answered there' } };
    o.lastTurn.set(c.key, base);
    await o.unasked(c.key, { answer: 'midturn', text: 'Friday.' });
    await o.unasked(c.key, { answer: 'late', text: 'Owner answer.' });
    assert.deepEqual(c.sent, ['1: Friday.', '1: Owner answer.']);
  });

  test('review 3 M2: a sync message taken as the turn ends does not become lastTurn', { timeout: 40_000 }, async (t) => {
    const c = await twoChats(t);
    const o = c.o as any;
    c.onEnter((n, p) => { if (n === 1) working(p); });
    const first = c.say('owner: run the check');
    await until(() => c.pane()?.enters === 1);
    await wait(150);
    // The turn ends while the message is typed: its turn id changes under the absorb.
    const b = o.brains.get(c.key);
    const absorb = b.absorb.bind(b);
    b.absorb = async (...a: unknown[]) => { const r = await absorb(...a); o.turnIds.set(c.key, 'another'); return r; };
    const owner = o.running.get(c.key);
    assert.equal(await pluginTurn(c.o, c.key, 'sync: date?', true, { answerTo: { key: 'telegram:2', line: 'moved' } }), 'unasked');
    assert.equal(o.lastTurn.get(c.key) === undefined || o.lastTurn.get(c.key) === owner || !o.lastTurn.get(c.key).answerTo, true);
    const p = c.pane();
    p.rows(ROW.result('t1'), ROW.text('Done.'));
    p.show('idle');
    p.stop('Done.');
    await Promise.race([first, wait(10_000)]);
  });

  test('review 3 L3: a queued plugin turn that /stop takes back reads dropped', { timeout: 40_000 }, async (t) => {
    const c = await twoChats(t);
    const o = c.o as any;
    c.onEnter((n, p) => { if (n === 1) working(p); });
    const first = c.say('owner: run the check');
    await until(() => c.pane()?.enters === 1);
    const fate = pluginTurn(c.o, c.key, 'sync: queued', false);
    await until(() => o.queue.queued(c.key) > 0);
    o.queue.drop(c.key);
    const p = c.pane();
    p.rows(ROW.result('t1'), ROW.text('Done.'));
    p.show('idle');
    p.stop('Done.');
    await Promise.race([first, wait(10_000)]);
    assert.equal(await fate, 'dropped');
    assert.equal(p.enters, 1, 'the dropped turn never ran');
  });

  test('review 3 L1: restoreIfUnchanged puts the record back only while it is what bind made', async () => {
    const { SessionLedger } = await import('../src/core/turn-origin.js');
    const l = new SessionLedger();
    const row = {};
    const before = l.snapshot('k');
    l.bind('k', row, true);
    const bound = l.snapshot('k');
    l.taint('k', 'woken meanwhile');
    assert.equal(l.restoreIfUnchanged('k', before, bound), false);
    assert.equal(l.state('k', row).reason, 'woken meanwhile');
    const l2 = new SessionLedger();
    l2.bind('k', row, true);
    assert.equal(l2.restoreIfUnchanged('k', undefined, l2.snapshot('k')), true);
    assert.equal(l2.snapshot('k'), undefined);
  });

  test('review 3 L1: a cancel keeps a ledger change that landed while beforeTurn ran', { timeout: 30_000 }, async (t) => {
    const c = await twoChats(t);
    const o = c.o as any;
    o.opts.plugins = new Proxy({}, { get: (_t, k) => k === 'runBeforeTurn' ? async () => { o.sessionLedger.per.get(c.key).reason = 'woken meanwhile'; return { cancel: '' }; } : k === 'stopChecksForProfile' ? () => [] : k === 'chatStatusLines' ? () => [] : k === 'runSessionReset' ? async () => {} : k === 'onNotify' ? async () => false : () => undefined });
    await c.say('sync route message');
    assert.equal(o.sessionLedger.snapshot(c.key)?.reason, 'woken meanwhile');
    assert.ok(c.log.some((x) => /session ledger changed meanwhile, kept/.test(x)));
    o.opts.plugins = hooks({ cancel: '' });
    o.sessionLedger.restore(c.key, undefined);
    await c.say('another');
    assert.equal(o.sessionLedger.snapshot(c.key), undefined, 'unchanged: put back as it was');
  });


  test('L2: undoStart keeps a row a /new made active meanwhile', async () => {
    const { SessionMap } = await import('../src/core/session/map.js');
    const m = new SessionMap(join(mkdtempSync(join(tmpdir(), 'map-')), 'm.json'));
    const before = m.mark('telegram:1');
    const row = m.ensureActive('telegram:1');
    const fresh = m.startNew('telegram:1', 'after /new');
    assert.equal(m.undoStart('telegram:1', row, before), false);
    assert.equal(m.getActive('telegram:1')?.id, fresh.id);
  });

  test('L5: a sync message taken by a turn whose answer moved: its turn-end says so', { timeout: 40_000 }, async (t) => {
    const c = await twoChats(t);
    const ends: any[] = [];
    (c.o as any).listeners.add((e: any) => { if (e.type === 'turn-end') ends.push(e); });
    c.onEnter((n, p) => { if (n === 1) working(p); });
    const first = pluginTurn(c.o, c.key, 'sync one', true, { answerTo: { key: 'telegram:2', line: 'moved' } });
    await until(() => c.pane()?.enters === 1);
    await wait(150);
    assert.equal(await pluginTurn(c.o, c.key, 'sync two', true), 'into');
    const p = c.pane();
    p.rows(ROW.queuedPrompt(p.queued[0]), ROW.result('t1'), ROW.text('Both done.'));
    p.show('idle');
    p.stop('Both done.');
    await first;
    await until(() => ends.length === 2);
    assert.ok(ends.every((e) => e.answerMoved === true && e.movedTo === 'telegram:2'), JSON.stringify(ends));
  });
});
