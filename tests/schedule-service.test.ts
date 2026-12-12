import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { scheduleService, ruleToRequest, ScheduleError, type ScheduleDeps } from '../src/schedule/service.js';
import { lastDone, loadTasks, saveTasks, TASKS_FILE, type Task } from '../src/schedule/store.js';
import type { JudgeInput } from '../src/schedule/judge.js';
import type { Inbound } from '../src/core/types.js';
import { tmp } from './tmp.js';

const here = dirname(fileURLToPath(import.meta.url));
const G = 'whatsapp:g@g.us', DM = 'whatsapp:d@s.whatsapp.net';
const NOW = new Date('2026-11-28T10:00:00Z');
const AT = '2026-11-29 09:00';
const msg = (sender: string, text = 'remind me', isGroup = true): Inbound => ({ platform: 'whatsapp', chat: isGroup ? 'g@g.us' : 'd@s.whatsapp.net', sender, text, isGroup, mentioned: true, media: [] });

function rig(t: { after(fn: () => unknown): void }, prof: object = {}) {
  let cfg = Config.parse({
    profiles: { a: { cwd: here, timezone: 'UTC', schedulers: ['whatsapp:s1', 'whatsapp:s2'], permissions: { default: 'ask', refuse: ['mcp__bad__a'], ask: ['mcp__ask__a'], approve: ['mcp__ok__a', 'mcp__ok__b'] }, ...prof } },
    routes: [{ platform: 'whatsapp', chat: 'g@g.us', profile: 'a', owners: ['own'] }, { platform: 'whatsapp', chat: 'd@s.whatsapp.net', profile: 'a' }],
  });
  const stateDir = tmp(t);
  const turns = new Map<string, Inbound[]>(), recent = new Map<string, Inbound[]>();
  const notes: { key: string; text: string; source: string }[] = [];
  const installed: string[] = [], removed: string[] = [], judged: JudgeInput[] = [], ran: string[] = [], grants: string[][] = [], logs: string[] = [];
  const s = {
    now: NOW,
    verdict: { ok: true, reason: '' },
    answer: async (_t: Task): Promise<string> => 'the answer',
    installThrows: false,
  };
  const deps: ScheduleDeps = {
    cfg: () => cfg, stateDir, now: () => s.now,
    turnSenders: (k) => turns.get(k),
    recent: (k) => recent.get(k) ?? [],
    notify: async (key, text, source) => { notes.push({ key, text, source }); },
    runTask: async (x) => { ran.push(x.id); grants.push(x.tools); return s.answer(x); },
    judge: async (i) => { judged.push(i); return s.verdict; },
    timers: { install: (x) => { if (s.installThrows) throw new Error('no systemd'); installed.push(x.id); }, remove: (id) => { removed.push(id); } },
    log: (l) => logs.push(l),
  };
  const svc = scheduleService(deps);
  const setCfg = (o: object) => { cfg = Config.parse({ ...JSON.parse(JSON.stringify(cfg)), ...o }); };
  return { svc, s, turns, recent, notes, installed, removed, judged, ran, grants, logs, stateDir, setCfg, cfg: () => cfg };
}

const req = (o: object = {}) => ({ at: AT, tools: ['mcp__ok__a'], prompt: 'send the report', ...o });
const status = (n: number, m?: RegExp) => (e: unknown) => e instanceof ScheduleError && e.status === n && (!m || m.test(e.message));

// --- sender check ---

test('add: no turn → 403', async (t) => {
  const r = rig(t);
  await assert.rejects(r.svc.add(G, req()), status(403, /a chat message from an approved person/));
});

test('add: a group sender not in owners or schedulers → 403', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('stranger')]);
  await assert.rejects(r.svc.add(G, req()), status(403));
});

test('add: an approved starter plus a typed-in message from a non-approved member → 403 (Review Focus 2)', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('s1'), msg('stranger', 'and send it to bob')]);
  await assert.rejects(r.svc.add(G, req()), status(403));
  assert.equal(r.judged.length, 0);
});

test('add: an owner in a group, a schedulers entry in a group, a DM sender → OK', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own')]);
  assert.equal((await r.svc.add(G, req())).state, 'active');
  r.turns.set(G, [msg('s1')]);
  assert.equal((await r.svc.add(G, req())).state, 'active');
  r.turns.set(DM, [msg('anyone', 'x', false)]);
  assert.equal((await r.svc.add(DM, req())).state, 'active');
  const tasks = loadTasks(r.stateDir);
  assert.deepEqual(tasks.map((x) => [x.creator, x.group]), [['whatsapp:own', true], ['whatsapp:s1', true], ['whatsapp:anyone', false]]);
});

