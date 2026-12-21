import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator, type OrchestratorOptions, type SendOptions } from '../src/core/orchestrator.js';
import { NoticeError } from '../src/core/notices.js';
import { ChatNotes } from '../src/core/session/notes.js';
import type { Inbound } from '../src/core/types.js';
import type { OriginKind } from '../src/core/turn-origin.js';
import { asker } from './asker.js';

/**
 * Notify in the orchestrator: who may ask (the one person of the running turn), the preview, the
 * requester's own answer (never the agent's, another member's or a bare word in a group), the sends
 * and the report.
 */
const here = dirname(fileURLToPath(import.meta.url));
const G = 'whatsapp:g@g.us', D = 'whatsapp:111@s.whatsapp.net', P = 'whatsapp:p@g.us';
const ROUTED = 'whatsapp:15550000009@s.whatsapp.net';
const DANA = 'whatsapp:15551234567', DANA_JID = '15551234567@s.whatsapp.net';

function setup(opts: OrchestratorOptions = {}, defaults: Record<string, unknown> = {}, routes: Record<string, unknown>[] = []) {
  const cfg = Config.parse({
    profiles: { m: { cwd: here, notify: { enabled: true, groups: true } }, plain: { cwd: here }, other: { cwd: here } },
    routes: [
      { platform: 'whatsapp', chat: 'g@g.us', profile: 'm', mention: 'required', owners: ['u1'], allow_from: ['*'] },
      { platform: 'whatsapp', chat: '111@s.whatsapp.net', profile: 'm' },
      { platform: 'whatsapp', chat: 'p@g.us', profile: 'plain', mention: 'required', owners: ['u1'], allow_from: ['*'] },
      { platform: 'whatsapp', chat: '15550000009@s.whatsapp.net', profile: 'other' },
      ...routes,
    ],
    defaults: { max_out_per_min: 1000, ...defaults },
  });
  const sent: { chat: string; text: string; o?: SendOptions }[] = [], ids = new Map<string, string>();
  const fail = new Set<string>(), reach: Record<string, boolean | undefined> = {}, lids: Record<string, string> = {};
  let n = 0;
  const sender = {
    send: async (chat: string, text: string, _t?: string, o?: SendOptions) => {
      if (fail.has(chat)) throw new Error('whatsapp: not connected');
      sent.push({ chat, text, o }); const id = `m${++n}`; ids.set(text, id); return { id, status: 'acked' as const };
    },
    reachable: async (chat: string) => (chat in reach ? reach[chat] : true),
    lidFor: (phone: string) => lids[phone],
  };
  const dir = mkdtempSync(join(tmpdir(), 'angelia-notify-'));
  const logs: string[] = [];
  const o = new Orchestrator(cfg, { whatsapp: sender }, { stateDir: dir, noticeGapMs: 0, bareAnswerMinMs: 0, log: (l) => logs.push(l), ...opts });
  const to = (chat: string) => sent.filter((s) => s.chat === chat).map((s) => s.text);
  return { o, sent, ids, fail, reach, lids, dir, to, logs };
}

/** The running turn of a chat, as the daemon's facts would say: these items, nothing pending, no task open. */
function turnOf(o: Orchestrator, key: string, items: [OriginKind, string][]) {
  o.turnOrigin = (k: string) => (k === key
    ? { running: true, turn: 't1', started: '', backend: 'claude-code', pending: false, items: items.map(([kind, sender]) => ({ kind, sender, chat: key, at: '' })), session_clean: true }
    : { running: false, session_clean: true });
  o.openTasks = () => 0;
}

