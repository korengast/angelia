import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { apiDeps } from '../src/daemon/api/deps.js';
import { ChatEpochs, epochsNow } from '../src/core/session/epochs.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { API_SOCKET, ApiServer, claimSocket, sessionToken } from '../src/daemon/api/server.js';
import { DESK, GUEST, HOME, OWNER, OWNER_TOKEN, pause, rig, SHOP, until } from './reload-rig.js';

/** What a live table does to the sessions, queues and requests of the chats it touches (print mode; reload-tui.test.ts has tmux). */
type R = ReturnType<typeof rig>;
/** A turn that runs until `go()`: the fake CLI works quietly while the file is not there. */
function gate(t: TestContext, dir: string) {
  const file = join(dir, 'go'), was = process.env.FAKE_CLAUDE_QUIET_GO;
  process.env.FAKE_CLAUDE_QUIET_GO = file;
  t.after(() => { if (was === undefined) delete process.env.FAKE_CLAUDE_QUIET_GO; else process.env.FAKE_CLAUDE_QUIET_GO = was; });
  return () => writeFileSync(file, '');
}
/** /reload in the owner's chat and the yes to it; returns the line that says it is live. */
async function take(r: R, change: (x: any) => void): Promise<string> {
  const from = r.to(HOME).length;
  r.edit(change);
  await r.say(HOME, '/reload');
  await r.say(HOME, `yes ${await r.listed(HOME, from)}`);
  return r.heard(HOME, /is live/, from);
}
const running = (r: R, key: string) => until(() => r.o.runningKeys().includes(key), `a turn in ${key}`);
const session = (r: R, key: string) => r.o.map.getActive(key)!.id;

test('an idle session is opened again with the same conversation and the new settings; another profile\'s goes on untouched', async (t) => {
  const r = rig(t);
  await r.say(SHOP, 'one'); await r.say(DESK, 'one');
  await r.heard(SHOP, /echo: .*one/s); await r.heard(DESK, /echo/);
  const shop = r.brain(SHOP)!, desk = r.brain(DESK)!, id = session(r, SHOP);
  assert.match(await take(r, (x) => { x.profiles.shop.permission_mode = 'plan'; }), /^🗂 The new table is live, with no restart: 1 change\.$/);
  assert.equal(shop.alive, false);
  await r.say(SHOP, 'two');
  await r.heard(SHOP, /echo: .*two/s);
  const now = r.brain(SHOP)!;
  assert.deepEqual([now === shop, now.profile.permission_mode, now.session.started, session(r, SHOP)], [false, 'plan', true, id]);
  assert.ok(r.brain(DESK) === desk && desk.alive);
});

test('a setting the daemon reads itself needs no new session', async (t) => {
  const r = rig(t);
  await r.say(SHOP, 'one');
  await r.heard(SHOP, /echo/);
  const b = r.brain(SHOP);
  await take(r, (x) => { x.profiles.shop.shell = true; x.profiles.shop.permissions = 'refuse'; x.routes[1].mention = 'required'; });
  assert.ok(r.brain(SHOP) === b && b!.alive);
});

test('a busy session keeps its turn, answers, and only then goes; a message behind it runs on the new settings', async (t) => {
  const r = rig(t), go = gate(t, r.dir);
  void r.say(SHOP, 'QUIETWORK');
  await running(r, SHOP);
  const b = r.brain(SHOP)!;
  void r.say(SHOP, 'after it');
  await pause(50);
  assert.match(await take(r, (x) => { x.profiles.shop.permission_mode = 'plan'; }), /Still on the old settings until the running turn ends: shop\.$/);
  assert.equal(b.alive, true, 'never cut');
  await r.say(SHOP, '/status');
  await r.heard(SHOP, /still has the settings from before the last table change/);
  go();
  await r.heard(SHOP, /worked quietly/);
  await r.heard(SHOP, /echo: .*after it/s);
  assert.equal(b.alive, false);
  assert.equal(r.brain(SHOP)!.profile.permission_mode, 'plan');
  const from = r.to(SHOP).length;
  await r.say(SHOP, '/status');
  assert.doesNotMatch(await r.heard(SHOP, /angelia · profile/, from), /still has the settings/);
});

