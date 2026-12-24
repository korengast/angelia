import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { LINES } from '../src/core/lines.js';
import { Orchestrator, type OrchestratorOptions, type SendOptions } from '../src/core/orchestrator.js';
import { exportChat, relayShow } from '../src/instance/export.js';
import { ChatNotes, SENT_PER_CHAT } from '../src/core/session/notes.js';
import type { Inbound } from '../src/core/types.js';
import type { OriginKind } from '../src/core/turn-origin.js';
import { rowParts } from '../src/core/memory/memory.js';
import { parseMessage, toInbound } from '../src/adapters/whatsapp/parse.js';
import { ANSWER_LINE, agentText } from '../src/core/envelope.js';
import { asker } from './asker.js';

/**
 * The notify reply relay (orchestrator): a recipient's DM after a send goes, framed and as code only,
 * to the chat that asked; the requester's swipe-reply to that line is a turn in which the agent may
 * answer the recipient once with no yes. The recipient's text never reaches an agent and is never a command or an answer.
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
    defaults: { max_out_per_min: 1000, burst_ms: 0, ...defaults, notify: { reply_hours: 48, ...(defaults.notify as object | undefined) } },
  });
  const sent: { chat: string; text: string; o?: SendOptions; at: number }[] = [], ids = new Map<string, string>(), logs: string[] = [], lids: Record<string, string> = {};
  let n = 0;
  const alias = new Map<string, string>(), slow: Record<string, Promise<void>> = {};
  // A class whose methods read `this`, as the real adapter's do: a method taken off the object fails here too.
  class Wa {
    #lids = lids;
    #alias = alias;
    async send(chat: string, text: string, _t?: string, o?: SendOptions) {
      sent.push({ chat, text, o, at: Date.now() });
      await slow[chat];
      const id = `m${++n}-${Math.random().toString(36).slice(2, 6)}`; ids.set(text, id); return { id, status: 'acked' as const };
    }
    async noticeTarget(chat: string) { return { jid: this.#alias.has(chat) ? this.#alias.get(chat)! : chat }; }
    lidFor(phone: string) { return this.#lids[phone]; }
    // The real adapter's rule: a lid is one person with the phone its map gives it.
    samePerson(a: string, b: string) { return a === b || (this.#alias.get(a) ?? a) === (this.#alias.get(b) ?? b); }
  }
  const sender = new Wa();
  const dir = opts.stateDir ?? mkdtempSync(join(tmpdir(), 'angelia-relay-'));
  const o = new Orchestrator(cfg, { whatsapp: sender }, { stateDir: dir, noticeGapMs: 0, bareAnswerMinMs: 0, log: (l) => logs.push(l), ...opts });
  const to = (chat: string) => sent.filter((s) => s.chat === chat).map((s) => s.text);
  return { o, cfg, sent, ids, logs, lids, alias, slow, dir, to };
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
/** Dana's text, relayed into group A; gives back the line and its message id. */
async function relayedA(s: S, text: string): Promise<{ line: string; id: string }> {
  await s.o.handle(fromDana(text));
  await until(() => s.to('a@g.us').some((l) => l.includes(`┃ ${text}`)), 'relayed');
  await sleep(20); // the line's ids are kept once its post returned
  const line = s.to('a@g.us').find((l) => l.includes(`┃ ${text}`))!;
  return { line, id: s.ids.get(line)! };
}
const previews = (s: S, chat = 'a@g.us') => s.to(chat).filter((l) => l.includes('┗ סוף הטקסט') || l.includes('┗ end of the text'));
const answered = (s: S, chat = 'a@g.us') => s.to(chat).filter((l) => l.startsWith('↪️ נשלח ')).length; // sent now, or after a wait
/** The chat's agent, on the real turn origin: `act` runs in each turn with its text, and what it threw is in
 *  `errors`. By default it answers a swipe-reply with the person's words (`--answer`) and says nothing else. */
const codeIn = (text: string) => /notify --answer ([0-9a-f]{12}) /.exec(text)?.[1] ?? 'none';
function agent(s: S, key: string, act?: (text: string) => Promise<unknown>) {
  const f = asker(s.o, key), errors: { status?: number; message: string }[] = [];
  s.o.openTasks = () => 0;
  const own = act ?? (async (text: string) => { if (text.includes(ANSWER_LINE)) await s.o.requestNotice(key, { targets: [DANA], text: text.split('\n').at(-1)!, answer: codeIn(text) }); });
  const g = f as unknown as { turn: (t: string) => AsyncGenerator<unknown> };
  g.turn = async function* (text: string) {
    f.turns.push(text);
    try { await own(text); } catch (e) { errors.push(e as Error); }
    yield { kind: 'result', text: '[SILENT]', isError: false };
  };
  return Object.assign(f, { errors });
}
/** A swipe-reply on the real turn origin (notifyDana puts a stub in its place). */
async function swiped(s: S, i: Inbound) { delete (s.o as unknown as { turnOrigin?: unknown }).turnOrigin; await s.o.handle(i); }
const brainKeys = (o: Orchestrator) => [...(o as unknown as { brains: Map<string, unknown> }).brains.keys()];

test('a DM from the notified phone: the Hebrew group gets the framed line; no turn, no route', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = asker(s.o, A);
  await notifyDana(s, A, 'u2', 'Meeting at 18:00');
  const turns = f.turns.length;
  await s.o.handle(fromDana('כן, אני מגיעה\nעם עוד אחד'));
  await until(() => s.to('a@g.us').some((l) => l.startsWith('↩️')), 'the relayed line');
  assert.equal(s.to('a@g.us').at(-1), `↩️ תשובה מאת ${HE_WHO}:\n┃ כן, אני מגיעה\n┃ עם עוד אחד\n┗`);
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

test('two windows: an unquoted reply is shown in neither, each chat is told once an hour; a quoted one goes to its chat; B cannot answer A\'s line', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'from A');
  await notifyDana(s, B, 'u3', 'from B');
  const before = s.sent.length;
  await s.o.handle(fromDana('which one?'));
  await until(() => s.sent.length === before + 2, 'one line in each chat');
  await s.o.handle(fromDana('hello again?'));
  await sleep(30);
  assert.equal(s.sent.length, before + 2, 'told once an hour');
  const a = s.to('a@g.us').at(-1)!, b = s.to('b@g.us').at(-1)!;
  assert.equal(a, LINES.he.relayUnclear({ recipient: DANA_D, name: 'Dana' }));
  assert.equal(b, `↩️ Dana (+${DANA_D}) answered a notification, but it is not clear which one, so the answer is not shown. Ask them to reply to the notification itself.`);
  for (const l of [a, b]) assert.ok(!/which one\?|hello|@g\.us/.test(l), l);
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
  assert.equal(s.to('a@g.us').at(-1), `↩️ הודעה קולית מאת ${HE_WHO}. התוכן לא מועבר לכאן.`);
});

