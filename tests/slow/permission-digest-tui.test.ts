import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { wholeRequest } from '../../src/core/permission-digest.js';
import { PluginRegistry } from '../../src/plugin/registry.js';
import type { DaemonRuntime } from '../../src/plugin/types.js';
import { tmp } from '../tmp.js';
import { ROW, stubChat, until, type PaneStub } from '../tui-stub.js';

// A one-use grant in tmux mode (docs/decisions/0029-approve-by-digest.md): the real brain and the real permission
// hook, a stub for the pane. Own state dir and socket before the brain modules load.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-digest-tui-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-digest-${process.pid}`;

const HOOK = fileURLToPath(new URL('../../scripts/tui-permission-hook.mjs', import.meta.url));
const PAGE = { tool: 'WebFetch', input: { url: 'https://a.example/', prompt: 'read' } };
const grant = { digest: wholeRequest(PAGE).digest!, tool: PAGE.tool };

/** PAGE's call as Claude Code writes it, and its end: the hook's no, or what the pane's own dialog gave. */
const call = (id: string) => { const row = ROW.call(id); Object.assign(row.message.content[0], { name: PAGE.tool, input: PAGE.input }); return row; };
const ended = (id: string, content: string, is_error: boolean) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error, content }] } });

/** Claude asks for PAGE in the pane's session, as it runs the hook; once the turn is read (its heartbeat is there). */
async function ask(p: PaneStub) {
  const beat = () => { try { return !JSON.parse(readFileSync(join(dirname(p.marker), 'permissions', 'relay.json'), 'utf8')).idle; } catch { return false; } };
  await until(beat);
  const child = spawn(process.execPath, [HOOK], { env: { ANGELIA_TUI_MARKER: p.marker }, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.on('data', (b: Buffer) => { out += b; });
  const done = new Promise<string>((resolve) => child.on('close', () => resolve(out)));
  child.stdin.end(JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 's', transcript_path: p.transcript, tool_name: PAGE.tool, tool_input: PAGE.input }));
  return { child, done };
}

async function rig(t: TestContext, defaults: object = {}) {
  const reg = new PluginRegistry(() => {});
  reg.initPlugin({ id: 'phone' });
  let rt!: DaemonRuntime;
  reg.addStartHook('phone', (r) => { rt = r; });
  const c = await stubChat({}, defaults as never, { permissions: 'ask', plugins: { phone: true }, late_yes: ['WebFetch'] }, { stateDir: tmp(t), orch: { plugins: reg } });
  t.after(() => c.o.shutdown());
  const { pluginRuntimeOf } = await import('../../src/daemon/plugin-runtime.js');
  await reg.startAll(pluginRuntimeOf(c.o, { cfg: (c.o as any).cfg, log: () => {} } as never));
  return { ...c, rt, asked: () => c.sent.filter((s) => s.includes('🔐')).length };
}