test('a sender taken off allow_from is not heard at once, a message of theirs that waits already included', async (t) => {
  const r = rig(t), go = gate(t, r.dir);
  void r.say(SHOP, 'QUIETWORK');
  await running(r, SHOP);
  void r.say(SHOP, 'from the guest', GUEST);
  void r.say(SHOP, 'from the owner');
  await pause(50);
  await take(r, (x) => { x.routes[1].allow_from = []; });
  await r.say(SHOP, 'again from the guest', GUEST);
  go();
  await r.heard(SHOP, /from the owner/);
  await pause();
  assert.ok(!r.to(SHOP).some((x) => /guest/.test(x)), r.to(SHOP).join('\n'));
});

test('an owner taken off a group cannot stop, run or answer from the next message on', async (t) => {
  const r = rig(t, (x) => { x.routes[1].owners = [OWNER, GUEST]; });
  void r.say(SHOP, 'PERM please');
  const id = /request (\w+)/.exec(await r.heard(SHOP, /🔐/))![1]!;
  await take(r, (x) => { x.routes[1].owners = [OWNER]; x.routes[1].allow_from = [GUEST]; });
  const from = r.to(SHOP).length;
  await r.say(SHOP, `yes ${id}`, GUEST);
  await r.heard(SHOP, /Only an owner/, from);
  for (const cmd of ['/stop', '/sh id', '/new', '/reload']) { const at = r.to(SHOP).length; await r.say(SHOP, cmd, GUEST); await r.heard(SHOP, /Only an owner/, at); }
  await r.say(SHOP, `yes ${id}`);
  await r.heard(SHOP, /tool allowed/);
});

test('permission levels bind in the middle of a turn: an open request is refused, and so is the next one', async (t) => {
  const r = rig(t);
  void r.say(SHOP, 'PERM please');
  await r.heard(SHOP, /🔐/);
  await take(r, (x) => { x.profiles.shop.permissions = 'refuse'; });
  await r.heard(SHOP, /not permitted any more, so it was denied/);
  await r.heard(SHOP, /tool den/);
  const s = rig(t);
  void s.say(SHOP, 'PERMLOOP'); // refused, it asks again at once, in the same turn
  await s.heard(SHOP, /🔐/);
  await take(s, (x) => { x.profiles.shop.permissions = 'refuse'; });
  await s.heard(SHOP, /asked for 10 things this profile does not permit/);
  assert.equal(s.to(SHOP).filter((x) => /🔐/.test(x)).length, 1);
});

test('a removed route: its waiting messages are dropped, its turn ends by itself, its request is refused, and then nobody is there', async (t) => {
  const r = rig(t), go = gate(t, r.dir);
  void r.say(SHOP, 'QUIETWORK');
  await running(r, SHOP);
  void r.say(SHOP, 'waiting');
  await pause(50);
  const b = r.brain(SHOP)!;
  const said = await take(r, (x) => { x.routes.splice(1, 1); delete x.profiles.shop; });
  assert.match(said, /Still on the old settings until the running turn ends: shop\. 1 chat is no longer served\.$/);
  assert.equal(b.alive, true);
  go();
  await until(() => !b.alive, 'the session to end');
  await r.say(SHOP, 'anyone');
  await pause();
  assert.ok(!r.to(SHOP).some((x) => /waiting|anyone/.test(x)), r.to(SHOP).join('\n'));
  assert.equal(r.brain(SHOP), undefined);
});

