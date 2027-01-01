import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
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
  privatePathLayoutProblems,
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
import { assertOrigin, deniedChecker, openChecked, prepareSendStaging, resolveMedia, snapshotMedia } from '../src/core/deliver/media.js';
import { STATE_PRIVATE } from '../src/instance/instance.js';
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

  const valid = ['~/pdir', '~/pdir/**', '/srv/private-data', '/srv/pdir/**', '~/.private.db'];
  const parsed = baseConfig({ defaults: { private_paths: valid } });
  assert.deepEqual(parsed.defaults.private_paths, valid);

  for (const bad of [
    '',
    '   ',
    'pdir/data.db',
    '~/pdir/../etc',
    '~/pdir/./db',
    '/etc/../shadow',
    '~/pdir//db',
    '/',
    '~/',
    '~',
    '/*',
    '/**',
    '~/*',
    '~/**',
    '~/pdir/*.db',
    '~/v/db?.db',
    '~/k/[a]',
    '~/k/{a,b}',
    '~/Backups [old]/**',
    '~/pdir/**/**',
    '~/pdir\\item',
    '~/pdir/(evil)',
    '~/pdir\u00a0x',
    '~/pdir\u202fx',
    '~/pdir\u202ex',
    '~/pdir\u200bx',
    '~/pdir/\x00db',
    '~/pdir/\ndb',
    '~/pdir/\x1bdb',
  ]) {
    assert.throws(
      () => baseConfig({ defaults: { private_paths: [bad] } }),
      /private_paths|empty/,
      `expected invalid private_paths entry to be rejected: ${JSON.stringify(bad)}`,
    );
  }

  const tooMany = Array.from({ length: 65 }, (_, i) => `/srv/demo/${i}`);
  assert.throws(() => baseConfig({ defaults: { private_paths: tooMany } }), /at most 64/);

  const added = baseConfig({ defaults: { private_paths: ['~/pdir/**'] } });
  const diffAdd = tableChanges(empty, added);
  assert.ok(diffAdd.some((l) => l.includes('defaults.private_paths') && l.includes('~/pdir/**')), diffAdd.join('\n'));

  const changed = baseConfig({ defaults: { private_paths: ['~/pdir/**', '~/.private.db'] } });
  const diffEdit = tableChanges(added, changed);
  assert.ok(diffEdit.some((l) => l.includes('defaults.private_paths') && l.includes('~/.private.db')), diffEdit.join('\n'));
});

