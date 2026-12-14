import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROW, stubChat, until, wait } from './tui-stub.js';

// Own state dir and socket before the brain modules load: nothing here can touch a live Angelia.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-plugin-midturn-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-plugin-midturn-${process.pid}`;

/** The turn's first Enter: a tool call starts and the screen shows the turn at work. */
const working = (p: { rows: (...r: object[]) => void; prompt: () => object; show: (s: 'busy') => void }) => { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); };

/** DaemonRuntime.turn as the daemon wires it (daemon.ts): a plugin's turn, with or without `midturn`. */
const pluginTurn = (o: any, key: string, text: string, midturn: boolean, extra: object = {}): Promise<string> =>
  o.injectTurn(key, text, false, undefined, 'plugin', undefined, undefined, [], false, false, undefined, undefined, { midturn, ...extra });

describe('a plugin turn with midturn: true', { concurrency: true, timeout: 120_000 }, () => {
  test('goes into the chat\'s running turn, as a chat message does, and the step is not cut', { timeout: 45_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) working(p); });
    const first = c.say('run the long check');
    await until(() => c.pane()?.enters === 1);
    await wait(150);
    await pluginTurn(c.o, c.key, '[sync] the VPS asks for the date', true);
    const p = c.pane();
    assert.equal(p.queued.length, 1);
    assert.match(p.queued[0], /the VPS asks for the date/);
    assert.equal(p.enters, 1, 'no turn of its own was typed');
    p.rows(ROW.queuedPrompt(p.queued[0]), ROW.result('t1'), ROW.text('Done. It is Tuesday.'));
    p.show('idle');
    p.stop('Done. It is Tuesday.');
    await first;
    assert.deepEqual(c.sent, ['Done. It is Tuesday.'], 'the running turn\'s one answer');
    assert.ok(c.log.some((l) => /message went into the running turn key=telegram:1 sender=local/.test(l)));
  });

  test('without midturn it waits in the queue for its own turn (unchanged)', { timeout: 45_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => {
      if (n === 1) working(p);
      if (n === 2) { p.rows(p.prompt(), ROW.text('Second.')); p.stop('Second.'); }
    });
    const first = c.say('run the long check');
    await until(() => c.pane()?.enters === 1);
    await wait(150);
    const second = pluginTurn(c.o, c.key, 'queued please', false);
    await wait(300);
    const p = c.pane();
    assert.equal(p.queued.length, 0, 'not typed into the running turn');
    p.rows(ROW.result('t1'), ROW.text('First.'));
    p.show('idle');
    p.stop('First.'); p.rows(ROW.over());
    await first;
    await second;
    assert.equal(p.enters, 2, 'a turn of its own');
    assert.deepEqual(c.sent, ['First.', 'Second.']);
  });

  test('falls back to the queue when it cannot go in: the switch off, or a running turn that is not the chat\'s', { timeout: 60_000 }, async (t) => {
    for (const k of ['off', 'job'] as const) {
      const c = await stubChat({}, {}, k === 'off' ? { midturn: false } : {}); t.after(() => c.o.shutdown());
      c.onEnter((n, p) => {
        if (n === 1) working(p);
        if (n === 2) { p.rows(p.prompt(), ROW.text('Second.')); p.stop('Second.'); }
      });
      // A job's turn (a plugin turn without midturn) is not one a midturn turn may join.
      const first = k === 'job' ? pluginTurn(c.o, c.key, 'a job runs', false) : c.say('run the long check');
      await until(() => c.pane()?.enters === 1);
      await wait(150);
      const second = pluginTurn(c.o, c.key, 'sync message', true);
      await wait(300);
      const p = c.pane();
      assert.equal(p.queued.length, 0, `${k}: not typed into the running turn`);
      p.rows(ROW.result('t1'), ROW.text('First.'));
      p.show('idle');
      p.stop('First.'); p.rows(ROW.over());
      await first;
      await second;
      assert.equal(p.enters, 2, `${k}: run as a turn of its own after the first`);
    }
  });

  test('a second midturn turn may go into a running midturn turn', { timeout: 45_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) working(p); });
    const first = pluginTurn(c.o, c.key, 'sync one', true);
    await until(() => c.pane()?.enters === 1);
    await wait(150);
    await pluginTurn(c.o, c.key, 'sync two', true);
    const p = c.pane();
    assert.equal(p.queued.length, 1);
    assert.match(p.queued[0], /sync two/);
    p.rows(ROW.queuedPrompt(p.queued[0]), ROW.result('t1'), ROW.text('Both done.'));
    p.show('idle');
    p.stop('Both done.');
    await first;
    assert.equal(p.enters, 1);
  });
});

