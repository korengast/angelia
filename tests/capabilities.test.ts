import { test } from 'node:test';
import { tmuxSocketDirs } from '../src/brain/tmux.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { loadConfig, ConfigError, configWarnings } from '../src/instance/config/load.js';
import { resolveProfile } from '../src/capabilities/resolve.js';
import { planProfile, planText, readRecord, strictMcpArgs, pathRule, linkText, RECORD, launchCheck, recordTmuxBase, seedGuards, floorWarnings, profileFloor, nestingWarnings, originOpenedRefusal } from '../src/capabilities/compile.js';
import { claudeArgv, piArgv } from '../src/brain/argv.js';
import { SELF_START } from '../src/daemon/self.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'angelia-cap-'));

/** A skill library, a profile folder, and a table written to disk so the real loader reads it. */
function rig(extra: (lib: string, cwd: string) => Record<string, unknown> = () => ({})) {
  const root = tmp();
  const lib = join(root, 'skills');
  for (const s of ['fitness', 'ledger', 'maps']) { mkdirSync(join(lib, s), { recursive: true }); writeFileSync(join(lib, s, 'SKILL.md'), `---\nname: ${s}\n---\n`); }
  const cwd = join(root, 'profile');
  mkdirSync(cwd);
  const home = join(root, 'home');
  mkdirSync(home);
  const table = {
    capabilities: {
      transcribe: { kind: 'command', run: 'angelia transcribe <path>', when: 'a voice note arrives' },
      fitness: { kind: 'skill', path: join(lib, 'fitness') },
      maps: { kind: 'skill', path: join(lib, 'maps') },
      'ledger': { kind: 'skill', path: join(lib, 'ledger'), secrets: [join(root, 'secrets', 'bank')] },
      'bank-api': { kind: 'mcp', command: 'bash', args: ['bank.sh'], env: ['BANK_USER'], when: 'balances' },
      'fx-rates': { kind: 'mcp', command: 'node', args: ['fx.js'], when: 'exchange rates' },
    },
    defaults: { capabilities: ['transcribe', 'maps'], deny: ['ledger', 'bank-api'] },
    profiles: { home: { cwd, permission_mode: 'acceptEdits', capabilities: ['fitness', 'fx-rates'] } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'home' }],
    telegram: {},
    ...extra(lib, cwd),
  };
  const path = join(root, 'routing.yaml');
  writeFileSync(path, stringify(table));
  return { root, lib, cwd, home, path, cfg: () => loadConfig(path) };
}

function writeTable(path: string, mutate: (t: any) => void) {
  const t = parse(readFileSync(path, 'utf8'));
  mutate(t);
  writeFileSync(path, stringify(t));
}

test('the loader refuses unknown names, a name both given and denied, and a secret value where a name belongs', () => {
  const r = rig();
  writeTable(r.path, (t) => { t.profiles.home.deny = ['nope']; });
  assert.throws(() => r.cfg(), /profiles\.home\.deny: unknown capability "nope"/);
  writeTable(r.path, (t) => { t.profiles.home.deny = ['fitness']; });
  assert.throws(() => r.cfg(), /fitness both given and denied/);
  writeTable(r.path, (t) => { delete t.profiles.home.deny; t.capabilities['bank-api'].env = ['BANK_USER=hunter2']; });
  assert.throws(() => r.cfg(), ConfigError);
  writeTable(r.path, (t) => { t.capabilities['bank-api'].env = ['BANK_USER']; t.capabilities.x = { kind: 'mcp', when: 'no command' }; });
  assert.throws(() => r.cfg(), /either command or url/);
});

test('precedence: defaults, except, the profile lifting a default deny, and the profile deny beating all', () => {
  const r = rig();
  let res = resolveProfile(r.cfg(), 'home');
  assert.deepEqual([...res.allowed.keys()], ['fitness', 'fx-rates', 'maps', 'transcribe']);
  assert.deepEqual([...res.denied.keys()], ['bank-api', 'ledger']);
  writeTable(r.path, (t) => { t.profiles.home.except = ['maps']; t.profiles.home.capabilities.push('bank-api'); t.profiles.home.deny = ['transcribe']; });
  res = resolveProfile(r.cfg(), 'home');
  assert.deepEqual([...res.allowed.keys()], ['bank-api', 'fitness', 'fx-rates']);
  assert.deepEqual([...res.denied.keys()], ['ledger', 'transcribe']);
});

test('compile (claude-code): links, strict MCP, deny floor in the //abs form, a managed block; hand entries survive; a rerun is a no-op', () => {
  const r = rig();
  mkdirSync(join(r.cwd, '.claude'));
  writeFileSync(join(r.cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(~/.old-gateway/.env)'] }, model: 'x' }));
  writeFileSync(join(r.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'mine' } } }));
  writeFileSync(join(r.cwd, 'CLAUDE.md'), '# Home\nFor a voice note run angelia transcribe on it.\n');

  const pl = planProfile(r.cfg(), 'home', { home: r.home });
  assert.deepEqual(pl.conflicts, []);
  assert.ok(pl.changes.includes(`+ skill link fitness → ${join(r.lib, 'fitness')}`));
  assert.ok(pl.changes.some((c) => c.startsWith('+ strict MCP')));
  assert.match(pl.duplicates[0], /angelia transcribe/);
  pl.apply();

  assert.equal(readlinkSync(join(r.cwd, '.claude', 'skills', 'fitness')), join(r.lib, 'fitness'));
  assert.ok(!existsSync(join(r.cwd, '.claude', 'skills', 'ledger')), 'a denied skill is absent, not merely denied');
  const mcp = JSON.parse(readFileSync(join(r.cwd, '.mcp.json'), 'utf8'));
  assert.deepEqual(Object.keys(mcp.mcpServers).sort(), ['fx-rates', 'mine']);
  assert.ok(!('bank-api' in mcp.mcpServers));
  const settings = JSON.parse(readFileSync(join(r.cwd, '.claude', 'settings.json'), 'utf8'));
  assert.equal(settings.model, 'x');
  assert.ok(settings.permissions.deny.includes('Read(~/.old-gateway/.env)'), 'the hand entry survives');
  assert.ok(settings.permissions.deny.includes('mcp__bank-api'));
  assert.ok(settings.permissions.deny.includes('Skill(ledger)'));
  assert.ok(settings.permissions.deny.includes(`Read(/${join(r.lib, 'ledger')}/**)`), 'Claude reads //abs as absolute');
  assert.ok(settings.permissions.deny.includes(`Read(/${join(r.root, 'secrets', 'bank')})`));
  const md = readFileSync(join(r.cwd, 'CLAUDE.md'), 'utf8');
  assert.ok(md.includes(SELF_START) && md.includes('- transcribe: run `angelia transcribe <path>` when a voice note arrives.'));
  assert.ok(md.includes('# Home\nFor a voice note'), 'hand text kept');
  assert.equal(readRecord(r.cwd)!.mcpStrict, true);
  assert.deepEqual(strictMcpArgs(r.cwd), ['--strict-mcp-config', '--mcp-config', join(r.cwd, '.mcp.json')]);
  const argv = claudeArgv(r.cfg().profiles.home, { id: 's', started: false });
  assert.ok(argv.includes('--strict-mcp-config'));

  const again = planProfile(r.cfg(), 'home', { home: r.home });
  assert.deepEqual(again.changes, [], planText(again));
});

test('compile: a profile that denies no MCP server is not strict, so user-level servers still load', () => {
  const r = rig();
  writeTable(r.path, (t) => { t.profiles.home.capabilities.push('bank-api', 'ledger'); });
  const pl = planProfile(r.cfg(), 'home', { home: r.home });
  assert.ok(!pl.changes.some((c) => c.includes('strict MCP')));
  assert.ok(pl.notes.some((n) => /not strict/.test(n)));
  pl.apply();
  assert.equal(readRecord(r.cwd)!.mcpStrict, false);
  assert.deepEqual(strictMcpArgs(r.cwd), []);
  writeTable(r.path, (t) => { t.profiles.home.capabilities = t.profiles.home.capabilities.filter((n: string) => n !== 'bank-api'); });
  assert.ok(planProfile(r.cfg(), 'home', { home: r.home }).changes.includes('+ strict MCP: only this folder\'s .mcp.json is loaded; user-level servers (such as github, tavily) are left out'));
});