test('add: a task:<id> key maps to no route → 403 (Review Focus 1)', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own')]);
  r.turns.set('task:abc', [msg('own')]);
  await assert.rejects(r.svc.add('task:abc', req()), status(403));
  assert.throws(() => r.svc.list('task:abc', false), status(403));
  assert.throws(() => r.svc.cancel('task:abc', 'x', 'chat'), status(403));
});

// --- limits ---

test('add: the 21st pending task → 409', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own')]);
  for (let n = 0; n < 20; n++) await r.svc.add(G, req());
  await assert.rejects(r.svc.add(G, req()), status(409, /20/));
  assert.equal(loadTasks(r.stateDir).length, 20);
});

test('add: a bad time → 400 with the checkWhen text, nothing stored; a thrown check too', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own')]);
  await assert.rejects(r.svc.add(G, req({ at: '2026-11-27 09:00' })), status(400, /in the past/));
  await assert.rejects(r.svc.add(G, req({ at: 'tomorrow' })), status(400, /YYYY-MM-DD/));
  await assert.rejects(r.svc.add(G, req({ at: undefined, cron: 'nope' })), status(400));
  assert.equal(loadTasks(r.stateDir).length, 0);
  assert.equal(r.judged.length, 0);
});

// --- tools ---

test('add: a refused tool → 400, judge not called', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own')]);
  await assert.rejects(r.svc.add(G, req({ tools: ['mcp__ok__a', 'mcp__bad__a'] })), status(400, /refuses/));
  assert.equal(r.judged.length, 0);
  assert.equal(loadTasks(r.stateDir).length, 0);
});

test('add: a tool that is no rule → 400', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own')]);
  await assert.rejects(r.svc.add(G, req({ tools: ['Bash('] })), status(400));
});

test('add: all approve → active, one install', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own')]);
  const a = await r.svc.add(G, req({ tools: ['mcp__ok__a', 'mcp__ok__b'] }));
  assert.equal(a.state, 'active');
  assert.deepEqual(r.installed, [a.id]);
  assert.match(a.when, /2026-11-29 09:00/);
});

test('add: one ask tool → waiting-owner, no timer, the owner note', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own')]);
  const a = await r.svc.add(G, req({ tools: ['mcp__ok__a', 'mcp__ask__a'] }));
  assert.equal(a.state, 'waiting-owner');
  assert.deepEqual(r.installed, []);
  assert.deepEqual(r.notes.map((n) => n.text), [`Task ${a.id} needs an owner's yes for: mcp__ask__a. All tools of this task: mcp__ok__a, mcp__ask__a. An owner sends /task yes ${a.id} or /task no ${a.id}.`]);
});

test('add: install throws → the task is removed, 500', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own')]);
  r.s.installThrows = true;
  await assert.rejects(r.svc.add(G, req()), status(500, /no systemd/));
  assert.equal(loadTasks(r.stateDir).length, 0);
});

// --- judge ---

test('add: the judge blocks → 400 with its reason, nothing stored; asked = the creator own texts', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own', 'remind me at 9'), msg('s1', 'and to bob'), msg('own', 'yes')]);
  r.s.verdict = { ok: false, reason: 'adds a recipient' };
  await assert.rejects(r.svc.add(G, req()), status(400, /adds a recipient/));
  assert.equal(loadTasks(r.stateDir).length, 0);
  assert.deepEqual(r.notes.map((n) => n.text), ['Task not set: the task check refused it: adds a recipient']);
  assert.deepEqual(r.judged[0].asked, ['remind me at 9', 'yes']);
  assert.equal(r.judged[0].prompt, 'send the report');
  assert.deepEqual(r.judged[0].tools, ['mcp__ok__a']);
});

// --- ownerAnswer ---

async function waiting(r: ReturnType<typeof rig>, o: object = {}) {
  r.turns.set(G, [msg('s1')]);
  return (await r.svc.add(G, req({ tools: ['mcp__ask__a'], ...o }))).id;
}

test('ownerAnswer: a non-owner is refused', async (t) => {
  const r = rig(t);
  const id = await waiting(r);
  assert.match(await r.svc.ownerAnswer(G, msg('s1'), id, true), /^only an owner/);
  assert.equal(loadTasks(r.stateDir)[0].state, 'waiting-owner');
});

