import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_SOCKET, ApiServer, sessionToken, type ApiDeps } from '../src/daemon/api/server.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { ScheduleError } from '../src/schedule/service.js';
import { parseAdd, scheduleCommand } from '../src/schedule/schedule-cli.js';
import { daemonDown } from '../src/daemon/api/client.js';
import type { Inbound } from '../src/core/types.js';
import { lastDone, loadTasks, saveTasks } from '../src/schedule/store.js';

const here = dirname(fileURLToPath(import.meta.url));
const OWNER = 'o'.repeat(32);

function caller(socket: string) {
  return (path: string, token: string, body: Record<string, unknown>) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = request({ socketPath: socket, path, method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

/** An API with a fake schedule service that records each call. */
async function apiRig(t: { after(fn: () => unknown): void }, svc: Partial<NonNullable<ApiDeps['schedule']>> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-sapi-'));
  const calls: unknown[][] = [], logs: string[] = [];
  const schedule = {
    add: async (...a: unknown[]) => { calls.push(['add', ...a]); return { id: 'abc', state: 'active' as const, when: 'x' }; },
    list: (...a: unknown[]) => { calls.push(['list', ...a]); return []; },
    cancel: (...a: unknown[]) => { calls.push(['cancel', ...a]); },
    ownerAnswer: async () => '',
    run: async (...a: unknown[]) => { calls.push(['run', ...a]); return 'task abc done'; },
    ...svc,
  } as unknown as NonNullable<ApiDeps['schedule']>;
  const api = new ApiServer({ send: async () => {}, turn: async () => {}, sendMedia: async () => {}, routed: () => true, schedule, log: (l) => logs.push(l) }, OWNER);
  const socket = join(dir, API_SOCKET);
  await api.listen(socket); t.after(() => api.close());
  return { call: caller(socket), calls, logs, socket, api };
}

const chat = (key: string) => sessionToken(OWNER, key);
const ID = '3f9a1c2e', ID2 = '0b1c2d3e';
/** Timers that touch no launchctl or systemctl. */
const fakeTimers = (installed: string[] = [], removed: string[] = []) => ({ install: (t: { id: string }) => { installed.push(t.id); }, remove: (id: string) => { removed.push(id); } });

test('schedule api: add takes a chat token only; owner and peer get 403', async (t) => {
  const { call, calls } = await apiRig(t);
  const body = { key: 'telegram:1', at: '2026-12-01 09:00', tools: [], prompt: 'hi' };
  assert.equal((await call('/schedule/add', OWNER, body)).status, 403);
  assert.equal((await call('/schedule/add', chat('telegram:2'), { ...body, from: 'telegram:2' })).status, 403);
  const r = await call('/schedule/add', chat('telegram:1'), body);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { id: 'abc', state: 'active', when: 'x' });
  assert.deepEqual(calls, [['add', 'telegram:1', { at: '2026-12-01 09:00', tools: [], prompt: 'hi' }]]);
  assert.equal((await call('/schedule/add', chat('telegram:1'), { key: 'telegram:1', tools: 'a', prompt: 'hi' })).status, 400);
});

test('schedule api: run takes the owner token only', async (t) => {
  const { call, calls } = await apiRig(t);
  assert.equal((await call('/schedule/run', chat('telegram:1'), { key: 'telegram:1', id: ID })).status, 403);
  assert.deepEqual(calls, []);
  const r = await call('/schedule/run', OWNER, { id: ID });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { line: 'task abc done' });
});

test('schedule api: a task id that is not 8 hex digits → 400 before the service (it names a timer file)', async (t) => {
  const { call, calls } = await apiRig(t);
  for (const id of ['../x', 'abc', '3F9A1C2E', `${ID}0`]) {
    assert.equal((await call('/schedule/run', OWNER, { id })).status, 400, id);
    assert.equal((await call('/schedule/cancel', OWNER, { id })).status, 400, id);
  }
  assert.deepEqual(calls, []);
});

test('schedule api: list with a chat token is its own key; the owner may list all', async (t) => {
  const { call, calls } = await apiRig(t);
  assert.equal((await call('/schedule/list', chat('telegram:1'), { key: 'telegram:1' })).status, 200);
  assert.equal((await call('/schedule/list', OWNER, { done: true })).status, 200);
  // A chat token for another key is no token at all.
  assert.equal((await call('/schedule/list', chat('telegram:1'), { key: 'telegram:2' })).status, 403);
  assert.deepEqual(calls, [['list', 'telegram:1', false], ['list', undefined, true]]);
});

const GONE = 'aaaaaaaa', BOOM = 'bbbbbbbb';
test('schedule api: cancel by chat is "chat", by owner is "owner"; a ScheduleError keeps its status, anything else is a 500 with a fixed line', async (t) => {
  const { call, calls, logs } = await apiRig(t, {
    cancel: (k: string | undefined, id: string, by: 'chat' | 'owner') => {
      calls.push(['cancel', k, id, by]);
      if (id === GONE) throw new ScheduleError('no task gone', 404);
      if (id === BOOM) throw new Error('/Users/example/secret path');
    },
  });
  assert.equal((await call('/schedule/cancel', chat('telegram:1'), { key: 'telegram:1', id: ID })).status, 200);
  assert.equal((await call('/schedule/cancel', OWNER, { id: ID2 })).status, 200);
  const nf = await call('/schedule/cancel', OWNER, { id: GONE });
  assert.deepEqual([nf.status, nf.body.error], [404, 'no task gone']);
  const boom = await call('/schedule/cancel', OWNER, { id: BOOM });
  assert.equal(boom.status, 500);
  assert.doesNotMatch(String(boom.body.error), /secret/);
  assert.match(logs.join('\n'), /secret path/);
  assert.deepEqual(calls.slice(0, 2), [['cancel', 'telegram:1', ID, 'chat'], ['cancel', undefined, ID2, 'owner']]);
});

test('schedule api: a task session token (task:<id>) gets the service\'s 403, the daemon stays up', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-sapi-real-'));
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }] });
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: dir, bins: { 'claude-code': join(here, 'fake-claude.mjs') } });
  const api = new ApiServer(apiDeps(o, cfg, () => ({}), dir), OWNER);
  const socket = join(dir, API_SOCKET);
  await api.listen(socket); t.after(async () => { await api.close(); await o.shutdown(); });
  const call = caller(socket);
  const r = await call('/schedule/add', chat('task:abc'), { key: 'task:abc', cron: '0 9 * * *', tools: [], prompt: 'x' });
  assert.equal(r.status, 403);
  assert.equal((await call('/schedule/list', chat('task:abc'), { key: 'task:abc' })).status, 403);
  assert.equal((await call('/schedule/list', OWNER, {})).status, 200);
});

