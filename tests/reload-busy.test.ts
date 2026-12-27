import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { guardMcpLaunch, launchCheck, planProfile, readGuard } from '../src/capabilities/compile.js';
import { loadConfig } from '../src/instance/config/load.js';
import { WAITS } from '../src/instance/live-table.js';
import { makeLaunchGuard } from '../src/daemon/launch-guard.js';
import { HOME, rig, SHOP, until } from './reload-rig.js';
import { tmp } from './tmp.js';

/**
 * /reload while a sandboxed command of a profile runs (ADR 0028, 5): Claude Code's sandbox on Linux has an empty
 * file at each protected path that is not there (.mcp.json, .claude/settings.local.json) until the command ends.
 * The fake CLI does the same in a QUIETWORK turn. The profile is not compiled while its turn runs.
 */
function sandboxed(t: TestContext, dir: string) {
  const env = { FAKE_CLAUDE_QUIET_GO: join(dir, 'go'), FAKE_CLAUDE_PLACEHOLDERS: `.mcp.json,${join('.claude', 'settings.local.json')}` };
  const was = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  return () => writeFileSync(env.FAKE_CLAUDE_QUIET_GO, '');
}

const GMAIL = 'https://gmailmcp.googleapis.com/*';
const SHOP2 = 'telegram:-200';
/** shop has a connector, and a second group of its own. */
const gmail = (x: any) => {
  x.capabilities.gmail = { kind: 'connector', url: GMAIL };
  x.profiles.shop.capabilities = ['gmail'];
  x.routes.push({ platform: 'telegram', chat: '-200', profile: 'shop', owners: ['1'], mention: 'any' });
};
/** The case found live: the connector taken away, and the effort changed. */
const take = (x: any) => { x.profiles.shop.capabilities = []; x.profiles.shop.effort = 'low'; };

async function busy(t: TestContext) {
  const r = rig(t, gmail), go = sandboxed(t, r.dir), mcp = join(r.dir, 'p-shop', '.mcp.json');
  void r.say(SHOP, 'QUIETWORK');
  await until(() => existsSync(mcp), 'the placeholder');
  return { r, go, mcp };
}

test('a connector taken and the effort changed while a sandboxed command runs: the turn goes on, and the next message runs on the new files with no hand', async (t) => {
  const { r, go, mcp } = await busy(t);
  const said = await r.take(take);
  assert.match(said, /changes when its running turn ends, and its files are compiled then: shop\./);
  assert.doesNotMatch(said, /compiled on the host/);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS, 'it does not start on the old files');
  assert.equal(readFileSync(mcp, 'utf8'), '', 'nothing written into the placeholder');
  assert.equal(r.brain(SHOP)!.alive, true, 'the turn is not cut');
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => !readGuard(r.state, 'shop')?.closed && !readGuard(r.state, 'shop')?.waits, 'the compile at the end of the turn');
  assert.deepEqual(readGuard(r.state, 'shop')?.mcp?.connectors, [], 'the connector is gone from the files');
  const from = r.to(SHOP).length;
  await r.say(SHOP, 'after');
  await r.heard(SHOP, /echo: .*after/s, from);
  assert.equal(r.brain(SHOP)!.profile.effort, 'low', 'it started on the new settings');
});

test('a table that only gives, while a sandboxed command runs: taken, the profile is not closed, and its files change when the turn ends', async (t) => {
  const { r, go } = await busy(t);
  const said = await r.take((x) => { x.profiles.shop.capabilities = ['gmail', 'more']; });
  assert.match(said, /changes when its running turn ends, and its files are compiled then: shop\./);
  assert.equal(readGuard(r.state, 'shop')?.closed, undefined, 'it still starts: its files hold less, not more');
  assert.equal(readGuard(r.state, 'shop')?.waits, true);
  go();
  await r.heard(SHOP, /worked quietly/);
  await until(() => !readGuard(r.state, 'shop')?.waits, 'the compile at the end of the turn');
  assert.ok(JSON.parse(readFileSync(join(r.dir, 'p-shop', '.claude', 'settings.json'), 'utf8')).permissions.additionalDirectories.includes(join(r.dir, 'p-new')));
});

test('a second chat of the same profile, idle, starts on the new files while the other one\'s turn still runs', async (t) => {
  const { r, go } = await busy(t);
  await r.take(take);
  const from = r.to(SHOP2).length;
  await r.say(SHOP2, 'hello', '1');
  await r.heard(SHOP2, /echo: .*hello/s, from);
  assert.equal(r.brain(SHOP2)!.profile.effort, 'low');
  assert.equal(readGuard(r.state, 'shop')?.closed, undefined, 'compiled before that start');
  assert.equal(r.brain(SHOP)!.alive, true, 'the other turn goes on');
  go();
  await r.heard(SHOP, /worked quietly/);
});

test('a really broken .mcp.json stays closed after the turn, and the owner hears it once', async (t) => {
  const { r, go, mcp } = await busy(t);
  await r.take(take);
  chmodSync(mcp, 0o644);
  writeFileSync(mcp, '{ broken');
  const told = r.to(HOME).length;
  go();
  await r.heard(SHOP, /worked quietly/);
  await r.heard(HOME, /shop was to take the new settings when its running turn ended, but its files cannot be compiled/, told);
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS);
  for (const text of ['after', 'again']) {
    const from = r.to(SHOP).length;
    await r.say(SHOP, text);
    await r.heard(SHOP, /agent was not started/, from);
  }
  assert.equal(readGuard(r.state, 'shop')?.closed, WAITS, 'every start tries again, and it stays closed');
  assert.equal(r.to(HOME).slice(told).filter((l) => /cannot be compiled/.test(l)).length, 1, 'told once');
});

test('a daemon restart in between: the profile closed as waiting is compiled at its next start', async (t) => {
  const { r, mcp } = await busy(t);
  await r.take(take);
  // The daemon stops with the turn; its placeholder is still there.
  await r.o.shutdown();
  assert.equal(readFileSync(mcp, 'utf8'), '');
  const log: string[] = [];
  const guard = makeLaunchGuard(loadConfig(r.table), r.state, (l) => log.push(l), r.home);
  assert.deepEqual(guard('shop', true), [], log.join('\n'));
  assert.equal(readGuard(r.state, 'shop')?.closed, undefined);
  assert.deepEqual(readGuard(r.state, 'shop')?.mcp?.connectors, []);
});

test('an empty .mcp.json or settings.local.json is no file, at a compile and at a launch; an empty settings.json is still an error', (t) => {
  const dir = tmp(t, 'angelia-empty-'), state = join(dir, 'st'), home = join(dir, 'home'), cwd = join(dir, 'p');
  for (const d of [home, join(cwd, '.claude')]) mkdirSync(d, { recursive: true });
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, `telegram: {}\ncapabilities:\n  gmail: { kind: connector, url: '${GMAIL}' }\nprofiles:\n  p: { cwd: '${cwd}', capabilities: [gmail] }\nroutes:\n  - { platform: telegram, chat: '1', profile: p }\n`);
  const cfg = loadConfig(table);
  planProfile(cfg, 'p', { stateDir: state, home }).apply();
  const mcp = join(cwd, '.mcp.json'), local = join(cwd, '.claude', 'settings.local.json');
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
