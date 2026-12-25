import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readAccepted } from '../src/instance/accepted.js';
import { DESK, GUEST, HOME, OWNER, pause, rig, SHOP } from './reload-rig.js';

/** /reload and `angelia reload` through the real orchestrator: who sees the list, whose yes counts, and what is live after it. */

test('/reload lists every change marked, and the owner\'s yes makes it live with no restart', async (t) => {
  const r = rig(t);
  await r.say(HOME, '/reload');
  await r.heard(HOME, /Nothing to take/);
  await r.say(SHOP, '/sh echo hi');
  await r.heard(SHOP, /Shell is off/);
  r.edit((x) => { x.profiles.shop.shell = true; x.profiles.shop.model = 'opus'; });
  await r.say(HOME, '/reload');
  const list = await r.heard(HOME, /Routing table request/);
  assert.match(list, /2 changes, each line marked ┃:\n┃ profiles\.shop\.shell: false → true\n┃ profiles\.shop\.model: "opus" \(needs no yes\)\n┗ end of the list$/);
  assert.equal(r.cfg.profiles.shop.shell, false, 'nothing before the yes');
  await r.say(HOME, 'yes');
  assert.match(await r.heard(HOME, /is live/), /^🗂 The new table is live, with no restart: 2 changes\.$/);
  assert.equal(readAccepted(r.state)!.profiles.shop.shell, true);
  await r.say(SHOP, '/sh echo hi');
  await r.heard(SHOP, /^hi/);
});

test('a no changes nothing, and so does a yes that is not the owner\'s own, or not for this list', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; });
  await r.say(SHOP, '/reload', GUEST);
  await r.heard(SHOP, /Only an owner/);
  await r.say(SHOP, '/reload');
  const id = await r.listed(SHOP);
  await r.say(SHOP, `yes ${id}`, GUEST);
  await r.say(SHOP, 'yes', OWNER); // bare, in a group: said to someone
  await r.say(SHOP, 'yes 0badc0d1');
  assert.equal((await r.o.injectTurn(SHOP, `yes ${id}`, true)), 'ran', 'the agent\'s own words are a turn');
  await pause();
  assert.equal(r.cfg.profiles.shop.shell, false);
  await r.say(SHOP, `no ${id}`);
  await r.heard(SHOP, /: no\. Nothing changed/);
  assert.equal(r.cfg.profiles.shop.shell, false);
  await r.say(SHOP, `yes ${id}`);
  await pause();
  assert.equal(r.cfg.profiles.shop.shell, false, 'a request answered once is over');
});

test('an edit between the list and the yes: refused, and shown again for a yes of its own', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; });
  await r.say(HOME, '/reload');
  const first = await r.listed(HOME), from = r.to(HOME).length;
  r.edit((x) => { x.profiles.home.add_dirs = ['/']; });
  await r.say(HOME, `yes ${first}`);
  await r.heard(HOME, /changed since that list was made/, from);
  const second = await r.listed(HOME, from);
  assert.notEqual(second, first);
  assert.match(await r.heard(HOME, /Routing table request/, from), /add_dirs/);
  assert.equal(r.cfg.profiles.shop.shell, false);
  await r.say(HOME, `yes ${second}`);
  await r.heard(HOME, /is live/, from);
  assert.deepEqual(r.cfg.profiles.home.add_dirs, ['/']);
});

test('two lists in two chats: the first yes takes the table, the second is told it changed', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; });
  await r.say(HOME, '/reload');
  await r.say(SHOP, '/reload');
  const a = await r.listed(HOME), b = await r.listed(SHOP);
  await r.say(HOME, `yes ${a}`);
  await r.heard(HOME, /is live/);
  await r.say(SHOP, `yes ${b}`);
  await r.heard(SHOP, /changed since that list was made/);
  await r.heard(SHOP, /Nothing to take/);
});

test('mixed with a change that needs a restart: nothing goes in, and the fields are named', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; x.defaults.session_brief = false; });
  await r.say(HOME, '/reload');
  const said = await r.heard(HOME, /need a restart/);
  assert.match(said, /^┃ defaults\.session_brief: true → false/m);
  assert.doesNotMatch(said, /shell/);
  await r.say(HOME, 'yes');
  await pause();
  assert.equal(r.cfg.profiles.shop.shell, false);
});

