import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { Config, Profile, Route } from '../src/instance/config/schema.js';
import { loadConfig } from '../src/instance/config/load.js';
import { readAccepted, writeAccepted, tableDiff } from '../src/instance/accepted.js';
import { applyReload, chatChange, classifyTable, planReload, ReloadChanged, type ReloadOpts } from '../src/instance/live-table.js';
import { launchCheck, planProfile } from '../src/capabilities/compile.js';
import { tmp } from './tmp.js';

/** Which changes of the table go in live, and the taking of one: files, the accepted copy, the config in memory. */
type T = Record<string, any>;
const base = (): T => ({
  capabilities: { notes: { kind: 'directory', path: '/srv/notes' }, bank: { kind: 'mcp', command: 'bank', env: ['BANK_KEY'] } },
  profiles: { a: { cwd: '/srv/a', plugins: { guard: true } }, b: { cwd: '/srv/b' } },
  routes: [{ platform: 'telegram', chat: '1', profile: 'a' }, { platform: 'telegram', chat: '2', profile: 'b' }],
  telegram: {},
});
const sorted = (change: (t: T) => void) => {
  const now = base();
  change(now);
  const c = classifyTable(Config.parse(base()), Config.parse(now));
  return { live: c.live.map((x) => x.at.join('.')), restart: c.restart.map((x) => x.at.join('.')) };
};

/** Every key of the three schemas that is not on the live list, with why. A new key fails here until someone decides. */
const RESTART = {
  profile: ['role', 'cwd'],
  route: ['platform', 'chat', 'thread', 'memory'], // its name; memory is never set on a route
  defaults: ['hold_unmatched_minutes', 'max_out_per_min', 'permission_timeout_minutes', 'platform_down_alert_minutes', 'daemon_down_alert_minutes', 'session_brief', 'role', 'notify', 'private_paths'],
};
test('every key of a profile, a route and the defaults is on the live list or on the restart list, and an unknown one needs a restart', () => {
  const was = Config.parse(base());
  // Straight at the sorter: values the schema would refuse are fine, only the place counts.
  const live = (at: string[]) => { const now = structuredClone(was) as T; let o = now; for (const k of at.slice(0, -1)) o = o[k]; o[at.at(-1)!] = 'y'; return classifyTable(was, now as Config).restart.length === 0; };
  for (const k of Object.keys(Profile.shape)) assert.equal(k === 'plugins' || live(['profiles', 'a', k]), !RESTART.profile.includes(k), `profiles.*.${k}`);
  for (const k of Object.keys(Route.shape)) if (!RESTART.route.includes(k) && k !== 'plugins') assert.ok(live(['routes', '0', k]), `routes[].${k}`);
  for (const k of Object.keys(Config.shape.defaults.unwrap().shape)) assert.equal(live(['defaults', k]), !RESTART.defaults.includes(k), `defaults.${k}`);
  assert.equal(live(['profiles', 'a', 'made_up']), false);
  assert.equal(live(['routes', '0', 'made_up']), false);
  assert.equal(live(['defaults', 'made_up']), false);
  assert.equal(live(['made_up']), false);
});

test('top level: platforms, turn_origin, owners and plugins need a restart; onboard does not', () => {
  assert.deepEqual(sorted((t) => { t.whatsapp = {}; }).restart.slice(0, 1), ['whatsapp']);
  assert.ok(sorted((t) => { t.telegram = { token_env: 'OTHER' }; }).restart.length);
  assert.ok(sorted((t) => { t.turn_origin = { owners: ['telegram:1'] }; }).restart.length);
  assert.ok(sorted((t) => { t.owners = ['telegram:1']; }).restart.length);
  assert.ok(sorted((t) => { t.plugins = { other: true }; }).restart.length);
  assert.deepEqual(sorted((t) => { t.onboard = { owners: ['1'] }; }).restart, []);
});

test('a plugin: live where its code is loaded, a restart where it is new or goes everywhere', () => {
  assert.deepEqual(sorted((t) => { t.profiles.b.plugins = { guard: true }; }), { live: ['profiles.b.plugins.guard'], restart: [] });
  assert.deepEqual(sorted((t) => { t.routes[1].plugins = { guard: { x: 1 } }; }).restart, []);
  assert.ok(sorted((t) => { t.profiles.b.plugins = { fresh: true }; }).restart.length);
  assert.ok(sorted((t) => { t.profiles.a.plugins = {}; }).restart.length, 'its listeners would go on hearing every chat');
  assert.ok(sorted((t) => { t.profiles.c = { cwd: '/srv/c', plugins: { fresh: true } }; }).restart.length, 'in a new profile too');
});

