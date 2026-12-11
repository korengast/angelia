import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { setPluginConfig } from '../src/instance/plugin-config.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { NOT_OWNER_LINE } from '../src/core/deliver/text.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { pinPlugins } from '../src/plugin/pins.js';
import { PluginRegistry } from '../src/plugin/registry.js';
import type { Config, Route } from '../src/instance/config/schema.js';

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

test('collision guard refuses core chat commands and duplicate plugin chat commands', () => {
  const reg = new PluginRegistry();
  reg.initPlugin({ id: 'p1' });
  reg.initPlugin({ id: 'p2' });
  for (const core of ['help', 'model', 'effort', 'thinking', 'reasoning', 'router', 'compact', 'clear', 'sh', 'backend', 'new', 'stop', 'status']) {
    assert.throws(
      () => reg.addChatCommand('p1', { name: core, description: 'dup', run: () => 'x' }),
      /collides with a built-in command/,
    );
  }
  reg.addChatCommand('p1', { name: 'demo', description: 'demo command', run: () => 'ok' });
  assert.throws(
    () => reg.addChatCommand('p2', { name: 'DEMO', description: 'dup', run: () => 'no' }),
    /already registered/,
  );
});

test('plugin chat commands, /help, /status, catalog, owner-only gating, setConfig, and fault isolation', async (t) => {
  const dir = tmp('angelia-plg-cmd-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'workspace', 'profiles', 'work');
  mkdirSync(prof, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# work\n');

  const table = join(dir, 'workspace', 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(prof)}, plugins: { cmdplg: { mode: from-prof } } }`,
      'routes:',
      '  - platform: whatsapp',
      '    chat: "group1"',
      '    profile: work',
      '    owners: ["15550000001"]',
      '    allow_from: ["*"]',
      '    plugins:',
      '      cmdplg: { mode: from-route, badge: switch }',
      '  - platform: telegram',
      '    chat: "77"',
      '    profile: work',
      'whatsapp: {}',
      'telegram: {}',
      'defaults:',
      '  max_out_per_min: 1000',
      'plugins:',
      '  cmdplg: { enabled: true, config: { mode: from-inst, base: true } }',
      '  openplg: true',
      '  badplg: true',
      '',
    ].join('\n'),
  );

  writePlugin(
    dir,
    'cmdplg',
    [
      "import { definePlugin } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      '    api.registerChatCommand({',
      "      name: 'demo',",
      "      args: '[on|off|set]',",
      "      description: 'configure demo modes',",
      '      async run(ctx) {',
      '        if (ctx.args === "boom") throw new Error("kaboom");',
      '        if (ctx.args.startsWith("cat ")) {',
      '          const b = ctx.args.slice(4).trim();',
      '          const c = await ctx.catalog(b);',
      '          return `cat:${b}:${c.models.map((m) => m.id).join(",")}`;',
      '        }',
      '        if (ctx.args === "enable-route") {',
      '          const r = ctx.setConfig("route", { mode: "updated", badge: "always" });',
      '          return `route-updated:${r.ok}`;',
      '        }',
      '        if (ctx.args === "enable-profile") {',
      '          const r = ctx.setConfig("profile", true);',
      '          return `profile-updated:${r.ok}`;',
      '        }',
      '        if (ctx.args === "enable-instance") {',
      '          const r = ctx.setConfig("instance", { mode: "inst-new" });',
      '          return `instance-updated:${r.ok}`;',
      '        }',
      '        return `args=${ctx.args}|owner=${ctx.isOwner}|cfg=${JSON.stringify(ctx.config)}|hasSet=${Boolean(ctx.setConfig)}`;',
      '      },',
      '    });',
      '    api.registerChatStatus((ctx) => {',
      '      return `Demo: ${ctx.config ? String(ctx.config.mode) : "off"} (owner=${ctx.owner})`;',
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  writePlugin(
    dir,
    'openplg',
    [
      "import { definePlugin } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      '    api.registerChatCommand({',
      "      name: 'ping',",
      "      description: 'public plugin ping',",
      '      ownerOnly: false,',
      '      run(ctx) {',
      '        return `pong:owner=${ctx.isOwner}:hasSet=${Boolean(ctx.setConfig)}`;',
      '      },',
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  writePlugin(
    dir,
    'badplg',
    [
      "import { definePlugin } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      "    api.registerChatCommand({ name: 'broken', description: 'will fail', run() { throw new Error('broken'); } });",
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  const cfg: Config = loadConfig(table);
  writeAccepted(cfg, dir);
  pinPlugins(cfg, dir);

  const registry = await loadPlugins(cfg, { mode: 'daemon', stateDir: dir, configPath: table });
  const sent: { chat: string; text: string }[] = [];
  const orch = new Orchestrator(
    cfg,
    {
      whatsapp: { send: async (chat, text) => { sent.push({ chat, text }); } },
      telegram: { send: async (chat, text) => { sent.push({ chat, text }); } },
    },
    {
      stateDir: dir,
      plugins: registry,
      bins: { agy: '/bin/true', 'claude-code': '/bin/true' },
      catalog: async (backend) => ({
        models: backend === 'agy' ? [{ id: 'gemini-4-hydrogen' }] : [{ id: 'haiku' }, { id: 'opus' }],
        efforts: ['low', 'high'],
        anyModel: false,
      }),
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

  const groupMsg = (sender: string, text: string) => ({
    platform: 'whatsapp' as const,
    chat: 'group1',
    sender,
    senderName: sender,
    text,
    isGroup: true,
    mentioned: true,
    media: [],
  });
  const dmMsg = (text: string) => ({
    platform: 'telegram' as const,
    chat: '77',
    sender: '77',
    senderName: 'Owner',
    text,
    isGroup: false,
    mentioned: true,
    media: [],
  });

  // 1. Non-owner blocked on ownerOnly (default) command, allowed on ownerOnly: false without setConfig.
  await orch.handle(groupMsg('15550000002', '/demo'));
  assert.equal(sent.at(-1)?.text, NOT_OWNER_LINE);

  await orch.handle(groupMsg('15550000002', '/ping'));
  assert.equal(sent.at(-1)?.text, 'pong:owner=false:hasSet=false');

  // 2. Owner invokes /demo -> receives 3-level merged config (route > profile > instance).
  await orch.handle(groupMsg('15550000001', '/demo status'));
  assert.equal(sent.at(-1)?.text, 'args=status|owner=true|cfg={"mode":"from-route","base":true,"badge":"switch"}|hasSet=true');

  // 3. Owner queries catalog for another backend (agy) via ctx.catalog.
  await orch.handle(groupMsg('15550000001', '/demo cat agy'));
  assert.equal(sent.at(-1)?.text, 'cat:agy:gemini-4-hydrogen');

  // 4. /help lists registered plugin commands; /status includes plugin status lines with route-resolved config.
  await orch.handle(groupMsg('15550000001', '/help'));
  assert.match(sent.at(-1)!.text, /\/demo \[on\|off\|set\] — configure demo modes/);
  assert.match(sent.at(-1)!.text, /\/ping — public plugin ping/);

  await orch.handle(groupMsg('15550000001', '/status'));
  assert.match(sent.at(-1)!.text, /Demo: from-route \(owner=true\)/);
  await orch.handle(groupMsg('15550000002', '/status'));
  assert.match(sent.at(-1)!.text, /Demo: from-route \(owner=false\)/);
  await orch.handle(dmMsg('/status'));
  assert.match(sent.at(-1)!.text, /Demo: from-prof \(owner=true\)/);

  // 5. setConfig updates route, profile, and instance scopes cleanly and immediately updates live cfg.
  await orch.handle(groupMsg('15550000001', '/demo enable-route'));
  assert.equal(sent.at(-1)?.text, 'route-updated:true');
  assert.deepEqual(cfg.routes[0].plugins?.cmdplg, { mode: 'updated', badge: 'always' });

  await orch.handle(groupMsg('15550000001', '/demo enable-profile'));
  assert.equal(sent.at(-1)?.text, 'profile-updated:true');
  assert.equal(cfg.profiles.work.plugins.cmdplg, true);

  await orch.handle(groupMsg('15550000001', '/demo enable-instance'));
  assert.equal(sent.at(-1)?.text, 'instance-updated:true');
  assert.deepEqual(cfg.plugins.cmdplg, { enabled: true, config: { mode: 'inst-new' } });

  // 6. Fault isolation: a throwing plugin command sends generic failure line and disables only that plugin.
  await orch.handle(groupMsg('15550000001', '/broken'));
  assert.equal(sent.at(-1)?.text, 'That command failed; check the daemon log.');
  assert.equal(registry.isActive('badplg'), false);
  assert.equal(registry.isActive('cmdplg'), true);
  await orch.handle(groupMsg('15550000001', '/help'));
  assert.doesNotMatch(sent.at(-1)!.text, /\/broken/);
  assert.match(sent.at(-1)!.text, /\/demo/);
});
