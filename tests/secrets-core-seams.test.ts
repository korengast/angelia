import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Config } from '../src/instance/config/schema.js';
import { tableChanges } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { writeAccepted } from '../src/instance/accepted.js';
import {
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
import { makeLaunchGuard } from '../src/daemon/launch-guard.js';
import { assertOrigin, deniedChecker, resolveMedia } from '../src/core/deliver/media.js';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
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

test('defaults.private_paths: schema validation, defaults, and accepted.ts diffing', () => {
  const empty = baseConfig();
  assert.deepEqual(empty.defaults.private_paths, []);

  const valid = ['~/vault', '~/vault/**', '~/vault/*.kdbx', '/srv/secrets', '~/.vault.kdbx'];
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
    '~/*.kdbx',
    '/foo*',
    '~/vault/(evil)',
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

  // Must NOT be a free default: adding/changing/removing private_paths always requires accept.
  const added = baseConfig({ defaults: { private_paths: ['~/vault/**'] } });
  const diffAdd = tableChanges(empty, added);
  assert.ok(diffAdd.some((l) => l.includes('defaults.private_paths') && l.includes('~/vault/**')), diffAdd.join('\n'));

  const changed = baseConfig({ defaults: { private_paths: ['~/vault/**', '~/keys/*.pem'] } });
  const diffEdit = tableChanges(added, changed);
  assert.ok(diffEdit.some((l) => l.includes('defaults.private_paths') && l.includes('~/keys/*.pem')), diffEdit.join('\n'));
});

test('defaults.private_paths: profileFloor across all 5 backends, sandboxDenyRead, compile, warnings, refreshFloor & launch guard', () => {
  const dir = tmp('angelia-priv-compile-');
  try {
    const home = join(dir, 'home');
    const stateDir = join(home, '.angelia');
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

    const privatePaths = ['~/vault.kdbx', '~/secrets/**', '~/keys/*.pem'];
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

    // All 5 backends get private_paths in their profileFloor in backend-appropriate form.
    for (const [name, b] of [
      ['c', 'claude-code'],
      ['x', 'codex'],
      ['p', 'pi'],
      ['a', 'agy'],
      ['g', 'grok'],
    ] as const) {
      const floor = profileFloor(cfg, name, stateDir, home);
      const priv = privatePathRules(cfg, b, home);
      assert.ok(priv.every((r) => floor.includes(r)), `${b} missing privatePathRules in profileFloor`);
      assert.ok(floor.includes(pathRule('Read', join(home, 'vault.kdbx'), b, home)), `${b} missing vault.kdbx Read`);
      assert.ok(floor.includes(pathRule('Edit', join(home, 'vault.kdbx'), b, home)), `${b} missing vault.kdbx Edit`);
      assert.ok(floor.includes(pathRule('Read', join(home, 'secrets/**'), b, home)), `${b} missing secrets/** Read`);
      assert.ok(floor.includes(pathRule('Read', join(home, 'secrets'), b, home)), `${b} missing secrets dir Read`);
      assert.ok(floor.includes(pathRule('Read', join(home, 'keys/*.pem'), b, home)), `${b} missing keys/*.pem Read`);
      assert.ok(!floor.includes(pathRule('Read', join(home, 'keys'), b, home)), `${b} must NOT over-block ~/keys dir for *.pem`);
    }

    // Linux sandboxDenyRead includes literal and non-glob /** dirs, excludes partial globs; darwin returns [].
    const linuxDr = sandboxDenyRead(home, {}, 'linux', [], privatePaths);
    assert.ok(linuxDr.includes(join(home, 'vault.kdbx')));
    assert.ok(linuxDr.includes(join(home, 'secrets')));
    assert.ok(!linuxDr.includes(join(home, 'keys')), 'partial glob ~/keys/*.pem must not enter Linux sandboxDenyRead');
    assert.deepEqual(sandboxDenyRead(home, {}, 'darwin', [], privatePaths), []);

    // Compile Claude Code profile cleanly with Linux platform.
    const cfg0 = Config.parse({
      profiles: { c: { cwd: cwds['claude-code'], backend: 'claude-code' } },
      routes: [{ platform: 'telegram', chat: '1', profile: 'c' }],
    });
    planProfile(cfg0, 'c', { home, stateDir, env: {}, platform: 'linux' }).apply();
    assert.deepEqual(launchCheck(cfg0, 'c', stateDir, home, {}), []);
    assert.deepEqual(floorWarnings(cfg0, stateDir, home), []);

    // Adding defaults.private_paths in table causes floorWarnings before refreshFloor.
    const cfgNext = Config.parse({
      defaults: { private_paths: ['~/vault.kdbx', '~/secrets/**'] },
      profiles: { c: { cwd: cwds['claude-code'], backend: 'claude-code' } },
      routes: [{ platform: 'telegram', chat: '1', profile: 'c' }],
    });
    const warns = floorWarnings(cfgNext, stateDir, home);
    assert.equal(warns.length, 1);
    assert.match(warns[0]!, /^profiles\.c: .*deny rules missing/);

    // refreshFloor / launch guard adds missing Read/Edit deny rules and Linux sandbox.filesystem.denyRead.
    const logs: string[] = [];
    const guard = makeLaunchGuard(cfgNext, stateDir, (l) => logs.push(l), home);
    const r = refreshFloor(cfgNext, 'c', stateDir, home);
    assert.ok(r.added.includes(pathRule('Read', join(home, 'vault.kdbx'), 'claude-code', home)));
    assert.ok(r.added.includes(pathRule('Edit', join(home, 'secrets/**'), 'claude-code', home)));

    const settingsPath = join(cwds['claude-code'], '.claude', 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      permissions?: { deny?: string[] };
      sandbox?: { filesystem?: { denyRead?: string[] } };
    };
    const rec = readRecord(cwds['claude-code']);
    const guardFile = readGuard(stateDir, 'c');

    if (process.platform === 'linux') {
      assert.ok(r.denyReadAdded?.includes(join(home, 'vault.kdbx')));
      assert.ok(r.denyReadAdded?.includes(join(home, 'secrets')));
      assert.ok(settings.sandbox?.filesystem?.denyRead?.includes(join(home, 'vault.kdbx')));
      assert.ok(settings.sandbox?.filesystem?.denyRead?.includes(join(home, 'secrets')));
      assert.ok(rec?.denyRead?.includes(join(home, 'secrets')));
      assert.ok(guardFile?.denyRead?.includes(join(home, 'secrets')));
    }
    assert.deepEqual(floorWarnings(cfgNext, stateDir, home), []);
    assert.deepEqual(guard('c', true), []);

    // If someone tampers with settings.json by removing a private_paths Read rule or Linux denyRead, guard refuses!
    if (process.platform === 'linux') {
      const dr = settings.sandbox?.filesystem?.denyRead ?? [];
      writeFileSync(
        settingsPath,
        JSON.stringify({ ...settings, sandbox: { ...settings.sandbox, filesystem: { denyRead: dr.filter((x) => x !== join(home, 'secrets')) } } }, null, 2) + '\n',
      );
      const refusedDr = guard('c', true);
      assert.deepEqual(refusedDr, [`sandbox denyRead ${join(home, 'secrets')}`]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('defaults.private_paths: media.ts deniedChecker, resolveMedia, assertOrigin, symlinks, dangling symlinks, and hard links', () => {
  const dir = tmp('angelia-priv-media-');
  try {
    const home = join(dir, 'home');
    const pubDir = join(home, 'public');
    const keysDir = join(home, 'keys');
    const secretsDir = join(home, 'vault');
    mkdirSync(pubDir, { recursive: true });
    mkdirSync(keysDir, { recursive: true });
    mkdirSync(secretsDir, { recursive: true });

    const vaultFile = join(home, 'db.kdbx');
    const secretCard = join(secretsDir, 'card.png');
    const pemFile = join(keysDir, 'cert.pem');
    const noteInKeys = join(keysDir, 'readme.txt');
    const pubFile = join(pubDir, 'ok.png');
    for (const f of [vaultFile, secretCard, pemFile, noteInKeys, pubFile]) {
      writeFileSync(f, 'content-1234');
    }

    const symToSecret = join(pubDir, 'alias.png');
    symlinkSync(secretCard, symToSecret);

    const danglingInVault = join(pubDir, 'dangling-vault.png');
    symlinkSync(join(secretsDir, 'not-created-yet.png'), danglingInVault);

    const hardLink = join(pubDir, 'hard.kdbx');
    linkSync(vaultFile, hardLink);

    const privatePaths = ['~/db.kdbx', '~/vault/**', '~/keys/*.pem'];
    const checker = deniedChecker(home, undefined, privatePaths);

    assert.equal(checker(vaultFile), true);
    assert.equal(checker(secretCard), true);
    assert.equal(checker(pemFile), true);
    assert.equal(checker(noteInKeys), false, 'non-matching file in same dir as *.pem passes');
    assert.equal(checker(pubFile), false);

    assert.equal(resolveMedia({ path: pubFile }, 'whatsapp', { home, privatePaths }).bytes, 12);
    assert.equal(resolveMedia({ path: noteInKeys }, 'whatsapp', { home, privatePaths }).bytes, 12);

    for (const p of [vaultFile, secretCard, pemFile, symToSecret, hardLink]) {
      assert.throws(() => resolveMedia({ path: p }, 'whatsapp', { home, privatePaths }), /refusing to send/);
      assert.throws(() => assertOrigin(p, { home, privatePaths }), /refusing to send/);
    }
    // Dangling symlink pointing inside ~/vault/** must also be caught by assertOrigin even though target does not exist yet.
    assert.throws(() => assertOrigin(danglingInVault, { home, privatePaths }), /refusing to send/);
    // Origin checks on valid paths succeed.
    assertOrigin(pubFile, { home, privatePaths });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('angelia call CLI seam, live plugin routes, sandbox auth, security refusals, and PluginApi version/features', async (t) => {
  const dir = tmp('angelia-call-seam-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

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

  const apiSeen: { angeliaVersion?: unknown; features?: unknown; frozen?: boolean } = {};
  writeFileSync(
    join(plgDir, 'package.json'),
    JSON.stringify({ name: 'sec', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }),
  );
  writeFileSync(
    join(plgDir, 'index.mjs'),
    [
      "import { CORE_FEATURES, definePlugin, PLUGIN_API_VERSION } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: PLUGIN_API_VERSION,',
      '  register(api) {',
      "    api.registerApiRoute({ method: 'GET', path: '/sec/info', summary: 'Info', token: 'owner', handler() { return { angeliaVersion: api.angeliaVersion, features: api.features, frozen: Object.isFrozen(api.features), exported: CORE_FEATURES }; } });",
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

  // Verify PluginApi version & frozen features via owner token in isolated stateDir.
  const ownerEnv: NodeJS.ProcessEnv = { ANGELIA_STATE_DIR: dir };
  const infoRes = await apiRequest({ method: 'GET', path: '/sec/info', socket: sock, env: ownerEnv });
  Object.assign(apiSeen, infoRes.json);
  assert.equal(apiSeen.angeliaVersion, pkgVersion);
  assert.deepEqual(apiSeen.features, ['private-paths', 'cli-call']);
  assert.equal(apiSeen.frozen, true);

  // Verify sandboxed chat call: EMPTY ANGELIA_STATE_DIR (no api.token), using ANGELIA_API_TOKEN + ANGELIA_SESSION_KEY.
  const chatTok = sessionToken(ownerTok, chatKey);
  const sandboxEnv: NodeJS.ProcessEnv = {
    ANGELIA_STATE_DIR: emptyStateDir,
    ANGELIA_API_TOKEN: chatTok,
    ANGELIA_SESSION_KEY: chatKey,
  };

  const getRes = await apiRequest({ method: 'GET', path: '/sec/item?name=stripe', socket: sock, env: sandboxEnv });
  assert.deepEqual(getRes.json, { method: 'GET', who: { kind: 'chat', key: chatKey }, q: 'stripe' });

  const postRes = await apiRequest({ method: 'POST', path: '/sec/item', data: { name: 'stripe' }, socket: sock, env: sandboxEnv });
  assert.deepEqual(postRes.json, { method: 'POST', who: { kind: 'chat', key: chatKey }, body: { name: 'stripe', key: chatKey } });

  const putRes = await apiRequest({ method: 'PUT', path: '/sec/item', data: { val: 2 }, socket: sock, env: sandboxEnv });
  assert.deepEqual(putRes.json, { method: 'PUT', who: { kind: 'chat', key: chatKey }, body: { val: 2, key: chatKey } });

  // DELETE without --data sends query ?key=... and empty body; server readJson parses as {}.
  const delNoData = await apiRequest({ method: 'DELETE', path: '/sec/item', socket: sock, env: sandboxEnv });
  assert.deepEqual(delNoData.json, { method: 'DELETE', who: { kind: 'chat', key: chatKey }, qKey: chatKey, body: {} });

  // DELETE with --data puts key in JSON body alongside data.
  const delWithData = await apiRequest({ method: 'DELETE', path: '/sec/item', data: { name: 'stripe' }, socket: sock, env: sandboxEnv });
  assert.deepEqual(delWithData.json, { method: 'DELETE', who: { kind: 'chat', key: chatKey }, qKey: null, body: { name: 'stripe', key: chatKey } });

  // Forged --key with chat token is rejected 403 by daemon.
  await assert.rejects(
    () => apiRequest({ method: 'GET', path: '/sec/item', key: otherKey, socket: sock, env: sandboxEnv }),
    /bad token/,
  );

  // Daemon 4xx error message is propagated.
  await assert.rejects(
    () => apiRequest({ method: 'GET', path: '/sec/fail', socket: sock, env: ownerEnv }),
    /bad item name/,
  );

  // Owner call using --key override on callApi + @file + --raw.
  const payloadFile = join(dir, 'payload.json');
  writeFileSync(payloadFile, JSON.stringify({ scope: 'user' }));
  const captured: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    captured.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    await callApi(['post', '/sec/any', '--data', `@${payloadFile}`, '--key', otherKey, '--raw'], sock, ownerEnv);
  } finally {
    process.stdout.write = origWrite;
  }
  const cliOut = JSON.parse(captured.join('')) as { method: string; who: { kind: string; key?: string }; body: Record<string, unknown> };
  assert.equal(cliOut.method, 'POST');
  assert.deepEqual(cliOut.who, { kind: 'owner' });
  assert.deepEqual(cliOut.body, { scope: 'user', key: otherKey });

  // Security refusals & argument validation.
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
  await assert.rejects(() => apiRequest({ method: 'GET', path: '/sec/item', socket: sock, env: { ANGELIA_API_TOKEN: chatTok } }), /without ANGELIA_SESSION_KEY/);
  await assert.rejects(() => callApi(['GET', '/sec/item', '--bogus'], sock, ownerEnv), /unknown option/);
  await assert.rejects(() => callApi(['PATCH', '/sec/item'], sock, ownerEnv), /unsupported method/);
  await assert.rejects(() => callApi(['POST', '/sec/item', '--data', '[1,2]'], sock, ownerEnv), /JSON object/);

  // Real CLI subprocess using a socket dir with NO routing.yaml and NO api.token proves sandbox isolation.
  const isoDir = join(dir, 'iso');
  mkdirSync(isoDir, { recursive: true });
  symlinkSync(sock, join(isoDir, API_SOCKET));
  const { stdout: cliStdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', join(repoRoot, 'src', 'cli', 'cli.ts'), 'call', 'POST', '/sec/item', '--data', '{"from":"subproc"}'],
    {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        HOME: isoDir,
        ANGELIA_STATE_DIR: isoDir,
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
  assert.ok(z.object({ angeliaVersion: z.string(), features: z.array(z.string()) }).parse(apiSeen));
});
