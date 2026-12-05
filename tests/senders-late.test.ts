import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Orchestrator, type Sender } from '../src/core/orchestrator.js';
import { Config } from '../src/instance/config/schema.js';
import { PluginRegistry } from '../src/plugin/registry.js';

// 0.4.24 regression: the daemon builds the orchestrator first and adds each chat platform's sender to
// the same object only once it connects. A copy taken in the constructor left no sender, so no chat
// could be answered ("whatsapp is not set up in the routing table").
for (const withPlugins of [false, true]) {
  test(`a sender added after the orchestrator is built still delivers (${withPlugins ? 'with' : 'no'} plugin registry)`, async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-senders-')));
    const prof = join(dir, 'p');
    mkdirSync(prof);
    const cfg = Config.parse({ profiles: { a: { cwd: prof } }, routes: [{ platform: 'telegram', chat: '1', profile: 'a' }], telegram: {} });
    const senders: Partial<Record<string, Sender>> = {};
    const orch = new Orchestrator(cfg, senders, { stateDir: dir, ...(withPlugins ? { plugins: new PluginRegistry() } : {}) });
    t.after(async () => { await orch.shutdown(); });
    const sent: string[] = [];
    senders.telegram = { send: async (_c, text) => { sent.push(text); } };
    await orch.notify('telegram:1', 'hello late sender');
    assert.ok(sent.some((s) => s.includes('hello late sender')), `sent: ${JSON.stringify(sent)}`);
  });
}