test('a chat that goes to another profile: the old agent\'s request is refused, its token opens nothing, and what waits runs in the new one', async (t) => {
  const r = rig(t), go = gate(t, r.dir);
  const api = new ApiServer(apiDeps(r.o, r.cfg, () => ({}), r.state), OWNER_TOKEN), socket = join(r.dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(() => api.close());
  const send = (tok: string) => new Promise<number>((done, fail) => {
    const q = request({ socketPath: socket, path: '/send', method: 'POST', headers: { authorization: `Bearer ${tok}` } }, (res) => { res.resume(); done(res.statusCode ?? 0); });
    q.on('error', fail).end(JSON.stringify({ key: SHOP, text: 'from the agent' }));
  });
  /** The token in the environment of the chat's live agent. */
  const token = async () => { const from = r.to(SHOP).length; await r.say(SHOP, 'ENVDUMP'); return /ANGELIA_API_TOKEN=(\S+)/.exec(await r.heard(SHOP, /ANGELIA_API_TOKEN/, from))![1]!; };
  const old = await token();
  assert.equal(old, sessionToken(OWNER_TOKEN, SHOP), 'a chat that never moved: the token of the versions before');
  void r.say(SHOP, 'QUIETWORK');
  await running(r, SHOP);
  void r.say(SHOP, 'for whoever serves this chat');
  const task = r.o.injectTurn(SHOP, 'left by the old agent', true);
  await pause(50);
  assert.equal(await send(old), 200);
  const atStart = epochsNow(r.state);
  await take(r, (x) => { x.routes[1].profile = 'desk'; });
  assert.equal(await send(old), 403, 'at once, while the old agent still works');
  go();
  await r.heard(SHOP, /echo: .*for whoever/s);
  await task;
  assert.ok(!r.to(SHOP).some((x) => /left by the old agent/.test(x)), 'the new agent does nothing the old one queued');
  assert.equal(r.brain(SHOP)!.profile.cwd, join(r.dir, 'p-desk'));
  assert.equal(await send(old), 403, 'and after it is gone: a process it left, or a copy in its folder');
  assert.equal(await send(await token()), 200);
  assert.equal(epochsNow(r.state)(SHOP), 1, 'a job\'s process reads the same counter');
  assert.equal(await send(sessionToken(OWNER_TOKEN, SHOP, atStart(SHOP))), 403, 'a job that ran across the move posts nothing');
  // Back to the first profile: its old copy is no key again.
  await take(r, (x) => { x.routes[1].profile = 'shop'; });
  assert.equal(await send(old), 403);
});

test('a new profile and route: served at once, with the messages held for it', async (t) => {
  const r = rig(t, (x) => { x.defaults.hold_unmatched_minutes = 60; });
  await r.say('telegram:9', 'is anyone there');
  assert.deepEqual(r.to('telegram:9'), []);
  await take(r, (x) => { x.profiles.new = { cwd: join(r.dir, 'p-new') }; x.routes.push({ platform: 'telegram', chat: '9', profile: 'new' }); });
  await r.heard('telegram:9', /echo: .*is anyone there/s);
  await r.say('telegram:9', 'and now');
  await r.heard('telegram:9', /echo: .*and now/s);
});

test('background work: it keeps a session that only gets more, and goes with one that may have lost something', async (t) => {
  const r = rig(t);
  await r.say(SHOP, 'BGSTART');
  await r.heard(SHOP, /started/);
  const b = r.brain(SHOP)!;
  const kept = await take(r, (x) => { x.profiles.shop.capabilities = ['more']; });
  assert.equal(/Each of these takes the new settings/.test(kept), process.platform === 'linux', 'only there a running command holds the files');
  assert.match(kept, /Background work is running, so the session keeps the old settings until it ends; nothing was taken away there: shop\.( Each of these takes the new settings once nothing of it runs \(a turn, a job, a command\), or at its next start: shop\.)?$/, 'background work is busy too on Linux (ADR 0028)');
  await r.o.reapIdle();
  assert.equal(b.alive, true);
  assert.match(await take(r, (x) => { x.profiles.shop.capabilities = []; }), /Background work was ended, because it ran with the old settings: shop\.$/, 'compiled as its session ended, in the settle wait: not named as waiting (review L5)');
  assert.equal(b.alive, false);
  await r.heard(SHOP, /the background work it had running was ended/);
});

test('soft: once the background work is over the session goes by itself', async (t) => {
  const r = rig(t);
  await r.say(SHOP, 'BGSTART');
  await r.heard(SHOP, /started/);
  const b = r.brain(SHOP)!;
  await take(r, (x) => { x.profiles.shop.capabilities = ['more']; });
  await r.say(SHOP, 'BGDONE');
  await r.heard(SHOP, /done/);
  await until(() => !b.alive, 'the old session to end', 9000); // the CLI may wake on that end: it gets a moment
});

test('a /resend and a request that wait in a removed chat go with it', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.desk.shell = true; });
  r.people['-100'] = [OWNER];
  await r.say(SHOP, '/reload');
  const id = await r.listed(SHOP);
  await take(r, (x) => { x.routes.splice(1, 1); });
  r.edit((x) => { x.routes.splice(1, 0, { platform: 'telegram', chat: '-100', profile: 'shop', owners: [OWNER], mention: 'any' }); });
  await r.say(HOME, '/reload');
  await r.say(HOME, `yes ${await r.listed(HOME, 2)}`);
  await until(() => r.cfg.routes.length === 3, 'the route');
  const from = r.to(SHOP).length;
  await r.say(SHOP, `yes ${id}`);
  await r.heard(SHOP, /echo/, from); // a message like any other: nothing waits under that id
});

