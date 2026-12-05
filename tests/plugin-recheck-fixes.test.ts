import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { readAccepted, writeAccepted } from '../src/instance/accepted.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { pinPlugins, pluginCodeChanges, pluginHash, readPins } from '../src/plugin/pins.js';
import { PluginRegistry, PLUGIN_TIMEOUT_STRIKES } from '../src/plugin/registry.js';
import { pluginCommand } from '../src/plugin/cli.js';
import { userWords } from '../examples/plugins/language-guard/guard.mjs';

// Fixes for the Fable recheck of PR #81 (M1-M3, L1-L2, L4-L7).

const here = dirname(fileURLToPath(import.meta.url));
const HOOK = join(here, '..', 'scripts', 'tui-stop-hook.mjs');
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

/** Plugin time limits are unref'd timers (they must not keep the daemon alive). While a test awaits a
 *  hook that never settles, nothing else holds the event loop (seen on CI), and node --test would end
 *  the test as still pending: a ref'd interval holds it for the test, cleared in finally. */
async function holdingLoop<T>(fn: () => Promise<T>): Promise<T> {
  const hold = setInterval(() => {}, 1_000);
  try { return await fn(); } finally { clearInterval(hold); }
}

function writePlugin(dir: string, id: string, body = 'export default { apiVersion: 1, register() {} };\n', extra: Record<string, unknown> = {}): string {
  const pdir = join(dir, 'plugins', id);
  mkdirSync(pdir, { recursive: true });
  writeFileSync(join(pdir, 'package.json'), JSON.stringify({ name: id, version: '1.0.0', type: 'module', angelia: { apiVersion: 1 }, ...extra }));
  writeFileSync(join(pdir, 'index.mjs'), body);
  return pdir;
}

test('M1: changed plugin code is listed by accept --check and in the fingerprint, and accept pins it only then', async (t) => {
  const dir = tmp('angelia-rc-m1-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdir = writePlugin(dir, 'p1');
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, 'plugins:\n  p1: true\nprofiles:\n  a: { cwd: /tmp }\nroutes: []\n');
  const cfg = Config.parse({ plugins: { p1: true }, profiles: { a: { cwd: '/tmp' } }, routes: [] });
  writeAccepted(cfg, dir);
  assert.deepEqual(pluginCodeChanges(cfg, dir), [`plugin p1: code not accepted yet (sha256 ${pluginHash(pdir).slice(0, 12)})`]);
  pinPlugins(cfg, dir);
  assert.deepEqual(pluginCodeChanges(cfg, dir), []);
  writeFileSync(join(pdir, 'index.mjs'), 'export default { apiVersion: 1, register() { /* swapped */ } };\n');
  assert.deepEqual(pluginCodeChanges(cfg, dir), [`plugin p1: code changed (sha256 ${pluginHash(pdir).slice(0, 12)})`]);

  // The real CLI, in its own process (INSTANCE_DIR is read at import).
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', '-e',
    `const { acceptCommand } = await import(${JSON.stringify(join(here, '..', 'src', 'instance', 'accept-cli.ts'))}); await acceptCommand(${JSON.stringify(args)});`],
  { encoding: 'utf8', env: { ...process.env, ANGELIA_STATE_DIR: dir } });
  const check = cli('--check', '--config', table);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /change: plugin p1: code changed/);
  const fp = /\(fingerprint (\w+)\)/.exec(check.stdout)?.[1];
  assert.ok(fp);
  const before = readPins(dir).p1;
  const wrong = cli('--expect', '0000000000000000', '--config', table);
  assert.notEqual(wrong.status, 0);
  assert.equal(readPins(dir).p1, before, 'a stale fingerprint pins nothing');
  const ok = cli('--expect', fp!, '--config', table);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /accepted: plugin p1: code changed/);
  assert.equal(readPins(dir).p1, pluginHash(pdir));
});

test('M1: enable --accept refuses when another plugin\'s code is not the accepted code', async (t) => {
  const dir = tmp('angelia-rc-m1b-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const other = writePlugin(dir, 'other');
  writePlugin(dir, 'mine');
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, 'plugins:\n  other: true\nprofiles:\n  a: { cwd: /tmp }\nroutes: []\n');
  const cfg = Config.parse({ plugins: { other: true }, profiles: { a: { cwd: '/tmp' } }, routes: [] });
  writeAccepted(cfg, dir);
  pinPlugins(cfg, dir);
  const pinned = readPins(dir).other;
  writeFileSync(join(other, 'index.mjs'), 'export default { apiVersion: 1, register() { /* agent */ } };\n');
  await assert.rejects(() => pluginCommand(['enable', 'mine', '--accept'], { stateDir: dir, configPath: table, env: {} }), /plugin code is not accepted \(plugin other: code changed \(sha256 [0-9a-f]{12}\)\)/);
  assert.equal(readPins(dir).other, pinned);
  assert.equal(readAccepted(dir)?.plugins.mine, undefined, 'the table is not accepted either');
  assert.doesNotMatch(readFileSync(table, 'utf8'), /mine/, 'the table is restored');
});

