/** /backend in one chat of a profile, while another chat of it runs or prepares a turn: that turn is never cut,
 *  and its chat moves to the new backend after it, as the reply says. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import type { BrainEvent, Inbound, SessionRow } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const dm = (chat: string, text: string): Inbound => ({ platform: 'telegram', chat, sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });
type T = any;

/** Stub CLIs: each turn answers `<backend> <text>` when the test lets it, and names the one that ran it. */
function rig(t: TestContext) {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [1, 2, 3].map((chat) => ({ platform: 'telegram', chat, profile: 'a' })), defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [], logs: string[] = [], turns: { key: string; backend: string; row: string; text: string }[] = [], resets: string[] = [];
  const gates = new Map<string, () => void>();
  let holdHook: string | undefined;
  const plugins = new Proxy({}, { get: (_t, k) => (k === 'runBeforeTurn' ? async (_c: T, x: T) => { if (holdHook === x.key) { holdHook = undefined; await new Promise<void>((r) => gates.set(`hook ${x.key}`, r)); } return {}; }
    : k === 'runSessionReset' ? async (_c: T, x: T) => { resets.push(`${x.key} ${x.reason}`); return []; }
    : k === 'customizeBrain' || k === 'runBeforeLaunch' ? async () => [] : k === 'then' ? undefined : () => undefined) });
  const o = new Orchestrator(cfg, { telegram: { send: async (c: string, text: string) => { sent.push(`${c}: ${text}`); } } } as T, {
    stateDir: mkdtempSync(join(tmpdir(), 'angelia-back-')), bins: { 'claude-code': FAKE, codex: FAKE }, log: (l: string) => logs.push(l), plugins,
    // As the daemon's: the profile's object is replaced in the live table.
    switchBackend: async (name: string, backend: string) => { cfg.profiles[name] = { ...cfg.profiles[name], backend } as T; return { removed: [], restored: [], notes: [] }; },
  } as T);
  t.after(() => o.shutdown());
  const inner = o as T;
  inner.pool.h.makeBrain = (key: string, _n: string, row: SessionRow) => {
    const profile = { ...cfg.profiles.a };
    let dead: (() => void) | undefined;
    const b: T = {
      profile, session: { id: row.id }, alive: true, lastUsedAt: Date.now(), pendingPermissionCount: 0,
      start: () => {}, on: () => b, kill: () => {}, hasPendingPermission: () => false, answerPermission: () => false,
      stop: async () => { b.alive = false; if (dead) { gates.delete(key); dead(); } },
      async *turn(text: string): AsyncGenerator<BrainEvent> {
        turns.push({ key, backend: profile.backend, row: row.id, text });
        if (/HOLD.*$/.test(text)) await new Promise<void>((r) => { gates.set(key, r); dead = r; });
        yield b.alive ? { kind: 'result', text: `${profile.backend} answers`, isError: false } : { kind: 'result', text: '', isError: true, reason: 'exit' };
      },
    };
    return b;
  };
  const until = async (what: string, ok: () => boolean) => { for (const end = Date.now() + 5000; !ok();) { assert.ok(Date.now() < end, `${what}: ${logs.join('\n')}`); await new Promise((r) => setTimeout(r, 5)); } };
  /** Holds the chat's next CLI start in its preparation. */
  const holdStart = (key: string) => { const was = inner.pool.h.prepareBrain; inner.pool.h.prepareBrain = async (k: string, ...a: T[]) => { if (k === key) { inner.pool.h.prepareBrain = was; await new Promise<void>((r) => gates.set(`start ${k}`, r)); } return was(k, ...a); }; };
  return { inner, holdStart, sent, logs, turns, resets, until, holdHook: (key: string) => { holdHook = key; },
    say: (chat: string, text: string) => o.handle(dm(chat, text)),
    go: (k: string) => { const g = gates.get(k); assert.ok(g, k); gates.delete(k); g(); }, held: (k: string) => gates.has(k),
    row: (chat: string) => inner.map.getActive(`telegram:${chat}`) as SessionRow };
}

