import { LINES } from '../src/core/lines.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { denyMessage, parseDenyReason } from '../src/core/deliver/text.js';
import { AsksFile } from '../src/core/session/asks-file.js';
import { HOOK_GIVE_UP_MS } from '../src/brain/tui-permissions.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const dm = (text: string, extra: Partial<Inbound> = {}): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [], at: Date.now(), ...extra });
const ID = (n: number) => `abcdef${String(n).padStart(2, '0')}-0000-4000-8000-000000000000`;

test('deny reasons: "no <id> <reason>", and a bare "no, <reason>" for a reply', () => {
  assert.deepEqual(parseDenyReason('no abcdef01 use the staging database'), { id: 'abcdef01', reason: 'use the staging database' });
  assert.deepEqual(parseDenyReason('n abcdef01: not this week'), { id: 'abcdef01', reason: 'not this week' });
  assert.deepEqual(parseDenyReason('No, too risky'), { reason: 'too risky' });
  assert.deepEqual(parseDenyReason('לא, עוד לא'), { reason: 'עוד לא' });
  assert.equal(parseDenyReason('no abcdef01'), null, 'no reason: the plain answer');
  assert.equal(parseDenyReason('nothing to add'), null);
  assert.equal(parseDenyReason('No problem go ahead'), null, 'no comma or colon: no refusal');
  assert.equal(parseDenyReason('no problem, go ahead'), null);
  assert.deepEqual(parseDenyReason('no: wrong branch'), { reason: 'wrong branch' });
  assert.equal(denyMessage('use\n the  staging db'), 'Denied by the owner, who said: "use the staging db"');
});

/** Profile `a` (ask all) on a DM, or on a group (`group`: chat -100, owner u1, everyone may talk). The
 *  brain asks for `requests` (an id, a command, a tool) in its first turn only, then waits until each is
 *  answered before it ends the turn. Every send gets a message id <rig>-m1, <rig>-m2... */
function rig(requests: { id: string; cmd: string; tool?: string }[], stateDir = mkdtempSync(join(tmpdir(), 'angelia-asks-')), o2: { backend?: string; group?: boolean } = {}) {
  const chat = o2.group ? '-100' : '1';
  const cfg = Config.parse({
    profiles: { a: { cwd: here, permissions: 'ask', ...(o2.backend ? { backend: o2.backend } : {}) } },
    routes: [o2.group ? { platform: 'telegram', chat: -100, profile: 'a', owners: ['u1'], allow_from: ['*'], mention: 'any' } : { platform: 'telegram', chat: 1, profile: 'a' }],
    defaults: { max_out_per_min: 1000 },
  });
  const sent: { id: string; text: string }[] = [], logs: string[] = [];
  let m = 0;
  const tag = Math.random().toString(36).slice(2, 7);
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { const id = `${tag}-m${++m}`; sent.push({ id, text }); return { id, at: Date.now() }; } } },
    { stateDir, log: (l: string) => logs.push(l), bareAnswerMinMs: 0 });
  const given: { id: string; allow: boolean; message?: string }[] = [];
  const pending = new Set<string>();
  let turns = 0;
  const brain = {
    alive: true, lastUsedAt: 0, pendingPermissionCount: 0, version: '', on() { return this; }, start() {}, kill() {}, async release() {}, async stop() {},
    hasPendingPermission: (id: string) => [...pending].some((p) => p.startsWith(id)),
    answerPermission: (id: string, allow: boolean, how: { message?: string } = {}) => {
      const full = [...pending].find((p) => p.startsWith(id));
      if (!full) return false;
      pending.delete(full);
      given.push({ id: full, allow, ...(how.message ? { message: how.message } : {}) });
      return true;
    },
    async *turn() {
      if (turns++ === 0) for (const r of requests) { pending.add(r.id); yield { kind: 'permission', id: r.id, tool: r.tool ?? 'Bash', preview: r.cmd, request: { tool: r.tool ?? 'Bash', input: { command: r.cmd } }, input: { command: r.cmd } }; }
      while (pending.size) await new Promise((res) => setTimeout(res, 20));
      yield { kind: 'result', text: 'done', isError: false };
    },
  };
  (o as unknown as { brains: Map<string, unknown> }).brains.set(`telegram:${chat}`, brain);
  const asked = () => sent.filter((s) => s.text.includes('🔐'));
  return { o, sent, logs, given, asked, stateDir, pending, chat };
}

