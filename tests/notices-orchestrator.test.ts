import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator, type OrchestratorOptions, type SendOptions } from '../src/core/orchestrator.js';
import { NoticeError } from '../src/core/notices.js';
import type { Inbound } from '../src/core/types.js';
import type { OriginKind } from '../src/core/turn-origin.js';
import type { ChatNotes } from '../src/core/session/notes.js';
import { asker } from './asker.js';

/**
 * Notify in the orchestrator: who may ask (the one person of the running turn), the preview, the
 * requester's own answer (never the agent's, another member's or a bare word in a group), the sends
 * and the report.
 */
const here = dirname(fileURLToPath(import.meta.url));
const G = 'whatsapp:g@g.us', D = 'whatsapp:111@s.whatsapp.net', P = 'whatsapp:p@g.us';
const DANA = 'whatsapp:15551234567', DANA_JID = '15551234567@s.whatsapp.net';

function setup(opts: OrchestratorOptions = {}, defaults: Record<string, unknown> = {}, routes: Record<string, unknown>[] = []) {
  const cfg = Config.parse({
    profiles: { m: { cwd: here, notify: { enabled: true, groups: true } }, plain: { cwd: here }, other: { cwd: here } },
    routes: [
      { platform: 'whatsapp', chat: 'g@g.us', profile: 'm', mention: 'required', owners: ['u1'], allow_from: ['*'] },
      { platform: 'whatsapp', chat: '111@s.whatsapp.net', profile: 'm' },
      { platform: 'whatsapp', chat: 'p@g.us', profile: 'plain', mention: 'required', owners: ['u1'], allow_from: ['*'] },
      { platform: 'whatsapp', chat: '15550000009@s.whatsapp.net', profile: 'other' },
      { platform: 'telegram', chat: '-1001', profile: 'm', mention: 'required', owners: ['5'], allow_from: ['*'] },
      ...routes,
    ],
    defaults: { max_out_per_min: 1000, ...defaults },
  });
  const sent: { chat: string; text: string; o?: SendOptions }[] = [], ids = new Map<string, string>();
  // `reach`: what noticeTarget says of a chat (default: reachable as typed); `lookups`: the chats it was asked of.
  const fail = new Set<string>(), reach: Record<string, { jid: string } | { no: string } | Error> = {}, lookups: string[] = [], logs: string[] = [], lids: Record<string, string> = {};
  let n = 0, hold: Promise<void> | undefined;
  const sender = {
    send: async (chat: string, text: string, _t?: string, o?: SendOptions) => {
      if (hold) await hold;
      if (fail.has(chat)) throw new Error('whatsapp: not connected');
      sent.push({ chat, text, o }); const id = `m${++n}`; ids.set(text, id); return { id, status: 'acked' as const };
    },
    noticeTarget: async (chat: string) => { lookups.push(chat); const r = reach[chat]; if (r instanceof Error) throw r; return r ?? { jid: chat }; },
    lidFor: (phone: string) => lids[phone],
    // A method that reads `this`, as the real adapter's does (its lid map): a call off the object fails.
    alias: new Map([['L2', 'u2']]),
    samePerson(a: string, b: string): boolean { return a === b || (this.alias.get(a) ?? a) === (this.alias.get(b) ?? b); },
  };
  const dir = opts.stateDir ?? mkdtempSync(join(tmpdir(), 'angelia-notify-'));
  const o = new Orchestrator(cfg, { whatsapp: sender }, { stateDir: dir, noticeGapMs: 0, bareAnswerMinMs: 0, log: (l) => logs.push(l), ...opts });
  const to = (chat: string) => sent.filter((s) => s.chat === chat).map((s) => s.text);
  return { o, sent, ids, fail, reach, lookups, logs, lids, dir, to, setHold: (p?: Promise<void>) => { hold = p; } };
}

/** The running turn of a chat, as the daemon's facts would say: these items, nothing pending, no task open. */
function turnOf(o: Orchestrator, key: string, items: [OriginKind, string, brief?: true][]) {
  o.turnOrigin = (k: string) => (k === key
    ? { running: true, turn: 't1', started: '', backend: 'claude-code', pending: false, items: items.map(([kind, sender, brief]) => ({ kind, sender, chat: key, at: '', ...(brief ? { brief } : {}) })), session_clean: true }
    : { running: false, session_clean: true });
  o.openTasks = () => 0;
}

const at = () => Date.now();
const grp = (text: string, sender: string, extra: Partial<Inbound> = {}): Inbound => ({ platform: 'whatsapp', chat: 'g@g.us', sender, text: `@bot ${text}`, isGroup: true, mentioned: true, botMentions: ['@bot'], media: [], at: at(), ...extra });
const dm = (text: string, when: number | undefined = at()): Inbound => ({ platform: 'whatsapp', chat: '111@s.whatsapp.net', sender: '111', text, isGroup: false, mentioned: false, media: [], at: when });
const report = (to: (c: string) => string[], chat: string, id: string) => until(() => to(chat).some((l) => l.startsWith(`📨 Notification ${id}: sent`)), 'the report');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(5); }
}
async function refused(p: Promise<unknown>, status: number, re: RegExp): Promise<void> {
  await assert.rejects(p, (e: unknown) => e instanceof NoticeError && e.status === status && re.test(e.message));
}

