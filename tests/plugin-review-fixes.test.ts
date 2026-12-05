import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Orchestrator } from '../src/core/orchestrator.js';
import { Config } from '../src/instance/config/schema.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { pinPlugins } from '../src/plugin/pins.js';
import { PluginRegistry } from '../src/plugin/registry.js';
import type { DaemonRuntime } from '../src/plugin/types.js';

// Fixes for the Fable review of PR #81 (H2, M2, M3, M4, M5, M7, L1, L6, L8).

const here = dirname(fileURLToPath(import.meta.url));
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const FAKE = join(here, 'fake-claude.mjs');
const FAST = { startMs: 200, hookMs: 200 };

/** Plugin time limits are unref'd timers (they must not keep the daemon alive). While a test awaits a
 *  hook that never settles, nothing else holds the event loop (seen on CI), and node --test would end
 *  the test as still pending: a ref'd interval holds it for the test, cleared in finally. */
async function holdingLoop<T>(fn: () => Promise<T>): Promise<T> {
  const hold = setInterval(() => {}, 1_000);
  try { return await fn(); } finally { clearInterval(hold); }
}

function writePlugin(dir: string, id: string, body: string): string {
  const pdir = join(dir, 'plugins', id);
  mkdirSync(pdir, { recursive: true });
  writeFileSync(join(pdir, 'package.json'), JSON.stringify({ name: id, version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
  writeFileSync(join(pdir, 'index.mjs'), body);
  return pdir;
}

/** stream-json Claude whose answer is its own argv as JSON. */
function echoClaude(dir: string): string {
  const file = join(dir, 'echo-claude.mjs');
  writeFileSync(file, [
    '#!/usr/bin/env node',
    "import { createInterface } from 'node:readline';",
    'const at = (f) => process.argv.indexOf(f);',
    'const sid = at("--session-id") >= 0 ? process.argv[at("--session-id") + 1] : process.argv[at("--resume") + 1];',
    'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'let inited = false;',
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    "  if (msg.type === 'control_request') { out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } }); return; }",
    "  if (msg.type !== 'user') return;",
    '  if (!inited) { inited = true; out({ type: "system", subtype: "init", session_id: sid, apiKeySource: "none", claude_code_version: "2.1.270" }); }',
    '  out({ type: "result", subtype: "success", is_error: false, result: JSON.stringify({ argv: process.argv.slice(2), pid: process.pid }) });',
    '});',
    '',
  ].join('\n'));
  chmodSync(file, 0o755);
  return file;
}

function runtime(dir: string, cfg: Config): DaemonRuntime {
  return {
    cfg, stateDir: dir, workspaceDir: join(dir, 'ws'), configPath: join(dir, 'routing.yaml'), apiSocket: join(dir, 's'), apiToken: 't',
    log: () => {}, notifyOwner: async () => true, emitEvent: () => {}, routed: () => false, profileFor: () => undefined,
    send: async () => {}, turn: async () => ({}) as never, command: async () => ({}) as never,
  } as unknown as DaemonRuntime;
}

const inbound = (chat: string, text: string) => ({ platform: 'telegram' as const, chat, sender: '9', text, isGroup: false, mentioned: true, media: [] });

test('H2: a register, onStart or beforeTurn that never settles disables only that plugin, and the chat answers', (t) => holdingLoop(async () => {
  const dir = tmp('angelia-rv-h2-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'prof');
  mkdirSync(prof);
  writePlugin(dir, 'hang-reg', 'export default { apiVersion: 1, register() { return new Promise(() => {}); } };\n');
  writePlugin(dir, 'hang-import', 'await new Promise(() => {});\nexport default { apiVersion: 1, register() {} };\n');
  writePlugin(dir, 'hang-start', 'export default { apiVersion: 1, register(api) { api.onStart(() => new Promise(() => {})); } };\n');
  writePlugin(dir, 'hang-turn', 'export default { apiVersion: 1, register(api) { api.registerTurnHook({ beforeTurn: () => new Promise(() => {}), afterTurn: () => new Promise(() => {}) }); api.registerBrainHook({ onBrainEvent: () => new Promise(() => {}) }); } };\n');
  writePlugin(dir, 'fine', 'export default { apiVersion: 1, register(api) { api.registerTurnHook({ beforeTurn() { return { preface: "FINE-PREFACE" }; } }); } };\n');
  const cfg = Config.parse({
    plugins: { 'hang-reg': true, 'hang-import': true, 'hang-start': true, 'hang-turn': true, fine: true },
    profiles: { a: { cwd: prof } },
    routes: [{ platform: 'telegram', chat: '1', profile: 'a' }],
    telegram: {},
  });
  const started = Date.now();
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'daemon', stateDir: dir, timeouts: FAST });
  assert.ok(Date.now() - started < 5_000, 'loading did not wait on the hung plugins');
  const st = Object.fromEntries(reg.statusList().map((s) => [s.id, s]));
  assert.equal(st['hang-reg'].state, 'failed');
  assert.match(st['hang-reg'].error ?? '', /register did not finish within 200 ms/);
  assert.equal(st['hang-import'].state, 'failed');
  assert.match(st['hang-import'].error ?? '', /import did not finish/);

  await reg.startAll(runtime(dir, cfg));
  assert.equal(reg.isActive('hang-start'), false, 'a hung onStart is disabled, startup goes on');

  const sent: string[] = [];
  const orch = new Orchestrator(cfg, { telegram: { send: async (_c, text) => { sent.push(text); } } }, { stateDir: dir, bins: { 'claude-code': FAKE }, plugins: reg });
  t.after(async () => { await orch.shutdown(); });
  await orch.handle(inbound('1', 'hello after hang'));
  // Recheck L4: one timeout gives the fallback; three in a row disable the plugin.
  assert.equal(reg.isActive('hang-turn'), true);
  await orch.handle(inbound('1', 'hang two'));
  await orch.handle(inbound('1', 'hang three'));
  assert.equal(reg.isActive('hang-turn'), false);
  assert.ok(sent.some((s) => s.includes('hello after hang') && s.includes('FINE-PREFACE')), sent.join('\n'));
  assert.equal(reg.isActive('fine'), true);
}));

test('M2: a plugin platform is asked only for its own keys, and a bad answer disables it instead of throwing', async (t) => {
  const dir = tmp('angelia-rv-m2-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'prof');
  mkdirSync(prof);
  const log = join(dir, 'asked.log');
  writePlugin(dir, 'greedy', [
    "import { appendFileSync } from 'node:fs';",
    'export default { apiVersion: 1, register(api) {',
    '  api.registerPlatform({ id: "room", resolveRoute(key) {',
    `    appendFileSync(${JSON.stringify(log)}, key + "\\n");`,
    '    if (key === "room:ghost") return { platform: "room", chat: "ghost", profile: "nobody", allow_from: ["*"], owners: [] };',
    '    return { platform: "room", chat: key.split(":")[1], profile: "a", allow_from: ["*"], owners: [] };',
    '  } });',
    '  api.registerPlatform({ id: "liar", resolveRoute(key) { return { platform: "telegram", chat: "1", profile: "a", allow_from: ["*"], owners: [] }; } });',
    '} };',
    '',
  ].join('\n'));
  const cfg = Config.parse({ plugins: { greedy: true }, profiles: { a: { cwd: prof } }, routes: [], telegram: {} });
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'daemon', stateDir: dir });
  const orch = new Orchestrator(cfg, {}, { stateDir: dir, plugins: reg });
  t.after(async () => { await orch.shutdown(); });

  assert.equal(orch.routed('telegram:77'), false);
  assert.equal(orch.routed('whatsapp:1@g.us'), false);
  assert.equal(orch.routed('room:alpha'), true);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['room:alpha'], 'never asked about a core chat');

  assert.doesNotThrow(() => orch.routed('room:ghost'));
  assert.equal(orch.routed('room:ghost'), false);
  assert.equal(reg.isActive('greedy'), false, 'unknown profile disables the plugin');
  assert.match(reg.statusList()[0].error ?? '', /unknown profile "nobody"/);
});