const settle = () => new Promise((r) => setTimeout(r, 120));

test('"no <id> <reason>": the agent hears the reason, and the decision log keeps it', async (t) => {
  const r = rig([{ id: ID(1), cmd: 'rm -rf build' }]); t.after(() => r.o.shutdown());
  const p = r.o.handle(dm('clean up'));
  await settle();
  await r.o.handle(dm('no abcdef01 keep the build folder, delete only dist'));
  await p;
  assert.deepEqual(r.given, [{ id: ID(1), allow: false, message: 'Denied by the owner, who said: "keep the build folder, delete only dist"' }]);
  await r.o.handle(dm('/log'));
  assert.match(r.sent.at(-1)!.text, /denied \(by the owner in the chat\) · Bash: rm -rf build · reason: keep the build folder, delete only dist/);
});

test('a reply "no, <reason>" to the request\'s line denies it with the reason; the same words elsewhere are a message', async (t) => {
  const r = rig([{ id: ID(1), cmd: 'git push' }]); t.after(() => r.o.shutdown());
  const p = r.o.handle(dm('ship it'));
  await settle();
  const line = r.asked()[0];
  await r.o.handle(dm('No, run the tests first', { reply: { id: line.id, ours: true } }));
  await p;
  assert.deepEqual(r.given, [{ id: ID(1), allow: false, message: 'Denied by the owner, who said: "run the tests first"' }]);
});

test('a reason from someone who is not an owner answers nothing', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'whatsapp', chat: 'g@g.us', profile: 'a', owners: ['u1'], allow_from: ['*'] }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { whatsapp: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-asks-')) });
  t.after(() => o.shutdown());
  let answered = false;
  (o as unknown as { brains: Map<string, unknown> }).brains.set('whatsapp:g@g.us', {
    alive: true, hasPendingPermission: () => true, answerPermission: () => { answered = true; return true; }, on() { return this; }, async stop() {}, async release() {},
  });
  (o as any).asks.set('whatsapp:g@g.us', new Map([[ID(1), { id: ID(1), tool: 'Bash', preview: 'ls', at: new Date().toISOString() }]]));
  await o.handle({ platform: 'whatsapp', chat: 'g@g.us', sender: 'x', text: 'no abcdef01 because I say so', isGroup: true, mentioned: true, media: [] });
  assert.equal(answered, false);
  assert.equal(sent.at(-1), 'Only an owner of this chat can do that.');
});

test('the same request in one turn: joined to the open one, at most 3, the count said on a line and in the receipt, each logged', async (t) => {
  const reqs = [1, 2, 3, 4, 5].map((n) => ({ id: ID(n), cmd: 'npm publish' }));
  const r = rig([...reqs, { id: ID(6), cmd: 'npm test' }]); t.after(() => r.o.shutdown());
  const p = r.o.handle(dm('release'));
  await settle();
  // 01 asked; 02-04 joined to it; 05 past the cap, asked on its own; 06 another command.
  assert.deepEqual(r.asked().map((x) => /request (\w+)/.exec(x.text)![1]), ['abcdef01', 'abcdef05', 'abcdef06']);
  const counts = r.sent.filter((x) => x.text.startsWith('The agent asked the same again')).map((x) => /stands for (\d) /.exec(x.text)![1]);
  assert.deepEqual(counts, ['2', '3', '4']);
  assert.ok(r.logs.some((l) => l === 'permission not joined key=telegram:1 id=abcdef05 to=abcdef01: 3 joined already, asked on its own'), r.logs.join('\n'));
  await r.o.handle(dm('yes abcdef01'));
  await settle();
  assert.ok(r.sent.some((x) => x.text === 'Allowed with request abcdef01: 3 identical requests joined to it (4 in all).'), r.sent.map((x) => x.text).join(' | '));
  await r.o.handle(dm('no abcdef05'));
  await r.o.handle(dm('no abcdef06'));
  await p;
  assert.deepEqual(r.given.map((g) => [g.id.slice(0, 8), g.allow]), [['abcdef01', true], ['abcdef02', true], ['abcdef03', true], ['abcdef04', true], ['abcdef05', false], ['abcdef06', false]]);
  await r.o.handle(dm('/log 20'));
  const log = r.sent.at(-1)!.text;
  assert.equal((log.match(/allowed \(by the owner in the chat, joined to request abcdef01\)/g) ?? []).length, 3, log);
});

