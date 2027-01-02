/** /stop and /new while a turn is still prepared (a plugin hook, a held compile, the CLI's start): its message
 *  never reaches the agent, the chat is told it stopped, and the next message runs as if it was never sent. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import type { Inbound, SessionRow } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const KEY = 'telegram:1';
const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });

type T = any;
/** One wait of a turn's preparation, held shut until the test opens it. */
type Wait = 'beforeTurn' | 'compileHeld' | 'prepareBrain' | 'typing';
function rig(t: TestContext) {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [], logs: string[] = [], launched: string[] = [];
  let shut: Wait | undefined, open: (() => void) | undefined, atWait: (() => void) | undefined;
  const gate = async (w: Wait): Promise<void> => {
    if (shut !== w) return;
    shut = undefined;
    await new Promise<void>((r) => { open = r; atWait?.(); });
  };
  const plugins = new Proxy({}, { get: (_t, k) => (k === 'runBeforeTurn' ? async () => { await gate('beforeTurn'); return {}; }
    : k === 'customizeBrain' ? async () => { await gate('prepareBrain'); return []; }
    : k === 'runBeforeLaunch' ? async () => [] : k === 'then' ? undefined : () => undefined) });
  const o = new Orchestrator(cfg, { telegram: {
    send: async (_c: string, text: string) => { sent.push(text); },
    typing: async (_c: string, on: boolean) => { if (on) await gate('typing'); },
  } } as T, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-prep-')), bins: { 'claude-code': FAKE }, log: (l: string) => logs.push(l), plugins } as T);
  t.after(() => o.shutdown());
  const inner = o as T;
  const compile = inner.compileHeld.bind(o);
  inner.compileHeld = async (...a: unknown[]) => { await gate('compileHeld'); return compile(...a); };
  const make = inner.pool.h.makeBrain;
  inner.pool.h.makeBrain = (key: string, name: string, row: SessionRow, p: unknown) => { launched.push(row.id); return make(key, name, row, p); };
  /** Hold the next `w` shut and send `text`; back once the turn waits there. */
  const hold = async (w: Wait, text: string) => {
    shut = w;
    const reached = new Promise<void>((r) => { atWait = r; });
    const done = o.handle(dm(text));
    await reached;
    return async () => { open!(); await done; };
  };
  return { o, inner, sent, logs, launched, hold, say: (text: string) => o.handle(dm(text)), row: () => inner.map.getActive(KEY) as SessionRow | undefined };
}

for (const warm of [false, true]) for (const wait of ['beforeTurn', 'compileHeld', 'prepareBrain', 'typing'] as const) {
  if (warm && (wait === 'compileHeld' || wait === 'prepareBrain')) continue; // only a CLI that starts waits there
  const where = `${wait}, ${warm ? 'warm' : 'cold'}`;

  test(`/stop in preparation (${where}): stopped, the message is never sent, and the next one runs`, async (t) => {
    const r = rig(t);
    if (warm) { await r.say('warm up'); r.sent.length = 0; }
    const go = await r.hold(wait, 'OLD');
    const id = r.row()!.id;
    await r.say('/stop');
    assert.deepEqual(r.sent, ['Stopped.']);
    // Sent while the old turn still waits: it runs after it, in the same session.
    const next = r.say('NEXT');
    await go(); await next;
    assert.equal(r.sent.length, 2, r.sent.join(' | '));
    assert.match(r.sent[1], /^echo: [^]*NEXT/);
    assert.doesNotMatch(r.sent.join('\n'), /OLD/);
    assert.equal(r.row()!.id, id, 'a /stop keeps the session');
    assert.equal(r.row()!.turns, warm ? 2 : 1);
  });

  test(`/new in preparation (${where}): the new session never sees the old message`, async (t) => {
    const r = rig(t);
    if (warm) { await r.say('warm up'); r.sent.length = 0; }
    const go = await r.hold(wait, 'OLD');
    const old = r.row()!.id;
    await r.say('/new');
    const fresh = r.row()!;
    assert.notEqual(fresh.id, old);
    await go();
    assert.equal(r.sent.length, 1, r.sent.join(' | '));
    assert.match(r.sent[0], /^New session /);
    assert.deepEqual({ id: r.row()!.id, turns: r.row()!.turns, started: r.row()!.started, label: r.row()!.label }, { id: fresh.id, turns: 0, started: false, label: '' }, 'the new session is untouched');
    assert.equal(r.inner.brains.has(KEY), false, 'and no CLI of the old session waits in it');
    const launches = r.launched.length;
    await r.say('NEXT');
    assert.match(r.sent[1], /^echo: [^]*NEXT/);
    assert.doesNotMatch(r.sent.join('\n'), /OLD/);
    assert.deepEqual(r.launched.slice(launches), [fresh.id]);
    assert.equal(r.row()!.turns, 1);
  });
}

test('/stop with nothing running still says so, before the first turn and after one', async (t) => {
  const r = rig(t);
  await r.say('/stop');
  assert.deepEqual(r.sent, ['Nothing running.']);
  await r.say('hello');
  await r.say('/stop'); // the warm CLI ends, as before
  assert.equal(r.sent.at(-1), 'Stopped.');
  await r.say('/stop');
  assert.equal(r.sent.at(-1), 'Nothing running.');
});

test('/stop while a message waits for its old session to end: stopped, and it is not sent', async (t) => {
  const r = rig(t);
  let open!: () => void, at!: () => void;
  const reached = new Promise<void>((f) => { at = f; });
  r.inner.tableMoved = true;
  r.inner.oldSessions.settle = () => new Promise<void>((f) => { open = f; at(); });
  const p = r.say('OLD');
  await reached;
  r.inner.oldSessions.settle = async () => 'none';
  await r.say('/stop');
  open(); await p;
  assert.deepEqual(r.sent, ['Stopped.']);
});

test('/model in preparation: the message is not lost, it runs with the new model', async (t) => {
  const r = rig(t);
  const go = await r.hold('beforeTurn', 'KEEP');
  await r.say('/model opus');
  await go();
  assert.match(r.sent.at(-1)!, /^echo: [^]*KEEP/);
  assert.equal(r.inner.brains.get(KEY).profile.model, 'opus');
});

test('/resume in preparation: the message does not go into the session chosen', async (t) => {
  const r = rig(t);
  await r.say('first'); const first = r.row()!.id;
  await r.say('/new');
  const go = await r.hold('prepareBrain', 'OLD');
  await r.say(`/resume ${first.slice(0, 8)}`);
  await go();
  assert.equal(r.row()!.id, first);
  assert.equal(r.row()!.turns, 1);
  assert.doesNotMatch(r.sent.join('\n'), /OLD/);
  await r.say('again');
  assert.equal(r.row()!.turns, 2);
});

test('/stop in the wait before an API retry with no CLI left: stopped, and the turn is not typed again', async (t) => {
  const r = rig(t);
  r.inner.opts.apiRetryMs = [1500];
  const p = r.say('NOLOGINONCE please');
  const until = Date.now() + 5000;
  while (!r.inner.retryWaiting.has(KEY)) { assert.ok(Date.now() < until, r.logs.join('\n')); await new Promise((f) => setTimeout(f, 10)); }
  await r.inner.pool.forget(KEY); // the CLI died in the wait
  await r.say('/stop');
  assert.equal(r.sent.at(-1), 'Stopped.');
  await p;
  assert.equal(r.sent.at(-1), 'Stopped.');
});