test('a capability: live, but not one that brings or takes the name of a secret', () => {
  assert.deepEqual(sorted((t) => { t.capabilities.more = { kind: 'directory', path: '/srv/more' }; }).restart, []);
  assert.deepEqual(sorted((t) => { t.capabilities.bank.command = 'bank2'; }).restart, []);
  assert.ok(sorted((t) => { t.capabilities.mail = { kind: 'mcp', command: 'mail', env: ['MAIL_KEY'] }; }).restart.length);
  assert.ok(sorted((t) => { delete t.capabilities.bank; }).restart.length);
});

test('a new profile and route, and a removed one, are live with every field they have', () => {
  const add = sorted((t) => { t.profiles.c = { cwd: '/srv/c', role: 'owner', shell: true }; t.routes.push({ platform: 'telegram', chat: '3', profile: 'c' }); });
  assert.deepEqual(add.restart, []);
  assert.ok(add.live.includes('profiles.c') && add.live.includes('routes.telegram:3'));
  assert.deepEqual(sorted((t) => { delete t.profiles.b; t.routes.pop(); }), { live: ['profiles.b', 'routes.telegram:2'], restart: [] });
});

test('tableDiff with the free fields sees a model; the list the owner accepts does not', () => {
  const was = Config.parse(base()), now = Config.parse({ ...base(), profiles: { ...base().profiles, a: { ...base().profiles.a, model: 'opus' } } });
  assert.deepEqual(tableDiff(was, now), []);
  assert.deepEqual(tableDiff(was, now, { free: true }).map((c) => c.line), ['profiles.a.model: "opus"']);
});

/** An instance on disk: two compiled profiles on an accepted table, and the config the daemon runs on. */
function instance(t: TestContext, extra: T = {}) {
  const dir = tmp(t, 'angelia-live-'), table = join(dir, 'routing.yaml'), state = join(dir, 'st'), home = join(dir, 'home');
  for (const d of ['a', 'b', 'c', 'home', 'more']) mkdirSync(join(dir, d));
  const raw: T = { telegram: {}, capabilities: { more: { kind: 'directory', path: join(dir, 'more') } }, profiles: { a: { cwd: join(dir, 'a') }, b: { cwd: join(dir, 'b') } }, routes: [{ platform: 'telegram', chat: '1', profile: 'a' }, { platform: 'telegram', chat: '2', profile: 'b' }], ...extra };
  const write = (change?: (t: T) => void) => { change?.(raw); writeFileSync(table, stringify(raw)); };
  write();
  const cfg = loadConfig(table), o: ReloadOpts = { table, cfg, instance: state, home };
  writeAccepted(cfg, state);
  for (const p of ['a', 'b']) planProfile(cfg, p, { stateDir: state, home }).apply();
  const file = (p: string, f = '.claude/settings.json') => (existsSync(join(dir, p, f)) ? readFileSync(join(dir, p, f), 'utf8') : undefined);
  return { dir, table, state, home, cfg, o, write, file, plan: () => planReload(o), apply: (f = planReload(o).fingerprint) => applyReload(o, f) };
}

test('taken: the touched profile is compiled, the accepted copy is the new table, and the same config objects hold it', (t) => {
  const r = instance(t), { profiles, routes, defaults } = r.cfg, b = r.cfg.profiles.b, fileB = r.file('b');
  r.write((x) => { x.profiles.a.capabilities = ['more']; x.profiles.a.shell = true; x.defaults = { peer_in_a_row: 9 }; });
  const p = r.plan();
  assert.deepEqual([p.restart, p.free], [[], []]);
  assert.deepEqual(p.ask.sort(), ['defaults.peer_in_a_row: 5 → 9', 'profiles.a.capabilities: + "more"', 'profiles.a.shell: false → true']);
  assert.equal(r.cfg.profiles.a.shell, false, 'a plan writes nothing');
  const a = r.apply();
  assert.deepEqual([a.compiled, [...a.relaunch], a.added, a.removed], [['a'], [['a', 'soft']], [], []]);
  assert.ok(profiles === r.cfg.profiles && routes === r.cfg.routes && defaults === r.cfg.defaults, 'held by reference all over the daemon');
  assert.ok(r.cfg.profiles.b === b, 'an untouched profile is the same object');
  assert.deepEqual([r.cfg.profiles.a.shell, r.cfg.defaults.peer_in_a_row], [true, 9]);
  assert.equal(readAccepted(r.state)!.profiles.a.shell, true);
  assert.match(r.file('a')!, /more/);
  assert.equal(r.file('b'), fileB);
  assert.deepEqual(r.plan().ask.concat(r.plan().free), []);
});