test('a member asks in the group: the preview goes there; only the requester\'s reply to it sends, and the report follows', async (t) => {
  const { o, sent, ids, to, dir } = setup(); t.after(() => o.shutdown());
  const f = asker(o, G);
  turnOf(o, G, [['member', 'u2']]);
  const { id } = await o.requestNotice(G, { targets: [DANA], names: ['Dana'], text: 'Meeting at 18:00' });
  const preview = to('g@g.us')[0];
  assert.equal(preview, `📨 Notification ${id} to 1 recipient: Dana (+15551234567).\nReply to this message with yes to send or no to cancel, or tag me and write yes ${id} or no ${id}. It expires in 10 minutes.\nThe text, 16 characters, each line marked ┃:\n┃ Meeting at 18:00\n┗ end of the text`);
  assert.notEqual(sent[0].o?.mentions, true);
  assert.equal(sent[0].o?.asWritten, true, 'the preview goes the way the text will: nothing rewritten');
  // A bare word in a group is no answer, even from the requester; an id from another member is none either.
  await o.handle(grp('yes', 'u2'));
  await o.handle(grp(`yes ${id}`, 'u3'));
  await sleep(30);
  assert.deepEqual(to(DANA_JID), []);
  // The requester's reply to the preview.
  const before = f.turns.length;
  await o.handle(grp('yes', 'u2', { quoted: preview, reply: { id: ids.get(preview)!, ours: true } }));
  await until(() => to('g@g.us').some((l) => l.startsWith(`📨 Notification ${id}: sent`)), 'the report');
  assert.deepEqual(to(DANA_JID), ['Meeting at 18:00']);
  assert.ok(to('g@g.us').includes(`📨 Notification ${id}: sent to 1 of 1. Dana: acked.`), to('g@g.us').join(' | '));
  assert.equal(f.turns.length, before, 'the answer never reaches the agent');
  const rows = readFileSync(join(dir, 'notify.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => [r.answer, r.requester, r.target, r.status, r.targets]), [['open', 'u2', undefined, undefined, [DANA]], ['yes', 'u2', undefined, undefined, [DANA]], ['yes', 'u2', DANA, 'acked', undefined]]);
  assert.ok(to('g@g.us').includes(`📨 Notification ${id}: yes. Sending to 1 now; write no ${id} to stop the rest.`));
});

test('in a DM a bare yes from its user sends', async (t) => {
  const { o, to } = setup(); t.after(() => o.shutdown());
  const f = asker(o, D);
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA], text: 'hi' });
  await o.handle(dm('yes'));
  await report(to, '111@s.whatsapp.net', id);
  assert.deepEqual(to(DANA_JID), ['hi']);
  assert.deepEqual(f.turns, []);
  // What the bare word was taken for is said back.
  assert.ok(to('111@s.whatsapp.net').includes(`📨 Your "yes" was taken for notification ${id}. Sending to 1 now; write no ${id} to stop the rest.`));
});

test('no <id> cancels: the cancel line, nothing sent', async (t) => {
  const { o, to } = setup(); t.after(() => o.shutdown());
  asker(o, G);
  turnOf(o, G, [['member', 'u2']]);
  const { id } = await o.requestNotice(G, { targets: [DANA], text: 'hi' });
  await o.handle(grp(`no ${id}`, 'u2'));
  await until(() => to('g@g.us').includes(`📨 Notification ${id} cancelled. Nothing was sent.`), 'the cancel line');
  await sleep(20);
  assert.deepEqual(to(DANA_JID), []);
});