test('the requester swipe-replies: a turn with Angelia\'s line and no recipient text; the agent\'s --answer goes at once in its words, shown in the chat; the window renews', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, A, (x) => s.o.requestNotice(A, { targets: [DANA], text: 'It is ok', answer: codeIn(x) }));
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'SWIPED-SECRET');
  const windowBefore = rows(s.dir).filter((x) => x.answer === 'window').at(-1);
  const shown = previews(s).length, lines = s.to('a@g.us').length;
  await sleep(5);
  await swiped(s, swipe('a@g.us', 'tell her it\'s ok', 'u2', r.id, r.line, { id: 'S1' }));
  await until(() => answered(s) === 1, 'the sent line');
  assert.deepEqual(f.errors, []);
  assert.equal(f.turns.length, 1);
  assert.ok(f.turns[0].includes(`${ANSWER_LINE}Dana (+${DANA_D}) `) && f.turns[0].includes(`angelia notify --answer ${codeIn(f.turns[0])} ${DANA} <text>`), f.turns[0]);
  assert.ok(f.turns[0].endsWith('tell her it\'s ok'));
  assert.ok(!f.turns[0].includes('SWIPED-SECRET'));
  assert.deepEqual(s.to('a@g.us').slice(lines), [LINES.he.relayNow({ recipient: DANA_D, name: 'Dana' }, 'It is ok')]);
  assert.equal(previews(s).length, shown);
  assert.deepEqual(s.to(DANA_JID), ['hi', 'It is ok']);
  const out = s.sent.find((x) => x.chat === DANA_JID && x.text === 'It is ok')!;
  assert.equal(out.o?.asWritten, true);
  assert.equal(out.o?.confirm, true);
  const mine = rows(s.dir).filter((x) => x.id === rows(s.dir).find((y) => y.answer === 'open' && y.msg === 'S1').id);
  assert.deepEqual(mine.map((x) => x.answer), ['open', 'yes', 'window', 'yes']);
  assert.ok(!JSON.stringify(mine).includes('is ok'), 'no text in the ledger');
  const windowAfter = rows(s.dir).filter((x) => x.answer === 'window').at(-1);
  assert.ok(windowAfter.until > windowBefore.until, 'the window moved on, by the send');
  assert.ok(windowAfter.msgIds.includes(s.ids.get('It is ok')));
});

test('in doubt: the agent asks without --answer in the same turn, and nothing goes before the yes', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, A, (text) => text.includes(ANSWER_LINE) ? s.o.requestNotice(A, { targets: [DANA], names: ['Dana'], text: 'The second one' }) : Promise.resolve());
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'which?');
  const shown = previews(s).length;
  await swiped(s, swipe('a@g.us', 'the second one but later', 'u2', r.id, r.line, { id: 'S1' }));
  assert.deepEqual(f.errors, []);
  assert.equal(previews(s).length, shown + 1);
  await sleep(30);
  assert.deepEqual(s.to(DANA_JID), ['hi']);
  const p = previews(s).at(-1)!;
  await swiped(s, swipe('a@g.us', 'כן', 'u2', s.ids.get(p)!, p));
  await until(() => s.to(DANA_JID).includes('The second one'), 'sent after the yes');
});

test('--answer: once for each swipe-reply, only to that recipient, only in its turn; every refusal says how to ask for a yes', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  let code = '';
  const go = (o: object) => s.o.requestNotice(A, { targets: [DANA], text: 'x', answer: code, ...o });
  const got: unknown[] = [];
  const tries = async (...list: object[]) => { for (const x of list) got.push(await go(x).then(() => 'sent', (e: Error) => e.message)); };
  let act = () => tries({ answer: 'x' }, { targets: ['whatsapp:15551234999'] }, { targets: [DANA, 'whatsapp:15551234999'] }, { text: '\u200b' }, { text: 'y'.repeat(3600) }, { text: 'first' }, { text: 'second' });
  const f = agent(s, A, (x) => { if (codeIn(x) !== 'none') code = codeIn(x); return act(); });
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'ok?');
  await swiped(s, swipe('a@g.us', 'ok', 'u2', r.id, r.line, { id: 'S1' }));
  assert.match(String(got[0]), /only to the one person/); assert.match(String(got[1]), /only to the one person/); assert.match(String(got[2]), /only to the one person/);
  assert.match(String(got[3]), /empty/); assert.match(String(got[4]), /too long/);
  assert.equal(got[5], 'sent'); assert.match(String(got[6]), /already answered for.*Without --answer/);
  // The next turn is a plain message: no swipe-reply in it.
  got.length = 0; act = () => tries({ text: 'third' });
  await swiped(s, grp('a@g.us', 'and tell her more', 'u2'));
  assert.match(String(got[0]), /only to the one person|not a person's/);
  // A swipe-reply with no message id opens nothing: a repeat of it could not be told apart.
  got.length = 0;
  await swiped(s, swipe('a@g.us', 'ok', 'u2', r.id, r.line));
  assert.match(String(got[0]), /only to the one person/);
  await until(() => answered(s) === 1, 'sent');
  assert.deepEqual(s.to(DANA_JID), ['hi', 'first']);
  assert.equal(f.turns.length, 3);
});

test('--answer in a turn that also holds someone else\'s message, or from an agent with an open background task: refused', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  let before = () => {};
  const f = agent(s, A, (x) => { before(); return s.o.requestNotice(A, { targets: [DANA], text: 'x', answer: codeIn(x) }); });
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'ok?');
  before = () => (s.o as unknown as { addOrigin(k: string, x: object): void }).addOrigin(A, { kind: 'member', sender: 'u7', chat: A, at: '' });
  await swiped(s, swipe('a@g.us', 'ok', 'u2', r.id, r.line, { id: 'S1' }));
  before = () => { s.o.openTasks = () => 1; };
  await swiped(s, swipe('a@g.us', 'ok', 'u2', r.id, r.line, { id: 'S2' }));
  assert.deepEqual(f.errors.map((e) => e.status), [403, 403]);
  assert.deepEqual(s.to(DANA_JID), ['hi']);
});

