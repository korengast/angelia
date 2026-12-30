import { LINES } from '../src/core/lines.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');

function setup() {
  const cfg = Config.parse({
    profiles: { a: { cwd: here }, b: { cwd: here } },
    routes: [
      { platform: 'telegram', chat: 1, profile: 'a' },
      { platform: 'telegram', chat: 2, profile: 'b' },
      { platform: 'whatsapp', chat: 'g@g.us', profile: 'a', mention: 'required', owners: ['u1'], allow_from: ['*'] },
    ],
    defaults: { max_out_per_min: 1000 },
  });
  const sent: { chat: string; text: string }[] = [];
  const sender = { send: async (chat: string, text: string) => { sent.push({ chat, text }); } };
  const o = new Orchestrator(cfg, { telegram: sender, whatsapp: sender }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-orch-')), bins: { 'claude-code': FAKE } });
  return { o, sent };
}
const dm = (chat: string, text: string, extra: Partial<Inbound> = {}): Inbound => ({ platform: 'telegram', chat, sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [], ...extra });

test('forty progress lines under a small bucket do not hold the answer: they merge and go first', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 3 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-orch-')), bins: { 'claude-code': FAKE } });
  t.after(() => o.shutdown());
  const started = Date.now();
  await o.handle(dm('1', 'BUSYTURN'));
  assert.ok(Date.now() - started < 10_000, `the answer came after ${Date.now() - started} ms`);
  assert.ok(sent.length <= 3, `${sent.length} messages for a bucket of 3`);
  const all = sent.join('\n\n');
  for (let n = 1; n <= 40; n++) assert.equal(all.split('\n').filter((l) => l === `step ${n}`).length, 1, `step ${n} exactly once`);
  assert.ok(sent.at(-1)!.endsWith('final answer'), 'the answer last');
  assert.equal(all.split('final answer').length, 2, 'and only once');
});

test('a profile whose protections were loosened is not launched, and the chat is told how to restore them', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const log: string[] = [];
  let missing = ['deny Read(~/.angelia/env)'];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } },
    { stateDir: mkdtempSync(join(tmpdir(), 'angelia-orch-')), bins: { 'claude-code': FAKE }, log: (l) => log.push(l), launchGuard: () => missing });
  t.after(() => o.shutdown());
  await o.handle(dm('1', 'hello'));
  assert.equal(sent.at(-1), 'This chat\'s agent was not started: 1 of its protections were changed outside Angelia. Nothing was sent to it. The owner can fix it with: angelia compile --write a');
  assert.ok(log.some((l) => l.includes('launch refused key=telegram:1 profile=a: deny Read(~/.angelia/env)')));
  missing = [];
  await o.handle(dm('1', 'hello'));
  assert.match(sent.at(-1)!, /^echo:/);
});

test('a refusal with a path, a raw error or a pid stays in the log; the chat gets one fixed line', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const log: string[] = [];
  const details = [
    'its deny rules could not be brought up to date (the compile lock is held by pid 4242)',
    '2 of the deny rules every agent must have are missing from its settings, such as Read(/Users/example/.angelia/state/agy/**)',
    'the check failed: EACCES: permission denied, open \'/Users/example/.angelia/compiled/a.json\'',
  ];
  let refused = [details[0]];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } },
    { stateDir: mkdtempSync(join(tmpdir(), 'angelia-orch-')), bins: { 'claude-code': FAKE }, log: (l) => log.push(l), launchGuard: () => refused });
  t.after(() => o.shutdown());
  for (const d of details) {
    refused = [d];
    await o.handle(dm('1', 'hello'));
    assert.equal(sent.at(-1), 'This chat\'s agent was not started: its protections could not be checked (the daemon log says why). Nothing was sent to it. The owner can fix it with: angelia compile --write a');
    assert.doesNotMatch(sent.at(-1)!, /\/Users|pid|EACCES/);
    assert.ok(log.some((l) => l.includes(d)), 'the detail is logged');
  }
});

test('a settings.local.json that cannot be read: the chat hears which file to correct, not to compile', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } },
    { stateDir: mkdtempSync(join(tmpdir(), 'angelia-orch-')), bins: { 'claude-code': FAKE }, launchGuard: () => ['.claude/settings.local.json cannot be read (not valid JSON, or not a plain file)'] });
  t.after(() => o.shutdown());
  await o.handle(dm('1', 'hello'));
  assert.equal(sent.at(-1), 'This chat\'s agent was not started: its .claude/settings.local.json cannot be read. Nothing was sent to it. The owner can fix it: correct or remove that file.');
});

