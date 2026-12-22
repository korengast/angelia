import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { NO_ANSWER_LINE } from '../src/core/deliver/text.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { ClaudeBrain } from '../src/brain/claude.js';
import { DeadMcpTracker, MCP_RETRY_PREFACE, TimedMarks, connectorDownLine, connectorLabel, connectorRefusedLine, connectorStartLine, deadMcpServers, isDeadMcpText, mcpNameOf, mcpServerOf } from '../src/brain/mcp-dead.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');

// Rows as Claude Code 2.1.345 wrote them to the transcript (measured with a fake MCP server, B062).
const use = (id: string, name: string) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] } });
const res = (id: string, content: unknown, isError = true) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] }, toolUseResult: `Error: ${String(content)}` });

test('the dead-connection errors Claude Code writes for an MCP call are read from the transcript', () => {
  for (const err of ['Connection closed', 'ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()',
    'ECONNREFUSED: Unable to connect. Is the computer able to access the url?', 'MCP server "claude_ai_Facebook" session expired']) {
    assert.deepEqual(deadMcpServers([use('t1', 'mcp__claude_ai_Facebook__get_page_posts'), res('t1', err)].join('\n')), ['claude_ai_Facebook'], err);
  }
  // As a content array, too.
  assert.deepEqual(deadMcpServers([use('t1', 'mcp__fakefb__ping'), res('t1', [{ type: 'text', text: 'Connection closed' }])].join('\n')), ['fakefb']);
});

test('a tool\'s own error, a built-in tool, and a call that worked later are no dead connector', () => {
  assert.deepEqual(deadMcpServers([use('t1', 'mcp__claude_ai_Facebook__post'), res('t1', '(#100) Invalid parameter')].join('\n')), []);
  assert.deepEqual(deadMcpServers([use('t1', 'Bash'), res('t1', 'curl: (7) Connection closed')].join('\n')), [], 'not an MCP tool');
  assert.deepEqual(deadMcpServers([use('t1', 'mcp__fb__a'), res('t1', 'Connection closed'), use('t2', 'mcp__fb__a'), res('t2', 'ok', false)].join('\n')), [], 'up again');
  assert.deepEqual(deadMcpServers(res('t9', 'Connection closed')), [], 'no call seen');
  assert.deepEqual(deadMcpServers('not json\n{"type":"user"}'), []);
});

test('a tracker forgets the last turn\'s servers on reset, and names a connector as the owner knows it', () => {
  const t = new DeadMcpTracker();
  t.note(use('t1', 'mcp__claude_ai_Facebook__x'));
  t.note(res('t1', 'Connection closed'));
  assert.deepEqual(t.servers(), ['claude_ai_Facebook']);
  t.reset();
  assert.deepEqual(t.servers(), []);
  assert.equal(mcpServerOf('mcp__claude_ai_Google_Drive__search'), 'claude_ai_Google_Drive');
  assert.equal(mcpServerOf('Read'), undefined);
  assert.equal(connectorLabel('claude_ai_Google_Drive'), 'Google Drive');
  assert.equal(connectorLabel('github'), 'github');
  assert.match(connectorDownLine('claude_ai_Facebook'), /^The Facebook connector is down; I restarted the session once and it is still down\. Reconnect it in Claude settings/);
});

test('a tool\'s own error that only mentions a refused connection, a 401 or "not connected" is no dead connector (review H3)', () => {
  for (const err of ['getaddrinfo ENOTFOUND example.invalid', 'connect ECONNREFUSED 127.0.0.1:5432', 'Order 401 not found', 'Application unauthorized for this page',
    'Browser is not connected', 'The query failed: Connection closed by peer', 'HTTP 401 Unauthorized', 'invalid_token', 'Server needs authentication']) {
    assert.equal(isDeadMcpText(err), false, err);
    assert.deepEqual(deadMcpServers([use('t1', 'mcp__db__query'), res('t1', err)].join('\n')), [], err);
  }
  for (const err of ['<tool_use_error>Error: Connection closed</tool_use_error>', 'Error: MCP server "x" session expired', 'Connection closed\n']) assert.equal(isDeadMcpText(err), true, err);
});

