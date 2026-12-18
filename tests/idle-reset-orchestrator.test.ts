import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { projectFolder } from '../src/brain/transcripts.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const H = 3_600_000;
const KEY = 'telegram:1';
const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });
const BRIEF = /\[Angelia: this is a new session of this chat, because it was idle for 13 h\.[^\]]*\]\n> Owner, \d\d:\d\d:\n> hello\n/;

function rig(state: string, defaults: Record<string, unknown> = { idle_new_hours: 12 }) {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000, ...defaults } });
  const sent: string[] = [], logs: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: state, bins: { 'claude-code': FAKE }, transcripts: mkdtempSync(join(tmpdir(), 'angelia-projects-')), log: (l) => logs.push(l) });
  return { o, sent, logs };
}
type Inner = {
  map: { getActive(k: string): { id: string; last_used_at: string } | undefined; write(): void };
  brains: Map<string, { openTaskCount?: () => number }>;
};
const inner = (o: Orchestrator) => o as unknown as Inner;
const sid = (o: Orchestrator) => inner(o).map.getActive(KEY)!.id;
/** Make the chat's active session look idle for `h` hours, on disk too (recordTurn stamps the real time). */
const idle = (o: Orchestrator, h: number) => { const m = inner(o).map; m.getActive(KEY)!.last_used_at = new Date(Date.now() - h * H).toISOString(); m.write(); };
const state = () => mkdtempSync(join(tmpdir(), 'angelia-idle-'));
const resets = (logs: string[]) => logs.filter((l) => l.startsWith('idle reset key='));

test('an idle turn gets a new session whose first turn carries the chat brief; the chat sees only the answer', async (t) => {
  const { o, sent, logs } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  idle(o, 13);
  await o.handle(dm('next'));
  assert.notEqual(sid(o), old);
  const last = sent.at(-1)!;
  assert.ok(last.startsWith('echo: '), last);
  assert.match(last, BRIEF);
  assert.match(last, /\[End of the earlier messages\.\]/);
  assert.deepEqual(sent.slice(0, -1).filter((s) => /new session|idle/i.test(s)), []);
  assert.equal(resets(logs).length, 1, logs.join('\n'));
  assert.match(resets(logs)[0], /^idle reset key=telegram:1 idle=13(\.0)?h old=\w{8} new=\w{8} brief=2$/);
  await o.handle(dm('again'));
  assert.doesNotMatch(sent.at(-1)!, /new session of this chat/);
  assert.equal(resets(logs).length, 1);
});

test('before the limit, and with the setting off, nothing changes', async (t) => {
  const on = rig(state()); t.after(() => on.o.shutdown());
  await on.o.handle(dm('hello'));
  const a = sid(on.o);
  idle(on.o, 11);
  await on.o.handle(dm('next'));
  assert.equal(sid(on.o), a);
  assert.deepEqual(resets(on.logs), []);
  const off = rig(state(), {}); t.after(() => off.o.shutdown());
  await off.o.handle(dm('hello'));
  const b = sid(off.o);
  idle(off.o, 13);
  await off.o.handle(dm('next'));
  assert.equal(sid(off.o), b);
});

test('session_brief: false: the new session starts with no brief', async (t) => {
  const { o, sent, logs } = rig(state(), { idle_new_hours: 12, session_brief: false }); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  idle(o, 13);
  await o.handle(dm('next'));
  assert.notEqual(sid(o), old);
  assert.doesNotMatch(sent.at(-1)!, /new session of this chat/);
  assert.match(resets(logs)[0], / brief=0$/);
});

test('an open background task skips the reset', async (t) => {
  const { o, logs } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  inner(o).brains.get(KEY)!.openTaskCount = () => 1;
  idle(o, 13);
  await o.handle(dm('next'));
  assert.equal(sid(o), old);
  assert.ok(logs.includes('idle reset skipped key=telegram:1 reason=open-task'), logs.join('\n'));
});

test('/status does not count as a turn, and shows the setting to an owner', async (t) => {
  const { o, sent } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  idle(o, 13);
  await o.handle(dm('/status'));
  assert.match(sent.at(-1)!, /Idle reset after 12 h\./);
  await o.handle(dm('next'));
  assert.notEqual(sid(o), old);
});

test('/resume of an old session does not idle-reset it on the next message', async (t) => {
  const { o, logs } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const a = sid(o);
  idle(o, 72);
  await o.handle(dm('/new'));
  await o.handle(dm('in b'));
  await o.handle(dm(`/resume ${a.slice(0, 8)}`));
  assert.equal(sid(o), a);
  await o.handle(dm('continue'));
  assert.equal(sid(o), a);
  assert.deepEqual(resets(logs), []);
});