test('schedule cli: flags first; after -- the prompt is verbatim (Review Focus 3)', () => {
  assert.deepEqual(parseAdd(['--at', '2026-12-01 09:00', '--tools', 'a,b', '--', 'check --at "x"\nשלום']),
    { at: '2026-12-01 09:00', tools: ['a', 'b'], prompt: 'check --at "x"\nשלום' });
  assert.deepEqual(parseAdd(['--cron', '0 9 * * 1', '--tools', '', 'say', '--at', 'hi']), { cron: '0 9 * * 1', tools: [], prompt: 'say --at hi' });
  assert.throws(() => parseAdd(['--at', '2026-12-01 09:00', 'hi']), /^Error: --tools is required \(empty for none\)/);
  assert.throws(() => parseAdd(['--tools', '', '--nope', 'x', 'hi']), /unknown flag --nope/);
  assert.throws(() => parseAdd(['--tools', '']), /usage/);
});

test('schedule cli: - reads the prompt from stdin', () => {
  const script = `import { parseAdd } from ${JSON.stringify(join(here, '..', 'src', 'schedule', 'schedule-cli.ts'))}; console.log(JSON.stringify(parseAdd(['--cron','0 9 * * 1','--tools','','-'])));`;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { input: 'from stdin\nline 2', encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { cron: '0 9 * * 1', tools: [], prompt: 'from stdin\nline 2' });
});

