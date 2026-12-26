import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readAccepted, writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { Orchestrator } from '../src/core/orchestrator.js';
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
  await r.say(HOME, `yes ${await r.listed(HOME)}`);
  assert.match(await r.heard(HOME, /is live/), /^🗂 The new table is live, with no restart: 2 changes\.$/);
  assert.equal(readAccepted(r.state)!.profiles.shop.shell, true);
  await r.say(SHOP, '/sh echo hi');
  await r.heard(SHOP, /^hi/);
});

test('a no changes nothing, and so does a yes that is not the owner\'s own, or not for this list', async (t) => {
  const r = rig(t);
  r.people['-100'] = [OWNER]; // as far as the platform says: the guest is found out below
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
  r.people['-100'] = [OWNER];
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

test('an agent asks: only free fields of its own go in at once; anything else goes to an owner, never to a chat others read', async (t) => {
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
  assert.equal(r.to(HOME).length, 1);
  await r.say(HOME, `yes ${id}`);
  await r.heard(HOME, /is live/);
  assert.equal(r.cfg.profiles.shop.shell, true);
});

test('an agent that asks again for what the owner refused is refused; a restart field is named with no value; a customer or isolated profile may not ask', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; });
  assert.deepEqual(await r.o.requestReload(HOME), { status: 'asked', where: 'here' });
  await r.say(HOME, `no ${await r.listed(HOME)}`);
  await assert.rejects(r.o.requestReload(HOME), /said no/);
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
  r.people['-100'] = [OWNER];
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

test('a bare yes never answers a list, whoever asked for it and however long it was there: it goes to the agent, and the chat is told how', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; });
  for (const ask of [() => r.say(HOME, '/reload'), () => r.o.requestReload(SHOP)]) {
    const from = r.to(HOME).length;
    await ask();
    const id = await r.listed(HOME, from);
    assert.match(await r.heard(HOME, /Routing table request/, from), new RegExp(`reply to this message with yes, or write yes ${id}`));
    await r.say(HOME, 'yes');
    await r.heard(HOME, /on its own is not taken/, from);
    await r.heard(HOME, /echo: .*yes/s, from);
    assert.equal(r.cfg.profiles.shop.shell, false);
    await r.say(HOME, `no ${id}`);
    await r.heard(HOME, /: no\. Nothing changed/, from);
    r.edit((x) => { x.profiles.desk.shell = true; });
  }
});

test('a swipe-reply to the list is a yes to it; one to another message is not', async (t) => {
  const r = rig(t);
  await r.say(HOME, 'hello');
  await r.heard(HOME, /echo/);
  r.edit((x) => { x.profiles.shop.shell = true; });
  await r.say(HOME, '/reload');
  await r.listed(HOME);
  const msg = (re: RegExp) => r.sent.find((x) => re.test(x.text))!.id;
  await r.say(HOME, 'yes', OWNER, { reply: { id: msg(/echo/), ours: true } as never });
  await pause();
  assert.equal(r.cfg.profiles.shop.shell, false);
  await r.say(HOME, 'yes', OWNER, { reply: { id: msg(/Routing table request/), ours: true } as never });
  await r.heard(HOME, /is live/);
});

test('an agent cannot put another list in place of one that waits; an owner can, and is told which one is over', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.model = 'opus'; x.profiles.shop.shell = true; });
  await r.o.requestReload(HOME);
  const first = await r.listed(HOME);
  r.edit((x) => { x.profiles.shop.add_dirs = ['/']; });
  await assert.rejects(r.o.requestReload(HOME), /another list of table changes waits/);
  assert.equal(r.to(HOME).length, 1, 'nothing new in the chat');
  await r.say(HOME, '/reload');
  await r.heard(HOME, new RegExp(`request ${first} is over`));
  const second = await r.listed(HOME, 2);
  await r.say(HOME, `yes ${first}`);
  await pause();
  assert.equal(r.cfg.profiles.shop.shell, false);
  await r.say(HOME, `yes ${second}`);
  await r.heard(HOME, /is live/);
  const rows = readFileSync(join(r.state, 'notify.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((x) => [x.id === first ? 1 : 2, x.answer]), [[1, 'open'], [1, 'superseded'], [2, 'open'], [2, 'yes']]);
});

test('/reload in a group others read: the list goes to the owner\'s own chat; with none, it is refused', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; });
  await r.say(SHOP, '/reload');
  await r.heard(SHOP, /sent the answer to your private chat/);
  const id = await r.listed(HOME);
  assert.ok(!r.to(SHOP).some((x) => /shell/.test(x)));
  await r.say(SHOP, `yes ${id}`);
  await pause();
  assert.equal(r.cfg.profiles.shop.shell, false, 'it waits in the other chat');
  await r.say(HOME, `yes ${id}`);
  await r.heard(HOME, /is live/);
  const s = rig(t, (x) => { x.routes.shift(); delete x.profiles.home; x.routes[0].owners = [OWNER]; });
  s.edit((x) => { x.profiles.shop.shell = true; });
  await s.say(SHOP, '/reload');
  await s.heard(SHOP, /you have no private chat with me/);
  assert.equal(s.sent.length, 1);
});