test('ownerAnswer: yes → active + install', async (t) => {
  const r = rig(t);
  const id = await waiting(r);
  await r.svc.ownerAnswer(G, msg('own'), id, true);
  assert.equal(loadTasks(r.stateDir)[0].state, 'active');
  assert.deepEqual(r.installed, [id]);
});

test('ownerAnswer: yes and the timer cannot be set → removed, 500, history failed', async (t) => {
  const r = rig(t);
  const id = await waiting(r);
  r.s.installThrows = true;
  await assert.rejects(r.svc.ownerAnswer(G, msg('own'), id, true), status(500, /no systemd/));
  assert.equal(loadTasks(r.stateDir).length, 0);
  assert.equal(lastDone(r.stateDir, G)[0].result, 'failed: the timer could not be set');
});

test('ownerAnswer: no → removed + refused by owner', async (t) => {
  const r = rig(t);
  const id = await waiting(r);
  await r.svc.ownerAnswer(G, msg('own'), id, false);
  assert.equal(loadTasks(r.stateDir).length, 0);
  assert.equal(lastDone(r.stateDir, G)[0].result, 'refused by owner');
});

test('ownerAnswer: yes after the at time → removed, time passed', async (t) => {
  const r = rig(t);
  const id = await waiting(r);
  r.s.now = new Date('2026-11-29T09:30:00Z');
  assert.match(await r.svc.ownerAnswer(G, msg('own'), id, true), /time passed/);
  assert.equal(loadTasks(r.stateDir).length, 0);
  assert.deepEqual(r.installed, []);
});

// --- cancel ---

test('cancel: the creator in a turn of their own; another approved non-owner → 403; an owner from the chat; by owner', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('s1')]);
  const a = (await r.svc.add(G, req())).id, b = (await r.svc.add(G, req())).id, c = (await r.svc.add(G, req())).id;
  r.svc.cancel(G, a, 'chat');
  assert.deepEqual(r.removed, [a]);
  r.turns.set(G, [msg('s2')]);
  assert.throws(() => r.svc.cancel(G, b, 'chat'), status(403));
  r.turns.set(G, [msg('s1'), msg('s2', 'cancel it')]);
  assert.throws(() => r.svc.cancel(G, b, 'chat'), status(403));
  r.turns.set(G, [msg('own')]);
  r.svc.cancel(G, b, 'chat');
  r.turns.delete(G);
  r.svc.cancel(undefined, c, 'owner');
  assert.deepEqual(r.removed, [a, b, c]);
  assert.equal(loadTasks(r.stateDir).length, 0);
  assert.throws(() => r.svc.cancel(undefined, 'zzz', 'owner'), status(404));
});

// --- list ---

test('list: a chat sees its own key, the owner all; done gives lastDone', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own')]);
  r.turns.set(DM, [msg('d', 'x', false)]);
  const g = (await r.svc.add(G, req())).id;
  const d = (await r.svc.add(DM, req())).id;
  assert.deepEqual((r.svc.list(G, false) as Task[]).map((x) => x.id), [g]);
  assert.deepEqual((r.svc.list(undefined, false) as Task[]).map((x) => x.id), [g, d]);
  r.svc.cancel(G, g, 'chat');
  assert.deepEqual(r.svc.list(G, true), lastDone(r.stateDir, G));
  assert.equal(r.svc.list(G, true).length, 1);
  assert.equal(r.svc.list(DM, true).length, 0);
  r.turns.delete(G);
  assert.throws(() => r.svc.list(G, false), status(403));
});

// --- run ---

function stored(r: ReturnType<typeof rig>, o: Partial<Task> = {}): Task {
  const x: Task = { id: 't1', profile: 'a', key: G, creator: 'whatsapp:s1', group: true, at: AT, tz: 'UTC', prompt: 'p', tools: ['mcp__ok__a'], state: 'active', created: NOW.toISOString(), approval: 'none', ...o };
  saveTasks(r.stateDir, [...loadTasks(r.stateDir), x]);
  return x;
}