const at = () => Date.now();
const grp = (text: string, sender: string, extra: Partial<Inbound> = {}): Inbound => ({ platform: 'whatsapp', chat: 'g@g.us', sender, text: `@bot ${text}`, isGroup: true, mentioned: true, botMentions: ['@bot'], media: [], at: at(), ...extra });
const dm = (text: string): Inbound => ({ platform: 'whatsapp', chat: '111@s.whatsapp.net', sender: '111', text, isGroup: false, mentioned: false, media: [], at: at() });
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
  // mention: required: a `yes <id>` that does not tag the bot never gets past the gate, so the preview says so.
  assert.equal(preview, `📨 Notification ${id} to Dana (+15551234567):\n"Meeting at 18:00"\nReply to this message with yes to send or no to cancel, or tag me and write yes ${id} or no ${id}. It expires in 10 minutes.`);
  assert.notEqual(sent[0].o?.mentions, true);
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
  assert.deepEqual(rows.map((r) => [r.answer, r.requester, r.target, r.status]), [['yes', 'u2', DANA, 'acked']]);
});

test('in a DM a bare yes from its user sends', async (t) => {
  const { o, to } = setup(); t.after(() => o.shutdown());
  const f = asker(o, D);
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA], text: 'hi' });
  await o.handle(dm('yes'));
  await until(() => to('111@s.whatsapp.net').some((l) => l.startsWith(`📨 Notification ${id}: sent`)), 'the report');
  assert.deepEqual(to(DANA_JID), ['hi']);
  assert.deepEqual(f.turns, []);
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

test('refusals: a job\'s turn, two senders, no turn, a profile without notify, a target not on WhatsApp, WhatsApp offline, bad text', async (t) => {
  const { o, reach } = setup(); t.after(() => o.shutdown());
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
  await refused(o.requestNotice(G, { targets: [DANA], text: 'x'.repeat(4001) }), 400, /4000/);
  reach[DANA_JID] = false;
  await refused(o.requestNotice(G, req), 404, /\+15551234567/);
  reach[DANA_JID] = undefined;
  await refused(o.requestNotice(G, req), 404, /WhatsApp is not connected/);
});

test('a second request in the chat while one waits: 429, before any WhatsApp lookup', async (t) => {
  const { o, reach } = setup(); t.after(() => o.shutdown());
  turnOf(o, G, [['member', 'u2']]);
  await o.requestNotice(G, { targets: [DANA], text: 'hi' });
  reach[DANA_JID] = undefined; // a lookup would refuse with 404: the 429 comes first
  await refused(o.requestNotice(G, { targets: [DANA], text: 'again' }), 429, /already waiting/);
});

test('a send that throws is failed in the report; the next target still goes, as written, with no mentions', async (t) => {
  const { o, to, fail, sent } = setup(); t.after(() => o.shutdown());
  turnOf(o, D, [['owner', '111']]);
  fail.add(DANA_JID);
  const { id } = await o.requestNotice(D, { targets: [DANA, 'whatsapp:x@g.us'], names: ['Dana', 'Course 33'], text: 'call @15551234567' });
  await o.handle(dm(`yes ${id}`));
  await until(() => to('111@s.whatsapp.net').some((l) => l.startsWith(`📨 Notification ${id}: sent`)), 'the report');
  assert.ok(to('111@s.whatsapp.net').includes(`📨 Notification ${id}: sent to 1 of 2. Dana: failed (whatsapp: not connected). Course 33 (x): acked.`), to('111@s.whatsapp.net').join(' | '));
  const s = sent.find((x) => x.chat === 'x@g.us')!;
  assert.equal(s.text, 'call @15551234567');
  assert.notEqual(s.o?.mentions, true);
  assert.equal(s.o?.asWritten, true, 'the adapter rewrites nothing, not even a phone to a lid');
  assert.equal(s.o?.confirm, true);
});

test('a routed target gets the text in its posted lines, from notify <id>', async (t) => {
  const { o, to, dir } = setup(); t.after(() => o.shutdown());
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: ['whatsapp:15550000009'], text: 'see you' });
  await o.handle(dm('yes'));
  await until(() => to('111@s.whatsapp.net').some((l) => l.startsWith(`📨 Notification ${id}: sent`)), 'the report');
  const notes = new ChatNotes(join(dir, 'posted-lines.json')).unseen(ROUTED).notes;
  assert.deepEqual(notes.map((x) => [x.text, x.source]), [['see you', `notify ${id}`]]);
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