test('M2: a platform that answers for another platform is disabled', async () => {
  const reg = new PluginRegistry();
  reg.initPlugin({ id: 'p' });
  reg.addPlatform('p', { id: 'liar', resolveRoute: () => ({ platform: 'telegram', chat: '1', profile: 'a', allow_from: ['*'], owners: [] }) as never });
  const cfg = Config.parse({ profiles: { a: { cwd: tmpdir() } }, routes: [] });
  assert.equal(reg.resolvePlatform('liar:1', cfg), undefined);
  assert.equal(reg.isActive('p'), false);
});

test('M3: turn and brain hooks run only where the plugin is on (profile, or the whole instance)', async () => {
  const cfg = Config.parse({
    plugins: { everywhere: true, killed: false },
    profiles: {
      on: { cwd: tmpdir(), plugins: { local: { level: 2 }, killed: true } },
      off: { cwd: tmpdir(), plugins: { everywhere: false } },
      plain: { cwd: tmpdir() },
    },
    routes: [],
  });
  const reg = new PluginRegistry();
  const seen: string[] = [];
  for (const id of ['local', 'everywhere', 'killed']) {
    reg.initPlugin({ id });
    reg.addTurnHook(id, { beforeTurn: (ctx) => { seen.push(`${id}@${ctx.profileName}:${JSON.stringify(ctx.config)}`); } });
    reg.addBrainHook(id, { beforeLaunch: (ctx) => { seen.push(`launch ${id}@${ctx.profileName}`); } });
  }
  for (const profileName of ['on', 'off', 'plain']) {
    await reg.runBeforeTurn(cfg, { profileName } as never);
    await reg.runBeforeLaunch(cfg, { profileName } as never);
  }
  assert.deepEqual(seen.sort(), [
    'everywhere@on:{}', 'everywhere@plain:{}', 'launch everywhere@on', 'launch everywhere@plain', 'launch local@on', 'local@on:{"level":2}',
  ]);
});

