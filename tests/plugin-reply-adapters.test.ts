import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotFullInfo, Update } from 'grammy/types';
import { LINES } from '../src/core/lines.js';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { TelegramAdapter } from '../src/adapters/telegram/adapter.js';
import { WhatsAppAdapter } from '../src/adapters/whatsapp/adapter.js';
import { brainIn, pause, plugins, until } from './plugin-reply-rig.js';
import { ROW, stubChat } from './tui-stub.js';
import { working } from './plugin-midturn-helpers.js';

/** A reply to a plugin's message through the real adapters (only the network faked), and into a running tmux turn. */
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-reply-tui-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-plugin-reply-${process.pid}`;
const dir = (name: string) => mkdtempSync(join(tmpdir(), `angelia-reply-${name}-`));
const LONG = `${'a'.repeat(3000)}\n\n${'b'.repeat(3000)}`;

test('WhatsApp: a swipe-reply to either part reaches the handler by the socket\'s message id; a second delivery of it does not; that id under a member\'s name, or the same quote, is a message', async (t) => {
  const GROUP = '120363000000000001@g.us', US = { id: '15550000000:12@s.whatsapp.net', lid: '11111111111111:3@lid' };
  const sent: string[] = [];
  const sock = {
    ev: new EventEmitter(), user: US,
    async sendMessage(jid: string, content: { text?: string }) { sent.push(String(content.text)); return { key: { remoteJid: jid, fromMe: true, id: `S-${sent.length}` }, message: { conversation: String(content.text) } }; },
    async groupMetadata(id: string) { return { id, subject: 'The Group', participants: [] }; },
    async sendPresenceUpdate() {}, async end() {}, updateMediaMessage: async () => ({}),
  };
  let o: Orchestrator | undefined;
  const wa = new WhatsAppAdapter({ authDir: join(dir('wa'), 'auth'), pairing: 'qr', inboxFor: () => undefined, onInbound: (i) => o!.handle(i), log: () => {}, say: () => {}, makeSocket: (() => sock) as never });
  Object.assign(wa as unknown as Record<string, unknown>, { version: Promise.resolve(undefined) });
  const cfg = Config.parse({ plugins: { one: true }, profiles: { a: { cwd: dir('wa-cwd') } }, routes: [{ platform: 'whatsapp', chat: GROUP, profile: 'a', mention: 'any', owners: ['22222222222222'], allow_from: ['*'] }], defaults: { max_out_per_min: 1000 } });
  const p = plugins(['one']);
  o = new Orchestrator(cfg, { whatsapp: wa }, { stateDir: dir('wa-state'), plugins: p.reg, chunkGapMs: [0, 0] });
  t.after(async () => { await o!.shutdown(); await wa.stop(); });
  await wa.start();
  sock.ev.emit('connection.update', { connection: 'open' });
  await p.start(o);
  const key = `whatsapp:${GROUP}`, f = brainIn(o, key);
  const { ids } = await p.rt.one.send(key, LONG, { trackReplies: true });
  assert.deepEqual(ids, ['S-1', 'S-2']);
  const swipe = (text: string, id: string, stanzaId: string, participant: string, conversation: string) => ({ key: { remoteJid: GROUP, fromMe: false, id, participant: '22222222222222:4@lid' }, pushName: 'Pat', message: { extendedTextMessage: { text, contextInfo: { stanzaId, participant, quotedMessage: { conversation } } } } });
  const first = swipe('yes', 'M1', 'S-1', US.id, 'Approve?');
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [first, first] });
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [first, swipe('no', 'M2', 'S-2', '11111111111111@lid', 'part two')] });
  await until(() => p.calls.one.length === 2, 'both replies');
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [swipe('member', 'M3', 'S-1', '99999999999999@lid', 'a'.repeat(3000)), swipe('other', 'M4', 'S-77', US.id, 'a'.repeat(3000))] });
  await until(() => f.turns.length === 2, 'two turns');
  assert.ok(!sent.includes(LINES.en.pluginReplyFailed()));
  // The bot's own lid not known: an author named by lid may be the bot, so the reply is not passed on.
  sock.user = { id: US.id } as typeof US;
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [swipe('yes', 'M5', 'S-1', '11111111111111@lid', 'part one')] });
  await until(() => sent.includes(LINES.en.pluginReplyFailed()), 'the line');
  assert.equal(f.turns.length, 2);
  assert.deepEqual(p.calls.one.map((c) => [c.messageId, c.text, c.isOwner, c.inbound.id]), [['S-1', 'yes', true, 'M1'], ['S-2', 'no', true, 'M2']]);
});

test('WhatsApp: a DM routed by lid: what is sent to the phone is matched when the reply comes by the lid, and the other way round; a number no route takes is refused', async (t) => {
  const PHONE = '15551234567', LID = '99887766554433', authDir = join(dir('wa-lid'), 'auth');
  mkdirSync(authDir, { recursive: true });
  writeFileSync(join(authDir, `lid-mapping-${PHONE}.json`), JSON.stringify(`${LID}@lid`));
  const wa = new WhatsAppAdapter({ authDir, pairing: 'qr', inboxFor: () => undefined, onInbound: async () => {}, log: () => {}, say: () => {} });
  for (const [routed, other] of [[`${LID}@lid`, `${PHONE}@s.whatsapp.net`], [`${PHONE}@s.whatsapp.net`, `${LID}@lid`]]) {
    const sent: string[] = [];
    let n = 0;
    wa.send = async (chat) => { sent.push(chat); return { id: `D-${++n}` }; };
    const cfg = Config.parse({ plugins: { one: true }, profiles: { a: { cwd: dir('wa-lid-cwd') } }, routes: [{ platform: 'whatsapp', chat: routed, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
    const p = plugins(['one']);
    const o = new Orchestrator(cfg, { whatsapp: wa }, { stateDir: dir('wa-lid-state'), plugins: p.reg });
    t.after(() => o.shutdown());
    await p.start(o);
    await p.rt.one.send(`whatsapp:${other}`, 'Approve?', { trackReplies: true });
    await o.handle({ platform: 'whatsapp', chat: routed, sender: PHONE, text: 'yes', isGroup: false, mentioned: false, media: [], reply: { id: 'D-1', ours: true } });
    assert.deepEqual(p.calls.one.map((c) => c.key), [`whatsapp:${routed}`]);
    await assert.rejects(p.rt.one.send('whatsapp:15550009999@s.whatsapp.net', 'Approve?', { trackReplies: true }), /no route takes whatsapp:15550009999/);
    assert.deepEqual(sent, [other], 'sent where the plugin said, and nothing to the unrouted number');
    assert.equal('replyChat' in p.rt.one, false);
  }
});

test('WhatsApp: a person with a lid route and a phone route: a reply that comes by the other one than the send went to is matched', async (t) => {
  const PHONE = '15551234567', LID = '99887766554433', sent: string[] = [];
  const wa = { send: async (chat: string) => { sent.push(chat); return { id: `D-${sent.length}` }; }, samePerson: (a: string, b: string) => a === b || [a, b].sort().join() === [PHONE, LID].sort().join() };
  const cfg = Config.parse({ plugins: { one: true }, profiles: { a: { cwd: dir('wa-two-cwd') } }, routes: [`${PHONE}@s.whatsapp.net`, `${LID}@lid`, '15550001111@s.whatsapp.net'].map((chat) => ({ platform: 'whatsapp', chat, profile: 'a' })), defaults: { max_out_per_min: 1000 } });
  const p = plugins(['one']);
  const o = new Orchestrator(cfg, { whatsapp: wa }, { stateDir: dir('wa-two-state'), plugins: p.reg });
  t.after(() => o.shutdown());
  await p.start(o);
  const other = brainIn(o, 'whatsapp:15550001111@s.whatsapp.net');
  await p.rt.one.send(`whatsapp:${PHONE}@s.whatsapp.net`, 'Approve?', { trackReplies: true });
  const reply = (chat: string) => o.handle({ platform: 'whatsapp', chat, sender: chat.split('@')[0], text: 'yes', isGroup: false, mentioned: false, media: [], reply: { id: 'D-1', ours: true } });
  await reply(`${LID}@lid`);
  await reply(`${PHONE}@s.whatsapp.net`);
  assert.deepEqual(p.calls.one.map((c) => c.key), [`whatsapp:${LID}@lid`, `whatsapp:${PHONE}@s.whatsapp.net`]);
  await reply('15550001111@s.whatsapp.net');
  assert.deepEqual([p.calls.one.length, other.turns.length], [2, 1], 'another person\'s chat does not match');
});

test('Telegram: a reply to either part reaches the handler by the message id Telegram gave; another chat\'s message with that id does not', async (t) => {
  const ME: BotFullInfo = { id: 42, is_bot: true, first_name: 'Angelia', username: 'Angelia_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };
  let o: Orchestrator | undefined, id = 500, n = 0;
  const tg = new TelegramAdapter({ token: '000:fake', botInfo: ME, inboxFor: () => undefined, onInbound: (i) => o!.handle(i), log: () => {} });
  tg.bot.api.config.use(async (_prev, method, payload) => (method === 'sendMessage'
    ? { ok: true, result: { message_id: ++id, date: 1, chat: { id: (payload as { chat_id: number }).chat_id, type: 'supergroup', title: 'Trip' } } } : { ok: true, result: true }) as never);
  const cfg = Config.parse({ plugins: { one: true }, profiles: { a: { cwd: dir('tg-cwd') } }, routes: [-100, -200].map((chat) => ({ platform: 'telegram', chat, profile: 'a', mention: 'any', owners: ['7'], allow_from: ['*'] })), defaults: { max_out_per_min: 1000 } });
  const p = plugins(['one']);
  o = new Orchestrator(cfg, { telegram: tg }, { stateDir: dir('tg-state'), plugins: p.reg, chunkGapMs: [0, 0] });
  t.after(async () => { await o!.shutdown(); await tg.stop(); });
  await p.start(o);
  const f = brainIn(o, 'telegram:-100'), g = brainIn(o, 'telegram:-200');
  const { ids } = await p.rt.one.send('telegram:-100', LONG, { trackReplies: true });
  assert.deepEqual(ids, ['501', '502']);
  const reply = (chat: number, text: string, to: number, from: object = { id: ME.id, is_bot: true, first_name: 'Angelia' }) => {
    const c = { id: chat, type: 'supergroup', title: 'Trip' };
    return tg.bot.handleUpdate({ update_id: ++n, message: { message_id: 600 + n, date: Math.floor(Date.now() / 1000), chat: c, from: { id: 7, is_bot: false, first_name: 'Sam' }, text, reply_to_message: { message_id: to, date: 1, chat: c, from, text: 'Approve?' } } } as unknown as Update);
  };
  await reply(-100, 'yes', 501);
  await reply(-100, 'no', 502);
  await until(() => p.calls.one.length === 2, 'both replies');
  await reply(-200, 'elsewhere', 501);
  await reply(-100, 'a person', 401, { id: 9, is_bot: false, first_name: 'Ann' });
  await until(() => f.turns.length === 1 && g.turns.length === 1, 'two turns');
  assert.deepEqual(p.calls.one.map((c) => [c.messageId, c.text, c.isOwner]), [['501', 'yes', true], ['502', 'no', true]]);
});

test('while a tmux turn runs, the reply goes to the handler and is not typed into the turn; the next message still is', async (t) => {
  const p = plugins(['one']);
  const c = await stubChat({}, {}, {}, { orch: { plugins: p.reg } });
  t.after(() => c.o.shutdown());
  let id = 500;
  (c.o as any).senders.telegram.send = async (_c: string, text: string) => { c.sent.push(text); return { id: String(++id) }; };
  (c.o as any).cfg.plugins.one = true;
  await p.start(c.o);
  c.onEnter((n, pane) => { if (n === 1) working(pane); });
  const first = c.say('run the long check');
  await until(() => c.pane()?.enters === 1, 'the turn');
  await pause(150);
  await p.rt.one.send(c.key, 'Approve?', { trackReplies: true });
  const reply = (text: string, to: string) => c.o.handle({ platform: 'telegram', chat: '1', sender: 'u1', text, isGroup: false, mentioned: false, media: [], reply: { id: to, ours: true } });
  await reply('yes', '501');
  assert.equal(p.calls.one.length, 1);
  const pane = c.pane();
  assert.deepEqual([pane.enters, pane.queued.length], [1, 0]);
  await reply('one more thing', '400');
  assert.equal(pane.queued.length, 1, 'any other reply goes into the turn as before');
  assert.match(pane.queued[0], /one more thing/);
  pane.rows(ROW.queuedPrompt(pane.queued[0]), ROW.result('t1'), ROW.text('Done.'));
  pane.show('idle');
  pane.stop('Done.');
  await first;
  assert.deepEqual(c.sent, ['Approve?', 'Done.']);
});
