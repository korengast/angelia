import { test } from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config, effectiveProfile } from '../src/instance/config/schema.js';
import { loadConfig } from '../src/instance/config/load.js';
import { tableChanges, tablePath, writeAccepted } from '../src/instance/accepted.js';
import { switchBackend } from '../src/instance/switch-backend.js';

/** A table with one profile under `name`, accepted as it stands. */
function setup(name: string) {
  const dir = mkdtempSync(join(tmpdir(), 'switch-'));
  const path = join(dir, 'routing.yaml');
  writeFileSync(path, `profiles:\n  ${JSON.stringify(name)}: {cwd: ${dir}, model: some-model}\nroutes:\n  - {platform: telegram, chat: 1, profile: ${JSON.stringify(name)}}\ntelegram: {}\n`);
  const instance = join(dir, 'instance');
  const cfg = loadConfig(path);
  writeAccepted(cfg, instance);
  return { path, cfg, instance };
}

for (const name of ['יומן-מטבח-ביתי', "it's", 'a/b']) {
  test(`/backend switches a profile named ${JSON.stringify(name)} without counting its own change as someone else's`, () => {
    const s = setup(name);
    switchBackend({ table: s.path, cfg: s.cfg, profile: name, backend: 'pi', instance: s.instance });
    assert.match(readFileSync(s.path, 'utf8'), /backend: pi/);
  });
}

test('tablePath writes each part as the change list writes it', () => {
  const was = loadConfig(setup('x').path);
  const now = structuredClone(was);
  now.profiles["it's"] = { ...was.profiles.x };
  now.profiles['יומן'] = { ...was.profiles.x };
  const lines = tableChanges(was, now);
  assert.ok(lines.some((l) => l.startsWith(`${tablePath('profiles', "it's")}: `)), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith(`${tablePath('profiles', 'יומן')}: `)), 'Hebrew is shown as it is');
  assert.equal(tablePath('profiles', 'a\nb'), 'profiles."a\\nb"', 'a line break is never shown raw');
  assert.equal(tablePath('profiles', 'a‏b'), 'profiles."a‏b"', 'nor a bidi mark');
});

test('/backend keeps the old CLI\'s model, effort and bin under backends:, and a switch back puts them on again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'switch-'));
  const path = join(dir, 'routing.yaml');
  writeFileSync(path, `profiles:\n  a:\n    cwd: ${dir}\n    model: claude-opus-5-5\n    effort: high\n    bin: /Users/example/bin/claude\n    tui: true\nroutes:\n  - {platform: telegram, chat: 1, profile: a}\ntelegram: {}\n`);
  const instance = join(dir, 'instance');
  const cfg = loadConfig(path);
  writeAccepted(cfg, instance);
  const away = switchBackend({ table: path, cfg, profile: 'a', backend: 'pi', instance });
  assert.deepEqual(away.removed, ['model: claude-opus-5-5', 'effort: high', 'bin: /Users/example/bin/claude', 'tui: true']);
  assert.deepEqual(away.restored, []);
  let text = readFileSync(path, 'utf8');
  assert.match(text, /backend: pi/);
  assert.doesNotMatch(text, /^    model:/m);
  assert.deepEqual(cfg.profiles.a.backends, { 'claude-code': { model: 'claude-opus-5-5', effort: 'high', bin: '/Users/example/bin/claude', tui: true } });
  assert.equal(cfg.profiles.a.model, undefined);
  // The owner picks a pi model by hand meanwhile: it is pi's, and goes under backends.pi on the way back.
  writeFileSync(path, text.replace('backend: pi', 'backend: pi\n    model: anthropic/claude-sonnet-5-5'));
  writeAccepted(loadConfig(path), instance);
  const back = switchBackend({ table: path, cfg, profile: 'a', backend: 'claude-code', instance });
  assert.deepEqual(back.removed, ['model: anthropic/claude-sonnet-5-5']);
  assert.deepEqual(back.restored, ['model: claude-opus-5-5', 'effort: high', 'bin: /Users/example/bin/claude', 'tui: true']);
  text = readFileSync(path, 'utf8');
  assert.match(text, /backend: claude-code/);
  assert.equal(cfg.profiles.a.model, 'claude-opus-5-5');
  assert.equal(cfg.profiles.a.effort, 'high');
  assert.equal(cfg.profiles.a.bin, '/Users/example/bin/claude');
  assert.equal(cfg.profiles.a.tui, true);
  assert.deepEqual(cfg.profiles.a.backends, { pi: { model: 'anthropic/claude-sonnet-5-5' } }, 'the spent entry is gone, pi\'s is kept');
  // Back to pi: its model returns, and the claude-code entry is written fresh from the profile as it is now.
  const again = switchBackend({ table: path, cfg, profile: 'a', backend: 'pi', instance });
  assert.deepEqual(again.restored, ['model: anthropic/claude-sonnet-5-5']);
  assert.equal(cfg.profiles.a.model, 'anthropic/claude-sonnet-5-5');
  assert.deepEqual(Object.keys(cfg.profiles.a.backends ?? {}), ['claude-code']);
  assert.equal(loadConfig(path).profiles.a.model, 'anthropic/claude-sonnet-5-5', 'the table loads: check-config accepts backends:');
});

