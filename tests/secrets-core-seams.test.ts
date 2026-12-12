import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { Config } from '../src/instance/config/schema.js';
import { tableChanges, writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import {
  agentDenyRules,
  floorWarnings,
  launchCheck,
  pathRule,
  planProfile,
  privatePathRules,
  profileFloor,
  readGuard,
  readRecord,
  refreshFloor,
  sandboxDenyRead,
} from '../src/capabilities/compile.js';
import { codexFilesystem } from '../src/brain/codex-config.js';
import { decide, sandboxProfile, type PiPolicy } from '../src/brain/pi-gate.js';
import { jobSandbox } from '../src/jobs/jobs.js';
import { makeLaunchGuard } from '../src/daemon/launch-guard.js';
import { assertOrigin, deniedChecker, resolveMedia } from '../src/core/deliver/media.js';
import { API_SOCKET, ApiServer, BODY_MAX, claimSocket, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { apiRequest, callApi } from '../src/daemon/api/client.js';
import { COMMANDS } from '../src/cli/cli-args.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { CORE_FEATURES } from '../src/plugin/index.js';

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const execFileAsync = promisify(execFile);
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const baseConfig = (extra: Record<string, unknown> = {}) =>
  Config.parse({
    profiles: {
      home: { cwd: '/w/home' },
    },
    routes: [{ platform: 'whatsapp', chat: 'group@g.us', profile: 'home' }],
    ...extra,
  });

function rawSocketHttp(socketPath: string, method: string, path: string, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolveRes, reject) => {
    const req = request({ socketPath, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolveRes({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

test('defaults.private_paths: schema restricts to literal + trailing /**, max 64, and accepted.ts diffs', () => {
  const empty = baseConfig();
  assert.deepEqual(empty.defaults.private_paths, []);

  const valid = ['~/vault', '~/vault/**', '/srv/secrets', '/srv/vault/**', '~/.vault.kdbx'];
  const parsed = baseConfig({ defaults: { private_paths: valid } });
  assert.deepEqual(parsed.defaults.private_paths, valid);

  for (const bad of [
    '',
    '   ',
    'vault/db.kdbx',
    '~/vault/../etc',
    '~/vault/./db',
    '/etc/../shadow',
    '~/vault//db',
    '/',
    '~/',
    '~',
    '/*',
    '/**',
    '~/*',
    '~/**',
    '~/vault/*.kdbx',
    '~/v/db?.kdbx',
    '~/k/[a]',
    '~/k/{a,b}',
    '~/Backups [old]/**',
    '~/vault/**/**',
    '~/vault\\secret',
    '~/vault/(evil)',
    '~/vault\u00a0x',
    '~/vault\u202fx',
    '~/vault\u202ex',
    '~/vault\u200bx',
    '~/vault/\x00db',
    '~/vault/\ndb',
    '~/vault/\x1bdb',
  ]) {
    assert.throws(
      () => baseConfig({ defaults: { private_paths: [bad] } }),
      /private_paths|empty/,
      `expected invalid private_paths entry to be rejected: ${JSON.stringify(bad)}`,
    );
  }

  const tooMany = Array.from({ length: 65 }, (_, i) => `/srv/sec/${i}`);
  assert.throws(() => baseConfig({ defaults: { private_paths: tooMany } }), /at most 64/);

  const added = baseConfig({ defaults: { private_paths: ['~/vault/**'] } });
  const diffAdd = tableChanges(empty, added);
  assert.ok(diffAdd.some((l) => l.includes('defaults.private_paths') && l.includes('~/vault/**')), diffAdd.join('\n'));

  const changed = baseConfig({ defaults: { private_paths: ['~/vault/**', '~/.vault.kdbx'] } });
  const diffEdit = tableChanges(added, changed);
  assert.ok(diffEdit.some((l) => l.includes('defaults.private_paths') && l.includes('~/.vault.kdbx')), diffEdit.join('\n'));
});

test('defaults.private_paths: symlink realpath + enforcement across Claude, Codex, Pi, Agy, Grok, jobSandbox, hiddenFor & refreshFloor', async (t) => {
  const dir = tmp('angelia-priv-compile-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const home = join(dir, 'home');
  const stateDir = join(home, '.angelia');
  mkdirSync(home, { recursive: true });

  const realVault = join(dir, 'mnt-enc', 'vault');
  const linkVault = join(home, 'vault-link');
  mkdirSync(realVault, { recursive: true });
  writeFileSync(join(realVault, 'card.txt'), 'secret-card');
  symlinkSync(realVault, linkVault);

  const vaultFile = join(home, 'vault.kdbx');
  writeFileSync(vaultFile, 'kdbx-bytes');

  const cwds = {
    'claude-code': join(stateDir, 'workspace', 'profiles', 'c'),
    codex: join(stateDir, 'workspace', 'profiles', 'x'),
    pi: join(stateDir, 'workspace', 'profiles', 'p'),
    agy: join(stateDir, 'workspace', 'profiles', 'a'),
    grok: join(stateDir, 'workspace', 'profiles', 'g'),
  } as const;
  for (const d of Object.values(cwds)) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'CLAUDE.md'), '# test\n');
  }
  const inProfileSecretDir = join(cwds['claude-code'], 'private-vault');
  mkdirSync(inProfileSecretDir, { recursive: true });
  writeFileSync(join(inProfileSecretDir, 'data.txt'), 'private-data');

  const privatePaths = ['~/vault.kdbx', '~/vault-link/**', inProfileSecretDir];
  const cfg = Config.parse({
    defaults: { private_paths: privatePaths },
    profiles: {
      c: { cwd: cwds['claude-code'], backend: 'claude-code' },
      x: { cwd: cwds.codex, backend: 'codex' },
      p: { cwd: cwds.pi, backend: 'pi' },
      a: { cwd: cwds.agy, backend: 'agy' },
      g: { cwd: cwds.grok, backend: 'grok' },
    },
    routes: [{ platform: 'telegram', chat: '1', profile: 'c' }],
  });

  // 1. All 5 backends receive both written symlink and realpath target rules in profileFloor.
  for (const [name, b] of [
    ['c', 'claude-code'],
    ['x', 'codex'],
    ['p', 'pi'],
    ['a', 'agy'],
    ['g', 'grok'],
  ] as const) {
    const floor = profileFloor(cfg, name, stateDir, home);
    const priv = privatePathRules(cfg, b, home);
    assert.ok(priv.every((r) => floor.includes(r)), `${b} missing privatePathRules`);
    for (const p of [vaultFile, linkVault, realVault]) {
      assert.ok(floor.includes(pathRule('Read', p, b, home)), `${b} missing Read(${p})`);
      assert.ok(floor.includes(pathRule('Edit', p, b, home)), `${b} missing Edit(${p})`);
      assert.ok(floor.includes(pathRule('Read', join(p, '**'), b, home)), `${b} missing Read(${p}/**)`);
    }
  }

  // 2. Linux sandboxDenyRead emits literal + symlink + resolved real target unconditionally; darwin returns [].
  const linuxDr = sandboxDenyRead(home, {}, 'linux', [], privatePaths);
  assert.ok(linuxDr.includes(vaultFile));
  assert.ok(linuxDr.includes(linkVault));
  assert.ok(linuxDr.includes(realVault));
  assert.ok(linuxDr.includes(inProfileSecretDir));
  assert.deepEqual(sandboxDenyRead(home, {}, 'darwin', [], privatePaths), []);

  // 3. Codex enforcer (`codexFilesystem`) enforces deny for literal, symlink, and real target; skips glob metachars cleanly.
  const codexFs = codexFilesystem(profileFloor(cfg, 'x', stateDir, home), [cwds.codex], home);
  assert.equal(codexFs.entries[vaultFile], 'deny');
  assert.equal(codexFs.entries[linkVault], 'deny');
  assert.equal(codexFs.entries[realVault], 'deny');
  assert.equal(codexFs.skipped.length, 0);
  const codexGlobs = codexFilesystem(['Read(~/k/*.pem)', 'Read(~/Backups [old])'], [], home);
  assert.equal(codexGlobs.skipped.length, 1);
  assert.equal(codexGlobs.entries[join(home, 'Backups [old]')], 'deny');

  // 4. Pi / Agy enforcer (`decide` + `sandboxProfile`) blocks reads/writes via both symlink and real target.
  const piPolicy: PiPolicy = {
    mode: 'bypassPermissions',
    cwd: cwds.pi,
    dirs: [],
    deny: profileFloor(cfg, 'p', stateDir, home),
    sandbox: true,
  };
  assert.equal(decide(piPolicy, 'read', { path: vaultFile }, home).action, 'block');
  assert.equal(decide(piPolicy, 'read', { path: join(linkVault, 'card.txt') }, home).action, 'block');
  assert.equal(decide(piPolicy, 'read', { path: join(realVault, 'card.txt') }, home).action, 'block');
  assert.equal(decide(piPolicy, 'edit', { path: join(realVault, 'card.txt') }, home).action, 'block');
  const sbpl = sandboxProfile(piPolicy.deny, home);
  assert.ok(sbpl.includes(vaultFile) && sbpl.includes(linkVault) && sbpl.includes(realVault), 'sandboxProfile missing private paths');

  // 5. Daemon API `hiddenFor` (`deps.files` / `deps.file`) hides and refuses private_paths inside profile cwd.
  const orch = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir });
  t.after(async () => { await orch.shutdown(); });
  const deps = apiDeps(orch, cfg, () => ({ pid: 1 }), stateDir);
  const listing = deps.files!('c', '') as Array<{ name: string }>;
  assert.ok(listing.some((e) => e.name === 'CLAUDE.md'));
  assert.ok(!listing.some((e) => e.name === 'private-vault'), 'hiddenFor must hide private_paths folder in profile listing');
  assert.throws(() => deps.file!('c', 'private-vault/data.txt'), /not shown|not allowed|cannot read|refus/i);

  // 6. Plan/compile + jobSandbox + floorWarnings + refreshFloor + launch guard.
  const cfg0 = Config.parse({
    profiles: { c: { cwd: cwds['claude-code'], backend: 'claude-code' } },
    routes: [{ platform: 'telegram', chat: '1', profile: 'c' }],
  });
  planProfile(cfg0, 'c', { home, stateDir, env: {}, platform: 'linux' }).apply();
  assert.deepEqual(launchCheck(cfg0, 'c', stateDir, home, {}), []);
  assert.deepEqual(floorWarnings(cfg0, stateDir, home), []);

  const warns = floorWarnings(cfg, stateDir, home);
  const cWarns = warns.filter((w) => w.startsWith('profiles.c:'));
  assert.equal(cWarns.length, 1);
  assert.match(cWarns[0]!, /^profiles\.c: .*deny rules missing/);

  const logs: string[] = [];
  const guard = makeLaunchGuard(cfg, stateDir, (l) => logs.push(l), home);
  const r = refreshFloor(cfg, 'c', stateDir, home);
  assert.ok(r.added.includes(pathRule('Read', vaultFile, 'claude-code', home)));
  assert.ok(r.added.includes(pathRule('Read', realVault, 'claude-code', home)));

  const settingsPath = join(cwds['claude-code'], '.claude', 'settings.json');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
    permissions?: { deny?: string[] };
    sandbox?: { filesystem?: { denyRead?: string[] } };
  };
  const rec = readRecord(cwds['claude-code']);
  const guardFile = readGuard(stateDir, 'c');

  if (process.platform === 'linux') {
    assert.ok(r.denyReadAdded?.includes(vaultFile));
    assert.ok(r.denyReadAdded?.includes(realVault));
    assert.ok(settings.sandbox?.filesystem?.denyRead?.includes(realVault));
    assert.ok(rec?.denyRead?.includes(realVault));
    assert.ok(guardFile?.denyRead?.includes(realVault));
  }
  assert.deepEqual(floorWarnings(cfg, stateDir, home).filter((w) => w.startsWith('profiles.c:')), []);
  assert.deepEqual(guard('c', true), []);

  // Compiled jobSandbox check (macOS SBPL directly on darwin, agentDenyRules -> sandboxProfile otherwise).
  const jobRules = agentDenyRules(cfg, 'c', stateDir, home);
  assert.ok(jobRules.includes(pathRule('Read', realVault, 'claude-code', home)));
  if (process.platform === 'darwin') {
    const jsb = jobSandbox(cfg, 'c', stateDir, home);
    assert.ok(jsb.includes(realVault) && jsb.includes(linkVault) && jsb.includes(vaultFile));
  }

  // Tampering check on Linux denyRead must refuse start without re-adding.
  if (process.platform === 'linux') {
    const dr = settings.sandbox?.filesystem?.denyRead ?? [];
    writeFileSync(
      settingsPath,
      JSON.stringify({ ...settings, sandbox: { ...settings.sandbox, filesystem: { denyRead: dr.filter((x) => x !== realVault) } } }, null, 2) + '\n',
    );
    assert.deepEqual(guard('c', true), [`sandbox denyRead ${realVault}`]);
  }

  // Removing private_paths in table drops Linux sandbox denyRead via planProfile (compile first on Linux platform so works identically on macOS).
  planProfile(cfg, 'c', { home, stateDir, env: {}, platform: 'linux' }).apply();
  const dropPlan = planProfile(cfg0, 'c', { home, stateDir, env: {}, platform: 'linux' });
  assert.ok(dropPlan.changes.some((ch) => ch.includes(`- sandbox denyRead ${linkVault}`)), dropPlan.changes.join('\n'));
  assert.ok(dropPlan.changes.some((ch) => ch.includes(`- sandbox denyRead ${realVault}`)), dropPlan.changes.join('\n'));
  dropPlan.apply();
  const afterDropSettings = JSON.parse(readFileSync(settingsPath, 'utf8')) as { sandbox?: { filesystem?: { denyRead?: string[] } } };
  assert.ok(!afterDropSettings.sandbox?.filesystem?.denyRead?.includes(linkVault));
  assert.ok(!afterDropSettings.sandbox?.filesystem?.denyRead?.includes(realVault));

  // Fails closed on bracketed $HOME, symlink target with brackets, nested >=2 levels in cwd, and add_dirs overlap.
  const bracketHome = join(dir, 'home [1]');
  const bracketState = join(bracketHome, '.angelia');
  const bracketCwd = join(dir, 'bracket-prof');
  mkdirSync(bracketHome, { recursive: true });
  mkdirSync(bracketCwd, { recursive: true });
  writeFileSync(join(bracketCwd, 'CLAUDE.md'), '# b\n');
  const bracketHomeCfg = Config.parse({
    defaults: { private_paths: ['~/vault'] },
    profiles: { c: { cwd: bracketCwd } },
    routes: [{ platform: 'telegram', chat: '1', profile: 'c' }],
  });
  assert.ok(planProfile(bracketHomeCfg, 'c', { home: bracketHome, stateDir: bracketState }).conflicts.some((m) => m.includes('glob characters') || m.includes('cannot be compiled')));
  assert.ok(floorWarnings(bracketHomeCfg, bracketState, bracketHome).some((m) => m.includes('cannot be compiled')));
  planProfile(Config.parse({ profiles: { c: { cwd: bracketCwd } }, routes: [{ platform: 'telegram', chat: '1', profile: 'c' }] }), 'c', { home: bracketHome, stateDir: bracketState }).apply();
  assert.ok(launchCheck(bracketHomeCfg, 'c', bracketState, bracketHome, {}).some((m) => m.includes('cannot be compiled')));

  const bracketVol = join(dir, 'vol [1]', 'vault');
  const volLink = join(home, 'vol-link');
  mkdirSync(bracketVol, { recursive: true });
  symlinkSync(bracketVol, volLink);
  const bracketTargetCfg = Config.parse({
    defaults: { private_paths: ['~/vol-link/**'] },
    profiles: { c: { cwd: cwds['claude-code'] } },
    routes: [{ platform: 'telegram', chat: '1', profile: 'c' }],
  });
  assert.ok(planProfile(bracketTargetCfg, 'c', { home, stateDir }).conflicts.some((m) => m.includes('glob characters')));
  assert.ok(floorWarnings(bracketTargetCfg, stateDir, home).some((m) => m.includes('vol-link')));
  assert.ok(launchCheck(bracketTargetCfg, 'c', stateDir, home, {}).some((m) => m.includes('glob characters')));

  const parenVol = join(dir, 'Backup (1)', 'vault');
  const parenLink = join(home, 'paren-link');
  mkdirSync(parenVol, { recursive: true });
  symlinkSync(parenVol, parenLink);
  const parenTargetCfg = Config.parse({
    defaults: { private_paths: ['~/paren-link/**'] },
    profiles: { c: { cwd: cwds['claude-code'] } },
    routes: [{ platform: 'telegram', chat: '1', profile: 'c' }],
  });
  assert.ok(planProfile(parenTargetCfg, 'c', { home, stateDir }).conflicts.some((m) => m.includes('cannot be compiled')));
  assert.ok(launchCheck(parenTargetCfg, 'c', stateDir, home, {}).some((m) => m.includes('cannot be compiled')));

  const nestedCfg = Config.parse({
    defaults: { private_paths: [`${join(cwds['claude-code'], 'data', 'nested-vault')}/**`] },
    profiles: { c: { cwd: cwds['claude-code'] } },
    routes: [{ platform: 'telegram', chat: '1', profile: 'c' }],
  });
  assert.ok(planProfile(nestedCfg, 'c', { home, stateDir }).conflicts.some((m) => m.includes('2 levels inside writable')));
  assert.ok(floorWarnings(nestedCfg, stateDir, home).some((m) => m.includes('2 levels inside writable')));
  assert.ok(launchCheck(nestedCfg, 'c', stateDir, home, {}).some((m) => m.includes('2 levels inside writable')));

  const addDirChild = join(dir, 'shared-dir', 'sub');
  mkdirSync(addDirChild, { recursive: true });
  const overlapCfg = Config.parse({
    defaults: { private_paths: [`${join(dir, 'shared-dir')}/**`] },
    profiles: { c: { cwd: cwds['claude-code'], add_dirs: [addDirChild] } },
    routes: [{ platform: 'telegram', chat: '1', profile: 'c' }],
  });
  assert.ok(planProfile(overlapCfg, 'c', { home, stateDir }).conflicts.some((m) => m.includes('encloses or equals writable folder')));
  assert.ok(launchCheck(overlapCfg, 'c', stateDir, home, {}).some((m) => m.includes('encloses or equals writable folder')));

  if (process.platform === 'darwin') {
    const sbWork = join(dir, 'sb-work');
    mkdirSync(sbWork, { recursive: true });
    const sbProfile = sandboxProfile(profileFloor(cfg, 'p', stateDir, home), home, { writable: [sbWork] });
    const privPath = join(realVault, 'card.txt');
    const resCat = await execFileAsync('/usr/bin/sandbox-exec', ['-p', sbProfile, '/bin/sh', '-c', `cat ${JSON.stringify(privPath)}`], { cwd: sbWork }).then(
      () => ({ ok: true }),
      (e: { code?: unknown }) => ({ ok: false, code: e.code }),
    );
    assert.equal(resCat.ok, false, 'macOS sandbox-exec must block cat on private_paths');
    const resLn = await execFileAsync('/usr/bin/sandbox-exec', ['-p', sbProfile, '/bin/sh', '-c', `ln ${JSON.stringify(privPath)} ./hard-leak`], { cwd: sbWork }).then(
      () => ({ ok: true }),
      (e: { code?: unknown }) => ({ ok: false, code: e.code }),
    );
    assert.equal(resLn.ok, false, 'macOS sandbox-exec must block hard-linking private_paths');
    assert.equal(existsSync(join(sbWork, 'hard-leak')), false);
  }
});

test('defaults.private_paths: media.ts deniedChecker, resolveMedia, assertOrigin, symlinks, dangling symlinks, and hard links', (t) => {
  const dir = tmp('angelia-priv-media-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const home = join(dir, 'home');
  const pubDir = join(home, 'public');
  const secretsReal = join(dir, 'real-vault');
  const secretsLink = join(home, 'vault');
  mkdirSync(pubDir, { recursive: true });
  mkdirSync(secretsReal, { recursive: true });
  symlinkSync(secretsReal, secretsLink);

  const vaultFile = join(home, 'db.kdbx');
  const secretCard = join(secretsLink, 'card.png');
  const secretViaReal = join(secretsReal, 'real-card.png');
  const pubFile = join(pubDir, 'ok.png');
  for (const f of [vaultFile, secretCard, secretViaReal, pubFile]) {
    writeFileSync(f, 'content-1234');
  }

  const symToSecret = join(pubDir, 'alias.png');
  symlinkSync(secretCard, symToSecret);

  const danglingInVault = join(pubDir, 'dangling-vault.png');
  symlinkSync(join(secretsLink, 'not-created-yet.png'), danglingInVault);

  const hardLink = join(pubDir, 'hard.kdbx');
  linkSync(vaultFile, hardLink);

  const privatePaths = ['~/db.kdbx', '~/vault/**'];
  const checker = deniedChecker(home, undefined, privatePaths);

  assert.equal(checker(vaultFile), true);
  assert.equal(checker(secretCard), true);
  assert.equal(checker(secretViaReal), true, 'file inside symlink target real path is denied');
  assert.equal(checker(pubFile), false);

  assert.equal(resolveMedia({ path: pubFile }, 'whatsapp', { home, privatePaths }).bytes, 12);

  for (const p of [vaultFile, secretCard, secretViaReal, symToSecret, hardLink]) {
    assert.throws(() => resolveMedia({ path: p }, 'whatsapp', { home, privatePaths }), /refusing to send/);
    assert.throws(() => assertOrigin(p, { home, privatePaths }), /refusing to send/);
  }
  // Dangling symlink through symlinked vault dir still resolves to realVault target.
  assert.throws(() => assertOrigin(danglingInVault, { home, privatePaths }), /refusing to send/);

  // Fibonacci symlink DAG bomb must fail closed in linear time (< 1s) without stalling the event loop.
  const dagDir = join(dir, 'dag');
  mkdirSync(dagDir, { recursive: true });
  symlinkSync('.', join(dagDir, 't0'));
  symlinkSync('.', join(dagDir, 't1'));
  for (let k = 2; k <= 44; k++) symlinkSync(`t${k - 2}/t${k - 1}`, join(dagDir, `t${k}`));
  const t0Ms = Date.now();
  assert.throws(() => assertOrigin(join(dagDir, 't44', 'missing'), { home, privatePaths }), /refusing to send|symlink/);
  assert.ok(Date.now() - t0Ms < 1000, 'symlink DAG resolution took too long');

  assertOrigin(pubFile, { home, privatePaths });
});

test('angelia call CLI seam, live plugin routes, denied STATE_PRIVATE, security refusals, and PluginApi version/features', async (t) => {
  const dir = tmp('angelia-call-seam-');
  const lockedDir = join(dir, 'iso');
  const lockedCompiled = join(lockedDir, 'compiled');
  const lockedPlugins = join(lockedDir, 'plugins');
  const lockedPins = join(lockedDir, 'pins');
  t.after(() => {
    for (const p of [lockedCompiled, lockedPlugins]) {
      try { chmodSync(p, 0o700); } catch { /* ignore */ }
    }
    for (const p of [join(lockedDir, 'api.token'), join(lockedDir, 'routing.yaml'), join(lockedDir, 'accepted.json'), lockedPins]) {
      try { chmodSync(p, 0o600); } catch { /* ignore */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const prof = join(dir, 'prof');
  const plgDir = join(dir, 'plugins', 'sec');
  const emptyStateDir = join(dir, 'empty-state');
  mkdirSync(prof, { recursive: true });
  mkdirSync(plgDir, { recursive: true });
  mkdirSync(emptyStateDir, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# sec\n');

  const chatKey = 'telegram:42';
  const otherKey = 'telegram:99';
  const table = join(dir, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  a: { cwd: ${JSON.stringify(prof)} }`,
      'routes:',
      `  - { platform: telegram, chat: "42", profile: a }`,
      `  - { platform: telegram, chat: "99", profile: a }`,
      'telegram: {}',
      'plugins:',
      '  sec: true',
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(plgDir, 'package.json'),
    JSON.stringify({ name: 'sec', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }),
  );
  writeFileSync(
    join(plgDir, 'index.mjs'),
    [
      "import { definePlugin, PLUGIN_API_VERSION } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: PLUGIN_API_VERSION,',
      '  register(api) {',
      "    api.registerApiRoute({ method: 'GET', path: '/sec/info', summary: 'Info', token: 'owner', handler() { return { angeliaVersion: api.angeliaVersion, features: api.features, frozen: Object.isFrozen(api.features), supportsPrivatePaths: Array.isArray(api.features) && api.features.includes('private-paths'), supportsCliCall: Array.isArray(api.features) && api.features.includes('cli-call') }; } });",
      "    api.registerApiRoute({ method: 'GET', path: '/sec/item', summary: 'Get item', token: 'chat', handler(ctx) { return { method: 'GET', who: ctx.who, q: ctx.query.get('name') }; } });",
      "    api.registerApiRoute({ method: 'POST', path: '/sec/item', summary: 'Create item', token: 'chat', handler(ctx) { return { method: 'POST', who: ctx.who, body: ctx.body }; } });",
      "    api.registerApiRoute({ method: 'PUT', path: '/sec/item', summary: 'Update item', token: 'chat', handler(ctx) { return { method: 'PUT', who: ctx.who, body: ctx.body }; } });",
      "    api.registerApiRoute({ method: 'DELETE', path: '/sec/item', summary: 'Delete item', token: 'chat', handler(ctx) { return { method: 'DELETE', who: ctx.who, qKey: ctx.query.get('key'), body: ctx.body }; } });",
      "    api.registerApiRoute({ method: 'POST', path: '/sec/any', summary: 'Any caller', token: 'any', handler(ctx) { return { method: 'POST', who: ctx.who, body: ctx.body }; } });",
      "    api.registerApiRoute({ method: 'GET', path: '/sec/fail', summary: 'Fail', token: 'owner', handler() { return { status: 400, body: { error: 'bad item name' } }; } });",
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'daemon', stateDir: dir, configPath: table });
  const orch = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: dir, plugins: reg });
  const ownerTok = loadOrMintToken(join(dir, 'api.token'));
  const api = new ApiServer(apiDeps(orch, cfg, () => ({ pid: 1 }), dir), ownerTok, reg);
  const sock = join(dir, API_SOCKET);
  await claimSocket(sock);
  await api.listen(sock);
  t.after(async () => { await api.close(); await orch.shutdown(); });

  const pkgVersion = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;
  assert.deepEqual(CORE_FEATURES, ['private-paths', 'cli-call']);
  assert.equal(Object.isFrozen(CORE_FEATURES), true);

  // Verify PluginApi version & frozen features.
  const ownerEnv: NodeJS.ProcessEnv = { ANGELIA_STATE_DIR: dir };
  const infoRes = await apiRequest({ method: 'GET', path: '/sec/info', socket: sock, env: ownerEnv });
  const infoBody = infoRes.json as { angeliaVersion: string; features: string[]; frozen: boolean; supportsPrivatePaths: boolean; supportsCliCall: boolean };
  assert.equal(infoBody.angeliaVersion, pkgVersion);
  assert.deepEqual(infoBody.features, ['private-paths', 'cli-call']);
  assert.equal(infoBody.frozen, true);
  assert.equal(infoBody.supportsPrivatePaths, true);
  assert.equal(infoBody.supportsCliCall, true);

  // Verify sandboxed chat calls using ANGELIA_API_TOKEN + ANGELIA_SESSION_KEY.
  const chatTok = sessionToken(ownerTok, chatKey);
  const sandboxEnv: NodeJS.ProcessEnv = {
    ANGELIA_STATE_DIR: emptyStateDir,
    ANGELIA_API_TOKEN: chatTok,
    ANGELIA_SESSION_KEY: chatKey,
  };

  assert.deepEqual((await apiRequest({ method: 'GET', path: '/sec/item?name=stripe', socket: sock, env: sandboxEnv })).json, {
    method: 'GET',
    who: { kind: 'chat', key: chatKey },
    q: 'stripe',
  });
  assert.deepEqual((await apiRequest({ method: 'POST', path: '/sec/item', data: { name: 'stripe' }, socket: sock, env: sandboxEnv })).json, {
    method: 'POST',
    who: { kind: 'chat', key: chatKey },
    body: { name: 'stripe', key: chatKey },
  });
  assert.deepEqual((await apiRequest({ method: 'PUT', path: '/sec/item', data: { val: 2 }, socket: sock, env: sandboxEnv })).json, {
    method: 'PUT',
    who: { kind: 'chat', key: chatKey },
    body: { val: 2, key: chatKey },
  });
  assert.deepEqual((await apiRequest({ method: 'DELETE', path: '/sec/item', socket: sock, env: sandboxEnv })).json, {
    method: 'DELETE',
    who: { kind: 'chat', key: chatKey },
    qKey: chatKey,
    body: {},
  });
  assert.deepEqual((await apiRequest({ method: 'DELETE', path: '/sec/item', data: { name: 'stripe' }, socket: sock, env: sandboxEnv })).json, {
    method: 'DELETE',
    who: { kind: 'chat', key: chatKey },
    qKey: null,
    body: { name: 'stripe', key: chatKey },
  });

  // Forged --key & daemon 4xx error propagation.
  await assert.rejects(() => apiRequest({ method: 'GET', path: '/sec/item', key: otherKey, socket: sock, env: sandboxEnv }), /bad token/);
  await assert.rejects(() => apiRequest({ method: 'GET', path: '/sec/fail', socket: sock, env: ownerEnv }), /bad item name/);

  // Server rejects non-string body.key and mismatched body/query key.
  const nonStrKey = await rawSocketHttp(
    sock,
    'POST',
    '/sec/item',
    { authorization: `Bearer ${chatTok}`, 'content-type': 'application/json' },
    JSON.stringify({ key: [chatKey] }),
  );
  assert.equal(nonStrKey.status, 400);
  const mismatchKey = await rawSocketHttp(
    sock,
    'POST',
    `/sec/item?key=${encodeURIComponent(otherKey)}`,
    { authorization: `Bearer ${chatTok}`, 'content-type': 'application/json' },
    JSON.stringify({ key: chatKey }),
  );
  assert.equal(mismatchKey.status, 400);
  const dupKeyQuery = await rawSocketHttp(
    sock,
    'GET',
    `/sec/item?key=${encodeURIComponent(chatKey)}&key=${encodeURIComponent(otherKey)}`,
    { authorization: `Bearer ${chatTok}` },
  );
  assert.equal(dupKeyQuery.status, 400);

  // callApi with injectable writer + @file + --key + --raw (never patches process.stdout.write).
  const payloadFile = join(dir, 'payload.json');
  writeFileSync(payloadFile, JSON.stringify({ scope: 'user' }));
  const captured: string[] = [];
  await callApi(['post', '/sec/any', '--data', `@${payloadFile}`, '--key', otherKey, '--raw'], sock, ownerEnv, (chunk) => captured.push(chunk));
  const cliOut = JSON.parse(captured.join('')) as { method: string; who: { kind: string }; body: Record<string, unknown> };
  assert.equal(cliOut.method, 'POST');
  assert.deepEqual(cliOut.who, { kind: 'owner' });
  assert.deepEqual(cliOut.body, { scope: 'user', key: otherKey });

  // Security refusals & Red-Team hardenings.
  for (const badPath of [
    'http://evil.example/send',
    '//evil/send',
    '/sec/item#frag',
    '/sec/item\r\nHost: evil',
    '/sec/item\tbad',
    '/sec\\item',
    '/sec/item?token=abc',
    '/sec/item?TOKEN=abc',
    'sec/item',
  ]) {
    await assert.rejects(() => apiRequest({ method: 'GET', path: badPath, socket: sock, env: ownerEnv }), /invalid api path|token cannot/);
  }
  await assert.rejects(() => apiRequest({ method: 'GET', path: '/sec/item', data: { a: 1 }, socket: sock, env: ownerEnv }), /--data is not allowed with GET/);
  await assert.rejects(() => apiRequest({ method: 'POST', path: '/sec/item', data: { token: 'leak' }, socket: sock, env: ownerEnv }), /token cannot be set/);
  await assert.rejects(
    () => apiRequest({ method: 'POST', path: '/sec/item', data: JSON.parse('{"__proto__":1}') as Record<string, unknown>, socket: sock, env: ownerEnv }),
    /reserved key __proto__/,
  );
  await assert.rejects(
    () => apiRequest({ method: 'POST', path: '/sec/item', data: { key: otherKey }, socket: sock, env: sandboxEnv }),
    /must not override "key"/,
  );
  await assert.rejects(() => apiRequest({ method: 'GET', path: '/sec/item', socket: sock, env: { ANGELIA_API_TOKEN: chatTok } }), /without ANGELIA_SESSION_KEY/);
  await assert.rejects(
    () => apiRequest({ method: 'GET', path: '/sec/item', socket: sock, env: { ANGELIA_STATE_DIR: dir, ANGELIA_SESSION_KEY: chatKey } }),
    /without ANGELIA_API_TOKEN/,
  );
  await assert.rejects(
    () => apiRequest({ method: 'GET', path: '/sec/item', socket: sock, env: { ANGELIA_STATE_DIR: dir, ANGELIA_API_TOKEN: '', ANGELIA_SESSION_KEY: chatKey } }),
    /ANGELIA_API_TOKEN is empty/,
  );
  await assert.rejects(() => callApi(['GET', '/sec/item', '--bogus'], sock, ownerEnv), /unknown option/);
  await assert.rejects(() => callApi(['PATCH', '/sec/item'], sock, ownerEnv), /unsupported method/);
  await assert.rejects(() => callApi(['POST', '/sec/item', '--data', '[1,2]'], sock, ownerEnv), /JSON object/);

  // Malformed JSON via @file must NOT echo secret contents in parse error.
  const badJsonFile = join(dir, 'secret-not-json.txt');
  writeFileSync(badJsonFile, 'SUPER_SECRET_TOKEN_VALUE_999');
  await assert.rejects(
    () => callApi(['POST', '/sec/item', '--data', `@${badJsonFile}`], sock, ownerEnv),
    (e: Error) => {
      assert.match(e.message, /invalid JSON for --data/);
      assert.ok(!e.message.includes('SUPER_SECRET'), 'error leaked file prefix');
      return true;
    },
  );

  // Oversized @file and unreadable @file fail safely without leaking existence/errno or content.
  const hugeFile = join(dir, 'huge.json');
  writeFileSync(hugeFile, JSON.stringify({ big: 'x'.repeat(BODY_MAX + 64) }));
  await assert.rejects(() => callApi(['POST', '/sec/item', '--data', `@${hugeFile}`], sock, ownerEnv), /exceeds/);
  await assert.rejects(
    () => callApi(['POST', '/sec/item', '--data', `@${join(dir, 'no-such-secret.json')}`], sock, ownerEnv),
    (e: Error) => {
      assert.equal(e.message, 'cannot read --data file');
      return true;
    },
  );

  // Real denied STATE_PRIVATE: populate api.token, routing.yaml, accepted.json, pins, compiled/, and plugins/ with mode 000 alongside api.sock.
  mkdirSync(lockedCompiled, { recursive: true });
  mkdirSync(lockedPlugins, { recursive: true });
  writeFileSync(join(lockedDir, 'api.token'), 'must-never-be-read');
  writeFileSync(join(lockedDir, 'routing.yaml'), 'profiles: {}\nroutes: []\n');
  writeFileSync(join(lockedDir, 'accepted.json'), '{}');
  writeFileSync(lockedPins, '{}');
  for (const p of [join(lockedDir, 'api.token'), join(lockedDir, 'routing.yaml'), join(lockedDir, 'accepted.json'), lockedPins, lockedCompiled, lockedPlugins]) {
    chmodSync(p, 0o000);
  }
  if (process.getuid?.() !== 0) {
    assert.throws(() => readFileSync(join(lockedDir, 'api.token')), /EACCES|permission denied/i);
  }
  symlinkSync(sock, join(lockedDir, API_SOCKET));

  const { stdout: cliStdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', join(repoRoot, 'src', 'cli', 'cli.ts'), 'call', 'POST', '/sec/item', '--data', '{"from":"subproc"}'],
    {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        HOME: lockedDir,
        ANGELIA_STATE_DIR: lockedDir,
        ANGELIA_API_TOKEN: chatTok,
        ANGELIA_SESSION_KEY: chatKey,
      },
      encoding: 'utf8',
    },
  );
  assert.deepEqual(JSON.parse(cliStdout), {
    method: 'POST',
    who: { kind: 'chat', key: chatKey },
    body: { from: 'subproc', key: chatKey },
  });

  // Verify COMMANDS.call metadata is complete for cli-args validation.
  assert.deepEqual(COMMANDS.call?.flags, { '--data': true, '--key': true, '--raw': false });
  assert.ok(z.object({ angeliaVersion: z.string(), features: z.array(z.string()) }).parse(infoBody));
});
