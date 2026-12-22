import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { ConfigError, configWarnings, loadConfig } from '../src/instance/config/load.js';
import { expandRoles, ROLES } from '../src/instance/config/roles.js';
import { Config } from '../src/instance/config/schema.js';
import { customerLockRules, launchCheck, pathRule, planProfile, profileFloor } from '../src/capabilities/compile.js';
import { resolveProfile } from '../src/capabilities/resolve.js';
import { effectiveTable, tableChanges, writeAccepted } from '../src/instance/accepted.js';
import { onboardChat } from '../src/instance/onboard.js';
import { bindChat } from '../src/instance/connect.js';
import { switchBackend } from '../src/instance/switch-backend.js';
import { profilesText } from '../src/instance/profiles.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
type T = Record<string, any>;

/** A table on disk with a folder for each profile, next to it. */
function put(t: T): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-roles-')), path = join(dir, 'routing.yaml');
  for (const n of Object.keys(t.profiles)) mkdirSync(join(dir, 'profiles', n), { recursive: true });
  writeFileSync(path, stringify({ whatsapp: {}, routes: [], ...t }));
  return { dir, path };
}
const load = (t: T) => loadConfig(put(t).path);
const group = (profile: string, extra: T = {}) => ({ platform: 'whatsapp', chat: '120363000000000001@g.us', profile, ...extra });
const OWNER = '15550000001';

test('a table with none of the new keys is the same object after the expansion', () => {
  const old = { profiles: { a: { cwd: '/x', permission_mode: 'default' } }, routes: [group('a')], defaults: { unmatched: 'drop' }, onboard: { owners: [OWNER] } };
  assert.equal(expandRoles(old, '/t/routing.yaml'), old);
  const example = parse(readFileSync(join(root, 'routing.example.yaml'), 'utf8'));
  assert.equal(expandRoles(example, '/t/routing.yaml'), example, 'the shipped example uses none');
  for (const odd of [null, undefined, [], 'x', { profiles: [] }, { profiles: { a: 3 } }]) assert.equal(expandRoles(odd, '/t/r.yaml'), odd);
});

test('the short table of the docs: owners, folders, CLI defaults and roles filled in', () => {
  const { dir, path } = put({
    owners: [`whatsapp:${OWNER}`],
    defaults: { role: 'owner', backend: 'claude-code', model: 'claude-opus-5-5', tui: true },
    onboard: {},
    profiles: { master: { role: 'admin' }, accountant: {}, notes: null, sales: { role: 'customer' }, other: { backend: 'codex' } },
    routes: [group('accountant'), group('sales', { chat: '120363000000000002@g.us' }), { platform: 'whatsapp', chat: '15550000009', profile: 'notes' }],
  });
  const c = loadConfig(path);
  assert.equal(c.profiles.accountant.cwd, join(dir, 'profiles', 'accountant'));
  assert.deepEqual([c.profiles.master.role, c.profiles.accountant.role, c.profiles.notes.role, c.profiles.sales.role], ['admin', 'owner', 'owner', 'customer']);
  assert.equal(c.profiles.accountant.model, 'claude-opus-5-5');
  assert.equal(c.profiles.accountant.tui, true);
  assert.deepEqual([c.profiles.other.model, c.profiles.other.tui], [undefined, false], 'another CLI takes none of the CLI defaults');
  assert.deepEqual(c.onboard?.owners, [OWNER]);
  assert.deepEqual(c.turn_origin?.owners, [`whatsapp:${OWNER}`]);
  const [acc, sales, dm] = c.routes;
  assert.deepEqual([acc.owners, acc.allow_from, acc.mention], [[OWNER], [], 'any']);
  assert.deepEqual([sales.owners, sales.allow_from, sales.mention, sales.dm_owner], [[OWNER], ['*'], undefined, false], 'mention unset is required');
  assert.equal(dm.mention, undefined, 'a DM has no mention setting');
});

test('each role sets each of its fields, and nothing it does not name', () => {
  for (const role of ['admin', 'owner', 'customer'] as const) {
    const p = load({ profiles: { a: { role } } }).profiles.a as T;
    for (const [k, v] of Object.entries(ROLES[role])) assert.deepEqual(p[k], v, `${role}.${k}`);
  }
  const admin = load({ profiles: { a: { role: 'admin' } } }).profiles.a;
  assert.equal(admin.jobs?.agent_edit, undefined);
  assert.equal(admin.shared_write, true);
});

