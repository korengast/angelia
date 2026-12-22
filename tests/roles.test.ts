import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { ConfigError, configWarnings, loadConfig } from '../src/instance/config/load.js';
import { expandRoles, ROLES } from '../src/instance/config/roles.js';
import { Config } from '../src/instance/config/schema.js';
import { customerLock, customerLockRules, floorWarnings, launchCheck, pathRule, planProfile, profileFloor } from '../src/capabilities/compile.js';
import { resolveProfile } from '../src/capabilities/resolve.js';
import { effectiveTable, tableChanges, writeAccepted } from '../src/instance/accepted.js';
import { onboardChat } from '../src/instance/onboard.js';
import { bindChat } from '../src/instance/connect.js';
import { switchBackend } from '../src/instance/switch-backend.js';
import { profilesText } from '../src/instance/profiles.js';
import { addApproveRule } from '../src/instance/approve-rule.js';
import { beyond, tablePath } from '../src/instance/accepted.js';
import { platformOwners } from '../src/core/members.js';
import { claudeArgv, claudeTuiArgv, customerArgs } from '../src/brain/argv.js';
import { makeLaunchGuard } from '../src/daemon/launch-guard.js';
import { PluginRegistry } from '../src/plugin/registry.js';
import { SessionMap } from '../src/core/session/map.js';
import { memoryFor } from '../src/core/memory/settings.js';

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
  assert.deepEqual(c.onboard?.owners, [`whatsapp:${OWNER}`], 'with its platform');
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
  assert.deepEqual(c.profiles.c.memory, { session_notes: false, dream: true, model: '', dream_prompt: '', shared_lessons: '' });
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
  const c = loadConfig(path);
  const lock = customerLockRules(c, 's', join(dir, 'st'), home);
  const has = (f: string) => assert.ok(lock.includes(pathRule('Edit', join(cwd, f), 'claude-code', home)), f);
  for (const f of ['CLAUDE.md', '**/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/**', '**/.claude/**', '.mcp.json', 'angelia-jobs.yaml', 'docs/rules.md', 'docs/deep.md', 'docs/in-code.md', 'מחירים.md']) has(f);
  assert.ok(lock.includes(pathRule('Edit', join(dir, 'profiles', 'o', 'x.md'), 'claude-code', home)), 'an import outside the folder too: another grant may open it');
  assert.ok(!lock.some((r) => r.includes('leads')), 'working files stay open');
  assert.ok(lock.includes('Bash') && lock.includes('Monitor'), 'no shell');
  assert.deepEqual(customerLockRules(c, 'o', join(dir, 'st'), home), []);
  const plan = planProfile(c, 's', { stateDir: join(dir, 'st'), home });
  assert.deepEqual(plan.conflicts, []);
  plan.apply();
  const s = JSON.parse(readFileSync(join(cwd, '.claude', 'settings.json'), 'utf8'));
  for (const r of lock) assert.ok(s.permissions.deny.includes(r), r);
  assert.deepEqual([s.sandbox.enabled, s.sandbox.allowUnsandboxedCommands, s.sandbox.failIfUnavailable], [true, false, true]);
  assert.deepEqual(launchCheck(c, 's', join(dir, 'st'), home), []);
  // Compiled for one that was no customer, or a lock gone from the settings: no start.
  writeFileSync(join(cwd, 'CLAUDE.md'), '@docs/new.md\n');
  assert.match(launchCheck(c, 's', join(dir, 'st'), home).join(), /not all locked .*docs\/new\.md/);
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

