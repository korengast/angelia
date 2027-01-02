import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A live table and tmux panes: a real tmux server on a socket of the test's own, with a script in place of the CLI. */
const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fake-tui.sh');
const hasTmux = (() => { try { execFileSync('tmux', ['-V']); return true; } catch { return false; } })();
const socket = `angelia-reload-${process.pid}`;
process.env.ANGELIA_TMUX_SOCKET = socket;
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-reltui-'));
const { HOME, rig, SHOP, until, pause } = await import('./reload-rig.js');
const { projectFolder } = await import('../src/brain/transcripts.js');
const { remoteControlName } = await import('../src/brain/argv.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
type R = ReturnType<typeof rig>;
const o = { skip: !hasTmux && 'no tmux', timeout: 60_000 };
const tmux = (...a: string[]) => execFileSync('tmux', ['-L', socket, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const there = (name: string) => { try { tmux('has-session', '-t', `=${name}`); return true; } catch { return false; } };

/** shop in tmux mode, with a started session; `transcripts`: where its conversation is looked for. */
function tui(t: TestContext, opts: object = {}) {
  const projects = mkdtempSync(join(tmpdir(), 'angelia-reltui-p-'));
  const r = rig(t, (x) => { x.profiles.shop.tui = true; }, { bins: { 'claude-code': FAKE }, transcripts: projects, oldSessionWaitMs: 400, ...opts });
  t.after(() => { try { tmux('kill-server'); } catch { /* none */ } });
  const row = r.o.map.startNew(SHOP, 'x', 'claude-code');
  r.o.map.recordTurn(SHOP, row.id, 'x', 'claude-code');
  const name = remoteControlName(r.cfg.profiles.shop!, { id: row.id, started: true });
  const cwd = r.cfg.profiles.shop!.cwd, file = join(projects, projectFolder(cwd), `${row.id}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  /** The conversation on disk; `task`: a background command it started and did not see end. */
  const transcript = (task: boolean) => writeFileSync(file, [
    { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'hi' } },
    ...(task ? [
      { type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 9', run_in_background: true } }] } },
      { type: 'user', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Command running in background with ID: b1' }] }, toolUseResult: { backgroundTaskId: 'b1' } },
    ] : []),
  ].map((x) => JSON.stringify(x)).join('\n') + '\n');
  transcript(false);
  /** A pane as a restart leaves it: no brain of this daemon holds it. */
  const pane = (frame = 'pane-idle.txt') => { tmux('new-session', '-d', '-s', name, '-x', '220', '-y', '50', 'env', `FAKE_TUI_FRAME=${frame}`, FAKE); return pause(300); };
  const start = async () => { const b = await (r.o as any).brainFor(SHOP, 'shop'); assert.equal(await b.whenReady(), null); return b; };
  return { r, name, transcript, pane, start };
}
const take = async (r: R, change: (x: any) => void) => {
  const from = r.to(HOME).length;
  r.edit(change);
  await r.say(HOME, '/reload');
  await r.say(HOME, `yes ${await r.listed(HOME, from)}`);
  return r.heard(HOME, /is live/, from);
};
const hard = (x: any) => { x.profiles.shop.permission_mode = 'plan'; }, soft = (x: any) => { x.profiles.shop.capabilities = ['more']; };

test('an idle pane ends, and the next start resumes the conversation with the new settings', o, async (t) => {
  const { r, name, start } = tui(t);
  const b = await start();
  assert.ok(there(name));
  assert.match(await take(r, hard), /: 1 change\.$/);
  assert.equal(there(name), false);
  const next = await start();
  assert.notEqual(next, b);
  assert.match(tmux('list-panes', '-t', name, '-F', '#{pane_start_command}'), new RegExp(`--permission-mode plan.*--resume ${next.session.id}|--resume ${next.session.id}.*--permission-mode plan`));
});

test('an idle pane that no brain holds (a restart left it) ends too, though nobody writes there', o, async (t) => {
  const { r, name, pane } = tui(t);
  await pane();
  await take(r, hard);
  assert.equal(there(name), false);
});

test('a profile that becomes a customer one leaves its linked pane: the next turn has a new one, not in the Claude app', o, async (t) => {
  const { r, name, start } = tui(t);
  r.cfg.profiles.shop = { ...r.cfg.profiles.shop!, role: 'owner' };
  await start();
  const command = (n: string) => tmux('list-panes', '-t', n, '-F', '#{pane_start_command}');
  assert.match(command(name), /--remote-control/, 'an owner\'s is');
  r.cfg.profiles.shop = { ...r.cfg.profiles.shop!, role: 'customer' };
  const next = await start();
  assert.equal(there(name), false);
  assert.notEqual(next.name, name);
  assert.doesNotMatch(command(next.name), /--remote-control/);
  assert.equal(JSON.parse(readFileSync(join(process.env.ANGELIA_STATE_DIR!, 'tui', next.name, 'settings.json'), 'utf8')).disableRemoteControl, true);
});

test('a pane whose name changes with the table is ended by its old name', o, async (t) => {
  const { r, name, pane } = tui(t);
  await pane();
  await take(r, (x) => { x.profiles.shop.session_prefix = 'angelia-two'; });
  assert.equal(there(name), false);
});

test('a pane busy by itself is not cut: it is named, a message does not reach it, and it ends once it is idle', o, async (t) => {
  const { r, name, pane } = tui(t);
  await pane('pane-busy.txt');
  assert.match(await take(r, hard), /Still on the old settings until the running turn ends: shop\.$/);
  assert.ok(there(name));
  await r.say(SHOP, 'hello');
  await r.heard(SHOP, /still busy with work of its own/);
  assert.ok(there(name), 'never cut');
  await r.o.reapIdle();
  assert.ok(there(name));
  tmux('kill-session', '-t', name);
  await pane();
  await r.o.reapIdle();
  assert.equal(there(name), false);
});

test('/stop ends such a pane', o, async (t) => {
  const { r, name, pane } = tui(t, { oldSessionWaitMs: 20_000 });
  await pane('pane-busy.txt');
  await take(r, hard);
  void r.say(SHOP, 'hello');
  await pause(200);
  await r.say(SHOP, '/stop');
  await r.heard(SHOP, /Stopped/);
  assert.equal(there(name), false);
});

test('/stop while a message waits for a pane this daemon holds: the message does not start a turn after "Stopped"', o, async (t) => {
  const { r, name, start } = tui(t, { oldSessionWaitMs: 20_000 });
  const b = await start();
  const state = () => tmux('list-panes', '-t', name, '-F', '#{pane_pid}');
  tmux('respawn-pane', '-k', '-t', name, 'env', 'FAKE_TUI_FRAME=pane-busy.txt', FAKE);
  await pause(300);
  assert.match(await take(r, hard), /until the running turn ends: shop/);
  assert.ok(b.alive && state());
  void r.say(SHOP, 'hello');
  await pause(200);
  await r.say(SHOP, '/stop');
  await r.heard(SHOP, /Stopped/);
  assert.equal(there(name), false);
  await pause(1500);
  assert.equal(there(name), false, 'no new pane: the waiting message went with the stop');
  assert.ok(r.logs.some((l) => /stopped while its old session was busy/.test(l)));
});

test('background work in a pane: kept where the session only gets more, ended and told where it may have lost something', o, async (t) => {
  const { r, name, pane, transcript } = tui(t);
  transcript(true);
  await pane();
  // A pane no brain holds, with a task open in its transcript: the profile counts as running (red team M3).
  const kept = await take(r, soft);
  assert.match(kept, /nothing was taken away there: shop\./);
  assert.equal(/Each of these takes the new settings/.test(kept), process.platform === 'linux', 'only there a running command holds the files (ADR 0028)');
  assert.ok(there(name));
  await r.o.reapIdle();
  assert.ok(there(name));
  assert.match(await take(r, (x) => { x.profiles.shop.capabilities = []; }), /Background work was ended.*: shop\.$/);
  assert.equal(there(name), false);
  await r.heard(SHOP, /background work it had running was ended/);
});

test('a session with removed rights that a daemon stop leaves behind is ended by the next daemon', o, async (t) => {
  const { r, name, pane } = tui(t);
  await pane('pane-busy.txt');
  await take(r, (x) => { x.routes.splice(1, 1); delete x.profiles.shop; });
  const file = join(r.state, 'kept', 'old-sessions.json');
  assert.ok(readFileSync(file, 'utf8').includes(name));
  await r.o.shutdown();
  assert.ok(there(name));
  tmux('kill-session', '-t', name);
  await pane();
  const next = new Orchestrator(r.cfg, {}, { stateDir: r.state, bins: { 'claude-code': FAKE } });
  t.after(() => next.shutdown());
  await next.reapIdle();
  assert.equal(there(name), false);
  await until(() => !JSON.parse(readFileSync(file, 'utf8')).sessions.length, 'the mark to go');
  assert.ok(existsSync(file));
});
