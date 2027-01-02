/** Print mode: a permission request that comes while no chat turn reads the CLI. It always gets an answer: by the
 *  profile's levels, or by an owner in the chat. Before, nobody saw it, and the CLI waited for good. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeBrain } from '../src/brain/claude.js';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import type { Inbound, SelfPermission } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const ID = '7c591b70';
type T = any;
const until = async (what: () => string, ok: () => boolean) => { for (const end = Date.now() + 6000; !ok();) { assert.ok(Date.now() < end, what()); await new Promise((r) => setTimeout(r, 5)); } };

function rig(t: TestContext, profile: T = {}) {
  const cfg = Config.parse({ profiles: { a: { cwd: here, ...profile } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a', owners: ['u1'] }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [], logs: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } } as T, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-print-')), bins: { 'claude-code': FAKE }, log: (l: string) => logs.push(l) } as T);
  t.after(() => o.shutdown());
  const dm = (text: string, more: Partial<Inbound> = {}): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [], ...more });
  const brain = () => (o as T).brains.get('telegram:1') as ClaudeBrain;
  return { o, sent, logs, brain, say: (text: string, more?: Partial<Inbound>) => o.handle(dm(text, more)), all: () => [...sent, ...logs].join('\n') };
}

for (const how of ['WAKE', 'WAKENOW', 'WAKEALONE']) for (const [word, got] of [['yes', 'allow'], ['no', 'deny']]) test(`asked in the chat, and the ${word} reaches the CLI (${how})`, async (t) => {
  const r = rig(t);
  await r.say(how);
  await until(r.all, () => r.sent.some((x) => x.includes('ls woken')));
  assert.equal(r.brain().pendingPermissionCount, 1);
  await r.say(`${word} ${ID}`);
  await until(r.all, () => (r.brain() as T).selfTurn === 1);
  await r.say('and then');
  assert.match(r.sent.at(-1)!, new RegExp(`\\(woken: ${got}\\)$`));
});

test('the profile\'s levels decide it for the chat\'s own work: approved by a rule, refused by a rule, nothing posted', async (t) => {
  for (const [permissions, got] of [[{ approve: ['Bash(ls *)'] }, 'allow'], [{ refuse: ['Bash(ls *)'] }, 'deny']] as const) {
    const r = rig(t, { permissions });
    await r.say('WAKE');
    await until(r.all, () => r.logs.some((l) => /permission auto-.*between turns/.test(l)));
    await until(r.all, () => (r.brain() as T).selfTurn === 1);
    await r.say('and then');
    assert.match(r.sent.at(-1)!, new RegExp(`woken: ${got}`));
    assert.equal(r.sent.length, 2, r.sent.join(' | '));
  }
});

test('a rule never approves it when no background work explains the turn, or when a peer\'s turn ran in the session', async (t) => {
  for (const [text, more] of [['WAKEALONE', {}], ['WAKE', { sender: 'profile' }]] as const) {
    const r = rig(t, { permissions: { approve: ['Bash(ls *)'] } });
    if ('sender' in more) await (r.o as T).queue.enqueue('telegram:1', () => (r.o as T).turn({ platform: 'telegram', chat: '1', sender: 'profile', text, isGroup: false, mentioned: false, media: [] }, 'telegram:1', 'a', {}));
    else await r.say(text);
    await until(r.all, () => r.sent.some((x) => x.includes('ls woken')));
    assert.equal(r.brain().pendingPermissionCount, 1);
    assert.ok(!r.logs.some((l) => l.includes('permission auto-approved')), r.all());
  }
});

test('one still open as the next chat turn starts stays answerable, and is answered once', async (t) => {
  const r = rig(t);
  await r.say('WAKE');
  await until(r.all, () => r.sent.some((x) => x.includes('ls woken')));
  await r.say('meanwhile');
  assert.equal(r.brain().pendingPermissionCount, 1, 'the end of a chat turn does not drop it');
  await r.say(`yes ${ID}`);
  await until(r.all, () => r.brain().pendingPermissionCount === 0);
  await until(r.all, () => (r.brain() as T).selfTurn === 1);
  await r.say('and then');
  assert.match(r.sent.at(-1)!, /woken: allow/);
});

const brain = (t: TestContext, permissionTimeoutMs = 5000) => {
  const b = new ClaudeBrain({ cwd: here, permission_mode: 'acceptEdits', add_dirs: [], unsafe_ok: false } as T, { id: 'sess-1', started: false }, { bin: FAKE, env: process.env, permissionTimeoutMs });
  t.after(() => b.stop());
  b.start();
  const run = async (text: string) => { let last = ''; for await (const e of b.turn(text)) if (e.kind === 'result') last = e.text; return last; };
  return { b, run };
};

test('a session nobody decides for (a job\'s): refused at once, with one log line', async (t) => {
  const { b, run } = brain(t);
  const logs: string[] = [];
  b.on('log', (l: string) => logs.push(l));
  await run('WAKE');
  await until(() => logs.join('\n'), () => logs.length > 0 && (b as T).selfTurn === 1);
  assert.equal(b.pendingPermissionCount, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^permission between turns denied tool=Bash/);
  assert.match(await run('and then'), /woken: deny/);
});

test('one nobody answers is refused when its time is up', async (t) => {
  const { b, run } = brain(t, 150);
  const asked: SelfPermission[] = [];
  b.on('self-permission', (e: SelfPermission) => asked.push(e));
  await run('WAKE');
  await until(() => 'asked', () => asked.length === 1);
  assert.deepEqual([asked[0].work, asked[0].input], ['chat', { command: 'ls woken' }]);
  await until(() => 'timed out', () => b.pendingPermissionCount === 0 && (b as T).selfTurn === 1);
  assert.match(await run('and then'), /woken: deny/);
});

test('a task that ended inside a typed turn does not tie a later turn nothing explains to the chat', async (t) => {
  const { b, run } = brain(t);
  const asked: SelfPermission[] = [];
  b.on('self-permission', (e: SelfPermission) => asked.push(e));
  await run('BGSTART');
  await run('BGDONE');
  assert.equal(b.openTaskCount(), 0);
  await run('WAKEALONE');
  await until(() => 'asked', () => asked.length === 1);
  assert.equal(asked[0].work, 'none');
});

test('a request read late counts for the turn it came in, with what tied that turn to the chat then', async (t) => {
  const { b } = brain(t);
  const asked: SelfPermission[] = [];
  b.on('self-permission', (e: SelfPermission) => asked.push(e));
  const later = new Promise<void>((r) => b.once('task-ended', () => r()));
  for await (const e of b.turn('WAKELATE')) if (e.kind === 'result') await later; // the chat takes its time with the answer
  assert.deepEqual(asked.map((e) => [e.turn, e.work]), [[0, 'none']]);
});