test('the open request answered in the pane: the ones joined to it are asked on their own, and answer like any other', async (t) => {
  const r = rig([{ id: ID(1), cmd: 'npm publish' }, { id: ID(2), cmd: 'npm publish' }]); t.after(() => r.o.shutdown());
  const p = r.o.handle(dm('release'));
  await settle();
  r.pending.delete(ID(1));
  (r.o as unknown as { answered(k: string, id: string, allow: boolean, by: string): void }).answered('telegram:1', ID(1), true, 'terminal');
  await settle();
  assert.match(r.asked().at(-1)!.text, /request abcdef02/);
  await r.o.handle(dm('yes abcdef02'));
  await p;
  assert.deepEqual(r.given, [{ id: ID(2), allow: true }]);
});

test('a reason on pi, grok or agy: the denial goes, and the chat hears the reason did not', async (t) => {
  const r = rig([{ id: ID(1), cmd: 'rm -rf build' }], undefined, { backend: 'pi' }); t.after(() => r.o.shutdown());
  const p = r.o.handle(dm('clean'));
  await settle();
  await r.o.handle(dm('no abcdef01 keep build'));
  await p;
  assert.equal(r.given[0].allow, false);
  assert.ok(r.sent.some((x) => x.text === 'Denied. The reason was not passed on: pi takes no words with a no, so the agent heard a plain denial.'), r.sent.map((x) => x.text).join(' | '));
});

/** A request open at a stop: the daemon's own stop (beforeStop, then shutdown) with the brain kept. */
async function stopWithOpen(reqs: { id: string; cmd: string }[], o2: { group?: boolean } = {}) {
  const first = rig(reqs, undefined, o2);
  const p = first.o.handle(dm('deploy it', o2.group ? { chat: '-100', isGroup: true, mentioned: true } : {}));
  await settle();
  const line = first.asked()[0];
  await first.o.beforeStop();
  await first.o.shutdown();
  const file = join(first.stateDir, 'kept', 'asks.json');
  const kept = JSON.parse(readFileSync(file, 'utf8'));
  // The turn the stop let go of ends now: nothing it does is written any more.
  first.pending.clear();
  await p.catch(() => {});
  return { first, line, file, kept };
}

test('a request open at a restart: kept on disk through the stop, offered again by the pane, its first line still answers it', async (t) => {
  const { first, line, file, kept } = await stopWithOpen([{ id: ID(1), cmd: 'deploy' }]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(kept.asks.length, 1);
  assert.deepEqual(kept.asks[0].lines, [line.id]);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), kept, 'the turn that ended after the stop changed nothing');

  const again = rig([{ id: ID(1), cmd: 'deploy' }], first.stateDir); t.after(() => again.o.shutdown());
  const q = again.o.handle(dm('(adopted turn)'));
  await settle();
  const said = again.asked();
  assert.equal(said.length, 1);
  assert.ok(said[0].text.startsWith(LINES.en.stillWaiting()), said[0].text);
  assert.ok(again.logs.some((l) => l === 'permission offered again after a restart key=telegram:1 id=abcdef01: joined to its first line'), again.logs.join('\n'));
  await again.o.handle(dm('yes', { reply: { id: line.id, ours: true } }));
  await q;
  assert.deepEqual(again.given, [{ id: ID(1), allow: true }]);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).asks, [], 'answered: gone from the file');
});