test('a chat connected to a profile with a role does not take onboard.allow_from: owner and admin stay closed, a customer opens as its role says', () => {
  for (const [role, want] of [['owner', [OWNER]], ['admin', [OWNER]], ['customer', ['*']]] as const) {
    const { dir, path } = put({ owners: [`whatsapp:${OWNER}`], onboard: { allow_from: ['15550000002'] }, profiles: { a: { role, ...(role === 'admin' ? { shared_write: false } : {}) } } });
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

/** A customer profile `s`, compiled. */
function customer(extra: T = {}, more: T = {}) {
  const { dir, path } = put({ profiles: { s: { role: 'customer', ...extra }, x: {} }, routes: [group('s')], ...more });
  const cwd = join(dir, 'profiles', 's'), home = join(dir, 'home'), st = join(dir, 'st'), file = join(cwd, '.claude', 'settings.json');
  mkdirSync(home);
  const cfg = loadConfig(path);
  planProfile(cfg, 's', { stateDir: st, home, platform: 'linux' }).apply();
  const check = () => launchCheck(cfg, 's', st, home).join('; ');
  const edit = (f: (s: T) => void) => { const s = JSON.parse(readFileSync(file, 'utf8')); f(s); writeFileSync(file, JSON.stringify(s)); };
  return { dir, path, cwd, home, st, file, cfg, check, edit };
}

test('a customer does not start while its folder\'s settings grant anything, in either file (R-M1)', () => {
  const r = customer();
  assert.equal(r.check(), '');
  const was = readFileSync(r.file, 'utf8');
  const grants: [RegExp, (s: T) => void][] = [
    [/permissions\.allow/, (s) => { s.permissions.allow = ['WebFetch']; }], [/permissions\.defaultMode/, (s) => { s.permissions.defaultMode = 'bypassPermissions'; }],
    [/permissions\.additionalDirectories/, (s) => { s.permissions.additionalDirectories = ['/srv']; }], [/hooks/, (s) => { s.hooks = {}; }], [/env/, (s) => { s.env = {}; }],
    [/apiKeyHelper/, (s) => { s.apiKeyHelper = 'x'; }], [/enabledPlugins/, (s) => { s.enabledPlugins = {}; }], [/sandbox\.excludedCommands/, (s) => { s.sandbox.excludedCommands = ['git']; }],
    [/sandbox\.network\.allowedDomains/, (s) => { s.sandbox.network.allowedDomains = ['*']; }], [/sandbox\.filesystem\.allowWrite/, (s) => { s.sandbox.filesystem = { allowWrite: ['/'] }; }],
    [/autoAllowBashIfSandboxed/, (s) => { s.sandbox.autoAllowBashIfSandboxed = true; }],
  ];
  for (const [re, f] of grants) { r.edit(f); assert.match(r.check(), re); writeFileSync(r.file, was); }
  writeFileSync(join(r.cwd, '.claude', 'settings.local.json'), '{"permissions":{"allow":["Bash"]}}');
  assert.match(r.check(), /settings\.local\.json grants rights of its own \(permissions\.allow\)/);
  writeFileSync(join(r.cwd, '.claude', 'settings.local.json'), '{"permissions":{"deny":["WebSearch"]},"model":"m"}');
  assert.equal(r.check(), '', 'what only takes away, or how it looks, is fine');
});

test('made a customer by hand with sandbox: false: no start before a compile as one (R-M2)', () => {
  const { dir, path } = put({ profiles: { s: { role: 'owner' } }, routes: [group('s')] });
  const st = join(dir, 'st'), home = join(dir, 'home'); mkdirSync(home);
  planProfile(loadConfig(path), 's', { stateDir: st, home }).apply();
  writeFileSync(path, readFileSync(path, 'utf8').replace('role: owner', 'role: customer\n    sandbox: false'));
  const c = loadConfig(path);
  const guard = makeLaunchGuard(c, st, () => {}, home);
  assert.match(guard('s', true).join(), /compiled before it was a customer profile/, 'a real start, which adds the floor rules first');
  planProfile(c, 's', { stateDir: st, home }).apply();
  assert.deepEqual(guard('s', true), []);
});

test('a DM whose user is no owner is a stranger\'s chat to the older rules too (R-M3)', () => {
  const dm = (extra: T = {}) => [{ platform: 'whatsapp', chat: '15550000002', profile: 'a', allow_from: ['*'], dm_owner: false, ...extra }];
  assert.throws(() => load({ profiles: { a: { permission_mode: 'bypassPermissions' } }, routes: dm() }), /direct chat whose user is no owner/);
  assert.throws(() => load({ profiles: { a: { permission_mode: 'bypassPermissions' } }, routes: dm({ allow_from: ['15550000002'] }) }), /direct chat whose user is no owner/);
  assert.throws(() => load({ profiles: { a: { permissions: 'approve' } }, routes: dm() }), /a direct chat on the profile a where people/);
  load({ profiles: { a: { permission_mode: 'bypassPermissions', sandbox: true } }, routes: dm() });
  load({ profiles: { a: { permission_mode: 'bypassPermissions' } }, routes: dm({ dm_owner: undefined }) });
  load({ profiles: { a: { permission_mode: 'bypassPermissions' } }, routes: dm({ owners: ['15550000002'] }) });
});

test('a customer has no shell, the owner\'s own Claude settings do not load, and a command it is given stays out of the other folders (R-M4)', () => {
  const r = customer(), p = r.cfg.profiles.s, s = { id: 'x', started: false };
  const deny = JSON.parse(readFileSync(r.file, 'utf8')).permissions.deny;
  assert.ok(deny.includes('Bash') && deny.includes('Monitor'));
  for (const argv of [claudeArgv(p, s), claudeTuiArgv(p, s, 'claude', '/s.json', 'n')]) {
    assert.equal(argv[argv.indexOf('--setting-sources') + 1], 'project,local');
    const tools = argv[argv.indexOf('--tools') + 1].split(',');
    assert.ok(tools.includes('Read') && !tools.some((t) => ['Bash', 'Monitor', 'SendMessage', 'RemoteTrigger', 'Workflow'].includes(t)));
    assert.match(argv[argv.indexOf('--tools') + 2], /^--/, 'nothing after it reads as one more tool');
  }
  assert.deepEqual(customerArgs(r.cfg.profiles.x), []);
  const given = customer({ unsafe_ok: true, permissions: { approve: ['Bash(leads.sh *)', 'mcp__crm__lookup'] } });
  const set = JSON.parse(readFileSync(given.file, 'utf8'));
  assert.ok(!set.permissions.deny.includes('Bash'));
  assert.equal(set.sandbox.autoAllowBashIfSandboxed, false);
  assert.ok(set.sandbox.filesystem.denyRead.includes(join(given.dir, 'profiles', 'x')), 'by its path: bwrap skips a glob');
  assert.match(customerArgs(given.cfg.profiles.s)[3], /,Bash$/);
});

test('the lock follows every instruction file, real paths and odd spellings; one it cannot read stops the start (RT-2.1, R-L4)', () => {
  const r = customer(), rule = (f: string) => pathRule('Edit', f, 'claude-code', r.home), at = (f: string) => rule(join(r.cwd, f));
  mkdirSync(join(r.cwd, 'docs')); mkdirSync(join(r.cwd, '.claude', 'rules')); mkdirSync(join(r.cwd, 'prompts'));
  writeFileSync(join(r.cwd, 'docs', 'CLAUDE.md'), '@./prices.md, @odd.md)');
  writeFileSync(join(r.cwd, '.claude', 'rules', 'tone.md'), '@../../policy.md @/srv/kb/all.md');
  writeFileSync(join(r.cwd, 'prompts', 'main.md'), '@more.md');
  symlinkSync(join('prompts', 'main.md'), join(r.cwd, 'AGENTS.md'));
  const lock = customerLockRules(r.cfg, 's', r.st, r.home);
  for (const f of ['docs/prices.md', 'docs/odd.md', 'docs/odd.md)', 'policy.md', 'prompts/main.md']) assert.ok(lock.includes(at(f)), f);
  assert.ok(lock.includes(rule('/srv/kb/all.md')), 'outside the folder');
  const link = join(r.dir, 'link'); symlinkSync(r.cwd, link);
  const real = (f: string) => rule(join(realpathSync(r.cwd), f)); // macOS: the temp folder is behind a link itself
  const linked = customerLockRules({ ...r.cfg, profiles: { ...r.cfg.profiles, s: { ...r.cfg.profiles.s, cwd: link } } }, 's', r.st, r.home);
  assert.ok(linked.includes(rule(join(link, 'CLAUDE.md'))) && linked.includes(real('**/CLAUDE.md')), 'a folder behind a link, by both paths');
  for (const f of ['prompts/main.md', 'docs/prices.md']) assert.ok(linked.includes(real(f)) && linked.includes(rule(join(link, f))), `${f}, by both`);
  mkdirSync(join(r.cwd, 'GEMINI.md'));
  assert.match(r.check(), /GEMINI\.md cannot be read as a plain file/);
});

test('an owner id counts on its own platform only, and a customer\'s DM makes nobody known (R-L5)', () => {
  const c = load({ telegram: { token_env: 'T' }, owners: ['whatsapp:15550000001', 'telegram:1234'], onboard: {}, profiles: { a: { role: 'owner' }, s: { role: 'customer' } },
    routes: [group('a'), { platform: 'whatsapp', chat: '1234', profile: 's' }] });
  assert.ok(!platformOwners(c, 'whatsapp').includes('1234') && platformOwners(c, 'whatsapp').includes('15550000001'));
  assert.deepEqual(platformOwners(c, 'telegram'), ['1234']);
  const bare = load({ onboard: { owners: ['1234'] }, profiles: { s: { role: 'customer' }, x: {} }, routes: [{ platform: 'whatsapp', chat: '1234', profile: 's' }] });
  assert.deepEqual(platformOwners(bare, 'whatsapp'), []);
});

test('a profile with nothing after its name can be written to (R-L6)', () => {
  const { dir, path } = put({ profiles: { a: null }, routes: [{ platform: 'whatsapp', chat: '15550000002', profile: 'a' }] });
  mkdirSync(join(dir, 'home'));
  const cfg = loadConfig(path), st = join(dir, 'st');
  writeAccepted(cfg, st);
  assert.equal(addApproveRule({ table: path, cfg, profile: 'a', rule: 'WebFetch(domain:example.com)', instance: st }), true);
  writeFileSync(path, stringify({ ...parse(readFileSync(path, 'utf8')), profiles: { a: null } }));
  const again = loadConfig(path); writeAccepted(again, st);
  switchBackend({ table: path, cfg: again, profile: 'a', backend: 'codex', instance: st, home: join(dir, 'home') });
  assert.equal(loadConfig(path).profiles.a.backend, 'codex');
});

test('a dotted profile name is never taken for a field of another; a new capability names who gets it by role (RT-4.3, R-L7)', () => {
  const { dir, path } = put({ profiles: { shop: { role: 'owner' }, 'shop.eu': { shell: false } } });
  writeAccepted(loadConfig(path), dir);
  writeFileSync(path, readFileSync(path, 'utf8').replace('shell: false', 'shell: true') + 'capabilities:\n  c: { kind: command, run: x, when: y }\n');
  const extra = beyond(dir, loadConfig(path), [tablePath('profiles', 'shop')]);
  assert.ok(extra.includes('profiles."shop.eu".shell: false → true'), extra.join());
  assert.ok(extra.includes('capabilities.c: new, and by their role these profiles get it: shop'), extra.join());
  assert.deepEqual(beyond(dir, loadConfig(path), [tablePath('profiles', 'shop.eu'), tablePath('capabilities', 'c')]), []);
});

test('a role\'s memory leaves nothing of defaults.memory; its own mention: any draws no warning (R-L7)', () => {
  const c = load({ defaults: { memory: { dream: true, model: 'm', shared_lessons: '/x', dream_prompt: 'p.md' } }, owners: [`whatsapp:${OWNER}`], profiles: { s: { role: 'customer' }, o: { role: 'owner' } }, routes: [group('o')] });
  const m = memoryFor(c.defaults, c.profiles.s);
  assert.deepEqual([m.session_notes, m.dream, m.model, m.shared_lessons, m.dream_prompt], [false, false, '', '', '']);
  assert.ok(!configWarnings(c).some((w) => /mention: any/.test(w)));
});

test('a session never crosses between an owner\'s time and a customer\'s, whichever way the role changed (RT-4.1, R-L2)', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'angelia-map-')), 'sessions.json'), key = 'whatsapp:1';
  let role: boolean | undefined = false;
  const open = () => new SessionMap(file, undefined, () => role);
  const own = open().startNew(key);
  role = true;
  const m = open();
  assert.equal(m.getActive(key), undefined);
  assert.deepEqual(m.closed().map((x) => x.row.id), [own.id]);
  const theirs = m.ensureActive(key);
  assert.notEqual(theirs.id, own.id);
  assert.equal(open().getActive(key)?.id, theirs.id, 'kept over a restart');
  role = false;
  assert.equal(open().getActive(key), undefined, 'and back');
  role = undefined;
  assert.equal(open().getActive(key)?.id, theirs.id, 'a chat with no profile says nothing');
});

