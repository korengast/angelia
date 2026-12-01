import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Config } from '../src/instance/config/schema.js';
import { WOKEN_LINE } from '../src/core/deliver/text.js';
import { ROW, stubChat, until } from './tui-stub.js';

// The fresh review of 0.4.18 (ADR 0018): L4, a pane with background work is not launched again for a new
// launch; L6, the agent's own `angelia send`, end to end. Own state dir and socket first.
const here = dirname(fileURLToPath(import.meta.url));
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-review0416l-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-review0416l-${process.pid}`;
const jsonl = (rows: object[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');

test('L4: a pane whose launch is out of date is not launched again while a background task runs in it', async () => {
  const { TuiBrain } = await import('../src/brain/tui.js');
  for (const busy of [true, false]) {
    const cwd = mkdtempSync(join(tmpdir(), 'angelia-review0416l-cwd-'));
    const profile = Config.parse({ profiles: { x: { cwd, tui: true } }, routes: [] }).profiles.x;
    const brain = new TuiBrain(profile, { id: crypto.randomUUID(), started: true }, { bin: '/bin/false' });
    const b = brain as any, calls: string[][] = [], logs: string[] = [];
    brain.on('log', (l: string) => logs.push(l));
    mkdirSync(b.dir, { recursive: true });
    writeFileSync(join(b.dir, 'launch.sha256'), 'an older launch');
    b.transcript = join(cwd, 'transcript.jsonl');
    writeFileSync(b.transcript, jsonl([ROW.prompt('build it'), ...(busy ? ROW.background('toolu_bg') : []), ROW.text('Started.')]));
    b.capture = async () => readFileSync(join(here, 'fixtures', 'pane-idle.txt'), 'utf8');
    b.tm = async (a: string[]) => { calls.push(a); return { code: 0, out: '', err: '' }; };
    await b.ensure(true);
    assert.equal(calls.some((a) => a[0] === 'kill-session'), !busy, busy ? 'kept: its task would end' : 'an idle pane with nothing running is launched again');
    assert.equal(logs.some((l) => l.includes('background task(s) still run in it; not launched again')), busy);
  }
  // Recheck 2 L6: a task the book opened more than 12 hours ago (TEAMMATE_MAX_MS) no longer keeps the pane.
  {
    const cwd = mkdtempSync(join(tmpdir(), 'angelia-review0416l-cwd-'));
    const profile = Config.parse({ profiles: { x: { cwd, tui: true } }, routes: [] }).profiles.x;
    const brain = new TuiBrain(profile, { id: crypto.randomUUID(), started: true }, { bin: '/bin/false' });
    const b = brain as any, calls: string[][] = [];
    mkdirSync(b.dir, { recursive: true });
    writeFileSync(join(b.dir, 'launch.sha256'), 'an older launch');
    b.transcript = join(cwd, 'transcript.jsonl');
    writeFileSync(b.transcript, jsonl([ROW.prompt('build it'), ROW.text('Done.')]));
    b.openTasks.set('toolu_old', Date.now() - 13 * 3600_000);
    b.capture = async () => readFileSync(join(here, 'fixtures', 'pane-idle.txt'), 'utf8');
    b.tm = async (a: string[]) => { calls.push(a); return { code: 0, out: '', err: '' }; };
    await b.ensure(true);
    assert.ok(calls.some((a) => a[0] === 'kill-session'), 'a stale entry keeps no pane');
  }
  // Recheck L-D: a transcript that is there but cannot be read keeps the pane; one not there yet does not.
  for (const how of ['unreadable', 'none'] as const) {
    const cwd = mkdtempSync(join(tmpdir(), 'angelia-review0416l-cwd-'));
    const profile = Config.parse({ profiles: { x: { cwd, tui: true } }, routes: [] }).profiles.x;
    const brain = new TuiBrain(profile, { id: crypto.randomUUID(), started: true }, { bin: '/bin/false' });
    const b = brain as any, calls: string[][] = [];
    mkdirSync(b.dir, { recursive: true });
    writeFileSync(join(b.dir, 'launch.sha256'), 'an older launch');
    b.transcript = join(cwd, 'transcript.jsonl');
    if (how === 'unreadable') mkdirSync(b.transcript); // a folder where the file should be: stat works, the read fails
    b.capture = async () => readFileSync(join(here, 'fixtures', 'pane-idle.txt'), 'utf8');
    b.tm = async (a: string[]) => { calls.push(a); return { code: 0, out: '', err: '' }; };
    await b.ensure(true);
    assert.equal(calls.some((a) => a[0] === 'kill-session'), how === 'none', how);
  }
});

test('L6: the agent runs `angelia send` in its pane: the chat\'s token reaches the API, the post counts as the agent\'s, once, and no waiting line', { timeout: 18_000 }, async (t) => {
  const { ApiServer, API_SOCKET, loadOrMintToken, sessionToken } = await import('../src/daemon/api/server.js');
  const { apiDeps } = await import('../src/daemon/api/deps.js');
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-review0416l-state-')));
  const token = loadOrMintToken(join(stateDir, 'api.token'));
  const c = await stubChat({}, {}, {}, { stateDir, orch: { sessionToken: (k: string) => sessionToken(token, k) } }); t.after(() => c.o.shutdown());
  const api = new ApiServer(apiDeps(c.o, (c.o as any).cfg, () => ({})), token);
  await api.listen(join(stateDir, API_SOCKET)); t.after(() => api.close());
  c.onEnter((n, p) => { if (n === 1) { p.rows(p.prompt(), ...ROW.background('toolu_1'), ROW.text('Started.')); p.stop('Started.'); } });
  await c.say('start the build');
  const p = c.pane(), env = c.brain().opts.env as Record<string, string>;
  assert.equal(env.ANGELIA_SESSION_KEY, c.key, 'the pane knows its chat');
  assert.equal(env.ANGELIA_API_TOKEN, sessionToken(token, c.key), 'and has the chat\'s own token');
  // The task ends; the agent, woken, runs the command the launch note gives it, then answers [SILENT].
  p.rows(ROW.notification('toolu_1'), ROW.call('s1'));
  const out = await promisify(execFile)(process.execPath, ['--import', 'tsx', join(here, '..', 'src', 'cli', 'cli.ts'), 'send', env.ANGELIA_SESSION_KEY, 'The build passed.'],
    { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ANGELIA_STATE_DIR: stateDir, ANGELIA_SESSION_KEY: env.ANGELIA_SESSION_KEY, ANGELIA_API_TOKEN: env.ANGELIA_API_TOKEN } });
  assert.match(out.stdout, /sent/);
  p.rows(ROW.result('s1'), ROW.text('The build passed.')); p.stop('The build passed.');
  await until(() => c.lines().some((l) => l.includes('reason=the agent posted to the chat')));
  assert.deepEqual(c.sent, ['Started.', 'The build passed.'], 'once, and no waiting line');
  assert.ok(!c.sent.includes(WOKEN_LINE));
});