test('a turn that runs in another chat goes on to its answer; that chat then moves, with a brief', async (t) => {
  const r = rig(t);
  await r.say('2', 'before'); await r.say('3', 'idle chat');
  const old = r.row('2').id, idle = r.inner.brains.get('telegram:3');
  const p = r.say('2', 'HOLD this');
  await r.until('the turn runs', () => r.held('telegram:2'));
  const waits = r.say('2', 'typed behind it');
  r.sent.length = 0;
  await r.say('1', '/backend codex');
  assert.match(r.sent[0], /2 other chats on this profile switch at their next message/);
  assert.equal(idle.alive, false, 'an idle chat\'s CLI goes at once');
  assert.equal(r.inner.brains.get('telegram:2').alive, true, 'the running one stays');
  r.go('telegram:2'); await p; await waits;
  assert.deepEqual(r.sent.slice(1), ['2: claude-code answers', '2: codex answers']);
  const [, second] = r.turns.filter((x) => x.key === 'telegram:2').slice(1);
  assert.equal(second.backend, 'codex');
  assert.notEqual(second.row, old, 'in a new session');
  assert.match(second.text, /moved from Claude Code to Codex/);
  assert.match(second.text, /HOLD this/, 'and the brief has the turn that was not cut');
  const row = (r.inner.map.file().chats['telegram:2'].history as SessionRow[]).find((x) => x.id === old)!;
  assert.deepEqual([row.backend, row.turns], ['claude-code', 2], 'the old session is recorded as the old backend\'s');
  // The brief is spent, and nothing is dropped a second time.
  const live = r.inner.brains.get('telegram:2');
  await r.say('2', 'more');
  assert.equal(r.inner.brains.get('telegram:2'), live);
  assert.doesNotMatch(r.turns.at(-1)!.text, /moved from/);
  await r.say('3', 'hello');
  assert.equal(r.turns.at(-1)!.backend, 'codex');
  assert.match(r.turns.at(-1)!.text, /moved from/);
});

test('a turn another chat still prepares is not lost, cold or warm', async (t) => {
  for (const warm of [false, true]) {
    const r = rig(t);
    if (warm) await r.say('2', 'before');
    r.sent.length = 0;
    r.holdHook('telegram:2');
    const p = r.say('2', 'question');
    await r.until('the hook waits', () => r.held('hook telegram:2'));
    await r.say('1', '/backend codex');
    r.go('hook telegram:2'); await p;
    assert.equal(r.sent.filter((x) => x.startsWith('2:')).length, 1, r.sent.join(' | '));
    const ran = r.turns.at(-1)!;
    assert.match(ran.text, /question/);
    // Whichever backend ran it, the session row is that backend's.
    const row = (r.inner.map.file().chats['telegram:2'].history as SessionRow[]).find((x) => x.id === ran.row)!;
    assert.equal(row.backend, ran.backend);
    assert.equal(row.started, true);
    await r.say('2', 'next');
    assert.equal(r.turns.at(-1)!.backend, 'codex');
    assert.equal(r.inner.pool.leaving.size, 0);
  }
});

test('/new in the chat before its turn is over: the new session gets no brief; /backend back again keeps the old CLI', async (t) => {
  const r = rig(t);
  await r.say('2', 'before');
  let p = r.say('2', 'HOLD one');
  await r.until('the turn runs', () => r.held('telegram:2'));
  await r.say('1', '/backend codex');
  await r.say('2', '/new'); await p;
  await r.say('2', 'fresh');
  assert.equal(r.turns.at(-1)!.backend, 'codex');
  assert.doesNotMatch(r.turns.at(-1)!.text, /moved from|before/);

  p = r.say('2', 'HOLD two');
  await r.until('the turn runs', () => r.held('telegram:2'));
  const live = r.inner.brains.get('telegram:2');
  await r.say('1', '/backend claude-code');
  await r.say('1', '/backend codex');
  r.go('telegram:2'); await p;
  await r.say('2', 'on');
  assert.equal(r.inner.brains.get('telegram:2'), live, 'it never left');
  assert.doesNotMatch(r.turns.at(-1)!.text, /moved from/);
});

test('the command\'s own chat is moved at once, as before: its running turn is cut', async (t) => {
  const r = rig(t);
  const p = r.say('1', 'HOLD mine');
  await r.until('the turn runs', () => r.held('telegram:1'));
  await r.say('1', '/backend codex'); await p;
  assert.equal(r.sent.length, 1, r.sent.join(' | '));
  await r.say('1', 'next');
  assert.equal(r.turns.at(-1)!.backend, 'codex');
});

