import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator, type OrchestratorOptions, type SendOptions } from '../src/core/orchestrator.js';
import { exportChat } from '../src/instance/export.js';
import { ChatNotes, SENT_PER_CHAT } from '../src/core/session/notes.js';
import type { Inbound } from '../src/core/types.js';
import type { OriginKind } from '../src/core/turn-origin.js';
import { asker } from './asker.js';

/**
 * The notify reply relay (orchestrator): a recipient's DM after a send goes, framed and as code only,
 * to the chat that asked; a swipe-reply to that line goes back to the recipient. The recipient's text
 * never reaches an agent and is never a command or an answer.
 */
const here = dirname(fileURLToPath(import.meta.url));
const A = 'whatsapp:a@g.us', B = 'whatsapp:b@g.us', D = 'whatsapp:111@s.whatsapp.net';
const DANA = 'whatsapp:15551234567', DANA_JID = '15551234567@s.whatsapp.net', DANA_D = '15551234567';
const DANA_LID = '99887766554433';
const HE_WHO = 'Dana (\u2066+15551234567\u2069)';

function setup(opts: OrchestratorOptions = {}, defaults: Record<string, unknown> = {}, top: Record<string, unknown> = {}) {
  const cfg = Config.parse({
    ...top,
    profiles: {
      m: { cwd: here, language: 'he', notify: { enabled: true, daily_cap: 50 } },
      n: { cwd: here, notify: { enabled: true } },
    },
    routes: [
      { platform: 'whatsapp', chat: 'a@g.us', profile: 'm', mention: 'required', owners: ['u1'], allow_from: ['*'] },
      { platform: 'whatsapp', chat: 'b@g.us', profile: 'n', mention: 'required', owners: ['u1'], allow_from: ['*'] },
      { platform: 'whatsapp', chat: '111@s.whatsapp.net', profile: 'm' },
    ],
    defaults: { max_out_per_min: 1000, burst_ms: 0, ...defaults },
  });
  const sent: { chat: string; text: string; o?: SendOptions; at: number }[] = [], ids = new Map<string, string>(), logs: string[] = [], lids: Record<string, string> = {};
  let n = 0;
  const alias = new Map<string, string>();
  const sender = {
    send: async (chat: string, text: string, _t?: string, o?: SendOptions) => {
      sent.push({ chat, text, o, at: Date.now() }); const id = `m${++n}-${Math.random().toString(36).slice(2, 6)}`; ids.set(text, id); return { id, status: 'acked' as const };
    },
    noticeTarget: async (chat: string) => ({ jid: chat }),
    lidFor: (phone: string) => lids[phone],
    // The real adapter's rule: a lid is one person with the phone its map gives it.
    samePerson: (a: string, b: string) => a === b || (alias.get(a) ?? a) === (alias.get(b) ?? b),
  };
  const dir = opts.stateDir ?? mkdtempSync(join(tmpdir(), 'angelia-relay-'));
  const o = new Orchestrator(cfg, { whatsapp: sender }, { stateDir: dir, noticeGapMs: 0, bareAnswerMinMs: 0, log: (l) => logs.push(l), ...opts });
  const to = (chat: string) => sent.filter((s) => s.chat === chat).map((s) => s.text);
  return { o, cfg, sent, ids, logs, lids, alias, dir, to };
}
type S = ReturnType<typeof setup>;

function turnOf(o: Orchestrator, key: string, items: [OriginKind, string][]) {
  o.turnOrigin = (k: string) => (k === key
    ? { running: true, turn: 't1', started: '', backend: 'claude-code', pending: false, items: items.map(([kind, sender]) => ({ kind, sender, chat: key, at: '' })), session_clean: true }
    : { running: false, session_clean: true });
  o.openTasks = () => 0;
}

const at = () => Date.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(5); }
}
const grp = (chat: string, text: string, sender: string, extra: Partial<Inbound> = {}): Inbound => ({ platform: 'whatsapp', chat, sender, text: `@bot ${text}`, isGroup: true, mentioned: true, botMentions: ['@bot'], media: [], at: at(), ...extra });
/** A swipe-reply in a group: no tag needed (a reply to the bot's message mentions it). */
const swipe = (chat: string, text: string, sender: string, replyId: string, quoted: string, extra: Partial<Inbound> = {}): Inbound => ({ platform: 'whatsapp', chat, sender, text, isGroup: true, mentioned: true, media: [], at: at(), reply: { id: replyId, ours: true }, quoted, ...extra });
const fromDana = (text: string, extra: Partial<Inbound> = {}): Inbound => ({ platform: 'whatsapp', chat: DANA_JID, sender: DANA_D, text, isGroup: false, mentioned: false, media: [], at: at(), ...extra });