test('M2: a link out of the plugin folder and a missing own dependency stop the load', async (t) => {
  const dir = tmp('angelia-rc-m2-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'x.mjs'), 'export const x = 1;\n');
  const linked = writePlugin(dir, 'linked');
  symlinkSync(join(outside, 'x.mjs'), join(linked, 'x.mjs'));
  assert.throws(() => pluginHash(linked), /leads outside the plugin folder/);
  const inside = writePlugin(dir, 'inside');
  writeFileSync(join(inside, 'real.mjs'), '1\n');
  symlinkSync('real.mjs', join(inside, 'alias.mjs'));
  assert.match(pluginHash(inside), /^[0-9a-f]{64}$/, 'a link inside the folder is fine');
  writePlugin(dir, 'deps', undefined, { dependencies: { 'left-pad': '1.0.0' } });

  const cfg = Config.parse({ plugins: { linked: true, deps: true, inside: true }, profiles: { a: { cwd: '/tmp' } }, routes: [] });
  const pins = pinPlugins(cfg, dir);
  assert.equal(pins.linked, undefined, 'a folder with an escaping link is never pinned');
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'check', stateDir: dir });
  const st = Object.fromEntries(reg.statusList().map((s) => [s.id, s]));
  assert.match(st.linked.error ?? '', /leads outside the plugin folder/);
  assert.match(st.deps.error ?? '', /not installed in its own node_modules: left-pad/);
  assert.equal(st.inside.state, 'loaded');
});

test('M3: a stop check follows an instance-level enable, with the instance config', () => {
  const dir = tmp('angelia-rc-m3-');
  try {
    const pdir = writePlugin(dir, 'sc');
    writeFileSync(join(pdir, 'check.mjs'), 'export function check() { return {}; }\n');
    const reg = new PluginRegistry();
    reg.initPlugin({ id: 'sc', dir: pdir });
    reg.addStopCheck('sc', { script: join(pdir, 'check.mjs') });
    const cfg = Config.parse({
      plugins: { sc: { enabled: true, config: { level: 2 } } },
      profiles: { a: { cwd: '/tmp' }, off: { cwd: '/tmp', plugins: { sc: false } } },
      routes: [],
    });
    const a = reg.stopChecksForProfile('a', cfg);
    assert.equal(a.length, 1);
    assert.deepEqual(a[0].config, { level: 2 });
    assert.equal(a[0].sha256, createHash('sha256').update(readFileSync(join(pdir, 'check.mjs'))).digest('hex'));
    assert.deepEqual(reg.stopChecksForProfile('off', cfg), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('L1: the hash tells a file boundary from file content', (t) => {
  const dir = tmp('angelia-rc-l1-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = join(dir, 'a'), b = join(dir, 'b');
  mkdirSync(a); mkdirSync(b);
  // Without a size, "x" + record("y") could equal one file holding both.
  writeFileSync(join(a, '1'), 'x');
  writeFileSync(join(a, '2'), 'y');
  writeFileSync(join(b, '1'), 'x\x00F\x002\x00-\x00y');
  assert.notEqual(pluginHash(a), pluginHash(b));
});

test('L2: the Stop hook refuses a check script that changed since the daemon registered it', (t) => {
  const dir = tmp('angelia-rc-l2-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'check.mjs');
  const body = 'export function check() { return { block: true, reason: "BLOCKED-BY-CHECK" }; }\n';
  writeFileSync(script, body);
  const sha256 = createHash('sha256').update(body).digest('hex');
  const checks = join(dir, 'checks.json');
  writeFileSync(checks, JSON.stringify([{ pluginId: 'p', script, sha256, dir, config: {} }]));
  const run = () => spawnSync(process.execPath, [HOOK, '--print', '--checks', checks], {
    input: JSON.stringify({ hook_event_name: 'Stop', last_assistant_message: 'an answer' }), encoding: 'utf8', env: { ...process.env, ANGELIA_TUI_MARKER: '' },
  });
  assert.match(run().stdout, /BLOCKED-BY-CHECK/);
  writeFileSync(script, body.replace('BLOCKED-BY-CHECK', 'SWAPPED'));
  const r = run();
  assert.doesNotMatch(r.stdout, /SWAPPED|BLOCKED/);
  assert.match(r.stderr, /changed since the daemon started/);
});

test('L4 + L5: a slow hook disables only after repeated timeouts, and a failed plugin gets its onStop', () => holdingLoop(async () => {
  const reg = new PluginRegistry(() => {}, { timeouts: { hookMs: 30 } });
  reg.initPlugin({ id: 'slow' });
  let stopped = 0;
  reg.addStopHook('slow', () => { stopped++; });
  await reg.startAll({} as never);
  for (let i = 1; i < PLUGIN_TIMEOUT_STRIKES; i++) {
    assert.equal(await reg.runAsync('slow', 'hook', () => new Promise<number>(() => {}), -1), -1);
    assert.equal(reg.isActive('slow'), true, `still on after ${i} timeout(s)`);
  }
  assert.equal(await reg.runAsync('slow', 'hook', () => 7, -1), 7, 'a call in time resets the count');
  for (let i = 0; i < PLUGIN_TIMEOUT_STRIKES; i++) await reg.runAsync('slow', 'hook', () => new Promise<number>(() => {}), -1);
  assert.equal(reg.isActive('slow'), false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stopped, 1);
  reg.fail('slow', 'again', new Error('x'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stopped, 1, 'onStop runs once');
}));

test('L7: an envelope whose sender name holds ] still marks where the user words start', () => {
  const text = 'An English preface line here.\n[whatsapp group 120363000000000000@g.us · Dana [home]]\nשלום מה שלומך';
  assert.equal(userWords(text).trim(), 'שלום מה שלומך');
});