test('a plugin platform\'s chat on a customer profile has no owner in it either (RT-1.4)', () => {
  const reg = new PluginRegistry();
  reg.initPlugin({ id: 'p' });
  reg.addPlatform('p', { id: 'room', resolveRoute: (key: string) => ({ platform: 'room', chat: key.slice(5), profile: key.slice(5), allow_from: ['*'], owners: [] }) as never });
  const c = load({ profiles: { s: { role: 'customer' }, o: { role: 'owner' } } });
  assert.deepEqual([reg.resolvePlatform('room:s', c)?.route.dm_owner, reg.resolvePlatform('room:o', c)?.route.dm_owner], [false, undefined]);
});

test('skill, command and agent files with rights of their own stop the start, also behind a link; a listed skill does not (N-M1)', () => {
  const r = customer(), cli = join(r.cwd, '.claude'), out = join(r.dir, 'outside');
  const put1 = (f: string, front: string) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, `---\nname: x\n${front}\n---\nbody\n`); };
  put1(join(cli, 'skills', 'plain', 'SKILL.md'), 'description: fine');
  assert.equal(r.check(), '');
  const cases: [string, string, RegExp][] = [
    ['skills/a/SKILL.md', 'allowed-tools: WebFetch, Read', /allowed-tools/], ['commands/deep/b.md', 'allowed_tools: [Read]', /allowed_tools/], ['agents/c.md', 'permissionMode: bypassPermissions', /permissionMode/],
    ['agents/d.md', 'hooks:\n  PreToolUse: []', /hooks/], ['agents/e.md', 'description: a: b: c\nmcpServers: x', /mcpServers/],
  ];
  for (const [f, front, re] of cases) {
    put1(join(cli, f), front);
    assert.match(r.check(), re, f); assert.match(r.check(), /has rights of its own/);
    rmSync(join(cli, f));
  }
  put1(join(r.cwd, 'sub', '.claude', 'agents', 'n.md'), 'hooks: {}');
  assert.match(r.check(), /sub\/\.claude\/agents\/n\.md/, 'a folder below has its own');
  rmSync(join(r.cwd, 'sub'), { recursive: true });
  put1(join(out, 'SKILL.md'), 'hooks: {}');
  symlinkSync(out, join(cli, 'skills', 'linked'));
  assert.match(r.check(), /skills\/linked\/SKILL\.md/);
  rmSync(join(cli, 'skills', 'linked'));
  writeFileSync(join(r.cwd, 'CLAUDE.md'), '@.claude/agents/f.md');
  put1(join(cli, 'agents', 'f.md'), 'tools: Read');
  assert.match(r.check(), /f\.md \(tools\)/, 'one that is imported too');
  const listed = customer({ capabilities: ['linked'] }, { capabilities: { linked: { kind: 'skill', path: out } } });
  assert.equal(listed.check(), '', 'the owner listed it on the profile');
});