test('compile removes only what it wrote when a capability goes away', () => {
  const r = rig();
  planProfile(r.cfg(), 'home', { home: r.home }).apply();
  const settingsPath = join(r.cwd, '.claude', 'settings.json');
  const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
  s.permissions.deny.push('Bash(rm -rf *)');
  writeFileSync(settingsPath, JSON.stringify(s));
  writeTable(r.path, (t) => { t.profiles.home.capabilities = ['fx-rates']; t.defaults.deny = ['bank-api']; });
  const pl = planProfile(r.cfg(), 'home', { home: r.home });
  assert.ok(pl.changes.includes('- skill link fitness'));
  pl.apply();
  assert.ok(!existsSync(join(r.cwd, '.claude', 'skills', 'fitness')));
  const after = JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny;
  assert.ok(after.includes('Bash(rm -rf *)'), 'a hand deny entry is never removed');
  assert.ok(!after.includes('Skill(ledger)'), 'an entry compile wrote and no longer wants is removed');
  assert.ok(after.includes('mcp__bank-api'));
});

test('compile refuses rather than fixes: a hand server that is denied, a denied skill left in place, one installed for everyone', () => {
  const r = rig();
  writeFileSync(join(r.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { 'bank-api': { command: 'bash' } } }));
  mkdirSync(join(r.cwd, '.claude', 'skills'), { recursive: true });
  symlinkSync(join(r.lib, 'ledger'), join(r.cwd, '.claude', 'skills', 'ledger'));
  mkdirSync(join(r.home, '.claude', 'skills', 'ledger'), { recursive: true });
  const pl = planProfile(r.cfg(), 'home', { home: r.home });
  assert.equal(pl.conflicts.length, 3, planText(pl));
  assert.match(pl.conflicts.join('\n'), /lists "bank-api", which this profile denies/);
  assert.match(pl.conflicts.join('\n'), /typed as \/ledger/);
  assert.match(pl.conflicts.join('\n'), /installed for every profile/);
  assert.throws(() => pl.apply(), /3 conflict/);
  assert.ok(!existsSync(join(r.cwd, RECORD)), 'nothing written');
});

test('compile (grok): /abs path rules, self text and lines in one block, allowed MCP left as a note', () => {
  const r = rig();
  writeTable(r.path, (t) => { t.profiles.home.backend = 'grok'; });
  writeFileSync(join(r.home, '.claude.json'), JSON.stringify({ mcpServers: { github: {}, 'fx-rates': {} }, projects: { secret: 'x' } }));
  const pl = planProfile(r.cfg(), 'home', { home: r.home, self: (n) => `SELF ${n}` });
  assert.match(pl.notes.join('\n'), /grok: allowed MCP servers are not written yet \(fx-rates\)/);
  pl.apply();
  const deny = JSON.parse(readFileSync(join(r.cwd, '.claude', 'settings.json'), 'utf8')).permissions.deny;
  assert.ok(deny.includes(`Read(${join(r.lib, 'ledger')}/**)`), 'grok reads /abs as absolute');
  assert.ok(!deny.some((d: string) => d.startsWith('Skill(')), 'grok skips Skill() as an unknown prefix');
  assert.ok(deny.includes('mcp__github'), 'a user-level server grok would load is denied by name');
  assert.ok(!deny.includes('mcp__fx-rates'), 'unless the profile was given it');
  assert.ok(!existsSync(join(r.cwd, '.mcp.json')));
  const md = readFileSync(join(r.cwd, 'CLAUDE.md'), 'utf8');
  assert.ok(md.indexOf('SELF home') < md.indexOf('- transcribe:'));
  assert.equal(readRecord(r.cwd)!.mcpStrict, false);
  assert.equal(pathRule('Read', '/a/b', 'claude-code'), 'Read(//a/b)');
  assert.equal(pathRule('Read', '/a/b', 'grok'), 'Read(/a/b)');
  writeFileSync(join(r.cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: [...deny, 'Read(~/.env)'] } }));
  assert.match(planProfile(r.cfg(), 'home', { home: r.home, self: (n) => `SELF ${n}` }).notes.join('\n'), /grok ignores rules written with ~.*deny Read\(~\/\.env\)/);
  assert.equal(pathRule('Read', '/h/me/x/**', 'claude-code', '/h/me'), 'Read(~/x/**)', 'Claude: under home as ~/');
  assert.equal(pathRule('Read', '/h/meow/x', 'claude-code', '/h/me'), 'Read(//h/meow/x)', 'a sibling folder is not under home');
  assert.equal(pathRule('Read', '/h/me/x', 'grok', '/h/me'), 'Read(/h/me/x)', 'grok ignores ~ (measured), so it keeps /abs');
  // A malformed user file is not read as "no servers": that would drop every mcp__ deny on this write.
  writeFileSync(join(r.home, '.claude.json'), '{"mcpServers": {"github": {}');
  assert.throws(() => planProfile(r.cfg(), 'home', { home: r.home }), /\.claude\.json is not valid JSON/);
});

test('an uncompiled profile gets no MCP flags', () => {
  assert.deepEqual(strictMcpArgs(tmp()), []);
});

/** A workspace laid out as the guide says: the table at its root, a skill in _capabilities/. */
function workspaceRig() {
  const home = tmp();
  const ws = join(home, '.angelia', 'workspace');
  const skill = join(ws, '_capabilities', 'skills', 'coach');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: coach\n---\n');
  const outside = join(home, 'old-skills', 'maps');
  mkdirSync(outside, { recursive: true });
  const cwd = join(ws, 'profiles', 'home');
  mkdirSync(cwd, { recursive: true });
  const path = join(ws, 'routing.yaml');
  writeFileSync(path, stringify({
    capabilities: {
      coach: { kind: 'skill', path: '_capabilities/skills/coach' },
      maps: { kind: 'skill', path: outside },
      docs: { kind: 'directory', path: join(home, 'Documents') },
    },
    profiles: { home: { cwd, permission_mode: 'acceptEdits', capabilities: ['coach', 'maps'] } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'home' }],
    telegram: {},
  }));
  return { home, ws, skill, outside, cwd, path };
}

test('a relative capability path is read from the table\'s folder, not from where the command runs', () => {
  const r = workspaceRig();
  const here = process.cwd();
  try {
    process.chdir(tmpdir());
    assert.equal((loadConfig(r.path).capabilities.coach as { path: string }).path, r.skill);
  } finally { process.chdir(here); }
});

test('check-config warns about a skill outside the workspace, not about a data folder', () => {
  const r = workspaceRig();
  const w = configWarnings(loadConfig(r.path), r.ws);
  assert.ok(w.some((l) => /capabilities\.maps: the skill lives outside the workspace/.test(l) && l.includes('_capabilities/skills/maps')), w.join('\n'));
  assert.ok(!w.some((l) => l.startsWith('capabilities.coach')), w.join('\n'));
  assert.ok(!w.some((l) => /capabilities\.docs: .*outside/.test(l)), w.join('\n'));
  assert.ok(!configWarnings(loadConfig(r.path)).some((l) => /outside the workspace/.test(l)), 'no workspace given: no such warning');
});