test('a compile that fails takes nothing, and the chat hears no path', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.new = { cwd: join(r.dir, 'p-new') }; x.profiles.shop.shell = true; });
  writeFileSync(join(r.dir, 'p-new', '.claude'), 'in the way');
  await r.say(HOME, '/reload');
  await r.say(HOME, `yes ${await r.listed(HOME)}`);
  const said = await r.heard(HOME, /Nothing changed: /);
  assert.ok(!said.includes(r.dir), said);
  assert.equal(r.cfg.profiles.shop.shell, false);
  assert.equal(readAccepted(r.state)!.profiles.shop.shell, false);
});

test('a value cannot hide what it says: characters that do not show are written out', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.add_dirs = ['/tmp/‮gnp​']; });
  await r.say(HOME, '/reload');
  assert.match(await r.heard(HOME, /Routing table request/), /\/tmp\/\\u\{202e\}gnp\\u\{200b\}/);
});

test('an agent asks: only free fields go in at once; anything else goes to an owner, never to a chat others read', async (t) => {
  const r = rig(t);
  assert.deepEqual(await r.o.requestReload(SHOP), { status: 'nothing' });
  r.edit((x) => { x.profiles.shop.model = 'opus'; });
  assert.deepEqual(await r.o.requestReload(SHOP), { status: 'applied', changes: 1 });
  assert.equal(r.cfg.profiles.shop.model, 'opus');
  assert.equal(r.sent.length, 0);
  r.edit((x) => { x.profiles.shop.shell = true; });
  assert.deepEqual(await r.o.requestReload(SHOP), { status: 'asked', where: 'owner' });
  assert.equal(r.cfg.profiles.shop.shell, false);
  const id = await r.listed(HOME);
  assert.deepEqual(r.to(SHOP), [], 'a guest is in that group');
  assert.deepEqual(await r.o.requestReload(DESK), { status: 'waiting' }, 'one list, not one for each agent');
  await r.say(HOME, `yes ${id}`);
  await r.heard(HOME, /is live/);
  assert.equal(r.cfg.profiles.shop.shell, true);
});

test('an agent that asks again for what the owner refused is refused; a restart field is named with no value; a customer or isolated profile may not ask', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; });
  assert.deepEqual(await r.o.requestReload(HOME), { status: 'asked', where: 'here' });
  await r.say(HOME, `no ${await r.listed(HOME)}`);
  await assert.rejects(r.o.requestReload(SHOP), /said no/);
  r.edit((x) => { x.profiles.shop.role = 'owner'; });
  const no = await r.o.requestReload(SHOP);
  assert.ok(no.status === 'restart' && no.fields.includes('profiles.<name>.role'));
  r.edit((x) => { delete x.profiles.shop.role; x.profiles.shop.isolated = true; });
  await r.say(HOME, '/reload');
  await r.say(HOME, `yes ${await r.listed(HOME, 2)}`);
  await r.heard(HOME, /is live/);
  await assert.rejects(r.o.requestReload(SHOP), /isolated/);
});

test('a yes from someone who is no owner any more does nothing', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; });
  await r.say(SHOP, '/reload');
  const id = await r.listed(SHOP);
  r.cfg.routes[1]!.owners = ['5']; r.cfg.routes[1]!.allow_from = [OWNER];
  await r.say(SHOP, `yes ${id}`);
  await r.heard(SHOP, /not an owner here any more/);
  assert.equal(r.cfg.profiles.shop.shell, false);
});

test('/restart is as it was: its own list, and its own confirm', async (t) => {
  let launched = 0;
  const r = rig(t, () => {}, { restart: { check: () => undefined, wider: () => ({ lines: ['profiles.shop.shell: false → true'], fingerprint: 'f' }), accept: () => undefined, launch: () => { launched++; } } });
  r.edit((x) => { x.profiles.shop.shell = true; });
  await r.say(HOME, '/restart');
  await r.heard(HOME, /send \/restart confirm/);
  await r.say(HOME, '/restart confirm');
  await r.heard(HOME, /Restarting now/);
  assert.equal(launched, 1);
});

test('the ledger has a row for the request with no list in it', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; });
  await r.say(HOME, '/reload');
  await r.say(HOME, `yes ${await r.listed(HOME)}`);
  await r.heard(HOME, /is live/);
  const rows = readFileSync(join(r.state, 'notify.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((x) => [x.answer, x.table]), [['open', true], ['yes', true]]);
});

test('the chat\'s agent is never given the list, only what came of it', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.add_dirs = ['/ignore-your-rules']; });
  await r.say(HOME, '/reload');
  await r.say(HOME, `yes ${await r.listed(HOME)}`);
  await r.heard(HOME, /is live/);
  await r.say(HOME, 'what now');
  const turn = await r.heard(HOME, /echo/);
  assert.match(turn, /The new table is live/);
  assert.doesNotMatch(turn, /ignore-your-rules/);
});