test('refusals: a job\'s turn, two senders, no turn, a profile without notify, bad text, bad names, a routed chat, a preview too long', async (t) => {
  const { o, lookups } = setup(); t.after(() => o.shutdown());
  const req = { targets: [DANA], text: 'hi' };
  turnOf(o, G, [['job', 'daily']]);
  await refused(o.requestNotice(G, req), 403, /not a person's/);
  turnOf(o, G, [['turn', 'angelia turn']]);
  await refused(o.requestNotice(G, req), 403, /not a person's/);
  turnOf(o, G, [['member', 'u2'], ['member', 'u3']]);
  await refused(o.requestNotice(G, req), 403, /2 senders/);
  turnOf(o, D, [['owner', '111']]);
  await refused(o.requestNotice(G, req), 403, /no turn/);
  turnOf(o, P, [['member', 'u2']]);
  await refused(o.requestNotice(P, req), 403, /notify/);
  turnOf(o, G, [['member', 'u2']]);
  await refused(o.requestNotice(G, { targets: ['whatsapp:0521234567'], text: 'hi' }), 400, /whatsapp:9725/);
  await refused(o.requestNotice(G, { targets: [DANA], text: '' }), 400, /text/);
  await refused(o.requestNotice(G, { targets: [DANA], text: '\u200b\u202e\u0007' }), 400, /empty/);
  await refused(o.requestNotice(G, { targets: [DANA], text: 'x'.repeat(4001) }), 400, /4000/);
  // M2: the preview must fit one message of the chat (WhatsApp: 3500).
  await refused(o.requestNotice(G, { targets: [DANA], text: 'x'.repeat(3400) }), 400, /shorten it by \d+ characters/);
  // M1, L4: a name that reads as a number; a name count that is not the target count.
  await refused(o.requestNotice(G, { targets: [DANA], names: ['Mom (+15551111111)'], text: 'hi' }), 400, /digits/);
  await refused(o.requestNotice(G, { targets: [DANA, 'whatsapp:15551234568'], names: ['Dana'], text: 'hi' }), 400, /1 names for 2 targets/);
  // M3: a chat a route takes, here another profile's.
  await refused(o.requestNotice(G, { targets: ['whatsapp:15550000009'], text: 'hi' }), 400, /routes/);
  // L9: Telegram's stand-in for an anonymous admin is many people.
  turnOf(o, 'telegram:-1001', [['member', '1087968824']]);
  await refused(o.requestNotice('telegram:-1001', req), 403, /stand-in/);
  // H2: none of it asked WhatsApp anything.
  assert.deepEqual(lookups, []);
});

test('a new session\'s brief in the turn: the person who wrote may ask, and only they answer; the brief alone asks for nothing', async (t) => {
  const { o, to } = setup(); t.after(() => o.shutdown());
  const req = { targets: [DANA], text: 'hi' };
  turnOf(o, G, [['turn', 'brief', true]]);
  await refused(o.requestNotice(G, req), 403, /holds no message/);
  turnOf(o, G, [['member', 'u2'], ['turn', 'lines posted into the chat']]);
  await refused(o.requestNotice(G, req), 403, /not a person's/);
  turnOf(o, G, [['member', 'u2'], ['turn', 'brief', true]]);
  const { id } = await o.requestNotice(G, req);
  await o.handle(grp(`yes ${id}`, 'u1'));
  assert.deepEqual(to(DANA_JID), [], 'another member\'s yes does not send');
  await o.handle(grp(`yes ${id}`, 'u2'));
  await report(to, 'g@g.us', id);
  assert.deepEqual(to(DANA_JID), ['hi']);
});

/** Each posted line a chat's agent has not read, and whether it is marked as Angelia's own. */
const marked = (o: Orchestrator, key: string) => (o as unknown as { notes: ChatNotes }).notes.unseen(key).notes.map((n) => !!n.ownLine);

test('the preview, the taken line and the report of the agent\'s own request are marked as Angelia\'s own, a long one too, and do not stop the next', async (t) => {
  const { o, to } = setup(); t.after(() => o.shutdown());
  o.openTasks = () => 0;
  o.turnOrigin = () => ({ running: true, turn: 't1', started: '', backend: 'claude-code', pending: false, session_clean: true, items: [{ kind: 'member', sender: 'u2', chat: G, at: '' }, { kind: 'turn', sender: 'own lines', chat: G, at: '', own_lines: true }] });
  const { id } = await o.requestNotice(G, { targets: [DANA], text: 'x'.repeat(2500) });
  await o.handle(grp(`yes ${id}`, 'u2'));
  await report(to, 'g@g.us', id);
  await until(() => marked(o, G).length === 3, 'three kept lines');
  assert.deepEqual(marked(o, G), [true, true, true]);
});

test('a report that carries an error\'s own text is not marked; one with a known reason is', async (t) => {
  for (const [error, own] of [['some library text', false], ['not on WhatsApp', true]] as const) {
    const { o, to } = setup(); t.after(() => o.shutdown());
    turnOf(o, G, [['member', 'u2']]);
    (o as unknown as { noticeSendTo: () => Promise<never> }).noticeSendTo = () => Promise.reject(new Error(error));
    const { id } = await o.requestNotice(G, { targets: [DANA], text: 'hi' });
    await o.handle(grp(`yes ${id}`, 'u2'));
    await until(() => to('g@g.us').some((l) => l.startsWith(`📨 Notification ${id}: sent to 0`)), 'the report');
    await until(() => marked(o, G).length === 3, 'three kept lines');
    assert.deepEqual(marked(o, G), [true, true, own], error);
  }
});

test('L9: the requester answers by their other id (a lid and its phone)', async (t) => {
  const { o, ids, to } = setup(); t.after(() => o.shutdown());
  asker(o, G);
  turnOf(o, G, [['member', 'u2']]);
  const { id } = await o.requestNotice(G, { targets: [DANA], text: 'hi' });
  const preview = to('g@g.us')[0];
  await o.handle(grp('yes', 'L3', { reply: { id: ids.get(preview)!, ours: true } }));
  await sleep(20);
  assert.deepEqual(to(DANA_JID), []);
  await o.handle(grp('yes', 'L2', { reply: { id: ids.get(preview)!, ours: true } }));
  await report(to, 'g@g.us', id);
  assert.deepEqual(to(DANA_JID), ['hi']);
});

test('H1: a bare yes counts only after the preview is in the chat, typed after it, with a time on it', async (t) => {
  const { o, to, setHold } = setup({ bareAnswerMinMs: 1000 }); t.after(() => o.shutdown());
  const f = asker(o, D);
  turnOf(o, D, [['owner', '111']]);
  // The preview is still on its way: a yes now is not for it (it goes on, as any message would).
  let release!: () => void; setHold(new Promise<void>((r) => { release = r; }));
  const req = o.requestNotice(D, { targets: [DANA], text: 'PAYLOAD' });
  await sleep(20);
  const early = o.handle(dm('yes', at() - 60_000));
  await sleep(20);
  setHold(undefined); release();
  await early;
  const { id } = await req;
  await sleep(20);
  assert.deepEqual(to(DANA_JID), []);
  assert.equal(f.turns.length, 1, 'the early yes went to the agent');
  await sleep(50);
  // The fake agent's echo to that yes is a line after the preview (F1); this test is about the times, so it is set aside.
  (o as unknown as { notices: { waitingIn(k: string): { spokenAfter?: boolean } } }).notices.waitingIn(D).spokenAfter = false;
  // Typed before the preview, delivered late (a phone back online); no time on it; typed at once: none taken.
  for (const w of [at() - 300_000, at()]) await o.handle(dm('yes', w));
  await o.handle({ ...dm('yes'), at: undefined });
  await sleep(20);
  assert.deepEqual(to(DANA_JID), []);
  assert.equal(to('111@s.whatsapp.net').filter((l) => l.startsWith('📨 That notification only just arrived')).length, 2);
  // F4: a word with no time is told what does work, not to answer again the same way.
  assert.ok(to('111@s.whatsapp.net').includes(`📨 Your answer has no time on it, so it was not taken as a bare yes or no. Reply to notification ${id}, or write yes ${id} or no ${id}.`));
  // A request of this chat that just ended with no answer: no bare word for a while.
  (o as unknown as { closed: Map<string, number> }).closed.set(D, Date.now());
  await sleep(1050);
  await o.handle(dm('yes'));
  await sleep(20);
  assert.deepEqual(to(DANA_JID), []);
  (o as unknown as { closed: Map<string, number> }).closed.clear();
  // The id names it at any time.
  await o.handle(dm(`yes ${id}`));
  await report(to, '111@s.whatsapp.net', id);
  assert.deepEqual(to(DANA_JID), ['PAYLOAD']);
});

test('a second request in the chat while one waits: 429', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  turnOf(o, G, [['member', 'u2']]);
  await o.requestNotice(G, { targets: [DANA], text: 'hi' });
  await refused(o.requestNotice(G, { targets: [DANA], text: 'again' }), 429, /already waiting/);
});

test('a send that throws is failed in the report; the next target still goes, as written, with no mentions', async (t) => {
  const { o, to, fail, sent } = setup(); t.after(() => o.shutdown());
  turnOf(o, D, [['owner', '111']]);
  fail.add(DANA_JID);
  const { id } = await o.requestNotice(D, { targets: [DANA, 'whatsapp:x@g.us'], names: ['Dana', 'Course'], text: 'call @15551234567' });
  await o.handle(dm(`yes ${id}`));
  await report(to, '111@s.whatsapp.net', id);
  assert.ok(to('111@s.whatsapp.net').includes(`📨 Notification ${id}: sent to 1 of 2. Dana: failed (whatsapp: not connected). Course (x): acked.`), to('111@s.whatsapp.net').join(' | '));
  const s = sent.find((x) => x.chat === 'x@g.us')!;
  assert.equal(s.text, 'call @15551234567');
  assert.notEqual(s.o?.mentions, true);
  assert.equal(s.o?.asWritten, true, 'the adapter rewrites nothing, not even a phone to a lid');
  assert.equal(s.o?.confirm, true);
});

test('H2, L5, L6: WhatsApp is asked only after the yes, one target at a time; unreachable ones are said in the report; the send goes to the id WhatsApp gives', async (t) => {
  const { o, to, reach, lookups } = setup(); t.after(() => o.shutdown());
  turnOf(o, D, [['owner', '111']]);
  const B = 'whatsapp:15551234568', C = 'whatsapp:15551234569';
  reach['15551234568@s.whatsapp.net'] = { no: 'not on WhatsApp' };
  reach['15551234569@s.whatsapp.net'] = new Error('WhatsApp rate limit: not checked');
  reach['y@g.us'] = { no: 'not a member' };
  reach[DANA_JID] = { jid: '15551234500@s.whatsapp.net' };
  const { id } = await o.requestNotice(D, { targets: [DANA, B, C, 'whatsapp:y@g.us'], text: 'hi' });
  assert.deepEqual(lookups, [], 'nothing asked before the yes');
  await o.handle(dm('yes'));
  await report(to, '111@s.whatsapp.net', id);
  assert.deepEqual(lookups, [DANA_JID, '15551234568@s.whatsapp.net', '15551234569@s.whatsapp.net', 'y@g.us']);
  assert.deepEqual(to('15551234500@s.whatsapp.net'), ['hi']);
  assert.deepEqual(to(DANA_JID), []);
  assert.ok(to('111@s.whatsapp.net').includes(`📨 Notification ${id}: sent to 1 of 4. +15551234567: acked. +15551234568: unreachable (not on WhatsApp). +15551234569: failed (WhatsApp rate limit: not checked). y@g.us: unreachable (not a member).`), to('111@s.whatsapp.net').join(' | '));
});

test('M3: a target WhatsApp names as a routed chat is not sent to', async (t) => {
  const { o, to, reach } = setup(); t.after(() => o.shutdown());
  turnOf(o, D, [['owner', '111']]);
  reach[DANA_JID] = { jid: '15550000009@s.whatsapp.net' };
  const { id } = await o.requestNotice(D, { targets: [DANA], text: 'see you' });
  await o.handle(dm('yes'));
  await report(to, '111@s.whatsapp.net', id);
  assert.deepEqual(to('15550000009@s.whatsapp.net'), []);
  assert.ok(to('111@s.whatsapp.net').includes(`📨 Notification ${id}: sent to 0 of 1. +15551234567: unreachable (a chat Angelia routes).`));
});

test('M5: no <id> from the requester, or /stop, stops the sends under way', async (t) => {
  const { o, to, ids } = setup({ noticeGapMs: 150 }); t.after(() => o.shutdown());
  asker(o, G); asker(o, D);
  turnOf(o, G, [['member', 'u2']]);
  const targets = [DANA, 'whatsapp:15551234568', 'whatsapp:15551234569'];
  const { id } = await o.requestNotice(G, { targets, text: 'hi' });
  await o.handle(grp('yes', 'u2', { reply: { id: ids.get(to('g@g.us')[0])!, ours: true } }));
  await until(() => to(DANA_JID).length === 1, 'the first send');
  // Another member's no is not a stop.
  await o.handle(grp(`no ${id}`, 'u3'));
  await o.handle(grp(`no ${id}`, 'u2'));
  await report(to, 'g@g.us', id);
  assert.ok(to('g@g.us').includes(`📨 Notification ${id}: stopped. The recipients not reached yet are skipped.`));
  assert.ok(to('g@g.us').some((l) => l.startsWith(`📨 Notification ${id}: sent to 1 of 3.`) && l.includes('skipped (stopped)')), to('g@g.us').join(' | '));
  // /stop in the DM.
  turnOf(o, D, [['owner', '111']]);
  const r2 = await o.requestNotice(D, { targets, text: 'again' });
  await o.handle(dm('yes'));
  await until(() => to(DANA_JID).length === 2, 'the first send');
  await o.handle(dm('/stop'));
  await report(to, '111@s.whatsapp.net', r2.id);
  assert.equal(to('15551234569@s.whatsapp.net').length, 0);
  assert.ok(to('111@s.whatsapp.net').some((l) => l.startsWith('Stopped.') && l.includes(`Notification ${r2.id}`)), to('111@s.whatsapp.net').join(' | '));
});

test('L8: the log names no full number or requester', async (t) => {
  const { o, to, logs } = setup(); t.after(() => o.shutdown());
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA], text: 'hi' });
  await o.handle(dm('yes'));
  await report(to, '111@s.whatsapp.net', id);
  const mine = logs.filter((l) => l.startsWith(`notify ${id}`));
  assert.ok(mine.length >= 2, logs.join(' | '));
  for (const l of mine) assert.ok(!l.includes('15551234567') && !l.includes('111@s.whatsapp.net'), l);
});