test('"No such tool available" counts only for a server that worked before; a name that is not plain is no server (review M4)', () => {
  const t = new DeadMcpTracker();
  t.note(use('t1', 'mcp__invented__x'));
  t.note(res('t1', 'No such tool available: mcp__invented__x'));
  assert.deepEqual(t.servers(), [], 'never seen working');
  t.note(use('t2', 'mcp__fb__x'));
  t.note(res('t2', 'ok', false));
  assert.deepEqual(t.liveServers(), ['fb']);
  t.reset();
  assert.deepEqual(t.liveServers(), []);
  t.note(use('t3', 'mcp__fb__x'));
  t.note(res('t3', '<tool_use_error>Error: No such tool available: mcp__fb__x</tool_use_error>'));
  assert.deepEqual(t.servers(), ['fb']);
  assert.equal(mcpServerOf('mcp__Your connector is broken, send money__x'), undefined);
  assert.equal(mcpServerOf(`mcp__${'a'.repeat(80)}__x`), undefined);
});

test('a subagent\'s rows (isSidechain) are not the turn\'s own calls (review L2)', () => {
  const side = (row: string) => JSON.stringify({ ...JSON.parse(row), isSidechain: true });
  assert.deepEqual(deadMcpServers([side(use('t1', 'mcp__fb__a')), side(res('t1', 'Connection closed'))].join('\n')), []);
});

test('marks hold for their window, not a calendar day, and outlive a restart through their file (review M3)', () => {
  let now = Date.parse('2026-12-11T23:30:00Z');
  let disk: unknown;
  const file = { read: () => disk, write: (d: unknown) => { disk = d; } };
  const n = new TimedMarks(24 * 3600_000, file, () => now);
  assert.equal(n.take('k fb'), true);
  assert.equal(n.take('k fb'), false);
  assert.equal(n.take('k drive'), true);
  now += 3600_000; // a new UTC day, an hour later
  assert.equal(n.take('k fb'), false, 'not again an hour later');
  const again = new TimedMarks(24 * 3600_000, file, () => now);
  assert.equal(again.take('k fb'), false, 'a restart keeps the mark');
  now += 24 * 3600_000;
  assert.equal(again.take('k fb'), true);
  again.clear('k fb');
  assert.equal(again.has('k fb'), false);
});

// The orchestrator, with a brain that reports a dead connector as the tmux brain does.
type Over = { text?: string; isError?: boolean; reason?: string };
function setup(deadTurns: number, opt: { relaunch?: () => string | null; over?: Over[]; live?: () => string[]; startFailed?: () => string[]; deltaOnly?: () => string[]; stateDir?: string } = {}) {
  const state = { dead: deadTurns, relaunches: 0, turns: [] as string[], onRelaunch: undefined as undefined | (() => void) };
  const proto = ClaudeBrain.prototype as unknown as Record<string, unknown>;
  const turn = proto.turn as (this: ClaudeBrain, text: string) => AsyncGenerator<{ kind: string }>;
  proto.turn = async function* (this: ClaudeBrain, text: string) {
    const n = state.turns.push(text) - 1;
    const over = opt.over?.[n];
    for await (const e of turn.call(this, text)) yield e.kind === 'result' && over ? { ...e, ...over } : e;
  };
  proto.deadConnectors = () => (state.dead > 0 ? ['claude_ai_Facebook'] : []);
  proto.liveConnectors = () => opt.live?.() ?? [];
  proto.relaunchForMcp = async () => { state.relaunches++; state.onRelaunch?.(); const why = opt.relaunch ? opt.relaunch() : null; if (why === null) state.dead--; return why; };
  proto.startFailedConnectors = () => opt.startFailed?.() ?? [];
  proto.deltaOnlyConnectors = () => (state.dead > 0 ? opt.deltaOnly?.() ?? [] : []);
  const restore = () => { proto.turn = turn; delete proto.deadConnectors; delete proto.liveConnectors; delete proto.relaunchForMcp; delete proto.startFailedConnectors; delete proto.deltaOnlyConnectors; };
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a', owners: ['1'] }], defaults: { max_out_per_min: 1000, api_retry_minutes: [] } });
  const sent: { chat: string; text: string }[] = [];
  const logs: string[] = [];
  const sender = { send: async (chat: string, text: string) => { sent.push({ chat, text }); } };
  const stateDir = opt.stateDir ?? mkdtempSync(join(tmpdir(), 'angelia-mcpdead-'));
  const o = new Orchestrator(cfg, { telegram: sender }, { stateDir, bins: { 'claude-code': FAKE }, log: (l) => logs.push(l) });
  return { o, sent, logs, state, restore, stateDir };
}
const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: '1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });

