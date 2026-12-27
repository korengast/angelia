import { test as every, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeGuard, compileHeld, guardMcpLaunch, keepCompiled, launchCheck, mcpLaunch, noFile, planProfile, readGuard, RECORD } from '../../src/capabilities/compile.js';
import { loadConfig } from '../../src/instance/config/load.js';
import { writeAccepted } from '../../src/instance/accepted.js';
import { WAITS } from '../../src/instance/live-table.js';
import { makeCustomer } from '../../src/instance/set-role.js';
import { reloadLine } from '../../src/daemon/api/reload-cli.js';
import { OldSessions, type OldSessionsHost } from '../../src/core/old-sessions.js';
import { HOME, rig, SHOP, until } from '../reload-rig.js';
import { tmp } from '../tmp.js';

// Only on Linux does a running sandboxed command hold files in the profile's folder, so only there does a
// profile wait (ADR 0028). Elsewhere it compiles at once: tests/reload-sessions.test.ts asserts that.
const test = process.platform === 'linux' ? every : every.skip;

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
  x.profiles.extra = { cwd: join(x.profiles.shop.cwd, '..', 'p-new') };
};
/** The case found live: the connector taken away, and the effort changed. */
const take = (x: any) => { x.profiles.shop.capabilities = []; x.profiles.shop.effort = 'low'; };
/** The same, and an MCP server denied: the profile is strict, so its compile must write .mcp.json. */
const strict = (x: any) => { take(x); x.profiles.shop.deny = ['tool']; };
/** A table that only gives to shop: its effort, and another profile goes, with shop's deny rules on its folder (red team M2). */
const gives = (x: any) => { delete x.profiles.extra; x.profiles.shop.effort = 'high'; };
const denied = (r: { dir: string }) => readFileSync(join(r.dir, 'p-shop', '.claude', 'settings.json'), 'utf8').includes('p-new');
const WAITING = /takes the new settings once nothing of it runs \(a turn, a job, a command\), or at its next start: shop\./;
const LATER = /send the message again in a moment/;
const FIXED = /agent was not started: its files could not be compiled for the new settings .*angelia compile --write shop/;
const START = /agent was not started|send/;
const NOT_COMPILED = /shop was to take the new settings once nothing of it ran, but its files cannot be compiled/;
const EMPTY_TOLD = /shop waits for the new settings, but an empty file is in its folder/;
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

async function busy(t: TestContext, opts: Parameters<typeof rig>[2] = {}, change = gmail) {
  const r = rig(t, change, opts), go = sandboxed(t, r.dir), mcp = join(r.dir, 'p-shop', '.mcp.json');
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
const told = (r: { to(k: string): string[] }, re: RegExp, from = 0) => r.to(HOME).slice(from).filter((l) => re.test(l)).length;

test('a connector taken and the effort changed while a sandboxed command runs: the turn goes on, and the next message runs on the new files with no hand', async (t) => {
  const { r, go, mcp } = await busy(t);
  const said = await r.take(take);
  assert.match(said, WAITING);
  assert.doesNotMatch(said, /compiled on the host/);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS, 'it does not start on the old files');
  assert.equal(readFileSync(mcp, 'utf8'), '', 'nothing written into the placeholder');
  assert.equal(r.brain(SHOP)!.alive, true, 'the turn is not cut');
  assert.ok(r.logs.some((l) => /^table live by=\S+ waiting=shop: /.test(l)));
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
  assert.match(await r.take(gives), WAITING);
  assert.equal(readGuard(r.state, 'shop')?.closed, undefined, 'it still starts: its files hold less, not more');
  assert.equal(readGuard(r.state, 'shop')?.waits, true);
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => !readGuard(r.state, 'shop')?.waits, 'the compile at the end of the turn');
  assert.equal(denied(r), false);
});

