import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const dm = (chat: string, text: string): Inbound => ({ platform: 'telegram', chat, sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });

test('progress_lines: false sends only the answer, not the text between tool calls', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here, progress_lines: false } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const sender = { send: async (_c: string, text: string) => { sent.push(text); } };
  const o = new Orchestrator(cfg, { telegram: sender }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-orch-')), bins: { 'claude-code': FAKE } });
  t.after(() => o.shutdown());
  await o.handle(dm('1', 'PROGRESS hi'));
  assert.deepEqual(sent, ['echo: [telegram dm 1 · Owner (u1)]\n\nPROGRESS hi']);
});

test('progress_lines: false and a turn that ends with no text of its own: the last line between tool calls is the answer', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here, progress_lines: false } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const sender = { send: async (_c: string, text: string) => { sent.push(text); } };
  const o = new Orchestrator(cfg, { telegram: sender }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-orch-')), bins: { 'claude-code': FAKE } });
  t.after(() => o.shutdown());
  await o.handle(dm('1', 'PROGRESS EMPTY'));
  assert.deepEqual(sent, ['working on it'], 'the kept line, not the no-answer line');
});

test('a line between tool calls whose last line is [SILENT] is not sent, with progress lines on or off', async (t) => {
  for (const progress_lines of [true, false]) {
    const cfg = Config.parse({ profiles: { a: { cwd: here, progress_lines } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
    const sent: string[] = [], log: string[] = [];
    const sender = { send: async (_c: string, text: string) => { sent.push(text); } };
    const o = new Orchestrator(cfg, { telegram: sender }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-orch-')), bins: { 'claude-code': FAKE }, log: (l) => log.push(l) });
    t.after(() => o.shutdown());
    const run = async (text: string) => { sent.length = log.length = 0; await o.handle(dm('1', text)); };
    await run('SILENTLINE hi');
    assert.deepEqual(sent, ['echo: [telegram dm 1 · Owner (u1)]\n\nSILENTLINE hi'], 'the answer alone');
    assert.ok(log.includes('silent progress line key=telegram:1 (11 chars before it not posted)'), log.join('\n'));
    // No other answer: the turn ends silent, without the no-answer line.
    await run('SILENTLINE EMPTY');
    assert.deepEqual(sent, []);
    assert.ok(!log.some((l) => l.startsWith('no answer')));
    // A later line is the agent's last word: the turn does not end as silent.
    await run('SILENTLINE PROGRESS EMPTY');
    assert.deepEqual(sent, ['working on it']);
    assert.ok(!log.some((l) => l.startsWith('silent key=')), log.join('\n'));
  }
});
