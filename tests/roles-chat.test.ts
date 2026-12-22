import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { WhatsAppAdapter } from '../src/adapters/whatsapp/adapter.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { NOT_OWNER_LINE } from '../src/core/deliver/text.js';
import { loadConfig } from '../src/instance/config/load.js';
import { makeCustomer } from '../src/instance/set-role.js';
import { writeAccepted } from '../src/instance/accepted.js';
import { launchCheck, planProfile } from '../src/capabilities/compile.js';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');
const GROUP = '120363000000000001@g.us', OWNER = '22222222222222', GUEST = '33333333333333';
type T = Record<string, any>;

/** The real WhatsApp adapter with only the socket faked. */
class FakeSocket {
  ev = new EventEmitter();
  user = { id: '15550000000:12@s.whatsapp.net', lid: '11111111111111:3@lid' };
  sent: string[] = [];
  async sendMessage(jid: string, content: T) { this.sent.push(String(content.text ?? '')); return { key: { remoteJid: jid, fromMe: true, id: `S${this.sent.length}` }, message: {} }; }
  async groupMetadata(jid: string) { return { id: jid, subject: 'Shop', participants: [] }; }
  async sendPresenceUpdate() {}
  async end() {}
}

async function rig(t: TestContext, profile: T = {}, extra: T = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-role-')), table = join(dir, 'routing.yaml'), state = join(dir, 'st'), home = join(dir, 'home');
  mkdirSync(join(dir, 'profiles', 'shop'), { recursive: true }); mkdirSync(home);
  writeFileSync(table, `# kept\n${stringify({
    whatsapp: {}, owners: [`whatsapp:${OWNER}`], defaults: { max_out_per_min: 1000 },
    profiles: { shop: { role: 'owner', ...profile } }, routes: [{ platform: 'whatsapp', chat: GROUP, profile: 'shop' }], ...extra,
  })}`);
  const cfg = loadConfig(table);
  writeAccepted(cfg, state);
  planProfile(cfg, 'shop', { stateDir: state, home }).apply();
  let sock!: FakeSocket, o: Orchestrator;
  const a = new WhatsAppAdapter({ authDir: join(dir, 'auth'), pairing: 'qr', inboxFor: () => undefined, onInbound: (i) => o.handle(i), log: () => {}, say: () => {}, makeSocket: (() => (sock = new FakeSocket())) as never });
  Object.assign(a as unknown as T, { version: Promise.resolve(undefined) });
  const change = (profileName: string, route: T, check?: boolean) => makeCustomer({ table, cfg, profile: profileName, route: route as never, instance: state, home, check });
  o = new Orchestrator(cfg, { whatsapp: a }, { stateDir: state, bins: { 'claude-code': FAKE }, makeCustomer: change });
  t.after(async () => { await o.shutdown(); await a.stop(); });
  await a.start();
  sock.ev.emit('connection.update', { connection: 'open' });
  let n = 0;
  const say = (who: string, body: string, tag: boolean | 'reply' = false) => sock.ev.emit('messages.upsert', { type: 'notify', messages: [{
    key: { remoteJid: GROUP, fromMe: false, id: `M${++n}`, participant: `${who}:4@lid` }, pushName: 'Pat',
    message: tag === 'reply' ? { extendedTextMessage: { text: body, contextInfo: { stanzaId: 'S1', participant: '11111111111111@lid', quotedMessage: { conversation: 'ours' } } } } : tag ? { extendedTextMessage: { text: `@11111111111111 ${body}`, contextInfo: { mentionedJid: ['11111111111111@lid'] } } } : { conversation: body },
  }] });
  const heard = async (re: RegExp, from = 0) => {
    const end = Date.now() + 8000;
    for (;;) { const hit = sock.sent.slice(from).find((x) => re.test(x)); if (hit) return hit; if (Date.now() > end) throw new Error(`not heard ${re}: ${sock.sent.join(' | ')}`); await new Promise((r) => setTimeout(r, 10)); }
  };
  const session = () => (o as unknown as { map: { getActive(k: string): { id: string } | undefined } }).map.getActive(`whatsapp:${GROUP}`)?.id;
  return { dir, table, state, home, cfg, sent: () => sock.sent, say, heard, session, change };
}
const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms));