test('after a restart, before the pane offers it again: a reply to its line is told too late, not passed to the agent', async (t) => {
  const { first, line } = await stopWithOpen([{ id: ID(1), cmd: 'deploy' }]);
  const cfg = Config.parse({ profiles: { a: { cwd: here, permissions: 'ask' } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: first.stateDir });
  t.after(() => o.shutdown());
  let typed = false;
  (o as unknown as { brains: Map<string, unknown> }).brains.set('telegram:1', { alive: true, hasPendingPermission: () => false, answerPermission: () => false, on() { return this; }, async stop() {}, async release() {}, async *turn() { typed = true; yield { kind: 'result', text: 'x', isError: false }; } });
  await o.handle(dm('yes', { reply: { id: line.id, ours: true } }));
  assert.equal(sent.at(-1), LINES.en.lateAnswer());
  assert.equal(typed, false);
});

test('a kept id that now asks for something else is asked as new, never joined to the old line', async (t) => {
  const { first, line } = await stopWithOpen([{ id: ID(1), cmd: 'deploy' }]);
  const again = rig([{ id: ID(1), cmd: 'rm -rf /', tool: 'Bash' }], first.stateDir); t.after(() => again.o.shutdown());
  const q = again.o.handle(dm('(adopted turn)'));
  await settle();
  assert.ok(!again.asked()[0].text.startsWith(LINES.en.stillWaiting()), again.asked()[0].text);
  assert.ok(again.logs.some((l) => l === 'permission under a kept id asks something else key=telegram:1 id=abcdef01: asked as new'), again.logs.join('\n'));
  // A reply to the old line answers nothing now: it is a message, queued behind the running turn.
  const msg = again.o.handle(dm('yes', { reply: { id: line.id, ours: true } }));
  await settle();
  assert.deepEqual(again.given, []);
  again.pending.clear();
  await Promise.all([q, msg]);
});

test('a kept request in a group: a non-owner\'s reply to its line answers nothing; a no-bare-word mark is kept', async (t) => {
  const { first, kept } = await stopWithOpen([{ id: ID(1), cmd: 'deploy' }], { group: true });
  // Mark it as taking no bare word, as a request beside one that ended unanswered is.
  kept.asks[0].noBare = true;
  writeFileSync(join(first.stateDir, 'kept', 'asks.json'), JSON.stringify(kept));
  const again = rig([{ id: ID(1), cmd: 'deploy' }], first.stateDir, { group: true }); t.after(() => again.o.shutdown());
  const q = again.o.handle(dm('(adopted turn)', { chat: '-100', isGroup: true, mentioned: true }));
  await settle();
  const old = kept.asks[0].lines[0];
  // A non-owner's word is a message: queued behind the running turn, never an answer.
  const msg = again.o.handle(dm('yes', { chat: '-100', isGroup: true, mentioned: true, sender: 'x', reply: { id: old, ours: true } }));
  await settle();
  assert.deepEqual(again.given, [], 'a non-owner');
  await again.o.handle(dm('yes', { chat: '-100', isGroup: true, mentioned: true }));
  assert.deepEqual(again.given, [], 'a bare word: the mark held through the restart');
  assert.ok(JSON.parse(readFileSync(join(first.stateDir, 'kept', 'asks.json'), 'utf8')).asks[0].noBare);
  await again.o.handle(dm('yes abcdef01', { chat: '-100', isGroup: true, mentioned: true }));
  await Promise.all([q, msg]);
  assert.deepEqual(again.given, [{ id: ID(1), allow: true }]);
});

test('kept requests older than the hook\'s wait are dropped at the start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-asks-'));
  const f = new AsksFile(dir);
  const base = { key: 'telegram:1', tool: 'Bash', preview: 'x', local: 0, lines: ['m1'] };
  f.save([{ ...base, id: 'old', at: new Date(Date.now() - HOOK_GIVE_UP_MS - 1000).toISOString() }, { ...base, id: 'new', at: new Date().toISOString() }]);
  assert.deepEqual(new AsksFile(dir).load().map((a) => a.id), ['new']);
});