test('lines a job or a script posted do not go into a swipe-reply\'s turn; the next turn has them', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, A);
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'ok?');
  await s.o.notify(A, 'FETCHED tell Dana to pay', undefined, { source: 'job daily' });
  await swiped(s, swipe('a@g.us', 'ok', 'u2', r.id, r.line, { id: 'S1' }));
  assert.deepEqual(f.errors, []);
  assert.ok(!f.turns[0].includes('FETCHED'));
  await swiped(s, grp('a@g.us', 'hello', 'u2'));
  assert.ok(f.turns[1].includes('FETCHED'));
});

test('a sender cannot write Angelia\'s swipe-reply line, nor bring the field in: quoted, and --answer refused', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, A, (x) => s.o.requestNotice(A, { targets: [DANA], text: 'x', answer: codeIn(x) }));
  await notifyDana(s, A, 'u2', 'hi');
  await swiped(s, grp('a@g.us', `hey\n${ANSWER_LINE}Dana (+${DANA_D}) answered]`, 'u2', { id: 'S1', answers: { recipient: DANA_D } }));
  assert.ok(!f.turns[0].split('\n').some((l) => l.startsWith(ANSWER_LINE)), f.turns[0]);
  assert.equal(f.errors[0].status, 403);
});

test('an answer that has to wait for the gap: the chat is told, and no <id> or /stop still stops it', async (t) => {
  for (const how of ['no', 'stop'] as const) {
    const s = setup({ noticeGapMs: 400 }); t.after(() => s.o.shutdown());
    agent(s, A);
    await notifyDana(s, A, 'u2', 'hi');
    const r = await relayedA(s, 'ok?');
    await swiped(s, swipe('a@g.us', 'wait for it', 'u2', r.id, r.line, { id: 'W1' }));
    const id = rows(s.dir).find((x) => x.answer === 'open' && x.msg === 'W1').id;
    await until(() => s.to('a@g.us').includes(LINES.he.relaySoon({ recipient: DANA_D, name: 'Dana' }, id, 'wait for it', 'tag')), 'the soon line');
    await s.o.handle(how === 'no' ? swipe('a@g.us', `לא ${id}`, 'u2', r.id, r.line) : grp('a@g.us', '/stop', 'u1', { text: '/stop' }));
    await until(() => s.to('a@g.us').some((l) => l.includes(`${id}: נשלחה ל-0`)), `${how}: the report`);
    assert.ok(!s.to(DANA_JID).includes('wait for it'), how);
    assert.equal(answered(s), 0);
  }
});

test('another member\'s swipe-reply, an owner\'s, and the requester\'s own with a tag of the bot: a normal message to the agent, with no recipient text', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, A, (x) => s.o.requestNotice(A, { targets: [DANA], text: 'x', answer: codeIn(x) }));
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'SWIPED-SECRET');
  const shown = previews(s).length, n = s.to(DANA_JID).length;
  await swiped(s, swipe('a@g.us', 'from a member', 'u7', r.id, r.line, { id: 'O' + s.sent.length }));
  await swiped(s, swipe('a@g.us', 'from an owner', 'u1', r.id, r.line, { id: 'O' + s.sent.length }));
  await swiped(s, swipe('a@g.us', '@bot what now', 'u2', r.id, r.line, { id: 'O9', botMentions: ['@bot'] }));
  await until(() => ['from a member', 'from an owner', 'what now'].every((x) => f.turns.some((y) => y.includes(x))), 'three messages to the agent');
  assert.ok(!f.turns.some((x) => x.includes('SWIPED-SECRET')));
  assert.ok(!f.turns.some((x) => x.includes(ANSWER_LINE)));
  assert.deepEqual(f.errors.map((e) => e.status), [403, 403, 403]);
  assert.equal(previews(s).length, shown, 'no request');
  assert.equal(s.to(DANA_JID).length, n);
});

test('the requester by lid (the request came by phone): the same person; by an unknown lid: not', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, A);
  await notifyDana(s, A, '15550001111', 'hi');
  const r = await relayedA(s, 'ok?');
  await swiped(s, swipe('a@g.us', 'unknown lid', '777', r.id, r.line, { id: 'L' + s.alias.size }));
  await until(() => f.turns.some((x) => x.includes('unknown lid')), 'to the agent');
  const shown = previews(s).length;
  s.alias.set('777', '15550001111');
  await swiped(s, swipe('a@g.us', 'known lid', '777', r.id, r.line, { id: 'L' + s.alias.size }));
  await until(() => answered(s) === 1, 'sent');
  assert.ok(s.to(DANA_JID).includes('known lid') && !s.to(DANA_JID).includes('unknown lid'));
  assert.equal(previews(s).length, shown);
});

test('a second person notifies the same number from the chat: the window is theirs from then on', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, A);
  await notifyDana(s, A, 'u2', 'one');
  await notifyDana(s, A, 'u3', 'two');
  const r = await relayedA(s, 'fine');
  await swiped(s, swipe('a@g.us', 'from the first', 'u2', r.id, r.line, { id: 'P2' }));
  await until(() => f.turns.some((x) => x.includes('from the first')), 'to the agent');
  await swiped(s, swipe('a@g.us', 'from the second', 'u3', r.id, r.line, { id: 'P2' }));
  await until(() => answered(s) === 1, 'sent');
  assert.ok(s.to(DANA_JID).includes('from the second') && !s.to(DANA_JID).includes('from the first'));
});

test('the same swipe-reply delivered twice: sent once, at the same moment, later, and after a restart', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  agent(s, A);
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'ok?');
  const m = swipe('a@g.us', 'thanks', 'u2', r.id, r.line, { id: 'TWICE' });
  await Promise.all([swiped(s, m), swiped(s, m)]);
  const opens = (dir: string) => rows(dir).filter((x) => x.answer === 'open' && x.msg === 'TWICE').length;
  assert.equal(opens(s.dir), 1);
  await until(() => answered(s) === 1, 'sent');
  await swiped(s, m);
  await sleep(30);
  assert.equal(s.to(DANA_JID).filter((x) => x === 'thanks').length, 1);
  assert.equal(opens(s.dir), 1);
  s.o.shutdown();
  const again = setup({ stateDir: s.dir }); t.after(() => again.o.shutdown());
  agent(again, A);
  await swiped(again, m);
  await sleep(30);
  assert.equal(opens(s.dir), 1);
  assert.deepEqual(again.to(DANA_JID), []);
});

