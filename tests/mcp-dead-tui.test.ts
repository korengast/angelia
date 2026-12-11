import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';

// B062 review M4: delta rows through the tmux brain's own reader (noteBackground), not a fake.
const delta = (a: Record<string, unknown>) => JSON.stringify({ isSidechain: false, type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: [], readdedNames: [], failedMcpServers: [], ...a } });
const NEVER = { name: 'never', errorCode: 'ENOENT' };

async function brain() {
  process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-mcpdead-tui-'));
  const { TuiBrain } = await import('../src/brain/tui.js');
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-mcpdead-tui-cwd-'));
  const profile = Config.parse({ profiles: { x: { cwd, tui: true } }, routes: [] }).profiles.x;
  const b = new TuiBrain(profile, { id: '55555555-4444-5555-6666-777777777777', started: false }, { bin: '/nonexistent' }) as any;
  b.transcript = join(cwd, 'transcript.jsonl');
  return b;
}

test('an app turn\'s listing is kept; a death in a typed turn then relaunches (M3)', async () => {
  const b = await brain();
  b.recording = false; // a desk-app turn
  b.noteBackground(delta({ addedNames: ['mcp__claude_ai_Facebook__post'], failedMcpServers: [NEVER] }));
  assert.deepEqual([b.deadConnectors(), b.startFailedConnectors()], [[], []]);
  b.deadMcp.reset(); b.recording = true;
  b.noteBackground(delta({ failedMcpServers: [NEVER, { name: 'claude.ai Facebook' }] }));
  assert.deepEqual(b.deadConnectors(), ['claude_ai_Facebook']);
  assert.deepEqual(b.deltaOnlyConnectors(), ['claude_ai_Facebook']);
  assert.deepEqual(b.startFailedConnectors(), ['never']);
});

test('a new brain (daemon restart) reads the transcript\'s earlier listing (M1)', async () => {
  const b = await brain();
  writeFileSync(b.transcript, [delta({ addedNames: ['mcp__ping__ping'], failedMcpServers: [NEVER] }), ''].join('\n'));
  b.recording = true;
  b.noteBackground(delta({ removedNames: ['mcp__ping__ping'], failedMcpServers: [NEVER, { name: 'ping' }] }));
  assert.deepEqual(b.deadConnectors(), ['ping']);
  assert.deepEqual(b.startFailedConnectors(), ['never']);
});

test('the relaunched session lists the old failure again: still dead, and back once readded (M4)', async () => {
  const b = await brain();
  b.recording = true;
  b.noteBackground(delta({ addedNames: ['mcp__ping__ping'] }));
  b.noteBackground(delta({ failedMcpServers: [{ name: 'ping' }] }));
  assert.deepEqual(b.deadConnectors(), ['ping']);
  b.deadMcp.reset(); // relaunchForMcp
  b.noteBackground(delta({ failedMcpServers: [{ name: 'ping' }] }));
  assert.deepEqual(b.deadConnectors(), ['ping'], 'the orchestrator sends one "still down" and blocks');
  b.deadMcp.reset();
  b.noteBackground(delta({ readdedNames: ['mcp__ping__ping'] }));
  assert.deepEqual([b.deadConnectors(), b.liveConnectors()], [[], ['ping']]);
});