test('a busy profile with a real conflict, in a table that only gives: refused as before, nothing taken', async (t) => {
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

test('a second chat of the same profile, idle, starts while the other one\'s turn runs in a table that only gives; compiled when both are done', async (t) => {
  const { r, go } = await busy(t);
  await r.take(gives);
  const from = r.to(SHOP2).length;
  await r.say(SHOP2, 'hello', '1');
  await r.heard(SHOP2, /echo: .*hello/s, from);
  assert.equal(readGuard(r.state, 'shop')?.waits, true, 'not compiled under the other turn');
  assert.equal(r.brain(SHOP)!.alive, true, 'the other turn goes on');
  assert.equal(denied(r), true);
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => open(r), 'the compile once both are done (L7)');
  assert.equal(denied(r), false);
  // The second chat's session started on the old files: it ends once idle, and its next message starts on the new ones (L3).
  await until(() => !r.brain(SHOP2)?.alive, 'the session on the old files ended');
  await r.say(SHOP2, 'again', '1');
  await r.heard(SHOP2, /echo: .*again/s, from);
});

test('.mcp.json must be written while a command runs: no caller writes the placeholder, the chat hears at once to send again, the owner nothing (H1, red team 1, 6)', async (t) => {
  const { r, go, mcp } = await busy(t, { heldRetryMs: 60_000 });
  assert.match(await r.take(strict), WAITING);
  const from = r.to(SHOP2).length, home = r.to(HOME).length;
  await r.say(SHOP2, 'hello', '1');
  await r.heard(SHOP2, LATER, from); // within until's 6 s: no wait for a try again inside the turn (L8)
  assert.match(planProfile(r.cfg, 'shop', { stateDir: r.state, home: r.home }).conflicts.join('\n'), /a command of this profile may still run; if none does, remove the empty file .*\.mcp\.json/, 'the host compile too');
  await sleep(2000);
  assert.equal(told(r, /🗂 shop/, home), 0, 'nothing failed: the owner hears nothing while the turn runs');
  assert.equal(readFileSync(mcp, 'utf8'), '', 'nothing written into the placeholder');
  assert.equal(lstatSync(mcp).mode & 0o222, 0, 'still the read-only placeholder');
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => open(r), 'the compile at the end of the turn');
  assert.deepEqual(JSON.parse(readFileSync(mcp, 'utf8')), { mcpServers: {} });
  argv(t);
  await r.say(SHOP2, 'again', '1');
  assert.match(await r.heard(SHOP2, /argv: /, from), /--strict-mcp-config/);
  assert.equal(told(r, /🗂 shop/, home), 0);
});

test('a busy profile that only gets more is not closed, and keeps its background work, though the table takes from another (M1)', async (t) => {
  const r = rig(t, (x) => { gmail(x); x.profiles.desk.capabilities = ['gmail']; });
  for (const p of ['shop', 'desk']) planProfile(r.cfg, p, { stateDir: r.state, home: r.home }).apply();
  await r.say(SHOP, 'BGSTART');
  await r.heard(SHOP, /started/);
  const b = r.brain(SHOP)!;
  const said = await r.take((x) => { x.profiles.desk.capabilities = []; gives(x); });
  assert.match(said, WAITING);
  assert.doesNotMatch(said, /Background work was ended/);
  assert.equal(readGuard(r.state, 'shop')?.closed, undefined);
  assert.equal(readGuard(r.state, 'shop')?.waits, true);
  assert.equal(b.alive, true, 'its background work goes on');
});

test('a busy profile whose files are behind the table is closed by a table that only gives: its own plan takes (M2)', async (t) => {
  const { r, go } = await busy(t);
  // Its connector was taken out of the live table, and its files were never compiled for it.
  r.cfg.profiles.shop!.capabilities = [];
  assert.match(await r.take((x) => { x.profiles.shop.capabilities = ['more']; }), WAITING);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS, 'it does not start on files that still hold the connector');
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => open(r), 'the compile at the end of the turn');
});

test('"send again" only while something runs; once a compile was tried and failed, the fixed line (review M1, L6, red team L3)', async (t) => {
  const { r, go } = await busy(t);
  await r.take(take);
  writeFileSync(join(r.dir, 'p-shop', '.claude', 'settings.json'), '{ broken');
  const from = r.to(SHOP2).length;
  await r.say(SHOP2, 'hello', '1');
  await r.heard(SHOP2, LATER, from);
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => r.logs.some((l) => /shop not compiled, tried again shortly/.test(l)), 'the old session ended, and a compile tried');
  const again = r.to(SHOP2).length;
  await r.say(SHOP2, 'again', '1');
  const line = await r.heard(SHOP2, START, again);
  assert.doesNotMatch(line, LATER);
  assert.match(line, FIXED);
});