test('a session ends at once where something may be taken away, and may wait for its work where it only gets more', (t) => {
  const level = (first: (x: T) => void, then: (x: T) => void) => { const r = instance(t, {}); r.write(first); r.apply(); r.write(then); return r.apply().relaunch.get('a'); };
  const none = () => {};
  assert.equal(level((x) => { x.profiles.a.capabilities = ['more']; }, (x) => { x.profiles.a.capabilities = []; }), 'hard');
  assert.equal(level(none, (x) => { x.profiles.a.model = 'opus'; }), 'soft');
  assert.equal(level(none, (x) => { x.profiles.a.permission_mode = 'plan'; }), 'hard');
  assert.equal(level(none, (x) => { x.profiles.a.add_dirs = ['/tmp']; }), 'soft');
  assert.equal(level((x) => { x.profiles.a.add_dirs = ['/tmp', '/var']; }, (x) => { x.profiles.a.add_dirs = ['/tmp']; }), 'hard');
  assert.equal(level((x) => { x.profiles.a.capabilities = ['more']; }, (x) => { x.capabilities.more.path = '/tmp'; }), 'hard', 'the capability itself is another one');
  assert.equal(level(none, (x) => { x.profiles.a.permissions = 'refuse'; x.profiles.a.language = 'he'; }), undefined, 'the daemon reads these itself');
});

test('chatChange: a chat that lost its route or got another profile, and what its route says of the CLI', () => {
  const a = { relaunch: new Map([['p', 'soft' as const]]) } as never, one = { profile: 'p' };
  assert.deepEqual(chatChange(a, one, undefined), { how: 'hard', moved: true });
  assert.deepEqual(chatChange(a, one, { profile: 'q' }), { how: 'hard', moved: true });
  assert.deepEqual(chatChange(a, one, one), { how: 'soft', moved: false });
  assert.deepEqual(chatChange(a, one, { profile: 'p', backend: 'grok' }), { how: 'hard', moved: false });
  assert.deepEqual(chatChange(a, { profile: 'q' }, { profile: 'q', model: 'opus' }), { how: 'soft', moved: false });
  assert.equal(chatChange(a, { profile: 'q' }, { profile: 'q' }), undefined);
  assert.equal(chatChange(a, undefined, one), undefined, 'a new chat has no old session');
});

test('an edit after the plan is refused, a free field too, and nothing is taken', (t) => {
  const r = instance(t);
  r.write((x) => { x.profiles.a.shell = true; });
  const { fingerprint } = r.plan();
  r.write((x) => { x.profiles.a.model = 'opus'; });
  assert.throws(() => r.apply(fingerprint), ReloadChanged);
  assert.equal(r.cfg.profiles.a.shell, false);
  assert.equal(readAccepted(r.state)!.profiles.a.shell, false);
  const second = r.plan().fingerprint;
  r.apply(second);
  assert.throws(() => r.apply(second), ReloadChanged, 'one yes takes it once');
});

test('mixed with a change that needs a restart, nothing goes in', (t) => {
  const r = instance(t);
  r.write((x) => { x.profiles.a.shell = true; x.defaults = { session_brief: false }; });
  const p = r.plan();
  assert.deepEqual(p.restartFields, ['defaults.session_brief']);
  assert.match(p.restart[0], /^defaults\.session_brief: true → false \(read when the daemon starts\)$/);
  assert.throws(() => r.apply(p.fingerprint), /need a restart/);
  assert.equal(r.cfg.profiles.a.shell, false);
});

