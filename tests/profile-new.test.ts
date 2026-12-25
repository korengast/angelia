import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WhatsAppAdapter } from '../src/adapters/whatsapp/adapter.js';
import { loadConfig } from '../src/instance/config/load.js';
import { newProfileWiring } from '../src/instance/onboard.js';
import { arm, connectWiring } from '../src/instance/connect.js';
import { writeAccepted } from '../src/instance/accepted.js';
import { Orchestrator, type OrchestratorOptions } from '../src/core/orchestrator.js';
import { NoticeError } from '../src/core/notices.js';
import type { OriginKind } from '../src/core/turn-origin.js';
import type { Inbound } from '../src/core/types.js';
import { asker } from './asker.js';

/**
 * `angelia profile new`: the request, its preview and yes, the WhatsApp group, the profile and its route,
 * the first turn, and every step that can fail. The real adapter runs on a fake socket: no network, no group.
 */
const OWNER = '15550000001', OWNER2 = '15550000002', GUEST = '15550000003', BOT = '15550000009';
const D = `whatsapp:${OWNER}@s.whatsapp.net`, G = 'whatsapp:ask@g.us', NEW = 'new1@g.us', NEWKEY = `whatsapp:${NEW}`;
type Group = { id: string; subject: string; creation: number; owner?: string; participants: { id: string }[] };
const serverError = (code: number, text: string) => Object.assign(new Error(text), { data: code, output: { statusCode: 500 } });
const timedOut = () => Object.assign(new Error('Invalid group metadata response: missing <group> node'), { output: { statusCode: 500 }, data: undefined });

class FakeSocket {
  ev = new EventEmitter();
  user = { id: `${BOT}:1@s.whatsapp.net`, lid: '999:1@lid' };
  posts: { chat: string; text: string }[] = [];
  creates: { subject: string; participants: string[] }[] = [];
  groups: Group[] = [];
  registered = new Set([OWNER, OWNER2]);
  /** What a create does: default, a group with the bot and those asked for. */
  onCreate?: (g: Group, s: FakeSocket) => Promise<void> | void;
  failList?: Error; failInvite?: Error; failSend?: (chat: string) => boolean;
  constructor(readonly config: unknown, groups: Group[] = []) { this.groups = groups; }
  async onWhatsApp(...jids: string[]) { return jids.map((jid) => ({ jid, exists: this.registered.has(jid.split('@')[0]) })); }
  async groupCreate(subject: string, participants: string[]) {
    this.creates.push({ subject, participants });
    const g: Group = { id: `new${this.groups.length + 1}@g.us`, subject, creation: Math.floor(Date.now() / 1000), owner: '999@lid', participants: [{ id: '999@lid' }, ...participants.map((id) => ({ id }))] };
    if (this.onCreate) await this.onCreate(g, this); else this.groups.push(g);
    return g;
  }
  async groupMetadata(jid: string) { const g = this.groups.find((x) => x.id === jid); if (!g) throw new Error('item-not-found'); return g; }
  async groupFetchAllParticipating() { if (this.failList) throw this.failList; return Object.fromEntries(this.groups.map((g) => [g.id, g])); }
  async groupInviteCode() { if (this.failInvite) throw this.failInvite; return 'INVITECODE'; }
  async sendMessage(chat: string, c: { text: string }) {
    if (this.failSend?.(chat)) throw new Error('send failed');
    this.posts.push({ chat, text: c.text });
    const key = { id: `m${this.posts.length}`, remoteJid: chat, fromMe: true };
    // The server's ack: a send that asks for one waits for it.
    setImmediate(() => this.ev.emit('messages.update', [{ key, update: { status: 2 } }]));
    return { key, message: {} };
  }
  async sendPresenceUpdate() {}
  async end() {}
  open() { this.ev.emit('connection.update', { connection: 'open' }); }
  close() { this.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { message: 'x', output: { statusCode: 428 } } } }); }
  say(chat: string, sender: string, text: string) {
    this.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: chat, id: `in${Math.random()}`, participant: `${sender}@s.whatsapp.net`, fromMe: false }, message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) }] });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(5); }
}
async function refused(p: Promise<unknown>, status: number, re: RegExp): Promise<void> {
  await assert.rejects(p, (e: unknown) => { assert.ok(e instanceof NoticeError, String(e)); assert.equal(e.status, status, e.message); assert.match(e.message, re); return true; });
}