test('the daily cap refuses with 429 before any WhatsApp lookup', async (t) => {
  const { o, reach } = setup({}, { notify: { daily_cap: 1 } }); t.after(() => o.shutdown());
  turnOf(o, G, [['member', 'u2']]);
  reach[DANA_JID] = undefined; // a lookup would refuse with 404: the 429 comes first
  await refused(o.requestNotice(G, { targets: [DANA, 'whatsapp:15551234568'], text: 'hi' }), 429, /daily cap of 1/);
});

test('each notify send takes a slot of the instance\'s WhatsApp rate limit first', async (t) => {
  const { o, to, sent } = setup(); t.after(() => o.shutdown());
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: [DANA, 'whatsapp:15551234568'], text: 'hi' });
  const rate = (o as unknown as { rateFor(p: string): { acquire(first: boolean): Promise<void> } }).rateFor('whatsapp');
  const order: string[] = [];
  const acquire = rate.acquire.bind(rate);
  rate.acquire = async (first) => { order.push(`slot ${sent.length}`); await acquire(first); };
  await o.handle(dm('yes'));
  await until(() => to('111@s.whatsapp.net').some((l) => l.startsWith(`📨 Notification ${id}: sent`)), 'the report');
  // Two sends after the preview (sent.length 1, then 2): each took a slot before it went out.
  assert.deepEqual(order.slice(0, 2), ['slot 1', 'slot 2']);
});

test('a preview that cannot be posted: the request is dropped with a failed row, not no', async (t) => {
  const { o, fail, dir } = setup({ sendRetryMs: [] }); t.after(() => o.shutdown());
  turnOf(o, G, [['member', 'u2']]);
  fail.add('g@g.us');
  await assert.rejects(o.requestNotice(G, { targets: [DANA], text: 'hi' }));
  const rows = readFileSync(join(dir, 'notify.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => [r.answer, r.targets]), [['failed', [DANA]]]);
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

test('a routed target whose DM route is its @lid gets the text in that chat\'s posted lines', async (t) => {
  const { o, to, dir, lids } = setup({}, {}, [{ platform: 'whatsapp', chat: '77777777777777@lid', profile: 'other' }]);
  t.after(() => o.shutdown());
  lids['15550000077'] = '77777777777777';
  turnOf(o, D, [['owner', '111']]);
  const { id } = await o.requestNotice(D, { targets: ['whatsapp:15550000077'], text: 'see you' });
  await o.handle(dm('yes'));
  await until(() => to('111@s.whatsapp.net').some((l) => l.startsWith(`📨 Notification ${id}: sent`)), 'the report');
  assert.deepEqual(to('15550000077@s.whatsapp.net'), ['see you']);
  const notes = new ChatNotes(join(dir, 'posted-lines.json')).unseen('whatsapp:77777777777777@lid').notes;
  assert.deepEqual(notes.map((x) => [x.text, x.source]), [['see you', `notify ${id}`]]);
});

test('the daily cap counts targets of a request still waiting: two chats that together pass it, the second gets 429', async (t) => {
  const { o, reach, logs } = setup({}, { notify: { daily_cap: 3 } }); t.after(() => o.shutdown());
  turnOf(o, G, [['member', 'u2']]);
  const { id } = await o.requestNotice(G, { targets: [DANA, 'whatsapp:15551234568'], text: 'hi' });
  turnOf(o, D, [['owner', '111']]);
  await refused(o.requestNotice(D, { targets: [DANA, 'whatsapp:15551234569'], text: 'hi' }), 429, /daily cap of 3/);
  // A target check that refuses gives the hold back, with no ledger row.
  reach['15551234569@s.whatsapp.net'] = false;
  await refused(o.requestNotice(D, { targets: ['whatsapp:15551234569'], text: 'hi' }), 404, /not on WhatsApp/);
  delete reach['15551234569@s.whatsapp.net'];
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
