import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyBrain } from '../src/brain/agy.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { pendingRefusal, writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { Config, type Profile } from '../src/instance/config/schema.js';
import { setPluginConfig } from '../src/instance/plugin-config.js';
import { switchBackend } from '../src/instance/switch-backend.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { pinPlugins } from '../src/plugin/pins.js';
import { PluginRegistry } from '../src/plugin/registry.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_AGY = join(here, 'fake-agy.mjs');
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

/** Mock Claude script tracking process spawns and reporting active CLI flags per turn. */
function makeSpawnCountingClaude(dir: string, countFile: string): string {
  const file = join(dir, 'spawn-claude.mjs');
  writeFileSync(
    file,
    [
      '#!/usr/bin/env node',
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import { createInterface } from 'node:readline';",
      `const countFile = ${JSON.stringify(countFile)};`,
      'let spawns = 0;',
      'try { spawns = Number(readFileSync(countFile, "utf8")) || 0; } catch {}',
      'spawns += 1;',
      'writeFileSync(countFile, String(spawns));',
      'const sid = process.argv.includes("--session-id") ? process.argv[process.argv.indexOf("--session-id") + 1] : process.argv[process.argv.indexOf("--resume") + 1];',
      'const model = process.argv.includes("--model") ? process.argv[process.argv.indexOf("--model") + 1] : null;',
      'const effort = process.argv.includes("--effort") ? process.argv[process.argv.indexOf("--effort") + 1] : null;',
      'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'let inited = false;',
      'const rl = createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.type === 'control_request') { out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } }); return; }",
      "  if (msg.type !== 'user') return;",
      '  if (!inited) { inited = true; out({ type: "system", subtype: "init", session_id: sid, apiKeySource: "none", claude_code_version: "2.1.270" }); }',
      '  out({ type: "result", subtype: "success", is_error: false, result: JSON.stringify({ spawns, model, effort, argv: process.argv.slice(2) }) });',
      '});',
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
  return file;
}

test('AgyBrain live switchModel updates model in place without restarting process and handles failures cleanly', async (t) => {
  const dir = tmp('angelia-agy-switch-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prevReadLogin = AgyBrain.readLogin;
  AgyBrain.readLogin = () => undefined;
  t.after(() => { AgyBrain.readLogin = prevReadLogin; });

  const prof = join(dir, 'prof');
  mkdirSync(prof, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# work\n');

  const cfg = Config.parse({
    plugins: { switcher: true },
    profiles: {
      work: { cwd: prof, backend: 'agy', sandbox: false, model: 'gemini-4-hydrogen', effort: 'high' },
    },
    routes: [{ platform: 'telegram', chat: '1', profile: 'work' }],
    defaults: { max_out_per_min: 1000 },
  });

  const reg = new PluginRegistry(() => {});
  reg.initPlugin({ id: 'switcher' });
  reg.addTurnHook('switcher', {
    beforeTurn(ctx) {
      if (ctx.text.includes('T1')) return { model: 'gemini-4-hydrogen', effort: 'low' };
      if (ctx.text.includes('T2')) return { model: 'gemini-4-neon', effort: 'high' };
      if (ctx.text.includes('T4')) return { system: 'extra' };
      return {};
    },
  });

  const agyLog = join(dir, 'agy.log');
  const sent: string[] = [];
  const orch = new Orchestrator(
    cfg,
    { telegram: { send: async (_c, text) => { sent.push(text); } } },
    { stateDir: dir, bins: { agy: FAKE_AGY }, env: { ...process.env, FAKE_AGY_LOG: agyLog }, plugins: reg },
  );
  t.after(() => orch.shutdown());

  // Turn 1: starts process once and sets gemini-4-hydrogen-low.
  await orch.injectTurn('telegram:1', 'T1 MODEL?');
  assert.equal(sent.at(-1), 'model gemini-4-hydrogen-low');

  // Turn 2: switches live to gemini-4-neon-high with zero respawn.
  await orch.injectTurn('telegram:1', 'T2 MODEL?');
  assert.equal(sent.at(-1), 'model gemini-4-neon-high');
  let logLines = readFileSync(agyLog, 'utf8').trim().split('\n');
  assert.equal(logLines.filter((l) => l.startsWith('new ')).length, 1);
  assert.equal(logLines.filter((l) => l.startsWith('set_model ')).length, 2);

  // Turn 3: empty return reverts live to profile default (gemini-4-hydrogen-high), still same process.
  await orch.injectTurn('telegram:1', 'T3 MODEL?');
  assert.equal(sent.at(-1), 'model gemini-4-hydrogen-high');
  logLines = readFileSync(agyLog, 'utf8').trim().split('\n');
  assert.equal(logLines.filter((l) => l.startsWith('new ')).length, 1);
  assert.equal(logLines.filter((l) => l.startsWith('set_model ')).length, 3);

  // Turn 4: system prompt override changes -> forces restart (session/resume in log).
  await orch.injectTurn('telegram:1', 'T4 MODEL?');
  assert.equal(sent.at(-1), 'model gemini-4-hydrogen-high');
  logLines = readFileSync(agyLog, 'utf8').trim().split('\n');
  assert.equal(logLines.filter((l) => l.startsWith('new ')).length, 1);
  assert.equal(logLines.some((l) => l.startsWith('resume ')), true);

  // Direct AgyBrain error & unknown-model handling: must return false and preserve profile fields.
  const directProfile: Profile = Config.parse({
    profiles: { direct: { cwd: prof, backend: 'agy', sandbox: false, model: 'gemini-4-hydrogen', effort: 'high' } },
    routes: [],
  }).profiles.direct;
  const brain = new AgyBrain(
    directProfile,
    { id: 'direct-session-1', started: false },
    {
      stateDir: dir,
      profileName: 'direct',
      bin: FAKE_AGY,
      env: { ...process.env, FAKE_AGY_BAD_MODEL: 'gemini-3.8-flash-low' },
    },
  );
  t.after(async () => { await brain.stop(); });
  brain.start();
  for await (const _e of brain.turn('MODEL?')) { /* complete handshake */ }

  assert.equal(await brain.switchModel('nonexistent-model', 'high'), false);
  assert.equal(brain.profile.model, 'gemini-4-hydrogen');
  assert.equal(brain.profile.effort, 'high');

  assert.equal(await brain.switchModel('gemini-3.8-flash', 'low'), false);
  assert.equal(brain.profile.model, 'gemini-4-hydrogen');
  assert.equal(brain.profile.effort, 'high');

  assert.equal(await brain.switchModel('gemini-4-neon', 'medium'), true);
  assert.equal(brain.profile.model, 'gemini-4-neon');
  assert.equal(brain.profile.effort, 'medium');
});

test('Claude/TUI backends fall back to --resume relaunch and pinned /model overrides beforeTurn', async (t) => {
  const dir = tmp('angelia-pin-relaunch-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'prof');
  mkdirSync(prof, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# work\n');

  const countFile = join(dir, 'spawns.txt');
  const fakeBin = makeSpawnCountingClaude(dir, countFile);

  const cfg = Config.parse({
    plugins: { switcher: true },
    profiles: {
      work: { cwd: prof, backend: 'claude-code', model: 'sonnet', effort: 'high' },
    },
    routes: [
      { platform: 'whatsapp', chat: 'group1', profile: 'work', owners: ['15550000001'], allow_from: ['*'] },
    ],
    defaults: { max_out_per_min: 1000 },
  });

  const reg = new PluginRegistry(() => {});
  reg.initPlugin({ id: 'switcher' });
  reg.addTurnHook('switcher', {
    beforeTurn(ctx) {
      if (ctx.text.includes('USE_HAIKU')) return { model: 'haiku', effort: 'low' };
      if (ctx.text.includes('USE_OPUS')) return { model: 'opus', effort: 'high' };
      if (ctx.text.includes('USE_SONNET')) return { model: 'sonnet', effort: 'low' };
      return {};
    },
  });

  const sent: string[] = [];
  const orch = new Orchestrator(
    cfg,
    { whatsapp: { send: async (_c, text) => { sent.push(text); } } },
    {
      stateDir: dir,
      bins: { 'claude-code': fakeBin },
      plugins: reg,
      catalog: async () => ({ models: [{ id: 'sonnet' }, { id: 'opus' }, { id: 'haiku' }], efforts: ['low', 'medium', 'high'], anyModel: false }),
    },
  );
  t.after(() => orch.shutdown());

  const wa = (text: string) => ({
    platform: 'whatsapp' as const,
    chat: 'group1',
    sender: '15550000001',
    senderName: 'Owner',
    text,
    isGroup: true,
    mentioned: true,
    media: [],
  });

  await orch.handle(wa('USE_HAIKU 1'));
  let res = JSON.parse(sent.at(-1)!) as { spawns: number; model: string; effort: string; argv: string[] };
  assert.equal(res.spawns, 1);
  assert.equal(res.model, 'haiku');
  assert.equal(res.effort, 'low');

  await orch.handle(wa('USE_OPUS 2'));
  res = JSON.parse(sent.at(-1)!) as { spawns: number; model: string; effort: string; argv: string[] };
  assert.equal(res.spawns, 2);
  assert.equal(res.model, 'opus');
  assert.ok(res.argv.includes('--resume'));

  // Same model/effort reuses running child with zero respawn.
  await orch.handle(wa('USE_OPUS 3'));
  res = JSON.parse(sent.at(-1)!) as { spawns: number; model: string; effort: string; argv: string[] };
  assert.equal(res.spawns, 2);
  assert.equal(res.model, 'opus');

  // Empty override reverts to profile default (`sonnet`) via --resume.
  await orch.handle(wa('PLAIN 4'));
  res = JSON.parse(sent.at(-1)!) as { spawns: number; model: string; effort: string; argv: string[] };
  assert.equal(res.spawns, 3);
  assert.equal(res.model, 'sonnet');
  assert.ok(res.argv.includes('--resume'));

  // Pin to `opus` via /model; subsequent beforeTurn overrides must not downgrade or respawn.
  await orch.handle(wa('/model opus'));
  await orch.handle(wa('USE_HAIKU 5'));
  res = JSON.parse(sent.at(-1)!) as { spawns: number; model: string; effort: string; argv: string[] };
  assert.equal(res.spawns, 4);
  assert.equal(res.model, 'opus');

  await orch.handle(wa('USE_SONNET 6'));
  res = JSON.parse(sent.at(-1)!) as { spawns: number; model: string; effort: string; argv: string[] };
  assert.equal(res.spawns, 4);
  assert.equal(res.model, 'opus');
  assert.equal(res.effort, 'high');

  // Pin effort too via /effort high; subsequent low-effort override stays pinned at high.
  await orch.handle(wa('/effort high'));
  await orch.handle(wa('USE_HAIKU 7'));
  res = JSON.parse(sent.at(-1)!) as { spawns: number; model: string; effort: string; argv: string[] };
  assert.equal(res.spawns, 5);
  assert.equal(res.model, 'opus');
  assert.equal(res.effort, 'high');

  // Pin effort only (clear /model pin first) -> model override from beforeTurn is ignored too.
  await orch.handle(wa('/model default'));
  await orch.handle(wa('/effort low'));
  await orch.handle(wa('USE_OPUS 8'));
  res = JSON.parse(sent.at(-1)!) as { spawns: number; model: string; effort: string; argv: string[] };
  assert.equal(res.model, 'sonnet');
  assert.equal(res.effort, 'low');
});

test('/backend invokes onSessionReset with catalog, owner setConfig, and reply Note while /new and /resume omit setConfig', async (t) => {
  const dir = tmp('angelia-backend-compat-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'prof');
  const plgDir = join(dir, 'plugins', 'compat');
  mkdirSync(prof, { recursive: true });
  mkdirSync(plgDir, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# work\n');

  const resetLog = join(dir, 'resets.jsonl');
  writeFileSync(join(plgDir, 'package.json'), JSON.stringify({ name: 'compat', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
  writeFileSync(
    join(plgDir, 'index.mjs'),
    [
      "import { appendFileSync } from 'node:fs';",
      "import { definePlugin } from 'angelia-gateway/plugin';",
      `const resetLog = ${JSON.stringify(resetLog)};`,
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      '    api.registerTurnHook({',
      '      async onSessionReset(ctx) {',
      '        let models = null;',
      '        if (ctx.reason === "backend" && ctx.catalog && ctx.toBackend) {',
      '          models = (await ctx.catalog(ctx.toBackend)).models.map((m) => m.id);',
      '        }',
      '        appendFileSync(resetLog, JSON.stringify({',
      '          reason: ctx.reason,',
      '          fromBackend: ctx.fromBackend ?? null,',
      '          toBackend: ctx.toBackend ?? null,',
      '          hasSetConfig: typeof ctx.setConfig === "function",',
      '          hasCatalog: typeof ctx.catalog === "function",',
      '          models,',
      '        }) + "\\n");',
      '        if (ctx.reason === "backend" && ctx.config && ctx.setConfig) {',
      '          const r = ctx.setConfig("route", false);',
      '          return { note: `Plugin disabled for ${ctx.toBackend} (ok=${r.ok}); reconfigure before enabling.` };',
      '        }',
      '      },',
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  const table = join(dir, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(prof)}, model: sonnet }`,
      'routes:',
      '  - platform: whatsapp',
      '    chat: "group1"',
      '    profile: work',
      '    owners: ["15550000001"]',
      '    allow_from: ["*"]',
      '    plugins:',
      '      compat: { tier: haiku }',
      'whatsapp: {}',
      'defaults:',
      '  max_out_per_min: 1000',
      '',
    ].join('\n'),
  );

  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);
  pinPlugins(cfg, dir);
  const reg = await loadPlugins(cfg, { mode: 'daemon', stateDir: dir, configPath: table });

  const countFile = join(dir, 'spawns.txt');
  const fakeBin = makeSpawnCountingClaude(dir, countFile);
  const sent: string[] = [];
  const orch = new Orchestrator(
    cfg,
    { whatsapp: { send: async (_c, text) => { sent.push(text); } } },
    {
      stateDir: dir,
      bins: { 'claude-code': fakeBin, grok: '/bin/true' },
      plugins: reg,
      catalog: async (backend) => ({ models: [{ id: `${backend}-m1` }], efforts: ['low', 'high'], anyModel: false }),
      setPluginConfig: (o) => {
        return setPluginConfig({
          table,
          cfg,
          pluginId: o.pluginId,
          scope: o.scope === 'instance' ? { kind: 'instance' } : o.scope === 'profile' ? { kind: 'profile', profile: o.profile } : { kind: 'route', profile: o.profile, route: o.route! },
          value: o.value,
          instance: dir,
        });
      },
      switchBackend: async (profile, backend, route) => switchBackend({ table, cfg, profile, backend, route, instance: dir, home: dir }),
    },
  );
  t.after(() => orch.shutdown());

  const wa = (text: string) => ({
    platform: 'whatsapp' as const,
    chat: 'group1',
    sender: '15550000001',
    senderName: 'Owner',
    text,
    isGroup: true,
    mentioned: true,
    media: [],
  });

  await orch.handle(wa('seed first session'));
  const firstSid = orch.map.getActive('whatsapp:group1')!.id;

  await orch.handle(wa('/new'));
  await orch.handle(wa(`/resume ${firstSid.slice(0, 8)}`));
  await orch.handle(wa('/backend grok'));

  const resets = readFileSync(resetLog, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { reason: string; fromBackend: string | null; toBackend: string | null; hasSetConfig: boolean; hasCatalog: boolean; models: string[] | null });

  const newEvt = resets.find((r) => r.reason === 'new');
  const resumeEvt = resets.find((r) => r.reason === 'resume');
  const backendEvt = resets.find((r) => r.reason === 'backend');

  assert.ok(newEvt);
  assert.equal(newEvt.hasSetConfig, false);
  assert.ok(resumeEvt);
  assert.equal(resumeEvt.hasSetConfig, false);

  assert.ok(backendEvt);
  assert.equal(backendEvt.fromBackend, 'claude-code');
  assert.equal(backendEvt.toBackend, 'grok');
  assert.equal(backendEvt.hasSetConfig, true);
  assert.equal(backendEvt.hasCatalog, true);
  assert.deepEqual(backendEvt.models, ['grok-m1']);

  assert.ok(sent.at(-1)!.includes('Note: Plugin disabled for grok (ok=true); reconfigure before enabling.'));
  assert.equal(cfg.routes[0].plugins?.compat, false);
  assert.equal(loadConfig(table).routes[0].plugins?.compat, false);
  assert.equal(pendingRefusal(loadConfig(table), dir), undefined);
});

test('AcpBrain forwards session/prompt usage as acp-usage to onStreamRow and isolates throwing observers', async (t) => {
  const dir = tmp('angelia-acp-usage-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profDir = join(dir, 'prof');
  const gdir = join(dir, 'gemini');
  mkdirSync(profDir, { recursive: true });
  mkdirSync(gdir, { recursive: true });
  writeFileSync(join(profDir, 'CLAUDE.md'), '# agy\n');

  const fakeAgy = join(dir, 'fake-agy-usage.mjs');
  writeFileSync(
    fakeAgy,
    [
      '#!/usr/bin/env node',
      'let buf = "";',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (d) => {',
      '  buf += d;',
      '  let i;',
      '  while ((i = buf.indexOf("\\n")) !== -1) {',
      '    const line = buf.slice(0, i); buf = buf.slice(i + 1);',
      '    if (!line.trim()) continue;',
      '    const m = JSON.parse(line);',
      '    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });',
      '    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "u1", models: { availableModels: [{ modelId: "gemini-4-hydrogen-low" }] } } });',
      '    else if (m.method === "session/set_model" || m.method === "session/set_mode") send({ jsonrpc: "2.0", id: m.id, result: {} });',
      '    else if (m.method === "session/prompt") {',
      '      const text = String(m.params?.prompt?.[0]?.text ?? "");',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "u1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } } } });',
      '      const usage = text === "array" ? [] : text === "none" ? undefined : { inputTokens: 1200, cachedReadTokens: 4800, cachedWriteTokens: 0 };',
      '      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", ...(usage !== undefined ? { usage } : {}) } });',
      '    }',
      '  }',
      '});',
      '',
    ].join('\n'),
  );
  chmodSync(fakeAgy, 0o755);

  const rows: Record<string, unknown>[] = [];
  let shouldThrow = false;
  const brain = new AgyBrain(
    {
      cwd: profDir,
      backend: 'agy',
      model: 'gemini-4-hydrogen',
      effort: 'low',
      sandbox: false,
      permission_mode: 'default',
      add_dirs: [],
      plugins: {},
      shell: false,
      shell_timeout_seconds: 30,
      isolated: false,
      shared_write: false,
      unsafe_ok: true,
      tui: false,
      midturn: false,
      woken_line: true,
      capabilities: [],
      mcp_servers: {},
      permissions: { approve: [], refuse: [], ask: [], deny: [] },
      accept_from: [],
      answer_from: [],
      jobs: { agent_edit: false, agent_jobs_max: 5, turn_runs_per_day: 24, send_runs_per_day: 24, run_runs_per_day: 24, run_unsandboxed: false },
    },
    { id: 'u1', started: false },
    {
      bin: fakeAgy,
      geminiDir: gdir,
      stateDir: dir,
      onStreamRow: (row) => {
        rows.push(row);
        if (shouldThrow) throw new Error('observer boom');
      },
    },
  );
  brain.start();
  t.after(() => brain.stop());

  const runTurn = async (text: string) => {
    let finalText = '';
    let isError = false;
    for await (const ev of brain.turn(text)) {
      if (ev.kind === 'result') { finalText = ev.text; isError = ev.isError; }
    }
    return { finalText, isError };
  };

  assert.deepEqual(await runTurn('hello'), { finalText: 'ok:hello', isError: false });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'acp-usage');
  assert.deepEqual(rows[0].usage, { inputTokens: 1200, cachedReadTokens: 4800, cachedWriteTokens: 0 });

  // Throwing observer must not fail the turn.
  shouldThrow = true;
  assert.deepEqual(await runTurn('boom'), { finalText: 'ok:boom', isError: false });
  assert.equal(rows.length, 2);

  // Missing or array usage emits nothing.
  shouldThrow = false;
  assert.deepEqual(await runTurn('none'), { finalText: 'ok:none', isError: false });
  assert.deepEqual(await runTurn('array'), { finalText: 'ok:array', isError: false });
  assert.equal(rows.length, 2);
});

test('R2-L2: /backend on one route omits setConfig for another route whose owner differs', async (t) => {
  const dir = tmp('angelia-backend-owner-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'prof');
  const plgDir = join(dir, 'plugins', 'compat2');
  mkdirSync(prof, { recursive: true });
  mkdirSync(plgDir, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# work\n');

  const resetLog = join(dir, 'resets.jsonl');
  writeFileSync(join(plgDir, 'package.json'), JSON.stringify({ name: 'compat2', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
  writeFileSync(
    join(plgDir, 'index.mjs'),
    [
      "import { appendFileSync } from 'node:fs';",
      "import { definePlugin } from 'angelia-gateway/plugin';",
      `const resetLog = ${JSON.stringify(resetLog)};`,
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      '    api.registerTurnHook({',
      '      onSessionReset(ctx) {',
      '        if (ctx.reason === "backend") {',
      '          appendFileSync(resetLog, JSON.stringify({ key: ctx.key, hasSetConfig: typeof ctx.setConfig === "function" }) + "\\n");',
      '          if (ctx.setConfig) ctx.setConfig("route", false);',
      '        }',
      '      },',
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  const table = join(dir, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(prof)}, backend: claude-code }`,
      'routes:',
      '  - platform: telegram',
      '    chat: "1"',
      '    profile: work',
      '    owners: ["100"]',
      '    allow_from: ["*"]',
      '    plugins:',
      '      compat2: true',
      '  - platform: telegram',
      '    chat: "2"',
      '    profile: work',
      '    owners: ["200"]',
      '    allow_from: ["*"]',
      '    plugins:',
      '      compat2: true',
      'telegram: {}',
      'defaults:',
      '  max_out_per_min: 1000',
      '',
    ].join('\n'),
  );

  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);
  pinPlugins(cfg, dir);
  const reg = await loadPlugins(cfg, { mode: 'daemon', stateDir: dir, configPath: table });

  const countFile = join(dir, 'spawns.txt');
  const fakeBin = makeSpawnCountingClaude(dir, countFile);
  const orch = new Orchestrator(
    cfg,
    { telegram: { send: async () => {} } },
    {
      stateDir: dir,
      bins: { 'claude-code': fakeBin, grok: '/bin/true' },
      plugins: reg,
      setPluginConfig: (o) => setPluginConfig({
        table,
        cfg,
        pluginId: o.pluginId,
        scope: o.scope === 'instance' ? { kind: 'instance' } : o.scope === 'profile' ? { kind: 'profile', profile: o.profile } : { kind: 'route', profile: o.profile, route: o.route! },
        value: o.value,
        instance: dir,
      }),
      switchBackend: async (profile, backend, route) => switchBackend({ table, cfg, profile, backend, route, instance: dir, home: dir }),
    },
  );
  t.after(() => orch.shutdown());

  const sendTg = (chat: string, sender: string, text: string) => orch.handle({
    platform: 'telegram',
    chat,
    sender,
    senderName: 'U',
    text,
    isGroup: true,
    mentioned: true,
    media: [],
  });

  await sendTg('1', '100', 'hi 1');
  await sendTg('2', '200', 'hi 2');
  await sendTg('1', '100', '/backend grok');

  const events = readFileSync(resetLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { key: string; hasSetConfig: boolean });
  assert.deepEqual(events.find((e) => e.key === 'telegram:1'), { key: 'telegram:1', hasSetConfig: true });
  assert.deepEqual(events.find((e) => e.key === 'telegram:2'), { key: 'telegram:2', hasSetConfig: false });
  assert.equal(loadConfig(table).routes[0].plugins?.compat2, false);
  assert.equal(loadConfig(table).routes[1].plugins?.compat2, true);
});