test('what waits is held to the new table when its turn starts: another profile\'s task, and an owner\'s command from one who is none now', async (t) => {
  const r = rig(t, (x) => { x.profiles.shop.accept_from = ['home']; x.routes[1].owners = [OWNER, GUEST]; }), go = gate(t, r.dir);
  void r.say(SHOP, 'QUIETWORK');
  await running(r, SHOP);
  const task = r.o.injectTurn(SHOP, 'task from home', true, HOME);
  void r.say(SHOP, '/compact', GUEST);
  await pause(50);
  await take(r, (x) => { x.profiles.shop.accept_from = []; x.routes[1].owners = [OWNER]; x.routes[1].allow_from = [GUEST]; });
  go();
  await task;
  // As text, in the envelope that names who wrote it: the CLI runs no command of a member's.
  await r.heard(SHOP, /echo: \[telegram group.*\/compact/s);
  assert.ok(!r.to(SHOP).some((x) => /task from home/.test(x)), r.to(SHOP).join('\n'));
});

test('a session with rights taken away that does not end: the owner hears after ten minutes and then each hour, with the way to end it; it is never cut', async (t) => {
  let now = Date.now();
  const r = rig(t, () => {}, { now: () => now }), go = gate(t, r.dir), min = 60_000;
  void r.say(SHOP, 'QUIETWORK');
  void r.say(DESK, 'QUIETWORK');
  await running(r, SHOP); await running(r, DESK);
  const b = r.brain(SHOP)!, gone = r.brain(DESK)!, from = r.to(HOME).length;
  await take(r, (x) => { x.profiles.shop.permission_mode = 'plan'; x.routes.splice(2, 1); delete x.profiles.desk; });
  const told = () => r.to(HOME).slice(from).filter((x) => /⏳/.test(x));
  const later = async (ms: number) => { now += ms; await r.o.reapIdle(); await pause(60); };
  await later(9 * min);
  assert.equal(told().length, 0);
  await later(2 * min);
  assert.equal(told().length, 2);
  assert.match(told().find((x) => x.includes(SHOP))!, /session of shop in telegram:-100 .* for 11 minutes .*send \/stop in that chat/);
  assert.match(told().find((x) => x.includes(DESK))!, /Nobody is heard in that chat any more; \/restart ends it/);
  await later(30 * min);
  assert.equal(told().length, 2);
  await later(31 * min);
  assert.equal(told().length, 4);
  assert.equal(b.alive, true);
  go();
  await until(() => !b.alive && !gone.alive, 'the end of both turns');
  await later(90 * min);
  assert.equal(told().length, 4);
});

test('print mode: a turn the CLI runs by itself is a turn, and is not cut', async (t) => {
  const r = rig(t);
  await r.say(SHOP, 'one');
  await r.heard(SHOP, /echo/);
  const b = r.brain(SHOP)! as any, row = (x: object) => { b.noteSelfTurn(x); };
  assert.equal(b.busyAlone(), false);
  row({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'text', text: 'a subagent at work' }] } });
  assert.equal(b.busyAlone(), false, 'background work is no turn');
  row({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'the build is done' }] } });
  assert.equal(b.busyAlone(), true);
  assert.match(await take(r, (x) => { x.profiles.shop.permission_mode = 'plan'; }), /until the running turn ends: shop/);
  assert.equal(b.alive, true);
  row({ type: 'result' });
  assert.equal(b.busyAlone(), false);
  await r.o.reapIdle();
  assert.equal(b.alive, false);
});