/** A notification from `key` to Dana, answered yes by its requester; returns its id once the send is reported. */
async function notifyDana(s: S, key: string, requester: string, text: string): Promise<string> {
  const chat = key.slice('whatsapp:'.length);
  turnOf(s.o, key, [['member', requester]]);
  const { id } = await s.o.requestNotice(key, { targets: [DANA], names: ['Dana'], text });
  const preview = s.to(chat).at(-1)!;
  const yes = key === D ? { platform: 'whatsapp' as const, chat, sender: requester, text: 'yes', isGroup: false, mentioned: false, media: [], at: at(), reply: { id: s.ids.get(preview)!, ours: true } }
    : swipe(chat, 'yes', requester, s.ids.get(preview)!, preview);
  await s.o.handle(yes);
  await until(() => s.to(DANA_JID).includes(text), 'the send');
  await until(() => s.to(chat).some((l) => l.includes(id) && (l.includes(': sent to') || l.includes(': נשלחה ל-'))), 'the report');
  return id;
}
const rows = (dir: string) => readFileSync(join(dir, 'notify.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const brainKeys = (o: Orchestrator) => [...(o as unknown as { brains: Map<string, unknown> }).brains.keys()];

test('a DM from the notified phone: the Hebrew group gets the framed line; no turn, no route', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = asker(s.o, A);
  await notifyDana(s, A, 'u2', 'Meeting at 18:00');
  const turns = f.turns.length;
  await s.o.handle(fromDana('כן, אני מגיעה\nעם עוד אחד'));
  await until(() => s.to('a@g.us').some((l) => l.startsWith('↩️')), 'the relayed line');
  assert.equal(s.to('a@g.us').at(-1), `↩️ ${HE_WHO} השיב/ה:\n┃ כן, אני מגיעה\n┃ עם עוד אחד\n┗`);
  const post = s.sent.at(-1)!;
  assert.equal(post.o?.asWritten, true);
  assert.notEqual(post.o?.mentions, true);
  await sleep(30);
  assert.equal(f.turns.length, turns, 'no turn of the chat');
  assert.deepEqual(brainKeys(s.o).filter((k) => k.includes(DANA_D)), [], 'no brain for the recipient');
  assert.equal(s.cfg.routes.length, 3, 'no route made');
  assert.ok(!s.logs.some((l) => /reason=unmatched/.test(l) && l.includes(DANA_D)));
});

test('the same DM by @lid (lidFor and samePerson): matched', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi one');
  s.lids[DANA_D] = DANA_LID;
  await s.o.handle({ ...fromDana('by lid'), chat: `${DANA_LID}@lid`, sender: DANA_LID });
  await until(() => s.to('a@g.us').some((l) => l.includes('┃ by lid')), 'relayed by lidFor');
  // The other way: the map gives the lid's phone (samePerson).
  delete s.lids[DANA_D];
  s.alias.set('15551112223334', DANA_D);
  await s.o.handle({ ...fromDana('by alias'), chat: '15551112223334@lid', sender: '15551112223334' });
  await until(() => s.to('a@g.us').some((l) => l.includes('┃ by alias')), 'relayed by samePerson');
});

test('a DM from a number with no window: dropped as unmatched, nothing posted', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  const before = s.sent.length;
  await s.o.handle({ ...fromDana('who is this'), chat: '15559998888@s.whatsapp.net', sender: '15559998888' });
  await sleep(30);
  assert.equal(s.sent.length, before);
  assert.ok(s.logs.some((l) => l.includes('15559998888') && l.includes('reason=unmatched')), s.logs.join('\n'));
});