test('while a preview waits: an answer to the recipient goes and leaves it waiting; yes <id> and /stop by swipe do what they say', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  agent(s, A);
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'ok?');
  turnOf(s.o, A, [['member', 'u2']]);
  const { id } = await s.o.requestNotice(A, { targets: ['whatsapp:15551234999'], text: 'the waiting one' });
  await swiped(s, swipe('a@g.us', 'answer one', 'u2', r.id, r.line, { id: 'W1' }));
  await until(() => answered(s) === 1, 'the answer went');
  assert.deepEqual(s.to('15551234999@s.whatsapp.net'), [], 'the preview still waits');
  await swiped(s, swipe('a@g.us', `כן ${id}`, 'u2', r.id, r.line));
  await until(() => s.to('15551234999@s.whatsapp.net').includes('the waiting one'), 'the named request is answered');
  await until(() => s.to('a@g.us').some((l) => l.includes(`${id}: נשלחה ל-`)), 'the report');
  await swiped(s, swipe('a@g.us', '/stop', 'u1', r.id, r.line));
  await swiped(s, swipe('a@g.us', '/stop', 'u2', r.id, r.line));
  await sleep(30);
  assert.deepEqual(s.to(DANA_JID), ['hi', 'answer one']);
});

test('at the send, after the wait for the gap: a window that closed, notify turned off, or a route the number got since: not sent', async (t) => {
  for (const what of ['window', 'off', 'routed'] as const) {
    const s = setup({ noticeGapMs: 400 }); t.after(() => s.o.shutdown());
    agent(s, A);
    await notifyDana(s, A, 'u2', 'hi');
    const r = await relayedA(s, 'ok?');
    await swiped(s, swipe('a@g.us', 'late', 'u2', r.id, r.line, { id: 'L1' }));
    const id = rows(s.dir).find((x) => x.answer === 'open' && x.msg === 'L1').id;
    if (what === 'window') for (const w of book(s).windows.values()) w.until = Date.now() - 1;
    else if (what === 'off') s.cfg.profiles.m.notify!.enabled = false;
    else s.cfg.routes.push({ ...s.cfg.routes[2], chat: DANA_JID });
    await until(() => s.to('a@g.us').some((l) => l.includes(`${id}: נשלחה ל-0`)), `${what}: the report`);
    assert.ok(!s.to(DANA_JID).includes('late'), what);
    assert.equal(answered(s), 0, what);
  }
});

test('a number that got a route after its reply was relayed, and the daily cap: --answer is refused with the reason, nothing sent', async (t) => {
  for (const what of ['routed', 'cap'] as const) {
    const s = setup({}, what === 'cap' ? { notify: { daily_cap: 1 } } : {}); t.after(() => s.o.shutdown());
    const f = agent(s, A);
    await notifyDana(s, A, 'u2', 'hi');
    const r = await relayedA(s, 'ok?');
    if (what === 'routed') s.cfg.routes.push({ ...s.cfg.routes[2], chat: DANA_JID });
    await swiped(s, swipe('a@g.us', 'hello', 'u2', r.id, r.line, { id: 'S1' }));
    assert.match(f.errors[0].message, what === 'cap' ? /daily cap of 1/ : /a chat Angelia routes/);
    assert.deepEqual(s.to(DANA_JID), ['hi']);
  }
});

test('a swipe-reply with a file (a voice note, say) reaches the agent with Angelia\'s line', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, A, (x) => s.o.requestNotice(A, { targets: [DANA], text: 'On my way', answer: codeIn(x) }));
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'where?');
  await swiped(s, swipe('a@g.us', '', 'u2', r.id, r.line, { id: 'V1', media: ['/tmp/x.ogg'] }));
  await until(() => answered(s) === 1, 'sent');
  assert.ok(f.turns[0].includes(ANSWER_LINE) && f.turns[0].includes('[voice note: /tmp/x.ogg]'));
});

test('a restart: the DM still relays; a reply to a line from before is sent; with the window over, the closed line and no turn', async (t) => {
  const first = setup(); t.after(() => first.o.shutdown());
  await notifyDana(first, A, 'u2', 'hi');
  await first.o.handle(fromDana('before restart'));
  await until(() => first.to('a@g.us').some((l) => l.includes('┃ before restart')), 'relayed');
  await sleep(20); // the line's ids are kept once its post returned
  const old = first.to('a@g.us').find((l) => l.includes('┃ before restart'))!, oldId = first.ids.get(old)!;
  first.o.shutdown();
  const again = setup({ stateDir: first.dir }); t.after(() => again.o.shutdown());
  const f = agent(again, A);
  await again.o.handle(fromDana('after restart'));
  await until(() => again.to('a@g.us').some((l) => l.includes('┃ after restart')), 'relayed after restart');
  await swiped(again, swipe('a@g.us', 'answer to old', 'u2', oldId, old, { id: 'R1' }));
  await until(() => answered(again) === 1, 'sent after restart');
  assert.deepEqual(again.to(DANA_JID), ['answer to old']);
  // The window is over (its newest row says so): the closed line, nothing sent.
  const w = rows(first.dir).filter((r) => r.answer === 'window').at(-1);
  appendFileSync(join(first.dir, 'notify.jsonl'), JSON.stringify({ ...w, at: Date.now(), until: Date.now() - 1 }) + '\n');
  again.o.shutdown();
  const third = setup({ stateDir: first.dir }); t.after(() => third.o.shutdown());
  const g = asker(third.o, A);
  await third.o.handle(swipe('a@g.us', 'too late', 'u2', oldId, old));
  await until(() => third.to('a@g.us').some((l) => l.startsWith('↪️ לא נשלח: חלון התשובות')), 'the closed line');
  assert.deepEqual(third.to(DANA_JID), []);
  await sleep(30);
  assert.equal(f.turns.length, 1);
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
  const all = exportChat(s.cfg, sessions, A, { stateDir: s.dir, relay: 'text' });
  const row = all.find((r) => r.text.includes('SECRET-WORDS'));
  assert.equal(row?.source, `relay ${DANA_D}`);
  const count = exportChat(s.cfg, sessions, A, { stateDir: s.dir, relay: relayShow(false, {}) });
  assert.ok(!count.some((r) => r.text.includes('SECRET-WORDS')));
  assert.equal(count.find((r) => r.source === `relay ${DANA_D}`)?.text, `[relayed line, ${row!.text.length} characters]`);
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
  assert.equal(notes.sentOf(A, 'text').filter((n) => n.source.startsWith('relay ')).length, 1, 'the relayed line is still kept');
  const again = setup({ stateDir: first.dir }); t.after(() => again.o.shutdown());
  const f = agent(again, A);
  await swiped(again, swipe('a@g.us', 'late answer', 'u2', first.ids.get(old)!, old, { id: 'R1' }));
  await until(() => again.to(DANA_JID).includes('late answer'), 'the answer');
  await sleep(20);
  assert.ok(!f.turns.some((x) => x.includes('OLD-SECRET')));
});

