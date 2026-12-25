import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { apiDeps } from '../src/daemon/api/deps.js';
import { API_SOCKET, ApiServer, claimSocket, sessionToken } from '../src/daemon/api/server.js';
import { DESK, GUEST, HOME, OWNER, pause, rig, SHOP, until } from './reload-rig.js';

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
  const r = rig(t), go = gate(t, r.dir), owner = 'the-owner-token';
  const api = new ApiServer(apiDeps(r.o, r.cfg, () => ({}), r.state), owner), socket = join(r.dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(() => api.close());
  const send = () => new Promise<number>((done, fail) => {
    const q = request({ socketPath: socket, path: '/send', method: 'POST', headers: { authorization: `Bearer ${sessionToken(owner, SHOP)}` } }, (res) => { res.resume(); done(res.statusCode ?? 0); });
    q.on('error', fail).end(JSON.stringify({ key: SHOP, text: 'from the agent' }));
  });
  void r.say(SHOP, 'QUIETWORK');
  await running(r, SHOP);
  void r.say(SHOP, 'for whoever serves this chat');
  await pause(50);
  assert.equal(await send(), 200);
  await take(r, (x) => { x.routes[1].profile = 'desk'; });
  assert.equal(await send(), 403, 'the old agent would act as the new profile');
  go();
  await r.heard(SHOP, /echo: .*for whoever/s);
  assert.equal(r.brain(SHOP)!.profile.cwd, join(r.dir, 'p-desk'));
  assert.equal(await send(), 200, 'the new session\'s token is the chat\'s again');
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
  assert.match(await take(r, (x) => { x.profiles.shop.capabilities = ['more']; }), /Background work is running, so the session keeps the old settings until it ends; nothing was taken away there: shop\.$/);
  await r.o.reapIdle();
  assert.equal(b.alive, true);
  assert.match(await take(r, (x) => { x.profiles.shop.capabilities = []; }), /Background work was ended, because it ran with the old settings: shop\.$/);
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
  await until(() => !b.alive, 'the old session to end');
});

test('a /resend and a request that wait in a removed chat go with it', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.desk.shell = true; });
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