test('the names of chats and profiles are not in the fields an agent is told', (t) => {
  const r = instance(t);
  r.write((x) => { x.profiles.a.role = 'owner'; x.routes[0].plugins = { fresh: true }; });
  assert.deepEqual(r.plan().restartFields.sort(), ['profiles.<name>.role', 'routes.<chat>.plugins']);
});

test('accepted on the host already: it needs no yes, and is still taken', (t) => {
  const r = instance(t);
  r.write((x) => { x.profiles.a.shell = true; });
  writeAccepted(loadConfig(r.table), r.state);
  const p = r.plan();
  assert.deepEqual([p.ask, p.free], [[], ['profiles.a.shell: false → true']]);
  r.apply(p.fingerprint);
  assert.equal(r.cfg.profiles.a.shell, true);
});

test('a new profile: compiled, closed to the others, and every other profile\'s rules name its folder', (t) => {
  const r = instance(t);
  r.write((x) => { x.profiles.c = { cwd: join(r.dir, 'c') }; x.routes.push({ platform: 'telegram', chat: '3', profile: 'c' }); });
  const a = r.apply();
  assert.deepEqual([a.added, a.compiled], [['c'], ['c']]);
  assert.deepEqual(launchCheck(r.cfg, 'c', r.state, r.home), []);
  assert.ok(r.file('b')!.includes(join(r.dir, 'c')), 'b may not read it');
  assert.equal(r.cfg.routes.length, 3);
  r.write((x) => { delete x.profiles.c; x.routes.pop(); });
  assert.deepEqual(r.apply().removed, ['c']);
  assert.equal(Object.hasOwn(r.cfg.profiles, 'c'), false);
});

/** Every file the taking may write, as it is now. */
const snapshot = (r: ReturnType<typeof instance>) => JSON.stringify(['a', 'b', 'c'].map((p) => ['.claude/settings.json', '.claude/angelia-compiled.json', 'CLAUDE.md', '.mcp.json'].map((f) => r.file(p, f) ?? null)).concat([['a', 'b', 'c'].map((p) => { const f = join(r.state, 'compiled', `${p}.json`); return existsSync(f) ? readFileSync(f, 'utf8') : null; })]));

test('all or nothing: a conflict in one profile, or an accepted copy that cannot be written, puts back every file', (t) => {
  const r = instance(t), before = snapshot(r), acc = JSON.stringify(readAccepted(r.state));
  // c's own instruction file is a link: compile writes through none. a comes first and is fine.
  writeFileSync(join(r.dir, 'c', '.claude'), 'not a folder');
  r.write((x) => { x.profiles.a.capabilities = ['more']; x.profiles.c = { cwd: join(r.dir, 'c') }; });
  assert.throws(() => r.apply());
  const same = () => { assert.equal(snapshot(r), before); assert.equal(JSON.stringify(readAccepted(r.state)), acc); assert.deepEqual([r.cfg.profiles.a.capabilities, Object.keys(r.cfg.profiles)], [[], ['a', 'b']]); };
  same();
  r.write((x) => { delete x.profiles.c; x.profiles.d = { cwd: join(r.dir, 'more') }; });
  mkdirSync(join(r.state, 'compiled', 'table', 'accepted.json.tmp'));
  assert.throws(() => r.apply());
  same();
  assert.equal(existsSync(join(r.dir, 'more', '.claude', 'settings.json')), false, 'a new profile\'s files go too');
});

test('a table that does not load, or a writer at work, is a reason and no change', (t) => {
  const r = instance(t);
  writeFileSync(r.table, 'profiles: [');
  assert.throws(() => r.plan(), /does not load/);
  r.write((x) => { x.profiles.a.shell = true; });
  const { fingerprint } = r.plan();
  writeFileSync(`${r.table}.lock`, String(process.pid));
  assert.throws(() => r.apply(fingerprint), /being written by another process/);
  assert.equal(r.cfg.profiles.a.shell, false);
});

test('a profile removed leaves its name in the others\' rules; taking it out later is no reason to cut their work', (t) => {
  const r = instance(t);
  r.write((x) => { x.profiles.c = { cwd: join(r.dir, 'c') }; });
  r.apply();
  r.write((x) => { delete x.profiles.c; });
  r.apply();
  r.write((x) => { x.profiles.b.language = 'he'; });
  assert.equal(r.apply().relaunch.get('b'), 'soft');
  assert.ok(!r.file('b')!.includes(join(r.dir, 'c')));
});
