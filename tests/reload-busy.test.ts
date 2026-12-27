import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeGuard, compileHeld, guardMcpLaunch, launchCheck, mcpLaunch, planProfile, readGuard } from '../src/capabilities/compile.js';
import { loadConfig } from '../src/instance/config/load.js';
import { WAITS } from '../src/instance/live-table.js';
import { HOME, rig, SHOP, until } from './reload-rig.js';
import { tmp } from './tmp.js';

/**
 * /reload while a sandboxed command of a profile runs (ADR 0028, 5): Claude Code's sandbox on Linux has an empty
 * file at each protected path that is not there (.mcp.json, .claude/settings.local.json) until the command ends.
 * The fake CLI does the same in a QUIETWORK turn. The profile is not compiled while anything of it runs.
 */
function sandboxed(t: TestContext, dir: string, more: Record<string, string> = {}) {
  const env = { FAKE_CLAUDE_QUIET_GO: join(dir, 'go'), FAKE_CLAUDE_PLACEHOLDERS: `.mcp.json,${join('.claude', 'settings.local.json')}`, ...more };
  const was = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  return () => writeFileSync(env.FAKE_CLAUDE_QUIET_GO, '');
}

const GMAIL = 'https://gmailmcp.googleapis.com/*';
const SHOP2 = 'telegram:-200';
/** shop has a connector, and a second group of its own; `tool` is an MCP server it may be denied. */
const gmail = (x: any) => {
  x.capabilities.gmail = { kind: 'connector', url: GMAIL };
  x.capabilities.tool = { kind: 'mcp', command: 'tool' };
  x.profiles.shop.capabilities = ['gmail'];
  x.routes.push({ platform: 'telegram', chat: '-200', profile: 'shop', owners: ['1'], mention: 'any' });
};
/** The case found live: the connector taken away, and the effort changed. */
const take = (x: any) => { x.profiles.shop.capabilities = []; x.profiles.shop.effort = 'low'; };
/** The same, and an MCP server denied: the profile is strict, so its compile must write .mcp.json. */
const strict = (x: any) => { take(x); x.profiles.shop.deny = ['tool']; };
const WAITING = /changes when its running turn ends, and its files are compiled then: shop\./;
const LATER = /send the message again in a moment/;
const NOT_COMPILED = /shop was to take the new settings when its running turn ended, but its files cannot be compiled/;

async function busy(t: TestContext, opts: Parameters<typeof rig>[2] = {}) {
  const r = rig(t, gmail, opts), go = sandboxed(t, r.dir), mcp = join(r.dir, 'p-shop', '.mcp.json');
  void r.say(SHOP, 'QUIETWORK');
  await until(() => existsSync(mcp), 'the placeholder');
  return { r, go, mcp };
}
/** The answer of the fake CLI names the flags it was started with. */
function argv(t: TestContext) {
  process.env.FAKE_CLAUDE_ECHO_ARGV = '1';
  t.after(() => { delete process.env.FAKE_CLAUDE_ECHO_ARGV; });
}
const settingsOf = (line: string) => { const v = /--settings (\S+)/.exec(line)?.[1] ?? ''; return v.startsWith('{') ? v : existsSync(v) ? readFileSync(v, 'utf8') : ''; };
const open = (r: { state: string }) => !readGuard(r.state, 'shop')?.closed && !readGuard(r.state, 'shop')?.waits;

test('a connector taken and the effort changed while a sandboxed command runs: the turn goes on, and the next message runs on the new files with no hand', async (t) => {
  const { r, go, mcp } = await busy(t);
  const said = await r.take(take);
  assert.match(said, WAITING);
  assert.doesNotMatch(said, /compiled on the host/);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS, 'it does not start on the old files');
  assert.equal(readFileSync(mcp, 'utf8'), '', 'nothing written into the placeholder');
  assert.equal(r.brain(SHOP)!.alive, true, 'the turn is not cut');
  assert.ok(r.logs.some((l) => /^table live by=\S+ waiting=shop: /.test(l)), 'a space after the names in the log (review L4)');
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => open(r), 'the compile at the end of the turn');
  argv(t);
  const from = r.to(SHOP).length;
  await r.say(SHOP, 'after');
  const line = await r.heard(SHOP, /argv: /, from);
  assert.match(line, /--effort low/);
  assert.match(settingsOf(line), /"disableClaudeAiConnectors": true/, 'started on the compiled files: no connector');
  assert.doesNotMatch(settingsOf(line), /gmailmcp/);
});

