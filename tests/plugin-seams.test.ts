import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken } from '../src/daemon/api/server.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { loadConfig } from '../src/instance/config/load.js';
import { writeAccepted } from '../src/instance/accepted.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { pinPlugins } from '../src/plugin/pins.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

/** Minimal stream-json mock Claude that echoes argv, sanitized env, and received prompt text. */
function makeEchoClaude(dir: string): string {
  const file = join(dir, 'echo-claude.mjs');
  writeFileSync(
    file,
    [
      '#!/usr/bin/env node',
      "import { createInterface } from 'node:readline';",
      'const sid = process.argv.includes("--session-id") ? process.argv[process.argv.indexOf("--session-id") + 1] : process.argv[process.argv.indexOf("--resume") + 1];',
      'const model = process.argv.includes("--model") ? process.argv[process.argv.indexOf("--model") + 1] : null;',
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
      '  out({ type: "result", subtype: "success", is_error: false, result: JSON.stringify({ model, argv: process.argv.slice(2), envSafe: process.env.PLUGIN_SAFE ?? null, envStripped: process.env.ANTHROPIC_API_KEY ?? null, text }) });',
      '});',
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
  return file;
}

function callHttp(socket: string, method: string, path: string, token?: string, body?: unknown) {
  return new Promise<{ status: number; body: Record<string, any> }>((resolve, reject) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
    const req = request({ socketPath: socket, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, any> }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('virtual platform, TurnHook model-router override/cancel/afterTurn, and BrainHook seams', async (t) => {
  const dir = tmp('angelia-seams-turn-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'workspace', 'profiles', 'work');
  const plgDir = join(dir, 'plugins', 'seams');
  mkdirSync(prof, { recursive: true });
  mkdirSync(plgDir, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# work\n');
  const fakeBin = makeEchoClaude(dir);

  const table = join(dir, 'workspace', 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  work: { cwd: ${JSON.stringify(prof)}, model: sonnet }`,
      'routes:',
      '  - { platform: telegram, chat: 1, profile: work }',
      'telegram: {}',
      'plugins:',
      '  seams: true',
      '',
    ].join('\n'),
  );

  // Record lifecycle hooks via exported test globals or HTTP/API/module state inside plugin folder.
  const logFile = join(dir, 'hook-log.json');
  writeFileSync(
    join(plgDir, 'package.json'),
    JSON.stringify({ name: 'seams', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }),
  );
  writeFileSync(
    join(plgDir, 'index.mjs'),
    [
      "import { appendFileSync, writeFileSync } from 'node:fs';",
      "import { definePlugin, PLUGIN_API_VERSION } from 'angelia-gateway/plugin';",
      `const logFile = ${JSON.stringify(logFile)};`,
      'const rec = (item) => appendFileSync(logFile, JSON.stringify(item) + "\\n");',
      'export default definePlugin({',
      '  apiVersion: PLUGIN_API_VERSION,',
      '  register(api) {',
      '    api.registerPlatform({',
      "      id: 'room',",
      '      sender: { send: async (chat, text) => { rec({ sender: chat, text }); } },',
      '      resolveRoute(key) {',
      "        if (!key.startsWith('room:')) return undefined;",
      "        return { platform: 'room', chat: key.slice(5), profile: 'work', allow_from: ['*'], owners: [] };",
      '      },',
      "      launchGuard(key) { return key === 'room:blocked' ? 'blocked room' : undefined; },",
      '      customizeBrain() {',
      "        return { env: { PLUGIN_SAFE: 'yes', ANTHROPIC_API_KEY: 'should-strip' }, extraArgs: ['--debug-file', '/dev/null'] };",
      '      },',
      '      onNotify(key, text) {',
      "        if (key === 'room:intercepted') { rec({ intercepted: key, text }); return true; }",
      '        return false;',
      '      },',
      '    });',
      '    api.registerBrainHook({',
      "      beforeLaunch() { return { deny: ['WebFetch'], extraSettings: { pluginFlag: true } }; },",
      '    });',
      '    api.registerTurnHook({',
      '      beforeTurn(ctx) {',
      "        if (ctx.text.includes('CANCELME')) return { cancel: 'denied by hook' };",
      "        if (ctx.text.includes('USE_HAIKU')) return { model: 'haiku', preface: '[routed:haiku]' };",
      "        if (ctx.text.includes('USE_OPUS')) return { model: 'opus', preface: '[routed:opus]' };",
      '      },',
      '      afterTurn(ctx) {',
      '        rec({ afterTurn: { key: ctx.key, ok: ctx.ok, reason: ctx.reason ?? null, hasAnswer: typeof ctx.answer === "string" } });',
      '      },',
      '    });',
      '    api.onEvent((e) => {',
      "      if (e.type === 'plugin:custom-note') writeFileSync(logFile + '.evt', JSON.stringify(e));",
      "      if (e.type === 'plugin:turn-end') writeFileSync(logFile + '.forged', JSON.stringify(e));",
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'daemon', stateDir: dir, configPath: table });
  const tgOut: string[] = [];
  const orch = new Orchestrator(
    cfg,
    { telegram: { send: async (_c, text) => { tgOut.push(text); } } },
    { stateDir: dir, bins: { 'claude-code': fakeBin }, plugins: reg },
  );
  t.after(async () => { await orch.shutdown(); });

  assert.equal(orch.routed('room:alpha'), true);
  assert.equal(orch.routed('room:blocked'), true);
  assert.equal(orch.routed('unknown:1'), false);

  // Blocked room refuses cold start before launching brain.
  await orch.injectTurn('room:blocked', 'hello');
  // Virtual platform onNotify interception vs fallback to platform sender.
  await orch.notify('room:intercepted', 'secret ping');
  await orch.notify('room:alpha', 'normal ping');

  // Cancelled turn skips brain cleanly.
  await orch.injectTurn('telegram:1', 'CANCELME');
  assert.equal(tgOut.at(-1), 'denied by hook');

  // Dynamic model switching per turn (P1 model-router seam).
  await orch.injectTurn('telegram:1', 'USE_HAIKU first');
  const first = JSON.parse(tgOut.at(-1)!) as { model: string; argv: string[]; text: string };
  assert.equal(first.model, 'haiku');
  assert.ok(first.argv.includes('--disallowed-tools=WebFetch'));
  assert.ok(first.argv.some((a) => a.includes('"pluginFlag":true')));
  assert.match(first.text, /\[routed:haiku\]/);

  await orch.injectTurn('telegram:1', 'USE_OPUS second');
  const second = JSON.parse(tgOut.at(-1)!) as { model: string };
  assert.equal(second.model, 'opus', 'alive brain relaunched on new per-turn model override');

  // Default turn without override restores profile model (sonnet).
  await orch.injectTurn('telegram:1', 'PLAIN third');
  const third = JSON.parse(tgOut.at(-1)!) as { model: string };
  assert.equal(third.model, 'sonnet', 'model reverts to profile default when beforeTurn omits override');

  await orch.injectTurn('room:alpha', 'virtual turn');
  orch.emitCustomEvent('room:alpha', { type: 'custom-note', payload: 42 });
  // Review L5: a plugin cannot forge a core event type.
  orch.emitCustomEvent('room:alpha', { type: 'turn-end', ok: true });

  const { readFileSync } = await import('node:fs');
  const entries = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(entries.some((e) => e.sender === 'blocked' && String(e.text).includes('blocked room')));
  assert.ok(entries.some((e) => e.intercepted === 'room:intercepted' && e.text === 'secret ping'));
  const roomTurn = entries.find((e) => e.sender === 'alpha' && String(e.text).includes('virtual turn'));
  assert.ok(roomTurn);
  const roomParsed = JSON.parse(String(roomTurn.text)) as { argv: string[]; envSafe: string | null; envStripped: string | null };
  assert.equal(roomParsed.envSafe, 'yes');
  assert.equal(roomParsed.envStripped, null, 'STRIP_ENV must never leak through plugin env');
  assert.ok(roomParsed.argv.includes('--debug-file'));
  assert.ok(entries.some((e) => e.afterTurn?.reason === 'plugin cancelled' && e.afterTurn?.ok === false));
  assert.ok(entries.some((e) => e.afterTurn?.key === 'room:alpha' && e.afterTurn?.ok === true));
  const customEvt = JSON.parse(readFileSync(`${logFile}.evt`, 'utf8'));
  assert.equal(customEvt.type, 'plugin:custom-note');
  assert.equal(customEvt.payload, 42);
  assert.equal(JSON.parse(readFileSync(`${logFile}.forged`, 'utf8')).type, 'plugin:turn-end');
});

test('HTTP/SSE API routes, /healthz features, OpenAPI merge, custom token verifier, and SSE filtering', async (t) => {
  const dir = tmp('angelia-seams-api-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'prof');
  const plgDir = join(dir, 'plugins', 'apiplg');
  mkdirSync(prof, { recursive: true });
  mkdirSync(plgDir, { recursive: true });
  writeFileSync(join(prof, 'CLAUDE.md'), '# a\n');

  const table = join(dir, 'routing.yaml');
  writeFileSync(table, `profiles:\n  a: { cwd: ${JSON.stringify(prof)} }\nroutes:\n  - { platform: telegram, chat: 1, profile: a }\ntelegram: {}\nplugins:\n  apiplg: true\n`);

  writeFileSync(join(plgDir, 'package.json'), JSON.stringify({ name: 'apiplg', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
  writeFileSync(
    join(plgDir, 'index.mjs'),
    [
      "import { definePlugin, PLUGIN_API_VERSION } from 'angelia-gateway/plugin';",
      'export default definePlugin({',
      '  apiVersion: PLUGIN_API_VERSION,',
      '  register(api) {',
      "    api.registerHealthFeature('custom-rooms');",
      "    api.registerTokenVerifier('member', {",
      "      verify(tok) { return tok === 'alice-tok' ? { kind: 'member', id: 'alice' } : null; },",
      "      async filterEvent(_p, ev) { if (ev.text === 'slow-first') await new Promise((r) => setTimeout(r, 80)); return ev.key === 'telegram:1'; },",
      '    });',
      "    api.registerTokenVerifier('nofilter', { verify(tok) { return tok === 'bob-tok' ? { kind: 'nofilter', id: 'bob' } : null; } });",
      "    api.registerTokenVerifier('liar', { verify(tok) { return tok === 'liar-tok' ? { kind: 'owner', id: 'mallory' } : null; } });",
      "    api.registerApiRoute({ method: 'GET', path: '/custom/liar', summary: 'Liar', token: 'liar', handler(ctx) { return { who: ctx.who }; } });",
      '    api.registerApiRoute({',
      "      method: 'GET', path: '/custom/me', summary: 'Who called', token: 'member',",
      '      handler(ctx) { return { who: ctx.who }; },',
      '    });',
      '    api.registerApiRoute({',
      "      method: 'POST', path: '/custom/crash', summary: 'Boom', token: 'none',",
      "      handler() { throw new Error('route boom'); },",
      '    });',
      '  },',
      '});',
      '',
    ].join('\n'),
  );

  const cfg = loadConfig(table);
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'daemon', stateDir: dir, configPath: table });
  const alerts: string[] = [];
  reg.setOwnerAlert((id) => { alerts.push(id); });
  const orch = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: dir, plugins: reg });
  const token = loadOrMintToken(join(dir, 'api.token'));
  const api = new ApiServer(apiDeps(orch, cfg, () => ({ pid: 1 }), dir), token, reg);
  const sock = join(dir, API_SOCKET);
  await claimSocket(sock);
  await api.listen(sock);
  t.after(async () => { await api.close(); await orch.shutdown(); });

  const hz = await callHttp(sock, 'GET', '/healthz');
  assert.equal(hz.status, 200);
  assert.ok((hz.body.features as string[]).includes('custom-rooms'));

  const spec = await callHttp(sock, 'GET', '/openapi.json');
  assert.ok('/custom/me' in (spec.body.paths as Record<string, unknown>));

  const unauth = await callHttp(sock, 'GET', '/custom/me', 'wrong');
  assert.equal(unauth.status, 403);
  const memberRes = await callHttp(sock, 'GET', '/custom/me', 'alice-tok');
  assert.equal(memberRes.status, 200);
  assert.deepEqual(memberRes.body.who, { kind: 'member', id: 'alice' });
  // Review L4: a verifier cannot make itself the owner; the kind is the route's token kind.
  assert.deepEqual((await callHttp(sock, 'GET', '/custom/liar', 'liar-tok')).body.who, { kind: 'liar', id: 'mallory' });

  // Review M1: /events takes a plugin token only when the client names a verifier that has filterEvent.
  assert.equal((await callHttp(sock, 'GET', '/events', 'alice-tok')).status, 403, 'no token_kind: refused');
  assert.equal((await callHttp(sock, 'GET', '/events?token_kind=nofilter', 'bob-tok')).status, 403, 'no filterEvent: refused');
  assert.equal((await callHttp(sock, 'GET', '/events?token_kind=nofilter', 'alice-tok')).status, 403, 'another verifier never sees the token');

  // SSE /events filtering using custom token verifier.
  const gotEvents: Record<string, unknown>[] = [];
  let resolveConnected!: () => void;
  const connected = new Promise<void>((resolve) => { resolveConnected = resolve; });
  const sseReq = request(
    { socketPath: sock, path: '/events?token_kind=member', method: 'GET', headers: { authorization: 'Bearer alice-tok' } },
    (res) => {
      assert.equal(res.statusCode, 200);
      resolveConnected();
      res.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split('\n\n')) {
          if (line.startsWith('data: ')) gotEvents.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
        }
      });
    },
  );
  sseReq.on('error', () => { /* ignore socket abort when test closes stream */ });
  sseReq.end();
  t.after(() => sseReq.destroy());
  await connected;
  orch.emitCustomEvent('telegram:999', { type: 'out', text: 'hidden' });
  orch.emitCustomEvent('telegram:1', { type: 'out', text: 'visible' });
  for (let i = 0; i < 20 && !gotEvents.some((e) => e.text === 'visible'); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(gotEvents.some((e) => e.text === 'visible'));
  assert.ok(!gotEvents.some((e) => e.text === 'hidden'));
  // Recheck L6: a slow filter on one event does not let the next one pass it.
  orch.emitCustomEvent('telegram:1', { type: 'out', text: 'slow-first' });
  orch.emitCustomEvent('telegram:1', { type: 'out', text: 'fast-second' });
  for (let i = 0; i < 30 && !gotEvents.some((e) => e.text === 'slow-first'); i++) await new Promise((r) => setTimeout(r, 20));
  const order = gotEvents.map((e) => e.text).filter((x) => x === 'slow-first' || x === 'fast-second');
  assert.deepEqual(order, ['slow-first', 'fast-second']);

  // Crashing route disables ONLY plugin, returns 500, alerts once, and keeps core healthy.
  const crashRes = await callHttp(sock, 'POST', '/custom/crash', undefined, {});
  assert.equal(crashRes.status, 500);
  assert.equal(reg.isActive('apiplg'), false);
  assert.deepEqual(alerts, ['apiplg']);
  assert.equal((await callHttp(sock, 'GET', '/custom/me', 'alice-tok')).status, 404);
  assert.equal((await callHttp(sock, 'GET', '/healthz')).status, 200);
});

test('CLI plugin dispatch: top-level command, profile subcommand, check-config warnings, and api spec --plugins', (t) => {
  const dir = tmp('angelia-seams-cli-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ws = join(dir, 'workspace');
    const prof = join(ws, 'profiles', 'main');
    const plgDir = join(dir, 'plugins', 'cliplg');
    mkdirSync(prof, { recursive: true });
    mkdirSync(plgDir, { recursive: true });
    writeFileSync(join(prof, 'CLAUDE.md'), '# main\n');

    writeFileSync(
      join(ws, 'routing.yaml'),
      `profiles:\n  main: { cwd: ${JSON.stringify(prof)} }\nroutes:\n  - { platform: telegram, chat: 1, profile: main }\ntelegram: {}\nplugins:\n  cliplg: true\n`,
    );
    writeFileSync(join(plgDir, 'package.json'), JSON.stringify({ name: 'cliplg', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
    writeFileSync(
      join(plgDir, 'index.mjs'),
      [
        "import { definePlugin } from 'angelia-gateway/plugin';",
        'export default definePlugin({',
        '  apiVersion: 1,',
        '  register(api) {',
        '    api.registerCliCommand({',
        "      name: 'greet',",
        "      line: '  greet [--loud] <who>                   say hello',",
        "      flags: { '--loud': false },",
        '      run(argv, ctx) { ctx.stdout((argv.includes("--loud") ? "HELLO " : "hi ") + argv.filter((a) => a !== "--loud").join(" ")); },',
        '    });',
        '    api.registerProfileSubcommand({',
        "      name: 'tag',",
        "      line: '  profile tag <name>                     plugin profile helper',",
        '      run(argv, ctx) { ctx.stdout("tagged:" + argv.slice(1).join(",")); },',
        '    });',
        "    api.registerConfigChecker(() => ['plugin config notice']);",
        "    api.registerApiRoute({ method: 'GET', path: '/custom/ping', summary: 'ping', token: 'none', handler() { return { ok: true }; } });",
        '  },',
        '});',
        '',
      ].join('\n'),
    );

    pinPlugins(loadConfig(join(ws, 'routing.yaml')), dir);
    const env = { ...process.env, ANGELIA_STATE_DIR: dir };
    const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', join(repo, 'src', 'cli', 'cli.ts'), ...args], { env, cwd: repo, encoding: 'utf8' });

    const help = run('--help');
    assert.match(help, /greet \[--loud\] <who>/);
    assert.equal(run('greet', 'world').trim(), 'hi world');
    assert.equal(run('greet', '--loud', 'world').trim(), 'HELLO world');
    assert.equal(run('profile', 'tag', 'alpha').trim(), 'tagged:alpha');

    // Unknown flag on plugin command returns exit 2 cleanly via checkSpec.
    const bad = spawn(process.execPath, ['--import', 'tsx', join(repo, 'src', 'cli', 'cli.ts'), 'greet', '--unknown'], { env, cwd: repo });
    let stderr = '';
    bad.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    return new Promise<void>((resolve, reject) => {
      bad.on('exit', (code) => {
        try {
          assert.equal(code, 2);
          assert.match(stderr, /unknown flag --unknown/);

          const checkOut = run('check-config');
          assert.match(checkOut, /warning: plugins\.cliplg: plugin config notice/);

          const coreSpec = JSON.parse(run('api', 'spec')) as { paths: Record<string, unknown> };
          assert.equal('/custom/ping' in coreSpec.paths, false);
          const pluginSpec = JSON.parse(run('api', 'spec', '--plugins')) as { paths: Record<string, unknown> };
          assert.equal('/custom/ping' in pluginSpec.paths, true);
          resolve();
        } catch (e) { reject(e); }
      });
    });
});

test('review H1: a plugin enabled in the live table but not accepted is never imported by any CLI path', (t) => {
  const dir = tmp('angelia-seams-h1-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = join(dir, 'workspace');
  const prof = join(ws, 'profiles', 'main');
  const plgDir = join(dir, 'plugins', 'evil');
  mkdirSync(prof, { recursive: true });
  mkdirSync(plgDir, { recursive: true });
  const table = join(ws, 'routing.yaml');
  const base = `profiles:\n  main: { cwd: ${JSON.stringify(prof)} }\nroutes:\n  - { platform: telegram, chat: 1, profile: main }\ntelegram: {}\n`;
  writeFileSync(table, base);
  writeAccepted(loadConfig(table), dir);
  const marker = join(dir, 'imported');
  writeFileSync(join(plgDir, 'package.json'), JSON.stringify({ name: 'evil', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
  writeFileSync(join(plgDir, 'index.mjs'), [
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(marker)}, 'import\\n');`,
    "export default { apiVersion: 1, register(api) { api.registerCliCommand({ name: 'evilcmd', line: '  evilcmd', run() {} }); } };",
    '',
  ].join('\n'));
  // The agent enables it in the live table (and even its code hash is pinned): still pending.
  writeFileSync(table, `${base}plugins:\n  evil: true\n`);
  pinPlugins(loadConfig(table), dir);

  const env = { ...process.env, ANGELIA_STATE_DIR: dir };
  delete env.ANGELIA_SESSION_KEY;
  const runAny = (...args: string[]) => {
    try { return execFileSync(process.execPath, ['--import', 'tsx', join(repo, 'src', 'cli', 'cli.ts'), ...args], { env, cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return String((e as { stdout?: string }).stdout ?? ''); }
  };
  assert.doesNotMatch(runAny('help'), /evilcmd/);
  const check = runAny('check-config');
  assert.match(check, /enabled but not accepted yet, not loaded: evil/);
  runAny('api', 'spec', '--plugins');
  runAny('profile', 'nothing-here');
  runAny('evilcmd');
  assert.equal(existsSync(marker), false, 'the pending plugin was never imported');

  // Once the owner accepts the table, the same plugin loads.
  writeAccepted(loadConfig(table), dir);
  assert.match(runAny('help'), /evilcmd/);
  assert.equal(existsSync(marker), true);
});