test('what is written wins over the role, the role over defaults; blocks merge by key', () => {
  const c = load({
    defaults: { connectors: 'all', max_in_per_hour: 99, memory: { session_notes: true, dream: true, dream_at: '04:00' } },
    profiles: {
      o: { role: 'owner', shell: false, sandbox: true, answer_from: [], jobs: { agent_jobs_max: 3 } },
      c: { role: 'customer', max_in_per_hour: 5, memory: { dream: true }, permissions: { approve: ['mcp__crm__lookup'] } },
      d: { role: 'customer', permission_prompts: 'chat' },
    },
  });
  assert.deepEqual([c.profiles.o.shell, c.profiles.o.sandbox, c.profiles.o.answer_from], [false, true, []], 'also when it equals the built-in default');
  assert.deepEqual(c.profiles.o.jobs, { agent_edit: true, agent_jobs_max: 3 });
  assert.equal(c.profiles.c.max_in_per_hour, 5);
  assert.equal(c.profiles.c.connectors, 'granted');
  assert.deepEqual(c.profiles.c.memory, { session_notes: false, dream: true });
  assert.equal((c.profiles.c.permissions as T).default, 'refuse', 'rules without a default keep the role\'s refuse');
  assert.equal(c.profiles.d.permissions, undefined, 'the older spelling is the profile\'s own word');
});

test('capabilities: an owner starts from all, a customer from none; deny, except and * as documented', () => {
  const cap = (run: string) => ({ kind: 'command', run, when: 'x' });
  const c = load({
    capabilities: { a: cap('a'), b: cap('b'), bank: cap('bank') },
    defaults: { capabilities: ['a'], deny: ['bank'] },
    profiles: { o: { role: 'owner', except: ['b'] }, l: { role: 'owner', capabilities: ['bank'] }, s: { role: 'owner', except: ['*'], capabilities: ['b'] }, c: { role: 'customer' }, d: { role: 'customer', capabilities: ['b'] }, plain: {} },
  });
  const got = (n: string) => [...resolveProfile(c, n).allowed.keys()].join();
  assert.deepEqual(['o', 'l', 's', 'c', 'd', 'plain'].map(got), ['a', 'a,b,bank', 'b', '', 'b', 'a']);
  assert.throws(() => load({ profiles: { c: { role: 'customer', except: ['*'] } } }), /unknown capability/);
});

test('owners: a bare id needs one platform; an explicit list, also an empty one, is kept', () => {
  assert.deepEqual(load({ owners: [15550000001], profiles: { a: {} } }).owners, [`whatsapp:${OWNER}`]);
  assert.throws(() => load({ owners: [OWNER], telegram: {}, profiles: { a: {} } }), (e: Error) => e instanceof ConfigError && /whatsapp:15550000001 or telegram:15550000001/.test(e.message));
  const c = load({ owners: [`whatsapp:${OWNER}`, 'telegram:7'], telegram: {}, turn_origin: { owners: [] }, profiles: { a: {} }, routes: [group('a', { owners: [] }), { platform: 'telegram', chat: '-1', profile: 'a' }] });
  assert.deepEqual(c.routes.map((r) => r.owners), [[], ['7']], 'only the ids of its own platform');
  assert.deepEqual(c.turn_origin?.owners, []);
});

test('names and roles that cannot be: a folder outside, admin as a default or for a new profile, a misspelling', () => {
  for (const n of ['../x', 'a/b', '..']) assert.throws(() => load0({ [n]: { role: 'owner' } }), /cannot be a folder name/, n);
  assert.throws(() => load({ defaults: { role: 'admin' }, profiles: {} }), /defaults\.role/);
  assert.throws(() => load({ profiles: { a: { role: 'custommer' } } }), /profiles\.a\.role/);
  assert.throws(() => load({ onboard: { owners: [OWNER], profile: { role: 'admin' } }, profiles: {} }), /never starts as admin/);
});
function load0(profiles: T) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-roles-')), path = join(dir, 'routing.yaml');
  writeFileSync(path, stringify({ whatsapp: {}, routes: [], profiles }));
  return loadConfig(path);
}

test('admin is never open to everyone, whatever else it sets; owner keeps today\'s rule', () => {
  for (const extra of [{}, { sandbox: true }, { permission_mode: 'default' }, { unsafe_ok: true, sandbox: true }]) assert.throws(() => load({ profiles: { a: { role: 'admin', ...extra } }, routes: [group('a', { allow_from: ['*'] })] }), /never open to everyone/);
  assert.throws(() => load({ profiles: { a: { role: 'owner' } }, routes: [group('a', { allow_from: ['*'] })] }), /open to every member/);
  const c = load({ profiles: { a: { role: 'admin' } }, routes: [group('a', { owners: [OWNER], allow_from: ['15550000002'] })] });
  assert.ok(configWarnings(c).some((w) => /15550000002 may talk to a, which is admin/.test(w)));
});

