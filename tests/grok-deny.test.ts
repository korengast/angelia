import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { STATE_FLOOR, agentDenyRules, launchCheck, planProfile } from '../src/capabilities/compile.js';
import { resolveMedia } from '../src/core/deliver/media.js';
import { createBrain, type Brain } from '../src/brain/index.js';
import type { BrainEvent } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_GROK = join(here, 'fake-grok.mjs');

/** A home with the state folder in it, a grok profile and a Claude profile, as `angelia init` lays them out. */
function rig() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-grok-deny-')));
  const stateDir = join(home, '.angelia');
  const cwd = join(stateDir, 'workspace', 'profiles', 'g');
  const other = join(stateDir, 'workspace', 'profiles', 'c');
  for (const d of [cwd, other]) mkdirSync(d, { recursive: true });
  const cfg = Config.parse({ profiles: { g: { cwd, backend: 'grok' }, c: { cwd: other } }, routes: [] });
  const settings = (dir = cwd) => JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf8'));
  return { home, stateDir, cwd, other, cfg, settings };
}

const pathRules = (deny: string[]) => deny.filter((r) => /^(Read|Edit)\(/.test(r));

test('grok: every path rule a compile writes is absolute, never ~ or //, where Claude writes ~ for the same places', () => {
  const r = rig();
  planProfile(r.cfg, 'g', { home: r.home, stateDir: r.stateDir }).apply();
  planProfile(r.cfg, 'c', { home: r.home, stateDir: r.stateDir }).apply();
  const g = pathRules(r.settings().permissions.deny);
  assert.ok(g.length > 20, `the floor alone is many rules (${g.length})`);
  for (const rule of g) assert.match(rule, /^(Read|Edit)\(\/[^/~]/, `grok ignores ~ (1.0.40) and reads // as something else: ${rule}`);
  assert.ok(!g.some((x) => x.includes('~')));
  // The same floor for Claude uses ~ under the home: the case grok would have dropped without a word.
  const c = pathRules(r.settings(r.other).permissions.deny);
  assert.ok(c.includes('Read(~/.angelia/env)'));
  assert.ok(g.includes(`Read(${join(r.stateDir, 'env')})`));
});

test('grok: the deny floor is there with no capability at all: the state folder\'s secrets, credentials, other profiles', () => {
  const r = rig();
  // Even before any compile, the daemon holds the agent to the floor (agentDenyRules).
  const before = agentDenyRules(r.cfg, 'g', r.stateDir, r.home);
  planProfile(r.cfg, 'g', { home: r.home, stateDir: r.stateDir }).apply();
  const deny: string[] = r.settings().permissions.deny;
  const want = [
    ...STATE_FLOOR.flatMap((f) => [`Read(${join(r.stateDir, f)})`, `Edit(${join(r.stateDir, f)})`]),
    `Read(${join(r.home, '.ssh')}/**)`, `Read(${join(r.home, '.grok', 'auth.json')})`, `Read(${join(r.home, '.grok', 'sessions')}/**)`,
    `Read(${r.other}/**)`, `Edit(${r.other}/**)`,
    `Edit(${join(r.stateDir, 'workspace', '_shared')}/**)`,
  ];
  for (const rule of want) {
    assert.ok(deny.includes(rule), `compiled: ${rule}`);
    assert.ok(before.includes(rule), `held by the daemon before any compile: ${rule}`);
  }
  for (const f of ['env', 'api.token', 'sessions.json', 'wa/**', 'tui/**', 'compiled/**']) assert.ok(STATE_FLOOR.includes(f), f);
});

test('grok: a floor rule taken out of the settings stops the agent from starting, and the next compile puts it back', () => {
  const r = rig();
  planProfile(r.cfg, 'g', { home: r.home, stateDir: r.stateDir }).apply();
  assert.deepEqual(launchCheck(r.cfg, 'g', r.stateDir), []);
  const s = r.settings();
  const env = `Read(${join(r.stateDir, 'env')})`;
  s.permissions.deny = s.permissions.deny.filter((x: string) => x !== env);
  writeFileSync(join(r.cwd, '.claude', 'settings.json'), JSON.stringify(s));
  assert.deepEqual(launchCheck(r.cfg, 'g', r.stateDir), [`deny ${env}`]);
  const again = planProfile(r.cfg, 'g', { home: r.home, stateDir: r.stateDir });
  assert.ok(again.changes.length > 0);
  again.apply();
  assert.ok(r.settings().permissions.deny.includes(env));
  assert.deepEqual(launchCheck(r.cfg, 'g', r.stateDir), []);
});

test('grok: compile warns about every rule written with ~ (deny, allow, ask), and only for grok', () => {
  const r = rig();
  const hand = { permissions: { deny: ['Read(~/.env)', `Read(${join(r.home, 'abs-is-fine')})`], allow: ['Read(~/notes/**)'], ask: ['Edit(~/plans.md)'] } };
  for (const dir of [r.cwd, r.other]) { mkdirSync(join(dir, '.claude'), { recursive: true }); writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify(hand)); }
  const notes = planProfile(r.cfg, 'g', { home: r.home, stateDir: r.stateDir }).notes.join('\n');
  assert.match(notes, /grok ignores rules written with ~ \(write the full path instead\): deny Read\(~\/\.env\), allow Read\(~\/notes\/\*\*\), ask Edit\(~\/plans\.md\)$/m);
  assert.ok(!notes.includes('abs-is-fine'));
  assert.ok(!planProfile(r.cfg, 'c', { home: r.home, stateDir: r.stateDir }).notes.some((n) => /ignores rules written with ~/.test(n)), 'Claude reads ~');
});

test('grok: a file its rules deny is refused where Angelia is the gate (send-media), from the /abs rules', () => {
  const r = rig();
  const put = (path: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'x'); return path; };
  const otherFile = put(join(r.other, 'memory', 'notes.md'));
  const own = put(join(r.cwd, 'out', 'chart.png'));
  planProfile(r.cfg, 'g', { home: r.home, stateDir: r.stateDir }).apply();
  const where = { home: r.home, stateDir: r.stateDir, deny: agentDenyRules(r.cfg, 'g', r.stateDir, r.home) };
  assert.throws(() => resolveMedia({ path: otherFile }, 'whatsapp', where), /this profile may not read that file/);
  assert.equal(resolveMedia({ path: own }, 'whatsapp', where).path, own, 'its own folder is fine');
  // The same file is the other profile's own: its rules do not deny it.
  assert.equal(resolveMedia({ path: otherFile }, 'whatsapp', { ...where, deny: agentDenyRules(r.cfg, 'c', r.stateDir, r.home) }).path, otherFile);
});

test('grok: a file or terminal request from the agent to Angelia is refused, so nothing is read on its behalf', async (t) => {
  const r = rig();
  const secret = join(r.stateDir, 'env');
  writeFileSync(secret, 'TELEGRAM_TOKEN=do-not-show');
  const b: Brain = createBrain({ cwd: r.cwd, add_dirs: [], unsafe_ok: false, shell: false, shell_timeout_seconds: 60, chrome: false, backend: 'grok', permission_mode: 'acceptEdits' }, { id: 'x', started: false }, { bin: FAKE_GROK, env: { ...process.env } });
  t.after(() => b.kill());
  b.start();
  const out: BrainEvent[] = [];
  for await (const e of b.turn(`FSREAD ${secret}`)) out.push(e);
  assert.deepEqual(out, [{ kind: 'result', text: 'fs: error -32601; terminal: error -32601', isError: false }]);
});