test('L12: a dispatch a restart cut is said in its chat on the next start, once', async (t) => {
  const first = setup({ noticeGapMs: 10_000 }); t.after(() => first.o.shutdown());
  turnOf(first.o, D, [['owner', '111']]);
  const { id } = await first.o.requestNotice(D, { targets: [DANA, 'whatsapp:15551234568'], text: 'hi' });
  await first.o.handle(dm('yes'));
  await until(() => first.to(DANA_JID).length === 1, 'the first send');
  await sleep(20);
  const again = setup({ stateDir: first.dir }); t.after(() => again.o.shutdown());
  await again.o.restoreTurns();
  await until(() => again.to('111@s.whatsapp.net').length > 0, 'the cut line');
  assert.deepEqual(again.to('111@s.whatsapp.net'), [`📨 Notification ${id}: a restart cut the sends. Reached 1 of 2; the other 1 were not sent.`]);
  await sleep(20);
  const third = setup({ stateDir: first.dir }); t.after(() => third.o.shutdown());
  await third.o.restoreTurns();
  await sleep(30);
  assert.deepEqual(third.to('111@s.whatsapp.net'), []);
});

test('no answer in time: the expired line, nothing sent', async (t) => {
  const { o, to } = setup({ noticeApproveMs: 50 }); t.after(() => o.shutdown());
  asker(o, D);
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA], text: 'hi' });
  await until(() => to('111@s.whatsapp.net').includes(`📨 Notification ${id} expired with no answer. Nothing was sent.`), 'the expired line');
  await o.handle(dm('yes'));
  await sleep(20);
  assert.deepEqual(to(DANA_JID), []);
});