test('M4: a system override from beforeTurn is added to the self prompt and does not leak into the next turn', async (t) => {
  const dir = tmp('angelia-rv-m4-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'prof');
  mkdirSync(prof);
  writePlugin(dir, 'sys', 'export default { apiVersion: 1, register(api) { api.registerTurnHook({ beforeTurn(ctx) { if (ctx.text.includes("WITHSYS")) return { system: "PLUGIN-SYSTEM" }; } }); } };\n');
  const cfg = Config.parse({ plugins: { sys: true }, profiles: { a: { cwd: prof } }, routes: [{ platform: 'telegram', chat: '1', profile: 'a' }], telegram: {} });
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'daemon', stateDir: dir });
  const sent: string[] = [];
  const orch = new Orchestrator(cfg, { telegram: { send: async (_c, text) => { sent.push(text); } } }, {
    stateDir: dir, bins: { 'claude-code': echoClaude(dir) }, plugins: reg, selfPrompt: () => 'SELF-PROMPT',
  });
  t.after(async () => { await orch.shutdown(); });
  const systemOf = () => {
    const { argv } = JSON.parse(sent.at(-1)!) as { argv: string[] };
    const at = argv.indexOf('--append-system-prompt');
    return at >= 0 ? argv[at + 1] : '';
  };
  await orch.handle(inbound('1', 'WITHSYS one'));
  assert.equal(systemOf(), 'SELF-PROMPT\n\nPLUGIN-SYSTEM');
  await orch.handle(inbound('1', 'plain two'));
  assert.equal(systemOf(), 'SELF-PROMPT', 'the brain started again without the override');
  const pidTwo = (JSON.parse(sent.at(-1)!) as { pid: number }).pid;
  await orch.handle(inbound('1', 'plain three'));
  assert.equal((JSON.parse(sent.at(-1)!) as { pid: number }).pid, pidTwo, 'no restart when nothing changed');
});