test('defaults.private_paths: symlink realpath + enforcement across Claude, Codex, Pi, Agy, Grok, jobSandbox, hiddenFor & refreshFloor', async (t) => {
  const dir = tmp('angelia-priv-compile-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const home = join(dir, 'home');
  const stateDir = join(home, '.angelia');
  mkdirSync(home, { recursive: true });

  const realPrivate = join(dir, 'mnt-ext', 'pdir');
  const linkPrivate = join(home, 'private-link');
  mkdirSync(realPrivate, { recursive: true });
  writeFileSync(join(realPrivate, 'item.txt'), 'private-text');
  symlinkSync(realPrivate, linkPrivate);

  const privateFile = join(home, 'private.db');
  writeFileSync(privateFile, 'private-bytes');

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
  const inProfilePrivateDir = join(cwds['claude-code'], 'private-folder');
  mkdirSync(inProfilePrivateDir, { recursive: true });
  writeFileSync(join(inProfilePrivateDir, 'data.txt'), 'private-data');

  const privatePaths = ['~/private.db', '~/private-link/**', inProfilePrivateDir];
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
    for (const p of [privateFile, linkPrivate, realPrivate]) {
      assert.ok(floor.includes(pathRule('Read', p, b, home)), `${b} missing Read(${p})`);
      assert.ok(floor.includes(pathRule('Edit', p, b, home)), `${b} missing Edit(${p})`);
      assert.ok(floor.includes(pathRule('Read', join(p, '**'), b, home)), `${b} missing Read(${p}/**)`);
    }
  }

  // 2. Linux sandboxDenyRead emits literal + symlink + resolved real target unconditionally; darwin returns [].
  const linuxDr = sandboxDenyRead(home, {}, 'linux', [], privatePaths);
  assert.ok(linuxDr.includes(privateFile));
  assert.ok(linuxDr.includes(linkPrivate));
  assert.ok(linuxDr.includes(realPrivate));
  assert.ok(linuxDr.includes(inProfilePrivateDir));
  assert.deepEqual(sandboxDenyRead(home, {}, 'darwin', [], privatePaths), []);

  // 3. Codex enforcer (`codexFilesystem`) enforces deny for literal, symlink, and real target; skips glob metachars cleanly.
  const codexFs = codexFilesystem(profileFloor(cfg, 'x', stateDir, home), [cwds.codex], home);
  assert.equal(codexFs.entries[privateFile], 'deny');
  assert.equal(codexFs.entries[linkPrivate], 'deny');
  assert.equal(codexFs.entries[realPrivate], 'deny');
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
  assert.equal(decide(piPolicy, 'read', { path: privateFile }, home).action, 'block');
  assert.equal(decide(piPolicy, 'read', { path: join(linkPrivate, 'item.txt') }, home).action, 'block');
  assert.equal(decide(piPolicy, 'read', { path: join(realPrivate, 'item.txt') }, home).action, 'block');
  assert.equal(decide(piPolicy, 'edit', { path: join(realPrivate, 'item.txt') }, home).action, 'block');
  const sbpl = sandboxProfile(piPolicy.deny, home);
  assert.ok(sbpl.includes(privateFile) && sbpl.includes(linkPrivate) && sbpl.includes(realPrivate), 'sandboxProfile missing private paths');

  // 5. Daemon API `hiddenFor` (`deps.files` / `deps.file`) hides and refuses private_paths inside profile cwd.
  const orch = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir });
  t.after(async () => { await orch.shutdown(); });
  const deps = apiDeps(orch, cfg, () => ({ pid: 1 }), stateDir);
  const listing = deps.files!('c', '') as Array<{ name: string }>;
  assert.ok(listing.some((e) => e.name === 'CLAUDE.md'));
  assert.ok(!listing.some((e) => e.name === 'private-folder'), 'hiddenFor must hide private_paths folder in profile listing');
  assert.throws(() => deps.file!('c', 'private-folder/data.txt'), /not shown|not allowed|cannot read|refus/i);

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
  assert.ok(r.added.includes(pathRule('Read', privateFile, 'claude-code', home)));
  assert.ok(r.added.includes(pathRule('Read', realPrivate, 'claude-code', home)));

  const settingsPath = join(cwds['claude-code'], '.claude', 'settings.json');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
    permissions?: { deny?: string[] };
    sandbox?: { filesystem?: { denyRead?: string[] } };
  };
  const rec = readRecord(cwds['claude-code']);
  const guardFile = readGuard(stateDir, 'c');

  if (process.platform === 'linux') {
    assert.ok(r.denyReadAdded?.includes(privateFile));
    assert.ok(r.denyReadAdded?.includes(realPrivate));
    assert.ok(settings.sandbox?.filesystem?.denyRead?.includes(realPrivate));
    assert.ok(rec?.denyRead?.includes(realPrivate));
    assert.ok(guardFile?.denyRead?.includes(realPrivate));
  }
  assert.deepEqual(floorWarnings(cfg, stateDir, home).filter((w) => w.startsWith('profiles.c:')), []);
  assert.deepEqual(guard('c', true), []);

  // Compiled jobSandbox check (macOS SBPL directly on darwin, agentDenyRules -> sandboxProfile otherwise).
  const jobRules = agentDenyRules(cfg, 'c', stateDir, home);
  assert.ok(jobRules.includes(pathRule('Read', realPrivate, 'claude-code', home)));
  if (process.platform === 'darwin') {
    const jsb = jobSandbox(cfg, 'c', stateDir, home);
    assert.ok(jsb.includes(realPrivate) && jsb.includes(linkPrivate) && jsb.includes(privateFile));
  }

  // Tampering check on Linux denyRead must refuse start without re-adding.
  if (process.platform === 'linux') {
    const dr = settings.sandbox?.filesystem?.denyRead ?? [];
    writeFileSync(
      settingsPath,
      JSON.stringify({ ...settings, sandbox: { ...settings.sandbox, filesystem: { denyRead: dr.filter((x) => x !== realPrivate) } } }, null, 2) + '\n',
    );
    assert.deepEqual(guard('c', true), [`sandbox denyRead ${realPrivate}`]);
  }

  // Removing private_paths in table drops Linux sandbox denyRead via planProfile (compile first on Linux platform so works identically on macOS).
  planProfile(cfg, 'c', { home, stateDir, env: {}, platform: 'linux' }).apply();
  const dropPlan = planProfile(cfg0, 'c', { home, stateDir, env: {}, platform: 'linux' });
  assert.ok(dropPlan.changes.some((ch) => ch.includes(`- sandbox denyRead ${linkPrivate}`)), dropPlan.changes.join('\n'));
  assert.ok(dropPlan.changes.some((ch) => ch.includes(`- sandbox denyRead ${realPrivate}`)), dropPlan.changes.join('\n'));
  dropPlan.apply();
  const afterDropSettings = JSON.parse(readFileSync(settingsPath, 'utf8')) as { sandbox?: { filesystem?: { denyRead?: string[] } } };
  assert.ok(!afterDropSettings.sandbox?.filesystem?.denyRead?.includes(linkPrivate));
  assert.ok(!afterDropSettings.sandbox?.filesystem?.denyRead?.includes(realPrivate));

  // Fails closed on bracketed $HOME, symlink target with brackets, nested >=2 levels in cwd, and add_dirs overlap.
  const bracketHome = join(dir, 'home [1]');
  const bracketState = join(bracketHome, '.angelia');
  const bracketCwd = join(dir, 'bracket-prof');
  mkdirSync(bracketHome, { recursive: true });
  mkdirSync(bracketCwd, { recursive: true });
  writeFileSync(join(bracketCwd, 'CLAUDE.md'), '# b\n');
  const bracketHomeCfg = Config.parse({
    defaults: { private_paths: ['~/pdir'] },
    profiles: { c: { cwd: bracketCwd } },
    routes: [{ platform: 'telegram', chat: '1', profile: 'c' }],
  });
  assert.ok(planProfile(bracketHomeCfg, 'c', { home: bracketHome, stateDir: bracketState }).conflicts.some((m) => m.includes('glob characters') || m.includes('cannot be compiled')));
  assert.ok(floorWarnings(bracketHomeCfg, bracketState, bracketHome).some((m) => m.includes('cannot be compiled')));
  planProfile(Config.parse({ profiles: { c: { cwd: bracketCwd } }, routes: [{ platform: 'telegram', chat: '1', profile: 'c' }] }), 'c', { home: bracketHome, stateDir: bracketState }).apply();
  assert.ok(launchCheck(bracketHomeCfg, 'c', bracketState, bracketHome, {}).some((m) => m.includes('cannot be compiled')));

  const bracketVol = join(dir, 'vol [1]', 'pdir');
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

  const parenVol = join(dir, 'Backup (1)', 'pdir');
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
    defaults: { private_paths: [`${join(cwds['claude-code'], 'data', 'nested-private')}/**`] },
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
    const privPath = join(realPrivate, 'item.txt');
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
  const privReal = join(dir, 'real-pdir');
  const privLink = join(home, 'pdir');
  mkdirSync(pubDir, { recursive: true });
  mkdirSync(privReal, { recursive: true });
  symlinkSync(privReal, privLink);

  const privateFile = join(home, 'data.db');
  const privItem = join(privLink, 'item.png');
  const privViaReal = join(privReal, 'real-item.png');
  const pubFile = join(pubDir, 'ok.png');
  for (const f of [privateFile, privItem, privViaReal, pubFile]) {
    writeFileSync(f, 'content-1234');
  }

  const symToPrivate = join(pubDir, 'alias.png');
  symlinkSync(privItem, symToPrivate);

  const danglingInPrivate = join(pubDir, 'dangling-pdir.png');
  symlinkSync(join(privLink, 'not-created-yet.png'), danglingInPrivate);

  const hardLink = join(pubDir, 'hard.png');
  linkSync(privateFile, hardLink);

  const privatePaths = ['~/data.db', '~/pdir/**'];
  const checker = deniedChecker(home, undefined, privatePaths);

  assert.equal(checker(privateFile), true);
  assert.equal(checker(privItem), true);
  assert.equal(checker(privViaReal), true, 'file inside symlink target real path is denied');
  assert.equal(checker(pubFile), false);

  assert.equal(resolveMedia({ path: pubFile }, 'whatsapp', { home, privatePaths }).bytes, 12);

  for (const p of [privateFile, privItem, privViaReal, symToPrivate, hardLink]) {
    assert.throws(() => resolveMedia({ path: p }, 'whatsapp', { home, privatePaths }), /refusing to send/);
    assert.throws(() => assertOrigin(p, { home, privatePaths }), /refusing to send/);
  }
  // Dangling symlink through symlinked pdir dir still resolves to realPrivate target.
  assert.throws(() => assertOrigin(danglingInPrivate, { home, privatePaths }), /refusing to send/);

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