test('/backend with nothing to keep writes no backends: key, and a profile with none switches as before', () => {
  const s = setup('plain');
  writeFileSync(s.path, readFileSync(s.path, 'utf8').replace(', model: some-model', ''));
  const cfg = loadConfig(s.path);
  writeAccepted(cfg, s.instance);
  const r = switchBackend({ table: s.path, cfg, profile: 'plain', backend: 'codex', instance: s.instance });
  assert.deepEqual(r, { removed: [], restored: [], notes: r.notes });
  assert.doesNotMatch(readFileSync(s.path, 'utf8'), /backends:/);
});

test('/backend looks for a CLI through the bin kept under backends:, so a CLI reachable only that way counts as installed', async () => {
  const { backendBin } = await import('../src/core/orchestrator.js');
  const here = dirname(fileURLToPath(import.meta.url));
  const p = Config.parse({ profiles: { a: { cwd: here, bin: '/opt/claude-x', backends: { codex: { bin: '/opt/codex-x', model: 'gpt-5.5' } } } }, routes: [] }).profiles.a;
  assert.equal(backendBin(p, 'claude-code'), '/opt/claude-x', 'its own CLI: the profile bin');
  assert.equal(backendBin(p, 'codex'), '/opt/codex-x', 'the kept bin of the CLI it is going back to');
  assert.equal(backendBin(p, 'pi'), 'pi', 'nothing kept: the default name, never the current bin');
});

test('fix2: /backend whose accepted copy cannot be written puts the table back, as a bind does', () => {
  const s = setup('x');
  const before = readFileSync(s.path, 'utf8');
  mkdirSync(join(s.instance, 'compiled', 'table', 'accepted.json.tmp'), { recursive: true }); // the write fails: a folder there
  assert.throws(() => switchBackend({ table: s.path, cfg: s.cfg, profile: 'x', backend: 'pi', instance: s.instance }));
  assert.equal(readFileSync(s.path, 'utf8'), before);
  assert.equal(s.cfg.profiles.x.backend, 'claude-code');
});

test('a /backend whose restore fails too throws the first error, naming the restore\'s', (t) => {
  const s = setup('x');
  mkdirSync(join(s.instance, 'compiled', 'table', 'accepted.json.tmp'), { recursive: true }); // the write fails: a folder there
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (typeof p === 'string' && p.endsWith('.bak')) throw new Error('backup unreadable');
    return (read as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.throws(() => switchBackend({ table: s.path, cfg: s.cfg, profile: 'x', backend: 'pi', instance: s.instance }),
    (e: Error) => /EISDIR|illegal operation|directory/i.test(e.message) && /was not put back: backup unreadable/.test(e.message));
});

test('fix2: /backend holds the table lock: while another writer has it, a clean refusal and the table as it was', () => {
  const s = setup('x');
  const before = readFileSync(s.path, 'utf8');
  writeFileSync(`${s.path}.lock`, String(process.pid)); // a live writer: this process
  assert.throws(() => switchBackend({ table: s.path, cfg: s.cfg, profile: 'x', backend: 'pi', instance: s.instance }),
    (e: Error) => e.message === 'not switching: the routing table is being written by another process; try again in a moment');
  assert.equal(readFileSync(s.path, 'utf8'), before);
});

test('a profile-wide /backend moves an inheriting route\'s own model and bin with it, and a switch back restores them (review M1)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'switch-'));
  const path = join(dir, 'routing.yaml');
  writeFileSync(path, `profiles:\n  a:\n    cwd: ${dir}\nroutes:\n  - {platform: telegram, chat: 1, profile: a, model: opus, bin: /Users/example/bin/claude}\n  - {platform: telegram, chat: 2, profile: a, backend: codex, model: gpt-5.5}\ntelegram: {}\n`);
  const instance = join(dir, 'instance');
  const cfg = loadConfig(path);
  writeAccepted(cfg, instance);
  const away = switchBackend({ table: path, cfg, profile: 'a', backend: 'grok', instance });
  assert.deepEqual(away.removed, ['telegram:1 model: opus', 'telegram:1 bin: /Users/example/bin/claude']);
  assert.equal(cfg.profiles.a.backend, 'grok');
  assert.equal(cfg.routes[0].model, undefined, 'the Claude model is not handed to grok');
  assert.equal(cfg.routes[0].bin, undefined, 'nor the Claude binary');
  assert.equal(cfg.routes[0].backend, undefined, 'the route still inherits');
  assert.deepEqual(cfg.routes[0].backends, { 'claude-code': { model: 'opus', bin: '/Users/example/bin/claude' } });
  assert.equal(cfg.routes[1].model, 'gpt-5.5', 'a route with its own backend: is left alone');
  const back = switchBackend({ table: path, cfg, profile: 'a', backend: 'claude-code', instance });
  assert.deepEqual(back.restored, ['telegram:1 model: opus', 'telegram:1 bin: /Users/example/bin/claude']);
  assert.equal(cfg.routes[0].model, 'opus');
  assert.equal(cfg.routes[0].backends, undefined);
  assert.equal(loadConfig(path).routes[0].bin, '/Users/example/bin/claude');
});