test('a skill in the workspace is linked relatively, so a clone on another machine still resolves it', () => {
  const r = workspaceRig();
  const pl = planProfile(loadConfig(r.path), 'home', { home: r.home });
  assert.deepEqual(pl.conflicts, []);
  pl.apply();
  const coach = readlinkSync(join(r.cwd, '.claude', 'skills', 'coach'));
  assert.equal(coach, join('..', '..', '..', '..', '_capabilities', 'skills', 'coach'));
  assert.ok(existsSync(join(r.cwd, '.claude', 'skills', 'coach', 'SKILL.md')));
  // Outside the workspace, sharing only the home folder: the full path, as before.
  assert.equal(readlinkSync(join(r.cwd, '.claude', 'skills', 'maps')), r.outside);
  assert.equal(linkText('/srv/a/x', '/srv/b', '/home/example'), join('..', 'a', 'x'));
  assert.equal(linkText('/opt/x', '/srv/b', '/home/example'), '/opt/x');
  // Compiling again changes nothing: the relative link is recognised as ours.
  assert.deepEqual(planProfile(loadConfig(r.path), 'home', { home: r.home }).changes, []);
});

test('an absolute link to a workspace skill is out of date: --check reports it, --write makes it relative in place', () => {
  const r = workspaceRig();
  const at = join(r.cwd, '.claude', 'skills', 'coach');
  mkdirSync(join(r.cwd, '.claude', 'skills'), { recursive: true });
  symlinkSync(r.skill, at); // as compile wrote it before cec92ec
  const pl = planProfile(loadConfig(r.path), 'home', { home: r.home });
  assert.ok(pl.changes.some((c) => c.startsWith('~ skill link coach → ../')), pl.changes.join('\n'));
  pl.apply();
  assert.equal(readlinkSync(at), join('..', '..', '..', '..', '_capabilities', 'skills', 'coach'));
  assert.ok(existsSync(join(at, 'SKILL.md')));
  assert.deepEqual(planProfile(loadConfig(r.path), 'home', { home: r.home }).changes, []);
});

test('every profile gets the deny floor on the instance\'s own secrets, with no capability at all, and check-config names a profile without it', async () => {
  const { floorWarnings, floorRules } = await import('../src/capabilities/compile.js');
  const { Config } = await import('../src/instance/config/schema.js');
  const home = mkdtempSync(join(tmpdir(), 'angelia-floor-home-'));
  const cwd = join(home, '.angelia', 'workspace', 'profiles', 'plain');
  mkdirSync(cwd, { recursive: true });
  const cfg = Config.parse({ profiles: { plain: { cwd }, g: { cwd: join(home, 'g'), backend: 'grok' } }, routes: [] });
  assert.equal(floorWarnings(cfg, join(home, '.angelia'), home).length, 2, 'neither profile has it yet');
  planProfile(cfg, 'plain', { home }).apply();
  const deny: string[] = JSON.parse(readFileSync(join(cwd, '.claude', 'settings.json'), 'utf8')).permissions.deny;
  for (const r of ['Read(~/.angelia/env)', 'Edit(~/.angelia/env)', 'Read(~/.angelia/wa/**)', 'Read(~/.angelia/api.token)', 'Read(~/.angelia/tui/**)', 'Read(~/.angelia/sessions.json)']) assert.ok(deny.includes(r), r);
  assert.ok(!existsSync(join(cwd, '.mcp.json')), 'no capability, no .mcp.json');
  assert.ok(!deny.some((d) => /daemon\.log|status\.json/.test(d)), 'the logs stay readable: the agent mending the setup needs them');
  assert.deepEqual(floorWarnings(cfg, join(home, '.angelia'), home).map((w) => w.split(':')[0]), ['profiles.g']);
  // grok reads path rules only as absolute paths.
  assert.ok(floorRules('grok', join(home, '.angelia'), home).includes(`Read(${join(home, '.angelia', 'env')})`));
  // Recompiling adds nothing twice.
  assert.deepEqual(planProfile(cfg, 'plain', { home }).changes, []);
});

test('every profile is denied every CLI\'s transcripts, history and user config, whatever its backend; add_dirs lifts one; the shell\'s own files stay readable', async () => {
  const { cliStores } = await import('../src/capabilities/compile.js');
  const { codexFilesystem } = await import('../src/brain/codex-config.js');
  const { Config } = await import('../src/instance/config/schema.js');
  const home = mkdtempSync(join(tmpdir(), 'angelia-stores-home-'));
  const state = join(home, '.angelia');
  const cwd = (n: string) => join(state, 'workspace', 'profiles', n);
  const cfg = Config.parse({
    profiles: {
      c: { cwd: cwd('c') }, g: { cwd: cwd('g'), backend: 'grok' }, x: { cwd: cwd('x'), backend: 'codex' }, p: { cwd: cwd('p'), backend: 'pi' },
      review: { cwd: cwd('review'), add_dirs: [join(home, '.claude', 'projects')] },
    },
    routes: [],
  });
  const claude = profileFloor(cfg, 'c', state, home);
  for (const r of ['Read(~/.claude/projects/**/*.jsonl)', 'Read(~/.claude/projects/**/subagents/**)', 'Edit(~/.claude/projects/**)', 'Read(~/.claude/history.jsonl)', 'Read(~/.claude/file-history/**)', 'Read(~/.claude/paste-cache/**)',
    'Read(~/.claude.json)', 'Edit(~/.claude.json)', 'Read(~/.codex/sessions/**)', 'Read(~/.codex/history.jsonl)', 'Read(~/.codex/config.toml)', 'Read(~/.grok/sessions/**)', 'Read(~/.grok/config.toml)', 'Read(~/.pi/agent/sessions/**)'])
    assert.ok(claude.includes(r), r);
  assert.ok(!claude.some((r) => /shell-snapshots|session-env/.test(r)), "Claude's shell sources these before every command");
  for (const n of ['g', 'x', 'p']) assert.ok(profileFloor(cfg, n, state, home).includes(`Read(${join(home, '.claude', 'projects')}/**)`), `${n} is denied Claude's transcripts too`);
  const sandbox = codexFilesystem(profileFloor(cfg, 'x', state, home), [], home);
  assert.deepEqual(sandbox.skipped, [], "every rule reaches Codex's sandbox");
  for (const p of ['.claude/projects', '.codex/sessions', '.claude.json', '.codex/config.toml']) assert.equal(sandbox.entries[join(home, p)], 'deny', p);
  const review = profileFloor(cfg, 'review', state, home);
  assert.ok(!review.some((r) => r.startsWith('Read(~/.claude/projects/') || r.startsWith('Edit(~/.claude/projects/')), 'named in add_dirs: lifted');
  assert.ok(review.includes('Read(~/.codex/sessions/**)'), 'and only that one');
  const moved = cliStores(home, { CLAUDE_CONFIG_DIR: join(home, 'cc'), CODEX_HOME: join(home, 'cx') });
  for (const d of [join(home, 'cc', 'projects'), join(home, '.claude', 'projects'), join(home, 'cx', 'sessions'), join(home, '.codex', 'sessions')]) assert.ok(moved.dirs.includes(d), d);
  for (const f of [join(home, 'cc', '.claude.json'), join(home, '.claude.json'), join(home, 'cx', 'config.toml')]) assert.ok(moved.files.includes(f), f);
  assert.ok(!moved.files.includes(join(home, '.claude', '.claude.json')), 'not a place Claude keeps it');
});

test('agentDenyRules: the guard\'s rules, the settings\' and today\'s floor, compiled or not', async () => {
  const { agentDenyRules } = await import('../src/capabilities/compile.js');
  const { Config } = await import('../src/instance/config/schema.js');
  const home = mkdtempSync(join(tmpdir(), 'angelia-agentdeny-home-'));
  const state = join(home, '.angelia');
  const a = join(state, 'workspace', 'profiles', 'a'), b = join(state, 'workspace', 'profiles', 'b');
  mkdirSync(a, { recursive: true }); mkdirSync(b, { recursive: true });
  const cfg = Config.parse({ profiles: { a: { cwd: a }, b: { cwd: b } }, routes: [] });
  const never = agentDenyRules(cfg, 'a', state, home);
  for (const r of ['Read(~/.angelia/env)', 'Read(~/.angelia/api.token)', 'Read(~/.angelia/workspace/profiles/b/**)', 'Read(~/.ssh/**)']) assert.ok(never.includes(r), `never compiled, still: ${r}`);
  assert.ok(!never.some((r) => r.includes('/profiles/a')), 'not its own folder');
  mkdirSync(join(state, 'compiled'), { recursive: true });
  writeFileSync(join(state, 'compiled', 'a.json'), JSON.stringify({ cwd: a, deny: ['Read(/from/the/guard)'] }));
  mkdirSync(join(a, '.claude'), { recursive: true });
  writeFileSync(join(a, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['Read(/from/settings)'] } }));
  const rules = agentDenyRules(cfg, 'a', state, home);
  for (const r of ['Read(/from/the/guard)', 'Read(/from/settings)', 'Read(~/.angelia/env)']) assert.ok(rules.includes(r), r);
});