test('a compile that fails for a moment at the end of the turn: the try again works, and nobody is told (L8)', async (t) => {
  const { r, go, mcp } = await busy(t, { heldRetryMs: 1500 });
  await r.take(take);
  chmodSync(mcp, 0o644);
  writeFileSync(mcp, '{ for a moment');
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => r.logs.some((l) => /shop not compiled, tried again shortly/.test(l)), 'a failed compile');
  writeFileSync(mcp, '{}');
  await until(() => open(r), 'the try again');
  const from = r.to(SHOP).length;
  await r.say(SHOP, 'after');
  await r.heard(SHOP, /echo: .*after/s, from);
  assert.equal(told(r, NOT_COMPILED), 0);
});

test('a really broken .mcp.json stays closed after the turn; the owner hears it once; a real closing after gives the chat the hint (M3, red team 5)', async (t) => {
  const { r, go, mcp } = await busy(t);
  await r.take(take);
  chmodSync(mcp, 0o644);
  writeFileSync(mcp, '{ broken');
  const home = r.to(HOME).length;
  go();
  await r.heard(SHOP, /worked quietly/);
  await r.heard(HOME, NOT_COMPILED, home);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS);
  assert.equal(readGuard(r.state, 'shop')?.told, true);
  // Messages in both chats at once: each start and each turn end tries again; still one line.
  const from = r.to(SHOP).length;
  await Promise.all([r.say(SHOP, 'after'), r.say(SHOP2, 'after', '1')]);
  assert.match(await r.heard(SHOP, START, from), FIXED, 'tried and failed: no "send again"');
  await sleep(800);
  assert.equal(told(r, NOT_COMPILED, home), 1, 'told once');
  // Closed again by a table that takes, for its files: no waiting any more, and the chat hears the hint.
  assert.match(await r.take((x) => { x.profiles.shop.permission_mode = 'plan'; }), /compiled on the host.*shop/);
  assert.equal(readGuard(r.state, 'shop')?.waits, undefined);
  assert.equal(readGuard(r.state, 'shop')?.told, undefined);
  const again = r.to(SHOP).length;
  await r.say(SHOP, 'again');
  const line = await r.heard(SHOP, /agent was not started|send/, again);
  assert.doesNotMatch(line, LATER);
  assert.match(line, /angelia compile/);
  assert.equal(told(r, NOT_COMPILED, home), 1);
});

test('a waiting profile that is not closed, whose compile fails at the end of the turn: the owner hears it once (L4, red team 4)', async (t) => {
  const { r, go, mcp } = await busy(t);
  await r.take(gives);
  chmodSync(mcp, 0o644);
  writeFileSync(mcp, '{ broken');
  go();
  await r.heard(SHOP, /worked quietly/);
  await r.heard(HOME, NOT_COMPILED);
  await r.say(SHOP, 'after');
  await sleep(600);
  assert.equal(told(r, NOT_COMPILED), 1);
});

test('busy by background work alone: the profile waits, and is compiled when that session ends', async (t) => {
  const r = rig(t, gmail);
  await r.say(SHOP, 'BGSTART');
  await r.heard(SHOP, /started/);
  assert.match(await r.take(gives), WAITING);
  assert.equal(readGuard(r.state, 'shop')?.waits, true);
  await r.say(SHOP, 'BGDONE');
  await until(() => open(r), 'the compile once its work ended');
});