test('print mode: the CLI gets a moment after a background task ends, since it may wake on it; a typed turn is not its own', async (t) => {
  const r = rig(t);
  await r.say(SHOP, 'BGSTART');
  await r.heard(SHOP, /started/);
  const b = r.brain(SHOP)! as any;
  assert.equal(b.busyAlone(), false);
  await r.say(SHOP, 'BGDONE');
  await r.heard(SHOP, /done/);
  assert.equal(b.busyAlone(), true);
  b.taskEndAt -= 5000;
  assert.equal(b.busyAlone(), false);
});

test('a session that has not answered in time is named as still on the old settings, and a fault in one chat leaves no other on them', async (t) => {
  const r = rig(t, () => {}, { reloadSettleMs: 30 });
  await r.say(SHOP, 'one'); await r.say(DESK, 'one');
  await r.heard(SHOP, /echo/); await r.heard(DESK, /echo/);
  const shop = r.brain(SHOP)! as any, desk = r.brain(DESK)!, stop = shop.stop.bind(shop);
  shop.stop = async () => { await pause(300); await stop(); };
  const o = r.o as any, crossed = o.map.crossedNow.bind(o.map);
  o.map.crossedNow = (k: string) => { if (k === HOME) throw new Error('made up'); return crossed(k); };
  await r.say(HOME, 'one'); await r.heard(HOME, /echo/);
  const said = await take(r, (x) => { for (const p of ['home', 'shop', 'desk']) x.profiles[p].permission_mode = 'plan'; });
  assert.match(said, /until the running turn ends: home, shop/);
  await until(() => !desk.alive && !shop.alive, 'both to end');
});

test('a chat moved by a restart gets a new token too, a damaged counter file voids every one, and a chat that stays keeps its own', async (t) => {
  const r = rig(t), logs: string[] = [];
  await r.o.shutdown();
  const start = (profile: string) => { r.cfg.routes[1]!.profile = profile; const o = new Orchestrator(r.cfg, {}, { stateDir: r.state, sessionToken: () => '' }); t.after(() => o.shutdown()); return o; };
  assert.equal(start('shop').tokenEpoch(SHOP), 0);
  const o = start('desk');
  assert.deepEqual([o.tokenEpoch(SHOP), o.tokenEpoch(DESK)], [1, 0]);
  assert.equal(start('desk').tokenEpoch(SHOP), 1);
  writeFileSync(join(r.state, 'kept', 'chat-epochs.json'), '{');
  const after = new ChatEpochs(r.state, (l) => logs.push(l));
  assert.ok(after.of(SHOP) > 1 && after.of(DESK) > 0);
  assert.equal(new ChatEpochs(r.state, () => {}).of(DESK), after.of(DESK));
});