interface Setup { dir?: string; groups?: Group[]; settings?: string; onboard?: boolean; owners?: string; cap?: number; unmatched?: string; whatsapp?: boolean; opts?: OrchestratorOptions; connected?: boolean; language?: string; lids?: Record<string, string>; before?: (o: Orchestrator) => void }

async function setup(t: { after(fn: () => unknown): void }, s: Setup = {}) {
  const dir = s.dir ?? mkdtempSync(join(tmpdir(), 'angelia-pnew-')), table = join(dir, 'routing.yaml'), instance = join(dir, 'instance');
  if (!s.dir) {
    for (const d of ['keeper', 'plain', 'instance', 'auth']) mkdirSync(join(dir, d), { recursive: true });
    for (const [phone, lid] of Object.entries(s.lids ?? {})) writeFileSync(join(dir, 'auth', `lid-mapping-${phone}.json`), JSON.stringify(lid));
    writeFileSync(table, `profiles:
  keeper: {cwd: ${join(dir, 'keeper')}, ${s.settings ?? 'new_profiles: {enabled: true}'}${s.language ? `, language: ${s.language}` : ''}}
  plain: {cwd: ${join(dir, 'plain')}}
routes:
  - {platform: whatsapp, chat: ${OWNER}@s.whatsapp.net, profile: keeper}
  - {platform: whatsapp, chat: ask@g.us, profile: keeper, mention: required, owners: ["${OWNER}", "${OWNER2}"], allow_from: ["*"]}
  - {platform: whatsapp, chat: p@g.us, profile: plain, owners: ["${OWNER}"]}
  - {platform: telegram, chat: 5, profile: keeper}
telegram: {}
whatsapp: {auth_dir: ${join(dir, 'auth')}}
defaults: {unmatched: ${s.unmatched ?? 'onboard'}, max_out_per_min: 1000${s.cap ? `, new_profiles: {daily_cap: ${s.cap}}` : ''}}
${s.onboard === false ? '' : `onboard:
  owners: ${s.owners ?? `["${OWNER}", "${OWNER2}"]`}
  folder: ${join(dir, 'agents')}
  profile: {permission_mode: acceptEdits, model: some-model}
`}`);
  }
  const cfg = loadConfig(table), logs: string[] = [];
  if (!s.dir) writeAccepted(cfg, instance);
  let sock!: FakeSocket;
  const senders: Record<string, WhatsAppAdapter> = {};
  const w = { table, cfg, instance, log: (l: string) => logs.push(l) };
  const o = new Orchestrator(cfg, senders, {
    stateDir: instance, bareAnswerMinMs: 0, log: (l) => logs.push(l), newProfile: newProfileWiring(w), connect: connectWiring(w),
    onboard: () => { throw new Error('onboarded as an unknown chat'); }, newProfileMs: 300, ...s.opts,
  });
  const inbound: Promise<void>[] = [];
  const wa = new WhatsAppAdapter({
    authDir: join(dir, 'auth'), pairing: 'qr', inboxFor: () => undefined, log: (l) => logs.push(l), say: () => {}, fetchVersion: async () => undefined, reopenWaitMs: 100,
    onInbound: (i) => { const p = o.handle(i); inbound.push(p); return p; }, onJoined: (c, by, at) => o.joined('whatsapp', c, by, at),
    makeSocket: ((c: unknown) => { sock = new FakeSocket(c, s.groups); return sock; }) as never,
  });
  senders.whatsapp = wa;
  await wa.start();
  if (s.connected !== false) { sock.open(); await until(() => wa.connected, 'the socket'); }
  t.after(async () => { await wa.stop(); await o.shutdown(); });
  const mine = asker(o, D), fresh = asker(o, NEWKEY);
  s.before?.(o);
  const to = (chat: string) => sock.posts.filter((p) => p.chat === chat).map((p) => p.text);
  const dm = () => to(`${OWNER}@s.whatsapp.net`);
  const book = () => (existsSync(join(instance, 'profile-new.jsonl')) ? readFileSync(join(instance, 'profile-new.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { id: string; step: string; group?: string }) : []);
  return { o, cfg, dir, table, instance, logs, wa, get sock() { return sock; }, to, dm, mine, fresh, book, steps: () => book().map((r) => r.step) };
}
type Rig = Awaited<ReturnType<typeof setup>>;

function turnOf(o: Orchestrator, key: string, items: [OriginKind, string][]) {
  o.turnOrigin = (k: string) => (k === key
    ? { running: true, turn: 't1', started: '', backend: 'claude-code', pending: false, items: items.map(([kind, sender]) => ({ kind, sender, chat: key, at: '' })), session_clean: true }
    : { running: false, session_clean: true });
  o.openTasks = () => 0;
}
const say = (text: string): Inbound => ({ platform: 'whatsapp', chat: `${OWNER}@s.whatsapp.net`, sender: OWNER, text, isGroup: false, mentioned: false, media: [], at: Date.now() });
const inGroup = (text: string, sender: string): Inbound => ({ platform: 'whatsapp', chat: 'ask@g.us', sender, text: `@bot ${text}`, isGroup: true, mentioned: true, botMentions: ['@bot'], media: [], at: Date.now() });
/** The owner asks in the DM; the id of the request. */
async function ask(r: Rig, name = 'Trip 2027', purpose?: string): Promise<string> {
  turnOf(r.o, D, [['owner', OWNER]]);
  return (await r.o.requestProfile(D, { name, ...(purpose ? { purpose } : {}) })).id;
}

test('the whole flow: preview, yes, a group of the bot and the owner, a live profile and route, one first turn', async (t) => {
  const r = await setup(t);
  const id = await ask(r, 'Trip 2027', 'Plan the family trip');
  assert.equal(r.dm()[0], [
    `🆕 New profile request ${id}.`, 'Profile: trip-2027', 'New WhatsApp group: Trip 2027', 'Members: only this bot and you, who asked.',
    `Reply yes to create it, or no to cancel (or yes ${id}, no ${id}). It expires in 10 minutes.`,
    'What it is for, each line marked ┃:', '┃ Plan the family trip', '┗ end of the text',
  ].join('\n'));
  assert.deepEqual(r.sock.creates, [], 'nothing is made before the yes');
  await r.o.handle(say('yes'));
  await until(() => r.fresh.turns.length === 1 && r.dm().length === 3, 'the first turn and the report');
  assert.deepEqual(r.sock.creates, [{ subject: 'Trip 2027', participants: [`${OWNER}@s.whatsapp.net`] }]);
  assert.match(r.dm()[1], /^🆕 Your "yes" was taken for new profile request /);
  assert.equal(r.dm()[2], '🆕 The group "Trip 2027" is open, and its new profile trip-2027 is live. Go on in the new group: it asks there what it needs to know.');
  // Live, with no restart, and in the table for the next start.
  for (const c of [r.cfg, loadConfig(r.table)]) {
    const route = c.routes.find((x) => x.chat === NEW)!;
    assert.deepEqual([route.profile, route.owners, route.allow_from, route.mention], ['trip-2027', [OWNER, OWNER2], [OWNER, OWNER2], 'any']);
    assert.equal(c.profiles['trip-2027'].model, 'some-model', 'its settings come from the onboard: block');
    assert.equal(c.profiles['trip-2027'].new_profiles, undefined);
  }
  assert.match(readFileSync(join(r.dir, 'agents', 'trip-2027', 'CLAUDE.md'), 'utf8'), /still being set up/);
  // One message in the group: the agent's own. Its turn holds the onboarding prompt and the purpose.
  await until(() => r.to(NEW).length === 1, 'the question');
  await sleep(30);
  assert.equal(r.to(NEW).length, 1);
  assert.match(r.fresh.turns[0], /Your job now is to set yourself up for this chat/);
  assert.match(r.fresh.turns[0], /Plan the family trip/);
  assert.deepEqual(r.steps(), ['yes', 'create', 'group', 'made', 'done']);
  assert.deepEqual(r.mine.turns, [], 'the answer never reaches the asking agent');
  // The owner's next message there is a normal turn, with no mention needed.
  r.sock.say(NEW, OWNER, 'hello there');
  await until(() => r.fresh.turns.length === 2, 'the next turn');
  assert.doesNotMatch(r.fresh.turns[1], /Your job now/);
});

test('no, and no answer in time, create nothing', async (t) => {
  const r = await setup(t, { opts: { noticeApproveMs: 80 } });
  const id = await ask(r);
  await r.o.handle(say(`no ${id}`));
  await until(() => r.dm().includes(`🆕 New profile request ${id} cancelled. Nothing was created.`), 'the cancel line');
  const second = await ask(r);
  await until(() => r.dm().includes(`🆕 New profile request ${second} expired with no answer. Nothing was created.`), 'the expired line');
  await r.o.handle(say(`yes ${second}`));
  await sleep(30);
  assert.deepEqual(r.sock.creates, []);
  assert.deepEqual(r.steps(), []);
});

test('refusals before the preview: setting, profile kind, requester, turn, chat, connection, name, onboard block, table', async (t) => {
  const r = await setup(t);
  turnOf(r.o, 'whatsapp:p@g.us', [['owner', OWNER]]);
  await refused(r.o.requestProfile('whatsapp:p@g.us', { name: 'X' }), 403, /new_profiles\.enabled/);
  turnOf(r.o, G, [['member', GUEST]]);
  await refused(r.o.requestProfile(G, { name: 'X' }), 403, /owner/);
  for (const k of ['profile', 'job', 'turn', 'app'] as OriginKind[]) {
    turnOf(r.o, D, [[k, 'x']]);
    await refused(r.o.requestProfile(D, { name: 'X' }), 403, /not a person's/);
  }
  turnOf(r.o, G, [['owner', OWNER], ['owner', OWNER2]]);
  await refused(r.o.requestProfile(G, { name: 'X' }), 403, /2 senders/);
  turnOf(r.o, 'telegram:5', [['owner', '5']]);
  await refused(r.o.requestProfile('telegram:5', { name: 'X' }), 400, /angelia profile connect/);
  for (const bad of ['', '  ', 'a\nb', '🎉', 'Trip. Reply yes', 'x'.repeat(61)]) await refused(ask(r, bad), 400, /name/);
  await refused(ask(r, 'plain'), 400, /taken/);
  mkdirSync(join(r.dir, 'agents', 'old-folder'), { recursive: true });
  await refused(ask(r, 'Old Folder'), 400, /taken/);
  await refused(ask(r, 'X', 'y'.repeat(1001)), 400, /1000/);
  appendFileSync(r.table, '# a comment\n');
  writeFileSync(r.table, readFileSync(r.table, 'utf8').replace('profile: plain, owners', 'profile: plain, allow_from: ["*"], owners'));
  await refused(ask(r), 400, /table/);
  assert.deepEqual(r.sock.posts, [], 'no preview for any of them');

  for (const settings of ['new_profiles: {enabled: false}', 'model: x']) {
    const off = await setup(t, { settings });
    await refused(ask(off), 403, /new_profiles\.enabled/);
  }
  const iso = await setup(t, { settings: 'isolated: true, new_profiles: {enabled: true}' });
  await refused(ask(iso), 403, /isolated/);
  const customer = await setup(t, { settings: 'role: customer, new_profiles: {enabled: true}' });
  await refused(ask(customer), 403, /customer/);
  const none = await setup(t, { onboard: false, unmatched: 'drop' });
  await refused(ask(none), 400, /onboard:/);
  const down = await setup(t, { connected: false });
  await refused(ask(down), 503, /not connected/);
});

test('one request waits in a chat at a time, a notify request included', async (t) => {
  const r = await setup(t);
  await ask(r);
  await refused(ask(r, 'Other'), 429, /already waiting/);
});

test('among several owners, the one who asked answers and is the only member', async (t) => {
  const r = await setup(t);
  turnOf(r.o, G, [['owner', OWNER2]]);
  const { id } = await r.o.requestProfile(G, { name: 'Garden' });
  await r.o.handle(inGroup(`yes ${id}`, OWNER));
  await sleep(30);
  assert.deepEqual(r.sock.creates, [], 'another owner\'s yes does nothing');
  await r.o.handle(inGroup(`yes ${id}`, OWNER2));
  await until(() => r.sock.creates.length === 1, 'the group');
  assert.deepEqual(r.sock.creates[0].participants, [`${OWNER2}@s.whatsapp.net`]);
});

test('an owner known by lid: added by phone when it is known, by lid when not, and an owner of the new route as they write', async (t) => {
  const known = await setup(t, { lids: { [OWNER]: '777' } });
  assert.equal(await known.wa.jidOf('777'), `${OWNER}@s.whatsapp.net`);
  assert.equal(await known.wa.jidOf(OWNER), `${OWNER}@s.whatsapp.net`);
  // The table names the owner by a lid no file maps: the sender is that lid.
  const r = await setup(t, { owners: '["888"]' });
  turnOf(r.o, G, [['member', '888']]);
  const { id } = await r.o.requestProfile(G, { name: 'Lid' });
  await r.o.handle(inGroup(`yes ${id}`, '888'));
  await until(() => r.fresh.turns.length === 1, 'the first turn');
  assert.deepEqual(r.sock.creates[0].participants, ['888@lid']);
  // The table names the lid, the sender comes by phone: the phone is an owner of the new route too.
  const p = await setup(t, { owners: '["777"]', lids: { [OWNER]: '777' } });
  const id2 = await ask(p);
  await p.o.handle(say(`yes ${id2}`));
  await until(() => p.fresh.turns.length === 1, 'the first turn');
  assert.deepEqual(p.cfg.routes.find((x) => x.chat === NEW)!.owners, ['777', OWNER]);
});

test('everything is checked again after the yes', async (t) => {
  const r = await setup(t);
  const id = await ask(r);
  r.cfg.profiles.keeper.new_profiles = undefined;
  await r.o.handle(say(`yes ${id}`));
  await until(() => r.dm().some((l) => l.startsWith(`🆕 New profile request ${id}: nothing was created`)), 'the refusal');
  assert.deepEqual(r.sock.creates, []);
  assert.equal(r.cfg.profiles['trip-2027'], undefined);
  assert.deepEqual(r.steps(), ['yes', 'end']);
});

test('the daily limit counts groups asked of WhatsApp, and holds across a restart', async (t) => {
  const r = await setup(t, { cap: 1 });
  const id = await ask(r);
  await r.o.handle(say(`yes ${id}`));
  await until(() => r.steps().includes('done'), 'the first one');
  await refused(ask(r, 'Second'), 429, /daily limit of 1/);
  const again = await setup(t, { dir: r.dir, groups: r.sock.groups });
  await refused(ask(again, 'Second'), 429, /daily limit of 1/);
});

test('WhatsApp refuses the group: nothing exists, the owner is told, and it can be asked again', async (t) => {
  const r = await setup(t);
  r.sock.onCreate = () => { throw serverError(403, 'forbidden'); };
  const id = await ask(r);
  await r.o.handle(say(`yes ${id}`));
  await until(() => r.dm().some((l) => /nothing was created: WhatsApp refused/.test(l)), 'the refusal');
  assert.equal(r.cfg.profiles['trip-2027'], undefined);
  assert.equal(existsSync(join(r.dir, 'agents', 'trip-2027')), false);
  assert.deepEqual(r.steps(), ['yes', 'create', 'end']);
  delete r.sock.onCreate;
  await r.o.handle(say(`yes ${await ask(r)}`));
  await until(() => r.fresh.turns.length === 1, 'the second try');
});

test('no answer from WhatsApp: the group is looked for, never asked for twice', async (t) => {
  // It exists: the flow goes on with it.
  const r = await setup(t);
  r.sock.onCreate = (g, s) => { s.groups.push(g); throw timedOut(); };
  await r.o.handle(say(`yes ${await ask(r)}`));
  await until(() => r.fresh.turns.length === 1, 'the first turn');
  assert.equal(r.sock.creates.length, 1);
  assert.equal(r.cfg.routes.find((x) => x.chat === NEW)?.profile, 'trip-2027');
  // WhatsApp lists no such group (an older one of that name is not it).
  const none = await setup(t, { groups: [{ id: 'old@g.us', subject: 'Trip 2027', creation: 1_600_000_000, participants: [] }] });
  none.sock.onCreate = () => { throw timedOut(); };
  await none.o.handle(say(`yes ${await ask(none)}`));
  await until(() => none.dm().some((l) => /WhatsApp did not answer, and I see no such group/.test(l)), 'the line');
  assert.equal(none.sock.creates.length, 1);
  // It cannot be told: said so, with what to do.
  const lost = await setup(t);
  lost.sock.onCreate = () => new Promise(() => {});
  lost.sock.failList = new Error('Connection Closed');
  await lost.o.handle(say(`yes ${await ask(lost)}`));
  await until(() => lost.dm().some((l) => /I cannot tell if the group "Trip 2027" exists.*delete it/.test(l)), 'the line');
  assert.equal(lost.sock.creates.length, 1);
  assert.equal(lost.cfg.profiles['trip-2027'], undefined);
});

test('the profile cannot be made: the group is named, nothing is left behind, and asking again uses that group, whatever the limit', async (t) => {
  const r = await setup(t, { cap: 1 });
  const id = await ask(r);
  // The table stops loading between the last check and the write.
  const good = readFileSync(r.table, 'utf8');
  r.sock.onCreate = (g, s) => { s.groups.push(g); writeFileSync(r.table, good.replace('profile: plain, owners', 'profile: plain, allow_from: ["*"], owners')); };
  await r.o.handle(say(`yes ${id}`));
  await until(() => r.dm().some((l) => /The WhatsApp group "Trip 2027" exists, but its profile could not be made/.test(l)), 'the line');
  assert.equal(r.cfg.profiles['trip-2027'], undefined);
  assert.equal(r.cfg.routes.some((x) => x.chat === NEW), false);
  writeFileSync(r.table, good);
  await r.o.handle(say(`yes ${await ask(r)}`));
  await until(() => r.fresh.turns.length === 1, 'the first turn');
  assert.equal(r.sock.creates.length, 1, 'no second group');
  assert.equal(r.cfg.routes.find((x) => x.chat === NEW)?.profile, 'trip-2027');
});

test('WhatsApp does not add the owner: an invite link in a direct message, and the first question waits for them', async (t) => {
  const r = await setup(t);
  r.sock.onCreate = (g, s) => { g.participants.pop(); s.groups.push(g); };
  turnOf(r.o, G, [['owner', OWNER]]);
  const { id } = await r.o.requestProfile(G, { name: 'Trip 2027', purpose: 'Plan it' });
  await r.o.handle(inGroup(`yes ${id}`, OWNER));
  await until(() => r.to('ask@g.us').some((l) => /WhatsApp did not let me add you.*direct message/.test(l)), 'the line');
  assert.ok(r.dm().some((l) => l.includes('https://chat.whatsapp.com/INVITECODE')));
  assert.ok(!r.to('ask@g.us').some((l) => l.includes('chat.whatsapp.com')), 'the link is not for the others in the group');
  await sleep(30);
  assert.deepEqual(r.fresh.turns, [], 'a question nobody would see is not asked');
  r.sock.say(NEW, OWNER, 'I am in');
  await until(() => r.fresh.turns.length === 1, 'the first turn');
  assert.match(r.fresh.turns[0], /Your job now is to set yourself up[\s\S]*Plan it[\s\S]*I am in/);
  assert.equal(r.steps().at(-1), 'done');
  // No link either: the way in is the phone of the bot's number.
  const n = await setup(t);
  n.sock.onCreate = (g, s) => { g.participants.pop(); s.groups.push(g); };
  n.sock.failInvite = new Error('forbidden');
  await n.o.handle(say(`yes ${await ask(n)}`));
  await until(() => n.dm().some((l) => /could not send you an invite link.*phone/.test(l)), 'the line');
});

test('the group\'s own events while it is being made start no onboarding and take no armed profile', async (t) => {
  const r = await setup(t);
  arm(r.instance, { profile: 'plain', platform: 'whatsapp' });
  r.sock.onCreate = async (g, s) => {
    s.groups.push(g);
    // The add of the bot and the owner's first message come before the create's own answer.
    s.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: g.id, participant: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'stub' }, messageStubType: 27, messageStubParameters: [JSON.stringify({ id: '999@lid' })], messageTimestamp: Math.floor(Date.now() / 1000) }] });
    s.say(g.id, OWNER, `@${BOT} early`);
    await sleep(40);
  };
  await r.o.handle(say(`yes ${await ask(r)}`));
  await until(() => r.fresh.turns.length === 2, 'the first turn and the early message');
  assert.match(r.fresh.turns[0], /Your job now/, 'the first turn goes first');
  assert.match(r.fresh.turns[1], /early/);
  assert.deepEqual(r.cfg.routes.filter((x) => x.chat === NEW).map((x) => x.profile), ['trip-2027']);
  assert.equal(Object.keys(r.cfg.profiles).length, 3);
  assert.ok(!r.logs.some((l) => /onboard failed|connected key/.test(l)), r.logs.join('\n'));
  assert.ok(connectWiring({ table: r.table, cfg: r.cfg, instance: r.instance }).armed('whatsapp'), 'the arm waits for its own chat');
});