test('every folder a customer may write has its instructions and CLI folders closed (N-M2)', () => {
  const kb = mkdtempSync(join(tmpdir(), 'angelia-kb-')), more = mkdtempSync(join(tmpdir(), 'angelia-more-'));
  writeFileSync(join(kb, 'CLAUDE.md'), '@tone.md');
  const r = customer({ capabilities: ['kb'], add_dirs: [more] }, { capabilities: { kb: { kind: 'directory', path: kb } } });
  assert.equal(r.check(), '');
  const deny = JSON.parse(readFileSync(r.file, 'utf8')).permissions.deny;
  for (const f of [join(kb, '**', 'CLAUDE.md'), join(kb, '.claude', '**'), join(kb, 'tone.md'), join(more, 'AGENTS.md'), join(more, '**', '.claude', '**')]) assert.ok(deny.includes(pathRule('Edit', f, 'claude-code', r.home)), f);
});

test('imports of a linked instruction file count from both places; an import that cannot be read stops the start; a folder after an @ stays open (R-L4, N-L7)', () => {
  const r = customer(), shared = join(r.dir, 'shared'), rule = (f: string) => pathRule('Edit', f, 'claude-code', r.home);
  mkdirSync(shared); mkdirSync(join(r.cwd, 'data')); writeFileSync(join(shared, 'C.md'), '@rules.md and @data/');
  symlinkSync(join(shared, 'C.md'), join(r.cwd, 'AGENTS.md'));
  const lock = customerLockRules(r.cfg, 's', r.st, r.home);
  assert.ok(lock.includes(rule(join(realpathSync(shared), 'rules.md'))) && lock.includes(rule(join(r.cwd, 'rules.md'))));
  assert.ok(!lock.some((x) => x.includes('/profiles/s/data')), 'its own working folder');
  writeFileSync(join(r.cwd, 'CLAUDE.md'), '@secret.md'); writeFileSync(join(r.cwd, 'secret.md'), 'x');
  assert.deepEqual(customerLock(r.cfg.profiles.s, r.home).imports, [join(r.cwd, 'secret.md')]);
  if (process.getuid?.() !== 0) { chmodSync(join(r.cwd, 'secret.md'), 0); assert.match(r.check(), /secret\.md cannot be read/); }
});