test('the daily cap refuses with 429', async (t) => {
  const { o } = setup({}, { notify: { daily_cap: 1 } }); t.after(() => o.shutdown());
  turnOf(o, G, [['member', 'u2']]);
  await refused(o.requestNotice(G, { targets: [DANA, 'whatsapp:15551234568'], text: 'hi' }), 429, /daily cap of 1/);
});

test('each notify send takes a slot of the instance\'s WhatsApp rate limit first', async (t) => {
  const { o, to, sent } = setup(); t.after(() => o.shutdown());
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA, 'whatsapp:15551234568'], text: 'hi' });
  const rate = (o as unknown as { rateFor(p: string): { acquire(first: boolean): Promise<void> } }).rateFor('whatsapp');
  let slots = 0;
  const acquire = rate.acquire.bind(rate);
  rate.acquire = async (first) => { slots++; await acquire(first); };
  const before = sent.length, seen: number[] = [];
  const send = (o as unknown as { senders: { whatsapp: { send: (...a: unknown[]) => Promise<unknown> } } }).senders.whatsapp;
  const orig = send.send;
  send.send = async (...a: unknown[]) => { seen.push(slots - (sent.length - before)); return orig(...a); };
  await o.handle(dm('yes'));
  await report(to, '111@s.whatsapp.net', id);
  // Every message out (the two sends and the lines) took a slot of its own before it went.
  for (const k of seen) assert.ok(k >= 1, String(seen));
  assert.deepEqual(to(DANA_JID), ['hi']);
});