test('defaults.private_paths: an entry that cannot be inspected stays denied without blocking other sends, and the layout check sees every writable folder', (t) => {
  const dir = tmp('angelia-priv-roots-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const pubDir = join(home, 'public');
  mkdirSync(pubDir, { recursive: true });
  const pubFile = join(pubDir, 'ok.png');
  writeFileSync(pubFile, 'content-1234');

  // A symlink loop as a private entry: it stays denied, and every other path is still checked.
  symlinkSync('loop-b', join(home, 'loop-a'));
  symlinkSync('loop-a', join(home, 'loop-b'));
  const privatePaths = ['~/loop-a/**', '~/data.db'];
  const checker = deniedChecker(home, undefined, privatePaths);
  assert.equal(checker(pubFile), false);
  assert.equal(checker(join(home, 'loop-a', 'x.png')), true);
  assert.equal(resolveMedia({ path: pubFile }, 'whatsapp', { home, privatePaths }).bytes, 12);
  assertOrigin(pubFile, { home, privatePaths });

  const stateDir = join(home, '.angelia');
  const cwd = join(stateDir, 'workspace', 'profiles', 'c');
  mkdirSync(cwd, { recursive: true });
  const routes = [{ platform: 'telegram', chat: '1', profile: 'c' }];

  // The co-working folder is writable for a profile that is not isolated.
  const common = join(stateDir, 'workspace', '_common');
  const inCommon = { private_paths: [`${join(common, 'reports', 'archive')}/**`] };
  const commonCfg = Config.parse({ defaults: inCommon, profiles: { c: { cwd } }, routes });
  assert.ok(privatePathLayoutProblems(commonCfg, 'c', home, stateDir).some((m) => m.includes('2 levels inside writable') && m.includes('_common')));
  const isolatedCfg = Config.parse({ defaults: inCommon, profiles: { c: { cwd, isolated: true } }, routes });
  assert.deepEqual(privatePathLayoutProblems(isolatedCfg, 'c', home, stateDir), []);

  // A directory capability is writable too: nesting inside it and enclosing it are both refused.
  const docs = join(dir, 'docs');
  mkdirSync(join(docs, 'a', 'b'), { recursive: true });
  const capabilities = { docs: { kind: 'directory', path: docs } };
  const nestedCap = Config.parse({ defaults: { private_paths: [`${join(docs, 'a', 'b')}/**`] }, capabilities, profiles: { c: { cwd, capabilities: ['docs'] } }, routes });
  assert.ok(privatePathLayoutProblems(nestedCap, 'c', home, stateDir).some((m) => m.includes('2 levels inside writable') && m.includes(docs)));
  const enclosingCap = Config.parse({ defaults: { private_paths: [`${docs}/**`] }, capabilities, profiles: { c: { cwd, capabilities: ['docs'] } }, routes });
  assert.ok(privatePathLayoutProblems(enclosingCap, 'c', home, stateDir).some((m) => m.includes('encloses or equals writable folder') && m.includes(docs)));

  // An entry whose real target is the root folder is refused, not silently dropped.
  symlinkSync('/', join(home, 'root-link'));
  const rootCfg = Config.parse({ defaults: { private_paths: ['~/root-link/**'] }, profiles: { c: { cwd } }, routes });
  assert.ok(privatePathLayoutProblems(rootCfg, 'c', home, stateDir).some((m) => m.includes('resolves to /')));

  // A profile that may write everywhere encloses every private path: `/` is a writable folder too.
  const everywhere = Config.parse({ defaults: { private_paths: ['~/data.db'] }, profiles: { c: { cwd, add_dirs: ['/'] } }, routes });
  assert.ok(privatePathLayoutProblems(everywhere, 'c', home, stateDir).some((m) => m.includes('inside writable folder / ')));

  // Write grants in Claude Code's settings files are writable folders too: the sandbox's allowWrite,
  // an Edit allow rule, and the user's own additionalDirectories.
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  const localSettings = join(cwd, '.claude', 'settings.local.json');
  const userSettings = join(home, '.claude', 'settings.json');
  writeFileSync(localSettings, JSON.stringify({ sandbox: { filesystem: { allowWrite: ['~/projects'] } }, permissions: { allow: ['Edit(~/work/**)'] } }));
  writeFileSync(userSettings, JSON.stringify({ permissions: { additionalDirectories: [join(dir, 'shared')] } }));
  const grantProblems = privatePathLayoutProblems(Config.parse({
    defaults: { private_paths: ['~/projects/infra/data/**', '~/work/a/b', `${join(dir, 'shared', 'x', 'y')}/**`] },
    profiles: { c: { cwd } },
    routes,
  }), 'c', home, stateDir);
  for (const root of [join(home, 'projects'), join(home, 'work'), join(dir, 'shared')]) {
    assert.ok(grantProblems.some((m) => m.includes('levels inside writable folder') && m.includes(`${root} `)), `${root}: ${grantProblems.join('\n')}`);
  }
  rmSync(localSettings);
  rmSync(userSettings);

  // A tree of dangling links that each point at two others: resolving a private entry through it is
  // bounded (it would be exponential), and the entry stays denied.
  const tree = join(home, 'tree');
  mkdirSync(tree);
  symlinkSync('gone-0', join(tree, 't0'));
  symlinkSync('gone-1', join(tree, 't1'));
  for (let k = 2; k <= 60; k++) symlinkSync(`t${k - 2}/t${k - 1}`, join(tree, `t${k}`));
  const treePaths = ['~/tree/t60/**'];
  const started = Date.now();
  const treeChecker = deniedChecker(home, undefined, treePaths);
  assert.equal(treeChecker(join(tree, 't60', 'x.png')), true);
  assert.equal(treeChecker(pubFile), false);
  const treeCfg = Config.parse({ defaults: { private_paths: treePaths }, profiles: { c: { cwd } }, routes });
  assert.ok(profileFloor(treeCfg, 'c', stateDir, home).includes(pathRule('Read', join(tree, 't60'), 'claude-code', home)));
  privatePathLayoutProblems(treeCfg, 'c', home, stateDir);
  assert.ok(Date.now() - started < 5000, 'resolving a private entry through a tree of links took too long');

  // The snapshot copies the file that was checked: another file put under the same name, of the same
  // size, is refused.
  const swapped = join(pubDir, 'swap.png');
  writeFileSync(swapped, 'content-1234');
  const checked = resolveMedia({ path: swapped }, 'whatsapp', { home, privatePaths });
  writeFileSync(join(pubDir, 'other.tmp'), 'other-12345!');
  renameSync(join(pubDir, 'other.tmp'), swapped);
  assert.throws(() => snapshotMedia(checked, stateDir), /changed before it could be sent/);
  const fresh = snapshotMedia(resolveMedia({ path: swapped }, 'whatsapp', { home, privatePaths }), stateDir);
  assert.equal(readFileSync(fresh.media.path, 'utf8'), 'other-12345!');
  // The copy waits in the state folder, which no agent may write, not in the temp folder.
  assert.ok(fresh.media.path.startsWith(join(stateDir, 'sending') + '/'), fresh.media.path);
  fresh.cleanup();
  // A staging folder swapped for a link is refused.
  rmSync(join(stateDir, 'sending'), { recursive: true, force: true });
  mkdirSync(join(dir, 'elsewhere'));
  symlinkSync(join(dir, 'elsewhere'), join(stateDir, 'sending'));
  assert.throws(() => snapshotMedia(resolveMedia({ path: swapped }, 'whatsapp', { home, privatePaths }), stateDir), /not a plain folder/);
  rmSync(join(stateDir, 'sending'));
  // Every profile is denied the staging folder, also one that reaches the whole state folder (a cwd
  // of the home folder), and the daemon's start makes it and clears what a stopped send left.
  assert.ok(STATE_PRIVATE.dirs.includes('sending'));
  const wide = Config.parse({ defaults: { private_paths: privatePaths }, profiles: { w: { cwd: home } }, routes });
  assert.ok(profileFloor(wide, 'w', stateDir, home).includes(pathRule('Edit', join(stateDir, 'sending/**'), 'claude-code', home)));
  prepareSendStaging(stateDir);
  writeFileSync(join(stateDir, 'sending', 'left'), 'x');
  mkdirSync(join(stateDir, 'sending', 'send-old'));
  prepareSendStaging(stateDir);
  assert.equal(existsSync(join(stateDir, 'sending', 'left')) || existsSync(join(stateDir, 'sending', 'send-old')), false);
  // A staging folder moved aside and replaced by another folder is refused; one the daemon makes
  // anew after it went is used.
  renameSync(join(stateDir, 'sending'), join(stateDir, 'sending.old'));
  mkdirSync(join(stateDir, 'sending'), { mode: 0o700 });
  assert.throws(() => snapshotMedia(resolveMedia({ path: swapped }, 'whatsapp', { home, privatePaths }), stateDir), /staging folder was replaced/);
  rmSync(join(stateDir, 'sending'), { recursive: true });
  const again = snapshotMedia(resolveMedia({ path: swapped }, 'whatsapp', { home, privatePaths }), stateDir);
  again.cleanup();
  // A checked file swapped for a FIFO before the copy is refused at once, not waited on.
  const fifoDir = join(pubDir, 'fifo');
  mkdirSync(fifoDir);
  const piped = join(fifoDir, 'p.png');
  writeFileSync(piped, 'png!');
  const pc = resolveMedia({ path: piped }, 'whatsapp', { home, privatePaths });
  rmSync(piped);
  if (spawnSync('mkfifo', [piped]).status === 0) assert.throws(() => snapshotMedia(pc, stateDir), /changed before it could be sent/);
});

test('defaults.private_paths: an allowRead that meets a private path is refused, an unsearchable origin folder is checked as written, and a checked file is held open', (t) => {
  const dir = tmp('angelia-priv-third-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const stateDir = join(home, '.angelia');
  const cwd = join(stateDir, 'workspace', 'profiles', 'c');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  const routes = [{ platform: 'telegram', chat: '1', profile: 'c' }];
  const cfg = Config.parse({ defaults: { private_paths: ['~/pdir/**'] }, profiles: { c: { cwd } }, routes });

  // The sandbox's allowRead, in the user's settings as much as the project's, can open a denyRead
  // path again: one that encloses or sits inside a private path is refused; one elsewhere is not.
  const userSettings = join(home, '.claude', 'settings.json');
  const localSettings = join(cwd, '.claude', 'settings.local.json');
  writeFileSync(userSettings, JSON.stringify({ sandbox: { filesystem: { allowRead: ['~'] } } }));
  assert.ok(privatePathLayoutProblems(cfg, 'c', home, stateDir).some((m) => m.includes('allowRead') && m.includes(join(home, 'pdir'))));
  writeFileSync(userSettings, JSON.stringify({ sandbox: { filesystem: { allowRead: ['~/other'] } } }));
  assert.ok(!privatePathLayoutProblems(cfg, 'c', home, stateDir).some((m) => m.includes('allowRead')));
  rmSync(userSettings);
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  writeFileSync(localSettings, JSON.stringify({ sandbox: { filesystem: { allowRead: [join(home, 'pdir', 'inner')] } } }));
  assert.ok(privatePathLayoutProblems(cfg, 'c', home, stateDir).some((m) => m.includes('allowRead')));
  rmSync(localSettings);

  // A folder this process may not search, such as one the desk app copied a file from: the origin is
  // checked as written past it, not refused. A private path there is still refused. Root searches
  // every folder, so this part needs another user.
  const locked = join(home, 'locked');
  mkdirSync(join(locked, 'sub'), { recursive: true });
  writeFileSync(join(locked, 'sub', 'report.pdf'), 'pdf');
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    chmodSync(locked, 0o000);
    try {
      assertOrigin(join(locked, 'sub', 'report.pdf'), { home, privatePaths: ['~/pdir/**'] });
      assert.throws(() => assertOrigin(join(locked, 'sub', 'report.pdf'), { home, privatePaths: ['~/locked/sub/**'] }), /refusing to send from that location/);
    } finally { chmodSync(locked, 0o700); }
  }

  // A checked file, once open, is read as the file that was checked, whatever is put under its name
  // later: a copy from several files opens them all first.
  const pub = join(home, 'public');
  mkdirSync(pub);
  const file = join(pub, 'item.png');
  writeFileSync(file, 'checked-1234');
  const fd = openChecked(resolveMedia({ path: file }, 'whatsapp', { home, privatePaths: ['~/pdir/**'] }));
  try {
    writeFileSync(join(pub, 'other.tmp'), 'swapped-1234');
    renameSync(join(pub, 'other.tmp'), file);
    const buf = Buffer.alloc(32);
    assert.equal(buf.toString('utf8', 0, readSync(fd, buf, 0, 32, 0)), 'checked-1234');
  } finally { closeSync(fd); }
  const link = join(pub, 'two.png');
  writeFileSync(link, 'two-names');
  const twoNames = resolveMedia({ path: link }, 'whatsapp', { home });
  linkSync(link, join(pub, 'two-again.png'));
  assert.throws(() => openChecked(twoNames), /changed before it could be sent/);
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
  const plgDir = join(dir, 'plugins', 'demo');
  const emptyStateDir = join(dir, 'empty-state');
  mkdirSync(prof, { recursive: true });
  mkdirSync(plgDir, { recursive: true });
  mkdirSync(emptyStateDir, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# demo\n');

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
      '  demo: true',
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(plgDir, 'package.json'),
    JSON.stringify({ name: 'demo', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }),
  );
  writeFileSync(
    join(plgDir, 'index.mjs'),
    [
      "import { definePlugin, PLUGIN_API_VERSION } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: PLUGIN_API_VERSION,',
      '  register(api) {',
      "    api.registerApiRoute({ method: 'GET', path: '/demo/info', summary: 'Info', token: 'owner', handler() { return { angeliaVersion: api.angeliaVersion, features: api.features, frozen: Object.isFrozen(api.features), supportsPrivatePaths: Array.isArray(api.features) && api.features.includes('private-paths'), supportsCliCall: Array.isArray(api.features) && api.features.includes('cli-call') }; } });",
      "    api.registerApiRoute({ method: 'GET', path: '/demo/item', summary: 'Get item', token: 'chat', handler(ctx) { return { method: 'GET', who: ctx.who, q: ctx.query.get('name') }; } });",
      "    api.registerApiRoute({ method: 'POST', path: '/demo/item', summary: 'Create item', token: 'chat', handler(ctx) { return { method: 'POST', who: ctx.who, body: ctx.body }; } });",
      "    api.registerApiRoute({ method: 'PUT', path: '/demo/item', summary: 'Update item', token: 'chat', handler(ctx) { return { method: 'PUT', who: ctx.who, body: ctx.body }; } });",
      "    api.registerApiRoute({ method: 'DELETE', path: '/demo/item', summary: 'Delete item', token: 'chat', handler(ctx) { return { method: 'DELETE', who: ctx.who, qKey: ctx.query.get('key'), body: ctx.body }; } });",
      "    api.registerApiRoute({ method: 'POST', path: '/demo/any', summary: 'Any caller', token: 'any', handler(ctx) { return { method: 'POST', who: ctx.who, body: ctx.body }; } });",
      "    api.registerApiRoute({ method: 'GET', path: '/demo/fail', summary: 'Fail', token: 'owner', handler() { return { status: 400, body: { error: 'bad item name' } }; } });",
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
  assert.deepEqual(CORE_FEATURES, ['private-paths', 'cli-call', 'is-silent', 'reply-handler', 'permission-digest', 'permission-count', 'job-timers', 'chat-info']);
  assert.equal(Object.isFrozen(CORE_FEATURES), true);

  // Verify PluginApi version & frozen features.
  const ownerEnv: NodeJS.ProcessEnv = { ANGELIA_STATE_DIR: dir };
  const infoRes = await apiRequest({ method: 'GET', path: '/demo/info', socket: sock, env: ownerEnv });
  const infoBody = infoRes.json as { angeliaVersion: string; features: string[]; frozen: boolean; supportsPrivatePaths: boolean; supportsCliCall: boolean };
  assert.equal(infoBody.angeliaVersion, pkgVersion);
  assert.deepEqual(infoBody.features, ['private-paths', 'cli-call', 'is-silent', 'reply-handler', 'permission-digest', 'permission-count', 'job-timers', 'chat-info']);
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

  assert.deepEqual((await apiRequest({ method: 'GET', path: '/demo/item?name=item-a', socket: sock, env: sandboxEnv })).json, {
    method: 'GET',
    who: { kind: 'chat', key: chatKey },
    q: 'item-a',
  });
  assert.deepEqual((await apiRequest({ method: 'POST', path: '/demo/item', data: { name: 'item-a' }, socket: sock, env: sandboxEnv })).json, {
    method: 'POST',
    who: { kind: 'chat', key: chatKey },
    body: { name: 'item-a', key: chatKey },
  });
  assert.deepEqual((await apiRequest({ method: 'PUT', path: '/demo/item', data: { val: 2 }, socket: sock, env: sandboxEnv })).json, {
    method: 'PUT',
    who: { kind: 'chat', key: chatKey },
    body: { val: 2, key: chatKey },
  });
  assert.deepEqual((await apiRequest({ method: 'DELETE', path: '/demo/item', socket: sock, env: sandboxEnv })).json, {
    method: 'DELETE',
    who: { kind: 'chat', key: chatKey },
    qKey: chatKey,
    body: {},
  });
  assert.deepEqual((await apiRequest({ method: 'DELETE', path: '/demo/item', data: { name: 'item-a' }, socket: sock, env: sandboxEnv })).json, {
    method: 'DELETE',
    who: { kind: 'chat', key: chatKey },
    qKey: null,
    body: { name: 'item-a', key: chatKey },
  });

  // Forged --key & daemon 4xx error propagation.
  await assert.rejects(() => apiRequest({ method: 'GET', path: '/demo/item', key: otherKey, socket: sock, env: sandboxEnv }), /bad token/);
  await assert.rejects(() => apiRequest({ method: 'GET', path: '/demo/fail', socket: sock, env: ownerEnv }), /bad item name/);

  // Server rejects non-string body.key and mismatched body/query key.
  const nonStrKey = await rawSocketHttp(
    sock,
    'POST',
    '/demo/item',
    { authorization: `Bearer ${chatTok}`, 'content-type': 'application/json' },
    JSON.stringify({ key: [chatKey] }),
  );
  assert.equal(nonStrKey.status, 400);
  const mismatchKey = await rawSocketHttp(
    sock,
    'POST',
    `/demo/item?key=${encodeURIComponent(otherKey)}`,
    { authorization: `Bearer ${chatTok}`, 'content-type': 'application/json' },
    JSON.stringify({ key: chatKey }),
  );
  assert.equal(mismatchKey.status, 400);
  const dupKeyQuery = await rawSocketHttp(
    sock,
    'GET',
    `/demo/item?key=${encodeURIComponent(chatKey)}&key=${encodeURIComponent(otherKey)}`,
    { authorization: `Bearer ${chatTok}` },
  );
  assert.equal(dupKeyQuery.status, 400);

  // callApi with injectable writer + @file + --key + --raw (never patches process.stdout.write).
  const payloadFile = join(dir, 'payload.json');
  writeFileSync(payloadFile, JSON.stringify({ scope: 'user' }));
  const captured: string[] = [];
  await callApi(['post', '/demo/any', '--data', `@${payloadFile}`, '--key', otherKey, '--raw'], sock, ownerEnv, (chunk) => captured.push(chunk));
  const cliOut = JSON.parse(captured.join('')) as { method: string; who: { kind: string }; body: Record<string, unknown> };
  assert.equal(cliOut.method, 'POST');
  assert.deepEqual(cliOut.who, { kind: 'owner' });
  assert.deepEqual(cliOut.body, { scope: 'user', key: otherKey });

  // Security refusals & Red-Team hardenings.
  for (const badPath of [
    'http://evil.example/send',
    '//evil/send',
    '/demo/item#frag',
    '/demo/item\r\nHost: evil',
    '/demo/item\tbad',
    '/demo\\item',
    '/demo/item?token=abc',
    '/demo/item?TOKEN=abc',
    'demo/item',
  ]) {
    await assert.rejects(() => apiRequest({ method: 'GET', path: badPath, socket: sock, env: ownerEnv }), /invalid api path|token cannot/);
  }
  await assert.rejects(() => apiRequest({ method: 'GET', path: '/demo/item', data: { a: 1 }, socket: sock, env: ownerEnv }), /--data is not allowed with GET/);
  await assert.rejects(() => apiRequest({ method: 'POST', path: '/demo/item', data: { token: 'leak' }, socket: sock, env: ownerEnv }), /token cannot be set/);
  await assert.rejects(
    () => apiRequest({ method: 'POST', path: '/demo/item', data: JSON.parse('{"__proto__":1}') as Record<string, unknown>, socket: sock, env: ownerEnv }),
    /reserved key __proto__/,
  );
  await assert.rejects(
    () => apiRequest({ method: 'POST', path: '/demo/item', data: { key: otherKey }, socket: sock, env: sandboxEnv }),
    /must not override "key"/,
  );
  await assert.rejects(() => apiRequest({ method: 'GET', path: '/demo/item', socket: sock, env: { ANGELIA_API_TOKEN: chatTok } }), /without ANGELIA_SESSION_KEY/);
  await assert.rejects(
    () => apiRequest({ method: 'GET', path: '/demo/item', socket: sock, env: { ANGELIA_STATE_DIR: dir, ANGELIA_SESSION_KEY: chatKey } }),
    /without ANGELIA_API_TOKEN/,
  );
  await assert.rejects(
    () => apiRequest({ method: 'GET', path: '/demo/item', socket: sock, env: { ANGELIA_STATE_DIR: dir, ANGELIA_API_TOKEN: '', ANGELIA_SESSION_KEY: chatKey } }),
    /ANGELIA_API_TOKEN is empty/,
  );
  await assert.rejects(() => callApi(['GET', '/demo/item', '--bogus'], sock, ownerEnv), /unknown option/);
  await assert.rejects(() => callApi(['PATCH', '/demo/item'], sock, ownerEnv), /unsupported method/);
  await assert.rejects(() => callApi(['POST', '/demo/item', '--data', '[1,2]'], sock, ownerEnv), /JSON object/);

  // Malformed JSON via @file must NOT echo file contents in parse error.
  const badJsonFile = join(dir, 'not-json.txt');
  writeFileSync(badJsonFile, 'PRIVATE_FILE_CONTENT_999');
  await assert.rejects(
    () => callApi(['POST', '/demo/item', '--data', `@${badJsonFile}`], sock, ownerEnv),
    (e: Error) => {
      assert.match(e.message, /invalid JSON for --data/);
      assert.ok(!e.message.includes('PRIVATE_FILE_CONTENT'), 'error leaked file prefix');
      return true;
    },
  );

  // Oversized @file and unreadable @file fail safely without leaking existence/errno or content.
  const hugeFile = join(dir, 'huge.json');
  writeFileSync(hugeFile, JSON.stringify({ big: 'x'.repeat(BODY_MAX + 64) }));
  await assert.rejects(() => callApi(['POST', '/demo/item', '--data', `@${hugeFile}`], sock, ownerEnv), /exceeds/);
  await assert.rejects(
    () => callApi(['POST', '/demo/item', '--data', `@${join(dir, 'no-such-file.json')}`], sock, ownerEnv),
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
    ['--import', 'tsx', join(repoRoot, 'src', 'cli', 'cli.ts'), 'call', 'POST', '/demo/item', '--data', '{"from":"subproc"}'],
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