test('a restart between the steps finishes or reports, and never makes a second group', async (t) => {
  /** A ledger as a daemon that died after `steps` left it, then the next start. */
  const cut = async (steps: string[], groups: Group[]) => {
    const first = await setup(t);
    const base = { id: 'ab12cd34', at: Date.now(), chat: D, profile: 'keeper', requester: OWNER, name: 'Trip 2027', purpose: 'Plan it' };
    writeFileSync(join(first.instance, 'profile-new.jsonl'), steps.map((step) => JSON.stringify({ ...base, step, ...(step === 'group' ? { group: NEW } : {}) }) + '\n').join(''));
    const r = await setup(t, { dir: first.dir, groups });
    await r.o.restoreTurns();
    return r;
  };
  const group = (): Group => ({ id: NEW, subject: 'Trip 2027', creation: Math.floor(Date.now() / 1000), participants: [{ id: '999@lid' }, { id: `${OWNER}@s.whatsapp.net` }] });

  const yes = await cut(['yes'], []);
  await until(() => yes.dm().some((l) => /ab12cd34: nothing was created: Angelia restarted/.test(l)), 'the line');

  const made = await cut(['yes', 'create'], [group()]);
  await until(() => made.fresh.turns.length === 1, 'the first turn');
  assert.equal(made.cfg.routes.find((x) => x.chat === NEW)?.profile, 'trip-2027');

  const gone = await cut(['yes', 'create'], []);
  await until(() => gone.dm().some((l) => /I see no such group/.test(l)), 'the line');

  const half = await cut(['yes', 'create', 'group'], [group()]);
  await until(() => half.fresh.turns.length === 1, 'the first turn');
  assert.match(half.fresh.turns[0], /Plan it/);

  for (const r of [yes, made, gone, half]) {
    assert.deepEqual(r.sock.creates, []);
    assert.ok(['done', 'end'].includes(r.steps().at(-1)!), r.steps().join());
  }

  // Routed already, the first turn not run: it runs, and no second profile is made.
  const routed = await setup(t);
  await routed.o.handle(say(`yes ${await ask(routed)}`));
  await until(() => routed.steps().includes('done'), 'the first run');
  const file = join(routed.instance, 'profile-new.jsonl');
  for (const drop of [1, 2]) {
    writeFileSync(file, readFileSync(file, 'utf8').trim().split('\n').slice(0, 5 - drop).join('\n') + '\n');
    const back = await setup(t, { dir: routed.dir, groups: routed.sock.groups });
    await back.o.restoreTurns();
    await until(() => back.fresh.turns.length === 1, 'the first turn again');
    assert.equal(Object.keys(loadConfig(routed.table).profiles).length, 3);
    assert.deepEqual(back.sock.creates, []);
  }
});

test('a request a restart dropped unanswered is said once, as a profile request', async (t) => {
  const r = await setup(t);
  const id = await ask(r);
  const back = await setup(t, { dir: r.dir });
  await back.o.restoreTurns();
  await until(() => back.dm().some((l) => l.startsWith(`🆕 New profile request ${id} was dropped by a restart`)), 'the line');
});

test('Hebrew: the preview and the reasons are in Hebrew', async (t) => {
  const r = await setup(t, { language: 'he' });
  const id = await ask(r);
  assert.match(r.dm()[0], /בקשה לפרופיל חדש/);
  r.cfg.profiles.keeper.new_profiles = undefined;
  await r.o.handle(say(`כן ${id}`));
  await until(() => r.dm().length === 3, 'the refusal');
  assert.doesNotMatch(r.dm()[2].replace(id, ''), /[A-Za-z]{4,}/);
});