test('two windows: an unquoted reply goes nowhere (ambiguous); a quoted one to its chat; B cannot answer A\'s line', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'from A');
  await notifyDana(s, B, 'u3', 'from B');
  const before = s.sent.length;
  await s.o.handle(fromDana('which one?'));
  await sleep(30);
  assert.equal(s.sent.length, before, 'posted to neither');
  assert.ok(s.logs.some((l) => l.includes('relay=ambiguous')), s.logs.join('\n'));
  // Quoting A's notice: to A only.
  await s.o.handle(fromDana('about A', { reply: { id: s.ids.get('from A')!, ours: true }, quoted: 'from A' }));
  await until(() => s.to('a@g.us').some((l) => l.includes('┃ about A')), 'relayed to A');
  await sleep(20); // the line's ids are kept once its post returned
  assert.ok(!s.to('b@g.us').some((l) => l.includes('about A')));
  // A member of B replies (by its id) to the line relayed to A: not sent, it is not B's.
  const relayed = s.to('a@g.us').find((l) => l.includes('┃ about A'))!;
  const f = asker(s.o, B);
  const sentToDana = s.to(DANA_JID).length;
  await s.o.handle(swipe('b@g.us', 'answer from B', 'u3', s.ids.get(relayed)!, relayed));
  await until(() => f.turns.length >= 1, 'B\'s turn');
  assert.ok(f.turns[0].includes('answer from B'));
  assert.equal(s.to(DANA_JID).length, sentToDana, 'nothing sent from B');
  assert.ok(!f.turns.some((x) => x.includes('about A')), 'the quoted text of A never reaches B\'s agent');
});

test('recipient texts that look like commands or answers are relayed as text, and nothing acts on them', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = asker(s.o, A);
  const id = await notifyDana(s, A, 'u2', 'hi');
  // A second request waits in A.
  turnOf(s.o, A, [['member', 'u2']]);
  const { id: waiting } = await s.o.requestNotice(A, { targets: ['whatsapp:15551234999'], text: 'second' });
  for (const text of ['/stop', `yes ${waiting}`, `כן ${waiting}`, '/sh ls', '/new', `no ${id}`]) await s.o.handle(fromDana(text));
  await until(() => s.to('a@g.us').filter((l) => l.startsWith('↩️')).length === 6, 'six relayed lines');
  await sleep(50);
  assert.deepEqual(s.to('15551234999@s.whatsapp.net'), [], 'the waiting notice was not answered');
  assert.deepEqual(f.turns, []);
  assert.ok(!s.to('a@g.us').some((l) => /^Stopped|^Nothing running/.test(l)));
  assert.ok(s.to('a@g.us').some((l) => l.includes('┃ /sh ls')));
});

test('a voice note from the recipient: the media line, nothing downloaded', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  await s.o.handle(fromDana('', { mediaNotFetched: true, mediaKind: 'audio' }));
  await until(() => s.to('a@g.us').some((l) => l.startsWith('↩️')), 'the media line');
  assert.equal(s.to('a@g.us').at(-1), `↩️ ${HE_WHO} שלח/ה הודעה קולית; התוכן לא מועבר.`);
});

test('a member swipe-replies to the relayed line: sent as written, confirmed, a relay row with no text, the window moved on', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = asker(s.o, A);
  await notifyDana(s, A, 'u2', 'hi');
  await s.o.handle(fromDana('coming?'));
  await until(() => s.to('a@g.us').some((l) => l.startsWith('↩️')), 'relayed');
  await sleep(20); // the line's ids are kept once its post returned
  const line = s.to('a@g.us').find((l) => l.startsWith('↩️'))!;
  const windowBefore = rows(s.dir).filter((r) => r.answer === 'window').at(-1);
  await sleep(5);
  await s.o.handle(swipe('a@g.us', 'Yes, at 18:00', 'u7', s.ids.get(line)!, line));
  await until(() => s.to(DANA_JID).includes('Yes, at 18:00'), 'the answer');
  const out = s.sent.find((x) => x.text === 'Yes, at 18:00')!;
  assert.equal(out.chat, DANA_JID);
  assert.equal(out.o?.asWritten, true);
  await until(() => s.to('a@g.us').includes('↪️ נשלח אל Dana.'), 'the confirm');
  const relay = rows(s.dir).filter((r) => r.answer === 'relay');
  assert.equal(relay.length, 1);
  assert.equal(relay[0].length, 'Yes, at 18:00'.length);
  assert.equal(relay[0].target, DANA);
  assert.ok(!JSON.stringify(relay[0]).includes('18:00'), 'no text in the row');
  const windowAfter = rows(s.dir).filter((r) => r.answer === 'window').at(-1);
  assert.ok(windowAfter.until > windowBefore.until, 'the window moved on');
  assert.ok(windowAfter.msgIds.includes(s.ids.get('Yes, at 18:00')), 'the answer\'s id is the window\'s');
  assert.deepEqual(f.turns, [], 'no turn');
});