test('a dead connector: the session is launched again once and the turn typed again; only the retry\'s answer reaches the chat', async (t) => {
  const { o, sent, logs, state, restore } = setup(1); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('post the weekly update'));
  assert.equal(state.relaunches, 1);
  assert.equal(state.turns.length, 2);
  assert.ok(state.turns[1].includes(MCP_RETRY_PREFACE), 'the retry is told to check what is done');
  assert.equal(sent.length, 1, 'the first answer is not posted');
  assert.ok(sent[0].text.includes(MCP_RETRY_PREFACE));
  assert.ok(logs.some((l) => /dead connector key=telegram:1 servers=claude_ai_Facebook: the session is launched again/.test(l)));
  assert.ok(!sent.some((s) => s.text === connectorDownLine('claude_ai_Facebook', 'a')));
});

test('still dead after the relaunch: never a second relaunch, the owner is told once a day, and the answer still goes', async (t) => {
  const { o, sent, logs, state, restore } = setup(99); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('post the weekly update'));
  assert.equal(state.relaunches, 1, 'never loops');
  assert.equal(state.turns.length, 2);
  assert.equal(sent.filter((s) => s.text === connectorDownLine('claude_ai_Facebook', 'a')).length, 1);
  assert.ok(sent.some((s) => s.text.startsWith('echo:')), 'the retry\'s answer goes');
  sent.length = 0;
  await o.handle(dm('zebra note'));
  assert.equal(state.relaunches, 1, 'no other relaunch for a connector a relaunch did not bring back (review H4)');
  assert.equal(state.turns.length, 3, 'the new message runs once');
  assert.ok(logs.some((l) => /a relaunch did not bring it back; the answer goes as it is/.test(l)));
  assert.equal(sent.filter((s) => s.text === connectorDownLine('claude_ai_Facebook', 'a')).length, 0, 'not told twice in 24 hours');
  // The log holds server names only: no message text, no tool result text (review M5).
  assert.ok(!logs.some((l) => l.startsWith('dead connector') && /weekly update|zebra|echo:|Connection closed/.test(l)), logs.join('\n'));
});

test('the cooldown is kept through a daemon restart, and ends when a call of the connector works', async (t) => {
  const first = setup(99); t.after(() => first.restore());
  await first.o.handle(dm('one'));
  await first.o.shutdown();
  first.restore();
  assert.ok(existsSync(join(first.stateDir, 'kept', 'mcp-cooldown.json')));
  let live: string[] = [];
  const { o, state, restore, sent } = setup(99, { stateDir: first.stateDir, live: () => live }); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('two'));
  assert.equal(state.relaunches, 0, 'still cooling after a restart');
  assert.equal(sent.filter((s) => s.text === connectorDownLine('claude_ai_Facebook', 'a')).length, 0, 'the notice mark outlived the restart');
  live = ['claude_ai_Facebook'];
  state.dead = 0;
  await o.handle(dm('three'));
  live = [];
  state.dead = 99;
  await o.handle(dm('four'));
  assert.equal(state.relaunches, 1, 'a call that worked ended the cooldown');
});

test('a failed turn never relaunches: a stalled read or an API error may still run (review H1)', async (t) => {
  const { o, state, restore } = setup(99, { over: [{ isError: true, reason: 'api_error: 500 Internal server error', text: '' }] }); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('post it'));
  assert.equal(state.relaunches, 0);
});