test('files in the way of a change that takes rights do not stop it: the table is live, and the profile does not start until it is compiled', async (t) => {
  const r = rig(t, (x) => { x.capabilities.tool = { kind: 'mcp', command: 'tool' }; });
  await r.say(SHOP, 'one');
  await r.heard(SHOP, /echo/);
  const b = r.brain(SHOP)!;
  // The agent's own hand-written server under the capability's name: a conflict for every compile.
  writeFileSync(join(r.dir, 'p-shop', '.mcp.json'), JSON.stringify({ mcpServers: { tool: { command: 'mine' } } }));
  const said = await take(r, (x) => { x.profiles.shop.deny = ['tool']; x.profiles.shop.permission_mode = 'plan'; });
  assert.match(said, /do not start until they are compiled on the host \(angelia compile <name> --write\): shop\./);
  assert.equal(b.alive, false);
  assert.equal(r.cfg.profiles.shop.permission_mode, 'plan');
  const from = r.to(SHOP).length;
  await r.say(SHOP, 'two');
  await r.heard(SHOP, /agent was not started/, from);
  // Out of the way, any reload that reaches the profile compiles it.
  writeFileSync(join(r.dir, 'p-shop', '.mcp.json'), '{}');
  await take(r, (x) => { x.profiles.shop.add_dirs = ['/tmp']; });
  await r.say(SHOP, 'three');
  await r.heard(SHOP, /echo: .*three/s, from);
});

/** The agent's own hand-written server under a capability's name: a conflict for every compile of the profile. */
const inTheWay = (r: R, p: string) => writeFileSync(join(r.dir, p, '.mcp.json'), JSON.stringify({ mcpServers: { tool: { command: 'mine' } } }));
const tool = (x: any) => { x.capabilities.tool = { kind: 'mcp', command: 'tool' }; x.profiles.shop.shell = true; x.profiles.shop.capabilities = []; };

test('files in the way do not hold up /sh, an owner, a chat that moves or a grant beside them; a profile whose files still fit goes on', async (t) => {
  const { symlinkSync } = await import('node:fs');
  const r = rig(t, (x) => { tool(x); x.routes[1].owners = [OWNER, GUEST]; });
  // A link where the instruction file was: compile writes through none.
  writeFileSync(join(r.dir, 'p-shop', 'real.md'), 'mine');
  symlinkSync('real.md', join(r.dir, 'p-shop', 'CLAUDE.md'));
  await r.say(SHOP, 'one');
  await r.heard(SHOP, /echo/);
  const b = r.brain(SHOP)!;
  assert.doesNotMatch(await r.take((x) => { x.profiles.shop.shell = false; }), /do not start/);
  await r.say(SHOP, '/sh id');
  await r.heard(SHOP, /Shell is off/);
  assert.doesNotMatch(await r.take((x) => { x.routes[1].owners = [OWNER]; }), /do not start/);
  const from = r.to(SHOP).length;
  await r.say(SHOP, '/stop', GUEST);
  await r.heard(SHOP, /Only an owner/, from);
  assert.ok(r.brain(SHOP) === b && b.alive, 'nothing the CLI holds changed');
  // Beside a removal, a grant whose files cannot be written holds up nothing either: that profile is closed.
  assert.match(await r.take((x) => { x.profiles.shop.capabilities = ['more']; x.profiles.desk.permissions = 'refuse'; }), /do not start.*: shop\./);
  await r.take((x) => { x.routes[1].profile = 'desk'; });
  assert.equal(r.o.tokenEpoch(SHOP), 1);
  await r.say(SHOP, 'two');
  await r.heard(SHOP, /echo: .*two/s);
  assert.equal(r.brain(SHOP)!.profile.cwd, join(r.dir, 'p-desk'));
  await r.take((x) => { x.routes.splice(1, 1); });
  assert.equal(r.cfg.routes.length, 2);
});