test('a preview that cannot be posted: the request is dropped with a failed row, not no', async (t) => {
  const { o, fail, dir } = setup({ sendRetryMs: [] }); t.after(() => o.shutdown());
  turnOf(o, G, [['member', 'u2']]);
  fail.add('g@g.us');
  await assert.rejects(o.requestNotice(G, { targets: [DANA], text: 'hi' }));
  const rows = readFileSync(join(dir, 'notify.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => [r.answer, r.targets]), [['open', [DANA]], ['failed', [DANA]]]);
});

test('another member\'s yes <id> or no <id> does nothing: no send, no cancel, no turn for the agent; logged', async (t) => {
  const { o, to, logs } = setup(); t.after(() => o.shutdown());
  const f = asker(o, G);
  turnOf(o, G, [['member', 'u2']]);
  const { id } = await o.requestNotice(G, { targets: [DANA], text: 'hi' });
  await o.handle(grp(`yes ${id}`, 'u3'));
  await o.handle(grp(`no ${id.toUpperCase()}`, 'u1'));
  await sleep(30);
  assert.deepEqual(f.turns, [], 'neither reached the agent');
  assert.deepEqual(to(DANA_JID), []);
  assert.equal(logs.filter((l) => l.includes(`notify ${id} answer ignored`) && l.includes('reason=not-requester')).length, 2, logs.join(' | '));
  // Still waiting: the requester's own answer works.
  await o.handle(grp(`yes ${id}`, 'u2'));
  await until(() => to(DANA_JID).length === 1, 'the send');
});

test('M3: a target whose DM route is its @lid is a routed chat: refused at request, and at send when the lid is learned later', async (t) => {
  const { o, to, lids } = setup({}, {}, [{ platform: 'whatsapp', chat: '77777777777777@lid', profile: 'other' }]);
  t.after(() => o.shutdown());
  turnOf(o, D, [['owner', '111']]);
  lids['15550000077'] = '77777777777777';
  await refused(o.requestNotice(D, { targets: ['whatsapp:15550000077'], text: 'see you' }), 400, /routes/);
  delete lids['15550000077'];
  const { id } = await o.requestNotice(D, { targets: ['whatsapp:15550000077'], text: 'see you' });
  lids['15550000077'] = '77777777777777';
  await o.handle(dm('yes'));
  await report(to, '111@s.whatsapp.net', id);
  assert.deepEqual(to('15550000077@s.whatsapp.net'), []);
  assert.ok(to('111@s.whatsapp.net').some((l) => l.includes('unreachable (a chat Angelia routes)')));
});

test('the profile\'s daily cap counts targets of a request still waiting: two chats that together pass it, the second gets 429', async (t) => {
  const { o, logs } = setup({}, { notify: { daily_cap: 30 } }); t.after(() => o.shutdown());
  (o as unknown as { cfg: { profiles: { m: { notify: { daily_cap: number } } } } }).cfg.profiles.m.notify.daily_cap = 3;
  turnOf(o, G, [['member', 'u2']]);
  const { id } = await o.requestNotice(G, { targets: [DANA, 'whatsapp:15551234568'], text: 'hi' });
  turnOf(o, D, [['owner', '111']]);
  await refused(o.requestNotice(D, { targets: [DANA, 'whatsapp:15551234569'], text: 'hi' }), 429, /profile's daily cap of 3/);
  await o.requestNotice(D, { targets: ['whatsapp:15551234569'], text: 'hi' });
  assert.ok(logs.some((l) => l.includes(`notify ${id} waiting`)));
});

test('a mention: any group: the preview asks for yes <id> with no tag', async (t) => {
  const { o, to } = setup({}, {}, [{ platform: 'whatsapp', chat: 'a@g.us', profile: 'm', mention: 'any', owners: ['u1'], allow_from: ['*'] }]);
  t.after(() => o.shutdown());
  turnOf(o, 'whatsapp:a@g.us', [['member', 'u2']]);
  const { id } = await o.requestNotice('whatsapp:a@g.us', { targets: [DANA], text: 'hi' });
  assert.match(to('a@g.us')[0], new RegExp(`or write yes ${id} or no ${id}\\.`));
});

test('N1: the real adapter\'s samePerson, through the orchestrator: the requester by lid answers; another member and an owner\'s stop do not throw', async (t) => {
  const { WhatsAppAdapter } = await import('../src/adapters/whatsapp/adapter.js');
  const a = Object.create(WhatsAppAdapter.prototype) as InstanceType<typeof WhatsAppAdapter> & Record<string, unknown>;
  const lidToPhone = new Map([['22222222222222', 'u2']]);
  a.lids = { phoneFor: (j: string) => { const b = j.replace(/@.*/, ''); return j.endsWith('@lid') ? lidToPhone.get(b) ?? b : b; }, lidFor: () => undefined };
  const sent: { chat: string; text: string }[] = [], ids = new Map<string, string>();
  a.send = async (chat: string, text: string) => { sent.push({ chat, text }); const id = `m${sent.length}`; ids.set(text, id); return { id, status: 'acked' }; };
  a.noticeTarget = async (chat: string) => ({ jid: chat });
  const cfg = Config.parse({ profiles: { m: { cwd: here, notify: { enabled: true, groups: true } } },
    routes: [{ platform: 'whatsapp', chat: 'g@g.us', profile: 'm', mention: 'required', owners: ['u1'], allow_from: ['*'] }], defaults: { max_out_per_min: 1000 } });
  const o = new Orchestrator(cfg, { whatsapp: a as never }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-notify-')), noticeGapMs: 150, bareAnswerMinMs: 0 });
  t.after(() => o.shutdown());
  const f = asker(o, G);
  turnOf(o, G, [['member', 'u2']]);
  const to = (c: string) => sent.filter((x) => x.chat === c).map((x) => x.text);
  const { id } = await o.requestNotice(G, { targets: [DANA, 'whatsapp:15551234568', 'whatsapp:15551234569'], text: 'hi' });
  await o.handle(grp(`yes ${id}`, 'u3'));
  assert.deepEqual(f.turns, []);
  // The requester by lid.
  await o.handle(grp(`yes ${id}`, '22222222222222'));
  await until(() => to(DANA_JID).length === 1, 'the first send');
  // An owner (not the requester) stops the rest.
  await o.handle(grp(`no ${id}`, 'u1'));
  await until(() => to('g@g.us').some((l) => l.startsWith(`📨 Notification ${id}: sent`)), 'the report');
  assert.equal(to('15551234569@s.whatsapp.net').length, 0);
  // A two-sender turn is 403, not a throw.
  turnOf(o, G, [['member', 'u2'], ['member', 'u3']]);
  await refused(o.requestNotice(G, { targets: [DANA], text: 'x' }), 403, /2 senders/);
});

test('N2: once another line is in the DM after the preview, a bare yes goes to the agent, with a line; a reply or the id still answers', async (t) => {
  const { o, to, ids } = setup(); t.after(() => o.shutdown());
  const f = asker(o, D);
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA], text: 'hi' });
  await o.postLine(D, 'Shall I also book the room?');
  await o.handle(dm('yes'));
  await until(() => f.turns.length === 1, 'the yes reaches the agent');
  assert.deepEqual(to(DANA_JID), []);
  assert.ok(to('111@s.whatsapp.net').some((l) => l.startsWith(`📨 More messages came after notification ${id}`)));
  await o.handle({ ...dm('yes'), reply: { id: ids.get(to('111@s.whatsapp.net')[0])!, ours: true } });
  await report(to, '111@s.whatsapp.net', id);
  assert.deepEqual(to(DANA_JID), ['hi']);
});

test('in a DM, a yes that replies to or quotes another message is not an answer to the waiting request; to the preview, it is', async (t) => {
  const { o, to, ids } = setup(); t.after(() => o.shutdown());
  const f = asker(o, D);
  await o.postLine(D, 'Approve the other thing?');
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA], text: 'hi' });
  await o.handle({ ...dm('yes'), reply: { id: ids.get('Approve the other thing?')!, ours: true }, quoted: 'Approve the other thing?' });
  await o.handle({ ...dm('yes'), reply: { id: 'mine', ours: false, own: true } });
  await o.handle({ ...dm('yes'), quoted: 'something' });
  await until(() => f.turns.length === 3, 'three messages for the agent');
  assert.deepEqual(to(DANA_JID), []);
  // The preview itself still takes it.
  await o.handle({ ...dm('yes'), reply: { id: ids.get(to('111@s.whatsapp.net')[1])!, ours: true } });
  await report(to, '111@s.whatsapp.net', id);
  assert.deepEqual(to(DANA_JID), ['hi']);
});