test('a table that only gives, while a sandboxed command runs: taken, the profile is not closed, and its files change when the turn ends', async (t) => {
  const { r, go } = await busy(t);
  const said = await r.take((x) => { x.profiles.shop.capabilities = ['gmail', 'more']; });
  assert.match(said, WAITING);
  assert.equal(readGuard(r.state, 'shop')?.closed, undefined, 'it still starts: its files hold less, not more');
  assert.equal(readGuard(r.state, 'shop')?.waits, true);
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => !readGuard(r.state, 'shop')?.waits, 'the compile at the end of the turn');
  assert.ok(JSON.parse(readFileSync(join(r.dir, 'p-shop', '.claude', 'settings.json'), 'utf8')).permissions.additionalDirectories.includes(join(r.dir, 'p-new')));
});

test('a busy profile with a real conflict, in a table that only gives: refused as before, nothing taken (review M3)', async (t) => {
  const { r, go, mcp } = await busy(t);
  chmodSync(mcp, 0o644);
  writeFileSync(mcp, JSON.stringify({ mcpServers: { tool: { command: 'mine' } } }));
  const from = r.to(HOME).length;
  r.edit((x) => { x.profiles.shop.capabilities = ['gmail', 'tool']; });
  await r.say(HOME, '/reload');
  await r.say(HOME, `yes ${await r.listed(HOME, from)}`);
  await r.heard(HOME, /Nothing changed: the files of profile shop/, from);
  assert.deepEqual(r.cfg.profiles.shop!.capabilities, ['gmail']);
  assert.equal(readGuard(r.state, 'shop')?.waits, undefined);
  go();
  await r.heard(SHOP, /worked quietly/);
});

test('a second chat of the same profile, idle, starts on the new files while the other one\'s turn still runs', async (t) => {
  const { r, go } = await busy(t);
  await r.take(take);
  const from = r.to(SHOP2).length;
  await r.say(SHOP2, 'hello', '1');
  await r.heard(SHOP2, /echo: .*hello/s, from);
  assert.equal(readGuard(r.state, 'shop')?.closed, undefined, 'compiled before that start');
  assert.equal(r.brain(SHOP)!.alive, true, 'the other turn goes on');
  go();
  await r.heard(SHOP, /worked quietly/);
});

test('a profile that must write .mcp.json: never into the placeholder while a command of it runs; the file is made when it ends (review M5)', async (t) => {
  const { r, go, mcp } = await busy(t);
  assert.match(await r.take(strict), WAITING);
  const from = r.to(SHOP2).length;
  await r.say(SHOP2, 'hello', '1');
  await r.heard(SHOP2, LATER, from);
  assert.equal(readFileSync(mcp, 'utf8'), '', 'nothing written into the placeholder');
  assert.equal(lstatSync(mcp).mode & 0o222, 0, 'still the read-only placeholder');
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => open(r), 'the compile at the end of the turn');
  assert.deepEqual(JSON.parse(readFileSync(mcp, 'utf8')), { mcpServers: {} });
  argv(t);
  await r.say(SHOP2, 'again', '1');
  assert.match(await r.heard(SHOP2, /argv: /, from), /--strict-mcp-config/);
});

test('a message queued behind the turn, when the compile at its end fails for a moment: it waits for the try again, and runs (review M1)', async (t) => {
  const { r, go, mcp } = await busy(t, { heldRetryMs: 1500 });
  await r.take(take);
  chmodSync(mcp, 0o644);
  writeFileSync(mcp, '{ for a moment');
  const from = r.to(SHOP).length;
  void r.say(SHOP, 'after');
  go();
  await until(() => r.logs.some((l) => /shop: not compiled before its start/.test(l)), 'a failed compile at the start');
  writeFileSync(mcp, '{}');
  await r.heard(SHOP, /echo: .*after/s, from);
  assert.ok(!r.to(SHOP).slice(from).some((l) => /not started|angelia compile/.test(l)), r.to(SHOP).slice(from).join(' | '));
  assert.ok(!r.to(HOME).some((l) => NOT_COMPILED.test(l)));
});