test('a swipe-reply with an image: refused, nothing sent', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  await s.o.handle(fromDana('photo?'));
  await until(() => s.to('a@g.us').some((l) => l.startsWith('↩️')), 'relayed');
  await sleep(20); // the line's ids are kept once its post returned
  const line = s.to('a@g.us').find((l) => l.startsWith('↩️'))!;
  const n = s.to(DANA_JID).length;
  await s.o.handle(swipe('a@g.us', 'here', 'u7', s.ids.get(line)!, line, { media: ['/tmp/x.jpg'] }));
  await until(() => s.to('a@g.us').includes('↪️ לא נשלח: לנמען אפשר לענות רק בטקסט.'), 'the refusal');
  assert.equal(s.to(DANA_JID).length, n);
});

test('the daily cap reached: the answer is not sent, the over-cap line', async (t) => {
  const s = setup({}, { notify: { daily_cap: 1 } }); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  await s.o.handle(fromDana('ok'));
  await until(() => s.to('a@g.us').some((l) => l.startsWith('↩️')), 'relayed');
  await sleep(20); // the line's ids are kept once its post returned
  const line = s.to('a@g.us').find((l) => l.startsWith('↩️'))!;
  await s.o.handle(swipe('a@g.us', 'thanks', 'u7', s.ids.get(line)!, line));
  await until(() => s.to('a@g.us').includes('↪️ לא נשלח אל Dana: המכסה היומית של ההתראות נוצלה.'), 'the over-cap line');
  assert.ok(!s.to(DANA_JID).includes('thanks'));
});

test('a restart: the DM still relays; a reply to a line from before is sent; with the window over, the closed line; never a turn', async (t) => {
  const first = setup(); t.after(() => first.o.shutdown());
  await notifyDana(first, A, 'u2', 'hi');
  await first.o.handle(fromDana('before restart'));
  await until(() => first.to('a@g.us').some((l) => l.includes('┃ before restart')), 'relayed');
  await sleep(20); // the line's ids are kept once its post returned
  const old = first.to('a@g.us').find((l) => l.includes('┃ before restart'))!, oldId = first.ids.get(old)!;
  first.o.shutdown();
  const again = setup({ stateDir: first.dir }); t.after(() => again.o.shutdown());
  const f = asker(again.o, A);
  await again.o.handle(fromDana('after restart'));
  await until(() => again.to('a@g.us').some((l) => l.includes('┃ after restart')), 'relayed after restart');
  await again.o.handle(swipe('a@g.us', 'answer to old', 'u7', oldId, old));
  await until(() => again.to(DANA_JID).includes('answer to old'), 'sent after restart');
  // The window is over (its newest row says so): the closed line, nothing sent.
  const w = rows(first.dir).filter((r) => r.answer === 'window').at(-1);
  appendFileSync(join(first.dir, 'notify.jsonl'), JSON.stringify({ ...w, at: Date.now(), until: Date.now() - 1 }) + '\n');
  again.o.shutdown();
  const third = setup({ stateDir: first.dir }); t.after(() => third.o.shutdown());
  const g = asker(third.o, A);
  await third.o.handle(swipe('a@g.us', 'too late', 'u7', oldId, old));
  await until(() => third.to('a@g.us').some((l) => l.startsWith('↪️ לא נשלח: חלון התשובות')), 'the closed line');
  assert.deepEqual(third.to(DANA_JID), []);
  await sleep(30);
  assert.deepEqual(f.turns, []);
  assert.deepEqual(g.turns, []);
});

test('a relayed line in the requester\'s DM: a bare כן after it is not taken for the waiting preview', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  asker(s.o, D);
  await notifyDana(s, D, '111', 'first');
  turnOf(s.o, D, [['owner', '111']]);
  const { id } = await s.o.requestNotice(D, { targets: ['whatsapp:15551234999'], text: 'second' });
  await s.o.handle(fromDana('כן'));
  await until(() => s.to('111@s.whatsapp.net').some((l) => l.startsWith('↩️')), 'relayed into the DM');
  await s.o.handle({ platform: 'whatsapp', chat: '111@s.whatsapp.net', sender: '111', text: 'כן', isGroup: false, mentioned: false, media: [], at: at() });
  await sleep(50);
  assert.deepEqual(s.to('15551234999@s.whatsapp.net'), [], `notification ${id} not sent`);
  assert.ok(s.logs.some((l) => l.includes(`notify ${id} bare word not taken`) && l.includes('lines-after-the-preview')), s.logs.join('\n'));
});

