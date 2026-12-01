import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { denyMessage, parseDenyReason, STILL_WAITING_LINE } from '../src/core/deliver/text.js';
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
  assert.equal(denyMessage('use\n the  staging db'), 'Denied by the owner, who said: "use the staging db"');
});

/** Profile `a` (ask all) on a DM. The brain asks for `requests` (each an id and a command), then waits
 *  until each is answered before it ends the turn. Every send gets a message id m1, m2... */
function rig(requests: { id: string; cmd: string }[], stateDir = mkdtempSync(join(tmpdir(), 'angelia-asks-'))) {
  const cfg = Config.parse({ profiles: { a: { cwd: here, permissions: 'ask' } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: { id: string; text: string }[] = [], logs: string[] = [];
  let m = 0;
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { const id = `m${++m}`; sent.push({ id, text }); return { id, at: Date.now() }; } } },
    { stateDir, log: (l: string) => logs.push(l), bareAnswerMinMs: 0 });
  const given: { id: string; allow: boolean; message?: string }[] = [];
  const pending = new Set<string>();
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
      for (const r of requests) { pending.add(r.id); yield { kind: 'permission', id: r.id, tool: 'Bash', preview: r.cmd, request: { tool: 'Bash', input: { command: r.cmd } } }; }
      while (pending.size) await new Promise((res) => setTimeout(res, 20));
      yield { kind: 'result', text: 'done', isError: false };
    },
  };
  (o as unknown as { brains: Map<string, unknown> }).brains.set('telegram:1', brain);
  const asked = () => sent.filter((s) => s.text.includes('🔐'));
  return { o, sent, logs, given, asked, stateDir, pending };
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
  await o.handle({ platform: 'whatsapp', chat: 'g@g.us', sender: 'x', text: 'no abcdef01 because I say so', isGroup: true, mentioned: true, media: [] });
  assert.equal(answered, false);
  assert.equal(sent.at(-1), 'Only an owner of this chat can do that.');
});

test('the same request twice: one line, and one answer answers both', async (t) => {
  const r = rig([{ id: ID(1), cmd: 'npm publish' }, { id: ID(2), cmd: 'npm publish' }, { id: ID(3), cmd: 'npm test' }]); t.after(() => r.o.shutdown());
  const p = r.o.handle(dm('release'));
  await settle();
  assert.equal(r.asked().length, 2, r.asked().map((s) => s.text).join(' | '));
  assert.ok(r.logs.some((l) => l === 'permission joined key=telegram:1 id=abcdef02 to=abcdef01: the same request is open'), r.logs.join('\n'));
  await r.o.handle(dm('yes abcdef01'));
  await r.o.handle(dm('no abcdef03'));
  await p;
  assert.deepEqual(r.given.map((g) => [g.id, g.allow]), [[ID(1), true], [ID(2), true], [ID(3), false]]);
});

test('a request open at a restart: kept on disk, offered again by the pane, its first line still answers it', async (t) => {
  const first = rig([{ id: ID(1), cmd: 'deploy' }]);
  const p = first.o.handle(dm('deploy it'));
  await settle();
  const line = first.asked()[0];
  const file = join(first.stateDir, 'kept', 'asks.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const kept = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(kept.asks.length, 1);
  assert.deepEqual(kept.asks[0].lines, [line.id]);
  // The daemon goes; the pane's hook still waits. A new daemon reads the file.
  (first.o as unknown as { brains: Map<string, unknown> }).brains.delete('telegram:1');
  first.pending.clear();
  await first.o.shutdown();
  await p.catch(() => {});

  const again = rig([{ id: ID(1), cmd: 'deploy' }], first.stateDir); t.after(() => again.o.shutdown());
  const q = again.o.handle(dm('(adopted turn)'));
  await settle();
  const said = again.asked();
  assert.equal(said.length, 1);
  assert.ok(said[0].text.startsWith(STILL_WAITING_LINE), said[0].text);
  assert.ok(again.logs.some((l) => l === 'permission offered again after a restart key=telegram:1 id=abcdef01: joined to its first line'), again.logs.join('\n'));
  // A swipe-reply "yes" to the line sent before the restart.
  await again.o.handle(dm('yes', { reply: { id: line.id, ours: true } }));
  await q;
  assert.deepEqual(again.given, [{ id: ID(1), allow: true }]);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).asks, [], 'answered: gone from the file');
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