test('a really broken .mcp.json stays closed after the turn; the owner hears it once, through another reload too', async (t) => {
  const { r, go, mcp } = await busy(t);
  await r.take(take);
  chmodSync(mcp, 0o644);
  writeFileSync(mcp, '{ broken');
  const told = r.to(HOME).length;
  go();
  await r.heard(SHOP, /worked quietly/);
  await r.heard(HOME, NOT_COMPILED, told);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS);
  assert.equal(readGuard(r.state, 'shop')?.told, true);
  // Closed again by a table that takes, while nothing of it runs: no second line.
  assert.match(await r.take((x) => { x.profiles.shop.permission_mode = 'plan'; }), /compiled on the host.*shop/);
  for (const text of ['after', 'again']) {
    const from = r.to(SHOP).length;
    await r.say(SHOP, text);
    const line = await r.heard(SHOP, /agent|send/, from);
    assert.match(line, LATER);
    assert.doesNotMatch(line, /angelia compile/, 'no hand hint in the chat for a waiting profile');
  }
  assert.ok(readGuard(r.state, 'shop')?.closed, 'every start tries again, and it stays closed');
  assert.equal(r.to(HOME).slice(told).filter((l) => NOT_COMPILED.test(l)).length, 1, 'told once');
});

test('a profile closed for a real conflict, not waiting: the owner gets no line about a turn, and the chat the old one (review M2)', async (t) => {
  const r = rig(t, gmail);
  await r.say(SHOP, 'one');
  await r.heard(SHOP, /echo/);
  writeFileSync(join(r.dir, 'p-shop', '.mcp.json'), JSON.stringify({ mcpServers: { tool: { command: 'mine' } } }));
  const told = r.to(HOME).length;
  assert.match(await r.take((x) => { x.profiles.shop.capabilities = ['tool']; x.profiles.shop.deny = ['gmail']; }), /compiled on the host.*shop/);
  await until(() => !r.brain(SHOP)?.alive, 'the old session to end');
  await new Promise((res) => setTimeout(res, 600));
  const from = r.to(SHOP).length;
  await r.say(SHOP, 'two');
  await r.heard(SHOP, /agent was not started/, from);
  assert.ok(!r.to(HOME).slice(told).some((l) => NOT_COMPILED.test(l)), r.to(HOME).slice(told).join(' | '));
});

test('busy by background work alone: the profile waits, and is compiled when that session ends (review M4)', async (t) => {
  const r = rig(t, gmail);
  await r.say(SHOP, 'BGSTART');
  await r.heard(SHOP, /started/);
  assert.match(await r.take(take), WAITING);
  await until(() => open(r), 'the compile once its session ended');
  assert.deepEqual(readGuard(r.state, 'shop')?.mcp?.connectors, []);
});

test('busy by a job in a session of its own: the profile waits, and is compiled when the job ends (review L1)', async (t) => {
  const r = rig(t, gmail), go = sandboxed(t, r.dir), mcp = join(r.dir, 'p-shop', '.mcp.json');
  await r.o.injectTurn(SHOP, 'QUIETWORK', false, undefined, 'scheduled', undefined, undefined, [], false, false, 'job nightly', { session: 'new', timeoutMs: 20_000 });
  await until(() => existsSync(mcp), 'the placeholder');
  assert.match(await r.take(take), WAITING);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS);
  go();
  await until(() => open(r), 'the compile at the end of the job');
  assert.deepEqual(readGuard(r.state, 'shop')?.mcp?.connectors, []);
});

test('a daemon restart in between: the profile closed as waiting is compiled at its next start, over a placeholder left behind', async (t) => {
  const { r, mcp } = await busy(t);
  await r.take(strict);
  // The daemon stops with the turn; its placeholder is still there, and nothing of the profile runs.
  await r.restart();
  assert.equal(readFileSync(mcp, 'utf8'), '');
  argv(t);
  await r.say(SHOP, 'after');
  assert.match(await r.heard(SHOP, /argv: /), /--strict-mcp-config/);
  assert.ok(open(r));
  assert.deepEqual(JSON.parse(readFileSync(mcp, 'utf8')), { mcpServers: {} });
  assert.equal(lstatSync(mcp).mode & 0o222, 0o200, 'a file the next compile can write');
});

test('a daemon restart in between, and its files cannot be compiled: it stays closed, and the owner hears it from the start', async (t) => {
  const { r, mcp } = await busy(t);
  await r.take(take);
  await r.restart();
  chmodSync(mcp, 0o644);
  writeFileSync(mcp, '{ broken');
  const told = r.to(HOME).length;
  await r.say(SHOP, 'after');
  await r.heard(SHOP, LATER);
  await r.heard(HOME, NOT_COMPILED, told);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS);
});