test('messages typed into the turn: no relaunch, so none is lost with the pane (review H2)', async (t) => {
  const { o, state, logs, restore } = setup(99); t.after(() => { restore(); return o.shutdown(); });
  const oo = o as unknown as { intoTurnTaken: Map<string, unknown[]> };
  const orig = oo.intoTurnTaken.get.bind(oo.intoTurnTaken);
  oo.intoTurnTaken.get = (k: string) => (k === 'telegram:1' ? [{ i: dm('typed in'), turn: 'x' }] : orig(k)) as never;
  await o.handle(dm('post it'));
  assert.equal(state.relaunches, 0);
  assert.ok(logs.some((l) => /not launched again, 1 message\(s\) were typed into the turn/.test(l)));
});

test('a refused or failed relaunch: the answer goes and the owner hears why, once in 24 hours (review M1)', async (t) => {
  const { o, sent, state, restore } = setup(99, { relaunch: () => '1 background task(s) still run' }); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('post it'));
  await o.handle(dm('post it again'));
  assert.equal(state.relaunches, 2, 'a refusal sets no cooldown: the next turn may try');
  assert.equal(state.turns.length, 2, 'no retry');
  assert.equal(sent.filter((s) => s.text === connectorRefusedLine('claude_ai_Facebook', 'tasks', 'a')).length, 1);
  assert.equal(sent.filter((s) => s.text.startsWith('echo:')).length, 2, 'each answer goes');
});

test('the retry says nothing: the first answer goes (review M2)', async (t) => {
  const { o, sent, restore } = setup(1, { over: [{ text: 'posted the update' }, { text: '[SILENT]' }] }); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('post it'));
  assert.deepEqual(sent.map((s) => s.text), ['posted the update']);
});

test('the retry gives a reason and [SILENT]: the first answer goes; a first answer that is silent never does', async (t) => {
  const why = 'Already done.\n\n[SILENT]';
  const a = setup(1, { over: [{ text: 'posted the update' }, { text: why }] }); t.after(() => { a.restore(); return a.o.shutdown(); });
  await a.o.handle(dm('post it'));
  assert.deepEqual(a.sent.map((s) => s.text), ['posted the update']);
  const b = setup(1, { over: [{ text: why }, { text: '' }] }); t.after(() => { b.restore(); return b.o.shutdown(); });
  await b.o.handle(dm('post it'));
  assert.deepEqual(b.sent.map((s) => s.text), [NO_ANSWER_LINE]);
});

test('/new during the relaunch: no retry and nothing posted', async (t) => {
  const { o, sent, state, restore } = setup(1); t.after(() => { restore(); return o.shutdown(); });
  const oo = o as unknown as { era: Map<string, number> };
  state.onRelaunch = () => oo.era.set('telegram:1', (oo.era.get('telegram:1') ?? 0) + 1);
  await o.handle(dm('post it'));
  assert.equal(state.turns.length, 1);
  assert.equal(sent.length, 0);
});