test('busy by a job in a session of its own: the profile waits, and is compiled when the job ends', async (t) => {
  const r = rig(t, gmail), go = sandboxed(t, r.dir), mcp = join(r.dir, 'p-shop', '.mcp.json');
  await r.o.injectTurn(SHOP, 'QUIETWORK', false, undefined, 'scheduled', undefined, undefined, [], false, false, 'job nightly', { session: 'new', timeoutMs: 20_000 });
  await until(() => existsSync(mcp), 'the placeholder');
  assert.match(await r.take(take), WAITING);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS);
  go();
  await until(() => open(r), 'the compile at the end of the job');
  assert.deepEqual(readGuard(r.state, 'shop')?.mcp?.connectors, []);
});

test('a job in a session of its own does not compile a waiting profile at its start: it is refused while the turn runs (red team 3)', async (t) => {
  const { r, go } = await busy(t);
  await r.take(take);
  await r.o.injectTurn(SHOP2, 'hello', false, undefined, 'scheduled', undefined, undefined, [], false, false, 'job nightly', { session: 'new', timeoutMs: 20_000 });
  await until(() => r.logs.some((l) => /job session launch refused key=telegram:-200/.test(l)), 'the refusal');
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS);
  assert.deepEqual(readGuard(r.state, 'shop')?.mcp?.connectors, [GMAIL], 'nothing compiled under the running turn');
  go();
  await until(() => open(r), 'the compile at the end of the turn');
});

test('the agent\'s own reload while its turn runs: the answer and the owner say it waits (L5)', async (t) => {
  const { r, go } = await busy(t);
  r.edit(gives);
  writeAccepted(loadConfig(r.table), r.state);
  const home = r.to(HOME).length;
  const a = await r.o.requestReload(SHOP);
  assert.deepEqual(a, { status: 'applied', changes: 2, waiting: 1 });
  assert.match(reloadLine(a), /1 profile\(s\), take them only once nothing of theirs runs/);
  assert.match(await r.heard(HOME, /because the agent of shop asked/, home), WAITING);
  go();
  await r.heard(SHOP, /worked quietly/);
});

test('a daemon restart, a placeholder left behind: never written over; the owner is told the file, and once it is gone the profile starts on the new files (L2, red team 2)', async (t) => {
  const { r, mcp } = await busy(t);
  await r.take(strict);
  // The daemon stops with the turn; its placeholder is still there, and nothing Angelia knows of runs.
  await r.restart();
  const line = await r.heard(HOME, EMPTY_TOLD); // from the start, before any message (review M2)
  assert.ok(line.includes(mcp), line);
  assert.ok(line.includes(`lsof +D ${join(r.dir, 'p-shop')}`), 'how to check that nothing runs (red team M3)');
  await r.say(SHOP, 'after');
  assert.match(await r.heard(SHOP, START), FIXED, 'nothing runs: no "send again"');
  assert.equal(readFileSync(mcp, 'utf8'), '');
  assert.equal(lstatSync(mcp).mode & 0o222, 0, 'the placeholder as it was');
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS);
  for (const f of [mcp, join(r.dir, 'p-shop', '.claude', 'settings.local.json')]) rmSync(f, { force: true });
  argv(t);
  const from = r.to(SHOP).length;
  await r.say(SHOP, 'again');
  assert.match(await r.heard(SHOP, /argv: /, from), /--strict-mcp-config/);
  assert.ok(open(r));
  assert.deepEqual(JSON.parse(readFileSync(mcp, 'utf8')), { mcpServers: {} });
});

test('a daemon restart in between, and its files cannot be compiled: it stays closed, and the owner hears it from the start', async (t) => {
  const { r, mcp } = await busy(t);
  await r.take(take);
  await r.restart();
  rmSync(join(r.dir, 'p-shop', '.claude', 'settings.local.json'));
  chmodSync(mcp, 0o644);
  writeFileSync(mcp, '{ broken');
  const home = r.to(HOME).length;
  await r.say(SHOP, 'after');
  assert.match(await r.heard(SHOP, START), FIXED);
  await r.heard(HOME, NOT_COMPILED, home);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS);
});