test('a restart keeps the idle measure', async () => {
  const dir = state();
  const one = rig(dir);
  await one.o.handle(dm('hello'));
  idle(one.o, 13);
  await one.o.shutdown();
  const two = rig(dir);
  try {
    await two.o.handle(dm('next'));
    assert.equal(resets(two.logs).length, 1, two.logs.join('\n'));
    assert.match(two.sent.at(-1)!, BRIEF);
  } finally { await two.o.shutdown(); }
});

test('a turn that fails still counts as use, and its message is kept for the brief', async (t) => {
  const { o, logs } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  idle(o, 13);
  await o.handle(dm('please CRASH'));
  assert.notEqual(sid(o), old);
  // The failed turn moved the clock: the next message makes no second reset.
  await o.handle(dm('continue'));
  assert.equal(resets(logs).length, 1, logs.join('\n'));
  const kept = (o as unknown as { recent: { of(k: string): { text: string }[] } }).recent.of(KEY).map((x) => x.text);
  assert.ok(kept.includes('please CRASH'), kept.join('|'));
});

test('/model and other overrides count as use: an override set after a long idle is kept', async (t) => {
  const { o } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  idle(o, 13);
  (o as unknown as { map: { setOverride(k: string, x: { model: string }): void } }).map.setOverride(KEY, { model: 'opus' });
  await o.handle(dm('next'));
  assert.equal(sid(o), old);
});

test('the brief reason is kept on the new row: a restart before its first answer still sends the brief', async () => {
  const dir = state();
  const one = rig(dir);
  await one.o.handle(dm('hello'));
  idle(one.o, 13);
  await (one.o as unknown as { idleReset(k: string, n: string): Promise<unknown> }).idleReset(KEY, 'a');
  const fresh = inner(one.o).map.getActive(KEY) as { brief?: string };
  assert.equal(fresh.brief, 'it was idle for 13 h');
  await one.o.shutdown();
  const two = rig(dir);
  try {
    await two.o.handle(dm('next'));
    assert.match(two.sent.at(-1)!, BRIEF);
    assert.equal((inner(two.o).map.getActive(KEY) as { brief?: string }).brief, undefined);
  } finally { await two.o.shutdown(); }
});

test('a chat whose CLI is missing is not reset', async () => {
  const dir = state();
  const one = rig(dir);
  await one.o.handle(dm('hello'));
  const old = sid(one.o);
  idle(one.o, 13);
  await one.o.shutdown();
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000, idle_new_hours: 12 } });
  const logs: string[] = [];
  const two = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: dir, bins: { 'claude-code': FAKE }, log: (l) => logs.push(l) });
  (two as unknown as { binFor(): undefined }).binFor = () => undefined;
  try {
    await two.handle(dm('next'));
    assert.deepEqual(resets(logs), [], logs.join('\n'));
    assert.equal(sid(two), old);
  } finally { await two.shutdown(); }
});