test('the relayed line never reaches the agent: not in the posted-lines block, not in the export the dream and notes read; angelia export has it', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = asker(s.o, A);
  await notifyDana(s, A, 'u2', 'hi');
  await s.o.handle(fromDana('SECRET-WORDS'));
  await until(() => s.to('a@g.us').some((l) => l.includes('SECRET-WORDS')), 'relayed');
  await sleep(20); // the line's ids are kept once its post returned
  await s.o.handle(grp('a@g.us', 'what is new?', 'u2'));
  await until(() => f.turns.length === 1, 'a turn');
  assert.ok(!f.turns[0].includes('SECRET-WORDS'), f.turns[0]);
  assert.ok(f.turns[0].includes('Posted in this chat'), 'the block is there, with notify\'s own lines');
  const notes = new ChatNotes(join(s.dir, 'posted-lines.json'));
  assert.ok(!notes.sentOf(A).some((n) => n.text.includes('SECRET-WORDS')));
  assert.ok(!notes.unseen(A).notes.some((n) => n.text.includes('SECRET-WORDS')));
  const sessions = { version: 1, chats: {} } as unknown as Parameters<typeof exportChat>[1];
  assert.ok(!exportChat(s.cfg, sessions, A, { stateDir: s.dir }).some((r) => r.text.includes('SECRET-WORDS')), 'dream and session notes read this');
  const all = exportChat(s.cfg, sessions, A, { stateDir: s.dir, includeRelay: true });
  const row = all.find((r) => r.text.includes('SECRET-WORDS'));
  assert.equal(row?.source, `relay ${DANA_D}`);
});

test('over relay_per_hour: dropped, with one line to the chat', async (t) => {
  const s = setup({}, { notify: { relay_per_hour: 2 } }); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  for (const x of ['one', 'two', 'three', 'four']) await s.o.handle(fromDana(x));
  await sleep(80);
  const relayed = s.to('a@g.us').filter((l) => l.startsWith('↩️'));
  assert.equal(relayed.filter((l) => l.includes('┃')).length, 2);
  assert.equal(relayed.filter((l) => l.includes('יותר מ-2')).length, 1, relayed.join('\n'));
});

test('a send opens one window, for the recipient and the chat, with the send\'s message id', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  const w = rows(s.dir).filter((r) => r.answer === 'window');
  assert.equal(w.length, 1);
  assert.equal(w[0].recipient, DANA_D);
  assert.equal(w[0].chat, A);
  assert.equal(w[0].msgIds[0], s.ids.get('hi'));
});

test('a relayed line pushed out of posted-lines by other lines would be lost: relay lines have their own budget, and an answer to an old one still goes', async (t) => {
  const first = setup(); t.after(() => first.o.shutdown());
  await notifyDana(first, A, 'u2', 'hi');
  await first.o.handle(fromDana('OLD-SECRET'));
  await until(() => first.to('a@g.us').some((l) => l.includes('┃ OLD-SECRET')), 'relayed');
  await sleep(20); // the line's ids are kept once its post returned
  const old = first.to('a@g.us').find((l) => l.includes('┃ OLD-SECRET'))!;
  first.o.shutdown();
  // A busy chat: more job lines than the chat keeps.
  const notes = new ChatNotes(join(first.dir, 'posted-lines.json'));
  for (let k = 0; k < SENT_PER_CHAT + 10; k++) notes.add(A, null, `job line ${k}`, 'job daily');
  assert.equal(notes.sentOf(A).length, SENT_PER_CHAT, 'the agent-visible lines keep their budget');
  assert.equal(notes.sentOf(A, true).filter((n) => n.source.startsWith('relay ')).length, 1, 'the relayed line is still kept');
  const again = setup({ stateDir: first.dir }); t.after(() => again.o.shutdown());
  const f = asker(again.o, A);
  await again.o.handle(swipe('a@g.us', 'late answer', 'u7', first.ids.get(old)!, old));
  await until(() => again.to(DANA_JID).includes('late answer'), 'the answer');
  await sleep(20);
  assert.ok(!f.turns.some((x) => x.includes('OLD-SECRET')));
});