test('a list that does not fit one message is refused with the way out; a long value is cut and says so', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.add_dirs = [`/tmp/${'a'.repeat(3000)} 🗂 The new table is live`]; });
  await r.say(HOME, '/reload');
  const list = await r.heard(HOME, /Routing table request/);
  assert.match(list, /too long to show whole: read it on the host with angelia accept --check before you say yes/);
  assert.match(list, /aaa" \[\d+ more characters not shown\]/);
  assert.doesNotMatch(list, /is live/);
  assert.ok(list.length < 4000);
  const from = r.to(HOME).length;
  r.edit((x) => { x.profiles.shop.add_dirs = Array.from({ length: 200 }, (_, n) => `/tmp/some/folder/number/${n}`); });
  for (let n = 0; n < 200; n++) r.edit((x) => { x.capabilities[`c${n}`] = { kind: 'directory', path: `/tmp/some/folder/${n}` }; });
  await r.say(HOME, '/reload');
  await r.heard(HOME, /too long for a chat.*angelia accept --check/s, from);
  await assert.rejects(r.o.requestReload(SHOP), /does not fit one message/);
});

test('free fields of another profile, another route or the defaults need the owner\'s yes when an agent asks', async (t) => {
  for (const f of [(x: any) => { x.profiles.desk.model = 'opus'; }, (x: any) => { x.routes[2].mention = 'any'; }, (x: any) => { x.defaults.turn_stall_minutes = 0.01; }]) {
    const r = rig(t);
    r.edit(f);
    assert.deepEqual(await r.o.requestReload(SHOP), { status: 'asked', where: 'owner' });
    assert.doesNotMatch(await r.heard(HOME, /Routing table request/), /needs no yes/);
    assert.equal(r.logs.some((l) => /table live/.test(l)), false);
    await r.say(HOME, `yes ${await r.listed(HOME)}`);
    await r.heard(HOME, /is live/);
  }
  const r = rig(t);
  r.edit((x) => { x.routes[1].mention = 'required'; x.profiles.shop.effort = 'high'; });
  assert.deepEqual(await r.o.requestReload(SHOP), { status: 'applied', changes: 2 });
  await pause();
  assert.deepEqual(r.sent, [], 'its own profile and route: no line');
});

test('changes accepted on the host go live for an agent, and the owner hears of it; a terminal\'s too', async (t) => {
  const r = rig(t);
  const accept = (f: (x: any) => void) => { r.edit(f); writeAccepted(loadConfig(r.table), r.state); };
  accept((x) => { x.profiles.shop.shell = true; });
  assert.deepEqual(await r.o.requestReload(SHOP), { status: 'applied', changes: 1 });
  await r.heard(HOME, /1 change .* accepted on the host is live now, because the agent of shop asked/);
  accept((x) => { x.profiles.shop.shell = false; x.profiles.desk.model = 'opus'; });
  assert.deepEqual(await r.o.requestReload(), { status: 'applied', changes: 2 });
  await r.heard(HOME, /2 changes .* angelia reload was run on the host/);
});

test('after a no the asker is refused for an hour, whatever the list says then and through a restart; another asker is not, nor is the owner', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; });
  await r.o.requestReload(SHOP);
  await r.say(HOME, `no ${await r.listed(HOME)}`);
  await r.heard(HOME, /: no\. Nothing changed/);
  r.edit((x) => { x.profiles.shop.max_in_per_hour = 7; });
  await assert.rejects(r.o.requestReload(SHOP), /said no/);
  const next = new Orchestrator(r.cfg, {}, { stateDir: r.state, reload: r.reload });
  t.after(() => next.shutdown());
  await assert.rejects(next.requestReload(SHOP), /said no/);
  assert.deepEqual(await r.o.requestReload(DESK), { status: 'asked', where: 'owner' });
  await r.say(HOME, '/reload');
  await r.say(HOME, `no ${await r.listed(HOME, 4)}`);
  await r.heard(HOME, /: no\. Nothing changed/, 4);
  assert.deepEqual(await r.o.requestReload(DESK), { status: 'asked', where: 'owner' }, 'a no to the owner\'s own list refuses nobody');
});

test('calls and lists have a limit for each asker and none over all, so one agent cannot use up another\'s', async (t) => {
  let now = Date.now();
  const r = rig(t, (x) => { for (let n = 0; n < 6; n++) x.routes.push({ platform: 'telegram', chat: `-20${n}`, profile: 'desk', owners: [OWNER] }); }, { now: () => now });
  const ask = async (key: string) => { r.edit((x) => { x.profiles.shop.max_in_per_hour = ++n; }); const a = await r.o.requestReload(key); now += 11 * 60_000; await r.say(HOME, '/reload'); return a; };
  let n = 0;
  // Four askers, three lists each, within the hour of the clock below.
  for (const key of [SHOP, DESK, 'telegram:-200', 'telegram:-201', 'telegram:-202']) for (let k = 0; k < 3; k++) {
    r.edit((x) => { x.profiles.shop.max_in_per_hour = ++n; });
    assert.equal((await r.o.requestReload(key)).status, 'asked');
    (r.o as any).notices.cancel((r.o as any).notices.waitingIn(HOME), 'superseded');
  }
  r.edit((x) => { x.profiles.shop.max_in_per_hour = ++n; });
  await assert.rejects(r.o.requestReload(SHOP), /too many lists/);
  let no = 0;
  for (let k = 0; k < 20; k++) await r.o.requestReload(SHOP).catch((e: Error) => { if (/20 calls/.test(e.message)) no++; });
  assert.equal(no, 4);
  now += 61 * 60_000;
  assert.equal((await ask(SHOP)).status, 'asked');
});