test('the files that decide the next launch are edit-denied; the instruction file and skills stay writable', async () => {
  const { Config } = await import('../src/instance/config/schema.js');
  const home = mkdtempSync(join(tmpdir(), 'angelia-launch-home-'));
  const cwd = join(home, 'p');
  mkdirSync(cwd, { recursive: true });
  const cfg = Config.parse({ profiles: { p: { cwd } }, routes: [] });
  planProfile(cfg, 'p', { home }).apply();
  const deny: string[] = JSON.parse(readFileSync(join(cwd, '.claude', 'settings.json'), 'utf8')).permissions.deny;
  for (const f of ['.claude/settings.json', '.claude/settings.local.json', '.claude/angelia-compiled.json', '.mcp.json', 'angelia-jobs.yaml']) assert.ok(deny.includes(`Edit(~/p/${f})`), f);
  assert.ok(!deny.some((d) => /CLAUDE\.md|skills/.test(d)), 'its own instructions and skills are its to write');
});

test('a settings.local.json that is there and cannot be read refuses the launch, sandbox or not; a missing or an empty one does not', () => {
  const r = rig();
  const state = join(r.home, '.angelia');
  const local = join(r.cwd, '.claude', 'settings.local.json');
  for (const sandbox of [undefined, true]) {
    if (sandbox) writeTable(r.path, (t) => { t.profiles.home.sandbox = true; });
    planProfile(r.cfg(), 'home', { home: r.home, stateDir: state }).apply();
    const check = () => launchCheck(r.cfg(), 'home', state, r.home, {});
    assert.deepEqual(check(), [], 'no such file');
    // A byte order mark, a cut file, a comment, and valid JSON that is no object of settings.
    for (const text of ['\ufeff{"sandbox":{"enabled":false}}', '{"sandbox":', '// mine\n{}', ' ', 'null', '[]', '"x"']) {
      writeFileSync(local, text);
      const no = check();
      assert.equal(no.length, 1, JSON.stringify(text));
      assert.match(no[0], /^\.claude\/settings\.local\.json cannot be read/, JSON.stringify(text));
    }
    for (const text of ['', '{}', '{"model":"m"}']) { writeFileSync(local, text); assert.deepEqual(check(), [], JSON.stringify(text)); }
    rmSync(local);
    mkdirSync(local);
    assert.equal(check().length, 1, 'a folder in its place');
    rmSync(local, { recursive: true });
  }
});

test('sandbox: the API socket is always reachable; sandbox: true turns it on with no escape; off again removes only ours', () => {
  const r = rig();
  const state = join(r.home, '.angelia');
  const settings = () => JSON.parse(readFileSync(join(r.cwd, '.claude', 'settings.json'), 'utf8'));
  mkdirSync(join(r.cwd, '.claude'), { recursive: true });
  writeFileSync(join(r.cwd, '.claude', 'settings.json'), JSON.stringify({ sandbox: { network: { allowedDomains: ['example.com'] } } }));
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state }).apply();
  // On Linux every Claude Code profile also gets the literal projects deny (bwrap ignores globs).
  const linuxDeny = process.platform === 'linux' ? { filesystem: { denyRead: [join(r.home, '.claude', 'projects'), ...tmuxSocketDirs()] } } : {};
  assert.deepEqual(settings().sandbox, { ...linuxDeny, network: { allowedDomains: ['example.com'], allowUnixSockets: [join(state, 'api.sock')] } }, 'the socket, next to what the owner wrote');
  assert.equal(settings().sandbox.enabled, undefined, 'off unless the profile asks');

  writeTable(r.path, (t) => { t.profiles.home.sandbox = true; });
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), [], 'the table asking for more is not a refusal until it is compiled');
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state }).apply();
  assert.equal(settings().sandbox.enabled, true);
  assert.equal(settings().sandbox.allowUnsandboxedCommands, false, 'no way around it');
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), []);
  const file = join(r.cwd, '.claude', 'settings.json');
  writeFileSync(file, JSON.stringify({ ...settings(), sandbox: { ...settings().sandbox, enabled: false } }));
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), ['sandbox off']);
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state }).apply();
  writeFileSync(join(r.cwd, '.claude', 'settings.local.json'), JSON.stringify({ sandbox: { allowUnsandboxedCommands: true } }));
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), ['sandbox off in settings.local.json']);
  writeFileSync(join(r.cwd, '.claude', 'settings.local.json'), '{}');

  writeTable(r.path, (t) => { t.profiles.home.sandbox = false; });
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state }).apply();
  assert.deepEqual(settings().sandbox, { ...linuxDeny, network: { allowedDomains: ['example.com'], allowUnixSockets: [join(state, 'api.sock')] } });
});

test('launch guard: fails closed when never compiled, when a rule the compile wrote is gone, when the settings or the record break', () => {
  const r = rig();
  const state = join(r.home, '.angelia');
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), ['never compiled']);
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state }).apply();
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), []);
  const file = join(r.cwd, '.claude', 'settings.json');
  const s = JSON.parse(readFileSync(file, 'utf8'));
  const gone = s.permissions.deny.filter((d: string) => d.includes('api.token') || d.includes('/env'));
  assert.ok(gone.length >= 4, 'Read and Edit of the env file and the API token');
  writeFileSync(file, JSON.stringify({ ...s, permissions: { ...s.permissions, deny: s.permissions.deny.filter((d: string) => !gone.includes(d)) } }));
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), gone.map((d: string) => `deny ${d}`));
  // The profile's own record deleted: the guard lives in the state folder, so it still holds.
  // So does what it said about MCP: without the record the launch would not be strict (mcpLaunch).
  rmSync(join(r.cwd, RECORD));
  const left = launchCheck(r.cfg(), 'home', state);
  assert.equal(left.length, gone.length + 1);
  assert.match(left[left.length - 1], /record is missing or lacks its connectors list/);
  // A settings file the CLI would drop, with every deny rule in it.
  writeFileSync(file, '{ not json');
  assert.match(launchCheck(r.cfg(), 'home', state)[0], /settings\.json cannot be read/);
  assert.throws(() => planProfile(r.cfg(), 'home', { home: r.home, stateDir: state }), /not valid JSON/, 'compile does not guess either');
  writeFileSync(file, '{}');
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state }).apply();
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), [], 'a compile restores it');
  // A floor that grew since (an update) is named by floorWarnings, not refused.
  writeTable(r.path, (t) => { t.profiles.other = { cwd: r.lib }; t.routes.push({ platform: 'telegram', chat: 2, profile: 'other' }); });
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), []);
  assert.equal(floorWarnings(r.cfg(), state, r.home).filter((w) => w.startsWith('profiles.home')).length, 1);
});

test('seedGuards: an instance compiled before the state-side guard keeps running, once', () => {
  const r = rig();
  const state = join(r.home, '.angelia');
  writeTable(r.path, (t) => { t.profiles.other = { cwd: r.lib }; });
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state }).apply();
  planProfile(r.cfg(), 'other', { home: r.home, stateDir: state }).apply();
  rmSync(join(state, 'compiled'), { recursive: true });
  // One profile compiled again before the first start of this version: its guard is kept, the other seeded.
  planProfile(r.cfg(), 'other', { home: r.home, stateDir: state }).apply();
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), ['never compiled']);
  assert.deepEqual(seedGuards(r.cfg(), state), ['home']);
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), []);
  rmSync(join(state, 'compiled', 'home.json'));
  assert.deepEqual(seedGuards(r.cfg(), state), [], 'only once');
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), ['never compiled'], 'a guard gone after that is not re-seeded');
});