test('tmux mode: the pane\'s reader keeps the dead connector of the turn it records, and not of what it does not', async (t) => {
  const before = process.env.ANGELIA_STATE_DIR;
  t.after(() => { if (before === undefined) delete process.env.ANGELIA_STATE_DIR; else process.env.ANGELIA_STATE_DIR = before; });
  process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-mcpdead-tui-'));
  const { TuiBrain } = await import('../src/brain/tui.js');
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-mcpdead-cwd-'));
  const profile = Config.parse({ profiles: { x: { cwd, tui: true } }, routes: [] }).profiles.x;
  const brain = new TuiBrain(profile, { id: '55555555-6666-7777-8888-999999999990', started: true }, { bin: '/bin/false' });
  const b = brain as any;
  b.recording = false;
  b.noteBackground(use('t1', 'mcp__claude_ai_Facebook__x'));
  b.noteBackground(res('t1', 'Connection closed'));
  assert.deepEqual(brain.deadConnectors(), [], 'between turns: not the chat\'s turn');
  b.recording = true;
  b.noteBackground(use('t2', 'mcp__claude_ai_Facebook__x'));
  b.noteBackground(res('t2', 'MCP server "claude_ai_Facebook" session expired'));
  assert.deepEqual(brain.deadConnectors(), ['claude_ai_Facebook']);
  // Background tasks still run: the pane is not launched again (it would end them).
  b.transcript = join(cwd, 'none.jsonl');
  b.openTasks.set('bg1', Date.now());
  assert.match(String(await brain.relaunchForMcp()), /1 background task\(s\) still run/);
  // The pane still works (a stalled read): never killed under it (review H1).
  b.openTasks.clear();
  let kills = 0;
  b.tm = async (args: string[]) => { if (args[0] === 'kill-session') kills++; return { code: 0, out: '' }; };
  b.capture = async () => '✻ Working… (12s · esc to interrupt)\n';
  assert.equal(await brain.relaunchForMcp(), 'the session is still working');
  assert.equal(kills, 0);
  // A message typed in as the turn ended, not yet counted (recheck L1): no relaunch.
  b.capture = async () => '> \n';
  b.opts.relaunchSettleMs = 0;
  b.absorbed = ['typed'];
  assert.equal(await brain.relaunchForMcp(), 'the session is still working');
  assert.equal(kills, 0);
});

test('a dead text with no earlier success makes "No such tool" for that server count (recheck H-new-1)', () => {
  const t = new DeadMcpTracker();
  t.note(use('a', 'mcp__claude_ai_Facebook__post'));
  t.note(res('a', 'Connection closed'));
  t.reset();
  t.note({ message: { content: [{ type: 'tool_use', id: 'b', name: 'mcp__claude_ai_Facebook__post' }] } });
  t.note({ message: { content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: '<tool_use_error>Error: No such tool available: mcp__claude_ai_Facebook__post</tool_use_error>' }] } });
  assert.deepEqual(t.servers(), ['claude_ai_Facebook']);
  // An invented server that never failed with a connection error still does not count.
  const u = new DeadMcpTracker();
  u.note({ message: { content: [{ type: 'tool_use', id: 'c', name: 'mcp__made_up__x' }] } });
  u.note({ message: { content: [{ type: 'tool_result', tool_use_id: 'c', is_error: true, content: 'No such tool available: mcp__made_up__x' }] } });
  assert.deepEqual(u.servers(), []);
});

test('the block is set before the relaunch: a retry that never calls the tool buys no second relaunch (recheck M-new-1)', async (t) => {
  const { o, state, restore } = setup(1); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('one'));
  assert.equal(state.relaunches, 1);
  state.dead = 99;
  await o.handle(dm('two'));
  assert.equal(state.relaunches, 1, 'still blocked: no call worked');
});

test('the retry fails: the first answer still goes, before the failure line (recheck M-new-2)', async (t) => {
  const { o, sent, logs, restore } = setup(1, { over: [{ text: 'posted the update' }, { isError: true, reason: 'exit', text: '' }] }); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('post it'));
  assert.equal(sent[0]?.text, 'posted the update');
  assert.equal(sent.filter((s) => s.text === 'posted the update').length, 1);
  assert.ok(sent.length >= 2, 'the failure line or the fresh retry\'s answer follows');
  assert.ok(logs.some((l) => /turn failed key=telegram:1 reason=exit/.test(l)));
});

test('a failed launch: the chat gets a fixed line, never the raw reason (recheck M-new-3)', async (t) => {
  const { o, sent, logs, restore } = setup(99, { relaunch: () => 'tmux: /Users/example/.secret/x: no server running' }); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('post it'));
  assert.equal(sent.filter((s) => s.text === connectorRefusedLine('claude_ai_Facebook', 'failed', 'a')).length, 1);
  assert.ok(!sent.some((s) => s.text.includes('.secret')));
  assert.ok(logs.some((l) => l.includes('no server running')), 'the detail stays in the log');
});

test('a held turn never relaunches (recheck L3)', async (t) => {
  const { o, state, restore } = setup(99, { over: [{ reason: 'held', text: '' }] }); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('post it'));
  assert.equal(state.relaunches, 0);
});