test('schedule cli: run waits for a daemon that is down for a moment', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-sapi-run-'));
  const socket = join(dir, API_SOCKET);
  let api: ApiServer | undefined;
  t.after(() => api?.close());
  const ran: string[] = [];
  setTimeout(() => {
    api = new ApiServer({ send: async () => {}, turn: async () => {}, sendMedia: async () => {}, routed: () => true,
      schedule: { run: async (id: string) => { ran.push(id); return `task ${id} done`; } } as unknown as NonNullable<ApiDeps['schedule']> }, OWNER);
    void api.listen(socket);
  }, 1000);
  const out: string[] = [];
  await scheduleCommand(['run', ID], { socket, token: () => OWNER, waitMs: 5000, print: (l) => out.push(l) });
  assert.deepEqual(ran, [ID]);
  assert.deepEqual(out, [`task ${ID} done`]);
});

// The chat command.
const KEY = 'telegram:-100';
const msg = (sender: string, text: string): Inbound => ({ platform: 'telegram', chat: '-100', sender, text, isGroup: true, mentioned: true, media: [] });
function chatRig(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-sapi-cmd-'));
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: -100, profile: 'a', owners: ['own'], allow_from: ['someone'], mention: 'any' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: dir, bins: { 'claude-code': join(here, 'fake-claude.mjs') } });
  t.after(() => o.shutdown());
  return { o, sent, cfg, dir };
}

test('/task yes <id> from an owner calls ownerAnswer with the message and posts its answer', async (t) => {
  const { o, sent } = chatRig(t);
  const got: unknown[][] = [];
  o.taskAnswer = async (k, i, id, yes) => { got.push([k, i, id, yes]); return 'Task abc is set.'; };
  const m = msg('own', `/task yes ${ID}`);
  await o.handle(m);
  assert.deepEqual(got, [[KEY, m, ID, true]]);
  assert.deepEqual(sent, ['Task abc is set.']);
  o.taskAnswer = async () => { throw new ScheduleError('the timer could not be set: no systemd', 500); };
  await o.handle(msg('own', `/task no ${ID}`));
  assert.equal(sent[1], 'the timer could not be set: no systemd');
});

test('/task from a non-owner gets the service\'s owner line; a bad form gets the usage', async (t) => {
  const { o, sent, cfg, dir } = chatRig(t);
  apiDeps(o, cfg, () => ({}), dir);
  await o.handle(msg('someone', `/task yes ${ID}`));
  assert.match(sent[0], /^only an owner/);
  await o.handle(msg('own', `/task maybe ${ID}`));
  await o.handle(msg('own', '/task'));
  await o.handle(msg('own', '/task yes ../x'));
  for (const n of [1, 2, 3]) assert.match(sent[n], /^usage: \/task yes\|no <id>/);
});

test('a daemon stop during a task run: the chat is told, the task ends as failed: stopped (Angelia restarted)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-sapi-stop-'));
  const cfg = Config.parse({ profiles: { a: { cwd: here, timezone: 'UTC' } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: dir, bins: { 'claude-code': join(here, 'fake-claude.mjs') } });
  t.after(() => o.shutdown());
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  saveTasks(dir, [{ id: 't1', profile: 'a', key: 'telegram:1', creator: 'telegram:1', group: false, at: now, tz: 'UTC', prompt: 'HANG', tools: [], state: 'active', created: now, approval: 'creator' }]);
  const deps = apiDeps(o, cfg, () => ({}), dir, undefined, { timers: fakeTimers() });
  const run = deps.schedule!.run('t1');
  await new Promise((r) => setTimeout(r, 300));
  await deps.stopTasks();
  assert.match(await run, /^task t1 failed: stopped \(Angelia restarted\)/);
  assert.ok(sent.some((x) => /Task t1 failed: stopped \(Angelia restarted\)/.test(x)), sent.join('\n'));
  assert.deepEqual(loadTasks(dir), []);
  assert.match(lastDone(dir, 'telegram:1')[0].result, /^failed: stopped \(Angelia restarted\)/);
});

