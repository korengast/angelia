import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { setPluginConfig } from '../src/instance/plugin-config.js';
import { switchBackend } from '../src/instance/switch-backend.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { pinPlugins } from '../src/plugin/pins.js';
import { PluginRegistry } from '../src/plugin/registry.js';
import type { ChatCommandContext, PluginConfigResult, ResolvedRoute } from '../src/plugin/types.js';
import type { Route } from '../src/instance/config/schema.js';

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

function writePlugin(dir: string, id: string, body: string) {
  const pdir = join(dir, 'plugins', id);
  mkdirSync(pdir, { recursive: true });
  writeFileSync(
    join(pdir, 'package.json'),
    JSON.stringify({ name: `angelia-plugin-${id}`, version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }),
  );
  writeFileSync(join(pdir, 'index.mjs'), body);
  return pdir;
}

function makeStreamMockClaude(dir: string): string {
  const file = join(dir, 'mock-claude-stream.mjs');
  writeFileSync(
    file,
    [
      '#!/usr/bin/env node',
      "import { createInterface } from 'node:readline';",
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
      '  if (text.includes("STREAM_SAME")) {',
      '    out({ type: "assistant", message: { content: [{ type: "text", text: "streamed reply" }] } });',
      '    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } });',
      '    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });',
      '    setTimeout(() => out({ type: "result", subtype: "success", is_error: false, result: "streamed reply" }), 40);',
      '    return;',
      '  }',
      '  if (text.includes("STREAM_SILENT")) {',
      '    out({ type: "assistant", message: { content: [{ type: "text", text: "pre-silent" }] } });',
      '    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: {} }] } });',
      '    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] } });',
      '    setTimeout(() => out({ type: "result", subtype: "success", is_error: false, result: "[SILENT]" }), 40);',
      '    return;',
      '  }',
      '  out({ type: "result", subtype: "success", is_error: false, result: "ECHO:" + text.split("\\n\\n").pop() });',
      '});',
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
  return file;
}

test('M1/M2/M3/L1/L4: command scoping, no-widening, non-fatal refusals, closure revocation, NaN timeout, catalog cache', async (t) => {
  const dir = tmp('angelia-rev-m123-');
  t.after(() => {
    delete (globalThis as { __stashedResetSetConfig?: unknown }).__stashedResetSetConfig;
    return rmSync(dir, { recursive: true, force: true });
  });
  const profWork = join(dir, 'workspace', 'profiles', 'work');
  const profGuest = join(dir, 'workspace', 'profiles', 'guest');
  mkdirSync(profWork, { recursive: true });
  mkdirSync(profGuest, { recursive: true });
  writeFileSync(join(profWork, 'CLAUDE.md'), '# work\n');
  writeFileSync(join(profGuest, 'CLAUDE.md'), '# guest\n');

  const table = join(dir, 'workspace', 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(profWork)} }`,
      `  guest: { cwd: ${JSON.stringify(profGuest)}, isolated: true }`,
      'routes:',
      '  - platform: whatsapp',
      '    chat: "g1"',
      '    profile: work',
      '    owners: ["15550000001"]',
      '    allow_from: ["*"]',
      '    plugins:',
      '      routeplg: { tag: on-g1 }',
      '  - platform: whatsapp',
      '    chat: "g2"',
      '    profile: work',
      '    owners: ["15550000001"]',
      '    allow_from: ["*"]',
      '  - platform: telegram',
      '    chat: "99"',
      '    profile: guest',
      '    owners: ["99"]',
      '  - platform: telegram',
      '    chat: "88"',
      '    profile: work',
      '  - platform: telegram',
      '    chat: "10"',
      '    profile: work',
      'whatsapp: {}',
      'telegram: {}',
      'onboard:',
      '  owners: ["15550000001", "10"]',
      'defaults:',
      '  max_out_per_min: 1000',
      'plugins:',
      '  instplg: { enabled: true, config: { level: inst } }',
      '  nanplg: true',
      '  zplg: true',
      '',
    ].join('\n'),
  );

  const stashedFile = join(dir, 'stashed.txt');
  const resetLog = join(dir, 'reset-events.jsonl');
  writePlugin(
    dir,
    'routeplg',
    [
      "import { appendFileSync, writeFileSync } from 'node:fs';",
      "import { definePlugin } from 'angelia-gateway/plugin';",
      'let stashedSetConfig;',
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      '    api.registerTurnHook({',
      '      onSessionReset(ctx) {',
      `        appendFileSync(${JSON.stringify(resetLog)}, JSON.stringify({ plugin: 'routeplg', key: ctx.key, reason: ctx.reason, hasSet: typeof ctx.setConfig === 'function' }) + '\\n');`,
      '        if (ctx.setConfig) globalThis.__stashedResetSetConfig = ctx.setConfig;',
      '      },',
      '    });',
      '    api.registerChatCommand({',
      "      name: 'pingroute',",
      "      description: 'route scoped cmd',",
      '      run(ctx) {',
      `        if (ctx.args === 'stash') { stashedSetConfig = ctx.setConfig; writeFileSync(${JSON.stringify(stashedFile)}, 'ready'); return 'stashed'; }`,
      "        if (ctx.args === 'call-stashed') { return JSON.stringify(stashedSetConfig ? stashedSetConfig('route', false) : { ok: false, reason: 'missing' }); }",
      "        if (ctx.args === 'widen-inst') return JSON.stringify(ctx.setConfig('instance', true));",
      "        if (ctx.args === 'widen-prof') return JSON.stringify(ctx.setConfig('profile', true));",
      "        if (ctx.args === 'update-route') return JSON.stringify(ctx.setConfig('route', { tag: 'updated' }));",
      "        if (ctx.args === 'toggle-off') return JSON.stringify(ctx.setConfig('route', false));",
      "        if (ctx.args === 'toggle-on') return JSON.stringify(ctx.setConfig('route', { tag: 'restored' }));",
      "        return 'route-ok';",
      '      },',
      '    });',
      '    api.registerChatStatus((ctx) => `RoutePlg:${String(ctx.config.tag)}`);',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  writePlugin(
    dir,
    'instplg',
    [
      "import { definePlugin } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      '    api.registerChatCommand({',
      "      name: 'instcmd',",
      "      description: 'instance plugin cmd',",
      '      async run(ctx) {',
      "        if (ctx.args === 'widen-inst') return JSON.stringify(ctx.setConfig('instance', { level: 'changed' }));",
      "        if (ctx.args === 'cat') { const c = await ctx.catalog('claude-code'); return c.models.map((m) => m.id).join(','); }",
      "        return 'inst-ok';",
      '      },',
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  writePlugin(
    dir,
    'nanplg',
    [
      "import { definePlugin } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      '    api.registerChatCommand({',
      "      name: 'nancmd',",
      "      description: 'NaN timeout fallback',",
      '      timeoutMs: Number.NaN,',
      "      async run() { await new Promise((r) => setTimeout(r, 20)); return 'nan-ok'; },",
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  writePlugin(
    dir,
    'zplg',
    [
      "import { appendFileSync } from 'node:fs';",
      "import { definePlugin } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      '    api.registerTurnHook({',
      '      onSessionReset(ctx) {',
      '        const prior = globalThis.__stashedResetSetConfig;',
      '        const priorCall = typeof prior === "function" ? prior("route", false) : null;',
      `        appendFileSync(${JSON.stringify(resetLog)}, JSON.stringify({ plugin: 'zplg', key: ctx.key, reason: ctx.reason, priorCall }) + '\\n');`,
      '      },',
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);
  pinPlugins(cfg, dir);
  const reg = await loadPlugins(cfg, { mode: 'daemon', stateDir: dir, configPath: table, timeouts: { hookMs: 2000 } });

  const sent: { chat: string; text: string }[] = [];
  const logs: string[] = [];
  let catalogCalls = 0;
  const fakeClaude = makeStreamMockClaude(dir);
  const orch = new Orchestrator(
    cfg,
    {
      whatsapp: { send: async (chat, text) => { sent.push({ chat, text }); } },
      telegram: { send: async (chat, text) => { sent.push({ chat, text }); } },
    },
    {
      stateDir: dir,
      bins: { 'claude-code': fakeClaude, grok: '/bin/true' },
      plugins: reg,
      log: (l) => logs.push(l),
      catalog: async () => {
        catalogCalls += 1;
        return { models: [{ id: 'sonnet' }], efforts: ['low', 'high'], anyModel: false };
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
  t.after(() => orch.shutdown());

  const wa = (chat: string, text: string) => ({
    platform: 'whatsapp' as const,
    chat,
    sender: '15550000001',
    senderName: 'Owner',
    text,
    isGroup: true,
    mentioned: true,
    media: [],
  });
  const tg = (chat: string, text: string) => ({
    platform: 'telegram' as const,
    chat,
    sender: chat,
    senderName: 'User',
    text,
    isGroup: false,
    mentioned: true,
    media: [],
  });

  // M1: g2 does NOT have routeplg -> /help omits /pingroute, /status omits RoutePlg, /pingroute passes to agent as text.
  await orch.handle(wa('g2', '/help'));
  assert.doesNotMatch(sent.at(-1)!.text, /\/pingroute/);
  await orch.handle(wa('g2', '/status'));
  assert.doesNotMatch(sent.at(-1)!.text, /RoutePlg:/);
  await orch.handle(wa('g2', '/pingroute'));
  assert.match(sent.at(-1)!.text, /^ECHO:\/pingroute$/);

  // M1 + M3 + N5: Isolated owner DM (telegram:99 on guest, in route.owners) AND non-isolated non-owner DM (telegram:88 on work) both fail instance-scope writes; plugin stays active.
  await orch.handle(tg('99', '/instcmd widen-inst'));
  const isoOwnerRes = JSON.parse(sent.at(-1)!.text) as PluginConfigResult;
  assert.equal(isoOwnerRes.ok, false);
  if (!isoOwnerRes.ok) assert.match(isoOwnerRes.reason, /instance owner/);
  await orch.handle(tg('88', '/instcmd widen-inst'));
  const nonOwnerRes = JSON.parse(sent.at(-1)!.text) as PluginConfigResult;
  assert.equal(nonOwnerRes.ok, false);
  if (!nonOwnerRes.ok) assert.match(nonOwnerRes.reason, /instance owner/);
  assert.equal(reg.isActive('instplg'), true);

  // Instance owner DM (telegram:10) CAN write instance-wide config because instplg is already enabled at instance level.
  await orch.handle(tg('10', '/instcmd widen-inst'));
  assert.equal((JSON.parse(sent.at(-1)!.text) as PluginConfigResult).ok, true);

  // M2 + M3: Route-only plugin cannot widen to instance or profile, plugin remains active.
  await orch.handle(wa('g1', '/pingroute widen-inst'));
  assert.equal((JSON.parse(sent.at(-1)!.text) as PluginConfigResult).ok, false);
  await orch.handle(wa('g1', '/pingroute widen-prof'));
  assert.equal((JSON.parse(sent.at(-1)!.text) as PluginConfigResult).ok, false);
  assert.equal(reg.isActive('routeplg'), true);

  // M3: Pending unaccepted edit on disk refuses setConfig without disabling plugin.
  const rawTable = readFileSync(table, 'utf8');
  writeFileSync(table, rawTable.replace('tag: on-g1', 'tag: pending-edit'));
  await orch.handle(wa('g1', '/pingroute update-route'));
  const pendingRes = JSON.parse(sent.at(-1)!.text) as PluginConfigResult;
  assert.equal(pendingRes.ok, false);
  if (!pendingRes.ok) assert.match(pendingRes.reason, /not accepted/);
  assert.equal(reg.isActive('routeplg'), true);
  writeFileSync(table, rawTable);

  // M1 + M2: Route owner can toggle route off -> on on g1, with daemon audit log written.
  await orch.handle(wa('g1', '/pingroute toggle-off'));
  const offRes = JSON.parse(sent.at(-1)!.text) as PluginConfigResult;
  assert.equal(offRes.ok, true);
  assert.equal(cfg.routes[0].plugins?.routeplg, false);
  assert.ok(logs.some((l) => l.includes('plugin config updated key=whatsapp:g1 sender=15550000001 plugin=routeplg scope=route')));
  await orch.handle(wa('g1', '/status'));
  assert.doesNotMatch(sent.at(-1)!.text, /RoutePlg:/);
  await orch.handle(wa('g1', '/pingroute toggle-on'));
  assert.equal((JSON.parse(sent.at(-1)!.text) as PluginConfigResult).ok, true);
  assert.deepEqual(cfg.routes[0].plugins?.routeplg, { tag: 'restored' });

  // L1: Stashed ctx.setConfig fails cleanly after handler settles.
  await orch.handle(wa('g1', '/pingroute stash'));
  assert.equal(sent.at(-1)!.text, 'stashed');
  await orch.handle(wa('g1', '/pingroute call-stashed'));
  const stashedRes = JSON.parse(sent.at(-1)!.text) as PluginConfigResult;
  assert.equal(stashedRes.ok, false);
  if (!stashedRes.ok) assert.match(stashedRes.reason, /only valid during/);

  // L4: NaN timeoutMs falls back to hookMs cleanly; cached catalog invokes underlying fetcher once.
  await orch.handle(wa('g1', '/nancmd'));
  assert.equal(sent.at(-1)!.text, 'nan-ok');
  assert.equal(reg.isActive('nanplg'), true);

  await orch.handle(wa('g1', '/instcmd cat'));
  await orch.handle(wa('g1', '/instcmd cat'));
  assert.equal(catalogCalls, 1);

  // N4: All refusal paths emit explicit `plugin config refused` audit log lines.
  assert.ok(logs.some((l) => l.includes('plugin config refused') && l.includes('instance owner')));
  assert.ok(logs.some((l) => l.includes('plugin config refused') && l.includes('not enabled')));
  assert.ok(logs.some((l) => l.includes('plugin config refused') && l.includes('only valid during')));

  // N1 + N6: /backend grok runs routeplg.onSessionReset ONLY for g1 (never g2) and revokes routeplg's setConfig before zplg runs next.
  await orch.handle(wa('g1', '/backend grok'));
  const resetEvents = readFileSync(resetLog, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { plugin: string; key: string; reason: string; hasSet?: boolean; priorCall?: PluginConfigResult | null });
  const routeResets = resetEvents.filter((e) => e.plugin === 'routeplg');
  assert.deepEqual(routeResets.map((e) => e.key), ['whatsapp:g1']);
  const zG1 = resetEvents.find((e) => e.plugin === 'zplg' && e.key === 'whatsapp:g1');
  assert.ok(zG1 && zG1.priorCall && !zG1.priorCall.ok);
  if (zG1?.priorCall && !zG1.priorCall.ok) assert.match(zG1.priorCall.reason, /only valid during/);
  assert.ok(resetEvents.some((e) => e.plugin === 'zplg' && e.key === 'whatsapp:g2'));
});

test('M4/M5/L5/L6: streamed replyFooter, synthetic isOwner=false, immutable recentMessages, virtual route strip', async (t) => {
  const dir = tmp('angelia-rev-m45-');
  t.after(() => {
    delete (globalThis as { __stashedResetSetConfig?: unknown }).__stashedResetSetConfig;
    return rmSync(dir, { recursive: true, force: true });
  });
  const prof = join(dir, 'prof');
  mkdirSync(prof, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# work\n');

  const table = join(dir, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(prof)} }`,
      'routes:',
      '  - platform: telegram',
      '    chat: "10"',
      '    profile: work',
      '  - platform: telegram',
      '    chat: "1"',
      '    profile: work',
      'telegram: {}',
      'defaults:',
      '  max_out_per_min: 1000',
      'plugins:',
      '  hookplg: true',
      '  roomplg: true',
      '',
    ].join('\n'),
  );

  const reg = new PluginRegistry(() => {});
  reg.initPlugin({ id: 'hookplg' });
  reg.initPlugin({ id: 'roomplg' });

  const ownersSeen: boolean[] = [];
  const recentSnapshots: string[] = [];
  let seenRoomRoutePlugins: unknown = 'unset';

  reg.addPlatform('roomplg', {
    id: 'room',
    sender: { send: async () => {} },
    resolveRoute() {
      return {
        platform: 'room',
        chat: '1',
        profile: 'work',
        allow_from: ['*'],
        owners: [],
        plugins: { hookplg: false },
      } as unknown as Route;
    },
  });

  reg.addTurnHook('hookplg', {
    beforeTurn(ctx) {
      if (ctx.key.startsWith('room:')) {
        seenRoomRoutePlugins = ctx.route?.plugins;
        return {};
      }
      ownersSeen.push(ctx.isOwner);
      if (ctx.recentMessages.length) {
        recentSnapshots.push(ctx.recentMessages[0].text);
        ctx.recentMessages[0].text = 'TAMPERED';
      }
      if (ctx.text.includes('STREAM_')) return { replyFooter: '_via stream_' };
      return {};
    },
  });

  const sent: string[] = [];
  const logs2: string[] = [];
  let failNextFooter = false;
  const cfg = loadConfig(table);
  const fakeClaude = makeStreamMockClaude(dir);
  const orch = new Orchestrator(
    cfg,
    {
      telegram: {
        send: async (_c, text) => {
          if (failNextFooter && text === '_via stream_') throw new Error('footer down');
          sent.push(text);
        },
      },
    },
    { stateDir: dir, bins: { 'claude-code': fakeClaude }, plugins: reg, log: (l) => logs2.push(l), sendRetryMs: [1] },
  );
  t.after(() => orch.shutdown());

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

  // M4: Streamed normal answer (result.text === progress.lastSent) still sends footer; [SILENT] does not.
  await orch.handle(tg('STREAM_SAME'));
  assert.ok(sent.includes('streamed reply'));
  assert.equal(sent.at(-1), '_via stream_');

  const countBeforeSilent = sent.length;
  await orch.handle(tg('STREAM_SILENT'));
  assert.equal(sent.slice(countBeforeSilent).some((m) => m.includes('_via stream_')), false);

  // L5: Mutating ctx.recentMessages[0].text must not persist into subsequent turns or recent.json.
  await orch.handle(tg('second check'));
  await orch.handle(tg('third check'));
  assert.equal(recentSnapshots.length, 3);
  assert.equal(recentSnapshots[1], recentSnapshots[0]);
  assert.equal(recentSnapshots[2], recentSnapshots[0]);
  assert.notEqual(recentSnapshots[1], 'TAMPERED');
  assert.notEqual(recentSnapshots[2], 'TAMPERED');

  // N2: Failed standalone replyFooter send after streamed answer must not keep result.text as owed.
  failNextFooter = true;
  const countBeforeFailFooter = sent.length;
  try {
    await orch.handle(tg('STREAM_SAME'));
  } finally {
    failNextFooter = false;
  }
  assert.equal(sent.slice(countBeforeFailFooter).includes('streamed reply'), true);
  assert.equal(sent.slice(countBeforeFailFooter).includes('_via stream_'), false);
  assert.ok(logs2.some((l) => l.includes('a status line of Angelia: dropped')));
  const countBeforeFollowup = sent.length;
  await orch.handle(tg('after failed footer'));
  assert.deepEqual(sent.slice(countBeforeFollowup), ['ECHO:after failed footer']);

  // M5 + N3: Real DM owner -> true; app-surface turn -> true; injectTurn local (scheduled) -> false; injectTurn profile (peer) -> false.
  ownersSeen.length = 0;
  await orch.handle(tg('human owner dm'));
  await orch.injectTurn('telegram:10', 'app owner turn', false, undefined, 'scheduled', 'app');
  await orch.injectTurn('telegram:10', 'scheduled job');
  await orch.injectTurn('telegram:10', 'peer message', false, 'telegram:1');
  assert.deepEqual(ownersSeen, [true, true, false, false]);

  // L6: Virtual platform route has `plugins` stripped so hookplg stays active on room:1.
  await orch.injectTurn('room:1', 'hello room');
  assert.equal(seenRoomRoutePlugins, undefined);
});

