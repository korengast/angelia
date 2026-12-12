import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { sessionToken } from '../src/daemon/api/server.js';
import type { Task } from '../src/schedule/store.js';
import type { Inbound } from '../src/core/types.js';
import { stubChat, ROW, until, wait } from './tui-stub.js';

// The tmux case's stub panes: own state dir and socket, nothing here touches a live Angelia.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-sched-orch-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-sched-${process.pid}`;

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const KEY = 'telegram:1';
const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });
const task = (prompt: string, tools: string[] = []): Task => ({ id: 't1', profile: 'a', key: KEY, creator: 'u1', group: false, at: '2026-11-28T10:00:00Z', tz: 'UTC', prompt, tools, state: 'active', created: '2026-11-28T09:00:00Z' });

function rig(prof: object = {}, extra: object = {}) {
  const cfg = Config.parse({ profiles: { a: { cwd: here, ...prof }, b: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }, { platform: 'telegram', chat: 2, profile: 'b' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [], logs: string[] = [];
  const owner = 'o'.repeat(64);
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } },
    { stateDir: mkdtempSync(join(tmpdir(), 'angelia-sched-')), bins: { 'claude-code': FAKE }, apiRetryMs: 20, log: (l) => logs.push(l), sessionToken: (k) => sessionToken(owner, k), ...extra });
  return { o, sent, logs, owner, running: () => (o as unknown as { running: Map<string, Inbound> }).running.get(KEY) };
}

test('turnSenders: none with no turn; the chat message during its own turn', async (t) => {
  const { o, running } = rig(); t.after(() => o.shutdown());
  assert.equal(o.turnSenders(KEY), undefined);
  void o.handle(dm('SLOW hi'));
  await until(() => !!running());
  assert.deepEqual(o.turnSenders(KEY)?.map((i) => i.text), ['SLOW hi']);
});

test('turnSenders: undefined during an `angelia turn` turn and a peer turn', async (t) => {
  const { o, running } = rig(); t.after(() => o.shutdown());
  void o.injectTurn(KEY, 'SLOW local');
  await until(() => running()?.sender === 'local');
  assert.equal(o.turnSenders(KEY), undefined);
  const p = rig(); t.after(() => p.o.shutdown());
  void p.o.injectTurn(KEY, 'SLOW peer', false, 'telegram:2');
  await until(() => p.running()?.sender === 'profile');
  assert.equal(p.o.turnSenders(KEY), undefined);
});

test('turnSenders: tmux midturn, a second message typed into the turn: both', { timeout: 45_000 }, async (t) => {
  const c = await stubChat(); t.after(() => c.o.shutdown());
  c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
  void c.say('run the long check');
  await until(() => c.pane()?.enters === 1);
  await wait(150);
  await c.say('also tell me the date');
  assert.deepEqual(c.o.turnSenders(c.key)?.map((i) => i.text), ['run the long check', 'also tell me the date']);
});

test('runTask: a plain prompt returns the answer; the chat session stays', async (t) => {
  const { o } = rig(); t.after(() => o.shutdown());
  await o.handle(dm('warm up'));
  const map = (o as unknown as { map: { getActive(k: string): { id: string } | undefined } }).map;
  const before = map.getActive(KEY)?.id;
  assert.equal(await o.runTask(task('hello')), 'echo: hello');
  assert.equal(map.getActive(KEY)?.id, before);
});

test('runTask: print mode on a tui profile too', async (t) => {
  const { o } = rig({ tui: true }); t.after(() => o.shutdown());
  assert.equal(await o.runTask(task('hello')), 'echo: hello');
});

test('runTask: the env has the task key and its own token', async (t) => {
  const { o, owner } = rig(); t.after(() => o.shutdown());
  assert.equal(await o.runTask(task('TASKENV')), `key=task:t1 token=${sessionToken(owner, 'task:t1')}`);
});