test('a forged empty read-only file with nothing running: the reply says at its next start; the start then names the file to the owner (red team 8)', async (t) => {
  const r = rig(t, gmail), local = join(r.dir, 'p-shop', '.claude', 'settings.local.json');
  writeFileSync(local, '', { mode: 0o444 });
  assert.match(await r.take(gives), WAITING);
  assert.equal(readGuard(r.state, 'shop')?.closed, undefined);
  await r.say(SHOP, 'one');
  await r.heard(SHOP, /echo: .*one/s);
  assert.ok((await r.heard(HOME, EMPTY_TOLD)).includes(local));
  rmSync(local, { force: true });
  await r.say(SHOP, 'two');
  await until(() => open(r), 'the compile at the next turn');
});

function one(t: TestContext, caps = 'tool', deny = '') {
  const dir = tmp(t, 'angelia-empty-'), state = join(dir, 'st'), home = join(dir, 'home'), cwd = join(dir, 'p');
  for (const d of [home, join(cwd, '.claude')]) mkdirSync(d, { recursive: true });
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, `telegram: {}\ncapabilities:\n  gmail: { kind: connector, url: '${GMAIL}' }\n  tool: { kind: mcp, command: tool }\n  other: { kind: mcp, command: other }\nprofiles:\n  p: { cwd: '${cwd}', capabilities: [${caps}], deny: [${deny}] }\nroutes:\n  - { platform: telegram, chat: '1', profile: p }\n`);
  return { cfg: loadConfig(table), state, home, cwd, table, mcp: join(cwd, '.mcp.json'), local: join(cwd, '.claude', 'settings.local.json') };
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

test('only the two files of the profile\'s own folder read as none when empty (L7)', (t) => {
  const { cwd, mcp, local } = one(t);
  mkdirSync(join(cwd, 'sub', '.claude'), { recursive: true });
  for (const f of [mcp, local, join(cwd, 'sub', '.mcp.json'), join(cwd, '.claude', '.mcp.json')]) writeFileSync(f, '');
  assert.deepEqual([mcp, local, join(cwd, 'sub', '.mcp.json'), join(cwd, '.claude', '.mcp.json')].map((f) => noFile(f, cwd)), [true, true, false, false]);
  assert.equal(noFile(join(cwd, 'gone'), cwd), true);
});

test('an empty .mcp.json that must be written is a conflict for every caller, whatever its mode; written once it is gone (decision 1, M4, red team 1)', (t) => {
  for (const [caps, deny, mode] of [['tool', '', 0o444], ['gmail', 'tool', 0o644]] as const) {
    const { cfg, state, home, mcp } = one(t, caps, deny);
    writeFileSync(mcp, '', { mode });
    const pl = planProfile(cfg, 'p', { stateDir: state, home });
    assert.match(pl.conflicts.join('\n'), /a command of this profile may still run; if none does, remove the empty file .*\.mcp\.json/);
    assert.equal(readFileSync(mcp, 'utf8'), '');
    rmSync(mcp);
    planProfile(cfg, 'p', { stateDir: state, home }).apply();
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(mcp, 'utf8')).mcpServers), caps === 'tool' ? ['tool'] : [], `${caps} ${deny}`);
  }
});

test('a put-back never removes an empty .mcp.json, nor makes one (review L5, red team L2)', (t) => {
  const { cfg, state, home, mcp } = one(t, 'gmail');
  planProfile(cfg, 'p', { stateDir: state, home }).apply();
  assert.equal(existsSync(mcp), false);
  const none = keepCompiled(cfg, 'p', state);
  writeFileSync(mcp, '', { mode: 0o444 });
  assert.deepEqual(none(), []);
  assert.equal(readFileSync(mcp, 'utf8'), '', 'a placeholder that came meanwhile stays');
  const empty = keepCompiled(cfg, 'p', state);
  rmSync(mcp);
  assert.deepEqual(empty(), []);
  assert.equal(existsSync(mcp), false, 'one that went meanwhile is not made again');
});

