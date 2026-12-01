import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator, peerRowLine } from '../src/core/orchestrator.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');

function setup(defaults: Record<string, unknown> = {}) {
  const cfg = Config.parse({
    profiles: { a: { cwd: here }, b: { cwd: here }, c: { cwd: here } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'a' }, { platform: 'telegram', chat: 2, profile: 'b' }, { platform: 'telegram', chat: 3, profile: 'c' }],
    defaults: { max_out_per_min: 1000, ...defaults },
  });
  const sent: { chat: string; text: string }[] = [];
  const logs: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (chat: string, text: string) => { sent.push({ chat, text }); } } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-peerrow-')), bins: { 'claude-code': FAKE }, log: (l) => logs.push(l) });
  return { o, sent, logs };
}
const msg = (chat: string, text: string): Inbound => ({ platform: 'telegram', chat, sender: chat, senderName: 'Person', text, isGroup: false, mentioned: false, media: [] });
const settle = () => new Promise((r) => setTimeout(r, 50));

const back = (o: Orchestrator, n: number, start = 0, now?: number) => {
  for (let k = start; k < start + n; k++) assert.equal(o.reach(k % 2 ? 'telegram:2' : 'telegram:1', k % 2 ? 'telegram:1' : 'telegram:2', now), undefined, `message ${k + 1}`);
};

test('two agents stop after 5 messages back and forth; the chat whose agent was refused is told once', async (t) => {
  const { o, sent, logs } = setup(); t.after(() => o.shutdown());
  back(o, 5);
  const no = o.reach('telegram:2', 'telegram:1');
  assert.match(String(no), /^5 messages back and forth between your chat and a with no person writing/);
  assert.match(String(o.reach('telegram:2', 'telegram:1')), /back and forth/);
  await settle();
  assert.deepEqual(sent, [{ chat: '2', text: peerRowLine(5) }], 'only the chat whose agent was refused, once');
  assert.ok(!/profile a\b/.test(sent[0].text), 'the other profile is not named');
  assert.ok(logs.some((l) => /peer message refused from=telegram:2 to=telegram:1 reason=in-a-row/.test(l)));
  // Another pair is counted on its own.
  assert.equal(o.reach('telegram:1', 'telegram:3'), undefined);
});

test('one way only is no loop: a job reporting to another profile is never stopped by it', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  for (let n = 0; n < 20; n++) assert.equal(o.reach('telegram:1', 'telegram:2'), undefined, `report ${n + 1}`);
});

test('an hour with no message between the two starts the count again', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  const t0 = Date.now();
  back(o, 5, 0, t0);
  assert.ok(o.reach('telegram:2', 'telegram:1', t0 + 1000));
  back(o, 5, 1, t0 + 3600_000 + 2000);
});

test('a person writing in either chat lets the pair go on, with a fresh count', async (t) => {
  const { o, sent } = setup(); t.after(() => o.shutdown());
  back(o, 5);
  assert.ok(o.reach('telegram:2', 'telegram:1'));
  await o.handle(msg('2', 'hello'));
  back(o, 5, 1);
  assert.ok(o.reach('telegram:1', 'telegram:2'), 'the sixth is refused again');
  await settle();
  assert.equal(sent.filter((s) => s.text === peerRowLine(5)).length, 2, 'told again for the new streak');
});

test('the owner in the desk app, or an API turn with source owner, is a person writing; a job\'s turn is not', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  back(o, 5);
  await o.injectTurn('telegram:2', 'from a job', false, undefined, 'scheduled', undefined, undefined, [], false, false);
  assert.ok(o.reach('telegram:2', 'telegram:1'), 'a job is no person');
  await o.injectTurn('telegram:2', 'owner at a client', false, undefined, 'scheduled', undefined, undefined, [], false, true);
  assert.equal(o.reach('telegram:2', 'telegram:1'), undefined, 'the owner reset it');
  back(o, 4, 0);
  assert.ok(o.reach('telegram:1', 'telegram:2'));
  await o.injectTurn('telegram:1', 'in the app', false, undefined, 'scheduled', 'app');
  assert.equal(o.reach('telegram:1', 'telegram:2'), undefined, 'the desk app reset it');
});

test('peer_in_a_row: 0 is no limit, and the hourly limit still holds', async (t) => {
  const { o } = setup({ peer_in_a_row: 0 }); t.after(() => o.shutdown());
  for (let n = 0; n < 30; n++) assert.equal(o.reach(n % 2 ? 'telegram:2' : 'telegram:1', n % 2 ? 'telegram:1' : 'telegram:2'), undefined);
  for (let n = 0; n < 15; n++) assert.equal(o.reach('telegram:1', 'telegram:2'), undefined);
  assert.match(String(o.reach('telegram:1', 'telegram:2')), /in the last hour/);
});

test('the line is said once per exchange: one side going on one way does not earn a second', async (t) => {
  const { o, sent } = setup(); t.after(() => o.shutdown());
  back(o, 5);
  assert.ok(o.reach('telegram:2', 'telegram:1'));
  // Chat 1's agent sent the last one: more from it are one way, and pass.
  assert.equal(o.reach('telegram:1', 'telegram:2'), undefined);
  assert.equal(o.reach('telegram:1', 'telegram:2'), undefined);
  assert.ok(o.reach('telegram:2', 'telegram:1'));
  await settle();
  assert.equal(sent.filter((s) => s.text === peerRowLine(5)).length, 1);
});