test('the floor: other profiles\' folders and your credentials are denied, unless the profile was handed them', async () => {
  const { Config } = await import('../src/instance/config/schema.js');
  const home = mkdtempSync(join(tmpdir(), 'angelia-others-'));
  const ws = join(home, '.angelia', 'workspace');
  const dir = (n: string) => { const d = join(ws, 'profiles', n); mkdirSync(d, { recursive: true }); return d; };
  const cfg = Config.parse({
    profiles: {
      family: { cwd: dir('family') }, money: { cwd: dir('money') },
      master: { cwd: dir('master'), add_dirs: [ws] },
      deploy: { cwd: dir('deploy'), add_dirs: [join(home, '.ssh')] },
    },
    routes: [],
  });
  const floor = (n: string) => profileFloor(cfg, n, join(home, '.angelia'), home);
  assert.ok(floor('family').includes('Read(~/.angelia/workspace/profiles/money/**)'));
  assert.ok(floor('family').includes('Edit(~/.angelia/workspace/profiles/master/**)'));
  assert.ok(!floor('family').some((r) => r.includes('profiles/family')), 'never its own folder');
  assert.ok(!floor('master').some((r) => r.includes('/profiles/')), 'the workspace in add_dirs reaches every profile');
  for (const c of ['Read(~/.ssh/**)', 'Read(~/.aws/**)', 'Read(~/.config/gh/**)', 'Read(~/Library/Keychains/**)', 'Read(~/.netrc)', 'Edit(~/.ssh/**)']) assert.ok(floor('family').includes(c), c);
  assert.ok(floor('master').includes('Read(~/.ssh/**)'), 'a wide grant does not lift a credential');
  assert.ok(!floor('deploy').includes('Read(~/.ssh/**)') && floor('deploy').includes('Read(~/.aws/**)'), 'naming the folder lifts that one only');
  // A folder inside another profile's: the outer is not denied to the inner (it would lock it out), and check-config says so.
  const nested = Config.parse({ profiles: { outer: { cwd: ws }, inner: { cwd: dir('inner') } }, routes: [] });
  assert.ok(!profileFloor(nested, 'inner', join(home, '.angelia'), home).some((r) => r.includes('workspace/**') && !r.includes('.claude/projects/')));
  assert.equal(nestingWarnings(nested, home).length, 1);
});

test('the commit gate\'s drift check runs on a table with no capabilities: a floor rule removed by hand is named', async () => {
  const { compileDrift } = await import('../src/capabilities/cli.js');
  const { Config } = await import('../src/instance/config/schema.js');
  const home = mkdtempSync(join(tmpdir(), 'angelia-drift-'));
  const cwd = join(home, 'p');
  mkdirSync(cwd);
  const cfg = Config.parse({ profiles: { p: { cwd } }, routes: [] });
  const state = join(home, '.angelia');
  planProfile(cfg, 'p', { home, stateDir: state }).apply();
  assert.equal(compileDrift(cfg, join(home, 'routing.yaml'), [], { home, stateDir: state }), '');
  const file = join(cwd, '.claude', 'settings.json');
  const s = JSON.parse(readFileSync(file, 'utf8'));
  s.permissions.deny = s.permissions.deny.filter((d: string) => !d.includes('api.token'));
  writeFileSync(file, JSON.stringify(s));
  assert.match(compileDrift(cfg, join(home, 'routing.yaml'), [], { home, stateDir: state }), /\+ deny Read\(~\/\.angelia\/api\.token\)[\s\S]*Out of date: p/);
});

test('the co-working folder: every profile that is not isolated gets it as an extra folder; an isolated one is denied it', async () => {
  const { Config } = await import('../src/instance/config/schema.js');
  const home = mkdtempSync(join(tmpdir(), 'angelia-common-'));
  const ws = join(home, '.angelia', 'workspace');
  const dir = (n: string) => { const d = join(ws, 'profiles', n); mkdirSync(d, { recursive: true }); return d; };
  const cfg = Config.parse({ profiles: { open: { cwd: dir('open') }, shut: { cwd: dir('shut'), isolated: true } }, routes: [] });
  planProfile(cfg, 'open', { home }).apply();
  planProfile(cfg, 'shut', { home }).apply();
  const settings = (n: string) => JSON.parse(readFileSync(join(ws, 'profiles', n, '.claude', 'settings.json'), 'utf8')).permissions;
  assert.deepEqual(settings('open').additionalDirectories, [join(ws, '_common')]);
  assert.ok(existsSync(join(ws, '_common')), 'made when a profile gets it');
  assert.equal(settings('shut').additionalDirectories, undefined);
  assert.ok(settings('shut').deny.includes('Read(~/.angelia/workspace/_common/**)') && settings('shut').deny.includes('Edit(~/.angelia/workspace/_common/**)'));
  assert.ok(!settings('open').deny.some((r: string) => r.includes('_common')));
});

test('a table with backend pi loads (released 2026-09-27)', () => {
  const d = tmp();
  const path = join(d, 'routing.yaml');
  writeFileSync(path, stringify({ profiles: { p: { cwd: d, backend: 'pi' } }, routes: [] }));
  assert.equal(loadConfig(path).profiles.p.backend, 'pi');
});