test('after the stop began, /schedule/run is refused as down (503); the task stays for the next daemon', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-sapi-stopping-'));
  const cfg = Config.parse({ profiles: { a: { cwd: here, timezone: 'UTC' } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }] });
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: dir, bins: { 'claude-code': join(here, 'fake-claude.mjs') } });
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  saveTasks(dir, [{ id: ID, profile: 'a', key: 'telegram:1', creator: 'telegram:1', group: false, at: now, tz: 'UTC', prompt: 'hi', tools: [], state: 'active', created: now, approval: 'creator' }]);
  const deps = apiDeps(o, cfg, () => ({}), dir, undefined, { timers: fakeTimers() });
  const api = new ApiServer(deps, OWNER);
  const socket = join(dir, API_SOCKET);
  await api.listen(socket); t.after(async () => { await api.close(); await o.shutdown(); });
  await deps.stopTasks();
  const r = await caller(socket)('/schedule/run', OWNER, { id: ID });
  assert.equal(r.status, 503);
  assert.ok(daemonDown(new Error(String(r.body.error))), String(r.body.error));
  assert.equal(loadTasks(dir).length, 1);
  // The CLI keeps waiting on that answer, then gives up as down when its time runs out.
  await assert.rejects(scheduleCommand(['run', ID], { socket, token: () => OWNER, waitMs: 300, print: () => {} }), /the daemon is (stopping|not running)/);
  assert.equal(loadTasks(dir).length, 1);
});

test('schedule cli: only a down or stopping daemon is waited for', () => {
  assert.ok(daemonDown(new Error('the daemon is not running (no answer on x)')));
  assert.ok(daemonDown(new Error('the daemon is stopping; the next one runs the task')));
  assert.ok(!daemonDown(new Error('no task t1; its timer is removed')));
});

test('end to end: a chat turn adds an ask task, an owner says yes, the timer runs it with its grant', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-sapi-e2e-'));
  const cfg = Config.parse({ profiles: { a: { cwd: here, timezone: 'UTC', permissions: 'ask' } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [], sources: unknown[] = [], installed: string[] = [], removed: string[] = [], judged: unknown[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } },
    { stateDir: dir, bins: { 'claude-code': join(here, 'fake-claude.mjs') }, sessionToken: (k) => sessionToken(OWNER, k) });
  const notify = o.notify.bind(o);
  o.notify = (k, text, from, opts) => { sources.push(opts?.source); return notify(k, text, from, opts); };
  const deps = apiDeps(o, cfg, () => ({}), dir, undefined, { judge: async (i) => { judged.push(i); return { ok: true, reason: '' }; }, timers: fakeTimers(installed, removed) });
  const api = new ApiServer(deps, OWNER);
  const socket = join(dir, API_SOCKET);
  await api.listen(socket); t.after(async () => { await api.close(); await o.shutdown(); });
  const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', text, isGroup: false, mentioned: false, media: [] });

  await o.handle(dm(`SCHEDADD ${socket}`));
  const [task] = loadTasks(dir);
  assert.equal(task?.state, 'waiting-owner', sent.join('\n'));
  assert.equal(judged.length, 1);
  assert.ok(sent.some((x) => x.startsWith(`Task ${task.id} needs an owner's yes for: Bash(rm -rf /tmp/*)`)), sent.join('\n'));
  assert.ok(sent.some((x) => x.includes('added 200') && x.includes('waiting-owner')), sent.join('\n'));
  assert.deepEqual(installed, []);

  await o.handle(dm(`/task yes ${task.id}`));
  assert.deepEqual(installed, [task.id]);
  assert.equal(loadTasks(dir)[0].approval, 'owner');

  const r = await caller(socket)('/schedule/run', OWNER, { id: task.id });
  assert.deepEqual(r.body, { line: `task ${task.id} done` });
  // The grant reached runTask: the fake's Bash request was approved, and the answer went to the chat as the task's.
  assert.equal(sent.at(-1), 'tool allowed: rm -rf /tmp/x');
  assert.equal(sources.at(-1), `task ${task.id}`);
  // A one-time task: its history line, its timer and its entry gone.
  assert.deepEqual(lastDone(dir, 'telegram:1').map((x) => [x.id, x.result]), [[task.id, 'done']]);
  assert.deepEqual(removed, [task.id]);
  assert.deepEqual(loadTasks(dir), []);
});