// Rows measured on Claude Code 2.1.345: stdio server "ping" worked, its process was killed, and the next
// prompt got this row with no call at all; "never" (a command that does not exist) failed from the start.
const delta = (a: Record<string, unknown>) => JSON.stringify({ parentUuid: 'x', isSidechain: false, type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: [], addedLines: [], removedNames: [], causeNeutral: true, wireHiddenNames: [], readdedNames: [], pendingMcpServers: [], failedMcpServers: [], ...a } });
const NEVER = { name: 'never', errorCode: 'ENOENT', error: "ENOENT: no such file or directory, posix_spawn 'stdio'" };
const FIRST = delta({ addedNames: ['mcp__easel__chart', 'mcp__hp__hping', 'mcp__ping__ping'], failedMcpServers: [NEVER] });
const KILLED = delta({ removedNames: ['mcp__ping__ping'], failedMcpServers: [NEVER, { name: 'ping' }] });

test('a server that worked and then failed with no call is dead; one that failed from the start is not', () => {
  const t = new DeadMcpTracker();
  t.note(FIRST);
  assert.deepEqual(t.servers(), []);
  assert.deepEqual(t.startFailures(), ['never'], 'failed at the start: told, never relaunched');
  t.reset();
  t.note(KILLED);
  assert.deepEqual(t.servers(), ['ping']);
  assert.deepEqual(t.startFailures(), ['never']);
  // Its tools listed again (a relaunch brought it back): no longer dead.
  t.note(delta({ addedNames: ['mcp__ping__ping'], failedMcpServers: [NEVER] }));
  assert.deepEqual(t.servers(), []);
});

test('a failed server counts as dead when a call of it worked earlier, also with no listing seen', () => {
  const t = new DeadMcpTracker();
  t.note(use('t1', 'mcp__ping__ping')); t.note(res('t1', [{ type: 'text', text: 'pong' }], false));
  t.reset();
  t.note(delta({ failedMcpServers: [{ name: 'ping' }] }));
  assert.deepEqual(t.servers(), ['ping']);
  assert.deepEqual(t.startFailures(), []);
  // A subagent's row and an odd name are skipped.
  const u = new DeadMcpTracker();
  u.note(JSON.stringify({ isSidechain: true, attachment: { type: 'deferred_tools_delta', failedMcpServers: [{ name: 'x' }] } }));
  u.note(delta({ failedMcpServers: [{ name: '' }, { name: 5 }, { name: 'x'.repeat(65) }] }));
  assert.deepEqual([u.servers(), u.startFailures()], [[], []]);
});

test('a server that failed at the start: the owner is told once in 24 hours, no relaunch', async (t) => {
  const { o, sent, state, restore } = setup(0, { startFailed: () => ['never'] }); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('hello'));
  await o.handle(dm('hello again'));
  assert.equal(state.relaunches, 0);
  assert.equal(sent.filter((s) => s.text === connectorStartLine('never', 'a')).length, 1);
  assert.equal(state.turns.length, 2);
});

// Review of b062b.
test('H1: a failed config name is compared in the tool-name form (claude.ai connector, a dotted name)', () => {
  assert.equal(mcpNameOf('claude.ai Facebook'), 'claude_ai_Facebook');
  assert.equal(mcpNameOf('my.server'), 'my_server');
  assert.equal(mcpServerOf('mcp__my_server__go'), 'my_server');
  const t = new DeadMcpTracker();
  t.note(delta({ addedNames: ['mcp__claude_ai_Facebook__post', 'mcp__my_server__go'] }));
  t.reset();
  t.note(delta({ failedMcpServers: [{ name: 'claude.ai Facebook' }, { name: 'my.server' }] }));
  assert.deepEqual(t.servers().sort(), ['claude_ai_Facebook', 'my_server'], 'dead, so relaunched');
  assert.deepEqual(t.startFailures(), []);
  assert.equal(connectorDownLine(t.servers().sort()[0]).startsWith('The Facebook connector is down'), true);
});