test('/role customer, through the real WhatsApp adapter: before it only the owner is heard; after it everyone who tags, in a new session', async (t) => {
  const r = await rig(t, { model: 'fake', add_dirs: ['/tmp'], permission_mode: 'bypassPermissions' });
  r.say(GUEST, 'hello from a guest', true);
  r.say(GUEST, '/role customer', 'reply');
  await pause();
  assert.deepEqual(r.sent(), [], 'a guest is not heard at all, the command included');
  r.say(OWNER, 'setup secret');
  await r.heard(/setup secret/);
  const old = r.session();
  r.say(OWNER, '/role');
  await r.heard(/role owner.*\/role customer/);
  r.say(OWNER, '/role customer');
  const said = await r.heard(/is a customer profile now/);
  assert.match(said, /Taken off the profile: add_dirs, permission_mode/);
  assert.notEqual(r.session(), old, 'a new session');
  const p = r.cfg.profiles.shop;
  assert.deepEqual([p.role, p.permission_mode, p.shell, p.sandbox, p.add_dirs, p.model], ['customer', 'acceptEdits', false, true, [], 'fake']);
  assert.match(readFileSync(r.table, 'utf8'), /^# kept\n/);
  assert.deepEqual(launchCheck(r.cfg, 'shop', r.state, r.home), []);
  const from = r.sent().length;
  r.say(GUEST, 'not tagged');
  await pause();
  assert.equal(r.sent().length, from, 'untagged group talk is left alone');
  r.say(GUEST, 'what are your prices', true);
  await r.heard(/what are your prices/, from);
  assert.ok(!r.sent().slice(from).some((x) => x.includes('setup secret')), 'no brief of the setup conversation');
  r.say(GUEST, '/new', 'reply'); // a reply to the bot: a mention, and the text is the bare command
  await r.heard(new RegExp(NOT_OWNER_LINE.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), from);
});

test('/role customer ends a running turn first, and a guest\'s message sent meanwhile is not answered in the old session', async (t) => {
  const r = await rig(t);
  r.say(OWNER, 'HANG');
  await pause(300);
  r.say(OWNER, '/role customer');
  await r.heard(/is a customer profile now/);
  const from = r.sent().length;
  r.say(GUEST, 'open today', true);
  await r.heard(/open today/, from);
});

test('/role sets nothing but customer', async (t) => {
  const r = await rig(t);
  for (const v of ['admin', 'owner']) r.say(OWNER, `/role ${v}`);
  await r.heard(/Only \/role customer/);
  assert.equal(r.cfg.profiles.shop.role, 'owner');
});

test('refusals say why and change nothing: two chats, admin, no role, another CLI, own local grants, a table not accepted', async (t) => {
  const two = { routes: [{ platform: 'whatsapp', chat: GROUP, profile: 'shop' }, { platform: 'whatsapp', chat: '15550000003', profile: 'shop' }] };
  const cases: [T, T, RegExp][] = [[{}, two, /serves 2 chats/], [{ role: 'admin' }, {}, /never opened to others/], [{ role: undefined }, {}, /no role/], [{ backend: 'codex' }, {}, /Claude Code only/]];
  for (const [p, extra, why] of cases) {
    const r = await rig(t, p, extra), before = readFileSync(r.table, 'utf8');
    assert.throws(() => r.change('shop', { platform: 'whatsapp', chat: GROUP }), why);
    assert.equal(readFileSync(r.table, 'utf8'), before);
  }
  const r = await rig(t);
  const local = join(r.dir, 'profiles', 'shop', '.claude', 'settings.local.json');
  writeFileSync(local, '{"permissions":{"allow":["Bash"]}}');
  r.say(OWNER, '/role customer');
  await r.heard(/Nothing changed: .*settings\.local\.json grants rights/);
  writeFileSync(local, '{}');
  writeFileSync(r.table, readFileSync(r.table, 'utf8').replace('role: owner', 'role: owner\n    chrome: true'));
  assert.throws(() => r.change('shop', { platform: 'whatsapp', chat: GROUP }), /not accepted/);
});

test('a failure after the write puts the table and the compiled rules back', async (t) => {
  const r = await rig(t), before = readFileSync(r.table, 'utf8');
  const settings = join(r.dir, 'profiles', 'shop', '.claude', 'settings.json'), deny = JSON.parse(readFileSync(settings, 'utf8')).permissions.deny;
  mkdirSync(join(r.state, 'compiled', 'table', 'accepted.json.tmp')); // the accepted copy cannot be written
  assert.throws(() => r.change('shop', { platform: 'whatsapp', chat: GROUP }));
  assert.equal(readFileSync(r.table, 'utf8'), before);
  assert.deepEqual(new Set(JSON.parse(readFileSync(settings, 'utf8')).permissions.deny), new Set(deny));
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).sandbox?.failIfUnavailable, undefined);
  assert.equal(r.cfg.profiles.shop.role, 'owner');
});