for (const [at, parked] of [['hook', false], ['start', false], ['hook', true]] as const) test(`a turn another chat prepares with no CLI running (${at}${parked ? ', its old one parked' : ''}): it runs in the new session, with the brief, once`, async (t) => {
  const r = rig(t);
  await r.say('2', 'before');
  const old = r.row('2').id, cli = r.inner.brains.get('telegram:2');
  if (parked) { r.inner.brains.delete('telegram:2'); r.inner.pool.parked.set('telegram:2', cli); } else await r.say('2', '/stop');
  if (at === 'hook') r.holdHook('telegram:2'); else r.holdStart('telegram:2');
  const p = r.say('2', 'question');
  await r.until('it waits', () => r.held(`${at} telegram:2`));
  await r.say('1', '/backend codex');
  r.go(`${at} telegram:2`); await p;
  await r.say('2', 'next');
  const [ran, next, ...more] = r.turns.filter((x) => x.key === 'telegram:2').slice(1);
  assert.equal(more.length, 0);
  assert.equal(ran.backend, 'codex');
  assert.notEqual(ran.row, old);
  assert.match(ran.text, /moved from Claude Code to Codex[^]*before[^]*question/);
  assert.equal(next.row, ran.row);
  assert.doesNotMatch(next.text, /moved from/);
  assert.equal(cli.alive, false, 'the old CLI is ended');
  assert.deepEqual([r.inner.pool.leaving.size, r.inner.briefs.has('telegram:2')], [0, false]);
});

test('a chat that moved and answered while the command still works gets no second brief', async (t) => {
  const r = rig(t);
  await r.say('2', 'before');
  const p = r.say('2', 'HOLD this');
  await r.until('the turn runs', () => r.held('telegram:2'));
  // The command waits in its plugin hooks, after the marks.
  const on = r.inner.chatCommands.h;
  const was = on.onBackendSwitch;
  let go!: () => void;
  on.onBackendSwitch = async (...a: T[]) => { await new Promise<void>((f) => { go = f; }); return was(...a); };
  const cmd = r.say('1', '/backend codex');
  await r.until('the command waits', () => !!go);
  r.go('telegram:2'); await p;
  await r.say('2', 'second');
  assert.match(r.turns.at(-1)!.text, /moved from/);
  go(); await cmd;
  await r.say('2', 'third');
  assert.doesNotMatch(r.turns.at(-1)!.text, /moved from/);
});

for (const at of ['hook', 'start', 'idle'] as const) test(`/backend there and back, a chat with no CLI (${at}): it never left its session, so no brief`, async (t) => {
  const r = rig(t);
  await r.say('2', 'before');
  const old = r.row('2').id;
  await r.say('2', '/stop');
  if (at === 'hook') r.holdHook('telegram:2'); else if (at === 'start') r.holdStart('telegram:2');
  const p = at === 'idle' ? undefined : r.say('2', 'question');
  if (p) await r.until('it waits', () => r.held(`${at} telegram:2`));
  await r.say('1', '/backend codex');
  await r.say('1', '/backend claude-code');
  if (p) { r.go(`${at} telegram:2`); await p; } else await r.say('2', 'question');
  const ran = r.turns.at(-1)!;
  assert.deepEqual([ran.backend, ran.row], ['claude-code', old]);
  assert.doesNotMatch(ran.text, /moved from/);
  assert.equal(r.inner.briefs.has('telegram:2'), false);
});

test('/backend there and back keeps a brief that has another reason', async (t) => {
  const r = rig(t);
  await r.say('2', 'before');
  await r.say('2', '/stop');
  r.inner.map.setBrief('telegram:2', r.row('2').id, 'it was idle for 9 hours');
  await r.say('1', '/backend codex');
  await r.say('1', '/backend claude-code');
  await r.say('2', 'question');
  assert.match(r.turns.at(-1)!.text, /it was idle for 9 hours/);
});

test('a parked chat whose turn starts after the table changed, before the command\'s marks: its old pane is ended, its brief comes', async (t) => {
  const r = rig(t);
  await r.say('2', 'before');
  const cli = r.inner.brains.get('telegram:2');
  r.inner.brains.delete('telegram:2'); r.inner.pool.parked.set('telegram:2', cli);
  const h = r.inner.chatCommands.h, was = h.opts.switchBackend;
  let go!: () => void;
  h.opts.switchBackend = async (...a: T[]) => { const done = await was(...a); await new Promise<void>((f) => { go = f; }); return done; };
  const cmd = r.say('1', '/backend codex');
  await r.until('the table changed', () => !!go);
  await r.say('2', 'question');
  assert.equal(r.turns.at(-1)!.backend, 'codex');
  assert.equal(cli.alive, false, 'nothing else would reach it');
  go(); await cmd;
  await r.say('2', 'next');
  assert.match(r.turns.at(-1)!.text, /moved from Claude Code to Codex/);
});

test('a parked pane of the same session is reattached, not ended', async (t) => {
  const r = rig(t);
  await r.say('2', 'before');
  const cli = r.inner.brains.get('telegram:2');
  r.inner.brains.delete('telegram:2'); r.inner.pool.parked.set('telegram:2', cli);
  await r.say('2', 'question');
  assert.deepEqual([cli.alive, r.inner.pool.parked.size], [true, 0]);
});
