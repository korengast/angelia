import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import type { Inbound } from '../src/core/types.js';

// The print-mode stall clock: time the machine slept, and time a tool call is open, are not quiet.
const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const STALL_MIN = 0.005; // 300 ms
const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: '1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });

function setup(o: { monoNow?: () => number; env?: NodeJS.ProcessEnv } = {}, defaults: Record<string, unknown> = {}) {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000, turn_stall_minutes: STALL_MIN, ...defaults } });
  const sent: string[] = [];
  const logs: string[] = [];
  const orch = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-stall-')), bins: { 'claude-code': FAKE }, stallTickMs: 20, log: (l) => logs.push(l), ...o });
  return { o: orch, sent, logs };
}

test('a jump of the clock between two ticks (the machine slept) is not quiet; awake, the quiet counts', async (t) => {
  let jump = 0;
  const { o, sent, logs } = setup({ monoNow: () => performance.now() + jump });
  t.after(() => o.shutdown());
  const turn = o.handle(dm('HANG through the night'));
  await new Promise((r) => setTimeout(r, 60));
  // Ten times the stall time passes at once, as after a sleep: timers did not fire in it.
  jump += 3000;
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!sent.some((x) => /gave no output/.test(x)), 'not stopped for the sleep');
  assert.ok(logs.some((l) => /between two looks \(the machine slept\?\)/.test(l)));
  await turn;
  assert.match(sent.at(-1)!, /gave no output for 0\.005 minutes, so Angelia stopped it/);
});

test('a tool call still open is work, not quiet: the stall clock waits for its result', async (t) => {
  const go = join(mkdtempSync(join(tmpdir(), 'angelia-toolopen-')), 'go');
  const { o, sent } = setup({ env: { ...process.env, FAKE_CLAUDE_QUIET_GO: go } });
  t.after(() => o.shutdown());
  const turn = o.handle(dm('TOOLOPEN build it'));
  // Three times the stall time with no line from the CLI, its tool call open all along.
  await new Promise((r) => setTimeout(r, 900));
  writeFileSync(go, '');
  await turn;
  assert.deepEqual(sent, ['tool done']);
});


test('past open_tool_hold_minutes an open tool call is quiet again: a call that hangs is stopped', async (t) => {
  const go = join(mkdtempSync(join(tmpdir(), 'angelia-toolhang-')), 'go');
  const { o, sent } = setup({ env: { ...process.env, FAKE_CLAUDE_QUIET_GO: go } }, { open_tool_hold_minutes: 0.002 });
  t.after(() => o.shutdown());
  await o.handle(dm('TOOLOPEN that hangs'));
  assert.match(sent.at(-1)!, /gave no output for 0\.005 minutes, so Angelia stopped it/);
});