test('a pane let go of by the idle reap is ended by /new, not left running with nobody to reach it', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  const events: string[] = [];
  const fake = (name: string) => ({
    name, alive: true, lastUsedAt: 0, pendingPermissionCount: 0,
    on() { return this; }, start() {}, kill() { events.push(`kill ${name}`); },
    async release() { events.push(`release ${name}`); this.alive = false; },
    async stop() { events.push(`stop ${name}`); this.alive = false; },
  });
  const brains = (o as unknown as { brains: Map<string, unknown> }).brains;
  brains.set('telegram:1', fake('pane-1'));
  await o.reapIdle(Date.now());
  assert.deepEqual(events, ['release pane-1'], 'idle: released, still running');
  assert.ok(o.tuiPanes().keep.has('pane-1'), 'a parked pane is still ours');
  await o.handle(dm('1', '/new'));
  assert.deepEqual(events, ['release pane-1', 'stop pane-1'], '/new ends the parked pane');
  assert.ok(!o.tuiPanes().keep.has('pane-1'));
});

test('a chat answer that reaches nobody any more is told so, not dropped in silence', async (t) => {
  const { o, sent } = setup(); t.after(() => o.shutdown());
  const brains = (o as unknown as { brains: Map<string, unknown> }).brains;
  brains.set('telegram:1', {
    name: 'late', alive: true, lastUsedAt: 0, pendingPermissionCount: 1,
    on() { return this; }, start() {}, kill() {}, async release() {}, async stop() {},
    hasPendingPermission: () => true, answerPermission: () => false,
  });
  (o as any).asks.set('telegram:1', new Map([['abcdef12-0000', { id: 'abcdef12-0000', tool: 'Bash', preview: 'ls', at: new Date().toISOString() }]]));
  await o.handle(dm('1', 'yes abcdef12'));
  assert.deepEqual(sent.map((s) => s.text), [LINES.en.lateAnswer()]);
});

test('a pile-up in one chat is capped and told once; a very long answer goes as its start plus a file', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const files: { name: string; text: string; path: string }[] = [];
  const { readFileSync } = await import('node:fs');
  const stateDir = mkdtempSync(join(tmpdir(), 'angelia-orch-'));
  const o = new Orchestrator(cfg, { telegram: {
    send: async (_c: string, text: string) => { sent.push(text); },
    sendMedia: async (_c: string, m: { path: string; fileName: string }) => { files.push({ name: m.fileName, text: readFileSync(m.path, 'utf8'), path: m.path }); },
  } }, { stateDir, bins: { 'claude-code': FAKE }, chunkGapMs: [10, 20] });
  t.after(() => o.shutdown());
  const long = 'x'.repeat(4096 * 6);
  await o.handle(dm('1', long));
  assert.equal(sent.length, 4, 'three chunks and a pointer');
  assert.match(sent[3], /more messages' worth: the whole answer is in the attached file/);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'answer.md');
  assert.ok(files[0].text.endsWith(long));
  // The file waits in the state folder's staging folder, which no agent may write, not in temp.
  assert.ok(files[0].path.startsWith(join(stateDir, 'sending') + '/'), files[0].path);

  sent.length = 0;
  // The four past the cap come from another sender: one from the sender of the last waiting turn
  // would join that turn instead (ADR 0022, photo-burst.test.ts).
  const pile = Array.from({ length: 14 }, (_, n) => o.handle(dm('1', n === 0 ? 'SLOW first' : `then ${n}`, n >= 10 ? { sender: 'u2' } : {})));
  await Promise.all(pile);
  assert.equal(sent.filter((x) => /Still working through earlier messages/.test(x)).length, 1, 'told once');
  assert.equal(sent.filter((x) => !/Still working through/.test(x)).length, 10, 'the running turn and nine waiting ones are answered');
});

test('/stop also drops the messages waiting behind the turn, and says how many', async (t) => {
  const { o, sent } = setup(); t.after(() => o.shutdown());
  const turns = [o.handle(dm('1', 'SLOW first')), o.handle(dm('1', 'then one')), o.handle(dm('1', 'then two'))];
  await new Promise((r) => setTimeout(r, 300));
  await o.handle(dm('1', '/stop'));
  await Promise.all(turns);
  assert.deepEqual(sent.map((s) => s.text), ['Stopped. 2 waiting messages dropped.']);
  sent.length = 0;
  await o.handle(dm('1', 'after'));
  assert.equal(sent.length, 1, 'the chat answers again');
  assert.doesNotMatch(sent[0].text, /then/);
});