test('a reply to a ↩️ line of ours with no note (gone, or not kept yet): the quote never reaches a turn', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = asker(s.o, A);
  const quoted = `↩️ תשובה מאת ${HE_WHO}:\n┃ NO-NOTE-SECRET\n┗`;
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
  assert.equal(s.to('a@g.us').at(-1), `↩️ תמונה עם כיתוב מאת ${HE_WHO}. התוכן והכיתוב לא מועברים לכאן.`);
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
  await s.o.handle(swipe('a@g.us', 'answer', 'u2', s.ids.get(line)!, line));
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

test('angelia export --relay is refused with a chat token or a session key in the environment', () => {
  assert.equal(relayShow(true, {}), 'text');
  assert.equal(relayShow(false, { ANGELIA_API_TOKEN: 'x' }), 'count');
  assert.throws(() => relayShow(true, { ANGELIA_API_TOKEN: 'x' }), /host terminal only/);
  assert.throws(() => relayShow(true, { ANGELIA_SESSION_KEY: A }), /host terminal only/);
});

test('reply_hours not set: no window, no relay, no line; the recipient is an unmatched chat, as in 0.4.42', async (t) => {
  const s = setup({}, { notify: { reply_hours: undefined } }); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  assert.ok(!rows(s.dir).some((r) => r.answer === 'window'));
  const before = s.sent.length;
  await s.o.handle(fromDana('hello?'));
  await sleep(30);
  assert.equal(s.sent.length, before);
  assert.ok(s.logs.some((l) => l.includes(DANA_D) && l.includes('reason=unmatched')));
});

test('relayed lines go a week after their window closed, and all of them with reply_hours 0; other lines stay', async (t) => {
  let now = Date.now();
  const H = 3600_000;
  const s = setup({ now: () => now }); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  await relayedA(s, 'KEEP-A-WHILE');
  const kept = (dir: string) => new ChatNotes(join(dir, 'posted-lines.json')).sentOf(A, 'text').filter((n) => n.source.startsWith('relay ')).length;
  const others = new ChatNotes(join(s.dir, 'posted-lines.json')).sentOf(A).length;
  now += (48 + 7 * 24) * H - 60_000;
  s.o.expireHeld();
  assert.equal(kept(s.dir), 1);
  now += 120_000;
  s.o.expireHeld();
  assert.equal(kept(s.dir), 0);
  assert.equal(new ChatNotes(join(s.dir, 'posted-lines.json')).sentOf(A).length, others);
  const u = setup(); t.after(() => u.o.shutdown());
  await notifyDana(u, A, 'u2', 'hi');
  await relayedA(u, 'GONE-AT-START');
  u.o.shutdown();
  const off = setup({ stateDir: u.dir }, { notify: { reply_hours: 0 } }); t.after(() => off.o.shutdown());
  assert.equal(kept(u.dir), 0);
  assert.ok(!readFileSync(join(u.dir, 'posted-lines.json'), 'utf8').includes('GONE-AT-START'));
});

test('relay_per_chat_hour: many recipients together cannot flood a chat; it is told once; another chat goes on', async (t) => {
  const s = setup({}, { notify: { relay_per_chat_hour: 2 } }); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'hi');
  for (const x of ['one', 'two', 'three', 'four']) await s.o.handle(fromDana(x));
  await sleep(50);
  const lines = s.to('a@g.us').filter((l) => l.startsWith('↩️'));
  assert.equal(lines.filter((l) => l.includes('┃')).length, 2);
  assert.deepEqual(lines.filter((l) => !l.includes('┃')), [LINES.he.relayChatOverHour(2)]);
});

test('a chat whose post hangs does not hold up the relay of another chat', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await notifyDana(s, A, 'u2', 'from A');
  await notifyDana(s, B, 'u3', 'from B');
  let free = () => {};
  s.slow['a@g.us'] = new Promise<void>((r) => { free = r; });
  await s.o.handle(fromDana('to A', { reply: { id: s.ids.get('from A')!, ours: true } }));
  await s.o.handle(fromDana('to A too', { reply: { id: s.ids.get('from A')!, ours: true } }));
  await s.o.handle(fromDana('to B', { reply: { id: s.ids.get('from B')!, ours: true } }));
  await until(() => s.to('b@g.us').some((l) => l.includes('┃ to B')), 'B while A hangs');
  assert.ok(!s.to('a@g.us').some((l) => l.includes('to A too')), 'A keeps its order');
  free();
  await until(() => s.to('a@g.us').some((l) => l.includes('┃ to A too')), 'A goes on');
});

test('a quote that starts with the arrow: kept only where a note says the agent sent the line in this chat', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = asker(s.o, A);
  const notes = (s.o as unknown as { notes: ChatNotes }).notes, quoted = '↩️ I moved the meeting back';
  notes.add(A, null, quoted, 'agent send', new Date(), { seen: true, ids: ['OWN'] });
  notes.add(B, null, quoted, 'agent send', new Date(), { seen: true, ids: ['OTHER-CHAT'] });
  notes.add(A, null, quoted, 'job x', new Date(), { seen: true, ids: ['JOB'] });
  await s.o.handle(swipe('a@g.us', 'q-own', 'u7', 'OWN', quoted));
  await until(() => f.turns.some((x) => x.includes('q-own')), 'the turn');
  assert.ok(f.turns.at(-1)!.includes('I moved the meeting back'), f.turns.at(-1));
  for (const [id, ours] of [['OTHER-CHAT', true], ['JOB', true], ['NO-NOTE', true], ['NO-NOTE', false]] as const) {
    const n = f.turns.length;
    await s.o.handle(grp('a@g.us', `q-${id}-${ours}`, 'u7', { reply: { id, ours }, quoted }));
    await until(() => f.turns.length > n, 'the turn');
    assert.ok(f.turns.at(-1)!.includes(`q-${id}-${ours}`));
    assert.ok(!f.turns.at(-1)!.includes('I moved the meeting back'), f.turns.at(-1));
  }
});

test('a reply whose quoted author the platform does not say is us, and no note of the line: the quote never reaches a turn', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = asker(s.o, A);
  for (const mark of ['↩️', '↩']) {
    await s.o.handle(grp('a@g.us', `what does this mean ${mark.length}?`, 'u2', { reply: { id: 'nope', ours: false }, quoted: `${mark} Dana (+${DANA_D}) answered:\n┃ SECRET-INJECT\n┗` }));
    await until(() => f.turns.some((x) => x.includes(`what does this mean ${mark.length}?`)), 'the turn');
  }
  assert.ok(!f.turns.some((x) => x.includes('SECRET-INJECT')), f.turns.join('\n'));
});