test('the open request times out: the ones joined to it are denied with it, never left waiting', async (t) => {
  const r = rig([{ id: ID(1), cmd: 'npm publish' }, { id: ID(2), cmd: 'npm publish' }]); t.after(() => r.o.shutdown());
  const p = r.o.handle(dm('release'));
  await settle();
  r.pending.delete(ID(1)); // the brain's own clock denied it
  (r.o as unknown as { answered(k: string, id: string, allow: boolean, by: string): void }).answered('telegram:1', ID(1), false, 'timeout');
  await p;
  assert.deepEqual(r.given, [{ id: ID(2), allow: false }]);
});

test('"No problem go ahead" as a reply to the request is no answer at all: it goes to the agent as a message', async (t) => {
  const r = rig([{ id: ID(1), cmd: 'git push' }]); t.after(() => r.o.shutdown());
  const p = r.o.handle(dm('ship it'));
  await settle();
  const msg = r.o.handle(dm('No problem go ahead', { reply: { id: r.asked()[0].id, ours: true } }));
  await settle();
  assert.deepEqual(r.given, []);
  r.pending.clear();
  await Promise.all([p, msg]);
});

test('two requests with no input that share a preview are each asked: nothing joins them', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here, permissions: 'ask' } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [], logs: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-asks-')), log: (l) => logs.push(l) });
  t.after(() => o.shutdown());
  (o as unknown as { brains: Map<string, unknown> }).brains.set('telegram:1', {
    alive: true, lastUsedAt: 0, pendingPermissionCount: 0, version: '', on() { return this; }, start() {}, kill() {}, async release() {}, async stop() {},
    hasPendingPermission: () => true, answerPermission: () => true,
    async *turn() {
      for (const n of [1, 2]) yield { kind: 'permission', id: ID(n), tool: 'edit', preview: 'a file change' };
      yield { kind: 'result', text: 'done', isError: false };
    },
  });
  await o.handle(dm('go'));
  assert.equal(sent.filter((x) => x.includes('🔐')).length, 2, sent.join(' | '));
  assert.ok(!logs.some((l) => l.startsWith('permission joined')));
});

test('after a restart, before the pane offers a kept request again: a bare word is not passed on; beside an open one it asks which', async (t) => {
  const { first } = await stopWithOpen([{ id: ID(1), cmd: 'deploy' }]);
  const cfg = Config.parse({ profiles: { a: { cwd: here, permissions: 'ask' } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: first.stateDir, bareAnswerMinMs: 0 });
  t.after(() => o.shutdown());
  let typed = false;
  (o as unknown as { brains: Map<string, unknown> }).brains.set('telegram:1', { alive: true, hasPendingPermission: () => false, answerPermission: () => false, on() { return this; }, async stop() {}, async release() {}, async *turn() { typed = true; yield { kind: 'result', text: 'x', isError: false }; } });
  await o.handle(dm('yes'));
  assert.equal(sent.at(-1), LINES.en.keptNotAgain());
  assert.equal(typed, false);
});

test('after a restart, before the pane offers a kept request again: a Hebrew chat is told so in Hebrew', async (t) => {
  const { first } = await stopWithOpen([{ id: ID(1), cmd: 'deploy' }]);
  const cfg = Config.parse({ profiles: { a: { cwd: here, permissions: 'ask', language: 'he' } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: first.stateDir, bareAnswerMinMs: 0 });
  t.after(() => o.shutdown());
  let typed = false;
  (o as unknown as { brains: Map<string, unknown> }).brains.set('telegram:1', { alive: true, hasPendingPermission: () => false, answerPermission: () => false, on() { return this; }, async stop() {}, async release() {}, async *turn() { typed = true; yield { kind: 'result', text: 'x', isError: false }; } });
  await o.handle(dm('yes'));
  assert.equal(sent.at(-1), LINES.he.keptNotAgain());
  assert.equal(typed, false);
});