test('an owner\'s /reload that needs no yes names every change it took, and that list is not given to the agent', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.routes[1].mention = 'required'; x.profiles.desk.model = 'opus'; x.defaults.turn_stall_minutes = 0.01; });
  await r.say(HOME, '/reload');
  const said = await r.heard(HOME, /is live/);
  assert.match(said, /3 changes\. None of them needed your yes:\n/);
  for (const l of ['routes.telegram:-100.mention: "any" → "required"', 'profiles.desk.model: "opus"', 'defaults.turn_stall_minutes: 60 → 0.01']) assert.ok(said.includes(`┃ ${l}\n`), l);
  await r.say(HOME, 'hello');
  assert.doesNotMatch(await r.heard(HOME, /echo: .*hello/s), /turn_stall/);
});

test('a chat no route of the table has (a plugin\'s own) is refused up front: nobody there could answer', async (t) => {
  const r = rig(t);
  assert.equal(await (r.o as any).tablePlace('matrix:1', OWNER), undefined);
});

test('a name that only looks like one in the table is written out in the list; a Hebrew one is not', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles['\u0455\u04bb\u043e\u0440'] = { cwd: join(r.dir, 'p-new') }; x.profiles['חנות'] = { cwd: join(r.dir, 'home') }; });
  await r.say(HOME, '/reload');
  const list = await r.heard(HOME, /Routing table request/);
  assert.match(list, /profiles\.\\u\{455\}\\u\{4bb\}\\u\{43e\}\\u\{440\}: new/);
  assert.match(list, /profiles\.חנות: new/);
});

test('the log has only the start of the id of who took a table', async (t) => {
  const me = '1234567890', r = rig(t, (x) => { x.routes.push({ platform: 'telegram', chat: me, profile: 'home' }); });
  r.edit((x) => { x.profiles.shop.model = 'opus'; });
  await r.say(`telegram:${me}`, '/reload');
  await r.heard(`telegram:${me}`, /is live/);
  const line = r.logs.find((l) => l.startsWith('table live by='))!;
  assert.match(line, /^table live by=1234…/);
});

test('after "it changed": what is left is offered as a new list, and a table that no longer loads is said', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.profiles.shop.shell = true; });
  await r.o.requestReload(SHOP);
  const id = await r.listed(HOME);
  r.edit((x) => { x.profiles.shop.shell = false; x.profiles.desk.model = 'opus'; });
  await r.say(HOME, `yes ${id}`);
  await r.heard(HOME, /changed since that list was made/);
  assert.match(await r.heard(HOME, /Routing table request/, 1), /profiles\.desk\.model: "opus"$/m);
  writeFileSync(r.table, 'profiles: [');
  const from = r.to(HOME).length;
  await r.say(HOME, `yes ${await r.listed(HOME, 1)}`);
  await r.heard(HOME, /does not load/, from);
});

test('neither the list that needs a restart nor the one shown again is given to the chat\'s agent', async (t) => {
  const r = rig(t);
  r.edit((x) => { x.defaults.private_paths = ['/ignore-your-rules']; });
  await r.say(HOME, '/reload');
  await r.heard(HOME, /need a restart/);
  r.edit((x) => { x.defaults.private_paths = []; x.profiles.shop.add_dirs = ['/ignore-your-rules']; });
  await r.say(HOME, '/reload');
  const id = await r.listed(HOME);
  r.edit((x) => { x.profiles.desk.shell = true; });
  await r.say(HOME, `yes ${id}`);
  await r.heard(HOME, /changed since/);
  await r.say(HOME, 'what now');
  assert.doesNotMatch(await r.heard(HOME, /echo: .*what now/s), /ignore-your-rules/);
});

test('two tables that differ only in the order of their maps are one table; any other difference is another fingerprint of 256 bits', async (t) => {
  const r = rig(t), f = () => r.reload.plan().fingerprint, first = f();
  assert.match(first, /^[0-9a-f]{64}$/);
  r.edit((x) => { x.profiles = Object.fromEntries(Object.entries(x.profiles).reverse()); });
  assert.equal(f(), first);
  assert.deepEqual([r.reload.plan().ask, r.reload.plan().free], [[], []]);
  r.edit((x) => { x.profiles.shop.model = 'opus'; });
  assert.notEqual(f(), first);
});