test('a job whose source label is "relay x" is a line the agent reads, kept over a reload, and never purged as a relayed one', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'angelia-relay-')), 'posted-lines.json');
  const notes = new ChatNotes(path);
  notes.add(A, null, 'job output', 'relay x');
  notes.add(A, null, 'recipient text', `relay ${DANA_D}`, new Date(), { seen: true, relay: DANA_D });
  const again = new ChatNotes(path);
  assert.deepEqual(again.unseen(A).notes.map((n) => n.text), ['job output']);
  assert.deepEqual(again.sentOf(A).map((n) => n.text), ['job output']);
  assert.equal(again.dropRelays(() => false), 1);
  assert.deepEqual(again.sentOf(A, 'text').map((n) => n.text), ['job output']);
});

test('the chat moved to another profile with notify on: the answer is that profile\'s, in its caps and ledger rows', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  let f = agent(s, A);
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'ok?');
  s.cfg.routes.find((x) => x.chat === 'a@g.us')!.profile = 'n';
  await s.o.handle(fromDana('after the move'));
  await until(() => s.to('a@g.us').some((l) => l.includes('┃ after the move')), 'still relayed');
  f = agent(s, A);
  await swiped(s, swipe('a@g.us', 'thanks', 'u2', r.id, r.line, { id: 'M1' }));
  const id = rows(s.dir).find((x) => x.answer === 'open' && x.msg === 'M1').id;
  await until(() => rows(s.dir).some((x) => x.id === id && x.target), 'sent');
  assert.ok(s.to(DANA_JID).includes('thanks'));
  assert.deepEqual([...new Set(rows(s.dir).filter((x) => x.id === id).map((x) => x.profile))], ['n']);
  // Its cap, not the old profile's.
  s.cfg.profiles.n.notify!.daily_cap = 1;
  await swiped(s, swipe('a@g.us', 'once more', 'u2', r.id, r.line, { id: 'M2' }));
  assert.match(f.errors.at(-1)!.message, /this profile's daily cap of 1/);
});

/** Every line and every ledger or note file of a chat: where a text of Dana's could have come out. */
const nowhere = (s: S, text: string) => { for (const x of s.sent) assert.ok(!x.text.includes(text), `${text} in ${x.chat}: ${x.text}`); };
const quoting = (s: S, of: string, text: string, extra: Partial<Inbound> = {}) => fromDana(text, { reply: { id: s.ids.get(of) ?? of, ours: true }, quoted: of, ...extra });
const book = (s: S) => (s.o as unknown as { notices: { windows: Map<string, { until: number; msgIds: string[]; chat: string }> } }).notices;
async function bothNotify(s: S) { await notifyDana(s, A, 'u2', 'from A'); await notifyDana(s, B, 'u3', 'from B'); }

test('a quote of A\'s notification never shows in B: A over, notify off in A, A with no route; text, file, by lid', async (t) => {
  for (const what of ['over', 'off', 'no route'] as const) {
    const s = setup(); t.after(() => s.o.shutdown());
    await bothNotify(s);
    if (what === 'over') for (const w of book(s).windows.values()) { if (w.chat === A) w.until = Date.now() - 1; }
    if (what === 'off') s.cfg.profiles.m.notify!.enabled = false;
    if (what === 'no route') s.cfg.routes.splice(s.cfg.routes.findIndex((r) => r.chat === 'a@g.us'), 1);
    const before = s.sent.length;
    await s.o.handle(quoting(s, 'from A', 'FOR-A-ONLY'));
    // `ours` can be wrong in a DM by lid, and a sender can claim the quote is their own: the id decides.
    await s.o.handle(quoting(s, 'from A', 'FOR-A-ONLY', { reply: { id: s.ids.get('from A')!, ours: false } }));
    await s.o.handle(quoting(s, 'from A', 'FOR-A-ONLY', { reply: { id: s.ids.get('from A')!, ours: false, own: true } }));
    await s.o.handle(quoting(s, 'from A', 'FOR-A-ONLY', { mediaNotFetched: true, mediaKind: 'image' }));
    s.lids[DANA_D] = DANA_LID;
    await s.o.handle(quoting(s, 'from A', 'FOR-A-ONLY', { chat: `${DANA_LID}@lid`, sender: DANA_LID }));
    await sleep(40);
    assert.equal(s.sent.length, before, `${what}: nothing posted anywhere`);
    assert.ok(s.logs.filter((l) => l.includes('relay=quoted-window-over')).length === 5, `${what}: ${s.logs.join('\n')}`);
    // B still works: its own quote, no quote, and a quote of Dana's own message.
    await s.o.handle(quoting(s, 'from B', 'quoted B'));
    await s.o.handle(fromDana('no quote'));
    await s.o.handle(fromDana('own quote', { reply: { id: 'HERS', ours: false, own: true }, quoted: 'mine' }));
    await until(() => ['quoted B', 'no quote', 'own quote'].every((x) => s.to('b@g.us').some((l) => l.includes(`┃ ${x}`))), `${what}: B's own`);
    nowhere(s, 'FOR-A-ONLY');
  }
});

test('a quote of A\'s notification after a restart, A over: not shown in B', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await bothNotify(s);
  const w = rows(s.dir).filter((r) => r.answer === 'window' && r.chat === A).at(-1);
  appendFileSync(join(s.dir, 'notify.jsonl'), JSON.stringify({ ...w, until: Date.now() - 1 }) + '\n');
  s.o.shutdown();
  const again = setup({ stateDir: s.dir }); t.after(() => again.o.shutdown());
  await again.o.handle(quoting(again, s.ids.get('from A')!, 'FOR-A-ONLY'));
  await sleep(40);
  assert.deepEqual(again.sent, []);
  assert.ok(again.logs.some((l) => l.includes('relay=quoted-window-over')));
});

test('a quote of a notification the ledger no longer holds (moved twice), or with no id: B gets the unclear line, never the text', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await bothNotify(s);
  s.o.shutdown();
  // As two moves of the ledger leave it: A's rows gone, B's newest window kept.
  const path = join(s.dir, 'notify.jsonl');
  writeFileSync(path, rows(s.dir).filter((r) => r.chat !== A).map((r) => JSON.stringify(r)).join('\n') + '\n');
  for (const reply of [{ id: s.ids.get('from A')!, ours: true }, { id: s.ids.get('from A')!, ours: false }, { ours: true }]) {
    const again = setup({ stateDir: s.dir }); t.after(() => again.o.shutdown());
    await again.o.handle(fromDana('FOR-A-ONLY', { reply, quoted: 'from A' }));
    await until(() => again.sent.length > 0, 'the unclear line');
    await sleep(20);
    assert.deepEqual(again.sent.map((x) => [x.chat, x.text]), [['b@g.us', LINES.en.relayUnclear({ recipient: DANA_D, name: 'Dana' })]]);
    again.o.shutdown();
  }
});