test('with no live session, a tmux pane whose transcript is at work or unreadable skips the reset', async (t) => {
  const projects = mkdtempSync(join(tmpdir(), 'angelia-projects-'));
  const cfg = Config.parse({ profiles: { a: { cwd: here, tui: true } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000, idle_new_hours: 12 } });
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: state(), bins: { 'claude-code': FAKE }, transcripts: projects, log: () => {} });
  t.after(() => o.shutdown());
  type Pool = { paneWorkOpen(k: string, r: unknown, now?: number): string | undefined };
  const m = (o as unknown as { map: { startNew(k: string, l: string, b: string): { id: string; started: boolean }; recordTurn(k: string, id: string): void } }).map;
  const row = m.startNew(KEY, '', 'claude-code');
  m.recordTurn(KEY, row.id);
  const pool = (o as unknown as { pool: Pool }).pool;
  // No transcript at all: nothing open.
  assert.equal(pool.paneWorkOpen(KEY, row), undefined);
  const dir = join(projects, projectFolder(here));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${row.id}.jsonl`);
  writeFileSync(file, '{"type":"user"}\n');
  assert.match(pool.paneWorkOpen(KEY, row) ?? '', /written in the last minutes/);
  const live = pool as unknown as { paneWritingNow(k: string, r: unknown): string | undefined };
  assert.match(live.paneWritingNow(KEY, row) ?? '', /written in the last minutes/);
  const old = new Date(Date.now() - 2 * H);
  utimesSync(file, old, old);
  assert.equal(pool.paneWorkOpen(KEY, row), undefined);
  assert.equal(live.paneWritingNow(KEY, row), undefined);
  // A transcript in another project folder is found too.
  rmSync(file);
  const other = join(projects, '-some-other-folder');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, `${row.id}.jsonl`), '{"type":"user"}\n');
  assert.match(live.paneWritingNow(KEY, row) ?? '', /written in the last minutes/);
});

test('a tmux transcript written since the last chat turn counts as use (work in the Claude app)', async (t) => {
  const projects = mkdtempSync(join(tmpdir(), 'angelia-projects-'));
  const cfg = Config.parse({ profiles: { a: { cwd: here, tui: true } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000, idle_new_hours: 12 } });
  const logs: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: state(), bins: { 'claude-code': FAKE }, transcripts: projects, log: (l) => logs.push(l) });
  t.after(() => o.shutdown());
  const m = (o as unknown as { map: { startNew(k: string, l: string, b: string): { id: string }; recordTurn(k: string, id: string): void } }).map;
  const row = m.startNew(KEY, '', 'claude-code');
  m.recordTurn(KEY, row.id);
  idle(o, 13);
  const dir = join(projects, projectFolder(here));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${row.id}.jsonl`);
  writeFileSync(file, '{"type":"user"}\n');
  const hourAgo = new Date(Date.now() - H);
  utimesSync(file, hourAgo, hourAgo);
  const reset = (o as unknown as { idleReset(k: string, n: string): Promise<unknown> }).idleReset;
  assert.equal(await reset.call(o, KEY, 'a'), undefined);
  assert.equal(sid(o), row.id);
  assert.deepEqual(resets(logs), []);
  // Unreadable and old: kept too, as nobody can tell what is open.
  const old = new Date(Date.now() - 13 * H);
  utimesSync(file, old, old);
  chmodSync(file, 0o000);
  t.after(() => chmodSync(file, 0o600));
  assert.equal(await reset.call(o, KEY, 'a'), undefined);
  assert.ok(logs.some((l) => /idle reset skipped key=telegram:1 reason=pane \(its transcript could not be read\)/.test(l)), logs.join('\n'));
});

test('a /resume while the reset runs its plugin hook keeps the resumed session, with no brief', async (t) => {
  const { o, logs } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const a = sid(o);
  await o.handle(dm('/new'));
  await o.handle(dm('in b'));
  idle(o, 13);
  const io = o as unknown as { opts: { plugins?: unknown }; map: { setActive(k: string, s: string): unknown }; idleReset(k: string, n: string): Promise<unknown>; briefs: Map<string, string> };
  io.opts.plugins = { runSessionReset: async () => { io.map.setActive(KEY, a.slice(0, 8)); } };
  assert.equal(await io.idleReset(KEY, 'a'), 'moved');
  assert.equal(sid(o), a);
  assert.equal(io.briefs.has(KEY), false);
  assert.ok(logs.some((l) => l.startsWith('idle reset dropped key=telegram:1')), logs.join('\n'));
});

test('a live CLI that cannot say what it has open, or a waiting permission request, skips the reset', async (t) => {
  const { o, logs } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  const b = inner(o).brains.get(KEY)! as { openTaskCount?: () => number; noBackgroundWork?: boolean };
  b.openTaskCount = undefined;
  idle(o, 13);
  await o.handle(dm('next'));
  assert.equal(sid(o), old);
  assert.ok(logs.includes('idle reset skipped key=telegram:1 reason=open-task (this CLI cannot tell)'), logs.join('\n'));
  delete b.openTaskCount;
  Object.defineProperty(b, 'pendingPermissionCount', { get: () => 1, configurable: true });
  idle(o, 13);
  await o.handle(dm('again'));
  assert.equal(sid(o), old);
  assert.ok(logs.includes('idle reset skipped key=telegram:1 reason=permission'), logs.join('\n'));
});

test('a route sets its own limit, and /model carries to the new session', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a', idle_new_hours: 2 }], defaults: { max_out_per_min: 1000 } });
  const logs: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: state(), bins: { 'claude-code': FAKE }, transcripts: mkdtempSync(join(tmpdir(), 'angelia-projects-')), log: (l) => logs.push(l) });
  t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  (o as unknown as { map: { setOverride(k: string, x: { model: string }): void } }).map.setOverride(KEY, { model: 'opus' });
  idle(o, 3);
  await o.handle(dm('next'));
  assert.notEqual(sid(o), old);
  assert.equal((inner(o).map.getActive(KEY) as { model?: string }).model, 'opus');
  assert.equal(resets(logs).length, 1, logs.join('\n'));
});

test('a turn a plugin cancels undoes the idle reset', async (t) => {
  const { o, logs } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  idle(o, 13);
  // runTurn as a plugin's beforeTurn cancel ends it (the turn reaches no CLI).
  (o as unknown as { runTurn(): Promise<string> }).runTurn = async () => 'plugin cancelled';
  await o.handle(dm('next'));
  assert.equal(sid(o), old);
  assert.ok(logs.some((l) => l === 'idle reset undone key=telegram:1 reason=plugin cancelled'), logs.join('\n'));
});