test('customer: narrow approve rules load with no unsafe_ok; wide ones, approve all and bypass do not', () => {
  const c = (p: T, r: T = {}) => load({ owners: [`whatsapp:${OWNER}`], profiles: { s: { role: 'customer', ...p } }, routes: [group('s', r)] });
  const rules = ['mcp__crm__lookup', 'WebFetch(domain:shop.example.com)'];
  assert.ok(configWarnings(c({ permissions: { approve: rules } })).some((w) => w.includes('mcp__crm__lookup, WebFetch(domain:shop.example.com) with nobody asked')));
  for (const bad of ['mcp__crm', 'mcp__crm__*', 'Bash(ls)', 'Bash', 'Read', 'Edit(notes/**)', 'WebFetch', 'WebSearch', 'Agent', 'WebFetch(domain:github.io)']) {
    assert.throws(() => c({ permissions: { approve: [bad] } }), /more than one tool or one web site/, bad);
    assert.ok(c({ permissions: { approve: [bad] }, unsafe_ok: true }), `${bad} with unsafe_ok`);
  }
  assert.throws(() => c({ permissions: 'approve', unsafe_ok: true }), /permissions: approve/);
  assert.throws(() => c({ permission_mode: 'bypassPermissions', unsafe_ok: true, sandbox: true }), /bypassPermissions/);
  assert.throws(() => c({ permissions: { approve: rules }, sandbox: false }), /need sandbox: true/);
  assert.throws(() => c({ permissions: { default: 'ask', approve: rules } }), /default of refuse/);
  assert.throws(() => c({ permissions: { approve: ['Bash(ls)'] } }, { allow_from: ['15550000002'] }), /more than one tool/, 'a named customer counts too');
  // A customer's own DM: the person there is no owner, so the same rules hold.
  assert.throws(() => c({ permission_mode: 'bypassPermissions' }, { chat: '15550000002' }), /bypassPermissions/);
  assert.ok(c({ permission_mode: 'bypassPermissions' }, { chat: OWNER }), 'the owner\'s own DM');
});

test('customer runs on Claude Code only: on the profile, by default, and on a route', () => {
  assert.throws(() => load({ profiles: { s: { role: 'customer', backend: 'codex' } } }), /claude-code only/);
  assert.throws(() => load({ defaults: { backend: 'grok' }, profiles: { s: { role: 'customer' } } }), /claude-code only/);
  assert.throws(() => load({ profiles: { s: { role: 'customer' } }, routes: [group('s', { backend: 'pi' })] }), /claude-code only/);
});

test('a role change waits for the owner, and a later meaning of a role would too; the CLI defaults do not', () => {
  const { dir, path } = put({ profiles: { a: { role: 'customer' } }, routes: [group('a')] });
  const was = loadConfig(path);
  writeAccepted(was, dir);
  assert.deepEqual(effectiveTable(loadConfig(path), dir).pending, [], 'the expanded copy reads back as the same table');
  writeFileSync(path, readFileSync(path, 'utf8').replace('customer', 'owner'));
  const { pending, cfg } = effectiveTable(loadConfig(path), dir);
  assert.equal(pending[0], 'profiles.a.role: "customer" → "owner"', 'the role leads the list');
  assert.ok(pending.includes('profiles.a.sandbox: true → false'));
  assert.equal(cfg.profiles.a.role, 'customer', 'the accepted one runs meanwhile');
  const before = load({ profiles: { a: { cwd: root } } }), after = load({ defaults: { model: 'm', effort: 'low' }, profiles: { a: { cwd: root } } });
  assert.deepEqual(tableChanges(before, after), []);
});