test('a strict profile compiled before connectors, with an empty .mcp.json: still a strict launch', (t) => {
  const { cfg, state, home, cwd, mcp } = one(t, '', 'tool');
  planProfile(cfg, 'p', { stateDir: state, home }).apply();
  writeFileSync(mcp, '', { mode: 0o444 });
  assert.deepEqual(mcpLaunch(cwd).args, ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']);
  rmSync(mcp);
  assert.deepEqual(mcpLaunch(cwd).args, ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']);
});

test('a profile with no guard is closed by a table that only gives, as with none', (t) => {
  const { cfg, state, home, cwd } = one(t, 'gmail');
  closeGuard(state, 'p', cwd, undefined, true);
  assert.ok(readGuard(state, 'p')?.closed);
  assert.ok(launchCheck(cfg, 'p', state, home).length, 'it does not start');
});

test('a held profile is compiled only when the look under the lock says nothing runs and no empty file is there (L1, L2)', (t) => {
  const { cfg, state, home, cwd, local } = one(t, 'gmail');
  planProfile(cfg, 'p', { stateDir: state, home }).apply();
  closeGuard(state, 'p', cwd, WAITS, true);
  cfg.profiles.p!.capabilities = [];
  assert.equal(compileHeld(cfg, 'p', { stateDir: state, home }, () => false), false, 'a turn began');
  writeFileSync(local, '', { mode: 0o444 });
  assert.equal(compileHeld(cfg, 'p', { stateDir: state, home }, () => true), local, 'whatever the daemon knows of');
  assert.equal(readGuard(state, 'p')?.closed, WAITS);
  rmSync(local);
  assert.equal(compileHeld(cfg, 'p', { stateDir: state, home }, () => true), true);
  assert.ok(!readGuard(state, 'p')?.closed && !readGuard(state, 'p')?.waits);
});

test('a compile of a held profile that fails half way puts every file back (as root too)', (t) => {
  const { cfg, state, home, cwd, mcp } = one(t, 'gmail');
  planProfile(cfg, 'p', { stateDir: state, home }).apply();
  closeGuard(state, 'p', cwd, undefined, true);
  const was = readGuard(state, 'p');
  cfg.profiles.p!.capabilities = ['tool'];
  // Its record cannot be written, by anyone: that write, after .mcp.json, fails.
  rmSync(join(cwd, RECORD));
  mkdirSync(join(cwd, RECORD));
  assert.throws(() => compileHeld(cfg, 'p', { stateDir: state, home }, () => true));
  assert.equal(existsSync(mcp), false, '.mcp.json put back: there was none');
  assert.deepEqual(readGuard(state, 'p'), was);
});

test('/role customer reads an empty settings.local.json as none (red team 7)', (t) => {
  const r = rig(t, (x) => { x.profiles.shop.role = 'owner'; }), local = join(r.dir, 'p-shop', '.claude', 'settings.local.json');
  writeFileSync(local, '', { mode: 0o444 });
  const check = () => makeCustomer({ table: r.table, cfg: r.cfg, profile: 'shop', route: { platform: 'telegram', chat: '-100' }, instance: r.state, home: r.home, check: true });
  assert.doesNotThrow(check);
  rmSync(local);
  writeFileSync(local, '{ broken');
  assert.throws(check, /settings\.local\.json cannot be read/, 'one that is not empty is read as before');
});

/** shop held by hand, its files behind the table (the connector out), and nothing of it running. */
function held(t: TestContext) {
  const r = rig(t, gmail);
  r.cfg.profiles.shop!.capabilities = [];
  closeGuard(r.state, 'shop', r.cfg.profiles.shop!.cwd, WAITS, true);
  return r;
}

test('the minute sweep compiles a held profile that nothing else reaches (review M2, red team L5)', async (t) => {
  const r = held(t);
  await r.o.reapIdle();
  assert.ok(open(r));
  assert.deepEqual(readGuard(r.state, 'shop')?.mcp?.connectors, []);
});

test('two chats of a held profile that start together do not hold each other up (L2)', async (t) => {
  const r = held(t);
  await Promise.all([r.say(SHOP, 'one'), r.say(SHOP2, 'two', '1')]);
  await r.heard(SHOP, /echo: .*one/s);
  await r.heard(SHOP2, /echo: .*two/s);
  assert.ok(open(r));
  assert.equal(r.to(SHOP).concat(r.to(SHOP2)).filter((l) => LATER.test(l)).length, 0);
});

test('what runs is asked again when the table is applied, not only before (L1 in both)', async (t) => {
  const r = rig(t, gmail), go = sandboxed(t, r.dir, { FAKE_CLAUDE_PLACEHOLDERS: '' });
  const now = await (r.o as any).tableReload.h.busy() as (p: string) => boolean;
  assert.equal(now('shop'), false);
  void r.say(SHOP, 'QUIETWORK');
  await until(() => now('shop'), 'a turn that began after the first look');
  go();
  await r.heard(SHOP, /worked quietly/);
});

test('waiting for what runs is for Claude Code on Linux: another CLI, or macOS, is compiled at once as before; an empty file holds any (review M3)', async (t) => {
  const r = rig(t, (x) => { gmail(x); x.profiles.desk.backend = 'codex'; x.profiles.desk.capabilities = ['more']; });
  r.edit((x) => { x.profiles.desk.capabilities = []; take(x); });
  const a = r.reload.apply(r.reload.plan().fingerprint, () => true);
  assert.deepEqual(a.waiting, ['shop']);
  assert.ok(a.compiled.includes('desk'), a.compiled.join(','));
  const m = rig(t, gmail), was = Object.getOwnPropertyDescriptor(process, 'platform')!;
  writeFileSync(join(m.dir, 'p-desk', '.mcp.json'), '', { mode: 0o444 });
  m.edit((x) => { take(x); x.profiles.desk.effort = 'low'; x.profiles.desk.permission_mode = 'plan'; });
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  let b;
  try { b = m.reload.apply(m.reload.plan().fingerprint, () => true); } finally { Object.defineProperty(process, 'platform', was); }
  assert.deepEqual(b.waiting, ['desk'], 'the empty file holds it there too');
  assert.ok(b.compiled.includes('shop'), b.compiled.join(','));
});

test('a session counts for the profile it was started for: a moved chat\'s turn holds up its old profile, not its new one (red team M1)', async (t) => {
  const r = rig(t, gmail), go = sandboxed(t, r.dir, { FAKE_CLAUDE_PLACEHOLDERS: '' });
  void r.say(SHOP2, 'QUIETWORK', '1');
  await until(() => (r.o as any).running.has(SHOP2), 'the turn');
  await r.take((x) => { x.routes.find((y: any) => y.chat === '-200').profile = 'desk'; });
  await r.take((x) => { x.profiles.desk.capabilities = ['more']; x.profiles.shop.capabilities = ['gmail', 'more']; });
  const line = r.logs.filter((l) => l.startsWith('table live by=')).at(-1)!;
  assert.match(line, / waiting=shop:/, line);
  assert.match(line, / compiled=\S*desk/, line);
  go();
  await until(() => open(r), 'shop compiled once the moved chat\'s turn ended');
});

test('a server its files lack is no gift for a busy profile: a soft change waits closed (red team M2)', async (t) => {
  const { r, go } = await busy(t, {}, (x) => { gmail(x); x.profiles.shop.capabilities = []; });
  // The server went into the live table earlier and was never compiled; now only its effort changes.
  r.edit((x) => { x.profiles.shop.capabilities = ['tool']; });
  r.cfg.profiles.shop!.capabilities = ['tool'];
  writeAccepted(r.cfg, r.state);
  const from = r.to(HOME).length;
  r.edit((x) => { x.profiles.shop.effort = 'high'; });
  await r.say(HOME, '/reload'); // a free field: no list to say yes to
  assert.match(await r.heard(HOME, /is live/, from), WAITING);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS);
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => open(r), 'the compile at the end of the turn');
});

test('a soft mark with a pane is kept over a restart, and its profile still counts as running (red team M3)', (t) => {
  const host = { stateDir: tmp(t, 'angelia-marks-'), log: () => {}, now: () => 1 } as unknown as OldSessionsHost;
  new OldSessions(host).mark('telegram:5', { how: 'soft', moved: false, profile: 'shop', pane: 'angelia-shop-x' });
  const again = new OldSessions(host);
  assert.equal(again.get('telegram:5')?.how, 'soft');
  assert.equal(again.ofProfile('shop'), true);
});