test('tmux mode: a request timed out; a grant for it is given to the hook of the next turn, once, with no line in the chat', { timeout: 60_000 }, async (t) => {
  const c = await rig(t, { permission_timeout_minutes: 0.02 });
  const outs: string[] = [];
  c.onEnter((n, p) => {
    p.rows(p.prompt(), call(`toolu_${n}`));
    void (async () => { outs.push(await (await ask(p)).done); if (n === 1) p.rows(ended('toolu_1', 'Denied from chat', true)); if (n === 2) outs.push(await (await ask(p)).done); p.rows(ROW.text('Done.')); p.stop('Done.'); })();
  });
  await c.say('read the page');
  assert.equal(JSON.parse(outs[0]).hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(c.asked(), 1);
  assert.equal(await c.rt.turn(c.key, 'read it now', { grant }), 'ran');
  assert.deepEqual(outs.slice(1).map((o) => JSON.parse(o).hookSpecificOutput.decision.behavior), ['allow', 'deny'], 'the second time it is asked, and times out');
  assert.equal(c.asked(), 2);
  assert.ok(c.log.some((l) => l.startsWith('permission auto-approved') && l.endsWith('by=a one-use grant of plugin phone')), c.log.join('\n'));
});

test('tmux mode: the hook stepped aside before the grant\'s yes reached it: asked in the chat, and the grant is used up', { timeout: 60_000 }, async (t) => {
  const c = await rig(t, { permission_timeout_minutes: 0.02 });
  c.onEnter((n, p) => {
    p.rows(p.prompt(), call(`toolu_${n}`));
    void (async () => { await (await ask(p)).done; p.rows(ended(`toolu_${n}`, 'Denied from chat', true), ROW.text('Done.')); p.stop('Done.'); })();
  });
  await c.say('read the page');
  const b = c.brain(), answer = b.relay.answer.bind(b.relay);
  let first = true;
  b.relay.answer = (...a: unknown[]) => { if (first) { first = false; return false; } return answer(...a); };
  const turn = c.rt.turn(c.key, 'read it now', { grant });
  await until(() => c.asked() === 2);
  assert.ok(c.log.some((l) => l.startsWith('permission auto-approve failed')));
  assert.ok(!c.log.some((l) => l.startsWith('permission auto-approved')));
  // Nobody waits for an answer now: the hook is let go, as the pane would.
  c.pane().rows(ROW.text('Done.')); c.pane().stop('Done.');
  await turn;
  await assert.rejects(Promise.resolve(c.rt.turn(c.key, 'again', { grant })), /ended unanswered/);
});

test('tmux mode: a request whose hook still waits as the turn ends is none a grant can be for, answered in the pane by then or not', { timeout: 60_000 }, async (t) => {
  for (const inPane of [true, false]) {
    const c = await rig(t);
    let asking!: ReturnType<typeof ask>;
    c.onEnter((n, p) => { p.rows(p.prompt(), call(`toolu_${n}`)); if (n === 1) asking = ask(p); else { p.rows(ROW.text('Done.')); p.stop('Done.'); } });
    const turn = c.say('read the page');
    await until(() => c.asked() === 1);
    const hook = await asking;
    // The poll that would read the hook's end finds the turn's end first.
    c.brain().relay.gone = () => [];
    if (inPane) { hook.child.kill('SIGTERM'); await hook.done; }
    c.pane().rows(ROW.text('Done.')); c.pane().stop('Done.');
    await turn;
    await assert.rejects(Promise.resolve(c.rt.turn(c.key, 'read it now', { grant })), /ended unanswered/);
    hook.child.kill('SIGTERM');
    await hook.done;
  }
});

test('tmux mode: the pane answered in the moment the timeout\'s no was on its way: the grant is not used, and the chat is asked', { timeout: 60_000 }, async (t) => {
  const c = await rig(t, { permission_timeout_minutes: 0.02 });
  c.onEnter((n, p) => {
    p.rows(p.prompt(), call(`toolu_${n}`));
    void (async () => { await (await ask(p)).done; p.rows(ended(`toolu_${n}`, n === 1 ? 'the page' : 'Denied from chat', n !== 1), ROW.text('Done.')); p.stop('Done.'); })();
  });
  await c.say('read the page');
  assert.equal(await c.rt.turn(c.key, 'read it now', { grant }), 'ran');
  assert.equal(c.asked(), 2);
  assert.ok(c.log.some((l) => /^permission grant of plugin phone not used .*it may have been answered in the pane$/.test(l)), c.log.join('\n'));
  assert.ok(!c.log.some((l) => l.startsWith('permission auto-approved')));
});

test('tmux mode: the owner\'s no through a plugin reaches the hook in words of its own', { timeout: 60_000 }, async (t) => {
  const c = await rig(t);
  let out = '';
  c.onEnter((n, p) => {
    p.rows(p.prompt(), call(`toolu_${n}`));
    void (async () => { out = await (await ask(p)).done; p.rows(ROW.text('Done.')); p.stop('Done.'); })();
  });
  const turn = c.say('read the page');
  await until(() => c.asked() === 1);
  const { id } = c.o.waitingPermissions().find((w: { key: string }) => w.key === c.key)!;
  assert.equal(c.rt.answerPermission(c.key, id, false, { digest: grant.digest }), true);
  await turn;
  assert.deepEqual(JSON.parse(out).hookSpecificOutput.decision, { behavior: 'deny', message: 'Denied by the owner through the plugin phone, not in the chat' });
});