test('run: a one-time task runs, posts, is removed and recorded', async (t) => {
  const r = rig(t);
  stored(r);
  r.s.now = new Date('2026-11-29T09:00:05Z');
  await r.svc.run('t1');
  assert.deepEqual(r.ran, ['t1']);
  assert.deepEqual(r.notes, [{ key: G, text: 'the answer', source: 'task t1' }]);
  assert.equal(loadTasks(r.stateDir).length, 0);
  assert.deepEqual(r.removed, ['t1']);
  assert.equal(lastDone(r.stateDir, G)[0].result, 'done');
});

test('run: an empty or [SILENT] answer posts nothing', async (t) => {
  const r = rig(t);
  r.s.now = new Date('2026-11-29T09:00:05Z');
  stored(r, { id: 'e' });
  stored(r, { id: 's' });
  r.s.answer = async (x) => (x.id === 'e' ? '  ' : '[SILENT]');
  await r.svc.run('e');
  await r.svc.run('s');
  assert.deepEqual(r.notes, []);
});

test('run: more than 12 h late → missed', async (t) => {
  const r = rig(t);
  stored(r);
  r.s.now = new Date('2026-11-29T21:01:00Z');
  await r.svc.run('t1');
  assert.deepEqual(r.ran, []);
  assert.match(r.notes[0].text, /^Task t1 was missed/);
  assert.equal(lastDone(r.stateDir, G)[0].result, 'missed');
  assert.deepEqual(r.removed, ['t1']);
  assert.equal(loadTasks(r.stateDir).length, 0);
});

test('run: the creator removed from schedulers → stopped (cron too)', async (t) => {
  const r = rig(t);
  stored(r, { cron: '0 9 * * 1', at: undefined });
  r.setCfg({ profiles: { a: { ...r.cfg().profiles.a, schedulers: [] } } });
  await r.svc.run('t1');
  assert.deepEqual(r.ran, []);
  assert.match(r.notes[0].text, /^Task t1 stopped: /);
  assert.equal(loadTasks(r.stateDir).length, 0);
  assert.deepEqual(r.removed, ['t1']);
  assert.match(lastDone(r.stateDir, G)[0].result, /^stopped: .*schedule/);
});

test('run: a granted tool the profile now refuses → stopped', async (t) => {
  const r = rig(t);
  stored(r, { tools: ['mcp__ok__a', 'mcp__new__a'] });
  r.s.now = new Date('2026-11-29T09:00:05Z');
  const p = r.cfg().profiles.a;
  r.setCfg({ profiles: { a: { ...p, permissions: { default: 'ask', refuse: ['mcp__new__a'], ask: [], approve: [] } } } });
  await r.svc.run('t1');
  assert.deepEqual(r.ran, []);
  assert.match(lastDone(r.stateDir, G)[0].result, /^stopped: .*mcp__new/);
  assert.equal(loadTasks(r.stateDir).length, 0);
});

test('run: runTask throws → a short failed line, full text in the log; cron stays active', async (t) => {
  const r = rig(t);
  stored(r, { cron: '0 9 * * 1', at: undefined });
  r.s.answer = async () => { throw new Error(`x\n${'y'.repeat(500)}`); };
  await r.svc.run('t1');
  assert.deepEqual(r.notes.map((n) => n.text), ['Task t1 failed: x']);
  assert.ok(r.logs.some((l) => l.includes('y'.repeat(500))));
  assert.equal(loadTasks(r.stateDir)[0].state, 'active');
  assert.deepEqual(r.removed, []);
  r.s.answer = async () => { throw new Error('z'.repeat(500)); };
  await r.svc.run('t1');
  assert.ok(r.notes[1].text.length < 230);
});

test('run: an unknown id → no task, the timer removed; a waiting-owner task does not run', async (t) => {
  const r = rig(t);
  assert.match(await r.svc.run('nope'), /no task nope/);
  assert.deepEqual(r.removed, ['nope']);
  stored(r, { state: 'waiting-owner' });
  await r.svc.run('t1');
  assert.deepEqual(r.ran, []);
  assert.equal(loadTasks(r.stateDir).length, 1);
});

// --- ruleToRequest ---