test('compile: a customer\'s instructions are closed at every depth, with what CLAUDE.md imports', () => {
  const { dir, path } = put({ profiles: { s: { role: 'customer' }, o: { role: 'owner' } }, routes: [group('s')] });
  const cwd = join(dir, 'profiles', 's'), home = join(dir, 'home');
  mkdirSync(home); mkdirSync(join(cwd, 'docs'));
  writeFileSync(join(cwd, 'CLAUDE.md'), 'Read @docs/rules.md, and @מחירים.md\n@../o/x.md\n```\n@docs/in-code.md\n```\n');
  writeFileSync(join(cwd, 'docs', 'rules.md'), '@deep.md\n');
  const c = loadConfig(path), p = c.profiles.s;
  const lock = customerLockRules(p, home);
  const has = (f: string) => assert.ok(lock.includes(pathRule('Edit', join(cwd, f), 'claude-code', home)), f);
  for (const f of ['CLAUDE.md', '**/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/**', '**/.claude/**', '.mcp.json', 'angelia-jobs.yaml', 'docs/rules.md', 'docs/deep.md', 'docs/in-code.md', 'מחירים.md']) has(f);
  assert.ok(!lock.some((r) => r.includes('/o/') || r.includes('leads')), 'nothing outside the folder, and working files stay open');
  assert.deepEqual(customerLockRules(c.profiles.o, home), []);
  const plan = planProfile(c, 's', { stateDir: join(dir, 'st'), home });
  assert.deepEqual(plan.conflicts, []);
  plan.apply();
  const s = JSON.parse(readFileSync(join(cwd, '.claude', 'settings.json'), 'utf8'));
  for (const r of lock) assert.ok(s.permissions.deny.includes(r), r);
  assert.deepEqual([s.sandbox.enabled, s.sandbox.allowUnsandboxedCommands, s.sandbox.failIfUnavailable], [true, false, true]);
  assert.deepEqual(launchCheck(c, 's', join(dir, 'st'), home), []);
  // Compiled for one that was no customer, or a lock gone from the settings: no start.
  writeFileSync(join(cwd, 'CLAUDE.md'), '@docs/new.md\n');
  assert.match(launchCheck(c, 's', join(dir, 'st'), home).join(), /not locked: .*docs\/new\.md/);
  s.sandbox.failIfUnavailable = false;
  writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify(s));
  assert.match(launchCheck(c, 's', join(dir, 'st'), home).join(), /failIfUnavailable off/);
});

test('a profile compiled as owner and made customer in the table does not start until it is compiled again', () => {
  const { dir, path } = put({ profiles: { s: { role: 'owner' } }, routes: [group('s')] });
  const st = join(dir, 'st'), home = join(dir, 'home'); mkdirSync(home);
  planProfile(loadConfig(path), 's', { stateDir: st, home }).apply();
  assert.deepEqual(launchCheck(loadConfig(path), 's', st, home), []);
  writeFileSync(path, readFileSync(path, 'utf8').replace('role: owner', 'role: customer'));
  const c = loadConfig(path);
  assert.match(launchCheck(c, 's', st, home).join(), /compiled before it was a customer profile/);
  planProfile(c, 's', { stateDir: st, home }).apply();
  assert.deepEqual(launchCheck(c, 's', st, home), []);
  // And back: the required sandbox comes off with the role.
  writeFileSync(path, readFileSync(path, 'utf8').replace('role: customer', 'role: owner'));
  planProfile(loadConfig(path), 's', { stateDir: st, home }).apply();
  assert.equal(JSON.parse(readFileSync(join(dir, 'profiles', 's', '.claude', 'settings.json'), 'utf8')).sandbox?.failIfUnavailable, undefined);
});

test('compile: admin opens the other profiles\' folders but not their launch files; owner opens neither', () => {
  const { dir, path } = put({ profiles: { m: { role: 'admin' }, o: { role: 'owner' }, x: {} } });
  const c = loadConfig(path), st = join(dir, 'st'), home = join(dir, 'home');
  const rule = (t: 'Read' | 'Edit', f: string) => pathRule(t, join(dir, 'profiles', f), 'claude-code', home);
  const admin = profileFloor(c, 'm', st, home), owner = profileFloor(c, 'o', st, home);
  assert.ok(!admin.includes(rule('Read', 'x/**')) && !admin.includes(rule('Edit', 'x/**')));
  for (const f of ['x/.claude/settings.json', 'x/.mcp.json', 'x/angelia-jobs.yaml', 'x/.pi/**']) assert.ok(admin.includes(rule('Edit', f)), f);
  assert.ok(!admin.some((r) => r.includes('/profiles/m/')), 'its own folder is not touched here');
  assert.ok(owner.includes(rule('Read', 'x/**')) && owner.includes(rule('Edit', 'm/**')));
  assert.ok(admin.some((r) => r.startsWith('Read(') && r.includes('.ssh')), 'credentials stay closed');
});

test('/backend on a profile that takes its CLI from defaults moves off the right one and back', () => {
  const { dir, path } = put({ defaults: { backend: 'codex', model: 'gpt-5.5' }, profiles: { a: { effort: 'high' } }, routes: [group('a')] });
  const cfg = loadConfig(path), st = join(dir, 'st');
  writeAccepted(cfg, st);
  switchBackend({ table: path, cfg, profile: 'a', backend: 'claude-code', instance: st, home: dir });
  assert.deepEqual([cfg.profiles.a.backend, cfg.profiles.a.model], ['claude-code', undefined]);
  assert.deepEqual(cfg.profiles.a.backends, { codex: { effort: 'high' } }, 'kept under the CLI it left');
  switchBackend({ table: path, cfg, profile: 'a', backend: 'codex', instance: st, home: dir });
  assert.deepEqual([cfg.profiles.a.backend, cfg.profiles.a.model, cfg.profiles.a.effort], ['codex', 'gpt-5.5', 'high']);
});

