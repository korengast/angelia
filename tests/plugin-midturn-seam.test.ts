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
const pluginTurn = (o: any, key: string, text: string, midturn: boolean): Promise<void> =>
  o.injectTurn(key, text, false, undefined, 'plugin', undefined, undefined, [], false, false, undefined, undefined, midturn);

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