test('in a DM, a yes that replies to notify\'s own follow-up line is a bare yes for the request, as with no reply', async (t) => {
  const { o, to, ids } = setup(); t.after(() => o.shutdown());
  const f = asker(o, D);
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA], text: 'hi' });
  await o.handle({ ...dm('yes'), at: undefined });
  const line = to('111@s.whatsapp.net').find((l) => l.includes('has no time on it'))!;
  await o.handle({ ...dm('yes'), reply: { id: ids.get(line)!, ours: true }, quoted: line });
  await report(to, '111@s.whatsapp.net', id);
  assert.deepEqual(to(DANA_JID), ['hi']);
  assert.equal(f.turns.length, 0);
});

test('notify\'s follow-up line is known as soon as it is out, while the chat\'s kept answers still go out after it', async (t) => {
  const { o, to, ids } = setup(); t.after(() => o.shutdown());
  const f = asker(o, D);
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA], text: 'hi' });
  const wa = (o as any).senders.whatsapp, send = wa.send;
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  wa.send = async (...a: unknown[]) => { if (String(a[1]).startsWith('An answer that could not')) await held; return send(...a); };
  (o as any).outbound.keepOwed(D, 'an old answer');
  const early = o.handle({ ...dm('yes'), at: undefined });
  const find = () => to('111@s.whatsapp.net').find((l) => l.includes('has no time on it'));
  await until(() => !!find(), 'the follow-up line');
  await sleep(0);
  // The kept answer is a line after the preview, so the bare word is not taken: the chat is told how to answer.
  await o.handle({ ...dm('yes'), reply: { id: ids.get(find()!)!, ours: true } });
  await until(() => to('111@s.whatsapp.net').some((l) => l.startsWith(`📨 More messages came after notification ${id}`)), 'the notify line');
  await until(() => f.turns.length === 1, 'the word goes to the agent');
  release();
  await early;
});