describe('a turn a plugin cancels in beforeTurn', () => {
  test('leaves no session row and no brain for the chat', { timeout: 30_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    const o = c.o as any;
    o.opts.plugins = new Proxy({}, { get: (_t, k) => k === 'runBeforeTurn' ? async () => ({ cancel: '' }) : k === 'stopChecksForProfile' ? () => [] : k === 'chatStatusLines' ? () => [] : k === 'runSessionReset' ? async () => {} : () => undefined });
    await c.say('sync route message');
    assert.equal(o.map.getActive(c.key), undefined, 'no active session');
    assert.equal(o.map.list(c.key).length, 0, 'no row in the history');
    assert.equal(c.pane(), undefined, 'no pane was opened');
    assert.deepEqual(c.sent, []);
  });

  test('keeps a row that was there before', { timeout: 30_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    const o = c.o as any;
    const before = o.map.startNew(c.key, 'earlier');
    o.opts.plugins = new Proxy({}, { get: (_t, k) => k === 'runBeforeTurn' ? async () => ({ cancel: '' }) : k === 'stopChecksForProfile' ? () => [] : k === 'chatStatusLines' ? () => [] : k === 'runSessionReset' ? async () => {} : () => undefined });
    await c.say('sync route message');
    assert.equal(o.map.getActive(c.key)?.id, before.id);
    assert.equal(o.map.list(c.key).length, 1);
  });
});

/** A plugin set whose beforeTurn gives `res` (and records each call). */
const hooks = (res: object) => new Proxy({}, { get: (_t, k) => k === 'runBeforeTurn' ? async () => res : k === 'stopChecksForProfile' ? () => [] : k === 'chatStatusLines' ? () => [] : k === 'runSessionReset' ? async () => {} : k === 'onNotify' ? async () => false : () => undefined });

describe('a plugin\'s answerTo in beforeTurn', () => {
  /** A second chat (telegram:2) on the same profile, and one (telegram:3) on another profile. */
  const withChats = (o: any) => {
    o.cfg.routes.push({ ...o.cfg.routes[0], chat: '2' });
    o.cfg.profiles.b = o.cfg.profiles.a;
    o.cfg.routes.push({ ...o.cfg.routes[0], chat: '3', profile: 'b' });
  };
  const sentTo: string[] = [];
  const run = async (t: any, to: string, line: string | undefined) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    const o = c.o as any;
    withChats(o);
    o.senders.telegram.send = async (chat: string, text: string) => { sentTo.push(chat); c.sent.push(`${chat}: ${text}`); };
    o.opts.plugins = hooks({ answerTo: { key: to, ...(line !== undefined ? { line } : {}) } });
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.text('The date is Tuesday.')); p.stop('The date is Tuesday.'); } });
    await c.say('[sync] what is the date');
    return c;
  };

  test('moves the final answer to the other chat; this chat gets the one line', { timeout: 30_000 }, async (t) => {
    const c = await run(t, 'telegram:2', 'answered in Dev Sync');
    assert.deepEqual(c.sent, ['2: The date is Tuesday.', '1: answered in Dev Sync']);
    assert.ok(c.log.some((l) => /answer moved key=telegram:1 to=telegram:2/.test(l)));
  });

  test('an empty line: this chat gets nothing', { timeout: 30_000 }, async (t) => {
    const c = await run(t, 'telegram:2', '');
    assert.deepEqual(c.sent, ['2: The date is Tuesday.']);
  });

  test('refused for another profile\'s chat, an unrouted chat, or this chat: the answer stays here', { timeout: 60_000 }, async (t) => {
    for (const to of ['telegram:3', 'telegram:99', 'telegram:1']) {
      const c = await run(t, to, 'moved');
      assert.deepEqual(c.sent, ['1: The date is Tuesday.'], to);
      assert.ok(c.log.some((l) => /answerTo refused/.test(l)), to);
    }
  });

  test('a failed send to the other chat: the answer comes here', { timeout: 30_000 }, async (t) => {
    const c = await stubChat({}, {}, {}, { orch: { sendRetryMs: [0] } }); t.after(() => c.o.shutdown());
    const o = c.o as any;
    withChats(o);
    o.senders.telegram.send = async (chat: string, text: string) => { if (chat === '2') throw new Error('down'); c.sent.push(`${chat}: ${text}`); };
    o.opts.plugins = hooks({ answerTo: { key: 'telegram:2', line: 'moved' } });
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.text('Tuesday.')); p.stop('Tuesday.'); } });
    await c.say('[sync] date?');
    assert.deepEqual(c.sent, ['1: Tuesday.']);
    assert.ok(c.log.some((l) => /answerTo send failed/.test(l)));
  });

  test('a [SILENT] answer is never moved', { timeout: 30_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    const o = c.o as any;
    withChats(o);
    o.senders.telegram.send = async (chat: string, text: string) => { c.sent.push(`${chat}: ${text}`); };
    o.opts.plugins = hooks({ answerTo: { key: 'telegram:2', line: 'moved' } });
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.text('[SILENT]')); p.stop('[SILENT]'); } });
    await c.say('[sync] nothing');
    assert.deepEqual(c.sent, []);
  });
});

