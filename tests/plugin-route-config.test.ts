import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { effectiveTable, tableChanges, writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { Config } from '../src/instance/config/schema.js';
import { setPluginConfig } from '../src/instance/plugin-config.js';
import { pluginCommand } from '../src/plugin/cli.js';
import { effectivePluginConfig, enabledPluginIds } from '../src/plugin/config.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { pinPlugins, pluginCodeState, pluginHash } from '../src/plugin/pins.js';

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

function writeInstalledPlugin(stateDir: string, id: string, version = '1.0.0'): string {
  const dir = join(stateDir, 'plugins', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: `angelia-plugin-${id}`, version, type: 'module', angelia: { apiVersion: 1 } }),
  );
  writeFileSync(join(dir, 'index.mjs'), 'export default { apiVersion: 1, register() {} };\n');
  return dir;
}

test('three-level plugin config merges instance -> profile -> route and respects kill-switches', (t) => {
  const dir = tmp('angelia-plg-3lvl-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pA = join(dir, 'a');
  const pB = join(dir, 'b');
  mkdirSync(pA, { recursive: true });
  mkdirSync(pB, { recursive: true });

  const cfg = Config.parse({
    plugins: {
      shared: { enabled: true, config: { tier: 'mid', badge: 'switch', extra: 'inst' } },
      inst_off_by_route: { enabled: true, config: { a: 1 } },
      killed: false,
    },
    profiles: {
      a: { cwd: pA, plugins: { shared: { tier: 'heavy', badge: 'always' }, prof_only: { x: 1 }, killed: true } },
      b: { cwd: pB, plugins: { shared: false } },
    },
    routes: [
      { platform: 'whatsapp', chat: '1@g.us', profile: 'a', plugins: { shared: { badge: 'off' }, route_only: { z: 9 }, killed: true } },
      { platform: 'whatsapp', chat: '2@g.us', profile: 'a', plugins: { shared: false, prof_only: false } },
      { platform: 'telegram', chat: '333', profile: 'b', plugins: { shared: true, inst_off_by_route: false } },
      { platform: 'telegram', chat: '444', profile: 'a' },
    ],
  });

  // Global kill-switch excludes `killed`; route-only plugin is still discovered.
  assert.deepEqual(enabledPluginIds(cfg), ['inst_off_by_route', 'prof_only', 'route_only', 'shared']);

  // Route 0: instance + profile + route all merge, route wins.
  assert.deepEqual(effectivePluginConfig(cfg, 'a', 'shared', cfg.routes[0]), { tier: 'heavy', badge: 'off', extra: 'inst' });
  assert.deepEqual(effectivePluginConfig(cfg, 'a', 'route_only', cfg.routes[0]), { z: 9 });
  assert.equal(effectivePluginConfig(cfg, 'a', 'killed', cfg.routes[0]), undefined);

  // Route 1: route disables both shared and prof_only.
  assert.equal(effectivePluginConfig(cfg, 'a', 'shared', cfg.routes[1]), undefined);
  assert.equal(effectivePluginConfig(cfg, 'a', 'prof_only', cfg.routes[1]), undefined);

  // Route 2: profile disabled `shared`, route re-enables with `true` (inherits instance config); route disables inst_off_by_route.
  assert.deepEqual(effectivePluginConfig(cfg, 'b', 'shared', cfg.routes[2]), { tier: 'mid', badge: 'switch', extra: 'inst' });
  assert.equal(effectivePluginConfig(cfg, 'b', 'inst_off_by_route', cfg.routes[2]), undefined);
  // Without route 2, profile b still has `shared: false`.
  assert.equal(effectivePluginConfig(cfg, 'b', 'shared'), undefined);

  // Route 3: no route override -> inherits profile + instance.
  assert.deepEqual(effectivePluginConfig(cfg, 'a', 'shared', cfg.routes[3]), { tier: 'heavy', badge: 'always', extra: 'inst' });
  assert.deepEqual(effectivePluginConfig(cfg, 'a', 'inst_off_by_route', cfg.routes[3]), { a: 1 });
  assert.equal(effectivePluginConfig(cfg, 'a', 'route_only', cfg.routes[3]), undefined);
});

test('route-only plugins are tracked by pins, plugin list, and accepted.ts', async (t) => {
  const dir = tmp('angelia-plg-route-pins-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'workspace', 'profiles', 'home');
  mkdirSync(prof, { recursive: true });
  writeInstalledPlugin(dir, 'route-demo', '1.4.0');

  const table = join(dir, 'workspace', 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  home: { cwd: ${JSON.stringify(prof)} }`,
      'routes:',
      '  - platform: telegram',
      '    chat: "77"',
      '    profile: home',
      '    plugins:',
      '      route-demo: true',
      'telegram: {}',
      '',
    ].join('\n'),
  );

  const base = Config.parse({ profiles: { home: { cwd: prof } }, routes: [{ platform: 'telegram', chat: '77', profile: 'home' }] });
  const live = loadConfig(table);

  // accepted.ts detects routes.<key>.plugins changes.
  const diff = tableChanges(base, live);
  assert.ok(diff.some((l) => l.startsWith('routes.telegram:77.plugins.route-demo')), diff.join('\n'));
  writeAccepted(base, dir);
  assert.ok(effectiveTable(live, dir).pending.length >= 1);

  // pluginCodeState and pinPlugins include route-only plugins.
  const stateBefore = pluginCodeState(live, dir);
  assert.deepEqual(stateBefore.lines, [`plugin route-demo: code not accepted yet (sha256 ${pluginHash(join(dir, 'plugins', 'route-demo')).slice(0, 12)})`]);
  const pins = pinPlugins(live, dir, stateBefore.hashes);
  assert.ok(pins['route-demo']);
  assert.deepEqual(pluginCodeState(live, dir).lines, []);

  // plugin list reports routes both in JSON and text.
  const json = JSON.parse(await pluginCommand(['list', '--json'], { stateDir: dir, configPath: table, env: {} })) as Record<string, unknown>[];
  assert.deepEqual(json[0].routes, ['telegram:77']);
  const text = await pluginCommand(['list'], { stateDir: dir, configPath: table, env: {} });
  assert.match(text, /route-demo@1\.4\.0.*routes: telegram:77/);
});

test('setPluginConfig updates route, profile, and instance scopes atomically with pin, pending, alias, scope-widening, symlink, and rollback checks', (t) => {
  const dir = tmp('angelia-plg-setcfg-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'workspace', 'profiles', 'work');
  const other = join(dir, 'workspace', 'profiles', 'other');
  mkdirSync(prof, { recursive: true });
  mkdirSync(other, { recursive: true });
  const pDir = writeInstalledPlugin(dir, 'demo-plg');
  writeInstalledPlugin(dir, 'route-only-plg');

  const table = join(dir, 'workspace', 'routing.yaml');
  // Include a YAML anchor & alias to verify editing `work.plugins` never mutates `other.plugins`.
  writeFileSync(
    table,
    [
      'plugins:',
      '  demo-plg: true',
      'profiles:',
      `  other: { cwd: ${JSON.stringify(other)}, plugins: &shared_plg { helper: true } }`,
      `  work: { cwd: ${JSON.stringify(prof)}, plugins: *shared_plg }`,
      'routes:',
      '  - platform: whatsapp',
      '    chat: "group1"',
      '    profile: work',
      '    plugins:',
      '      route-only-plg: true',
      '  - platform: telegram',
      '    chat: "99"',
      '    profile: work',
      'whatsapp: {}',
      'telegram: {}',
      '',
    ].join('\n'),
  );

  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);

  // Refuses when plugin code is unpinned.
  assert.throws(
    () => setPluginConfig({ table, cfg, pluginId: 'demo-plg', scope: { kind: 'route', profile: 'work', route: { platform: 'whatsapp', chat: 'group1' } }, value: true, instance: dir }),
    /not pinned/,
  );

  pinPlugins(cfg, dir);

  // M2/N1: Route-only plugin cannot widen or pre-seed entries at instance, profile, or unconfigured route (including false/null).
  for (const val of [true, false, null] as const) {
    assert.throws(
      () => setPluginConfig({ table, cfg, pluginId: 'route-only-plg', scope: { kind: 'instance' }, value: val, instance: dir }),
      /not enabled at instance level/,
    );
    assert.throws(
      () => setPluginConfig({ table, cfg, pluginId: 'route-only-plg', scope: { kind: 'profile', profile: 'work' }, value: val, instance: dir }),
      /not enabled on profile/,
    );
    assert.throws(
      () => setPluginConfig({ table, cfg, pluginId: 'route-only-plg', scope: { kind: 'route', profile: 'work', route: { platform: 'telegram', chat: '99' } }, value: val, instance: dir }),
      /not enabled on this route or profile/,
    );
  }

  // Modify plugin code -> refuses because pin mismatches.
  writeFileSync(join(pDir, 'index.mjs'), 'export default { apiVersion: 1, register() { /* tampered */ } };\n');
  assert.throws(
    () => setPluginConfig({ table, cfg, pluginId: 'demo-plg', scope: { kind: 'route', profile: 'work', route: { platform: 'whatsapp', chat: 'group1' } }, value: true, instance: dir }),
    /code changed/,
  );
  // Restore original code matching pin.
  writeFileSync(join(pDir, 'index.mjs'), 'export default { apiVersion: 1, register() {} };\n');

  // 1. Route scope write: activates immediately, updates accepted.json and live cfg.routes.
  const routeRes = setPluginConfig({
    table,
    cfg,
    pluginId: 'demo-plg',
    scope: { kind: 'route', profile: 'work', route: { platform: 'whatsapp', chat: 'group1' } },
    value: { default: 'fast', badge: 'switch' },
    instance: dir,
  });
  assert.equal(routeRes.path, 'routes.whatsapp:group1.plugins.demo-plg');
  assert.deepEqual(cfg.routes[0].plugins?.['demo-plg'], { default: 'fast', badge: 'switch' });
  assert.deepEqual(effectiveTable(loadConfig(table), dir).pending, []);

  // 2. Profile scope write with YAML alias unwrapping: `work` gets demo-plg, `other` stays `{ helper: true }`.
  setPluginConfig({
    table,
    cfg,
    pluginId: 'demo-plg',
    scope: { kind: 'profile', profile: 'work' },
    value: true,
    instance: dir,
  });
  assert.deepEqual(cfg.profiles.work.plugins, { helper: true, 'demo-plg': true });
  assert.deepEqual(cfg.profiles.other.plugins, { helper: true });

  // 3. Instance scope write (object normalized to { enabled: true, config }) and deletion with null.
  setPluginConfig({
    table,
    cfg,
    pluginId: 'demo-plg',
    scope: { kind: 'instance' },
    value: { badge: 'always' },
    instance: dir,
  });
  assert.deepEqual(cfg.plugins['demo-plg'], { enabled: true, config: { badge: 'always' } });

  setPluginConfig({
    table,
    cfg,
    pluginId: 'demo-plg',
    scope: { kind: 'route', profile: 'work', route: { platform: 'whatsapp', chat: 'group1' } },
    value: null,
    instance: dir,
  });
  assert.equal(cfg.routes[0].plugins?.['demo-plg'], undefined);

  // 4. Pending unaccepted edit on routing.yaml refuses setPluginConfig.
  const dirty = readFileSync(table, 'utf8').replace('chat: "99"', 'chat: "100"');
  writeFileSync(table, dirty);
  assert.throws(
    () => setPluginConfig({ table, cfg, pluginId: 'demo-plg', scope: { kind: 'instance' }, value: false, instance: dir }),
    /not accepted/,
  );

  // 5. Rollback on writeAccepted failure: restore valid accepted table, lock compiled/table dir read-only.
  writeFileSync(table, dirty.replace('chat: "100"', 'chat: "99"'));
  const beforeTable = readFileSync(table, 'utf8');
  const accDir = join(dir, 'compiled', 'table');
  chmodSync(accDir, 0o500);
  try {
    assert.throws(
      () => setPluginConfig({ table, cfg, pluginId: 'demo-plg', scope: { kind: 'instance' }, value: false, instance: dir }),
    );
  } finally {
    chmodSync(accDir, 0o700);
  }
  assert.equal(readFileSync(table, 'utf8'), beforeTable);

  // N1 kill-switch variant: setting instance=false is a one-way door; subsequent route/profile/instance writes refuse while globally disabled.
  setPluginConfig({ table, cfg, pluginId: 'demo-plg', scope: { kind: 'instance' }, value: false, instance: dir });
  assert.equal(cfg.plugins['demo-plg'], false);
  for (const val of [true, false, null, { badge: 're-enable' }] as const) {
    assert.throws(
      () => setPluginConfig({ table, cfg, pluginId: 'demo-plg', scope: { kind: 'route', profile: 'work', route: { platform: 'whatsapp', chat: 'group1' } }, value: val, instance: dir }),
      /disabled at instance level/,
    );
    assert.throws(
      () => setPluginConfig({ table, cfg, pluginId: 'demo-plg', scope: { kind: 'profile', profile: 'work' }, value: val, instance: dir }),
      /disabled at instance level/,
    );
    assert.throws(
      () => setPluginConfig({ table, cfg, pluginId: 'demo-plg', scope: { kind: 'instance' }, value: val, instance: dir }),
      /disabled at instance level/,
    );
  }

  // L8: Symlinked plugins root directory is refused before checking pins.
  const realRoot = join(dir, 'real-plugins');
  const pluginsRoot = join(dir, 'plugins');
  rmSync(pluginsRoot, { recursive: true, force: true });
  mkdirSync(realRoot, { recursive: true });
  symlinkSync(realRoot, pluginsRoot);
  assert.throws(
    () => setPluginConfig({ table, cfg, pluginId: 'demo-plg', scope: { kind: 'instance' }, value: { badge: 'x' }, instance: dir }),
    /symbolic link/,
  );
  assert.equal(existsSync(table), true);
});

test('L3: setPluginConfig uses distinct backup names in same millisecond and prunes old backups past 20', (t) => {
  const dir = tmp('angelia-plg-bak-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pWork = join(dir, 'work');
  mkdirSync(pWork, { recursive: true });
  writeFileSync(join(pWork, 'CLAUDE.md'), '# work\n');
  writeInstalledPlugin(dir, 'bak-plg');

  const ws = join(dir, 'workspace');
  mkdirSync(ws, { recursive: true });
  const table = join(ws, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(pWork)} }`,
      'routes:',
      '  - { platform: whatsapp, chat: "1@g.us", profile: work, owners: ["15550000001"], allow_from: ["*"] }',
      'whatsapp: {}',
      'plugins:',
      '  bak-plg: true',
      '',
    ].join('\n'),
  );
  const manualBak = join(ws, 'routing.yaml.bak-before-manual');
  writeFileSync(manualBak, 'keep me');
  const legacyBak = join(ws, 'routing.yaml.2026-12-05T10-00-00.bak');
  writeFileSync(legacyBak, 'legacy second-resolution backup');

  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);
  pinPlugins(cfg, dir);

  const fixedNow = new Date('2026-12-06T00:00:00.123Z');
  for (let i = 0; i < 22; i++) {
    setPluginConfig({
      table,
      cfg,
      pluginId: 'bak-plg',
      scope: { kind: 'profile', profile: 'work' },
      value: i % 2 === 0 ? { step: i } : true,
      instance: dir,
      now: fixedNow,
    });
  }

  const baks = readdirSync(ws).filter((n) => n.startsWith('routing.yaml.2026-12-06T') && n.endsWith('.bak'));
  assert.equal(baks.length, 20);
  const seqs = baks.map((n) => Number(/-(\d+)\.bak$/.exec(n)![1])).sort((a, b) => a - b);
  assert.equal(seqs[seqs.length - 1] - seqs[0], 19);
  assert.equal(existsSync(manualBak), true);
  assert.equal(existsSync(legacyBak), true);

  // L2: A newly written backup whose timestamp looks older than existing ones is still preserved.
  const olderNow = new Date('2025-01-01T00:00:00.000Z');
  setPluginConfig({
    table,
    cfg,
    pluginId: 'bak-plg',
    scope: { kind: 'profile', profile: 'work' },
    value: { step: 99 },
    instance: dir,
    now: olderNow,
  });
  const allMsBaks = readdirSync(ws).filter((n) => /^routing\.yaml\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}-\d+\.bak$/.test(n));
  assert.equal(allMsBaks.length, 20);
  assert.equal(allMsBaks.some((n) => n.startsWith('routing.yaml.2025-01-01T')), true);
});

