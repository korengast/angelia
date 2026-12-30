/** A turn that fails while the platform is down too: the agent's held-back words are kept for the chat, Angelia's
 *  own lines are dropped with a log line, and nothing thrown costs a message typed into the turn. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { apiErrorReason } from '../src/brain/api-error.js';
import { TMUX_STALLED } from '../src/core/deliver/text.js';
import type { BrainEvent, Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const KEY = 'telegram:1';
const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });
type T = any;
const LATE = /^An answer that could not be delivered earlier:/;

function rig(t: TestContext, turns: (n: number, text: string, b: T) => BrainEvent[], opts: T = {}) {
  const cfg = Config.parse({ profiles: { a: { cwd: here, ...opts.profile } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [], logs: string[] = [], typed: string[] = [];
  const net = { down: false, typing: false, after: Infinity };
  const o = new Orchestrator(cfg, { telegram: {
    send: async (_c: string, text: string) => { if (net.down && net.after-- <= 0) throw new Error('network is down'); sent.push(text); },
    typing: async () => { if (net.typing) throw new Error('network is down'); },
  } } as T, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-down-')), bins: { 'claude-code': join(here, 'fake-claude.mjs') }, log: (l: string) => logs.push(l), sendRetryMs: [], apiRetryMs: [20] } as T);
  t.after(() => o.shutdown());
  const inner = o as T;
  let n = 0;
  inner.pool.h.makeBrain = () => {
    const b: T = {
      profile: cfg.profiles.a, alive: true, lastUsedAt: Date.now(), pendingPermissionCount: 0,
      start: () => {}, on: () => b, kill: () => {}, hasPendingPermission: () => false, answerPermission: () => true, stop: async () => { b.alive = false; },
      async *turn(text: string): AsyncGenerator<BrainEvent> { typed.push(text); for (const e of turns(++n, text, b)) yield e; },
    };
    return b;
  };
  /** Progress lines find no room from now on, as in a full bucket: the turn's end gets them back. */
  const hold = () => { inner.outbound.rateFor('telegram').acquireLow = async (over: () => boolean) => { while (!over()) await new Promise((f) => setTimeout(f, 2)); return false; }; };
  return { o, inner, hold, sent, logs, typed, net, say: (text: string) => o.handle(dm(text)) };
}
const fail = (reason: string, more: T = {}): BrainEvent => ({ kind: 'result', text: '', isError: true, reason, ...more });
const ok = (text: string): BrainEvent => ({ kind: 'result', text, isError: false });
const said = (text: string): BrainEvent => ({ kind: 'progress', text });

const ways: Record<string, BrainEvent[]> = {
  'the CLI ends': [fail('exit 1')],
  'the message was not delivered (keep)': [fail('the pane was busy', { keep: true })],
  'tmux stalled': [fail(TMUX_STALLED)],
  'an API error, tried again': [fail(apiErrorReason('API Error: 500 server'))],
  'a usage limit': [{ kind: 'result', text: 'You\'ve hit your limit · resets in 2 hours', isError: true }],
};
for (const [name, end] of Object.entries(ways)) test(`the agent's held-back words are kept: ${name}`, async (t) => {
  let r!: ReturnType<typeof rig>;
  r = rig(t, (n) => (n === 1 ? [ok('ready')] : n === 2 ? [said('first words'), said('second words'), ...end] : r.net.down ? end : [ok('all well')]));
  await r.say('hello');
  r.sent.length = 0;
  r.hold();
  r.net.down = true; r.net.after = 0;
  await r.say('do it');
  assert.deepEqual(r.sent, []);
  assert.equal(r.o.owedCount(), 1, r.logs.join('\n'));
  assert.ok(r.logs.some((l) => l.endsWith('deliver failed key=telegram:1 network is down')), r.logs.join('\n'));
  assert.ok(r.logs.some((l) => /a status line of Angelia: dropped, not kept for later/.test(l)), r.logs.join('\n'));
  r.net.down = false;
  await r.say('and now');
  const late = r.sent.filter((x) => LATE.test(x));
  assert.equal(late.length, 1, r.sent.join(' | '));
  assert.match(late[0], /first words\n\nsecond words$/, 'the agent\'s words alone, no line of Angelia\'s');
});

test('partly sent: only the unsent rest of the agent\'s words is kept', async (t) => {
  const long = `${'a'.repeat(3500)}\n\n${'b'.repeat(3500)}`;
  const r = rig(t, (n) => (n === 1 ? [ok('ready')] : n === 2 ? [said(long), fail('exit 1')] : [ok('all well')]));
  await r.say('hello');
  r.sent.length = 0; r.hold(); r.net.down = true; r.net.after = 1;
  await r.say('do it');
  assert.deepEqual(r.sent, ['a'.repeat(3500)]);
  r.net.down = false;
  await r.say('and now');
  const late = r.sent.filter((x) => LATE.test(x)).join('');
  assert.ok(late.includes('b'.repeat(3500)) && !late.includes('aaa'), 'the second part, and not the first again');
});

test('a turn stopped for its refusals keeps the words too', async (t) => {
  const asks = Array.from({ length: 60 }, (_, n): BrainEvent => ({ kind: 'permission', id: `id-${n}`, tool: 'Bash', preview: `try ${n}`, request: { tool: 'Bash', input: { command: `try ${n}` } } }));
  const r = rig(t, (n) => (n === 1 ? [said('my words'), ...asks, ok('never')] : [ok('all well')]), { profile: { permission_prompts: 'deny' } });
  r.hold(); r.net.down = true; r.net.after = 0;
  await r.say('do it');
  assert.equal(r.o.owedCount(), 1, r.logs.join('\n'));
  r.net.down = false;
  await r.say('and now');
  assert.match(r.sent.find((x) => LATE.test(x)) ?? '', /my words$/);
});

test('a failure line that cannot be sent throws nothing: a message typed into the turn runs again', async (t) => {
  let r!: ReturnType<typeof rig>;
  r = rig(t, (n) => {
    if (n !== 2) return [ok(`answer ${n}`)];
    // As intoTurn leaves it: the message went into the turn that now fails.
    r.inner.intoTurnTaken.set(KEY, [{ i: dm('typed into it'), turn: 't-2' }]);
    r.net.down = true; r.net.after = 0; r.net.typing = true;
    return [fail('exit 1')];
  });
  await r.say('hello');
  await assert.doesNotReject(r.say('do it'));
  r.net.down = false; r.net.typing = false;
  for (const end = Date.now() + 5000; r.typed.length < 3;) { assert.ok(Date.now() < end, r.logs.join('\n')); await new Promise((f) => setTimeout(f, 5)); }
  assert.match(r.typed[2], /typed into it/);
  assert.equal(r.inner.intoTurnTaken.has(KEY), false);
});

test('a platform that cannot show typing does not cost the chat its turn', async (t) => {
  const r = rig(t, () => [ok('an answer')]);
  r.net.typing = true;
  await r.say('hello');
  assert.deepEqual(r.sent, ['an answer']);
});