test('unsafe_ok opens hosts for an approved command, never a socket (N-L6)', () => {
  const r = customer({ unsafe_ok: true, permissions: { approve: ['Bash(x.sh)'] } });
  r.edit((s) => { s.sandbox.network.allowedDomains = ['example.com']; });
  assert.equal(r.check(), '');
  for (const k of ['allowAllUnixSockets', 'allowLocalBinding']) { r.edit((s) => { s.sandbox.network[k] = true; }); assert.match(r.check(), new RegExp(k)); r.edit((s) => { delete s.sandbox.network[k]; }); }
});

test('a login kept in the owner\'s Claude settings is pointed out, by name only (N-L5)', () => {
  const r = customer();
  assert.ok(!floorWarnings(r.cfg, r.st, r.home).some((w) => /login/.test(w)));
  mkdirSync(join(r.home, '.claude')); writeFileSync(join(r.home, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: 'x', env: { ANTHROPIC_API_KEY: 'sk-secret', ANTHROPIC_DEFAULT_OPUS_MODEL: 'm' } }));
  const w = floorWarnings(r.cfg, r.st, r.home).find((x) => /login/.test(x)) ?? '';
  assert.match(w, /profiles\.s: .*\(apiKeyHelper, env\.ANTHROPIC_API_KEY\)/);
  assert.ok(!w.includes('sk-secret'));
});
