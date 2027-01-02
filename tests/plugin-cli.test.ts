import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { parseDocument } from 'yaml';
import { pendingRefusal, effectiveTable, writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { cleanInstallEnv, bundledPlugins, pluginCommand } from '../src/plugin/cli.js';
import { pluginHash, readPins } from '../src/plugin/pins.js';

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

function makeSamplePlugin(dir: string, opts: { name: string; version?: string; apiVersion?: number; body?: string }): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: opts.name,
      version: opts.version ?? '1.0.0',
      type: 'module',
      angelia: { apiVersion: opts.apiVersion ?? 1 },
    }),
  );
  writeFileSync(
    join(dir, 'index.mjs'),
    opts.body ?? "import { definePlugin } from 'angelia-gateway/plugin';\nexport default definePlugin({ apiVersion: 1, register() {} });\n",
  );
}

/** Build a single-entry POSIX tar.gz archive so `..` paths survive unmodified. */
function makeRawTgz(entryName: string, content = 'payload\n'): Buffer {
  const data = Buffer.from(content, 'utf8');
  const header = Buffer.alloc(512);
  header.write(entryName, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

  const pad = (512 - (data.length % 512)) % 512;
  const tar = Buffer.concat([header, data, Buffer.alloc(pad), Buffer.alloc(1024)]);
  return gzipSync(tar);
}

function setupWorkspace(dir: string, extraYaml = ''): string {
  const ws = join(dir, 'workspace');
  const prof = join(ws, 'profiles', 'main');
  mkdirSync(prof, { recursive: true });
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
      extraYaml,
    ].filter(Boolean).join('\n') + '\n',
  );
  writeAccepted(loadConfig(table), dir);
  return table;
}