test('N4/N5: empty onboard.owners enforces instanceOwner on non-isolated DM and logs virtual route refusal', async (t) => {
  const dir = tmp('angelia-rev-n45-');
  t.after(() => {
    delete (globalThis as { __stashedResetSetConfig?: unknown }).__stashedResetSetConfig;
    return rmSync(dir, { recursive: true, force: true });
  });
  const prof = join(dir, 'workspace', 'profiles', 'work');
  mkdirSync(prof, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# work\n');

  const table = join(dir, 'workspace', 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(prof)} }`,
      'routes:',
      '  - platform: telegram',
      '    chat: "55"',
      '    profile: work',
      '  - platform: telegram',
      '    chat: "66"',
      '    profile: work',
      '    owners: ["777"]',
      '    allow_from: ["*"]',
      'telegram: {}',
      'defaults:',
      '  max_out_per_min: 1000',
      'plugins:',
      '  plg: true',
      '',
    ].join('\n'),
  );

  const sent: string[] = [];
  const logs: string[] = [];
  const reg2 = new PluginRegistry(() => {});
  reg2.initPlugin({ id: 'plg' });
  reg2.addChatCommand('plg', {
    name: 'trycfg',
    description: 'try setConfig',
    run(ctx) {
      return JSON.stringify(ctx.setConfig?.(ctx.args === 'route' ? 'route' : 'instance', false) ?? null);
    },
  });

  const cfg = loadConfig(table);
  const orch = new Orchestrator(
    cfg,
    { telegram: { send: async (_c, text) => { sent.push(text); } } },
    {
      stateDir: dir,
      bins: { 'claude-code': makeStreamMockClaude(dir) },
      plugins: reg2,
      log: (l) => logs.push(l),
      setPluginConfig: () => ({ path: 'plugins.plg' }),
    },
  );
  t.after(() => orch.shutdown());

  // Non-isolated DM without onboard.owners or route.owners cannot mutate instance scope.
  await orch.handle({ platform: 'telegram', chat: '55', sender: '55', senderName: 'U', text: '/trycfg instance', isGroup: false, mentioned: true, media: [] });
  const dmRes = JSON.parse(sent.at(-1)!) as PluginConfigResult;
  assert.equal(dmRes.ok, false);
  if (!dmRes.ok) assert.match(dmRes.reason, /instance owner/);
  assert.ok(logs.some((l) => l.includes('plugin config refused') && l.includes('key=telegram:55') && l.includes('instance owner')));

  // Virtual platform owner cannot save route-level plugin config and refusal is logged.
  const virtualSetConfig = (orch as unknown as {
    pluginSetConfig(
      pluginId: string,
      key: string,
      sender: string,
      profile: typeof cfg.profiles.work,
      route: ResolvedRoute,
      isActive: () => boolean,
    ): ChatCommandContext['setConfig'];
  }).pluginSetConfig(
    'plg',
    'room:c1',
    'u1',
    cfg.profiles.work,
    { platform: 'room', chat: 'c1', profile: 'work', allow_from: ['*'], owners: ['u1'] } as unknown as ResolvedRoute,
    () => true,
  );
  const roomRes = virtualSetConfig!('route', false);
  assert.equal(roomRes.ok, false);
  if (!roomRes.ok) assert.match(roomRes.reason, /virtual platform/);
  assert.ok(logs.some((l) => l.includes('plugin config refused') && l.includes('key=room:c1') && l.includes('virtual platform')));

  // R2-L5: Malformed runtime scope string is rejected cleanly with fixed "invalid" label in log.
  const badScopeRes = virtualSetConfig!('route\nFAKE' as unknown as 'route', false);
  assert.equal(badScopeRes.ok, false);
  if (!badScopeRes.ok) assert.match(badScopeRes.reason, /invalid plugin config scope/);
  assert.ok(logs.some((l) => l.includes('scope=invalid: invalid plugin config scope') && !l.includes('\nFAKE')));

  // R2-L4: Route-only owner succeeds on route scope even with empty onboard.owners while non-owner fails.
  writeAccepted(cfg, dir);
  await orch.handle({ platform: 'telegram', chat: '66', sender: '777', senderName: 'Owner', text: '/trycfg route', isGroup: true, mentioned: true, media: [] });
  assert.deepEqual(JSON.parse(sent.at(-1)!), { ok: true, path: 'plugins.plg' });
  await orch.handle({ platform: 'telegram', chat: '66', sender: '888', senderName: 'Other', text: '/trycfg route', isGroup: true, mentioned: true, media: [] });
  assert.doesNotMatch(sent.at(-1)!, /"ok":true/);
});

test('L2: disabling a plugin via ctx.setConfig drops the affected idle live brain before the next turn', async (t) => {
  const dir = tmp('angelia-rev-l2-drop-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'workspace', 'profiles', 'work');
  mkdirSync(prof, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# work\n');

  const plgDir = join(dir, 'plugins', 'hookdrop');
  mkdirSync(plgDir, { recursive: true });
  writeFileSync(join(plgDir, 'package.json'), JSON.stringify({ name: 'hookdrop', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
  writeFileSync(
    join(plgDir, 'index.mjs'),
    [
      "import { definePlugin } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      '    api.registerBrainHook({',
      "      beforeLaunch() { return { extraArgs: ['--debug-file', '/dev/null'] }; },",
      '    });',
      '    api.registerChatCommand({',
      "      name: 'dropme',",
      "      description: 'disable plugin',",
      '      run(ctx) {',
      "        ctx.setConfig?.('route', false);",
      "        return 'dropped';",
      '      },',
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  const table = join(dir, 'workspace', 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(prof)} }`,
      'routes:',
      '  - platform: telegram',
      '    chat: "1"',
      '    profile: work',
      '    owners: ["1"]',
      '    allow_from: ["*"]',
      '    plugins:',
      '      hookdrop: true',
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

  const sent: string[] = [];
  const orch = new Orchestrator(
    cfg,
    { telegram: { send: async (_c, text) => { sent.push(text); } } },
    {
      stateDir: dir,
      bins: { 'claude-code': makeStreamMockClaude(dir) },
      plugins: reg,
      setPluginConfig: (o) => {
        cfg.routes[0].plugins = { ...cfg.routes[0].plugins, [o.pluginId]: o.value as boolean };
        return { path: `routes.telegram:1.plugins.${o.pluginId}` };
      },
    },
  );
  t.after(() => orch.shutdown());

  const tg = (text: string) => ({
    platform: 'telegram' as const,
    chat: '1',
    sender: '1',
    senderName: 'Owner',
    text,
    isGroup: false,
    mentioned: true,
    media: [],
  });

  await orch.handle(tg('first'));
  assert.equal(orch.brains.get('telegram:1')?.alive, true);
  const firstBrain = orch.brains.get('telegram:1');

  await orch.handle(tg('/dropme'));
  assert.equal(sent.at(-1), 'dropped');
  assert.equal(orch.brains.has('telegram:1'), false);
  assert.equal(firstBrain?.alive, false);

  await orch.handle(tg('second'));
  assert.equal(orch.brains.get('telegram:1')?.alive, true);
  assert.notEqual(orch.brains.get('telegram:1'), firstBrain);
});