function one(t: TestContext, caps = 'tool', deny = '') {
  const dir = tmp(t, 'angelia-empty-'), state = join(dir, 'st'), home = join(dir, 'home'), cwd = join(dir, 'p');
  for (const d of [home, join(cwd, '.claude')]) mkdirSync(d, { recursive: true });
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, `telegram: {}\ncapabilities:\n  gmail: { kind: connector, url: '${GMAIL}' }\n  tool: { kind: mcp, command: tool }\n  other: { kind: mcp, command: other }\nprofiles:\n  p: { cwd: '${cwd}', capabilities: [${caps}], deny: [${deny}] }\nroutes:\n  - { platform: telegram, chat: '1', profile: p }\n`);
  return { cfg: loadConfig(table), state, home, cwd, mcp: join(cwd, '.mcp.json'), local: join(cwd, '.claude', 'settings.local.json') };
}

test('an empty .mcp.json or settings.local.json is no file, at a compile and at a launch; an empty settings.json is still an error', (t) => {
  const { cfg, state, home, cwd, mcp, local } = one(t, 'gmail');
  planProfile(cfg, 'p', { stateDir: state, home }).apply();
  writeFileSync(mcp, '', { mode: 0o444 });
  writeFileSync(local, '', { mode: 0o444 });
  assert.deepEqual(launchCheck(cfg, 'p', state, home), []);
  assert.ok(!guardMcpLaunch(state, 'p', cwd)!.args.includes(mcp), 'no empty file passed to the CLI');
  const pl = planProfile(cfg, 'p', { stateDir: state, home });
  assert.deepEqual(pl.conflicts, []);
  pl.apply();
  assert.equal(readFileSync(mcp, 'utf8'), '', 'nothing written into it');
  writeFileSync(join(cwd, '.claude', 'settings.json'), '');
  assert.match(launchCheck(cfg, 'p', state, home).join('\n'), /settings\.json cannot be read/);
  assert.throws(() => planProfile(cfg, 'p', { stateDir: state, home }), /not valid JSON/);
});

test('an empty read-only .mcp.json left behind is replaced at a compile, by a file the next one can write; while a command may run it is a conflict (review M5)', (t) => {
  for (const [caps, deny] of [['tool', ''], ['gmail', 'tool']] as const) {
    const { cfg, state, home, mcp } = one(t, caps, deny);
    writeFileSync(mcp, '', { mode: 0o444 });
    assert.match(planProfile(cfg, 'p', { stateDir: state, home, idle: false }).conflicts.join('\n'), /is empty: a sandboxed command/);
    planProfile(cfg, 'p', { stateDir: state, home }).apply();
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(mcp, 'utf8')).mcpServers), caps === 'tool' ? ['tool'] : [], `${caps} ${deny}`);
    cfg.profiles.p!.capabilities = ['tool', 'other'];
    planProfile(cfg, 'p', { stateDir: state, home }).apply();
    assert.ok('other' in JSON.parse(readFileSync(mcp, 'utf8')).mcpServers, 'written again by the next compile');
  }
});

test('a strict profile compiled before connectors, with an empty .mcp.json: still a strict launch (red team 6)', (t) => {
  const { cfg, state, home, cwd, mcp } = one(t, '', 'tool');
  planProfile(cfg, 'p', { stateDir: state, home }).apply();
  writeFileSync(mcp, '', { mode: 0o444 });
  assert.deepEqual(mcpLaunch(cwd).args, ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']);
  rmSync(mcp);
  assert.deepEqual(mcpLaunch(cwd).args, ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']);
});

test('a profile with no guard is closed by a table that only gives, as with none (review L3)', (t) => {
  const { cfg, state, home, cwd } = one(t, 'gmail');
  closeGuard(state, 'p', cwd, undefined, true);
  assert.ok(readGuard(state, 'p')?.closed);
  assert.ok(launchCheck(cfg, 'p', state, home).length, 'it does not start');
});

test('a compile of a held profile that fails half way puts every file back (review L2)', (t) => {
  const { cfg, state, home, cwd, mcp } = one(t, 'gmail');
  planProfile(cfg, 'p', { stateDir: state, home }).apply();
  closeGuard(state, 'p', cwd, undefined, true);
  const was = readGuard(state, 'p');
  cfg.profiles.p!.capabilities = ['tool'];
  // Its record cannot be written: that write, after .mcp.json, fails.
  chmodSync(join(cwd, '.claude', 'angelia-compiled.json'), 0o444);
  assert.throws(() => compileHeld(cfg, 'p', { stateDir: state, home, idle: true }));
  assert.equal(existsSync(mcp), false, '.mcp.json put back: there was none');
  assert.deepEqual(readGuard(state, 'p'), was);
});