test('plugin install copies local directory without symlinks, strips .git, enforces private mode, and leaves routing.yaml untouched', async (t) => {
  const dir = tmp('angelia-plg-cli-copy-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const table = setupWorkspace(dir);
  const beforeYaml = readFileSync(table, 'utf8');

  const src = join(dir, 'src-plg');
  makeSamplePlugin(src, { name: 'sample-plg', version: '1.2.3' });
  try {
    mkdirSync(join(src, '.git'), { recursive: true });
    writeFileSync(join(src, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  } catch { /* outer Seatbelt sandbox blocks creating .git directories */ }
  writeFileSync(join(src, 'run.sh'), '#!/bin/sh\necho ok\n');
  chmodSync(join(src, 'run.sh'), 0o755);

  const out = await pluginCommand(['install', src], { stateDir: dir, configPath: table, env: {} });
  assert.match(out, /Installed plugin sample-plg@1\.2\.3 \(apiVersion 1\)/);
  assert.ok(out.includes('A plugin is daemon code. It can read every chat, secret and file the daemon can.'), out);

  const installed = join(dir, 'plugins', 'sample-plg');
  assert.equal(lstatSync(installed).isSymbolicLink(), false);
  assert.equal(lstatSync(installed).isDirectory(), true);
  assert.equal(existsSync(join(installed, '.git')), false);
  assert.equal(statSync(join(dir, 'plugins')).mode & 0o777, 0o700);
  assert.equal(statSync(installed).mode & 0o777, 0o700);
  assert.equal(statSync(join(installed, 'index.mjs')).mode & 0o777, 0o600);
  assert.equal(statSync(join(installed, 'run.sh')).mode & 0o777, 0o700);

  // Source mutation must not propagate, and routing.yaml must remain untouched.
  writeFileSync(join(src, 'index.mjs'), '// mutated\n');
  assert.match(readFileSync(join(installed, 'index.mjs'), 'utf8'), /definePlugin/);
  assert.equal(readFileSync(table, 'utf8'), beforeYaml);

  // Re-install requires --force.
  await assert.rejects(() => pluginCommand(['install', src], { stateDir: dir, configPath: table, env: {} }), /already installed/);

  writeFileSync(join(src, 'package.json'), JSON.stringify({ name: 'sample-plg', version: '1.2.4', type: 'module', angelia: { apiVersion: 1 } }));
  const forceOut = await pluginCommand(['install', src, '--force'], { stateDir: dir, configPath: table, env: {} });
  assert.match(forceOut, /sample-plg@1\.2\.4/);
  assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).version, '1.2.4');
});

test('plugin install handles .tgz archives and --name, and rejects bad apiVersion, escaping symlinks, and .. paths', async (t) => {
  const dir = tmp('angelia-plg-cli-tgz-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const table = setupWorkspace(dir);
  const packParent = join(dir, 'pack-stage');
  makeSamplePlugin(join(packParent, 'package'), { name: 'orig-plg', version: '2.0.0' });
  const tgz = join(dir, 'orig-plg.tgz');
  execFileSync('tar', ['-czf', tgz, '-C', packParent, 'package']);

  const out = await pluginCommand(['install', tgz, '--name', 'renamed-plg'], { stateDir: dir, configPath: table, env: {} });
  assert.match(out, /Installed plugin renamed-plg@2\.0\.0/);
  assert.equal(existsSync(join(dir, 'plugins', 'renamed-plg', 'index.mjs')), true);

  // Unsupported apiVersion rejects cleanly.
  const badApi = join(dir, 'bad-api');
  makeSamplePlugin(badApi, { name: 'bad-api', apiVersion: 99 });
  await assert.rejects(() => pluginCommand(['install', badApi], { stateDir: dir, configPath: table, env: {} }), /apiVersion/);
  assert.equal(existsSync(join(dir, 'plugins', 'bad-api')), false);

  // Escaping symlink inside source directory is refused.
  const outsideFile = join(dir, 'outside-secret.txt');
  writeFileSync(outsideFile, 'nope');
  const symSrc = join(dir, 'sym-plg');
  makeSamplePlugin(symSrc, { name: 'sym-plg' });
  symlinkSync(outsideFile, join(symSrc, 'escape.txt'));
  await assert.rejects(() => pluginCommand(['install', symSrc], { stateDir: dir, configPath: table, env: {} }), /escapes its folder/);
  assert.equal(existsSync(join(dir, 'plugins', 'sym-plg')), false);

  // Archive with `..` entry path is refused before extraction.
  const evilTgz = join(dir, 'evil.tgz');
  writeFileSync(evilTgz, makeRawTgz('../evil.txt'));
  await assert.rejects(() => pluginCommand(['install', evilTgz], { stateDir: dir, configPath: table, env: {} }), /unsafe path inside plugin archive/);
});

test('plugin list (--json and text) reports installed, missing, invalid, configured, and status.json daemon state', async (t) => {
  const dir = tmp('angelia-plg-cli-list-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const table = setupWorkspace(dir, 'plugins:\n  good-plg: true');
  const doc = parseDocument(readFileSync(table, 'utf8'));
  doc.setIn(['profiles', 'main', 'plugins', 'missing-plg'], true);
  writeFileSync(table, doc.toString());

  makeSamplePlugin(join(dir, 'plugins', 'good-plg'), { name: 'good-plg', version: '1.1.0' });
  makeSamplePlugin(join(dir, 'plugins', 'idle-plg'), { name: 'idle-plg', version: '0.3.0' });
  mkdirSync(join(dir, 'plugins', 'bad-plg'), { recursive: true });
  writeFileSync(join(dir, 'plugins', 'bad-plg', 'package.json'), JSON.stringify({ name: 'bad-plg' }));

  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({
      plugins: [
        { id: 'good-plg', state: 'active' },
        { id: 'missing-plg', state: 'failed', error: 'plugin directory missing' },
      ],
    }),
  );

  const items = JSON.parse(await pluginCommand(['list', '--json'], { stateDir: dir, configPath: table, env: {} })) as Record<string, unknown>[];
  const byId = Object.fromEntries(items.map((item) => [item.id, item]));
  assert.equal(byId['good-plg'].installed, true);
  assert.equal(byId['good-plg'].instanceEnabled, true);
  assert.equal(byId['good-plg'].daemonState, 'active');
  assert.equal(byId['idle-plg'].installed, true);
  assert.equal(byId['idle-plg'].instanceEnabled, undefined);
  assert.equal(byId['bad-plg'].valid, false);
  assert.equal(byId['missing-plg'].installed, false);
  assert.deepEqual(byId['missing-plg'].profiles, ['main']);
  assert.equal(byId['missing-plg'].daemonState, 'failed');

  const text = await pluginCommand(['list'], { stateDir: dir, configPath: table, env: {} });
  assert.match(text, /good-plg@1\.1\.0.*instance: on.*daemon: active/);
  assert.match(text, /idle-plg@0\.3\.0.*installed \(not enabled\)/);
  assert.match(text, /bad-plg.*invalid/);
  assert.match(text, /missing-plg.*missing.*profiles: main.*daemon: failed/);
});

test('plugin enable/disable stay pending by default, preserve plugins.<id>.config, support --profile, and restrict --accept to host terminal', async (t) => {
  const dir = tmp('angelia-plg-cli-toggle-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const table = setupWorkspace(
    dir,
    ['plugins:', '  cfgplg:', '    enabled: false', '    config:', '      foo: bar', '      nested:', '        n: 2'].join('\n'),
  );
  makeSamplePlugin(join(dir, 'plugins', 'cfgplg'), { name: 'cfgplg' });
  makeSamplePlugin(join(dir, 'plugins', 'profplg'), { name: 'profplg' });

  // Enable without --accept writes routing.yaml but leaves change pending in accepted state.
  const out = await pluginCommand(['enable', 'cfgplg'], { stateDir: dir, configPath: table, env: {} });
  assert.match(out, /pending acceptance/);
  const updated = loadConfig(table);
  assert.deepEqual(updated.plugins.cfgplg, { enabled: true, config: { foo: 'bar', nested: { n: 2 } } });
  assert.ok(pendingRefusal(updated, dir));
  const eff = effectiveTable(updated, dir);
  assert.deepEqual(eff.cfg.plugins.cfgplg, { enabled: false, config: { foo: 'bar', nested: { n: 2 } } });

  // Inside an agent session (ANGELIA_SESSION_KEY set), --accept is refused.
  await assert.rejects(
    () => pluginCommand(['enable', 'profplg', '--accept'], { stateDir: dir, configPath: table, env: { ANGELIA_SESSION_KEY: 'telegram:1' } }),
    /host terminal only/,
  );

  // Accept manually, then host terminal `disable --accept` clears pending state and preserves config.
  writeAccepted(updated, dir);
  const disOut = await pluginCommand(['disable', 'cfgplg', '--accept'], { stateDir: dir, configPath: table, env: {} });
  assert.match(disOut, /marked accepted/);
  const afterDis = loadConfig(table);
  assert.equal(pendingRefusal(afterDis, dir), undefined);
  assert.deepEqual(afterDis.plugins.cfgplg, { enabled: false, config: { foo: 'bar', nested: { n: 2 } } });

  // Unrelated pending edit in routing.yaml causes --accept to refuse without altering routing.yaml.
  const doc = parseDocument(readFileSync(table, 'utf8'));
  doc.setIn(['profiles', 'main', 'shell'], true);
  writeFileSync(table, doc.toString());
  const beforeRefused = readFileSync(table, 'utf8');
  await assert.rejects(
    () => pluginCommand(['enable', 'profplg', '--profile', 'main', '--accept'], { stateDir: dir, configPath: table, env: {} }),
    /cannot --accept/,
  );
  assert.equal(readFileSync(table, 'utf8'), beforeRefused);

  // Accept the unrelated change, then --profile + --accept succeeds cleanly.
  writeAccepted(loadConfig(table), dir);
  const profOut = await pluginCommand(['enable', 'profplg', '--profile', 'main', '--accept'], { stateDir: dir, configPath: table, env: {} });
  assert.match(profOut, /Enabled profiles\.main\.plugins\.profplg.*marked accepted/);
  assert.equal(loadConfig(table).profiles.main.plugins.profplg, true);
  assert.equal(pendingRefusal(loadConfig(table), dir), undefined);
});

test('plugin rm refuses while enabled unless --force is passed', async (t) => {
  const dir = tmp('angelia-plg-cli-rm-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const table = setupWorkspace(dir, ['plugins:', '  activeplg: true'].join('\n'));
  makeSamplePlugin(join(dir, 'plugins', 'activeplg'), { name: 'activeplg' });
  makeSamplePlugin(join(dir, 'plugins', 'secondplg'), { name: 'secondplg' });

  await assert.rejects(() => pluginCommand(['rm', 'activeplg'], { stateDir: dir, configPath: table, env: {} }), /still enabled/);
  assert.equal(existsSync(join(dir, 'plugins', 'activeplg')), true);

  await pluginCommand(['disable', 'activeplg', '--accept'], { stateDir: dir, configPath: table, env: {} });
  const rmClean = await pluginCommand(['rm', 'activeplg'], { stateDir: dir, configPath: table, env: {} });
  assert.match(rmClean, /Removed plugin "activeplg"/);
  assert.equal(existsSync(join(dir, 'plugins', 'activeplg')), false);

  await pluginCommand(['enable', 'secondplg', '--accept'], { stateDir: dir, configPath: table, env: {} });
  await pluginCommand(['rm', 'secondplg', '--force'], { stateDir: dir, configPath: table, env: {} });
  assert.equal(existsSync(join(dir, 'plugins', 'secondplg')), false);
});

test('review M5: install, rm, enable and disable are refused inside an agent session; --accept pins the plugin code', async (t) => {
  const dir = tmp('angelia-plg-cli-m5-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const table = setupWorkspace(dir);
  const src = join(dir, 'src-plg');
  makeSamplePlugin(src, { name: 'pinme' });
  const agent = { ANGELIA_SESSION_KEY: 'telegram:1' };
  for (const argv of [['install', src], ['install', src, '--force'], ['enable', 'pinme'], ['disable', 'pinme'], ['rm', 'pinme', '--force']]) {
    await assert.rejects(() => pluginCommand(argv, { stateDir: dir, configPath: table, env: agent }), /host terminal only/, argv.join(' '));
  }
  assert.equal(existsSync(join(dir, 'plugins', 'pinme')), false, 'nothing was installed');
  assert.equal(readFileSync(table, 'utf8').includes('pinme'), false, 'the table was not touched');

  await pluginCommand(['install', src], { stateDir: dir, configPath: table, env: {} });
  assert.deepEqual(readPins(dir), {}, 'install alone pins nothing');
  await pluginCommand(['enable', 'pinme', '--accept'], { stateDir: dir, configPath: table, env: {} });
  assert.equal(readPins(dir).pinme, pluginHash(join(dir, 'plugins', 'pinme')));
});

test('review M6: enable|disable --profile refuses to overwrite a profile entry that holds config', async (t) => {
  const dir = tmp('angelia-plg-cli-m6-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const table = setupWorkspace(dir);
  makeSamplePlugin(join(dir, 'plugins', 'cfgd'), { name: 'cfgd' });
  const doc = parseDocument(readFileSync(table, 'utf8'));
  doc.setIn(['profiles', 'main', 'plugins'], doc.createNode({ cfgd: { level: 3 } }));
  writeFileSync(table, doc.toString());
  const before = readFileSync(table, 'utf8');
  for (const sub of ['enable', 'disable']) {
    await assert.rejects(() => pluginCommand([sub, 'cfgd', '--profile', 'main'], { stateDir: dir, configPath: table, env: {} }), /holds config/);
  }
  assert.equal(readFileSync(table, 'utf8'), before);
  assert.deepEqual(loadConfig(table).profiles.main.plugins.cfgd, { level: 3 });
});

test('review L2/L3: a symlinked plugins folder is refused before chmod; npm gets a clean environment', async (t) => {
  const dir = tmp('angelia-plg-cli-l2-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const table = setupWorkspace(dir);
  const target = join(dir, 'elsewhere');
  mkdirSync(target, { mode: 0o755 });
  symlinkSync(target, join(dir, 'plugins'));
  const src = join(dir, 'src-plg');
  makeSamplePlugin(src, { name: 'linked' });
  await assert.rejects(() => pluginCommand(['install', src], { stateDir: dir, configPath: table, env: {} }), /symbolic link/);
  assert.equal(statSync(target).mode & 0o777, 0o755, 'the link target keeps its mode');

  const clean = cleanInstallEnv({ PATH: '/bin', HOME: '/h', NPM_TOKEN: 'secret', npm_config_registry: 'http://evil', ANGELIA_SESSION_KEY: 'x', GITHUB_TOKEN: 't' });
  assert.deepEqual(clean, { PATH: '/bin', HOME: '/h' });
});

test('review L7: plugin disable --profile warns when routes still override the plugin directly', async (t) => {
  const dir = tmp('angelia-plg-cli-l7-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const table = setupWorkspace(dir, ['plugins:', '  demoplg: true'].join('\n'));
  const doc = parseDocument(readFileSync(table, 'utf8'));
  doc.setIn(['profiles', 'main', 'plugins'], doc.createNode({ demoplg: true }));
  doc.setIn(
    ['routes'],
    doc.createNode([
      { platform: 'telegram', chat: 1, profile: 'main' },
      { platform: 'telegram', chat: 2, profile: 'main', plugins: { demoplg: { custom: 1 } } },
    ]),
  );
  writeFileSync(table, doc.toString());

  const out = await pluginCommand(['disable', 'demoplg', '--profile', 'main'], { stateDir: dir, configPath: table, env: {} });
  assert.match(out, /Disabled profiles\.main\.plugins\.demoplg/);
  assert.match(out, /Note: 1 route\(s\) on profile "main" still override plugins\.demoplg directly \(telegram:2\)/);
});

test('bundled plugins install by short name (bundled-first over cwd decoy), reject --ref, and hint in list/not-found', async (t) => {
  assert.ok(bundledPlugins().includes('language-guard'));
  assert.ok(!bundledPlugins().includes('model-router'));

  const dir = tmp('angelia-plg-bundled-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const table = setupWorkspace(dir);

  // Empty plugin list shows bundled names in text mode while --json remains [].
  const listEmpty = await pluginCommand(['list'], { stateDir: dir, configPath: table, env: {} });
  assert.match(listEmpty, /Bundled plugins available:.*language-guard/);
  assert.equal(await pluginCommand(['list', '--json'], { stateDir: dir, configPath: table, env: {} }), '[]');

  // Unknown plugin name error mentions bundled plugins; --ref on bundled plugin is refused.
  await assert.rejects(
    () => pluginCommand(['install', 'no-such-plugin'], { stateDir: dir, configPath: table, env: {} }),
    /bundled plugins:.*language-guard/,
  );
  await assert.rejects(
    () => pluginCommand(['install', 'language-guard', '--ref', 'main'], { stateDir: dir, configPath: table, env: {} }),
    /--ref is only valid for git URL/,
  );

  // Bundled-first lookup ignores a decoy directory with the same name in cwd; explicit ./ installs the local dir.
  const decoyParent = join(dir, 'cwd');
  const decoyDir = join(decoyParent, 'language-guard');
  makeSamplePlugin(decoyDir, { name: 'language-guard', version: '9.9.9', body: 'export const DECOY = true; export default { apiVersion: 1, register() {} };\n' });
  const prevCwd = process.cwd();
  process.chdir(decoyParent);
  try {
    const bundledOut = await pluginCommand(['install', 'language-guard'], { stateDir: dir, configPath: table, env: {} });
    const guardPkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'language-guard', 'package.json'), 'utf8')) as { version: string };
    assert.match(bundledOut, new RegExp(`Installed plugin language-guard@${guardPkg.version.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}`));
    assert.equal(existsSync(join(dir, 'plugins', 'language-guard', 'guard.mjs')), true);

    const localOut = await pluginCommand(['install', './language-guard', '--force'], { stateDir: dir, configPath: table, env: {} });
    assert.match(localOut, /Installed plugin language-guard@9\.9\.9/);
  } finally {
    process.chdir(prevCwd);
  }
});

test('bundled plugins B1-B4, L4 global disable note guard, and L7 --route enable/disable', async (t) => {
  const dir = tmp('angelia-plg-bundled-lows-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const table = setupWorkspace(dir, ['plugins:', '  demoplg: false'].join('\n'));
  const doc = parseDocument(readFileSync(table, 'utf8'));
  doc.setIn(['profiles', 'main', 'plugins'], doc.createNode({ demoplg: true }));
  doc.setIn(['routes', 0, 'plugins'], doc.createNode({ demoplg: { custom: 1 } }));
  writeFileSync(table, doc.toString());

  // L4: globally disabled plugin suppresses route-override note on disable --profile.
  const l4Out = await pluginCommand(['disable', 'demoplg', '--profile', 'main'], { stateDir: dir, configPath: table, env: {} });
  assert.doesNotMatch(l4Out, /still override/);

  // B1/B3: bundledPlugins skips symlinked package.json / id mismatch, and resolve throws instead of falling back to cwd decoy.
  const bRoot = join(dir, 'bundled');
  mkdirSync(bRoot, { recursive: true });
  makeSamplePlugin(join(bRoot, 'good-one'), { name: 'good-one', version: '1.2.0' });
  makeSamplePlugin(join(bRoot, 'extra-one'), { name: 'extra-one', version: '1.3.0' });
  mkdirSync(join(bRoot, 'sym-pkg'), { recursive: true });
  writeFileSync(join(dir, 'real-pkg.json'), JSON.stringify({ name: 'sym-pkg', version: '1.0.0', angelia: { apiVersion: 1 } }));
  symlinkSync(join(dir, 'real-pkg.json'), join(bRoot, 'sym-pkg', 'package.json'));
  mkdirSync(join(bRoot, 'bad-id'), { recursive: true });
  writeFileSync(join(bRoot, 'bad-id', 'package.json'), JSON.stringify({ name: 'bad-id', version: '1.0.0', angelia: { apiVersion: 1, name: 'other-id' } }));
  writeFileSync(join(bRoot, 'bad-id', 'index.mjs'), 'export default { apiVersion: 1, register() {} };\n');
  assert.deepEqual(bundledPlugins(bRoot), ['extra-one', 'good-one']);

  const decoyCwd = join(dir, 'decoy-cwd');
  makeSamplePlugin(join(decoyCwd, 'sym-pkg'), { name: 'sym-pkg', version: '9.9.9' });
  const prev = process.cwd();
  process.chdir(decoyCwd);
  try {
    await assert.rejects(
      () => pluginCommand(['install', 'sym-pkg'], { stateDir: dir, configPath: table, env: {}, bundledDir: bRoot }),
      /bundled plugin "sym-pkg" is invalid/,
    );
    await assert.rejects(
      () => pluginCommand(['install', 'bad-id'], { stateDir: dir, configPath: table, env: {}, bundledDir: bRoot }),
      /bundled plugin "bad-id" is invalid/,
    );
  } finally {
    process.chdir(prev);
  }

  // B2: a plugin stored inside a parent directory named `.git` installs fine while its own inner `.git` is stripped.
  const gitParentSrc = join(dir, '.git', 'parent-plg');
  makeSamplePlugin(gitParentSrc, { name: 'git-parent-plg', version: '1.0.0' });
  mkdirSync(join(gitParentSrc, '.git'), { recursive: true });
  writeFileSync(join(gitParentSrc, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const b2Out = await pluginCommand(['install', gitParentSrc], { stateDir: dir, configPath: table, env: {}, bundledDir: bRoot });
  assert.match(b2Out, /Installed plugin git-parent-plg@1\.0\.0/);
  assert.equal(existsSync(join(dir, 'plugins', 'git-parent-plg', 'index.mjs')), true);
  assert.equal(existsSync(join(dir, 'plugins', 'git-parent-plg', '.git')), false);

  // B4: list shows remaining non-installed bundled plugins while --json stays a plain array.
  const table2 = setupWorkspace(dir);
  await pluginCommand(['install', 'good-one'], { stateDir: dir, configPath: table2, env: {}, bundledDir: bRoot });
  const listOut = await pluginCommand(['list'], { stateDir: dir, configPath: table2, env: {}, bundledDir: bRoot });
  assert.match(listOut, /Bundled plugins available to install: extra-one/);
  const listJson = JSON.parse(await pluginCommand(['list', '--json'], { stateDir: dir, configPath: table2, env: {}, bundledDir: bRoot })) as { id: string }[];
  assert.equal(Array.isArray(listJson), true);

  // L7: --route enable/disable with --accept, refusal with --profile, missing route, and config map.
  const enRoute = await pluginCommand(['enable', 'good-one', '--route', 'telegram:1', '--accept'], { stateDir: dir, configPath: table2, env: {}, bundledDir: bRoot });
  assert.match(enRoute, /Enabled routes\.telegram:1\.plugins\.good-one.*marked accepted/);
  assert.equal(loadConfig(table2).routes[0].plugins?.['good-one'], true);
  assert.equal(pendingRefusal(loadConfig(table2), dir), undefined);
  const disRoute = await pluginCommand(['disable', 'good-one', '--route', 'telegram:1', '--accept'], { stateDir: dir, configPath: table2, env: {}, bundledDir: bRoot });
  assert.match(disRoute, /Disabled routes\.telegram:1\.plugins\.good-one.*marked accepted/);
  assert.equal(loadConfig(table2).routes[0].plugins?.['good-one'], false);
  await assert.rejects(
    () => pluginCommand(['enable', 'good-one', '--profile', 'main', '--route', 'telegram:1'], { stateDir: dir, configPath: table2, env: {} }),
    /cannot use --profile and --route together/,
  );
  await assert.rejects(
    () => pluginCommand(['enable', 'good-one', '--route', 'telegram:999'], { stateDir: dir, configPath: table2, env: {} }),
    /no route "telegram:999"/,
  );
  const rDoc = parseDocument(readFileSync(table2, 'utf8'));
  rDoc.setIn(['routes', 0, 'plugins'], rDoc.createNode({ 'good-one': { level: 2 } }));
  writeFileSync(table2, rDoc.toString());
  await assert.rejects(
    () => pluginCommand(['disable', 'good-one', '--route', 'telegram:1'], { stateDir: dir, configPath: table2, env: {} }),
    /holds config/,
  );
});
