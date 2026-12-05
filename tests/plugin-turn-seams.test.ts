import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { switchBackend } from '../src/instance/switch-backend.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { pinPlugins } from '../src/plugin/pins.js';
import { PluginRegistry, TURN_HOOK_MAX_TIMEOUT_MS } from '../src/plugin/registry.js';
import type { BeforeTurnContext, SessionResetContext } from '../src/plugin/types.js';

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

/** Mock Claude script supporting normal replies, [SILENT], usage limit, API 503 error, and open subagent task. */
function makeMockClaude(dir: string): string {
  const file = join(dir, 'mock-claude.mjs');
  writeFileSync(
    file,
    [
      '#!/usr/bin/env node',
      "import { createInterface } from 'node:readline';",
      'const sid = process.argv.includes("--session-id") ? process.argv[process.argv.indexOf("--session-id") + 1] : process.argv[process.argv.indexOf("--resume") + 1];',
      'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'let inited = false;',
      'let erroredOnce = false;',
      'const rl = createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.type === 'control_request') { out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } }); return; }",
      "  if (msg.type !== 'user') return;",
      '  if (!inited) { inited = true; out({ type: "system", subtype: "init", session_id: sid, apiKeySource: "none", claude_code_version: "2.1.270" }); }',
      '  const text = String(msg.message?.content ?? "");',
      '  if (text.includes("TRIGGER_SILENT")) { out({ type: "result", subtype: "success", is_error: false, result: "[SILENT]" }); return; }',
      '  if (text.includes("TRIGGER_LIMIT")) {',
      '    out({ type: "result", subtype: "success", is_error: true, result: "You\'ve hit your usage limit|" + (Date.now() - 1000) });',
      '    return;',
      '  }',
      '  if (text.includes("TRIGGER_503") && !erroredOnce) {',
      '    erroredOnce = true;',
      '    out({ type: "assistant", isApiErrorMessage: true, message: { content: "API Error: 503 Service Unavailable" } });',
      '    out({ type: "result", subtype: "success", is_error: true, result: "API Error: 503 Service Unavailable" });',
      '    return;',
      '  }',
      '  if (text.includes("OPEN_TASK")) {',
      '    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t_open", name: "Agent", input: { run_in_background: true } }] } });',
      '    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t_open", content: "agentId: a1" }] } });',
      '    out({ type: "system", subtype: "task_started", is_backgrounded: true, tool_use_id: "t_open" });',
      '    out({ type: "result", subtype: "success", is_error: false, result: "spawned" });',
      '    return;',
      '  }',
      '  out({ type: "result", subtype: "success", is_error: false, result: "answer:" + text.split("\\n\\n").pop() });',
      '});',
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
  return file;
}

test('route-scoped hooks skip routes set to false even when instance/profile enabled', async (t) => {
  const dir = tmp('angelia-turn-route-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'prof');
  const plgDir = join(dir, 'plugins', 'rtplg');
  mkdirSync(prof, { recursive: true });
  mkdirSync(plgDir, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# work\n');
  writeFileSync(join(plgDir, 'check.mjs'), 'export async function check() { return { block: false }; }\n');
  writeFileSync(join(plgDir, 'package.json'), JSON.stringify({ name: 'rtplg', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
  const logFile = join(dir, 'calls.jsonl');
  writeFileSync(
    join(plgDir, 'index.mjs'),
    [
      "import { appendFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "import { definePlugin } from 'angelia-gateway/plugin';",
      `const logFile = ${JSON.stringify(logFile)};`,
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      '    api.registerTurnHook({',
      '      beforeTurn(ctx) {',
      '        appendFileSync(logFile, JSON.stringify({ phase: "beforeTurn", key: ctx.key, tag: ctx.config.tag }) + "\\n");',
      '      },',
      '      afterTurn(ctx) {',
      '        appendFileSync(logFile, JSON.stringify({ phase: "afterTurn", key: ctx.key }) + "\\n");',
      '      },',
      '    });',
      '    api.registerBrainHook({',
      '      beforeLaunch(ctx) {',
      '        appendFileSync(logFile, JSON.stringify({ phase: "beforeLaunch", key: ctx.key }) + "\\n");',
      '      },',
      '      onStreamRow(ctx) {',
      '        if (ctx.row?.type === "result") appendFileSync(logFile, JSON.stringify({ phase: "onStreamRow", key: ctx.key }) + "\\n");',
      '      },',
      '      onBrainEvent(ctx) {',
      '        if (ctx.event?.kind === "result") appendFileSync(logFile, JSON.stringify({ phase: "onBrainEvent", key: ctx.key }) + "\\n");',
      '      },',
      '    });',
      '    api.registerStopCheck({ script: join(api.pluginDir, "check.mjs") });',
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
      `  work: { cwd: ${JSON.stringify(prof)} }`,
      'routes:',
      '  - platform: telegram',
      '    chat: "1"',
      '    profile: work',
      '    plugins:',
      '      rtplg: { tag: route-a }',
      '  - platform: telegram',
      '    chat: "2"',
      '    profile: work',
      '    plugins:',
      '      rtplg: false',
      'telegram: {}',
      'defaults:',
      '  max_out_per_min: 1000',
      'plugins:',
      '  rtplg: { enabled: true, config: { tag: inst } }',
      '',
  ].join('\n'),
  );

  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);
  pinPlugins(cfg, dir);
  const reg = await loadPlugins(cfg, { mode: 'daemon', stateDir: dir, configPath: table });

  assert.equal(reg.stopChecksForProfile('work', cfg, cfg.routes[0]).length, 1);
  assert.equal(reg.stopChecksForProfile('work', cfg, cfg.routes[1]).length, 0);

  const fakeBin = makeMockClaude(dir);
  const orch = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: dir, bins: { 'claude-code': fakeBin }, plugins: reg });
  t.after(() => orch.shutdown());

  await orch.injectTurn('telegram:1', 'hello A');
  await orch.injectTurn('telegram:2', 'hello B');
  await new Promise((r) => setTimeout(r, 40));

  const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { phase: string; key: string; tag?: string });
  assert.ok(calls.some((c) => c.phase === 'beforeTurn' && c.key === 'telegram:1' && c.tag === 'route-a'));
  assert.ok(calls.some((c) => c.phase === 'beforeLaunch' && c.key === 'telegram:1'));
  assert.ok(calls.some((c) => c.phase === 'onStreamRow' && c.key === 'telegram:1'));
  assert.ok(calls.some((c) => c.phase === 'onBrainEvent' && c.key === 'telegram:1'));
  assert.ok(calls.some((c) => c.phase === 'afterTurn' && c.key === 'telegram:1'));
  assert.equal(calls.some((c) => c.key === 'telegram:2'), false, 'disabled route must run zero hooks');
});

test('BeforeTurnContext extras, replyFooter, timeoutMs clamping, and onSessionReset hooks', async (t) => {
  const dir = tmp('angelia-turn-seams-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'prof');
  mkdirSync(prof, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# work\n');

  const table = join(dir, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(prof)}, model: sonnet, effort: high }`,
      'routes:',
      '  - platform: whatsapp',
      '    chat: "group1"',
      '    profile: work',
      '    owners: ["15550000001"]',
      '    allow_from: ["*"]',
      '  - platform: telegram',
      '    chat: "10"',
      '    profile: work',
      'whatsapp: {}',
      'telegram: {}',
      'defaults:',
      '  max_out_per_min: 1000',
      '  api_retry_minutes: [0.001]',
      'plugins:',
      '  slowturn: true',
      '',
    ].join('\n'),
  );
  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);

  const reg = new PluginRegistry(() => {}, { timeouts: { hookMs: 40, startMs: 1000 } });
  reg.initPlugin({ id: 'slowturn' });

  const contexts: BeforeTurnContext[] = [];
  const afters: { answer?: string }[] = [];
  const resets: SessionResetContext[] = [];
  assert.equal(TURN_HOOK_MAX_TIMEOUT_MS, 30_000);

  reg.addTurnHook('slowturn', {
    // Past registry's 40ms default hookMs, clamped safely under 30s.
    timeoutMs: 250,
    async beforeTurn(ctx) {
      await new Promise((r) => setTimeout(r, 70));
      contexts.push(ctx);
      if (ctx.text.includes('WITH_FOOTER') || ctx.text.includes('TRIGGER_SILENT') || ctx.text.includes('TRIGGER_LIMIT')) {
        return { replyFooter: '_via sonnet_' };
      }
      return {};
    },
    afterTurn(ctx) {
      afters.push({ answer: ctx.answer });
    },
    onSessionReset(ctx) {
      resets.push(ctx);
    },
  });

  const sent: { chat: string; text: string }[] = [];
  const fakeBin = makeMockClaude(dir);
  const orch = new Orchestrator(
    cfg,
    {
      whatsapp: { send: async (chat, text) => { sent.push({ chat, text }); } },
      telegram: { send: async (chat, text) => { sent.push({ chat, text }); } },
    },
    {
      stateDir: dir,
      bins: { 'claude-code': fakeBin, grok: '/bin/true' },
      plugins: reg,
      apiRetryMs: 10,
      resendSlackMs: 5,
      catalog: async () => ({ models: [{ id: 'sonnet' }, { id: 'opus' }], efforts: ['low', 'high'], anyModel: false }),
      switchBackend: async (profile, backend, route) => switchBackend({ table, cfg, profile, backend, route, instance: dir, home: dir }),
    },
  );
  t.after(() => orch.shutdown());

  const wa = (sender: string, text: string) => ({
    platform: 'whatsapp' as const,
    chat: 'group1',
    sender,
    senderName: sender,
    text,
    isGroup: true,
    mentioned: true,
    media: [],
  });
  const tg = (text: string) => ({
    platform: 'telegram' as const,
    chat: '10',
    sender: '10',
    senderName: 'Owner',
    text,
    isGroup: false,
    mentioned: true,
    media: [],
  });

  // 1. Non-owner message -> isOwner=false, recentMessages empty, unpinned, activeModel/Effort populated.
  await orch.handle(wa('15550000002', 'WITH_FOOTER hello'));
  assert.equal(contexts[0].isOwner, false);
  assert.equal(contexts[0].route?.chat, 'group1');
  assert.equal(contexts[0].activeModel, 'sonnet');
  assert.equal(contexts[0].activeEffort, 'high');
  assert.equal(contexts[0].pinned, false);
  assert.equal(contexts[0].hasOpenTasks, false);
  assert.equal(contexts[0].recentMessages.length, 0);
  // replyFooter appended to delivered message, omitted from afterTurn.answer and recent log.
  assert.match(sent.at(-1)!.text, /answer:WITH_FOOTER hello\n\n_via sonnet_$/);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(afters[0]?.answer, 'answer:WITH_FOOTER hello');

  // 2. Owner message sees prior turn in recentMessages, and open background task sets hasOpenTasks=true on next turn.
  await orch.handle(wa('15550000001', 'OPEN_TASK start'));
  assert.equal(contexts[1].isOwner, true);
  assert.equal(contexts[1].recentMessages.length, 2);
  assert.equal(contexts[1].recentMessages[1].text, 'answer:WITH_FOOTER hello');

  await orch.handle(wa('15550000001', 'check open task'));
  assert.equal(contexts[2].hasOpenTasks, true);

  // 3. /model sets pinned=true and activeModel='opus'.
  await orch.handle(wa('15550000001', '/model opus'));
  await orch.handle(wa('15550000001', 'after pin'));
  assert.equal(contexts[3].pinned, true);
  assert.equal(contexts[3].activeModel, 'opus');

  // 4. [SILENT] and usage limit do NOT get replyFooter.
  const beforeSilent = sent.length;
  await orch.handle(tg('TRIGGER_SILENT'));
  assert.equal(sent.length, beforeSilent);

  await orch.handle(tg('TRIGGER_LIMIT'));
  assert.ok(!sent.slice(-2).some((m) => m.text.includes('_via sonnet_')));

  // 5. /resend triggers resending=true.
  await orch.handle(tg('/resend'));
  for (let k = 0; k < 40 && !contexts.some((c) => c.resending); k++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(contexts.some((c) => c.resending), true);

  // 6. API retry triggers retried=true.
  await orch.handle(wa('15550000001', 'TRIGGER_503'));
  assert.equal(contexts.some((c) => c.retried), true);

  // 7. onSessionReset fires on /new, /resume, and /backend.
  const firstSid = orch.map.getActive('whatsapp:group1')!.id;
  await orch.handle(wa('15550000001', '/new'));
  assert.equal(resets.at(-1)?.reason, 'new');
  assert.equal(resets.at(-1)?.key, 'whatsapp:group1');

  await orch.handle(wa('15550000001', `/resume ${firstSid.slice(0, 8)}`));
  assert.equal(resets.at(-1)?.reason, 'resume');
  assert.equal(resets.at(-1)?.key, 'whatsapp:group1');

  await orch.handle(wa('15550000001', '/backend grok'));
  const backendResets = resets.filter((r) => r.reason === 'backend');
  assert.ok(backendResets.length >= 2);
  assert.equal(backendResets[0].fromBackend, 'claude-code');
  assert.equal(backendResets[0].toBackend, 'grok');
});