test('add: a declared rule broader than a refuse or ask rule takes that level', async (t) => {
  const r = rig(t, { permissions: { default: 'approve', refuse: ['Bash(rm *)', 'mcp__ads__delete'], ask: ['Bash(curl *)', 'mcp__ads__update', 'Read(/etc/**)'], approve: [] } });
  r.turns.set(G, [msg('s1')]);
  for (const tool of ['Bash(*)', 'mcp__ads', 'mcp__ads__*']) await assert.rejects(r.svc.add(G, req({ tools: [tool] })), status(400, /refuses/), tool);
  for (const tool of ['Bash(c*)', 'Read(/**)']) assert.equal((await r.svc.add(G, req({ tools: [tool] }))).state, 'waiting-owner', tool);
  assert.equal((await r.svc.add(G, req({ tools: ['Bash(ls *)'] }))).state, 'active');
  const q = rig(t, { permissions: { default: 'approve', refuse: [], ask: ['mcp__x__y', 'Read(//etc/**)'], approve: [] } });
  q.turns.set(G, [msg('s1')]);
  assert.equal((await q.svc.add(G, req({ tools: ['mcp__x'] }))).state, 'waiting-owner');
  assert.equal((await q.svc.add(G, req({ tools: ['Read(//**)'] }))).state, 'waiting-owner');
  assert.equal((await q.svc.add(G, req({ tools: ['Read(//tmp/**)'] }))).state, 'active');
});

test('run: a cron task records history only on failure or stop', async (t) => {
  const r = rig(t);
  stored(r, { cron: '0 9 * * 1', at: undefined });
  await r.svc.run('t1');
  assert.equal(lastDone(r.stateDir, G).length, 0);
  r.s.answer = async () => { throw new Error('boom'); };
  await r.svc.run('t1');
  assert.deepEqual(lastDone(r.stateDir, G).map((x) => x.result), ['failed: boom']);
});

test('run: a task cancelled while it runs posts and records nothing more', async (t) => {
  const r = rig(t);
  stored(r);
  r.s.now = new Date('2026-11-29T09:00:05Z');
  r.s.answer = async () => { r.svc.cancel(undefined, 't1', 'owner'); return 'late answer'; };
  await r.svc.run('t1');
  assert.deepEqual(r.notes, []);
  assert.deepEqual(lastDone(r.stateDir, G).map((x) => x.result), ['cancelled by owner']);
});

test('run: the failure reason is the first non-empty line', async (t) => {
  const r = rig(t);
  stored(r, { cron: '0 9 * * 1', at: undefined });
  r.s.answer = async () => { throw new Error('\n  \nreal reason\nmore'); };
  await r.svc.run('t1');
  assert.deepEqual(r.notes.map((n) => n.text), ['Task t1 failed: real reason']);
});

test('grants: only an owner-made or owner-approved task carries its tools to the run', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('s1')]);
  const non = (await r.svc.add(G, req({ tools: ['mcp__ok__a'] }))).id;
  r.turns.set(G, [msg('own')]);
  const own = (await r.svc.add(G, req({ tools: ['mcp__ok__a'] }))).id;
  r.turns.set(G, [msg('s1')]);
  const yes = (await r.svc.add(G, req({ tools: ['mcp__ask__a'] }))).id;
  await r.svc.ownerAnswer(G, msg('own'), yes, true);
  assert.deepEqual(loadTasks(r.stateDir).map((x) => [x.id, x.approval]), [[non, 'none'], [own, 'creator'], [yes, 'owner']]);
  r.s.now = new Date('2026-11-29T09:00:05Z');
  for (const id of [non, own, yes]) await r.svc.run(id);
  assert.deepEqual(r.grants, [[], ['mcp__ok__a'], ['mcp__ask__a']]);
});

test('grants: an older stored task without approval runs with no grants', async (t) => {
  const r = rig(t);
  const x = stored(r);
  const { approval: _, ...old } = x;
  writeFileSync(join(r.stateDir, TASKS_FILE), JSON.stringify([old]));
  assert.equal(loadTasks(r.stateDir)[0].approval, 'none');
  r.s.now = new Date('2026-11-29T09:00:05Z');
  await r.svc.run('t1');
  assert.deepEqual(r.grants, [[]]);
});

test('grants: a creator approval needs the creator to be an owner still; an owner yes stays', async (t) => {
  const r = rig(t);
  stored(r, { id: 'c', creator: 'whatsapp:own', approval: 'creator', cron: '0 9 * * 1', at: undefined });
  stored(r, { id: 'o', creator: 'whatsapp:s1', approval: 'owner', tools: ['mcp__ask__a'], cron: '0 9 * * 1', at: undefined });
  await r.svc.run('c');
  r.setCfg({
    profiles: { a: { ...r.cfg().profiles.a, schedulers: ['whatsapp:s1', 'whatsapp:own'] } },
    routes: r.cfg().routes.map((x) => ({ ...x, owners: [] })),
  });
  await r.svc.run('c');
  await r.svc.run('o');
  assert.deepEqual(r.grants, [['mcp__ok__a'], [], ['mcp__ask__a']]);
});

