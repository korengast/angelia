import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Inbound } from '../src/core/types.js';

// A turn carried through restarts (tmux mode) is taken back MAX_RECOVERIES times; cut once more, it is
// ended and its chat told. Its own state folder, set before the first import.
const state = mkdtempSync(join(tmpdir(), 'angelia-rec-'));
process.env.ANGELIA_STATE_DIR = state;
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-recoveries-${process.pid}`;

const { Config } = await import('../src/instance/config/schema.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
const { ADOPT_TURNS, MAX_RECOVERIES, recoveryCapLine, takeAdoptTurns, takeCutTurns, writeAdoptTurns } = await import('../src/core/cut-turns.js');

const KEY = 'whatsapp:g@g.us';
const msg = (text: string): Inbound => ({ platform: 'whatsapp', chat: 'g@g.us', sender: 'boss', senderName: 'boss', text, isGroup: true, mentioned: true, media: [] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rig() {
  const cfg = Config.parse({
    profiles: { a: { cwd: mkdtempSync(join(tmpdir(), 'angelia-rec-cwd-')), tui: true } },
    routes: [{ platform: 'whatsapp', chat: 'g@g.us', profile: 'a', mention: 'any', owners: ['boss'], allow_from: ['*'] }],
    defaults: { max_out_per_min: 1000 },
  });
  const sent: string[] = [];
  const logs: string[] = [];
  const o = new Orchestrator(cfg, { whatsapp: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: state, bins: { 'claude-code': '/bin/false' }, log: (l) => logs.push(l), adoptTimeoutMs: 300 });
  (o as any).map.ensureActive(KEY, 'x', 'claude-code');
  return { o: o as any, sent, logs };
}

/** A pane brain whose adopted turn reads on until it is let go of. */
function paneBrain() {
  let let_go = () => {};
  const b = {
    name: 'angelia-rec-pane', alive: true, turnSentAt: Date.now(), stopped: 0, released: 0,
    adopt: async () => true,
    follow: () => (async function* () { await new Promise<void>((r) => { let_go = r; }); yield* []; })(),
    restoreMidturn: () => {}, midturnState: () => [], hasPendingPermission: () => false, answerPermission: () => false,
    release: async () => { b.released++; b.alive = false; let_go(); },
    stop: async () => { b.stopped++; b.alive = false; let_go(); },
  };
  return b;
}

test('each restart a turn is carried through is counted in the turns-to-adopt file', async () => {
  const { o } = rig();
  const b = paneBrain();
  o.makeBrain = () => b;
  writeAdoptTurns(state, [{ key: KEY, session: o.map.getActive(KEY).id, since: 1, inbound: msg('a long one'), recoveries: 2 }]);
  assert.deepEqual(await o.restoreTurns(), []);
  for (let n = 0; n < 50 && !o.running.has(KEY); n++) await sleep(10);
  assert.ok(o.running.has(KEY), 'the adopted turn runs');
  o.cutTurns();
  const t = JSON.parse(readFileSync(join(state, ADOPT_TURNS), 'utf8')).turns[0];
  assert.equal(t.recoveries, 3, 'carried a third time');
  assert.equal(takeAdoptTurns(state)[0].recoveries, 3);
  await o.shutdown();
});

test(`a turn cut by more than ${MAX_RECOVERIES} restarts is not followed, its pane left running, and its chat told once`, async () => {
  const { o, sent, logs } = rig();
  let made = 0;
  o.makeBrain = () => { made++; return paneBrain(); };
  writeAdoptTurns(state, [{ key: KEY, session: o.map.getActive(KEY).id, since: 1, inbound: msg('the loop'), recoveries: MAX_RECOVERIES + 1, joined: [{ i: msg('also check the logs'), turn: 't1' }] }]);
  assert.deepEqual(await o.restoreTurns(), [], 'not a lost turn: it gets its own line, not the cut line');
  await sleep(50);
  assert.equal(made, 0, 'no brain made: the pane is neither adopted nor ended');
  assert.ok(!o.running.has(KEY));
  assert.deepEqual(sent, [recoveryCapLine(MAX_RECOVERIES + 1, ['also check the logs'])]);
  assert.match(sent[0], /Its answer may still come later, or not at all\. The same goes for the message you sent into that work: "also check the logs"\./);
  assert.ok(logs.some((l) => /restart: turn not adopted key=whatsapp:g@g.us \(cut by 4 restarts close together.*its pane left running/.test(l)));
  await o.shutdown();
});

test('a stop the turn cannot cause (the WhatsApp self-exit, a restart the owner ran) keeps the count as it was', async () => {
  const { o } = rig();
  o.makeBrain = () => paneBrain();
  writeAdoptTurns(state, [{ key: KEY, session: o.map.getActive(KEY).id, since: 1, inbound: msg('a long one'), recoveries: 2, cutAt: Date.now() - 1000 }]);
  await o.restoreTurns();
  for (let n = 0; n < 50 && !o.running.has(KEY); n++) await sleep(10);
  o.cutTurns([], false);
  const t = JSON.parse(readFileSync(join(state, ADOPT_TURNS), 'utf8')).turns[0];
  assert.equal(t.recoveries, 2, 'not counted');
  await o.shutdown();
});

test('at the cap, messages that waited behind the turn and have not run go to the next daemon, waiting-only', async () => {
  const first = rig();
  first.o.makeBrain = () => paneBrain();
  writeAdoptTurns(state, [{ key: KEY, session: first.o.map.getActive(KEY).id, since: 1, inbound: msg('the loop'), recoveries: MAX_RECOVERIES + 1, waiting: [{ inbound: msg('behind it'), bare: false }] }]);
  // The platform never comes up: the waiting message has not run when the stop comes.
  await first.o.restoreTurns(() => {});
  first.o.cutTurns();
  const [t] = takeAdoptTurns(state);
  assert.equal(t.waitingOnly, true);
  assert.deepEqual(t.waiting!.map((w) => w.inbound.text), ['behind it']);
  await first.o.shutdown();
  // The next daemon runs it, adopting nothing.
  const second = rig();
  let made = 0;
  second.o.makeBrain = () => { made++; return paneBrain(); };
  second.o.turn = async (i: Inbound) => { second.sent.push(`ran ${i.text}`); };
  writeAdoptTurns(state, [t]);
  await second.o.restoreTurns();
  await sleep(50);
  assert.deepEqual(second.sent, ['ran behind it']);
  assert.equal(made, 0);
  await second.o.shutdown();
});

test('restarts far apart are not a loop: the count starts again', async () => {
  const { o } = rig();
  const b = paneBrain();
  o.makeBrain = () => b;
  writeAdoptTurns(state, [{ key: KEY, session: o.map.getActive(KEY).id, since: 1, inbound: msg('a long one'), recoveries: 3, cutAt: Date.now() - 2 * 3600_000 }]);
  await o.restoreTurns();
  for (let n = 0; n < 50 && !o.running.has(KEY); n++) await sleep(10);
  o.cutTurns();
  assert.equal(JSON.parse(readFileSync(join(state, ADOPT_TURNS), 'utf8')).turns[0].recoveries, 1);
  await o.shutdown();
});

test('a stop before the platform is up counts as a restart too', async () => {
  const { o } = rig();
  const b = paneBrain();
  o.makeBrain = () => b;
  writeAdoptTurns(state, [{ key: KEY, session: o.map.getActive(KEY).id, since: 1, inbound: msg('a long one'), recoveries: 2, cutAt: Date.now() - 1000 }]);
  // The platform never comes up: the adopted turn waits, and the stop writes it back.
  await o.restoreTurns(() => {});
  o.cutTurns();
  const t = JSON.parse(readFileSync(join(state, ADOPT_TURNS), 'utf8')).turns[0];
  assert.equal(t.recoveries, 3);
  assert.ok(Date.now() - t.cutAt < 5000);
  await o.shutdown();
});

test('at the cap: a stop before the line went keeps the chat owed the cut line', async () => {
  const first = rig();
  first.o.makeBrain = () => paneBrain();
  writeAdoptTurns(state, [{ key: KEY, session: first.o.map.getActive(KEY).id, since: 1, inbound: msg('the loop'), recoveries: MAX_RECOVERIES + 1 }]);
  await first.o.restoreTurns(() => {});
  first.o.cutTurns();
  assert.deepEqual(takeCutTurns(state), [KEY], 'owed the cut line, the cap line never went');
  await first.o.shutdown();
});

test('a turns-to-adopt file with a bad count reads as none', () => {
  writeAdoptTurns(state, [{ key: KEY, session: 's', since: 1, inbound: msg('x'), recoveries: -3 }, { key: KEY, session: 's', since: 1, inbound: msg('y'), recoveries: 'many' as unknown as number }]);
  assert.deepEqual(takeAdoptTurns(state).map((t) => t.recoveries), [undefined, undefined]);
});