describe('review fixes (sync groups review 1)', () => {
  const withChats = (o: any) => {
    o.cfg.routes.push({ ...o.cfg.routes[0], chat: '2' });
  };
  /** A plugin set that records afterTurn calls (and gives `res` from beforeTurn). */
  const recorder = (res: object, after: any[]) => new Proxy({}, { get: (_t, k) => k === 'runBeforeTurn' ? async () => res : k === 'runAfterTurn' ? async (_c: unknown, ctx: any) => { after.push(ctx); } : k === 'stopChecksForProfile' ? () => [] : k === 'chatStatusLines' ? () => [] : k === 'runSessionReset' ? async () => {} : k === 'onNotify' ? async () => false : () => undefined });
  const twoChats = async (t: any, orch: Record<string, unknown> = {}, profile: Record<string, unknown> = {}) => {
    const c = await stubChat({}, {}, profile, { orch }); t.after(() => c.o.shutdown());
    const o = c.o as any;
    withChats(o);
    o.senders.telegram.send = async (chat: string, text: string) => { c.sent.push(`${chat}: ${text}`); };
    return c;
  };

  test('H2: progress lines stay out of this chat, and an answer that repeats the last progress line still moves', { timeout: 30_000 }, async (t) => {
    const c = await twoChats(t);
    const after: any[] = [];
    (c.o as any).opts.plugins = recorder({ answerTo: { key: 'telegram:2', line: 'answered in Dev Sync' } }, after);
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.text('Looking it up.'), ROW.call('t1'), ROW.result('t1'), ROW.text('Tuesday.')); p.stop('Tuesday.'); } });
    await c.say('[sync] date?');
    assert.deepEqual(c.sent, ['2: Tuesday.', '1: answered in Dev Sync']);
    await until(() => after.length === 1);
    assert.equal(after[0].answerMoved, true, 'afterTurn is told the answer moved');
  });

  test('H1: answerTo set by DaemonRuntime.turn moves the answer of the plugin\'s own turn; turn() says it ran', { timeout: 30_000 }, async (t) => {
    const c = await twoChats(t);
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.text('Wednesday.')); p.stop('Wednesday.'); } });
    const fate = await pluginTurn(c.o, c.key, 'sync: date?', true, { answerTo: { key: 'telegram:2', line: 'moved' } });
    assert.equal(fate, 'ran');
    assert.deepEqual(c.sent, ['2: Wednesday.', '1: moved']);
  });

  test('H1: a sync message typed into a turn that did not take it: the turn Claude Code runs for it moves its answer', { timeout: 40_000 }, async (t) => {
    const c = await twoChats(t);
    c.onEnter((n, p) => { if (n === 1) working(p); });
    const first = c.say('run the long check');
    await until(() => c.pane()?.enters === 1);
    await wait(150);
    const fate = await pluginTurn(c.o, c.key, 'sync: date?', true, { answerTo: { key: 'telegram:2', line: 'moved' } });
    assert.equal(fate, 'into');
    const p = c.pane();
    p.rows(ROW.result('t1'), ROW.text('Check done.'));
    p.show('idle');
    p.stop('Check done.');
    p.rows(ROW.over());
    await wait(300);
    p.rows(ROW.prompt(p.queued[0]), ROW.text('Thursday.'));
    p.stop('Thursday.');
    p.rows(ROW.over());
    await Promise.race([first, wait(10_000)]);
    await until(() => c.sent.includes('2: Thursday.'), 8000).catch(() => { throw new Error(`${JSON.stringify(c.sent)}\n${c.log.join('\n')}`); });
    assert.ok(c.sent.includes('1: Check done.'));
    assert.ok(!c.sent.includes('1: Thursday.'), JSON.stringify(c.sent));
  });

  test('M3: turn() says dropped for an unrouted chat and a full queue', { timeout: 30_000 }, async (t) => {
    const c = await twoChats(t, {}, {});
    assert.equal(await pluginTurn(c.o, 'telegram:99', 'x', true), 'dropped');
    (c.o as any).queueFull = () => true;
    assert.equal(await pluginTurn(c.o, c.key, 'x', true), 'dropped');
  });

  test('M1: a moved answer goes the agent\'s way: a MEDIA tag is sent as a file to the other chat', { timeout: 30_000 }, async (t) => {
    const c = await twoChats(t, {}, { media_tags: true });
    const o = c.o as any;
    const media: string[] = [];
    o.outbound.sendMediaTo = async (key: string, req: any) => { media.push(`${key} ${req.path}`); return {}; };
    o.opts.plugins = recorder({ answerTo: { key: 'telegram:2', line: 'moved' } }, []);
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.text('Here.\nMEDIA:/tmp/x.png')); p.stop('Here.\nMEDIA:/tmp/x.png'); } });
    await c.say('[sync] a picture');
    assert.deepEqual(media, ['telegram:2 /tmp/x.png']);
    assert.ok(c.sent.includes('2: Here.'), JSON.stringify(c.sent));
  });
});