test('a route-scoped /backend finds a route by its thread and leaves the same chat\'s other thread alone (review L7)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'switch-'));
  const path = join(dir, 'routing.yaml');
  writeFileSync(path, `profiles:\n  a:\n    cwd: ${dir}\nroutes:\n  - {platform: telegram, chat: "-100", thread: "7", profile: a, backend: codex, model: gpt-5.5}\n  - {platform: telegram, chat: "-100", thread: "8", profile: a, backend: codex, model: gpt-5.5}\ntelegram: {}\n`);
  const instance = join(dir, 'instance');
  const cfg = loadConfig(path);
  writeAccepted(cfg, instance);
  const r = switchBackend({ table: path, cfg, profile: 'a', backend: 'pi', route: { platform: 'telegram', chat: '-100', thread: '8' }, instance });
  assert.deepEqual(r.removed, ['model: gpt-5.5']);
  assert.equal(cfg.routes[1].backend, 'pi');
  assert.equal(cfg.routes[0].backend, 'codex', 'the other thread keeps its CLI');
  assert.equal(cfg.routes[0].model, 'gpt-5.5');
  assert.equal(cfg.profiles.a.backend, 'claude-code');
  assert.throws(() => switchBackend({ table: path, cfg, profile: 'a', backend: 'pi', route: { platform: 'telegram', chat: '-100', thread: '9' }, instance }), /no route/);
});

test('a profile-wide /backend leaves a route that names the old CLI itself its model, bin and tmux mode (review M-new)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'switch-'));
  const path = join(dir, 'routing.yaml');
  writeFileSync(path, `profiles:\n  a:\n    cwd: ${dir}\n    tui: true\n    model: opus\n    effort: high\n    bin: /opt/claude\nroutes:\n  - {platform: telegram, chat: 1, profile: a}\n  - {platform: telegram, chat: 2, profile: a, backend: claude-code}\ntelegram: {}\n`);
  const instance = join(dir, 'instance');
  const cfg = loadConfig(path);
  writeAccepted(cfg, instance);
  const before = effectiveProfile(cfg.profiles.a, cfg.routes[1]);
  switchBackend({ table: path, cfg, profile: 'a', backend: 'codex', instance });
  assert.equal(cfg.profiles.a.backend, 'codex');
  const after = effectiveProfile(cfg.profiles.a, cfg.routes[1]);
  assert.equal(after.backend, 'claude-code');
  assert.deepEqual([after.tui, after.model, after.effort, after.bin], [before.tui, before.model, before.effort, before.bin]);
  assert.deepEqual([after.tui, after.model, after.effort, after.bin], [true, 'opus', 'high', '/opt/claude']);
  const sibling = effectiveProfile(cfg.profiles.a, cfg.routes[0]);
  assert.deepEqual([sibling.backend, sibling.tui, sibling.model, sibling.bin], ['codex', false, undefined, undefined], 'the inheriting chat gets none of Claude\'s fields');
});

test('the reply of a profile-wide /backend names an inheriting route\'s thread (review L-b)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'switch-'));
  const path = join(dir, 'routing.yaml');
  writeFileSync(path, `profiles:\n  a:\n    cwd: ${dir}\nroutes:\n  - {platform: telegram, chat: "-100", thread: "7", profile: a, model: opus}\n  - {platform: telegram, chat: "-100", thread: "8", profile: a, model: sonnet}\ntelegram: {}\n`);
  const instance = join(dir, 'instance');
  const cfg = loadConfig(path);
  writeAccepted(cfg, instance);
  const r = switchBackend({ table: path, cfg, profile: 'a', backend: 'pi', instance });
  assert.deepEqual(r.removed, ['telegram:-100#7 model: opus', 'telegram:-100#8 model: sonnet']);
});