test('an injected turn is held to the same cap as a chat\'s own messages', async (t) => {
  const { o, sent } = setup(); t.after(() => o.shutdown());
  const turns = Array.from({ length: 14 }, (_, n) => o.injectTurn('telegram:1', n === 0 ? 'SLOW first' : `again ${n}`, true));
  assert.equal(o.queueFull('telegram:1'), true);
  await Promise.all(turns);
  assert.equal(sent.length, 10, 'the running turn and nine waiting ones; the rest refused');
});

test('/new drops the waiting messages too, and /stop with nothing running says nothing ran', async (t) => {
  const { o, sent } = setup(); t.after(() => o.shutdown());
  assert.equal((await (async () => { await o.handle(dm('2', '/stop')); return sent.at(-1)?.text; })()), 'Nothing running.');
  sent.length = 0;
  const turns = [o.handle(dm('1', 'SLOW first')), o.handle(dm('1', 'then one'))];
  await new Promise((r) => setTimeout(r, 300));
  await o.handle(dm('1', '/new'));
  await Promise.all(turns);
  assert.match(sent.map((s) => s.text).join('\n'), /^New session [0-9a-f]{8} started\. 1 waiting message dropped\.$/m);
  assert.ok(!sent.some((s) => /then one/.test(s.text)));
});

test('an answer holding a Unicode line separator (U+2028) arrives whole, and the turn ends', async (t) => {
  const { o, sent } = setup(); t.after(() => o.shutdown());
  await o.handle(dm('1', 'SEPARATOR please'));
  assert.equal(sent.at(-1)?.text, 'line one\u2028line two');
});

test('a print-mode CLI that gives no output is reported at half the stall time and stopped at all of it', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000, turn_stall_minutes: 0.01 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-orch-')), bins: { 'claude-code': FAKE }, stallTickMs: 50 });
  t.after(() => o.shutdown());
  await o.handle(dm('1', 'HANG forever'));
  assert.match(sent[0], /^Nothing new from the agent for \d+ minutes\. It may be stuck/);
  assert.match(sent.at(-1)!, /gave no output for 0\.01 minutes, so Angelia stopped it/);
  sent.length = 0;
  await o.handle(dm('1', 'hello again'));
  assert.match(sent.at(-1)!, /hello again$/, 'the next message gets a fresh process and an answer');
  // The stop line is in the agent's preface now (it is told what the chat was told in its name), not said again.
  assert.ok(!sent.some((x) => x.startsWith('The agent gave no output')));
  assert.match(sent.at(-1)!, /· angelia\] The agent gave no output for 0\.01 minutes, so Angelia stopped it/);
});

test('a CLI that keeps writing lines with no text is working, not stalled', async (t) => {
  // The clock is the test's: it moves 240 ms (40% of the 0.6 s stall time) only once the CLI wrote a line
  // at the current time, so the CLI is never silent for half the stall time, on a slow machine as on a fast
  // one, and the turn lasts longer than all of it. Real time, the fake's start alone could pass half the
  // stall time on a cold or loaded machine (seen in a release check, and on a first run here).
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const go = join(mkdtempSync(join(tmpdir(), 'angelia-quiet-')), 'go');
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000, turn_stall_minutes: 0.01 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-orch-')), bins: { 'claude-code': FAKE }, stallTickMs: 20, monoNow: () => Date.now(), env: { ...process.env, FAKE_CLAUDE_QUIET_GO: go } });
  t.after(() => o.shutdown());
  const brains = (o as unknown as { brains: Map<string, { lastOutputAt?: number }> }).brains;
  // A line since the clock last moved. Not a Date deadline: that clock stands still.
  const line = async () => { for (let i = 0; i < 3000 && brains.get('telegram:1')?.lastOutputAt !== Date.now(); i++) await new Promise((r) => setTimeout(r, 10)); };
  const turn = o.handle(dm('1', 'QUIETWORK please'));
  for (let i = 0; i < 4; i++) { await line(); t.mock.timers.tick(240); }
  await line();
  writeFileSync(go, '');
  await turn;
  assert.deepEqual(sent, ['worked quietly'], '960 ms of work with no text: no stall line, and the answer');
});