test('a profile written as a YAML alias, or one others are aliases of, is refused: its rights and folder are not in plain sight', async (t) => {
  const r = await rig(t);
  const text = readFileSync(r.table, 'utf8').replace(/profiles:\n {2}shop:\n {4}role: owner/, `profiles:\n  other: &full\n    role: owner\n    cwd: ${join(r.dir, 'profiles', 'shop')}\n    add_dirs: [/tmp]\n  shop: *full`);
  assert.match(text, /\*full/);
  writeFileSync(r.table, text);
  writeAccepted(loadConfig(r.table), r.state);
  assert.throws(() => r.change('shop', { platform: 'whatsapp', chat: GROUP }), /not a plain map/);
  const anchor = text.replace('other: &full', 'shop: &full').replace('shop: *full', 'other: *full');
  writeFileSync(r.table, anchor);
  writeAccepted(loadConfig(r.table), r.state);
  assert.throws(() => r.change('shop', { platform: 'whatsapp', chat: GROUP }), /changed while it was written|not a plain map/);
  assert.equal(readFileSync(r.table, 'utf8'), anchor);
});

test('in a customer\'s own DM the person is no owner: no commands, and the hourly limit counts', async (t) => {
  const dm = '33333333333333@lid';
  const r = await rig(t, { role: 'customer', max_in_per_hour: 2 }, { routes: [{ platform: 'whatsapp', chat: dm, profile: 'shop' }] });
  assert.equal(r.cfg.routes[0].dm_owner, false);
  const { isOwner, mayTalk } = await import('../src/core/router/gate.js');
  const route = r.cfg.routes[0];
  assert.ok(mayTalk({ sender: GUEST, isGroup: false }, route) && !isOwner({ sender: GUEST, isGroup: false }, route));
  assert.ok(isOwner({ sender: OWNER, isGroup: false }, route));
  assert.ok(isOwner({ sender: 'x', isGroup: false }, { owners: [] }), 'any other DM as before');
});

test('a refusal is known before anything is cut: the running turn goes on (R-L1)', async (t) => {
  const r = await rig(t, { role: 'admin' });
  r.say(OWNER, 'SLOW the answer');
  await pause(100);
  r.say(OWNER, '/role customer');
  await r.heard(/Nothing changed: .*never opened to others/);
  await r.heard(/slow answer/);
});

test('grants in settings.json, and jobs with tools, stop /role customer; plain jobs and notes are named (R-M1, R-M5)', async (t) => {
  const r = await rig(t), shop = join(r.dir, 'profiles', 'shop'), file = join(shop, '.claude', 'settings.json'), was = readFileSync(file, 'utf8');
  const go = () => r.change('shop', { platform: 'whatsapp', chat: GROUP });
  writeFileSync(file, JSON.stringify({ ...JSON.parse(was), hooks: {} }));
  assert.throws(go, /settings\.json grants rights of its own \(hooks\)/);
  writeFileSync(file, was);
  const jobs = join(shop, 'angelia-jobs.yaml');
  writeFileSync(jobs, 'jobs:\n  mail: { every: 1h, turn: look, session: new, tools: [WebSearch] }\n');
  assert.throws(go, /scheduled job mail may run a command or use tools/);
  writeFileSync(jobs, 'jobs:\n  hello: { every: 1h, turn: say hello }\n');
  mkdirSync(join(shop, 'memory')); writeFileSync(join(shop, 'memory', 'a.md'), 'x');
  r.say(OWNER, '/role customer');
  assert.match(await r.heard(/is a customer profile now/), /scheduled jobs go on: hello\. Its notes in memory\/ stay/);
});

/** A Telegram forum group on one route: each topic is a chat of its own. `change`: what /role customer runs around it. */
async function forum(t: TestContext, o2: { opts?: T; around?: (run: () => ReturnType<typeof makeCustomer>, check?: boolean) => ReturnType<typeof makeCustomer> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-topics-')), table = join(dir, 'routing.yaml'), state = join(dir, 'st'), home = join(dir, 'home');
  mkdirSync(join(dir, 'profiles', 'shop'), { recursive: true }); mkdirSync(home);
  writeFileSync(table, stringify({ telegram: { token_env: 'T' }, owners: ['telegram:7'], defaults: { max_out_per_min: 1000 }, profiles: { shop: { role: 'owner' } }, routes: [{ platform: 'telegram', chat: '-1001', profile: 'shop' }] }));
  const cfg = loadConfig(table);
  writeAccepted(cfg, state);
  planProfile(cfg, 'shop', { stateDir: state, home }).apply();
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, x: string) => { sent.push(x); } } as never }, {
    stateDir: state, bins: { 'claude-code': FAKE }, makeCustomer: (p, route, check) => { const run = () => makeCustomer({ table, cfg, profile: p, route, instance: state, home, check }); return o2.around ? o2.around(run, check) : run(); }, ...o2.opts,
  });
  t.after(() => o.shutdown());
  const say = (sender: string, thread: string, text: string) => o.handle({ platform: 'telegram', chat: '-1001', thread, sender, senderName: 'P', text, isGroup: true, mentioned: true, media: [], id: `${Math.random()}` } as never);
  const heard = async (re: RegExp) => { for (const end = Date.now() + 8000; ;) { if (sent.some((x) => re.test(x))) return; if (Date.now() > end) throw new Error(`not heard ${re}: ${sent.join(' | ')}`); await pause(10); } };
  const { map, brains, recent } = o as unknown as { map: { getActive(k: string): { id: string; customer?: true } | undefined; list(k: string): unknown[] }; brains: Map<string, { alive: boolean; profile: T; session: { id: string } }>; recent: { of(k: string): unknown[] } };
  return { o, cfg, state, table, home, sent, say, heard, map, brains, recent };
}