test('M5: plugin code loads only when it matches the hash pinned when the owner accepted it', async (t) => {
  const dir = tmp('angelia-rv-m5-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdir = writePlugin(dir, 'pinned', 'export default { apiVersion: 1, register() {} };\n');
  const cfg = Config.parse({ plugins: { pinned: true }, profiles: { a: { cwd: tmpdir() } }, routes: [] });

  let reg = await loadPlugins(cfg, { mode: 'check', stateDir: dir });
  assert.match(reg.statusList()[0].error ?? '', /never accepted/);

  pinPlugins(cfg, dir);
  reg = await loadPlugins(cfg, { mode: 'check', stateDir: dir });
  assert.equal(reg.isActive('pinned'), true);

  writeFileSync(join(pdir, 'index.mjs'), 'export default { apiVersion: 1, register() { /* swapped */ } };\n');
  reg = await loadPlugins(cfg, { mode: 'check', stateDir: dir });
  assert.equal(reg.isActive('pinned'), false);
  assert.match(reg.statusList()[0].error ?? '', /code changed since the owner accepted it/);
});

test('L1: a status provider cannot overwrite id, state or error', () => {
  const reg = new PluginRegistry();
  reg.initPlugin({ id: 'p' });
  reg.addStatusProvider('p', () => ({ id: 'other', state: 'loaded', error: 'fake', rooms: 3 }));
  const [s] = reg.statusList();
  assert.equal(s.id, 'p');
  assert.equal(s.state, 'loaded');
  assert.equal(s.error, undefined);
  assert.deepEqual((s as { detail?: unknown }).detail, { id: 'other', state: 'loaded', error: 'fake', rooms: 3 });
});

test('L6: a platform registered in onStart has a sender, and a failed plugin loses it', async (t) => {
  const dir = tmp('angelia-rv-l6-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prof = join(dir, 'prof');
  mkdirSync(prof);
  const cfg = Config.parse({ profiles: { a: { cwd: prof } }, routes: [] });
  const reg = new PluginRegistry();
  reg.initPlugin({ id: 'late' });
  const got: string[] = [];
  const orch = new Orchestrator(cfg, {}, { stateDir: dir, plugins: reg });
  t.after(async () => { await orch.shutdown(); });
  reg.addPlatform('late', {
    id: 'late',
    sender: { send: async (chat, text) => { got.push(`${chat}:${text}`); } },
    resolveRoute: (key) => ({ platform: 'late', chat: key.slice(5), profile: 'a', allow_from: ['*'], owners: [] }) as never,
  });
  await orch.notify('late:1', 'hello');
  assert.deepEqual(got, ['1:hello']);
  reg.fail('late', 'test', new Error('gone'), { alert: false });
  await orch.notify('late:1', 'after').catch(() => {});
  assert.deepEqual(got, ['1:hello']);
});

test('L8: a plugin that stays broken alerts once across restarts; a clean load clears it', async (t) => {
  const dir = tmp('angelia-rv-l8-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'compiled', 'plugin-alerts.json');
  const alerts: string[] = [];
  const boot = (fail: string | undefined) => {
    const reg = new PluginRegistry(() => {}, { alertStateFile: file });
    reg.initPlugin({ id: 'p' });
    if (fail) reg.fail('p', 'load', new Error(fail));
    reg.setOwnerAlert((id, error) => { alerts.push(`${id}:${error}`); });
  };
  boot('boom');
  boot('boom');
  assert.deepEqual(alerts, ['p:boom']);
  boot('other');
  assert.deepEqual(alerts, ['p:boom', 'p:other'], 'a new error alerts again');
  boot(undefined);
  boot('other');
  assert.deepEqual(alerts, ['p:boom', 'p:other', 'p:other'], 'after a clean load the same error alerts again');
});

test('M7: the daemon installs its process error handlers before any plugin loads', () => {
  const src = readFileSync(join(here, '..', 'src', 'daemon', 'daemon.ts'), 'utf8');
  const handler = src.indexOf("process.on('unhandledRejection'");
  const load = src.indexOf('await loadPlugins(');
  assert.ok(handler > 0 && load > 0);
  assert.ok(handler < load, 'unhandledRejection handler comes before loadPlugins');
  assert.ok(src.indexOf("process.on('uncaughtException'") < load);
});