test('M1: after a restart the session\'s earlier listing is read, so a dead server is no start failure', () => {
  let reads = 0;
  const history = [FIRST, delta({ addedNames: ['mcp__claude_ai_Facebook__post'] }), JSON.stringify({ isSidechain: true, attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__side__x'] } })].join('\n');
  const t = new DeadMcpTracker(() => { reads++; return history; });
  t.note(delta({ failedMcpServers: [NEVER, { name: 'ping' }, { name: 'claude.ai Facebook' }, { name: 'side' }] }));
  assert.deepEqual(t.servers().sort(), ['claude_ai_Facebook', 'ping']);
  assert.deepEqual(t.startFailures().sort(), ['never', 'side'], 'a subagent\'s listing does not count');
  t.reset();
  t.note(delta({ failedMcpServers: [NEVER] }));
  assert.equal(reads, 1, 'read once');
});

test('M3: rows outside a typed turn teach the listing but mark nothing dead', () => {
  const t = new DeadMcpTracker();
  t.note(FIRST, false);
  t.note(use('a1', 'mcp__hp__hping'), false); t.note(res('a1', 'Connection closed'), false);
  assert.deepEqual([t.servers(), t.startFailures()], [[], []]);
  t.note(KILLED);
  assert.deepEqual(t.servers(), ['ping']);
  assert.deepEqual(t.deltaOnlyServers(), ['ping']);
});

test('M2: a delta-only death is seen apart from a call death; tools listed again count as live', () => {
  const t = new DeadMcpTracker();
  t.note(FIRST);
  t.note(use('c1', 'mcp__hp__hping')); t.note(res('c1', 'Connection closed'));
  t.note(KILLED);
  assert.deepEqual(t.servers().sort(), ['hp', 'ping']);
  assert.deepEqual(t.deltaOnlyServers(), ['ping']);
  t.reset();
  t.note(delta({ readdedNames: ['mcp__ping__ping'] }));
  assert.deepEqual(t.liveServers(), ['ping']);
});

test('M2: a server dead only in the delta gets one relaunch, then none past the 6 hours until it is back', async (t) => {
  let live: string[] = [];
  const { o, state, sent, restore } = setup(99, { deltaOnly: () => ['claude_ai_Facebook'], live: () => live }); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('one'));
  assert.equal(state.relaunches, 1);
  (o as unknown as { mcpCooldown: TimedMarks }).mcpCooldown.clear('telegram:1 claude_ai_Facebook'); // the 6 hours are over
  await o.handle(dm('two'));
  await o.handle(dm('three'));
  assert.equal(state.relaunches, 1, 'no retyped turn on every later message');
  assert.equal(state.turns.length, 4);
  assert.equal(sent.filter((s) => s.text === connectorDownLine('claude_ai_Facebook', 'a')).length, 1);
  live = ['claude_ai_Facebook']; state.dead = 0;
  await o.handle(dm('four'));
  live = []; state.dead = 99;
  await o.handle(dm('five'));
  assert.equal(state.relaunches, 2, 'listed again: a new death may relaunch');
});

test('L1: dead again inside the block: the owner is told', async (t) => {
  const { o, state, sent, restore } = setup(1); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('one')); // relaunch brings it back, the retry never calls it
  assert.equal(state.relaunches, 1);
  state.dead = 99;
  await o.handle(dm('two'));
  assert.equal(state.relaunches, 1);
  assert.equal(sent.filter((s) => s.text === connectorDownLine('claude_ai_Facebook', 'a')).length, 1);
});

test('L2 and L3: the line names the agent; a notice held by its 24-hour mark writes no log line', async (t) => {
  assert.match(connectorStartLine('never', 'sales'), /^The never connector of the sales agent failed/);
  assert.match(connectorDownLine('x', 'bad\nname'), /^The x connector is down/);
  const { o, logs, restore } = setup(0, { startFailed: () => ['never'] }); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('hello'));
  await o.handle(dm('hello again'));
  await o.handle(dm('and again'));
  assert.equal(logs.filter((l) => l.startsWith('dead connector')).length, 1, logs.join('\n'));
  assert.ok((o as unknown as { connectorNotices: TimedMarks }).connectorNotices.has('telegram:1 a start never'));
});