test('/role customer in one topic ends the agents and sessions of every topic of the chat (R-H1)', async (t) => {
  const { say, heard, map, brains } = await forum(t);
  await say('7', '1', 'first'); await heard(/first/);
  await say('7', '2', 'secret'); await heard(/secret/);
  const old = map.getActive('telegram:-1001:2')!.id, live = brains.get('telegram:-1001:2')!;
  assert.ok(live.alive);
  await say('7', '1', '/role customer'); await heard(/is a customer profile now/);
  assert.equal(live.alive, false, 'the other topic\'s agent is gone');
  assert.notEqual(map.getActive('telegram:-1001:2')!.id, old);
  await say('9', '2', 'prices please'); await heard(/prices please/);
  assert.equal(brains.get('telegram:-1001:2')!.profile.role, 'customer');
  await say('7', '2', `/resume ${old.slice(0, 8)}`); await heard(/from before this chat was opened to customers/);
});

test('a topic whose agent was being prepared while the role changed starts in a new session (N-L1)', async (t) => {
  let hold: (() => void) | undefined, waiting = false;
  const f = await forum(t);
  await f.say('7', '1', 'first'); await f.heard(/first/);
  const pool = (f.o as unknown as { pool: { h: T } }).pool, key = 'telegram:-1001:2';
  pool.h.prepareBrain = async (k: string) => { if (k === key && !waiting) { waiting = true; await new Promise<void>((r) => { hold = r; }); } return { customPatches: [], launchPatches: [] }; };
  const turn = f.say('7', '2', 'late one');
  while (!waiting) await pause(5);
  const old = f.map.getActive(key)!.id;
  await f.say('7', '1', '/role customer'); await f.heard(/is a customer profile now/);
  hold!();
  await turn; await f.heard(/late one/);
  assert.notEqual(f.brains.get(key)!.session.id, old);
  assert.equal(f.map.getActive(key)!.customer, true);
  assert.equal(f.brains.get(key)!.profile.role, 'customer');
});

test('someone who writes in another topic right after the change keeps their turn (N-L4), and nothing of the owner\'s talk is kept (N-L3)', async (t) => {
  const f = await forum(t), key = 'telegram:-1001:2';
  await f.say('7', '1', 'first'); await f.heard(/first/);
  await f.say('7', '2', 'secret'); await f.heard(/secret/);
  assert.ok(f.recent.of(key).length);
  const orch = f.o as unknown as { startSession(k: string, r: string): Promise<unknown> }, start = orch.startSession.bind(f.o);
  let guest: unknown;
  orch.startSession = async (k, r) => { if (!guest) { guest = f.say('9', '2', 'SLOW guest'); await pause(300); } return start(k, r); };
  await f.say('7', '1', '/role customer'); await f.heard(/is a customer profile now/);
  await f.heard(/slow answer/);
  assert.equal(f.map.list(key).filter((x) => (x as T).customer).length, 1, 'one session, not one more that is empty');
  assert.ok(!JSON.stringify(f.recent.of(key)).includes('secret'));
});

test('a role changed by hand: the restart drops the messages kept of the owner\'s talk (N-L3)', async (t) => {
  const f = await forum(t), key = 'telegram:-1001:2';
  await f.say('7', '2', 'secret'); await f.heard(/secret/);
  await f.o.shutdown();
  writeFileSync(f.table, readFileSync(f.table, 'utf8').replace('role: owner', 'role: customer'));
  const next = new Orchestrator(loadConfig(f.table), {}, { stateDir: f.state, bins: { 'claude-code': FAKE } });
  t.after(() => next.shutdown());
  const n = next as unknown as typeof f;
  assert.deepEqual([n.recent.of(key), n.map.getActive(key)], [[], undefined]);
});

test('/role customer is refused while an agent file in the folder brings hooks (N-M1)', async (t) => {
  const r = await rig(t), agents = join(r.dir, 'profiles', 'shop', '.claude', 'agents');
  mkdirSync(agents); writeFileSync(join(agents, 'x.md'), '---\nname: x\nhooks: {}\n---\n');
  r.say(OWNER, '/role customer');
  await r.heard(/Nothing changed: files in the profile's folder have rights of their own: .*x\.md \(hooks\)/);
});