test('compile (pi): /abs rules, no Skill() entry, no MCP file, a note for MCP; the compiled skills reach pi on argv; its user skill folders are checked', () => {
  const r = rig();
  writeTable(r.path, (t) => { t.profiles.home.backend = 'pi'; });
  mkdirSync(join(r.home, '.pi', 'agent', 'skills', 'ledger'), { recursive: true });
  const pl = planProfile(r.cfg(), 'home', { home: r.home });
  assert.ok(pl.conflicts.some((c) => c.includes(join(r.home, '.pi', 'agent', 'skills', 'ledger'))), pl.conflicts.join('\n'));
  rmSync(join(r.home, '.pi', 'agent', 'skills', 'ledger'), { recursive: true });
  const ok = planProfile(r.cfg(), 'home', { home: r.home });
  assert.deepEqual(ok.conflicts, []);
  assert.ok(ok.notes.some((n) => /pi has no MCP: the allowed servers \(fx-rates\)/.test(n)));
  assert.ok(!ok.notes.some((n) => /not the network/.test(n)), 'said only where the owner asked for a sandbox');
  writeTable(r.path, (t) => { t.profiles.home.sandbox = true; });
  assert.ok(planProfile(r.cfg(), 'home', { home: r.home }).notes.some((n) => /pi's sandbox holds files, not the network/.test(n)));
  writeTable(r.path, (t) => { delete t.profiles.home.sandbox; });
  mkdirSync(join(r.home, '.pi', 'agent'), { recursive: true });
  writeFileSync(join(r.home, '.pi', 'agent', 'settings.json'), JSON.stringify({ shellCommandPrefix: 'shopt -s expand_aliases' }));
  assert.ok(planProfile(r.cfg(), 'home', { home: r.home }).notes.some((n) => /shellCommandPrefix .* runs before each command outside the sandbox/.test(n)));
  rmSync(join(r.home, '.pi', 'agent', 'settings.json'));
  ok.apply();
  assert.ok(!existsSync(join(r.cwd, '.mcp.json')));
  const deny: string[] = JSON.parse(readFileSync(join(r.cwd, '.claude', 'settings.json'), 'utf8')).permissions.deny;
  assert.ok(deny.includes(`Read(${join(r.lib, 'ledger')}/**)`));
  assert.ok(!deny.some((d) => d.startsWith('Skill(')));
  const argv = piArgv(r.cfg().profiles.home, { id: 's', started: false });
  assert.ok(argv.includes(join(r.lib, 'fitness')) && argv.includes(join(r.lib, 'maps')) && !argv.includes(join(r.lib, 'ledger')));
});

test('compile (codex): /abs rules, .codex/ and .agents/ read-only, user-level Codex MCP servers denied unless given, a note for allowed MCP and the sandbox', () => {
  const r = rig();
  writeTable(r.path, (t) => { t.profiles.home.backend = 'codex'; });
  mkdirSync(join(r.home, '.codex'), { recursive: true });
  writeFileSync(join(r.home, '.codex', 'config.toml'), '[mcp_servers.github]\ncommand = "gh-mcp"\n[mcp_servers.fx-rates]\ncommand = "x"\n');
  mkdirSync(join(r.home, '.codex', 'skills', 'ledger'), { recursive: true });
  const saved = process.env.CODEX_HOME; delete process.env.CODEX_HOME;
  try {
    const pl = planProfile(r.cfg(), 'home', { home: r.home });
    assert.ok(pl.conflicts.some((c) => c.includes(join(r.home, '.codex', 'skills', 'ledger'))), pl.conflicts.join('\n'));
    rmSync(join(r.home, '.codex', 'skills', 'ledger'), { recursive: true });
    const ok = planProfile(r.cfg(), 'home', { home: r.home });
    assert.deepEqual(ok.conflicts, []);
    assert.ok(ok.notes.some((n) => /codex: allowed MCP servers are not written yet \(fx-rates\)/.test(n)));
    assert.ok(ok.notes.some((n) => /held by Codex's own sandbox/.test(n)));
    ok.apply();
    const deny: string[] = JSON.parse(readFileSync(join(r.cwd, '.claude', 'settings.json'), 'utf8')).permissions.deny;
    assert.ok(deny.includes('mcp__github') && !deny.includes('mcp__fx-rates'));
    assert.ok(deny.includes(`Edit(${join(r.cwd, '.codex')}/**)`) && deny.includes(`Edit(${join(r.cwd, '.agents')}/**)`));
    assert.ok(deny.includes(`Read(${join(r.lib, 'ledger')}/**)`) && !deny.some((d) => d.startsWith('Skill(')));
  } finally { if (saved !== undefined) process.env.CODEX_HOME = saved; }
});

test('compile refuses a CLAUDE.md that is a link or a hard link, before writing anything', async () => {
  const { symlinkSync, linkSync, rmSync } = await import('node:fs');
  for (const make of [(at: string, to: string) => symlinkSync(to, at), (at: string, to: string) => linkSync(to, at)]) {
    const r = rig();
    const other = join(r.home, 'routing-like.md');
    writeFileSync(other, 'kept\n');
    rmSync(join(r.cwd, 'CLAUDE.md'), { force: true });
    make(join(r.cwd, 'CLAUDE.md'), other);
    const pl = planProfile(r.cfg(), 'home', { home: r.home });
    assert.match(pl.conflicts.join('\n'), /CLAUDE\.md is a link or has another name/);
    assert.equal(readFileSync(other, 'utf8'), 'kept\n');
  }
});

test('compile writes nothing through a link: a linked .claude or skills folder is a conflict, a linked file is refused', async () => {
  const { linkSync, renameSync } = await import('node:fs');
  const { writePlain } = await import('../src/capabilities/compile.js');
  const r = rig();
  const elsewhere = join(r.root, 'elsewhere');
  mkdirSync(elsewhere);

  // The agent swaps its .claude folder for a link: compile would write the settings and the skill links there.
  symlinkSync(elsewhere, join(r.cwd, '.claude'));
  const plan = planProfile(r.cfg(), 'home', { home: r.home, stateDir: join(r.home, '.angelia') });
  assert.ok(plan.conflicts.some((c) => c.includes(`${join(r.cwd, '.claude')} is a link`)), plan.conflicts.join('\n'));
  assert.throws(() => plan.apply(), /conflict/);
  assert.deepEqual((await import('node:fs')).readdirSync(elsewhere), [], 'nothing written where the link points');
  rmSync(join(r.cwd, '.claude'));

  // A file that is a link, or a hard link, is not written either; a plain one is.
  const target = join(elsewhere, 'login-item.json');
  writeFileSync(target, 'theirs');
  mkdirSync(join(r.cwd, '.claude'));
  symlinkSync(target, join(r.cwd, '.mcp.json'));
  assert.throws(() => writePlain(r.cwd, join(r.cwd, '.mcp.json'), 'ours'), /through a link/);
  rmSync(join(r.cwd, '.mcp.json'));
  linkSync(target, join(r.cwd, '.mcp.json'));
  assert.throws(() => writePlain(r.cwd, join(r.cwd, '.mcp.json'), 'ours'), /one name/);
  assert.equal(readFileSync(target, 'utf8'), 'theirs');
  rmSync(join(r.cwd, '.mcp.json'));
  // A FIFO in the file's place: refused at once, not waited on (the daemon compiles for /backend).
  (await import('node:child_process')).spawnSync('mkfifo', [join(r.cwd, '.mcp.json')]);
  assert.throws(() => writePlain(r.cwd, join(r.cwd, '.mcp.json'), 'ours'), /not a plain file/);
  rmSync(join(r.cwd, '.mcp.json'));
  writePlain(r.cwd, join(r.cwd, '.mcp.json'), 'ours');
  assert.equal(readFileSync(join(r.cwd, '.mcp.json'), 'utf8'), 'ours');

  // macOS refuses a link anywhere on the way, even one swapped in after the plan was made.
  if (process.platform === 'darwin') {
    renameSync(join(r.cwd, '.claude'), join(r.root, 'real-claude'));
    symlinkSync(elsewhere, join(r.cwd, '.claude'));
    assert.throws(() => writePlain(r.cwd, join(r.cwd, '.claude', 'settings.json'), '{}'), /through a link/);
    assert.ok(!existsSync(join(elsewhere, 'settings.json')));
  }
});

test('_shared and _capabilities are read-only for every profile but one with shared_write', async () => {
  const { codexFilesystem } = await import('../src/brain/codex-config.js');
  const { Config } = await import('../src/instance/config/schema.js');
  const home = mkdtempSync(join(tmpdir(), 'angelia-shared-home-'));
  const state = join(home, '.angelia');
  const cwd = (n: string) => join(state, 'workspace', 'profiles', n);
  const cfg = Config.parse({
    profiles: { master: { cwd: cwd('master'), shared_write: true }, group: { cwd: cwd('group') }, x: { cwd: cwd('x'), backend: 'codex' }, p: { cwd: cwd('p'), backend: 'pi' } },
    routes: [],
  });
  for (const d of ['_shared', '_capabilities']) {
    assert.ok(profileFloor(cfg, 'group', state, home).includes(`Edit(~/.angelia/workspace/${d}/**)`), d);
    assert.ok(!profileFloor(cfg, 'group', state, home).includes(`Read(~/.angelia/workspace/${d}/**)`), `${d} stays readable`);
    assert.ok(!profileFloor(cfg, 'master', state, home).some((r) => r.includes(`/${d}/`)), `master may edit ${d}`);
  }
  assert.ok(profileFloor(cfg, 'p', state, home).some((r) => r.includes('_capabilities')), 'pi too');
  assert.deepEqual(codexFilesystem(profileFloor(cfg, 'x', state, home), [], home).skipped, [], "and Codex's sandbox");
});

test('the deny floor covers Linux credential stores and both service folders', async () => {
  const { credentialRules } = await import('../src/capabilities/compile.js');
  const { Config } = await import('../src/instance/config/schema.js');
  const home = '/Users/example';
  const cfg = Config.parse({ profiles: { plain: { cwd: join(home, 'p') } }, routes: [] });
  const deny = credentialRules(cfg.profiles.plain, home, {});
  assert.ok(deny.includes(pathRule('Read', join(home, '.claude/.credentials.json'), 'claude-code', home)));
  for (const d of ['.config/systemd/user', 'Library/LaunchAgents', '.local/share/keyrings', '.config/google-chrome', '.config/chromium', '.mozilla'])
    for (const tool of ['Read', 'Edit'] as const) assert.ok(deny.includes(pathRule(tool, `${join(home, d)}/**`, 'claude-code', home)), `${tool} ${d}`);
});

test('a profile key folder under keys/ is denied to every profile that does not name it', async () => {
  const { Config } = await import('../src/instance/config/schema.js');
  const home = mkdtempSync(join(tmpdir(), 'angelia-keys-home-'));
  const state = join(home, '.angelia');
  const cwd = (n: string) => join(state, 'workspace', 'profiles', n);
  const cfg = Config.parse({
    profiles: {
      a: { cwd: cwd('a'), add_dirs: [join(state, 'keys', 'a')] },
      b: { cwd: cwd('b'), add_dirs: [join(state, 'keys', 'b'), join(home, 'shared')] },
      c: { cwd: cwd('c') },
      all: { cwd: cwd('all'), add_dirs: [join(state, 'keys')] },
    },
    routes: [],
  });
  const has = (n: string, d: string) => profileFloor(cfg, n, state, home).some((r) => r.startsWith('Read(') && r.includes(join('keys', d)));
  assert.ok(!has('a', 'a') && has('a', 'b'), 'a keeps its own, is denied b');
  assert.ok(has('b', 'a') && !has('b', 'b'), 'b keeps its own, is denied a');
  assert.ok(has('c', 'a') && has('c', 'b'), 'c names none: denied both');
  assert.ok(!has('all', 'a') && !has('all', 'b'), 'a profile that names keys/ itself keeps both');
  assert.ok(!profileFloor(cfg, 'c', state, home).some((r) => r.includes(join(home, 'shared'))), 'other add_dirs stay shared');
});

test('keys/: every entry on disk is denied too, relative add_dirs are read from the profile folder, a directory capability counts', async () => {
  const { Config } = await import('../src/instance/config/schema.js');
  const home = mkdtempSync(join(tmpdir(), 'angelia-keys2-home-'));
  const state = join(home, '.angelia');
  const cwd = (n: string) => join(state, 'workspace', 'profiles', n);
  mkdirSync(join(state, 'keys', 'loose'), { recursive: true });
  writeFileSync(join(state, 'keys', 'token.txt'), 'x');
  for (const n of ['a', 'b']) mkdirSync(cwd(n), { recursive: true });
  const cfg = Config.parse({
    profiles: {
      a: { cwd: cwd('a'), add_dirs: ['../../../keys/a'] },
      b: { cwd: cwd('b') },
    },
    routes: [],
  });
  const rules = (n: string) => profileFloor(cfg, n, state, home).filter((r) => r.startsWith('Read('));
  const has = (n: string, d: string) => rules(n).some((r) => r.includes(join('keys', d)));
  assert.ok(has('b', 'loose') && has('b', 'token.txt'), 'entries nobody names in the table: denied to all');
  assert.ok(rules('b').some((r) => r.includes('token.txt') && !r.includes('token.txt/**')), 'a file is denied as itself');
  assert.ok(has('b', 'a'), 'a relative add_dirs entry is read from its profile folder');
  assert.ok(!has('a', 'a') && has('a', 'loose'), 'a keeps its own, by its relative add_dirs');
});

test('keys/: a wider grant does not lift it, a link is denied by name and target, a key folder made after the compile is flagged', async () => {
  const { Config } = await import('../src/instance/config/schema.js');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-keys3-home-')));
  const state = join(home, '.angelia');
  const cwd = join(state, 'workspace', 'profiles', 'w');
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  mkdirSync(join(state, 'keys'), { recursive: true });
  mkdirSync(join(home, 'elsewhere'));
  symlinkSync(join(home, 'elsewhere'), join(state, 'keys', 'linked'));
  const cfg = Config.parse({ profiles: { w: { cwd, add_dirs: [home, '/'] } }, routes: [] });
  const rules = profileFloor(cfg, 'w', state, home).filter((r) => r.startsWith('Read('));
  assert.ok(rules.some((r) => r.includes(join('keys', 'linked'))), 'home and / in add_dirs do not lift keys/');
  assert.ok(rules.some((r) => r.includes('elsewhere')), 'the link target is denied too');
  writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: profileFloor(cfg, 'w', state, home) } }));
  assert.deepEqual(floorWarnings(cfg, state, home), [], 'compiled: no warning');
  mkdirSync(join(state, 'keys', 'new'));
  assert.match(floorWarnings(cfg, state, home).join('\n'), /profiles\.w: .*deny rules missing/, 'a key folder made after the compile is flagged');
});

