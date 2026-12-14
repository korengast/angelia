// The plugin mid-turn seam, part 2. Split in parts: node's --test-timeout applies to a file as a whole.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROW, stubChat } from './tui-stub.js';
import { hooks } from './plugin-midturn-helpers.js';

// Own state dir and socket before the brain modules load: nothing here can touch a live Angelia.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-plugin-midturn-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-plugin-midturn-2-${process.pid}`;

describe('a plugin\'s answerTo in beforeTurn', { concurrency: true, timeout: 120_000 }, () => {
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
