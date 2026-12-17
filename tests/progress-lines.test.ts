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
