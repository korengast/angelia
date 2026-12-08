import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import { SessionLedger } from '../src/core/turn-origin.js';
import { originOpenedRefusal, originOverlapRefusal, originSandboxRefusal, pathRule } from '../src/capabilities/compile.js';
import { remoteControlName } from '../src/brain/argv.js';
import { TuiBrain } from '../src/brain/tui.js';
import { commonDir, workspaceDir } from '../src/instance/instance.js';
import { stubChat } from './tui-stub.js';

const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));

test('M1: a brain that reattaches a parked pane keeps its secret; a new pane name gets a new one', async (t) => {
  const c = await stubChat({}, {}, { isolated: true }, { orch: { originGuard: () => undefined } });
  t.after(() => c.o.shutdown());
  const o = c.o as any, key = 'telegram:1';
  const row = o.map.ensureActive(key, '', 'claude-code');
  const first = o.makeBrain(key, 'a', row);
  const secret = o.turnSecrets.get(first);
  assert.ok(secret);
  assert.equal(first.name, remoteControlName(o.cfg.profiles.a, { id: row.id, started: row.started }));
  o.pool.parked.set(key, first);
  const again = o.makeBrain(key, 'a', row);
  assert.equal(o.turnSecrets.get(again), secret, 'the same pane: its CLI still holds the parked secret');
  const other = o.map.ensureActive('telegram:1', '', 'claude-code');
  o.pool.parked.set(key, { ...first, name: 'another-pane' });
  o.turnSecrets.set(o.pool.parked.get(key), secret);
  const fresh = o.makeBrain(key, 'a', other);
  assert.notEqual(o.turnSecrets.get(fresh), secret, 'another pane gets a new secret');
});

test('L2: the turn secret\'s name is not in the launch fingerprint', () => {
  const cwd = tmp('angelia-fp-');
  const p = Config.parse({ profiles: { a: { cwd, tui: true } }, routes: [] }).profiles.a;
  const s = { id: '11111111-2222-3333-4444-555555555555', started: true };
  const fp = (granted: string[]) => (new TuiBrain(p, s, { bin: 'claude', granted }) as any).fingerprint(true);
  assert.equal(fp(['ANGELIA_SESSION_KEY']), fp(['ANGELIA_SESSION_KEY', 'ANGELIA_TURN_SECRET']));
  assert.notEqual(fp(['ANGELIA_SESSION_KEY']), fp(['ANGELIA_SESSION_KEY', 'OTHER']), 'other names still count');
});

test('L1: a row is fresh only on its first bind; a returned-to row is not clean', () => {
  const l = new SessionLedger();
  const a = {}, b = {};
  l.bind('k', a, true);
  assert.equal(l.state('k', a).clean, true);
  l.bind('k', b, true);
  l.bind('k', a, true);
  assert.equal(l.state('k', a).clean, false, 'row a was bound before');
});

function profiles(home: string) {
  const own = (n: string) => { const d = join(home, n); mkdirSync(join(d, '.claude'), { recursive: true }); return d; };
  return { d: own('d'), e: own('e'), x: own('x') };
}

test('M2, L4: overlap from additionalDirectories, a directory capability and a link', () => {
  const home = tmp('angelia-ov-');
  const f = profiles(home);
  const cfg = (extra: Record<string, unknown> = {}) => Config.parse({ profiles: { d: { cwd: f.d, isolated: true }, e: { cwd: f.e, ...extra } }, routes: [] });
  assert.equal(originOverlapRefusal(cfg(), 'd', home), undefined);
  writeFileSync(join(f.e, '.claude', 'settings.json'), JSON.stringify({ permissions: { additionalDirectories: [f.d] } }));
  assert.match(originOverlapRefusal(cfg(), 'd', home)!, /profile e shares a folder/);
  writeFileSync(join(f.e, '.claude', 'settings.json'), '{}');
  const link = join(home, 'link'); symlinkSync(f.d, link);
  assert.match(originOverlapRefusal(cfg({ add_dirs: [link] }), 'd', home)!, /profile e shares a folder/, 'a link to d is d');
  assert.match(originOverlapRefusal(cfg({ add_dirs: [join(home, 'gone')] }), 'd', home)!, /cannot be resolved/);
  const withCap = Config.parse({ capabilities: { shared: { kind: 'directory', path: f.d } }, profiles: { d: { cwd: f.d, isolated: true }, e: { cwd: f.e, capabilities: ['shared'] } }, routes: [] });
  assert.match(originOverlapRefusal(withCap, 'd', home)!, /profile e shares a folder/, 'a directory capability');
});

test('M2: isolated must be compiled: no _common deny rules, no grant; M4: settings that open the sandbox refuse', () => {
  const home = tmp('angelia-iso-home-');
  const state = tmp('angelia-iso-state-');
  mkdirSync(workspaceDir(state), { recursive: true });
  const cwd = join(home, 'p'); mkdirSync(join(cwd, '.claude'), { recursive: true });
  const cfg = Config.parse({ profiles: { d: { cwd, backend: 'pi', isolated: true } }, routes: [{ platform: 'telegram', chat: 1, profile: 'd' }] });
  const token = join(state, 'api.token');
  const write = (deny: string[], settings: Record<string, unknown> = {}) => {
    mkdirSync(join(state, 'compiled'), { recursive: true });
    writeFileSync(join(state, 'compiled', 'd.json'), JSON.stringify({ cwd, backend: 'pi', piSandbox: true, deny }));
    writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ ...settings, permissions: { deny } }));
  };
  const base = [pathRule('Read', token, 'pi', home)];
  write(base);
  assert.match(originSandboxRefusal(cfg, 'd', state, home)!, /not compiled isolated/);
  const common = `${commonDir(state).replace(/\/+$/, '')}/**`;
  const iso = [...base, pathRule('Read', common, 'pi', home), pathRule('Edit', common, 'pi', home)];
  write(iso);
  assert.equal(originSandboxRefusal(cfg, 'd', state, home), undefined);
  for (const [s, re] of [
    [{ sandbox: { excludedCommands: ['git'] } }, /excludedCommands/],
    [{ sandbox: { filesystem: { allowRead: ['/'] } } }, /sandbox\.filesystem/],
    [{ sandbox: { filesystem: null } }, /sandbox\.filesystem/],
    [{ mcpServers: { x: { command: 'x' } } }, /MCP servers/],
    [{ enableAllProjectMcpServers: true }, /project MCP/],
  ] as const) {
    write(iso, s as Record<string, unknown>);
    assert.match(originSandboxRefusal(cfg, 'd', state, home)!, re);
  }
  write(iso);
  writeFileSync(join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ sandbox: { excludedCommands: ['curl'] } }));
  assert.match(originOpenedRefusal(cfg, 'd')!, /settings\.local\.json/);
  writeFileSync(join(cwd, '.claude', 'settings.local.json'), '{}');
  writeFileSync(join(cwd, '.mcp.json'), '{}');
  assert.match(originOpenedRefusal(cfg, 'd')!, /\.mcp\.json/);
});
