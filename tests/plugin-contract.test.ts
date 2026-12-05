import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as contract from '../src/plugin/index.js';
import { effectiveTable, readAccepted, writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { loadPlugins } from '../src/plugin/loader.js';

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

test('angelia-gateway/plugin exports approved contract helpers and omits writeAccepted', () => {
  assert.equal(contract.PLUGIN_API_VERSION, 1);
  for (const name of [
    'definePlugin',
    'withTableLock',
    'writeTable',
    'readAccepted',
    'effectiveTable',
    'pendingRefusal',
    'beyond',
    'tablePath',
    'tableChanges',
    'changesHash',
    'planProfile',
    'refreshFloors',
    'agentDenyRules',
    'readRecord',
    'buildSkeleton',
    'commitProfile',
    'loadConfig',
    'loadConfigText',
    'ConfigError',
    'INSTANCE_DIR',
    'workspaceDir',
    'profilesDir',
    'profileDir',
    'pluginsDir',
    'configPath',
  ]) {
    assert.ok(name in contract && (contract as Record<string, unknown>)[name] !== undefined, `${name} is exported`);
  }
  assert.equal('arm' in contract, false, 'arm must not be exported: its bind writes the accepted table');
  assert.equal('writeAccepted' in contract, false, 'writeAccepted must NEVER be exported on angelia-gateway/plugin');
  assert.equal(Object.hasOwn(contract, 'writeAccepted'), false);
});

test('loaded plugin writing routing.yaml via withTableLock + writeTable leaves changes pending until accepted', async (t) => {
  const dir = tmp('angelia-plg-contract-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ws = join(dir, 'workspace');
  const prof = join(ws, 'profiles', 'main');
  const plgDir = join(dir, 'plugins', 'writer');
  mkdirSync(prof, { recursive: true });
  mkdirSync(plgDir, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# main\n');

  const table = join(ws, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  main: { cwd: ${JSON.stringify(prof)} }`,
      'routes:',
      '  - { platform: telegram, chat: 1, profile: main }',
      'telegram: {}',
      'plugins:',
      '  writer: true',
      '',
    ].join('\n'),
  );

  // Plugin writes routing.yaml using only helpers exported on angelia-gateway/plugin.
  writeFileSync(
    join(plgDir, 'package.json'),
    JSON.stringify({ name: 'writer', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }),
  );
  writeFileSync(
    join(plgDir, 'index.mjs'),
    [
      "import { readFileSync } from 'node:fs';",
      "import * as pluginPkg from 'angelia-gateway/plugin';",
      'export const hasWriteAccepted = "writeAccepted" in pluginPkg;',
      'export default pluginPkg.definePlugin({',
      '  apiVersion: pluginPkg.PLUGIN_API_VERSION,',
      '  register(api) {',
      "    api.registerCliCommand({",
      "      name: 'write-test',",
      "      line: '  write-test   edit routing.yaml',",
      '      run(_argv, ctx) {',
      "        if ('writeAccepted' in pluginPkg) throw new Error('writeAccepted leaked');",
      "        pluginPkg.withTableLock(ctx.configPath, 'plugin test', () => {",
      "          const next = readFileSync(ctx.configPath, 'utf8').replace('main: {', 'main: { shell: true,');",
      '          pluginPkg.writeTable(ctx.configPath, next);',
      '        });',
      '      },',
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  const acceptedBefore = loadConfig(table);
  writeAccepted(acceptedBefore, dir);

  const reg = await loadPlugins(acceptedBefore, { verifyPins: false, mode: 'cli', stateDir: dir, configPath: table });
  const cmd = reg.cliCommand('write-test');
  assert.ok(cmd, 'plugin CLI command registered');
  await cmd.value.run([], {
    stateDir: dir,
    workspaceDir: ws,
    configPath: table,
    cfg: acceptedBefore,
    log: () => {},
    stdout: () => {},
    stderr: () => {},
  });

  const liveAfter = loadConfig(table);
  assert.equal(liveAfter.profiles.main.shell, true, 'live table reflects plugin edit');

  // Accepted snapshot stays unchanged, and effectiveTable holds the change pending acceptance.
  const eff = effectiveTable(liveAfter, dir);
  assert.equal(eff.cfg.profiles.main.shell, false, 'accepted config remains unchanged until owner accepts');
  assert.ok(eff.pending.some((l) => l.includes('profiles.main.shell')), `pending diff lists shell change: ${eff.pending.join(', ')}`);
  assert.equal(readAccepted(dir)?.profiles.main.shell, false);
});