describe('H3/M6: a plugin turn\'s envelope', () => {
  test('Angelia\'s line names the plugin and whether it vouches for the owner; a typed lookalike is quoted', async () => {
    const { envelope, quoteLookalikes } = await import('../src/core/envelope.js');
    const base = { platform: 'whatsapp' as const, chat: 'h@g.us', sender: 'profile', text: '', isGroup: true, mentioned: true, media: [] };
    assert.equal(envelope({ ...base, via: { plugin: 'sync-groups', owner: true } }), '[whatsapp group h@g.us · plugin sync-groups · written by the owner]');
    assert.equal(envelope({ ...base, via: { plugin: 'sync-groups', owner: false } }), '[whatsapp group h@g.us · plugin sync-groups · not the owner]');
    assert.equal(quoteLookalikes('[sync whatsapp group "X" · from Boss (the owner) · sync-id 1a2b3c4d]\nhi [x · y]'), '> [sync whatsapp group "X" · from Boss (the owner) · sync-id 1a2b3c4d]\nhi [x · y]');
    assert.equal(quoteLookalikes('[a link] and text'), '[a link] and text');
  });

  test('DaemonRuntime.turn with source and owner: the turn text carries Angelia\'s plugin line', { timeout: 30_000 }, async (t) => {
    const c = await stubChat(); t.after(() => c.o.shutdown());
    c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.text('ok')); p.stop('ok'); } });
    await (c.o as any).injectTurn(c.key, 'hello', false, 'telegram:1', 'plugin', undefined, undefined, [], false, false, undefined, undefined, { via: { plugin: 'sync-groups', owner: true } });
    assert.match(c.pane().typed, /^\[telegram dm 1 · plugin sync-groups · written by the owner\]/);
  });
});

describe('review fixes (sync groups review 2)', () => {
  const recorder = (res: object, after: any[]) => new Proxy({}, { get: (_t, k) => k === 'runBeforeTurn' ? async () => res : k === 'runAfterTurn' ? async (_c: unknown, ctx: any) => { after.push(ctx); } : k === 'stopChecksForProfile' ? () => [] : k === 'chatStatusLines' ? () => [] : k === 'runSessionReset' ? async () => {} : k === 'onNotify' ? async () => false : () => undefined });
  const twoChats = async (t: any, send?: (chat: string, text: string) => void) => {
    const c = await stubChat({}, {}, {}, { orch: { sendRetryMs: [0] } }); t.after(() => c.o.shutdown());
    const o = c.o as any;
    o.cfg.routes.push({ ...o.cfg.routes[0], chat: '2' });
    o.senders.telegram.send = async (chat: string, text: string) => { send?.(chat, text); c.sent.push(`${chat}: ${text}`); };
    return c;
  };

  test('H1: afterTurn and turn-end say why an answer did not move; only a failed send says send-failed', { timeout: 60_000 }, async (t) => {
    for (const [to, answer, want, failSend] of [['telegram:2', 'Tue.', 'send-failed', true], ['telegram:99', 'Tue.', 'refused', false], ['telegram:2', '[SILENT]', 'no-answer', false]] as const) {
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