test('files in the way of a table that only gives take nothing, whatever lists it grows', async (t) => {
  const r = rig(t, tool);
  inTheWay(r, 'p-shop');
  r.edit((x) => { x.profiles.shop.capabilities = ['tool']; x.routes[1].allow_from = [GUEST, '8']; x.profiles.desk.shell = true; });
  await r.say(HOME, '/reload');
  await r.say(HOME, `yes ${await r.listed(HOME)}`);
  await r.heard(HOME, /Nothing changed: the files of profile shop/);
  assert.deepEqual([r.cfg.routes[1]!.allow_from, r.cfg.profiles.desk!.shell], [[GUEST], false]);
});

test('a counter file that is gone, or an older copy of it, brings no token back; a version before it keeps every one', async (t) => {
  const { rmSync } = await import('node:fs');
  const r = rig(t), file = join(r.state, 'kept', 'chat-epochs.json');
  const old = readFileSync(file, 'utf8');
  await r.take((x) => { x.routes[1].profile = 'desk'; });
  assert.equal(new ChatEpochs(r.state, () => {}).of(SHOP), 1);
  writeFileSync(file, old);
  const back = new ChatEpochs(r.state, () => {});
  assert.ok(back.of(SHOP) > 1 && back.of(DESK) > 0);
  rmSync(file);
  const gone = new ChatEpochs(r.state, () => {});
  assert.ok(gone.of(SHOP) > 1 && gone.of(SHOP) !== back.of(SHOP));
  assert.equal(new ChatEpochs(r.state, () => {}).of(SHOP), gone.of(SHOP), 'once');
  rmSync(file); rmSync(join(r.state, 'compiled', 'table', 'chat-epochs.mark'));
  assert.equal(new ChatEpochs(r.state, () => {}).of(SHOP), 0, 'no file and no mark: an update');
});

test('a chat with a new route and no session yet is known, so a move by a restart changes its token', async (t) => {
  const r = rig(t);
  await r.take((x) => { x.routes.push({ platform: 'telegram', chat: '9', profile: 'shop' }); });
  await r.o.shutdown();
  r.cfg.routes[3]!.profile = 'desk';
  const o = new Orchestrator(r.cfg, {}, { stateDir: r.state, sessionToken: () => '' });
  t.after(() => o.shutdown());
  assert.equal(o.tokenEpoch('telegram:9'), 1);
});

test('what was posted in a chat for the old profile is not given to the new one\'s agent, after /reload or a restart', async (t) => {
  const r = rig(t);
  await r.o.notify(SHOP, 'numbers for shop only', undefined, { source: 'script' });
  await r.take((x) => { x.routes[1].profile = 'desk'; });
  await r.say(SHOP, 'hello');
  assert.doesNotMatch(await r.heard(SHOP, /echo: .*hello/s), /numbers for shop only/);
  await r.o.notify(SHOP, 'numbers for desk only', undefined, { source: 'script' });
  await r.o.shutdown();
  assert.match(readKeptNotes(r), /numbers for desk only/);
  r.cfg.routes[1]!.profile = 'shop';
  const o = new Orchestrator(r.cfg, {}, { stateDir: r.state, sessionToken: () => '' });
  t.after(() => o.shutdown());
  assert.doesNotMatch(readKeptNotes(r), /numbers for/);
});
const readKeptNotes = (r: R) => readFileSync(join(r.state, 'posted-lines.json'), 'utf8');

test('a line to the owner about another profile\'s chat is not given to the agent of the chat it goes to', async (t) => {
  const r = rig(t);
  await (r.o as any).tellOwner(() => 'about telegram:-100 of shop');
  await r.heard(HOME, /about telegram/);
  await r.say(HOME, 'hello');
  assert.doesNotMatch(await r.heard(HOME, /echo: .*hello/s), /about telegram/);
});
