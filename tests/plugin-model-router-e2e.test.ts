import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pendingRefusal, writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { setPluginConfig } from '../src/instance/plugin-config.js';
import { switchBackend } from '../src/instance/switch-backend.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { NOT_OWNER_LINE } from '../src/core/deliver/text.js';
import { pluginCommand } from '../src/plugin/cli.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { pinPlugins } from '../src/plugin/pins.js';
import type { Route } from '../src/instance/config/schema.js';

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

function makeFakeClaude(dir: string): string {
  const file = join(dir, 'fake-claude.mjs');
  writeFileSync(
    file,
    [
      '#!/usr/bin/env node',
      "import { createInterface } from 'node:readline';",
      'const idxModel = process.argv.indexOf("--model");',
      'const idxEffort = process.argv.indexOf("--effort");',
      'const model = idxModel >= 0 ? process.argv[idxModel + 1] : "default";',
      'const effort = idxEffort >= 0 ? process.argv[idxEffort + 1] : null;',
      'const sid = process.argv.includes("--session-id") ? process.argv[process.argv.indexOf("--session-id") + 1] : process.argv[process.argv.indexOf("--resume") + 1];',
      'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'let inited = false;',
      'const rl = createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.type === 'control_request') { out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } }); return; }",
      "  if (msg.type !== 'user') return;",
      '  if (!inited) { inited = true; out({ type: "system", subtype: "init", session_id: sid, apiKeySource: "none", claude_code_version: "2.1.270" }); }',
      '  const text = String(msg.message?.content ?? "");',
      '  if (text.includes("WARM_TOKENS")) {',
      '    out({ type: "assistant", message: { content: [{ type: "text", text: "warmed" }], usage: { input_tokens: 6200, cache_creation: { ephemeral_5m_input_tokens: 100 } } } });',
      '  }',
      '  out({ type: "result", subtype: "success", is_error: false, result: JSON.stringify({ model, effort, body: text.split("\\n\\n").pop() }), usage: { input_tokens: 6200, cache_creation: { ephemeral_5m_input_tokens: 100 } } });',
      '});',
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
  return file;
}

function makeFakeAgyClassifier(dir: string, countFile: string): string {
  const file = join(dir, 'fake-agy-classifier.mjs');
  writeFileSync(
    file,
    [
      '#!/usr/bin/env node',
      "import { appendFileSync } from 'node:fs';",
      `const countFile = ${JSON.stringify(countFile)};`,
      'let buf = "";',
      'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (d) => {',
      '  buf += d;',
      '  let idx;',
      '  while ((idx = buf.indexOf("\\n")) !== -1) {',
      '    const line = buf.slice(0, idx);',
      '    buf = buf.slice(idx + 1);',
      '    if (!line.trim()) continue;',
      '    const m = JSON.parse(line);',
      '    if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });',
      '    else if (m.method === "session/new") out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "clf-1", models: { availableModels: [{ modelId: "gemini-4-hydrogen-low" }] } } });',
      '    else if (m.method === "session/set_model" || m.method === "session/set_mode") out({ jsonrpc: "2.0", id: m.id, result: { ok: true } });',
      '    else if (m.method === "session/prompt") {',
      '      appendFileSync(countFile, "1\\n");',
      '      const text = String(m.params?.prompt?.[0]?.text ?? "");',
      '      let answer;',
      '      if (text.includes("Output ONLY JSON in one of two shapes")) {',
      '        if (text.includes("MULTI_STEP_ASK")) {',
      '          answer = JSON.stringify({ status: "question", message: "Which heavy model do you prefer?" });',
      '        } else {',
      '          answer = JSON.stringify({',
      '            status: "ready",',
      '            message: "Configured",',
      '            config: {',
      '              router: { backend: "agy", model: "gemini-4-hydrogen", effort: "low" },',
      '              tiers: { fast: { model: "haiku", effort: "low" }, heavy: { model: "opus", effort: "high" } },',
      '              default: "fast",',
      '              badge: "switch",',
      '            },',
      '          });',
      '        }',
      '      } else if (text.includes("GO_HEAVY")) {',
      '        answer = JSON.stringify({ tier: "heavy", confidence: "high" });',
      '      } else {',
      '        answer = JSON.stringify({ tier: "fast", confidence: "low" });',
      '      }',
      '      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "clf-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } } } });',
      '      out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });',
      '    }',
      '  }',
      '});',
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
  return file;
}

test('e2e: model-router cross-backend routing, stickiness, /router commands, /router set setup, and /backend compatibility', async (t) => {
  const dir = tmp('angelia-mr-e2e-');
  let reg: Awaited<ReturnType<typeof loadPlugins>> | undefined;
  let orch: Orchestrator | undefined;
  const prevAgyBin = process.env.ANGELIA_MODEL_ROUTER_BIN_AGY;
  t.after(async () => {
    if (prevAgyBin === undefined) delete process.env.ANGELIA_MODEL_ROUTER_BIN_AGY;
    else process.env.ANGELIA_MODEL_ROUTER_BIN_AGY = prevAgyBin;
    try { await orch?.shutdown(); } finally {
      try { await reg?.stopAll(); } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  const ws = join(dir, 'workspace');
  const profWork = join(ws, 'profiles', 'work');
  const profSetup = join(ws, 'profiles', 'setup');
  mkdirSync(profWork, { recursive: true });
  mkdirSync(profSetup, { recursive: true });
  writeFileSync(join(profWork, 'CLAUDE.md'), '# work\n');
  writeFileSync(join(profSetup, 'CLAUDE.md'), '# setup\n');

  const table = join(ws, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(profWork)}, backend: claude-code, model: sonnet }`,
      `  setup: { cwd: ${JSON.stringify(profSetup)}, backend: claude-code, model: sonnet }`,
      'routes:',
      '  - platform: whatsapp',
      '    chat: "1@g.us"',
      '    profile: work',
      '    owners: ["15550000001"]',
      '    allow_from: ["*"]',
      '  - platform: whatsapp',
      '    chat: "2@g.us"',
      '    profile: work',
      '    owners: ["15550000001"]',
      '    allow_from: ["*"]',
      '    plugins:',
      '      model-router: false',
      '  - platform: whatsapp',
      '    chat: "3@g.us"',
      '    profile: setup',
      '    owners: ["15550000001"]',
      '    allow_from: ["*"]',
      '    plugins:',
      '      model-router: true',
      'whatsapp: {}',
      'onboard:',
      '  owners: ["15550000001"]',
      'defaults:',
      '  max_out_per_min: 1000',
      'plugins:',
      '  model-router:',
      '    enabled: true',
      '    config:',
      '      router: { backend: agy, model: gemini-4-hydrogen, effort: low }',
      '      tiers:',
      '        fast: { model: haiku, effort: low }',
      '        medium: { model: sonnet, effort: medium }',
      '        heavy: { model: opus, effort: high }',
      '      default: medium',
      '      badge: switch',
      '',
    ].join('\n'),
  );

  // Install via real pluginCommand by bundled short name so package plugin resolution and manifest are exercised.
  await pluginCommand(['install', 'model-router'], { stateDir: dir, configPath: table, env: {} });

  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);
  pinPlugins(cfg, dir);

  const countFile = join(dir, 'agy-calls.txt');
  const fakeAgyBin = makeFakeAgyClassifier(dir, countFile);
  const fakeClaudeBin = makeFakeClaude(dir);
  process.env.ANGELIA_MODEL_ROUTER_BIN_AGY = fakeAgyBin;

  reg = await loadPlugins(cfg, { mode: 'daemon', stateDir: dir, configPath: table });

  const sent: { chat: string; text: string }[] = [];
  orch = new Orchestrator(
    cfg,
    { whatsapp: { send: async (chat, text) => { sent.push({ chat, text }); } } },
    {
      stateDir: dir,
      bins: { 'claude-code': fakeClaudeBin, codex: '/bin/true', grok: '/bin/true', agy: fakeAgyBin },
      plugins: reg,
      catalog: async (backend) => {
        if (backend === 'codex') throw new Error('codex catalog down');
        return {
          models: backend === 'agy'
            ? [{ id: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high'] }]
            : backend === 'grok'
              ? [{ id: 'grok-m1' }]
              : [{ id: 'haiku' }, { id: 'sonnet' }, { id: 'opus' }],
          efforts: ['low', 'medium', 'high'],
          anyModel: false,
        };
      },
      switchBackend: async (profile, backend, route) => switchBackend({ table, cfg, profile, backend, route, instance: dir, home: dir }),
      setPluginConfig: (o: { pluginId: string; scope: 'route' | 'profile' | 'instance'; profile: string; route?: Pick<Route, 'platform' | 'chat' | 'thread'>; value: boolean | Record<string, unknown> | null }) => {
        const scope = o.scope === 'instance'
          ? { kind: 'instance' as const }
          : o.scope === 'profile'
            ? { kind: 'profile' as const, profile: o.profile }
            : { kind: 'route' as const, profile: o.profile, route: o.route! };
        return setPluginConfig({ table, cfg, pluginId: o.pluginId, scope, value: o.value, instance: dir });
      },
    },
  );

  const wa = (chat: string, sender: string, text: string) => ({
    platform: 'whatsapp' as const,
    chat,
    sender,
    senderName: sender,
    text,
    isGroup: true,
    mentioned: true,
    media: [],
  });
  const agyCount = () => {
    try { return readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length; }
    catch { return 0; }
  };

  // 1. Cross-backend routing on 1@g.us: cold -> fast, warm -> stay fast (silent), hot -> upgrade heavy, hot on heaviest -> 0 spawns!
  await orch.handle(wa('1@g.us', '15550000001', 'WARM_TOKENS hi'));
  assert.match(sent.at(-1)!.text, /"model":"haiku","effort":"low"/);
  assert.match(sent.at(-1)!.text, /_via claude-code · haiku \(low\) \[fast\]_/);
  assert.equal(agyCount(), 1);

  await orch.handle(wa('1@g.us', '15550000001', 'WARM_TOKENS follow up'));
  assert.match(sent.at(-1)!.text, /"model":"haiku"/);
  assert.doesNotMatch(sent.at(-1)!.text, /_via /);
  assert.equal(agyCount(), 2);

  await orch.handle(wa('1@g.us', '15550000001', 'WARM_TOKENS GO_HEAVY'));
  assert.match(sent.at(-1)!.text, /"model":"opus","effort":"high"/);
  assert.match(sent.at(-1)!.text, /_via claude-code · opus \(high\) \[heavy\]_/);
  assert.equal(agyCount(), 3);

  await orch.handle(wa('1@g.us', '15550000001', 'WARM_TOKENS next'));
  assert.match(sent.at(-1)!.text, /"model":"opus"/);
  assert.doesNotMatch(sent.at(-1)!.text, /_via /);
  assert.equal(agyCount(), 3);

  // Scheduled turn on active heavy session preserves opus without reclassifying or reverting to base sonnet.
  await orch.injectTurn('whatsapp:1@g.us', 'scheduled check');
  assert.match(sent.at(-1)!.text, /"model":"opus"/);
  assert.equal(agyCount(), 3);

  // 2. /status and /router commands (including owner-only gate and pins).
  await orch.handle(wa('1@g.us', '15550000001', '/status'));
  assert.match(sent.at(-1)!.text, /Router: on \(heavy, auto, via agy\/gemini-4-hydrogen\)/);

  await orch.handle(wa('1@g.us', '15550000001', '/router'));
  assert.match(sent.at(-1)!.text, /Stats \(session\): fast:2, heavy:2/);
  assert.match(sent.at(-1)!.text, /Cache: hot/);

  await orch.handle(wa('1@g.us', '15550000002', '/router off'));
  assert.equal(sent.at(-1)!.text, NOT_OWNER_LINE);

  await orch.handle(wa('1@g.us', '15550000001', '/router medium'));
  assert.match(sent.at(-1)!.text, /Pinned session to tier "medium"/);
  await orch.handle(wa('1@g.us', '15550000001', 'WARM_TOKENS pinned turn'));
  assert.match(sent.at(-1)!.text, /"model":"sonnet"/);
  assert.equal(agyCount(), 3);

  await orch.handle(wa('1@g.us', '15550000001', '/router auto'));
  assert.match(sent.at(-1)!.text, /resumed automatic tier selection/);
  await orch.handle(wa('1@g.us', '15550000001', '/router help'));
  assert.match(sent.at(-1)!.text, /\/router set/);

  // 3. Disabled route 2@g.us ignores router, then /router on re-enables and /router off disables again.
  await orch.handle(wa('2@g.us', '15550000001', 'hello disabled route'));
  assert.match(sent.at(-1)!.text, /"model":"sonnet"/);
  assert.equal(agyCount(), 3);

  await orch.handle(wa('2@g.us', '15550000001', '/router on'));
  assert.match(sent.at(-1)!.text, /Router enabled on this chat/);
  await orch.handle(wa('2@g.us', '15550000001', 'first on 2'));
  assert.match(sent.at(-1)!.text, /"model":"haiku"/);
  assert.equal(agyCount(), 4);
  await orch.handle(wa('2@g.us', '15550000001', '/router off'));
  assert.match(sent.at(-1)!.text, /Router disabled on this chat/);

  // 4. Isolated /router set setup flow on 3@g.us: owner intercepted without Claude spawn, non-owner passes through, inline confirm saves cleanly.
  // Override route 3@g.us to plain unconfigured router config so setup tests from scratch while keeping instance config untouched.
  setPluginConfig({
    table,
    cfg,
    pluginId: 'model-router',
    scope: { kind: 'route', profile: 'setup', route: { platform: 'whatsapp', chat: '3@g.us' } },
    value: {},
    instance: dir,
  });
  await orch.handle(wa('3@g.us', '15550000001', '/router set'));
  assert.match(sent.at(-1)!.text, /Available models: haiku, sonnet, opus/);

  // Non-owner in group passes straight through to Claude agent without triggering setup helper.
  await orch.handle(wa('3@g.us', '15550000002', 'member chat'));
  assert.match(sent.at(-1)!.text, /"body":"member chat"/);

  // Owner reply is intercepted by setup helper (asks follow-up, does NOT hit Claude).
  await orch.handle(wa('3@g.us', '15550000001', 'MULTI_STEP_ASK'));
  assert.equal(sent.at(-1)!.text, 'Which heavy model do you prefer?');

  // Cancel discards setup cleanly.
  await orch.handle(wa('3@g.us', '15550000001', '/router cancel'));
  assert.equal(sent.at(-1)!.text, 'Router setup cancelled.');

  // Inline /router set + /router confirm writes valid config atomically to routing.yaml & accepted.json.
  await orch.handle(wa('3@g.us', '15550000001', '/router set use agy with haiku fast and opus heavy'));
  assert.match(sent.at(-1)!.text, /Model router setup preview/);
  assert.match(sent.at(-1)!.text, /\/router confirm/);
  await orch.handle(wa('3@g.us', '15550000001', '/router confirm'));
  assert.match(sent.at(-1)!.text, /Saved model-router configuration/);
  assert.equal((cfg.routes[2].plugins?.['model-router'] as Record<string, unknown>)?.default, 'fast');
  assert.equal(pendingRefusal(loadConfig(table), dir), undefined);

  // 4b. /router off -> /router on preserves custom route tiers instead of wiping them.
  await orch.handle(wa('3@g.us', '15550000001', '/router off'));
  assert.match(sent.at(-1)!.text, /Router disabled on this chat/);
  const disabledRoute3 = loadConfig(table).routes[2].plugins?.['model-router'] as Record<string, unknown>;
  assert.equal(disabledRoute3.enabled, false);
  assert.equal(disabledRoute3.default, 'fast');
  const agyBeforeOff = agyCount();
  await orch.handle(wa('3@g.us', '15550000001', 'turn while custom route off'));
  assert.match(sent.at(-1)!.text, /"model":"sonnet"/);
  assert.equal(agyCount(), agyBeforeOff);

  await orch.handle(wa('3@g.us', '15550000001', '/router on'));
  assert.match(sent.at(-1)!.text, /Router enabled on this chat/);
  const restoredRoute3 = loadConfig(table).routes[2].plugins?.['model-router'] as Record<string, unknown>;
  assert.equal(restoredRoute3.enabled, undefined);
  assert.equal(restoredRoute3.default, 'fast');
  await orch.handle(wa('3@g.us', '15550000001', 'turn after custom route restored'));
  assert.match(sent.at(-1)!.text, /"model":"haiku"/);
  assert.equal(agyCount(), agyBeforeOff + 1);

  // 4c. Transient catalog failure on /backend preserves custom route config safely.
  await orch.handle(wa('3@g.us', '15550000001', '/backend codex'));
  assert.match(sent.at(-1)!.text, /Could not fetch codex model catalog/);
  const keptRoute3 = loadConfig(table).routes[2].plugins?.['model-router'] as Record<string, unknown>;
  assert.equal(keptRoute3.default, 'fast');
  assert.equal(keptRoute3.enabled, undefined);

  // 4d. Incompatible backend on custom route preserves custom config with enabled: false.
  await orch.handle(wa('3@g.us', '15550000001', '/backend grok'));
  assert.match(sent.at(-1)!.text, /Disabled model-router on this route/);
  const disabledAfterBackend3 = loadConfig(table).routes[2].plugins?.['model-router'] as Record<string, unknown>;
  assert.equal(disabledAfterBackend3.enabled, false);
  assert.equal(disabledAfterBackend3.default, 'fast');
  assert.equal(pendingRefusal(loadConfig(table), dir), undefined);

  // 4e. afterTurn hook refreshes lastTurnAt on ok: true and leaves it unchanged on ok: false.
  await reg.stopAll();
  const statePath = join(dir, 'model-router', 'state.json');
  const readLastTurn = () =>
    (JSON.parse(readFileSync(statePath, 'utf8')) as { chats: Record<string, { lastTurnAt?: number }> }).chats['whatsapp:1@g.us']?.lastTurnAt;
  const beforeAfterTurn = readLastTurn();
  assert.equal(typeof beforeAfterTurn, 'number');
  await new Promise((r) => setTimeout(r, 15));
  await reg.runAfterTurn(cfg, {
    key: 'whatsapp:1@g.us',
    profileName: 'main',
    route: cfg.routes[0],
    profile: cfg.profiles.main,
    text: 'failed',
    reply: '',
    ok: false,
    sessionId: orch.map.getActive('whatsapp:1@g.us')?.id,
  });
  await reg.stopAll();
  assert.equal(readLastTurn(), beforeAfterTurn);
  await reg.runAfterTurn(cfg, {
    key: 'whatsapp:1@g.us',
    profileName: 'main',
    route: cfg.routes[0],
    profile: cfg.profiles.main,
    text: 'ok',
    reply: 'done',
    ok: true,
    sessionId: orch.map.getActive('whatsapp:1@g.us')?.id,
  });
  await reg.stopAll();
  assert.ok((readLastTurn() ?? 0) > beforeAfterTurn!);

  // 5. /new & /resume reset session state while keeping cumulativeStats.
  const firstSid = orch.map.getActive('whatsapp:1@g.us')!.id;
  await orch.handle(wa('1@g.us', '15550000001', '/new'));
  await orch.handle(wa('1@g.us', '15550000001', '/router'));
  assert.match(sent.at(-1)!.text, /Active: none/);
  assert.match(sent.at(-1)!.text, /Stats \(session\): none/);
  assert.match(sent.at(-1)!.text, /Stats \(total\): fast:2, heavy:2, medium:1(?:\n|$)/);

  await orch.handle(wa('1@g.us', '15550000001', `/resume ${firstSid.slice(0, 8)}`));
  await orch.handle(wa('1@g.us', '15550000001', '/router'));
  assert.match(sent.at(-1)!.text, /Active: none/);

  // 6. /backend grok on 1@g.us auto-disables incompatible claude-code tiers on that route and emits Note.
  await orch.handle(wa('1@g.us', '15550000001', '/backend grok'));
  assert.match(sent.at(-1)!.text, /Disabled model-router on this route/);
  assert.match(sent.at(-1)!.text, /run \/router set for grok/);
  assert.equal(cfg.routes[0].plugins?.['model-router'], false);
  assert.equal(loadConfig(table).routes[0].plugins?.['model-router'], false);
  assert.equal(pendingRefusal(loadConfig(table), dir), undefined);
});