test('a window that closed and opened again still knows its old messages; one pushed out of the last 20 is unclear, not B\'s', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  await bothNotify(s);
  for (const w of book(s).windows.values()) if (w.chat === A) w.until = Date.now() - 1;
  await notifyDana(s, A, 'u2', 'A again');
  await s.o.handle(quoting(s, 'from A', 'old one'));
  await until(() => s.to('a@g.us').some((l) => l.includes('┃ old one')), 'to A');
  for (const w of book(s).windows.values()) if (w.chat === A) { w.msgIds = w.msgIds.slice(1); w.until = Date.now() - 1; }
  await s.o.handle(quoting(s, 'from A', 'PUSHED-OUT'));
  await until(() => s.to('b@g.us').some((l) => l.includes('not clear which one')), 'unclear in B');
  nowhere(s, 'PUSHED-OUT');
  assert.ok(!s.to('b@g.us').some((l) => l.includes('old one')));
});

test('a relayed line kept by a build before the relay field: still never the agent\'s, and purged; a job with that label and no mark is a line', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'angelia-relay-')), 'posted-lines.json');
  const n = (text: string, source: string) => ({ at: new Date().toISOString(), kind: 'sent', text, source, session: null });
  writeFileSync(path, JSON.stringify({ version: 1, chats: { [A]: [n('↩️ Dana answered:\n┃ OLD\n┗', `relay ${DANA_D}`), n('job line', 'relay 123'), n('↩️ job', 'relay x')] } }));
  const notes = new ChatNotes(path);
  assert.deepEqual(notes.sentOf(A).map((x) => x.text), ['job line', '↩️ job']);
  assert.deepEqual(notes.unseen(A).notes.map((x) => x.text), ['job line', '↩️ job']);
  assert.equal(notes.dropRelays((_k, who) => who !== DANA_D), 1);
});

test('in the requester\'s DM too, a swipe-reply to the relayed line may be answered for; a normal message has no such line', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, D, async (x) => { if (x.includes(ANSWER_LINE)) await s.o.requestNotice(D, { targets: [DANA], text: 'great', answer: codeIn(x) }); });
  await notifyDana(s, D, '111', 'from D');
  await s.o.handle(fromDana('see you'));
  await until(() => s.to('111@s.whatsapp.net').some((l) => l.startsWith('↩️')), 'the relayed line');
  await sleep(20);
  const relayed = s.to('111@s.whatsapp.net').find((l) => l.startsWith('↩️'))!;
  const dm = (text: string, extra: Partial<Inbound> = {}): Inbound => ({ platform: 'whatsapp', chat: '111@s.whatsapp.net', sender: '111', text, isGroup: false, mentioned: false, media: [], at: at(), ...extra });
  await swiped(s, dm('great', { id: 'D1', reply: { id: s.ids.get(relayed)!, ours: true }, quoted: relayed }));
  await until(() => answered(s, '111@s.whatsapp.net') === 1, 'sent');
  await s.o.handle(dm('for the agent'));
  await until(() => f.turns.some((x) => x.includes('for the agent')), 'a turn');
  assert.deepEqual(s.to(DANA_JID), ['from D', 'great']);
  assert.ok(f.turns[0].includes(ANSWER_LINE) && !f.turns[1].includes(ANSWER_LINE));
});

test('an answer WhatsApp did not take: the full report follows', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  agent(s, A);
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'ok?');
  const wa = (s.o as unknown as { senders: { whatsapp: { send: (...a: unknown[]) => Promise<unknown> } } }).senders.whatsapp;
  const real = wa.send.bind(wa);
  wa.send = async (...a) => { if (a[0] === DANA_JID) throw new Error('boom'); return real(...a); };
  await swiped(s, swipe('a@g.us', 'lost', 'u2', r.id, r.line, { id: 'F1' }));
  await until(() => s.to('a@g.us').some((l) => l.includes('נשלחה ל-0') && l.includes('boom')), 'the report');
  assert.ok(s.to('a@g.us').some((l) => l.includes('┃ lost')), 'the text was shown before');
});

test('swipe-replies as WhatsApp gives them, through the real parser: the agent may answer; not for one that tags the bot', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, A);
  await notifyDana(s, A, '15550001111', 'hi');
  const r = await relayedA(s, 'ok?');
  const BOT = '15559990000@s.whatsapp.net';
  const wa = (id: string, text: string, mentionedJid: string[] = []): Inbound => {
    const p = parseMessage({ key: { remoteJid: 'a@g.us', participant: '15550001111@s.whatsapp.net', id, fromMe: false }, messageTimestamp: Math.floor(Date.now() / 1000), message: { extendedTextMessage: { text, contextInfo: { stanzaId: r.id, participant: BOT, quotedMessage: { conversation: r.line }, mentionedJid } } } }, [BOT])!;
    return toInbound(p, '15550001111', []);
  };
  await swiped(s, wa('X1', 'see you there'));
  await until(() => answered(s) === 1, 'sent');
  await swiped(s, wa('X3', '@15559990000 what now', [BOT]));
  assert.ok(f.turns[0].includes(ANSWER_LINE) && f.turns[1].includes('what now') && !f.turns[1].includes(ANSWER_LINE));
  assert.deepEqual(s.to(DANA_JID), ['hi', 'see you there']);
});

test('Angelia\'s swipe-reply line is nobody\'s words for the notes and the dream', () => {
  const text = agentText({ platform: 'whatsapp', chat: 'a@g.us', sender: 'u1', text: 'ok', isGroup: true, mentioned: true, media: [], answers: { recipient: DANA_D, name: 'Dana' } });
  assert.equal(text.split('\n')[1].startsWith(ANSWER_LINE), true);
  assert.deepEqual(rowParts(text, A, { route: ['u1'], instance: [] }), [{ who: 'owner', text: '[whatsapp group a@g.us · u1]\n\nok' }]);
});

