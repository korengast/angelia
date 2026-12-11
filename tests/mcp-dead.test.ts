import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { ClaudeBrain } from '../src/brain/claude.js';
import { ConnectorNotices, DeadMcpTracker, MCP_RETRY_PREFACE, connectorDownLine, connectorLabel, deadMcpServers, mcpServerOf } from '../src/brain/mcp-dead.js';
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

test('the owner hears of one connector once a day', () => {
  let now = new Date('2026-12-11T08:00:00Z');
  const n = new ConnectorNotices(() => now);
  assert.equal(n.take('k fb'), true);
  assert.equal(n.take('k fb'), false);
  assert.equal(n.take('k drive'), true);
  now = new Date('2026-12-12T08:00:00Z');
  assert.equal(n.take('k fb'), true);
});

// The orchestrator, with a brain that reports a dead connector as the tmux brain does.
function setup(deadTurns: number) {
  const state = { dead: deadTurns, relaunches: 0, turns: [] as string[] };
  const proto = ClaudeBrain.prototype as unknown as Record<string, unknown>;
  const turn = proto.turn as (this: ClaudeBrain, text: string) => AsyncGenerator<unknown>;
  proto.turn = async function* (this: ClaudeBrain, text: string) { state.turns.push(text); yield* turn.call(this, text); };
  proto.deadConnectors = () => (state.dead > 0 ? ['claude_ai_Facebook'] : []);
  proto.relaunchForMcp = async () => { state.relaunches++; state.dead--; return null; };
  const restore = () => { proto.turn = turn; delete proto.deadConnectors; delete proto.relaunchForMcp; };
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a', owners: ['1'] }], defaults: { max_out_per_min: 1000 } });
  const sent: { chat: string; text: string }[] = [];
  const logs: string[] = [];
  const sender = { send: async (chat: string, text: string) => { sent.push({ chat, text }); } };
  const o = new Orchestrator(cfg, { telegram: sender }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-mcpdead-')), bins: { 'claude-code': FAKE }, log: (l) => logs.push(l) });
  return { o, sent, logs, state, restore };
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
  assert.ok(!sent.some((s) => s.text === connectorDownLine('claude_ai_Facebook')));
});

test('still dead after the relaunch: never a second relaunch, the owner is told once a day, and the answer still goes', async (t) => {
  const { o, sent, logs, state, restore } = setup(99); t.after(() => { restore(); return o.shutdown(); });
  await o.handle(dm('post the weekly update'));
  assert.equal(state.relaunches, 1, 'never loops');
  assert.equal(state.turns.length, 2);
  assert.equal(sent.filter((s) => s.text === connectorDownLine('claude_ai_Facebook')).length, 1);
  assert.ok(sent.some((s) => s.text.startsWith('echo:')), 'the retry\'s answer goes');
  sent.length = 0;
  await o.handle(dm('again'));
  assert.equal(state.relaunches, 2, 'a new message may relaunch once more');
  assert.equal(sent.filter((s) => s.text === connectorDownLine('claude_ai_Facebook')).length, 0, 'not told twice the same day');
  assert.ok(logs.some((l) => /still down after the relaunch; the owner was told today/.test(l)));
  assert.ok(!logs.some((l) => /token|secret/i.test(l)));
});

test('tmux mode: the pane\'s reader keeps the dead connector of the turn it records, and not of what it does not', async () => {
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
});