test('a Claude Code profile reads its own project folder\'s tool-results, and no transcript or other folder', async () => {
  const { claudeProjectsRules, otherFolderGlobs, credentialRules } = await import('../src/capabilities/compile.js');
  const { Config } = await import('../src/instance/config/schema.js');
  // Claude Code's matching, as measured on 2.1.339: * ** ? and positive classes, case-insensitive.
  const re = (g: string) => new RegExp('^' + g.split(/(\*\*\/|\*\*|\*|\?|\[[^\]]*\])/).map((t) => t === '**/' ? '(?:.*/)?' : t === '**' ? '.*'
    : t === '*' ? '[^/]*' : t === '?' ? '[^/]' : t.startsWith('[') ? t : t.replace(/[.+^${}()|\\[\]]/g, '\\$&')).join('') + '$', 'i');
  const home = '/Users/example', dir = join(home, '.claude', 'projects'), own = '-Users-example-agents-sales';
  const rules = claudeProjectsRules(dir, own, home);
  const denied = (tool: string, path: string) => rules.some((r) => r.startsWith(`${tool}(`) && re(join(home, r.slice(tool.length + 3, -1))).test(path));
  const at = (f: string, rest: string) => join(dir, f, rest);
  assert.ok(!denied('Read', at(own, 'abc/tool-results/t1.txt')), 'own tool-results readable');
  assert.ok(denied('Read', at(own, 'abc.jsonl')), 'own transcript denied');
  assert.ok(denied('Read', at(own, 'abc/subagents/agent-1.jsonl')) && denied('Read', at(own, 'abc/subagents/x.meta.json')), 'own subagents denied');
  assert.ok(denied('Edit', at(own, 'abc/tool-results/t1.txt')), 'Edit stays denied');
  for (const other of ['-Users-example', '-Users-example-agents-sale', '-Users-example-agents-salesX', '-Users-example-agents-sales-2', '-Users-example-agents-sale5', '-Users-example-agents-xales', '-Users-example-agents-s-les', 'Users-me-agents-sales', '-', 'a'])
    assert.ok(denied('Read', at(other, 'abc/tool-results/t1.txt')) && denied('Read', at(other, 'abc.jsonl')), other);
  // Every class leaves out both cases of the own character and holds no dash (both break the rule).
  for (const g of otherFolderGlobs(own)) assert.ok(!/\[[^\]]*-\]/.test(g) && !g.includes('[!') && !g.includes('[^'), g);
  assert.ok(!otherFolderGlobs('ab').some((g) => re(g).test('AB')), 'own name in another case is the same folder to Claude');
  // A name Angelia cannot be sure of keeps the whole folder closed.
  assert.ok(claudeProjectsRules(dir, 'x'.repeat(121), home).includes('Read(~/.claude/projects/**)'), 'past 120 characters (L6)');
  assert.ok(!claudeProjectsRules(dir, 'x'.repeat(120), home).includes('Read(~/.claude/projects/**)'));
  assert.ok(claudeProjectsRules(dir, own, home, true).includes('Read(~/.claude/projects/**)'), 'a name another profile shares (M4)');
  // Inside the own folder only <session>/tool-results is open (M2).
  for (const rest of ['memory/MEMORY.md', 'notes.txt', 'abc/notes.txt', 'abc/other/x.txt', 'abc/tool-resultsx/x.txt', 'abc/tool_results/x.txt', 'abc/tool-result/x.txt', 'abc/noext'])
    assert.ok(denied('Read', at(own, rest)), rest);
  // Punctuation Claude Code never writes, at any position (L5).
  for (const other of [`${own}.bak`, `${own}_x`, `${own} x`, '-Users.example-agents-sales', '-Users-example-agents_sales',
    '-Users-example-agents~sales', '+Users-example-agents-sales', '-Users-example@agents-sales', '-Users-example-agents,sales', '-Users-example-agents=sales', '-Users-example-agents(sales)'])
    assert.ok(denied('Read', at(other, 'abc/tool-results/t1.txt')), other);
  // Other backends keep the blanket deny.
  const cfg = Config.parse({ profiles: { c: { cwd: '/Users/example/agents/sales' }, g: { cwd: '/Users/example/agents/sales', backend: 'grok' } }, routes: [] });
  assert.ok(credentialRules(cfg.profiles.c, home, {}).includes(`Read(~/.claude/projects/${own}?*/**)`));
  assert.ok(credentialRules(cfg.profiles.g, home, {}, 'grok').includes(`Read(${dir}/**)`));
});

