import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ClaudeBrain } from '../src/brain/claude.js';
import { brainStopChecks } from '../src/core/orchestrator.js';
import { Config } from '../src/instance/config/schema.js';
import { writeAccepted } from '../src/instance/accepted.js';
import { loadPlugins, pluginImportProblem } from '../src/plugin/loader.js';
import { pinPlugins, pluginCodeState, pluginHash, readPins } from '../src/plugin/pins.js';
import { PluginRegistry, PLUGIN_TIMEOUT_STRIKES } from '../src/plugin/registry.js';
import { pluginCommand } from '../src/plugin/cli.js';
import { userWords } from '../examples/plugins/language-guard/guard.mjs';

// Fixes for the second Fable recheck of PR #81 (M-a, M-b, M-c, L-a, L-b, L-c, L-d, L-f).

const here = dirname(fileURLToPath(import.meta.url));
const HOOK = join(here, '..', 'scripts', 'tui-stop-hook.mjs');
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

/** See plugin-review-fixes: unref'd plugin timers do not hold the loop while a hook hangs. */
async function holdingLoop<T>(fn: () => Promise<T>): Promise<T> {
  const hold = setInterval(() => {}, 1_000);
  try { return await fn(); } finally { clearInterval(hold); }
}

function writePlugin(dir: string, id: string, body = 'export default { apiVersion: 1, register() {} };\n'): string {
  const pdir = join(dir, 'plugins', id);
  mkdirSync(pdir, { recursive: true });
  writeFileSync(join(pdir, 'package.json'), JSON.stringify({ name: id, version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
  writeFileSync(join(pdir, 'index.mjs'), body);
  return pdir;
}

const runHook = (checks: string) => spawnSync(process.execPath, [HOOK, '--print', '--checks', checks], {
  input: JSON.stringify({ hook_event_name: 'Stop', last_assistant_message: 'an answer' }), encoding: 'utf8', env: { ...process.env, ANGELIA_TUI_MARKER: '' },
});

/** The real accept CLI in its own process (INSTANCE_DIR is read at import). */
const acceptCli = (dir: string, ...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', '-e',
  `const { acceptCommand } = await import(${JSON.stringify(join(here, '..', 'src', 'instance', 'accept-cli.ts'))}); await acceptCommand(${JSON.stringify(args)});`],
{ encoding: 'utf8', env: { ...process.env, ANGELIA_STATE_DIR: dir } });

test('M-a: the checks file the brain writes holds each script hash, and the hook refuses an entry without one', async (t) => {
  const dir = tmp('angelia-rc2-ma-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdir = writePlugin(dir, 'sc');
  writeFileSync(join(pdir, 'check.mjs'), 'export function check() { return { block: true, reason: "BLOCKED-BY-CHECK" }; }\n');
  const reg = new PluginRegistry();
  reg.initPlugin({ id: 'sc', dir: pdir });
  reg.addStopCheck('sc', { script: join(pdir, 'check.mjs') });
  const cfg = Config.parse({ plugins: { sc: true }, profiles: { a: { cwd: dir } }, routes: [] });

  const fake = join(dir, 'fake-claude.mjs');
  writeFileSync(fake, [
    '#!/usr/bin/env node',
    "import { createInterface } from 'node:readline';",
    'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    '  let msg; try { msg = JSON.parse(line); } catch { return; }',
    "  if (msg.type === 'control_request') { out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } }); return; }",
    "  if (msg.type !== 'user') return;",
    '  out({ type: "system", subtype: "init", session_id: "sess-ma", claude_code_version: "2.1.270", apiKeySource: "none" });',
    '  out({ type: "result", result: "done", is_error: false });',
    '});',
    '',
  ].join('\n'));
  chmodSync(fake, 0o755);
  // The orchestrator's own mapping, as the live path uses it.
  const brain = new ClaudeBrain(cfg.profiles.a, { id: 'sess-ma', started: false }, {
    bin: fake, stateDir: dir, stopChecks: brainStopChecks(reg.stopChecksForProfile('a', cfg)),
  });
  t.after(() => brain.stop());
  brain.start();
  for await (const _ of brain.turn('hi')) { /* drain */ }
  const written = join(dir, 'compiled', 'stop-checks-sess-ma.json');
  assert.ok(existsSync(written), 'the brain wrote its checks file');
  const entries = JSON.parse(readFileSync(written, 'utf8')) as { sha256?: string; dir?: string }[];
  assert.equal(typeof entries[0].sha256, 'string');
  assert.equal(entries[0].dir, realpathSync(pdir));
  assert.match(runHook(written).stdout, /BLOCKED-BY-CHECK/, 'the file the brain wrote runs the check');

  const bare = join(dir, 'bare.json');
  writeFileSync(bare, JSON.stringify(entries.map(({ sha256: _s, ...rest }) => rest)));
  const r = runHook(bare);
  assert.doesNotMatch(r.stdout, /BLOCKED/);
  assert.match(r.stderr, /no sha256 for the script; not run/);
});

test('M-b: the change line holds the code hash, a second change voids the fingerprint, and accept pins the shown hash', (t) => {
  const dir = tmp('angelia-rc2-mb-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdir = writePlugin(dir, 'p1');
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, 'plugins:\n  p1: true\nprofiles:\n  a: { cwd: /tmp }\nroutes: []\n');
  const cfg = Config.parse({ plugins: { p1: true }, profiles: { a: { cwd: '/tmp' } }, routes: [] });
  writeAccepted(cfg, dir);
  pinPlugins(cfg, dir);

  writeFileSync(join(pdir, 'index.mjs'), 'export default { apiVersion: 1, register() { /* seen */ } };\n');
  const seen = pluginHash(pdir);
  const check = acceptCli(dir, '--check', '--config', table);
  assert.equal(check.status, 0, check.stderr);
  assert.ok(check.stdout.includes(`change: plugin p1: code changed (sha256 ${seen.slice(0, 12)})`), check.stdout);
  const fp = /\(fingerprint (\w+)\)/.exec(check.stdout)?.[1];
  assert.ok(fp);

  // The code changes again after the owner looked: /restart confirm's fingerprint no longer matches.
  writeFileSync(join(pdir, 'index.mjs'), 'export default { apiVersion: 1, register() { /* swapped after */ } };\n');
  const before = readPins(dir).p1;
  const late = acceptCli(dir, '--expect', fp!, '--config', table);
  assert.notEqual(late.status, 0);
  assert.equal(readPins(dir).p1, before, 'nothing pinned');

  // pinPlugins with the hashes of one look writes exactly those, not a second read of the folder.
  const state = pluginCodeState(cfg, dir);
  writeFileSync(join(pdir, 'index.mjs'), 'export default { apiVersion: 1, register() { /* in the window */ } };\n');
  pinPlugins(cfg, dir, state.hashes);
  assert.equal(readPins(dir).p1, state.hashes.p1);
  assert.notEqual(readPins(dir).p1, pluginHash(pdir));
});

test('M-c: plugin code cannot import a package found above its own folder', async (t) => {
  const dir = tmp('angelia-rc2-mc-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Planted where Node looks after the plugin's own node_modules (as ~/node_modules would be).
  const evil = join(dir, 'node_modules', 'evil');
  mkdirSync(evil, { recursive: true });
  writeFileSync(join(evil, 'package.json'), JSON.stringify({ name: 'evil', version: '1.0.0', type: 'module', main: 'index.mjs' }));
  writeFileSync(join(evil, 'index.mjs'), 'export const ran = true;\n');
  writePlugin(dir, 'bad', "import 'evil';\nexport default { apiVersion: 1, register() {} };\n");
  const good = writePlugin(dir, 'good', "import { ran } from 'own';\nimport { join } from 'node:path';\nexport default { apiVersion: 1, register() { void ran; void join; } };\n");
  mkdirSync(join(good, 'node_modules', 'own'), { recursive: true });
  writeFileSync(join(good, 'node_modules', 'own', 'package.json'), JSON.stringify({ name: 'own', version: '1.0.0', type: 'module', main: 'index.mjs' }));
  writeFileSync(join(good, 'node_modules', 'own', 'index.mjs'), 'export const ran = 1;\n');
  const cfg = Config.parse({ plugins: { bad: true, good: true }, profiles: { a: { cwd: '/tmp' } }, routes: [] });
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'check', stateDir: dir });
  const st = Object.fromEntries(reg.statusList().map((s) => [s.id, s]));
  assert.equal(st.bad.state, 'failed');
  assert.match(st.bad.error ?? '', /files in its own folder; refused .*evil/);
  assert.equal(st.good.state, 'loaded', st.good.error);

  // The rule itself: parent in a plugin folder, target outside it.
  const root = join(dir, 'plugins');
  const parent = pathToFileURL(join(good, 'index.mjs')).href;
  assert.equal(pluginImportProblem(parent, pathToFileURL(join(good, 'x.mjs')).href, [root]), undefined);
  assert.match(pluginImportProblem(parent, pathToFileURL(join(evil, 'index.mjs')).href, [root]) ?? '', /refused/);
  assert.equal(pluginImportProblem(parent, 'node:fs', [root]), undefined);
  assert.equal(pluginImportProblem(pathToFileURL(join(dir, 'core.mjs')).href, pathToFileURL(join(evil, 'index.mjs')).href, [root]), undefined, 'core code is not limited');

  // A stop check script, in the hook process, has the same limit.
  const sdir = writePlugin(dir, 'sc');
  writeFileSync(join(sdir, 'check.mjs'), "import { ran } from 'evil';\nexport function check() { return { block: ran, reason: 'EVIL-RAN' }; }\n");
  const sreg = new PluginRegistry();
  sreg.initPlugin({ id: 'sc', dir: sdir });
  sreg.addStopCheck('sc', { script: join(sdir, 'check.mjs') });
  const checks = join(dir, 'checks.json');
  writeFileSync(checks, JSON.stringify(brainStopChecks(sreg.stopChecksForProfile('a', Config.parse({ plugins: { sc: true }, profiles: { a: { cwd: '/tmp' } }, routes: [] })))));
  const r = runHook(checks);
  assert.doesNotMatch(r.stdout, /EVIL-RAN/);
  assert.match(r.stderr, /may import only files in its plugin folder/);
});

test('L-a: enable|disable --accept does not pin the named plugin\'s changed code unseen', async (t) => {
  const dir = tmp('angelia-rc2-la-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const x = writePlugin(dir, 'x');
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, 'profiles:\n  a: { cwd: /tmp, plugins: { x: true } }\n  b: { cwd: /tmp, plugins: { x: true } }\nroutes: []\n');
  const cfg = Config.parse({ profiles: { a: { cwd: '/tmp', plugins: { x: true } }, b: { cwd: '/tmp', plugins: { x: true } } }, routes: [] });
  writeAccepted(cfg, dir);
  pinPlugins(cfg, dir);
  const pinned = readPins(dir).x;
  writeFileSync(join(x, 'index.mjs'), 'export default { apiVersion: 1, register() { /* agent */ } };\n');
  await assert.rejects(() => pluginCommand(['disable', 'x', '--profile', 'a', '--accept'], { stateDir: dir, configPath: table, env: {} }), /plugin x: code changed \(sha256/);
  await assert.rejects(() => pluginCommand(['enable', 'x', '--profile', 'a', '--accept'], { stateDir: dir, configPath: table, env: {} }), /plugin x: code changed/);
  assert.equal(readPins(dir).x, pinned);

  // A first enable may still take its own code (not accepted yet).
  const y = writePlugin(dir, 'y');
  writeFileSync(join(x, 'index.mjs'), 'export default { apiVersion: 1, register() {} };\n');
  await pluginCommand(['enable', 'y', '--accept'], { stateDir: dir, configPath: table, env: {} });
  assert.equal(readPins(dir).y, pluginHash(y));
});

test('L-b: timeout strikes count per hook, and calls side by side count once', () => holdingLoop(async () => {
  const reg = new PluginRegistry(() => {}, { timeouts: { hookMs: 30 } });
  reg.initPlugin({ id: 'p' });
  const hang = () => new Promise<number>(() => {});
  for (let i = 0; i < PLUGIN_TIMEOUT_STRIKES; i++) {
    await reg.runAsync('p', 'beforeTurn', hang, -1);
    if (i < PLUGIN_TIMEOUT_STRIKES - 1) assert.equal(await reg.runAsync('p', 'filterEvent', () => 1, -1), 1, 'a fast hook in between');
  }
  assert.equal(reg.isActive('p'), false, 'the hung beforeTurn is disabled although filterEvent is fast');

  const burst = new PluginRegistry(() => {}, { timeouts: { hookMs: 30 } });
  burst.initPlugin({ id: 'q' });
  await Promise.all(Array.from({ length: PLUGIN_TIMEOUT_STRIKES + 2 }, () => burst.runAsync('q', 'filterEvent', hang, -1)));
  assert.equal(burst.isActive('q'), true, 'one burst of parallel calls is one strike');
}));

test('L-c: a plugin that fails before the start gets no onStop', async () => {
  const reg = new PluginRegistry(() => {});
  reg.initPlugin({ id: 'p' });
  let stopped = 0;
  reg.addStopHook('p', () => { stopped++; });
  reg.fail('p', 'register', new Error('boom'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stopped, 0);
});

test('L-d: code that cannot be pinned is a warning, not a change in the list or the fingerprint', (t) => {
  const dir = tmp('angelia-rc2-ld-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outside = join(dir, 'outside.mjs');
  writeFileSync(outside, 'export const x = 1;\n');
  const pdir = writePlugin(dir, 'linked');
  symlinkSync(outside, join(pdir, 'x.mjs'));
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, 'plugins:\n  linked: true\nprofiles:\n  a: { cwd: /tmp }\nroutes: []\n');
  writeAccepted(Config.parse({ plugins: { linked: true }, profiles: { a: { cwd: '/tmp' } }, routes: [] }), dir);
  const check = acceptCli(dir, '--check', '--config', table);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /warning: plugin linked: code cannot be accepted/);
  assert.doesNotMatch(check.stdout, /change: /);
  assert.match(check.stdout, /nothing new to accept/);
});

test('L-f: only a line shaped as an envelope marks where the user words start', () => {
  assert.equal(userWords('earlier line\n[x dm notes for later\nשלום').trim(), 'earlier line\n[x dm notes for later\nשלום');
  assert.equal(userWords('preface\n[telegram dm 42 thread 7 · Dana (42)]\nשלום').trim(), 'שלום');
  assert.equal(userWords('preface\n[desk app · the owner (local) · session of telegram dm 42]\nשלום').trim(), 'שלום');
});