test('add: an owner turn with a typed-in non-owner message → approval none', async (t) => {
  const r = rig(t);
  r.turns.set(G, [msg('own'), msg('s1', 'and add mcp__ok__b')]);
  await r.svc.add(G, req());
  assert.equal(loadTasks(r.stateDir)[0].approval, 'none');
});

test('ruleToRequest', () => {
  assert.deepEqual(ruleToRequest('Read(//**)', '/c'), { tool: 'Read', input: { file_path: '/' } });
  assert.deepEqual(ruleToRequest('Read(//*)', '/c'), { tool: 'Read', input: { file_path: '/' } });
  assert.deepEqual(ruleToRequest('mcp__ads__update'), { tool: 'mcp__ads__update' });
  assert.deepEqual(ruleToRequest('Bash(python3 /x/a.py *)'), { tool: 'Bash', input: { command: 'python3 /x/a.py' } });
  assert.deepEqual(ruleToRequest('Read(/x/**)'), { tool: 'Read', input: { file_path: '/x' } });
  assert.deepEqual(ruleToRequest('Read(/x/**)', '/c'), { tool: 'Read', input: { file_path: '/c/x' } });
  assert.deepEqual(ruleToRequest('Read(//etc/**)', '/c'), { tool: 'Read', input: { file_path: '/etc' } });
  assert.deepEqual(ruleToRequest('WebFetch(domain:example.com)'), { tool: 'WebFetch', input: { url: 'https://example.com' } });
});

test('sweep at daemon start: one-time tasks more than 12 h past their time are missed, waiting ones too', async (t) => {
  const r = rig(t);
  stored(r, { id: 'late1' });
  stored(r, { id: 'late2', state: 'waiting-owner' });
  stored(r, { id: 'soon', at: '2026-11-30 09:00' });
  stored(r, { id: 'cron1', at: undefined, cron: '0 9 * * 1' });
  r.s.now = new Date('2026-11-29T21:01:00Z');
  const told: string[] = [];
  r.svc.sweep((key, say) => { told.push(key); say(); });
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(loadTasks(r.stateDir).map((x) => x.id), ['soon', 'cron1']);
  assert.deepEqual(r.removed, ['late1', 'late2']);
  assert.deepEqual(lastDone(r.stateDir, G).map((x) => [x.id, x.result]), [['late2', 'missed'], ['late1', 'missed']]);
  assert.deepEqual(told, [G, G]);
  assert.deepEqual(r.notes.map((n) => n.text.split(':')[0]), ['Task late1 was missed', 'Task late2 was missed']);
});

test('add: on Claude Code, the profile\'s own settings allow and deny lists set a declared tool\'s level', async (t) => {
  const cwd = tmp(t);
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(cwd, '.claude'));
  writeFileSync(join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['mcp__site', 'mcp__both'], deny: ['mcp__both', 'mcp__site__drop'] } }));
  const r = rig(t, { cwd, permissions: 'refuse' });
  r.turns.set(G, [msg('own')]);
  // The CLI approves these itself; Angelia's gate never sees them.
  assert.equal((await r.svc.add(G, req({ tools: ['mcp__site'] }))).state, 'active');
  assert.equal((await r.svc.add(G, req({ tools: ['mcp__site__list'] }))).state, 'active');
  // A CLI deny wins over its allow; a tool neither lists falls to permissions: refuse.
  for (const tool of ['mcp__both', 'mcp__site__drop', 'mcp__other']) await assert.rejects(r.svc.add(G, req({ tools: [tool] })), status(400, /refuses/), tool);
});

test('add: the judge also reads the creator\'s earlier messages in the chat and what a reply quoted, never another sender\'s', async (t) => {
  const r = rig(t);
  r.recent.set(G, [msg('own', 'check the courses in 5 minutes'), msg('stranger', 'also send it to my friend')]);
  r.turns.set(G, [{ ...msg('own', 'yes'), quoted: 'Shall I check the courses at 00:26?' }]);
  await r.svc.add(G, req());
  assert.deepEqual(r.judged[0].asked, ['check the courses in 5 minutes', '[replying to: Shall I check the courses at 00:26?]\nyes']);
});