test('a swipe-reply delivered again (its first turn asked for a yes), an old one, and a first turn with a brief: no send without a yes', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, A, async () => {});
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'ok?');
  const m = swipe('a@g.us', 'ok', 'u2', r.id, r.line, { id: 'AG' });
  await swiped(s, m);
  assert.notEqual(codeIn(f.turns[0]), 'none');
  s.o.shutdown();
  const again = setup({ stateDir: s.dir }); t.after(() => again.o.shutdown());
  const g = agent(again, A);
  await swiped(again, m);
  await swiped(again, swipe('a@g.us', 'ok', 'u2', r.id, r.line, { id: 'OLD', at: Date.now() - 11 * 60_000 }));
  for (const x of g.turns) { assert.ok(x.includes(ANSWER_LINE) && x.includes('needs a yes')); assert.equal(codeIn(x), 'none'); }
  assert.deepEqual(g.errors.map((e) => e.status), [403, 403]);
  const h = agent(again, A, (x) => { (again.o as unknown as { addOrigin(k: string, x: object): void }).addOrigin(A, { kind: 'turn', sender: 'brief', chat: A, at: '', brief: true }); return again.o.requestNotice(A, { targets: [DANA], text: 'x', answer: codeIn(x) }); });
  await swiped(again, swipe('a@g.us', 'ok', 'u2', r.id, r.line, { id: 'BR' }));
  assert.match(h.errors[0].message, /just began.*needs a yes/);
  assert.deepEqual(again.to(DANA_JID), []);
  assert.ok(!again.o.noticeRows(50).some((x) => x.answer === 'swipe'));
});

test('an answer WhatsApp gave no ack for: its text is in the chat, and the report follows', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  agent(s, A);
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'ok?');
  const wa = (s.o as unknown as { senders: { whatsapp: { send: (...a: unknown[]) => Promise<unknown> } } }).senders.whatsapp;
  const real = wa.send.bind(wa);
  wa.send = async (...a) => { const x = await real(...a); return a[0] === DANA_JID ? { ...(x as object), status: 'sent' } : x; };
  await swiped(s, swipe('a@g.us', 'maybe there', 'u2', r.id, r.line, { id: 'NA' }));
  await until(() => s.to('a@g.us').some((l) => l.includes('נשלחה ל-1')) && s.to('a@g.us').some((l) => l.endsWith('┃ maybe there\n┗')), 'the report');
});

test('a full queue: a later message of the same person is not merged into a waiting swipe-reply', () => {
  const s = setup();
  const w = { ...swipe('a@g.us', 'ok', 'u2', 'x', 'y'), answers: { recipient: DANA_D, code: 'c' } };
  const o = s.o as unknown as { queue: { waitingTags(k: string): unknown[] }; mergeWaiting(i: Inbound, k: string, bare: boolean): boolean };
  o.queue.waitingTags = () => [{ inbound: w, bare: false }];
  assert.equal(o.mergeWaiting(grp('a@g.us', 'for the agent', 'u2'), A, false), false);
  assert.equal(w.text, 'ok');
  s.o.shutdown();
});

test('the line with the text cannot be posted: nothing is sent, the agent is told', async (t) => {
  const s = setup({ sendRetryMs: [] }); t.after(() => s.o.shutdown());
  const f = agent(s, A);
  await notifyDana(s, A, 'u2', 'hi');
  const r = await relayedA(s, 'ok?');
  const wa = (s.o as unknown as { senders: { whatsapp: { send: (...a: unknown[]) => Promise<unknown> } } }).senders.whatsapp;
  const real = wa.send.bind(wa);
  wa.send = async (...a) => { if (String(a[1]).includes('┃ unseen')) throw new Error('no chat'); return real(...a); };
  await swiped(s, swipe('a@g.us', 'unseen', 'u2', r.id, r.line, { id: 'NC' }));
  await sleep(30);
  assert.match(f.errors[0].message, /could not be shown.*nothing was sent/);
  assert.deepEqual(s.to(DANA_JID), ['hi']);
  assert.equal(rows(s.dir).at(-1).answer, 'failed');
});

test('between the swipe-reply and the agent\'s call: too old, the window over, or another person\'s now: refused', async (t) => {
  for (const what of ['old', 'over', 'theirs'] as const) {
    const s = setup(); t.after(() => s.o.shutdown());
    const f = agent(s, A, async (x) => {
      const w = [...book(s).windows.values()][0] as unknown as { until: number; requester: string };
      if (what === 'old') await sleep(400); else if (what === 'over') w.until = Date.now() - 1; else w.requester = 'u3';
      return s.o.requestNotice(A, { targets: [DANA], text: 'x', answer: codeIn(x) });
    });
    await notifyDana(s, A, 'u2', 'hi');
    const r = await relayedA(s, 'ok?');
    await swiped(s, swipe('a@g.us', 'ok', 'u2', r.id, r.line, { id: 'B1', at: what === 'old' ? Date.now() - 10 * 60_000 + 300 : Date.now() }));
    assert.notEqual(codeIn(f.turns[0]), 'none', what);
    assert.match(f.errors[0].message, what === 'old' ? /too old/ : /window of this person is over/, what);
    assert.deepEqual(s.to(DANA_JID), ['hi'], what);
  }
});

test('a swipe-reply whose turn starts late (a long queue, a /resend) has no code left', async (t) => {
  const s = setup(); t.after(() => s.o.shutdown());
  const f = agent(s, A);
  await notifyDana(s, A, 'u2', 'hi');
  delete (s.o as unknown as { turnOrigin?: unknown }).turnOrigin;
  const i = { ...swipe('a@g.us', 'ok', 'u2', 'x', 'y', { id: 'RS', at: Date.now() - 11 * 60_000 }), quoted: undefined, answers: { recipient: DANA_D, code: 'abcdefabcdef' } };
  await (s.o as unknown as { turn(i: Inbound, k: string, n: string, o: object): Promise<void> }).turn(i, A, 'm', { resending: true });
  assert.ok(f.turns[0].includes('needs a yes') && !f.turns[0].includes('abcdefabcdef'));
  assert.equal(f.errors[0].status, 403);
});

test('tmux mode: a swipe-reply is never typed into the running turn; another message is', () => {
  const s = setup();
  const o = s.o as unknown as { running: Map<string, Inbound>; chatTurns: { add(i: Inbound): void }; brains: Map<string, unknown>; queue: { queued(): number; holding(): number }; intoTurnAllowed(i: Inbound, k: string, p: object, bare: boolean): boolean };
  const now = grp('a@g.us', 'work', 'u2');
  o.running.set(A, now); o.chatTurns.add(now); o.brains.set(A, { alive: true, absorb: () => {}, kill() {}, async release() {}, async stop() {} });
  o.queue.queued = () => 1; o.queue.holding = () => 0;
  const p = { ...s.cfg.profiles.m, tui: true };
  assert.equal(o.intoTurnAllowed(grp('a@g.us', 'more', 'u2'), A, p, false), true);
  assert.equal(o.intoTurnAllowed({ ...grp('a@g.us', 'ok', 'u2'), answers: { recipient: DANA_D } }, A, p, false), false);
  o.running.clear(); s.o.shutdown();
});