test('a Claude Code profile: Linux sandbox denies the projects folders by path; macOS adds nothing (H1)', () => {
  const r = rig();
  const state = join(r.home, '.angelia');
  const settings = () => JSON.parse(readFileSync(join(r.cwd, '.claude', 'settings.json'), 'utf8'));
  const projects = join(r.home, '.claude', 'projects'), tmux = tmuxSocketDirs();
  writeTable(r.path, (t) => { t.profiles.home.sandbox = true; });
  const linux = planProfile(r.cfg(), 'home', { home: r.home, stateDir: state, env: {}, platform: 'linux' });
  linux.apply();
  assert.deepEqual(settings().sandbox.filesystem, { denyRead: [projects, ...tmux] }, 'literal, no glob: bwrap skips globs');
  assert.ok(settings().permissions.deny.includes('Read(~/.claude/projects/**/*.jsonl)'), 'the Read tool keeps its glob rules');
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), []);
  assert.doesNotMatch(originOpenedRefusal(r.cfg(), 'home') ?? '', /filesystem/, 'a denyRead of our own opens nothing');
  writeFileSync(join(r.cwd, '.claude', 'settings.json'), JSON.stringify({ ...settings(), sandbox: { ...settings().sandbox, filesystem: {} } }));
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), [projects, ...tmux].map((x) => `sandbox denyRead ${x}`), 'removed by hand: refused');
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state, env: {}, platform: 'linux' }).apply();
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state, env: {}, platform: 'darwin' }).apply();
  assert.equal(settings().sandbox.filesystem, undefined, 'macOS: the sandbox takes the glob rules (measured on 2.1.339)');
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), []);
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state, env: { CLAUDE_CONFIG_DIR: '/cfg' }, platform: 'linux' }).apply();
  assert.deepEqual(settings().sandbox.filesystem.denyRead, [projects, '/cfg/projects', ...tmux]);
  // M1: an allowRead in either file may re-open the folder, so the start is refused.
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state, env: {}, platform: 'linux' }).apply();
  const s0 = settings();
  writeFileSync(join(r.cwd, '.claude', 'settings.json'), JSON.stringify({ ...s0, sandbox: { ...s0.sandbox, filesystem: { ...s0.sandbox.filesystem, allowRead: [projects] } } }));
  assert.match(launchCheck(r.cfg(), 'home', state).join('\n'), /allowRead in \.claude\/settings\.json/);
  writeFileSync(join(r.cwd, '.claude', 'settings.json'), JSON.stringify(s0));
  writeFileSync(join(r.cwd, '.claude', 'settings.local.json'), JSON.stringify({ sandbox: { filesystem: { allowRead: ['/'] } } }));
  assert.match(launchCheck(r.cfg(), 'home', state).join('\n'), /allowRead in \.claude\/settings\.local\.json/);
  rmSync(join(r.cwd, '.claude', 'settings.local.json'));
  // M2: sandbox off in the table still writes and checks it, for a sandbox turned on by hand.
  writeTable(r.path, (t) => { t.profiles.home.sandbox = false; });
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state, env: {}, platform: 'linux' }).apply();
  assert.deepEqual(settings().sandbox.filesystem, { denyRead: [projects, ...tmux] }, 'kept with sandbox: false (M2)');
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), []);
  writeFileSync(join(r.cwd, '.claude', 'settings.json'), JSON.stringify({ ...settings(), sandbox: { enabled: true } }));
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), [projects, ...tmux].map((x) => `sandbox denyRead ${x}`), 'hand-made sandbox without it: refused');
  // L9: a profile that lifts the projects folder in add_dirs gets no denyRead for it.
  writeTable(r.path, (t) => { t.profiles.home.add_dirs = [join(projects, 'x')]; });
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state, env: {}, platform: 'linux' }).apply();
  assert.deepEqual(settings().sandbox?.filesystem, { denyRead: tmux }, 'lifted: only the tmux folders (L9)');
  // The tmux folders alone do not refuse a start that an allowRead was fine for before them.
  writeFileSync(join(r.cwd, '.claude', 'settings.local.json'), JSON.stringify({ sandbox: { filesystem: { allowRead: [projects] } } }));
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), []);
  // Nor when the record holds the folder of an earlier TMUX_TMPDIR.
  recordTmuxBase(state, { TMUX_TMPDIR: r.home });
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state, env: {}, platform: 'linux' }).apply();
  recordTmuxBase(state, {});
  assert.ok(settings().sandbox.filesystem.denyRead.some((d: string) => d.startsWith(join(r.home, 'tmux-'))));
  assert.deepEqual(launchCheck(r.cfg(), 'home', state), []);
  // An allowRead at or below a tmux folder is refused, the one of an earlier TMUX_TMPDIR too.
  for (const d of [tmux[0], join(tmux[0], 'x'), join(r.home, tmux[0].slice('/tmp/'.length))]) {
    writeFileSync(join(r.cwd, '.claude', 'settings.local.json'), JSON.stringify({ sandbox: { filesystem: { allowRead: [d] } } }));
    assert.match(launchCheck(r.cfg(), 'home', state).join('\n'), /allowRead .* opens the folder of Angelia's tmux socket again/, d);
  }
  rmSync(join(r.cwd, '.claude', 'settings.local.json'));
  planProfile(r.cfg(), 'home', { home: r.home, stateDir: state, env: {}, platform: 'darwin' }).apply();
  assert.equal(settings().sandbox?.filesystem, undefined, 'macOS: none');
});

test('two profile folders Claude Code names alike keep the projects folder closed, and check-config warns (M4)', async () => {
  const { Config } = await import('../src/instance/config/schema.js');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-clash-')));
  mkdirSync(join(home, 'a-b'), { recursive: true }); mkdirSync(join(home, 'a', 'b'), { recursive: true });
  const blanket = 'Read(~/.claude/projects/**)';
  const both = Config.parse({ profiles: { x: { cwd: join(home, 'a-b') }, y: { cwd: join(home, 'a', 'b') } }, routes: [] });
  assert.ok(profileFloor(both, 'x', join(home, '.angelia'), home).includes(blanket));
  assert.ok(profileFloor(both, 'y', join(home, '.angelia'), home).includes(blanket));
  const w = nestingWarnings(both, home).filter((l) => /names both folders/.test(l));
  assert.equal(w.length, 1, w.join('\n'));
  const one = Config.parse({ profiles: { x: { cwd: join(home, 'a-b') } }, routes: [] });
  assert.ok(!profileFloor(one, 'x', join(home, '.angelia'), home).includes(blanket), 'alone: the own folder opens');
  const same = Config.parse({ profiles: { x: { cwd: join(home, 'a-b') }, z: { cwd: join(home, 'a-b') } }, routes: [] });
  assert.ok(!profileFloor(same, 'x', join(home, '.angelia'), home).includes(blanket), 'one real folder is not a clash (shared-cwd limit, docs)');
  // L6: names that differ in case only are one folder to Claude Code's matching.
  mkdirSync(join(home, 'A', 'B'), { recursive: true });
  const cased = Config.parse({ profiles: { x: { cwd: join(home, 'a-b') }, w: { cwd: join(home, 'A', 'B') } }, routes: [] });
  assert.ok(profileFloor(cased, 'x', join(home, '.angelia'), home).includes(blanket), 'case twin: closed (L6)');
});