test('runTask: an ask tool not granted is refused, and the chat hears it once', async (t) => {
  const { o, sent } = rig({ permissions: 'ask' }); t.after(() => o.shutdown());
  assert.equal(await o.runTask(task('PERM do it')), 'tool denyed');
  assert.deepEqual(sent.filter((s) => s.startsWith('Task ')), ['Task t1: Bash was refused (not granted)']);
});

test('runTask: an ask tool in the grants is approved', async (t) => {
  const { o, sent } = rig({ permissions: 'ask' }); t.after(() => o.shutdown());
  assert.equal(await o.runTask(task('PERM do it', ['Bash(rm -rf /tmp/*)'])), 'tool allowed: rm -rf /tmp/x');
  assert.deepEqual(sent, []);
});

test('runTask: a refuse tool is refused even when granted, with no line', async (t) => {
  const { o, sent } = rig({ permissions: { default: 'ask', refuse: ['Bash(rm *)'] } }); t.after(() => o.shutdown());
  assert.equal(await o.runTask(task('PERM do it', ['Bash(rm -rf /tmp/*)'])), 'tool denyed');
  assert.deepEqual(sent, []);
});

test('runTask: an API error twice fails after exactly 2 starts', async (t) => {
  const { o, logs } = rig(); t.after(() => o.shutdown());
  await assert.rejects(o.runTask(task('APIERR')), /API/);
  assert.equal(logs.filter((l) => l.startsWith('task started id=t1')).length, 2, logs.join('\n'));
});

test('runTask: past the deadline it is stopped', async (t) => {
  const { o } = rig(); t.after(() => o.shutdown());
  await assert.rejects(o.runTask(task('SLOW'), { timeoutMs: 50 }), /timed out/);
});

test('turnSenders: tmux, two messages the turn did not take run as one turn: both, during that turn', { timeout: 45_000 }, async (t) => {
  const c = await stubChat(); t.after(() => c.o.shutdown());
  c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); } });
  void c.say('one');
  await until(() => c.pane()?.enters === 1);
  await wait(150);
  await Promise.all([c.say('four'), c.say('six')]);
  const p = c.pane();
  p.rows(ROW.result('t1'), ROW.text('First.'));
  p.stop('First.'); p.rows(ROW.over());
  await until(() => c.sent.length === 1);
  await until(() => (c.o as any).running.get(c.key)?.text === 'six');
  assert.deepEqual(c.o.turnSenders(c.key)?.map((i) => i.text), ['four', 'six']);
});

test('turnSenders: fails closed when one message of a follow turn is not the chat\'s own', (t) => {
  const { o } = rig(); t.after(() => o.shutdown());
  const oo = o as any, last = dm('six');
  oo.chatTurns.add(last); oo.running.set(KEY, last);
  oo.following.set(KEY, { last, others: [{ ...dm('four'), sender: 'local' }] });
  assert.equal(o.turnSenders(KEY), undefined);
  oo.following.set(KEY, { last, others: [dm('four')] });
  assert.deepEqual(o.turnSenders(KEY)?.map((i) => i.text), ['four', 'six']);
  oo.running.delete(KEY);
});

test('runTask: the deadline cuts the wait before an API retry short', async (t) => {
  const { o, logs } = rig({}, { apiRetryMs: 30_000 }); t.after(() => o.shutdown());
  const at = Date.now();
  await assert.rejects(o.runTask(task('APIERR'), { timeoutMs: 300 }), /timed out/);
  assert.ok(Date.now() - at < 5000, 'not the whole wait');
  assert.ok(logs.some((l) => l.startsWith('api retry dropped key=task:t1: timed out')), logs.join('\n'));
});

test('runTask: a refusal loop posts the not-granted line once', async (t) => {
  const { o, sent } = rig({ permissions: 'ask' }); t.after(() => o.shutdown());
  await assert.rejects(o.runTask(task('PERMLOOP')), /refused/);
  assert.deepEqual(sent.filter((s) => s.startsWith('Task ')), ['Task t1: Bash was refused (not granted)']);
});