test('a reply to a ↩️ line of ours with no note (gone, or not kept yet): the quote never reaches a turn', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = asker(s.o, A);
  const quoted = `↩️ ${HE_WHO} השיב/ה:\n┃ NO-NOTE-SECRET\n┗`;
  await s.o.handle(swipe('a@g.us', 'what did she say?', 'u7', 'unknown-id', quoted));
  await until(() => f.turns.length >= 1, 'the turn');
  assert.ok(f.turns[0].includes('what did she say?'));
  assert.ok(!f.turns.some((x) => x.includes('NO-NOTE-SECRET')), f.turns[0]);
});

test('a file with a caption from the recipient: the caption is said to be not passed on, and its text is not shown', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  await s.o.handle(fromDana('CAPTION-TEXT', { mediaNotFetched: true, mediaKind: 'image' }));
  await until(() => s.to('a@g.us').some((l) => l.startsWith('↩️')), 'the media line');
  assert.equal(s.to('a@g.us').at(-1), `↩️ ${HE_WHO} שלח/ה תמונה עם כיתוב; התוכן והכיתוב לא מועברים.`);
});

test('an answer with no text once the tag is out, or one too long: one line, nothing sent', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  await s.o.handle(fromDana('ok'));
  await until(() => s.to('a@g.us').some((l) => l.startsWith('↩️')), 'relayed');
  await sleep(20); // the line's ids are kept once its post returned
  const line = s.to('a@g.us').find((l) => l.startsWith('↩️'))!;
  const n = s.to(DANA_JID).length;
  await s.o.handle(swipe('a@g.us', '@bot', 'u7', s.ids.get(line)!, line, { botMentions: ['@bot'] }));
  await until(() => s.to('a@g.us').includes('↪️ לא נשלח: בתשובה אין טקסט.'), 'the empty line');
  await s.o.handle(swipe('a@g.us', 'x'.repeat(4001), 'u7', s.ids.get(line)!, line));
  await until(() => s.to('a@g.us').includes('↪️ לא נשלח אל Dana: תשובה יכולה להכיל עד 4000 תווים.'), 'the too-long line');
  assert.equal(s.to(DANA_JID).length, n);
});

test('a relayed line longer than one WhatsApp message: cut to fit one, the cut counted; a reply to it with no note has no recipient text', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = asker(s.o, A);
  await notifyDana(s, A, 'u2', 'hi');
  const before = s.to('a@g.us').length;
  await s.o.handle(fromDana('LONG-SECRET ' + 'x'.repeat(3988)));
  await until(() => s.to('a@g.us').some((l) => l.startsWith('↩️')), 'relayed');
  await sleep(30);
  const posted = s.to('a@g.us').slice(before);
  assert.equal(posted.length, 1, posted.map((l) => l.slice(0, 40)).join(' | '));
  assert.ok(posted[0].length <= 3500, String(posted[0].length));
  assert.match(posted[0], /┗ עוד \d+ תווים לא מוצגים$/);
  // WhatsApp may give the quote back without the emoji's variation selector: still taken for a relayed line.
  await s.o.handle(swipe('a@g.us', 'what did she say?', 'u7', 'unknown-id', posted[0].replace('\uFE0F', '')));
  await until(() => f.turns.length >= 1, 'the turn');
  assert.ok(!f.turns.some((x) => x.includes('LONG-SECRET') || x.includes('xxxxxxxxxx')), f.turns[0].slice(0, 400));
});

test('the chat of the request lost its route: the recipient\'s DM goes the unmatched way, nothing relayed', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  s.cfg.routes.splice(s.cfg.routes.findIndex((r) => r.chat === 'a@g.us'), 1);
  const before = s.sent.length;
  await s.o.handle(fromDana('still there?'));
  await sleep(30);
  assert.equal(s.sent.length, before);
  assert.ok(s.logs.some((l) => l.includes(DANA_D) && l.includes('reason=unmatched')), s.logs.join('\n'));
});