test('L10: PluginApi.config reflects live instance config changes after setPluginConfig', async (t) => {
  const dir = tmp('angelia-plg-apicfg-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pWork = join(dir, 'work');
  mkdirSync(pWork, { recursive: true });
  writeFileSync(join(pWork, 'CLAUDE.md'), '# work\n');

  const plgDir = join(dir, 'plugins', 'livecfg');
  mkdirSync(plgDir, { recursive: true });
  writeFileSync(join(plgDir, 'package.json'), JSON.stringify({ name: 'livecfg', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
  writeFileSync(
    join(plgDir, 'index.mjs'),
    [
      "import { definePlugin } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: 1,',
      '  register(api) {',
      '    api.registerChatCommand({',
      "      name: 'livecfg',",
      "      description: 'read live api.config',",
      '      run() { return JSON.stringify(api.config ?? null); },',
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  const ws = join(dir, 'workspace');
  mkdirSync(ws, { recursive: true });
  const table = join(ws, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(pWork)} }`,
      'routes:',
      '  - { platform: telegram, chat: 1, profile: work }',
      'telegram: {}',
      'plugins:',
      '  livecfg: { enabled: true, config: { tier: fast } }',
      '',
    ].join('\n'),
  );

  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);
  pinPlugins(cfg, dir);
  const reg = await loadPlugins(cfg, { mode: 'daemon', stateDir: dir, configPath: table });
  const cmd = reg.matchChatCommand('/livecfg', cfg, 'work', cfg.routes[0])!;
  assert.deepEqual(JSON.parse(String(await cmd.command.run({} as never))), { tier: 'fast' });

  setPluginConfig({
    table,
    cfg,
    pluginId: 'livecfg',
    scope: { kind: 'instance' },
    value: { enabled: true, config: { tier: 'heavy' } },
    instance: dir,
  });
  assert.deepEqual(JSON.parse(String(await cmd.command.run({} as never))), { tier: 'heavy' });
});