type Priv = {
  idleReset(k: string, n: string): Promise<unknown>;
  stop(k: string): Promise<boolean>;
  newSession(k: string): Promise<string>;
  keepPost(k: string, t: string): void;
  flushPosts(k: string): void;
  running: Map<string, unknown>;
  briefs: Map<string, string>;
  opts: { plugins?: unknown };
  recent: { of(k: string): { text: string }[] };
  map: { getActive(k: string): { id: string; backend?: string; model?: string } | undefined; setOverride(k: string, x: { model: string }): void; write(): void };
};
const priv = (o: Orchestrator) => o as unknown as Priv;

test('a reset skipped for open work: that turn counts as use, so the next waits a full period', async (t) => {
  const { o, logs } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  const b = inner(o).brains.get(KEY)!;
  b.openTaskCount = () => 1;
  idle(o, 13);
  await o.handle(dm('next'));
  assert.equal(sid(o), old);
  b.openTaskCount = () => 0;
  // The held turn counted as use: the next reset waits for a full idle period again.
  await o.handle(dm('again'));
  assert.equal(sid(o), old);
  assert.deepEqual(resets(logs), []);
});

test('overrides carry only on the same CLI', async (t) => {
  const { o } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const p = priv(o);
  p.map.setOverride(KEY, { model: 'opus' });
  p.map.getActive(KEY)!.backend = 'codex';
  idle(o, 13);
  await p.idleReset(KEY, 'a');
  assert.equal(p.map.getActive(KEY)!.model, undefined);
});

test('/stop while the reset runs drops the waiting turn; /resume drops a brief not given', async (t) => {
  const { o } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const a = sid(o);
  const p = priv(o);
  idle(o, 13);
  p.opts.plugins = { runSessionReset: async () => { assert.equal(await p.stop(KEY), true); } };
  assert.equal(await p.idleReset(KEY, 'a'), 'moved');
  p.opts.plugins = undefined;
  // The new session waits, with its brief, for the next message.
  assert.notEqual(sid(o), a);
  assert.ok(p.briefs.has(KEY));
  await o.handle(dm(`/resume ${a.slice(0, 8)}`));
  assert.equal(sid(o), a);
  assert.equal(p.briefs.has(KEY), false);
});

test('/new during a turn drops the posts that turn made', async (t) => {
  const { o } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const p = priv(o);
  p.running.set(KEY, dm('x'));
  p.keepPost(KEY, 'OLD CONVERSATION POST');
  await p.newSession(KEY);
  p.running.delete(KEY);
  p.flushPosts(KEY);
  assert.deepEqual(p.recent.of(KEY).map((x) => x.text), []);
});

test('a job turn neither resets nor counts as use; session_brief false keeps no posts', async (t) => {
  const { o, logs } = rig(state(), { idle_new_hours: 12, session_brief: false }); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  idle(o, 13);
  await o.handle({ ...dm('nightly job'), sender: 'local' });
  assert.equal(sid(o), old);
  assert.deepEqual(resets(logs), []);
  priv(o).keepPost(KEY, 'a post');
  assert.deepEqual(priv(o).recent.of(KEY), []);
  await o.handle(dm('owner'));
  assert.notEqual(sid(o), old);
});

test('an undone reset puts back the brief the old session waited for', async (t) => {
  const { o, logs } = rig(state()); t.after(() => o.shutdown());
  await o.handle(dm('hello'));
  const old = sid(o);
  idle(o, 13);
  priv(o).briefs.set(KEY, 'the earlier conversation was not found on disk');
  (o as unknown as { runTurn(): Promise<string> }).runTurn = async () => 'plugin cancelled';
  await o.handle(dm('next'));
  assert.equal(sid(o), old);
  assert.equal(priv(o).briefs.get(KEY), 'the earlier conversation was not found on disk');
  assert.ok(logs.some((l) => l.startsWith('idle reset undone')), logs.join('\n'));
});

test('a brief behind a first slash command survives a restart', async () => {
  const dir = state();
  const one = rig(dir);
  await one.o.handle(dm('hello'));
  idle(one.o, 13);
  await priv(one.o).idleReset(KEY, 'a');
  const row = inner(one.o).map.getActive(KEY) as { started: boolean; brief?: string };
  row.started = true;
  inner(one.o).map.write();
  await one.o.shutdown();
  const two = rig(dir);
  try {
    await two.o.handle(dm('next'));
    assert.match(two.sent.at(-1)!, /new session of this chat, because it was idle for 13 h/);
  } finally { await two.o.shutdown(); }
});
