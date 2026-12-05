import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { effectiveTable, tableChanges, writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { STATE_PRIVATE } from '../src/instance/instance.js';
import { STATE_FLOOR, profileFloor } from '../src/capabilities/compile.js';
import { denied } from '../src/core/deliver/media.js';
import { enabledPluginIds, profilePluginConfig } from '../src/plugin/config.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { Config } from '../src/instance/config/schema.js';

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

function writePlugin(dir: string, id: string, body: string, opts: { apiVersion?: number; name?: string } = {}) {
  const pdir = join(dir, 'plugins', id);
  mkdirSync(pdir, { recursive: true });
  writeFileSync(
    join(pdir, 'package.json'),
    JSON.stringify({
      name: `angelia-plugin-${id}`,
      version: '1.2.3',
      type: 'module',
      angelia: { apiVersion: opts.apiVersion ?? 1, ...(opts.name ? { name: opts.name } : {}) },
    }),
  );
  writeFileSync(join(pdir, 'index.mjs'), body);
  return pdir;
}

test('two-level plugin config: instance kill-switch, profile enable, and merged config', (t) => {
  const dir = tmp('angelia-plg-cfg-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pA = join(dir, 'a'), pB = join(dir, 'b'), pC = join(dir, 'c');
  mkdirSync(pA, { recursive: true });
  mkdirSync(pB, { recursive: true });
  mkdirSync(pC, { recursive: true });

  const cfg = Config.parse({
    plugins: {
      shared: { enabled: true, config: { level: 'base', mode: 'strict' } },
      killed: false,
    },
    profiles: {
      a: { cwd: pA, plugins: { shared: { level: 'custom' }, killed: true, only_a: true } },
      b: { cwd: pB, plugins: { shared: false, killed: { enabled: true } } },
      c: { cwd: pC },
    },
    routes: [],
  });

  // Top-level kill-switch excludes `killed` even though profile a and b set it.
  assert.deepEqual(enabledPluginIds(cfg), ['only_a', 'shared']);
  assert.deepEqual(profilePluginConfig(cfg, 'a', 'shared'), { level: 'custom', mode: 'strict' });
  assert.equal(profilePluginConfig(cfg, 'b', 'shared'), undefined);
  assert.equal(profilePluginConfig(cfg, 'c', 'shared'), undefined);
  assert.deepEqual(profilePluginConfig(cfg, 'a', 'only_a'), {});
  assert.equal(profilePluginConfig(cfg, 'a', 'killed'), undefined);
  assert.equal(profilePluginConfig(cfg, 'b', 'killed'), undefined);
});

test('plugins and profiles.*.plugins are guarded by accepted.ts', () => {
  const was = Config.parse({
    profiles: { home: { cwd: '/tmp/home' } },
    routes: [],
  });
  const now = Config.parse({
    plugins: { demo: { enabled: true, config: { x: 1 } } },
    profiles: { home: { cwd: '/tmp/home', plugins: { guard: true } } },
    routes: [],
  });
  const diff = tableChanges(was, now);
  assert.ok(diff.some((d) => d.startsWith('plugins.demo')), diff.join('\n'));
  assert.ok(diff.some((d) => d.startsWith('profiles.home.plugins.guard')), diff.join('\n'));

  const dir = tmp('angelia-plg-acc-');
  try {
    writeAccepted(was, dir);
    const eff = effectiveTable(now, dir);
    assert.deepEqual(eff.cfg.plugins, {});
    assert.ok(eff.pending.length >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plugins folder is closed in STATE_PRIVATE, media checks, and deny floor of all 5 backends', (t) => {
  const home = tmp('angelia-plg-floor-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, '.angelia');
  const prof = join(state, 'workspace', 'profiles', 'a');
  mkdirSync(join(state, 'plugins', 'demo'), { recursive: true });
  mkdirSync(prof, { recursive: true });
  writeFileSync(join(state, 'plugins', 'demo', 'index.mjs'), 'export default {};\n');

  assert.ok(STATE_PRIVATE.dirs.includes('plugins'));
  assert.ok(STATE_FLOOR.includes('plugins/**'));
  assert.equal(denied(join(state, 'plugins', 'demo', 'index.mjs'), home, state), true);

  for (const backend of ['claude-code', 'grok', 'pi', 'codex', 'agy'] as const) {
    const cfg = Config.parse({ profiles: { a: { cwd: prof, backend } }, routes: [] });
    const floor = profileFloor(cfg, 'a', state, home).join('\n');
    assert.ok(floor.includes('/plugins/**') || floor.includes('.angelia/plugins/**'), `${backend}: plugins/** in deny floor`);
  }
});

test('path/symlink containment rejects symlinked plugin dirs, escaping entries, and escaping stop checks', async (t) => {
  const dir = tmp('angelia-plg-sym-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outside = join(dir, 'outside');
  const pluginsRoot = join(dir, 'plugins');
  const prof = join(dir, 'prof');
  mkdirSync(outside, { recursive: true });
  mkdirSync(pluginsRoot, { recursive: true });
  mkdirSync(prof, { recursive: true });
  writeFileSync(join(outside, 'package.json'), JSON.stringify({ name: 'sym', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
  writeFileSync(join(outside, 'index.mjs'), 'export default { apiVersion: 1, register() {} };\n');
  writeFileSync(join(outside, 'stop.mjs'), 'export function check() { return { block: false }; }\n');
  symlinkSync(outside, join(pluginsRoot, 'sym'));

  writePlugin(
    dir,
    'escape',
    "import { definePlugin, PLUGIN_API_VERSION } from 'angelia-gateway/plugin';\nexport default definePlugin({ apiVersion: PLUGIN_API_VERSION, register(api) { api.registerStopCheck({ script: '../outside/stop.mjs' }); } });\n",
  );
  writePlugin(
    dir,
    'esc-stop',
    `import { definePlugin, PLUGIN_API_VERSION } from 'angelia-gateway/plugin';\nexport default definePlugin({ apiVersion: PLUGIN_API_VERSION, register(api) { api.registerStopCheck({ script: ${JSON.stringify(join(outside, 'stop.mjs'))} }); } });\n`,
  );

  const cfg = Config.parse({
    plugins: { sym: true, 'esc-stop': true },
    profiles: { a: { cwd: prof } },
    routes: [],
  });
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'check', stateDir: dir, configPath: join(dir, 'routing.yaml') });
  const list = Object.fromEntries(reg.statusList().map((s) => [s.id, s]));
  assert.equal(list.sym.state, 'failed');
  assert.match(list.sym.error ?? '', /symbolic link/);
  assert.equal(list['esc-stop'].state, 'failed');
  assert.match(list['esc-stop'].error ?? '', /escapes plugin folder/);
});

test('collision guards prevent shadowing core platforms, CLI commands, and API routes', async (t) => {
  const dir = tmp('angelia-plg-col-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'prof'), { recursive: true });

  writePlugin(dir, 'col-plat', "import { definePlugin } from 'angelia-gateway/plugin'; export default definePlugin({ apiVersion: 1, register(api) { api.registerPlatform({ id: 'whatsapp', resolveRoute: () => undefined }); } });\n");
  writePlugin(dir, 'col-cli', "import { definePlugin } from 'angelia-gateway/plugin'; export default definePlugin({ apiVersion: 1, register(api) { api.registerCliCommand({ name: 'status', line: '  status', run() {} }); } });\n");
  writePlugin(dir, 'col-api', "import { definePlugin } from 'angelia-gateway/plugin'; export default definePlugin({ apiVersion: 1, register(api) { api.registerApiRoute({ method: 'GET', path: '/healthz', summary: 'x', token: 'none', handler() { return {}; } }); } });\n");

  const cfg = Config.parse({
    plugins: { 'col-plat': true, 'col-cli': true, 'col-api': true },
    profiles: { a: { cwd: join(dir, 'prof') } },
    routes: [],
  });
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'check', stateDir: dir, configPath: join(dir, 'routing.yaml') });
  for (const s of reg.statusList()) assert.equal(s.state, 'failed', s.id);
});

test('fault isolation disables crashing plugins, surfaces warnings, alerts owner once, and keeps core chats up', async (t) => {
  const dir = tmp('angelia-plg-fault-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'prof');
  mkdirSync(prof, { recursive: true });

  writePlugin(dir, 'bad-ver', 'export default { apiVersion: 1, register() {} };\n', { apiVersion: 99 });
  writePlugin(dir, 'throw-reg', "export default { apiVersion: 1, register() { throw new Error('reg boom token=supersecret12345'); } };\n");
  writePlugin(dir, 'throw-start', 'export default { apiVersion: 1, register(api) { api.onStart(() => { throw new Error("start boom"); }); api.registerHealthFeature("dead-start"); } };\n');
  writePlugin(dir, 'throw-hook', 'export default { apiVersion: 1, register(api) { api.registerTurnHook({ beforeTurn() { throw new Error("hook boom"); } }); api.registerHealthFeature("dead-hook"); } };\n');
  writePlugin(dir, 'healthy', 'export default { apiVersion: 1, register(api) { api.registerHealthFeature("alive-ok"); api.registerTurnHook({ beforeTurn() { return { preface: "From healthy plugin" }; } }); } };\n');

  const table = join(dir, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  a: { cwd: ${JSON.stringify(prof)} }`,
      'routes:',
      '  - { platform: telegram, chat: 1, profile: a }',
      'telegram: {}',
      'plugins:',
      '  missing-plg: true',
      '  bad-ver: true',
      '  throw-reg: true',
      '  throw-start: true',
      '  throw-hook: true',
      '  healthy: true',
      '',
    ].join('\n'),
  );
  const cfg = loadConfig(table);
  const logs: string[] = [];
  const alerts: [string, string][] = [];
  const reg = await loadPlugins(cfg, { verifyPins: false,
    mode: 'daemon',
    stateDir: dir,
    configPath: table,
    log: (l) => logs.push(l),
  });
  reg.setOwnerAlert((id, error) => { alerts.push([id, error]); });

  // Startup failures alerted once per plugin, redacted, sibling healthy plugin stays loaded.
  assert.deepEqual(alerts.map(([id]) => id).sort(), ['bad-ver', 'missing-plg', 'throw-reg']);
  assert.ok(!alerts.some(([, err]) => err.includes('supersecret12345')), 'error redacted');
  assert.ok(reg.isActive('healthy'));
  assert.ok(reg.isActive('throw-hook'));
  assert.ok(reg.isActive('throw-start'));

  // Orchestrator keeps working cleanly even as throw-hook crashes on beforeTurn.
  const sent: string[] = [];
  const orch = new Orchestrator(
    cfg,
    { telegram: { send: async (_c, text) => { sent.push(text); } } },
    {
      stateDir: dir,
      bins: { 'claude-code': join(import.meta.dirname, 'fake-claude.mjs') },
      plugins: reg,
    },
  );
  t.after(async () => { await orch.shutdown(); });

  await reg.startAll({
    cfg,
    stateDir: dir,
    workspaceDir: join(dir, 'workspace'),
    configPath: table,
    apiSocket: join(dir, 'api.sock'),
    apiToken: 'tok',
    log: (l) => logs.push(l),
    notifyOwner: async () => true,
    emitEvent: () => {},
    routed: (k) => orch.routed(k),
    profileFor: (k) => orch.profileFor(k),
    send: (k, text) => orch.notify(k, text),
    turn: (k, text) => orch.injectTurn(k, text),
    command: (k, name) => orch.appCommand(k, name as 'status'),
  });
  assert.ok(!reg.isActive('throw-start'));
  assert.ok(!reg.healthFeatures().includes('dead-start'));
  assert.deepEqual(alerts.filter(([id]) => id === 'throw-start').length, 1);

  await orch.handle({
    platform: 'telegram',
    chat: '1',
    sender: '9',
    text: 'hello core',
    isGroup: false,
    mentioned: true,
    media: [],
  });
  assert.equal(reg.isActive('throw-hook'), false, 'beforeTurn crash disabled throw-hook');
  assert.equal(alerts.filter(([id]) => id === 'throw-hook').length, 1, 'alerted once');
  // Core Telegram turn still succeeded and healthy plugin's preface reached the agent.
  assert.ok(sent.some((s) => s.includes('hello core')), sent.join('\n'));
  assert.ok(sent.some((s) => s.includes('From healthy plugin')), sent.join('\n'));

  const warnings = await reg.configWarnings(cfg, dir);
  for (const failed of ['bad-ver', 'missing-plg', 'throw-reg', 'throw-start', 'throw-hook']) {
    assert.ok(warnings.some((w) => w.includes(`plugins.${failed}`)), `check-config warning includes ${failed}`);
  }
});