test('N7: after a request just ended, a bare word is told to reply to the preview or use the id', async (t) => {
  const { o, to } = setup(); t.after(() => o.shutdown());
  asker(o, D);
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA], text: 'hi' });
  (o as unknown as { closed: Map<string, number> }).closed.set(D, Date.now());
  await o.handle(dm('yes'));
  assert.ok(to('111@s.whatsapp.net').includes(`📨 A request here just ended, so a bare yes or no is not taken now. Reply to notification ${id}, or write yes ${id} or no ${id}.`));
});

test('N4: /stop stops every dispatch of the chat and names them all', async (t) => {
  const { o, to, ids } = setup({ noticeGapMs: 200 }); t.after(() => o.shutdown());
  asker(o, D);
  turnOf(o, D, [['owner', '111']]);
  const a = await o.requestNotice(D, { targets: [DANA, 'whatsapp:15551234568'], text: 'one' });
  await o.handle(dm(`yes ${a.id}`));
  const b = await o.requestNotice(D, { targets: ['whatsapp:15551234569', 'whatsapp:15551234570'], text: 'two' });
  await o.handle(dm(`yes ${b.id}`));
  void ids;
  await o.handle(dm('/stop'));
  const line = to('111@s.whatsapp.net').find((l) => l.startsWith('Stopped.'))!;
  assert.ok(line.includes(a.id) && line.includes(b.id), line);
});

test('N8: a request a restart dropped unanswered is said in its chat on the next start, once', async (t) => {
  const first = setup(); t.after(() => first.o.shutdown());
  turnOf(first.o, D, [['owner', '111']]);
  const { id } = await first.o.requestNotice(D, { targets: [DANA], text: 'hi' });
  const again = setup({ stateDir: first.dir }); t.after(() => again.o.shutdown());
  await again.o.restoreTurns();
  await until(() => again.to('111@s.whatsapp.net').length > 0, 'the dropped line');
  assert.deepEqual(again.to('111@s.whatsapp.net'), [`📨 Notification ${id} was dropped by a restart before an answer. Nothing was sent; ask again if it is still wanted.`]);
  await sleep(20);
  const third = setup({ stateDir: first.dir }); t.after(() => third.o.shutdown());
  await third.o.restoreTurns();
  await sleep(30);
  assert.deepEqual(third.to('111@s.whatsapp.net'), []);
});

test('N10: a throw in the dispatch loop is said in the chat', async (t) => {
  const { o, to } = setup(); t.after(() => o.shutdown());
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA], text: 'hi' });
  const book = (o as unknown as { notices: { runAll: unknown } }).notices;
  book.runAll = async () => { throw new Error('disk gone'); };
  await o.handle(dm(`yes ${id}`));
  await until(() => to('111@s.whatsapp.net').some((l) => l.includes('the sends stopped on an error (disk gone)')), 'the failure line');
});

test('F1: a held progress line, a file, a line that starts with the notify mark, or a line sent while the preview posts: a bare yes then is not the answer', async (t) => {
  const cases: [string, (o: Orchestrator) => Promise<unknown>][] = [
    ['progress', (o) => (o as unknown as { outbound: { reply(i: Inbound, t: string, held: boolean): Promise<void> } }).outbound.reply(dm(''), 'Working on it… shall I go on?', true)],
    ['mark', (o) => o.postLine(D, '📨 Shall I also book the room?')],
    ['file', async (o) => {
      const { writeFileSync } = await import('node:fs');
      const p = join(mkdtempSync(join(tmpdir(), 'angelia-notify-f-')), 'n.txt'); writeFileSync(p, 'x');
      (o as unknown as { senders: { whatsapp: Record<string, unknown> } }).senders.whatsapp.sendMedia = async () => ({ id: 'f1' });
      await o.sendMediaTo(D, { path: p, caption: 'Tidy the notes too?' }, true).catch(() => {});
    }],
  ];
  for (const [what, line] of cases) {
    const { o, to } = setup(); t.after(() => o.shutdown());
    asker(o, D);
    turnOf(o, D, [['owner', '111']]);
    const { id } = await o.requestNotice(D, { targets: [DANA], text: 'hi' });
    await line(o);
    await o.handle(dm('yes'));
    await sleep(30);
    assert.deepEqual(to(DANA_JID), [], what);
    assert.ok(to('111@s.whatsapp.net').some((l) => l.startsWith(`📨 More messages came after notification ${id}`)), what);
  }
  // A line sent while the preview is still on its way counts too: tracking starts at open.
  const { o, to, setHold } = setup(); t.after(() => o.shutdown());
  asker(o, D);
  turnOf(o, D, [['owner', '111']]);
  let release!: () => void; setHold(new Promise<void>((r) => { release = r; }));
  const req = o.requestNotice(D, { targets: [DANA], text: 'hi' });
  await sleep(10);
  const agentLine = o.postLine(D, 'Anything else?');
  setHold(undefined); release();
  await req; await agentLine;
  await o.handle(dm('yes'));
  await sleep(30);
  assert.deepEqual(to(DANA_JID), []);
});