test('/backend refuses to move a customer profile off Claude Code, and leaves the table as it was', () => {
  const { dir, path } = put({ profiles: { s: { role: 'customer' } }, routes: [group('s')] });
  const cfg = loadConfig(path), before = readFileSync(path, 'utf8');
  writeAccepted(cfg, join(dir, 'st'));
  assert.throws(() => switchBackend({ table: path, cfg, profile: 's', backend: 'codex', instance: join(dir, 'st') }), /claude-code only/);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('onboarding with roles on: the new profile is the owner\'s, only owners talk to it, and the agent asks first', () => {
  for (const role of ['owner', 'customer']) {
    const { dir, path } = put({ owners: [`whatsapp:${OWNER}`], defaults: { role, unmatched: 'onboard' }, onboard: { allow_from: ['*'], folder: '' }, profiles: {} });
    const t = parse(readFileSync(path, 'utf8')); t.onboard.folder = join(dir, 'agents'); writeFileSync(path, stringify(t));
    const cfg = loadConfig(path);
    assert.ok(configWarnings(cfg).some((w) => /onboard\.allow_from is not used/.test(w)));
    const made = onboardChat({ table: path, cfg, platform: 'whatsapp', chat: '120363000000000005@g.us', chatName: 'Shop', instance: join(dir, 'st') });
    assert.equal(cfg.profiles[made.name].role, 'owner', role);
    assert.deepEqual([cfg.routes[0].allow_from, cfg.routes[0].owners, cfg.routes[0].mention], [[], [OWNER], 'any']);
    assert.match(made.prompt, /is this chat for the owner, or for customers/);
    assert.match(made.prompt, /\/role customer/);
    assert.doesNotMatch(readFileSync(path, 'utf8'), /bypassPermissions/, 'the table stays short');
  }
});

test('a chat connected to an owner profile does not take onboard.allow_from; a customer one does', () => {
  for (const [role, want] of [['owner', [OWNER]], ['customer', ['15550000002']]] as const) {
    const { dir, path } = put({ owners: [`whatsapp:${OWNER}`], onboard: { allow_from: ['15550000002'] }, profiles: { a: { role } } });
    const cfg = loadConfig(path);
    writeAccepted(cfg, join(dir, 'st'));
    bindChat({ table: path, cfg, profile: 'a', platform: 'whatsapp', chat: '120363000000000007@g.us', instance: join(dir, 'st') });
    assert.deepEqual(cfg.routes[0].allow_from, want, role);
  }
});

test('an owner profile with every kind of capability compiles on each CLI', () => {
  const { dir } = put({ profiles: {} });
  mkdirSync(join(dir, 'skill')); writeFileSync(join(dir, 'skill', 'SKILL.md'), '---\nname: skill\n---\n');
  for (const backend of ['claude-code', 'codex', 'pi', 'grok', 'agy']) {
    const { dir: d, path } = put({
      capabilities: { c: { kind: 'command', run: 'x', when: 'y' }, skill: { kind: 'skill', path: join(dir, 'skill') }, m: { kind: 'mcp', command: 'bash' }, d: { kind: 'directory', path: dir }, g: { kind: 'connector', url: 'https://gmail.example.com/mcp' } },
      profiles: { a: { role: 'owner', backend } },
    });
    mkdirSync(join(d, 'home'));
    assert.deepEqual(planProfile(loadConfig(path), 'a', { stateDir: join(d, 'st'), home: join(d, 'home') }).conflicts, [], backend);
  }
});

test('angelia profiles shows a role and what is set over it; a profile without one reads as before', () => {
  const text = profilesText(load({ profiles: { a: { role: 'owner', sandbox: true }, b: { role: 'customer' }, c: {} } }));
  assert.match(text, /^a\n  role     owner \(its own: sandbox\)$/m);
  assert.match(text, /^b\n  role     customer$/m);
  assert.match(text, /^c\n  backend/m);
});

test('the schema alone still reads an expanded table', () => {
  const c = load({ owners: [`whatsapp:${OWNER}`], profiles: { a: { role: 'customer' } }, routes: [group('a')] });
  assert.deepEqual(Config.parse(JSON.parse(JSON.stringify(c))), JSON.parse(JSON.stringify(c)));
});