test('notify.enabled turned off for the profile: no relay in, and a reply to an old relayed line is not sent', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = asker(s.o, A);
  await notifyDana(s, A, 'u2', 'hi');
  await s.o.handle(fromDana('ok'));
  await until(() => s.to('a@g.us').some((l) => l.startsWith('↩️')), 'relayed');
  await sleep(20);
  const line = s.to('a@g.us').find((l) => l.startsWith('↩️'))!;
  s.cfg.profiles.m.notify!.enabled = false;
  const before = s.to('a@g.us').length;
  await s.o.handle(fromDana('OFF-SECRET'));
  await sleep(30);
  assert.ok(!s.to('a@g.us').some((l) => l.includes('OFF-SECRET')));
  assert.ok(s.logs.some((l) => l.includes(DANA_D) && l.includes('reason=unmatched')), s.logs.join('\n'));
  const n = s.to(DANA_JID).length;
  await s.o.handle(swipe('a@g.us', 'answer', 'u7', s.ids.get(line)!, line));
  await until(() => s.to('a@g.us').length > before, 'the closed line');
  assert.match(s.to('a@g.us').at(-1)!, /^↪️ לא נשלח: חלון התשובות/);
  assert.equal(s.to(DANA_JID).length, n);
  assert.deepEqual(f.turns, []);
});

test('a recipient who is an onboard owner: the DM is not relayed, it goes the unmatched way (connect, onboard)', async (t) => {
  const s = setup({}, {}, { onboard: { owners: [DANA_D] } }); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  const before = s.sent.length;
  await s.o.handle(fromDana('OWNER-TEXT'));
  await sleep(30);
  assert.equal(s.sent.length, before);
  assert.ok(!s.logs.some((l) => l.includes('relay key=')), s.logs.join('\n'));
  assert.ok(s.logs.some((l) => l.includes('reason=unmatched')), s.logs.join('\n'));
  // The same owner by @lid, when onboard.owners lists the phone: by lidFor, and by samePerson.
  s.lids[DANA_D] = DANA_LID;
  await s.o.handle({ ...fromDana('OWNER-BY-LID'), chat: `${DANA_LID}@lid`, sender: DANA_LID });
  delete s.lids[DANA_D];
  s.alias.set('15551112223334', DANA_D);
  await s.o.handle({ ...fromDana('OWNER-BY-ALIAS'), chat: '15551112223334@lid', sender: '15551112223334' });
  await sleep(30);
  assert.equal(s.sent.length, before);
  assert.ok(!s.logs.some((l) => l.includes('relay key=')), s.logs.join('\n'));
});

test('an owner listed by phone who writes by lid from an unrouted DM: the onboard path runs, not the relay, not a drop', async (t) => {
  const onboarded: string[] = [];
  const onboard = (i: Inbound) => { onboarded.push(i.chat); throw new Error('stub onboarding'); };
  const s = setup({ onboard }, { unmatched: 'onboard' }, { onboard: { owners: [DANA_D] } }); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  s.lids[DANA_D] = DANA_LID;
  await s.o.handle({ ...fromDana('BY-LID'), chat: `${DANA_LID}@lid`, sender: DANA_LID });
  await sleep(30);
  assert.deepEqual(onboarded, [`${DANA_LID}@lid`]);
  assert.ok(!s.logs.some((l) => l.includes('unmatched-not-owner') || l.includes('relay key=')), s.logs.join('\n'));
  assert.ok(!s.to('a@g.us').some((l) => l.includes('BY-LID')));
});

test('two relay answers in a row keep the notify gap between them', async (t) => {
  const GAP = 150;
  const s = setup({ noticeGapMs: GAP }); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  await s.o.handle(fromDana('ok'));
  await until(() => s.to('a@g.us').some((l) => l.startsWith('↩️')), 'relayed');
  await sleep(20); // the line's ids are kept once its post returned
  const line = s.to('a@g.us').find((l) => l.startsWith('↩️'))!;
  await s.o.handle(swipe('a@g.us', 'first answer', 'u7', s.ids.get(line)!, line));
  await s.o.handle(swipe('a@g.us', 'second answer', 'u7', s.ids.get(line)!, line));
  await until(() => s.to(DANA_JID).includes('second answer'), 'both answers', 3000);
  const at = (text: string) => s.sent.find((x) => x.chat === DANA_JID && x.text === text)!.at;
  assert.ok(at('first answer') - at('hi') >= GAP - 5, 'the gap after the notification');
  assert.ok(at('second answer') - at('first answer') >= GAP - 5, 'the gap between the answers');
});
