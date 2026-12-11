import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Acks, waStatus } from '../src/adapters/whatsapp/acks.js';
import { WhatsAppAdapter } from '../src/adapters/whatsapp/adapter.js';
import { ChatNotes, laterStatus } from '../src/core/session/notes.js';
import { Orchestrator, type Sent, type SendOptions } from '../src/core/orchestrator.js';
import { Config } from '../src/instance/config/schema.js';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import { exportChat } from '../src/instance/export.js';
import { sentLine, unconfirmed } from '../src/daemon/api/client.js';
import { request } from 'node:http';

const here = dirname(fileURLToPath(import.meta.url));

// B051: an agent's `angelia send` of a bare URL got "ok", and the owner never saw it. Baileys resolves
// sendMessage once the stanza is written to the socket, before WhatsApp's server answers, and the line
// was kept nowhere `angelia export` reads. These tests pin the record and the ack.

test('acks: a wait ends on the server\'s ack, on a refusal, or as `sent` when none comes', async () => {
  const told: string[] = [];
  const a = new Acks((chat, id, st) => told.push(`${chat}/${id}=${st}`));
  const w = a.wait('A1', 1000);
  a.report('c', 'A1', 'acked');
  assert.equal(await w, 'acked');
  const r = a.wait('A2', 1000);
  a.report('c', 'A2', 'failed');
  assert.equal(await r, 'failed');
  assert.equal(await a.wait('A3', 20), 'sent', 'no ack in time');
  a.report('c', 'A4', 'acked');
  assert.equal(await a.wait('A4', 20), 'acked', 'an ack that came before the wait counts');
  assert.deepEqual(told, ['c/A1=acked', 'c/A2=failed', 'c/A4=acked']);
  assert.equal(waStatus(0), 'failed'); assert.equal(waStatus(2), 'acked'); assert.equal(waStatus(3), 'delivered'); assert.equal(waStatus(4), 'read'); assert.equal(waStatus(1), undefined);
});

test('laterStatus: receipts never go back; a refusal wins over anything short of a reader', () => {
  assert.equal(laterStatus('acked', 'sent'), 'acked');
  assert.equal(laterStatus('sent', 'delivered'), 'delivered');
  assert.equal(laterStatus('read', 'delivered'), 'read');
  assert.equal(laterStatus('acked', 'failed'), 'failed');
  assert.equal(laterStatus('delivered', 'failed'), 'delivered');
  assert.equal(laterStatus('failed', 'acked'), 'failed');
  assert.equal(laterStatus(undefined, 'sent'), 'sent');
});

/** A Baileys socket as far as a send and its acks go; `ack` decides what the server says of each stanza. */
class AckSocket {
  ev = new EventEmitter();
  ws = new EventEmitter();
  user = { id: '1@s.whatsapp.net' };
  posts: { chat: string; content: Record<string, unknown> }[] = [];
  relays: string[] = [];
  /** Ids count across sockets, as WhatsApp's are unique. */
  static made = 0;
  constructor(readonly config: Record<string, unknown>, private readonly ack: (id: string, resend: boolean) => 'ok' | 'error' | 'none') {}
  /** A resend under the same id (B051's one retry). */
  async relayMessage(chat: string, _m: unknown, o: { messageId: string }) {
    this.relays.push(o.messageId);
    this.answer(chat, o.messageId, this.ack(o.messageId, true));
    return o.messageId;
  }
  private answer(chat: string, id: string, how: 'ok' | 'error' | 'none') {
    if (how !== 'none') setImmediate(() => this.ws.emit('CB:ack,class:message', { attrs: { id, from: chat, ...(how === 'error' ? { error: '479' } : {}) } }));
  }
  async sendMessage(chat: string, content: Record<string, unknown>) {
    this.posts.push({ chat, content });
    const id = `M${++AckSocket.made}`;
    this.answer(chat, id, this.ack(id, false));
    return { key: { id, remoteJid: chat, fromMe: true }, message: { conversation: 'x' } };
  }
  async groupMetadata(jid: string) { return { id: jid, subject: 'G', participants: [] }; }
  async end() {}
  open() { this.ev.emit('connection.update', { connection: 'open' }); }
}

/** `reopen`: a socket made after the first says open by itself (false: it never opens). */
async function waRig(ack: (id: string, resend: boolean) => 'ok' | 'error' | 'none', reopen = true) {
  const root = mkdtempSync(join(tmpdir(), 'angelia-b051-wa-'));
  const statuses: string[] = [];
  const socks: AckSocket[] = [];
  AckSocket.made = 0;
  let sock!: AckSocket;
  const a = new WhatsAppAdapter({
    authDir: join(root, 'auth'), pairing: 'qr', inboxFor: () => undefined, onInbound: async () => {}, log: () => {}, say: () => {},
    makeSocket: ((config: Record<string, unknown>) => {
      sock = new AckSocket(config, ack);
      socks.push(sock);
      const s = sock;
      if (socks.length > 1 && reopen) setTimeout(() => s.open(), 5);
      return s;
    }) as never,
    fetchVersion: async () => undefined, ackWaitMs: 50, reopenWaitMs: 200,
    onStatus: (_c, id, st) => statuses.push(`${id}=${st}`),
  });
  Object.assign(a as unknown as Record<string, unknown>, { version: Promise.resolve(undefined) });
  await a.start();
  sock.open();
  for (let n = 0; n < 50 && !a.connected; n++) await new Promise((r) => setImmediate(r));
  return { a, sock: () => sock, socks, statuses };
}

test('whatsapp: a confirmed bare-URL send waits for the server\'s ack and names its message', async () => {
  const { a, sock, statuses } = await waRig(() => 'ok');
  const s = await a.send('120363000000000000@g.us', 'https://example.com/report', undefined, { confirm: true });
  assert.deepEqual(s, { id: 'M1', status: 'acked' });
  assert.deepEqual(sock().posts[0].content, { text: 'https://example.com/report' }, 'the URL goes as written, no preview options of ours');
  // A receipt later moves it on.
  sock().ev.emit('messages.update', [{ key: { id: 'M1', remoteJid: '120363000000000000@g.us', fromMe: true }, update: { status: 3 } }]);
  sock().ev.emit('message-receipt.update', [{ key: { id: 'M1', remoteJid: '120363000000000000@g.us', fromMe: true }, receipt: { userJid: 'x', readTimestamp: 5 } }]);
  assert.deepEqual(statuses, ['M1=acked', 'M1=delivered', 'M1=read']);
  // Someone else's message is no status of ours.
  sock().ev.emit('messages.update', [{ key: { id: 'Z', remoteJid: 'c', fromMe: false }, update: { status: 4 } }]);
  assert.equal(statuses.length, 3);
  await a.stop();
});

test('whatsapp: the stanza written but never acked (a quietly dead socket): the socket is reopened, the message relayed once on the new one, then `sent`, not passed off as delivered', async () => {
  const { a, sock, socks } = await waRig(() => 'none');
  // Before B051 this resolved the same as a delivered one, and the API said ok with nothing else.
  assert.deepEqual(await a.send('1555@s.whatsapp.net', 'https://example.com', undefined, { confirm: true }), { id: 'M1', status: 'sent' });
  assert.equal(socks.length, 2, 'the silent socket was ended and a new one opened (M-new-1)');
  assert.deepEqual(socks[0].relays, [], 'no resend on the dead socket');
  assert.deepEqual(socks[1].relays, ['M1'], 'one resend, under the same id, on the new socket');
  assert.equal((a as unknown as { acks: Acks }).acks.pending, 0, 'a timed-out wait leaves nothing behind');
  // An owner's or a job's line, an answer, a file: no wait, no resend.
  assert.deepEqual(await a.send('1555@s.whatsapp.net', 'answer text'), { id: 'M2' }, 'an answer does not wait');
  const file = join(here, 'fake-claude.mjs');
  assert.deepEqual(await a.sendMedia('1555@s.whatsapp.net', { path: file, kind: 'document', mime: 'text/plain', bytes: 1, fileName: 'f' } as never), { id: 'M3' }, 'an owner\'s file does not wait');
  assert.deepEqual(sock().relays, ['M1']);
  assert.equal(socks.length, 2);
  await a.stop();
});

test('whatsapp: no ack, the socket reopened, the relay acked: acked, and later sends go on the new socket', async () => {
  const { a, socks } = await waRig((_id, resend) => (resend ? 'ok' : 'none'));
  assert.deepEqual(await a.send('1555@s.whatsapp.net', 'https://example.com', undefined, { confirm: true }), { id: 'M1', status: 'acked' });
  assert.deepEqual(socks[1].relays, ['M1']);
  assert.equal(a.statusOf('M1'), 'acked');
  await a.send('1555@s.whatsapp.net', 'next');
  assert.equal(socks[1].posts.length, 1, 'the next send is not lost on the dead socket');
  await a.stop();
});

test('whatsapp: no ack and no socket opens again: `sent`, no relay, no throw', async () => {
  const { a, socks } = await waRig(() => 'none', false);
  assert.deepEqual(await a.send('1555@s.whatsapp.net', 'https://example.com', undefined, { confirm: true }), { id: 'M1', status: 'sent' });
  assert.equal(socks.length, 2);
  assert.deepEqual(socks.flatMap((x) => x.relays), []);
  assert.equal(a.connected, false);
  await a.stop();
});

test('whatsapp: two sends miss their acks together: the socket is reopened once', async () => {
  const { a, socks } = await waRig((_id, resend) => (resend ? 'ok' : 'none'));
  const r = await Promise.all([
    a.send('1555@s.whatsapp.net', 'one', undefined, { confirm: true }),
    a.send('1555@s.whatsapp.net', 'two', undefined, { confirm: true }),
  ]);
  assert.deepEqual(r.map((x) => x.status), ['acked', 'acked']);
  assert.equal(socks.length, 2, 'one reopen, not two');
  assert.deepEqual(socks[1].relays.sort(), ['M1', 'M2']);
  await a.stop();
});

test('whatsapp: a refused stanza throws a final error naming the message, so it is not retried', async () => {
  const { a } = await waRig(() => 'error');
  await assert.rejects(a.send('1555@s.whatsapp.net', 'https://example.com', undefined, { confirm: true }), (e: Error & { final?: boolean; sentId?: string }) => e.final === true && e.sentId === 'M1' && /\(error 479\)/.test(e.message));
  await a.stop();
});

/** An orchestrator on a sender whose answer each test sets. */
function orch(send: (chat: string, text: string, o?: SendOptions) => Promise<Sent | void>, extra: { sendMedia?: (path: string, o?: SendOptions) => Promise<Sent>; statusOf?: (id: string) => 'delivered' | undefined; plugins?: unknown } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-b051-'));
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'whatsapp', chat: '120363000000000000@g.us', profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const media: string[] = [];
  const o = new Orchestrator(cfg, {
    whatsapp: {
      send: async (c: string, t: string, _th?: string, opt?: SendOptions) => send(c, t, opt),
      sendMedia: async (_c: string, m: { path: string }, _th?: string, opt?: SendOptions) => { media.push(m.path); return extra.sendMedia ? extra.sendMedia(m.path, opt) : { id: 'F1', status: 'acked' as const }; },
      ...(extra.statusOf ? { statusOf: extra.statusOf } : {}),
    },
  }, { stateDir: dir, sendRetryMs: [], chunkGapMs: [0, 0], bins: { 'claude-code': join(here, 'fake-claude.mjs') }, ...(extra.plugins ? { plugins: extra.plugins as never } : {}) });
  return { o, dir, cfg, media, key: 'whatsapp:120363000000000000@g.us' };
}

test('an agent\'s own send is kept as `agent send` with its id and status, never told back, and export shows it', async (t) => {
  const asked: (SendOptions | undefined)[] = [];
  const { o, dir, cfg, key } = orch(async (_c, _t, opt) => { asked.push(opt); return { id: 'W1', status: 'acked' }; });
  t.after(() => o.shutdown());
  const made = await o.postLine(key, 'https://example.com/x', undefined, { mentions: true, source: null, byChat: true });
  assert.deepEqual(made, [{ id: 'W1', status: 'acked' }]);
  assert.equal(asked[0]?.confirm, true, 'the agent\'s line waits for the ack');
  const notes = new ChatNotes(join(dir, 'posted-lines.json'));
  assert.deepEqual(notes.sentOf(key).map((n) => [n.text, n.source, n.ids, n.status]), [['https://example.com/x', 'agent send', ['W1'], 'acked']]);
  assert.deepEqual(notes.unseen(key).notes, [], 'the agent knows what it sent: never in its preface');
  // A later receipt from the platform.
  o.deliveryStatus('W1', 'read');
  const rows = exportChat(cfg, { version: 1, chats: {} } as never, key, { stateDir: dir, all: true });
  const row = rows.find((r) => r.source === 'agent send');
  assert.ok(row, JSON.stringify(rows));
  assert.deepEqual([row.text, row.ids, row.status, row.role], ['https://example.com/x', ['W1'], 'read', 'assistant']);
  // A job's line is unchanged: no ack wait, no ids, still told to the agent.
  await o.notify(key, 'job line', undefined, { source: 'job x', byChat: true });
  assert.equal(asked[1]?.confirm, undefined);
  assert.equal(new ChatNotes(join(dir, 'posted-lines.json')).unseen(key).notes.length, 1);
});

test('an agent send the platform refuses is kept as failed and the call fails', async (t) => {
  const { o, dir, key } = orch(async () => { throw Object.assign(new Error('whatsapp: the server refused message W9'), { final: true, sentId: 'W9' }); });
  t.after(() => o.shutdown());
  await assert.rejects(o.postLine(key, 'https://example.com', undefined, { source: null, byChat: true }), /refused/);
  assert.deepEqual(new ChatNotes(join(dir, 'posted-lines.json')).sentOf(key).map((n) => [n.source, n.ids, n.status]), [['agent send', ['W9'], 'failed']]);
});

test('api: /send and /send-media with the chat\'s own token answer the ids and status; the CLI prints them', async (t) => {
  const { o, dir, key } = orch(async () => ({ id: 'W2', status: 'sent' }));
  t.after(() => o.shutdown());
  const token = loadOrMintToken(join(dir, 'api.token'));
  const api = new ApiServer({ send: (k, x, f, source, byChat) => o.postLine(k, x, f, { mentions: true, source, byChat }), turn: async () => {}, sendMedia: (k, m, owner, source, byChat) => o.sendMediaTo(k, m, owner, source, byChat), routed: (k) => o.routed(k) }, token);
  const socket = join(dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket); t.after(() => api.close());
  const call = (path: string, body: unknown) => new Promise<Record<string, unknown>>((res, rej) => {
    const req = request({ socketPath: socket, path, method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => { const c: Buffer[] = []; r.on('data', (b: Buffer) => c.push(b)); r.on('end', () => res(JSON.parse(Buffer.concat(c).toString()))); });
    req.on('error', rej); req.end(JSON.stringify(body));
  });
  const mine = sessionToken(token, key);
  const r = await call('/send', { token: mine, key, text: 'https://example.com' });
  assert.deepEqual(r, { ok: true, ids: ['W2'], status: 'sent' });
  assert.match(sentLine(r), /^not confirmed id=W2 status=sent \(no ack from the platform; it may be lost\. Do not send it again before `angelia export`/);
  assert.equal(unconfirmed(r), true, 'the CLI exits non-zero');
  const file = join(here, 'fake-claude.mjs');
  const m = await call('/send-media', { token: mine, key, path: file, caption: 'chart' });
  assert.deepEqual(m, { ok: true, ids: ['F1'], status: 'acked' });
  assert.equal(sentLine(m), 'sent id=F1 status=acked');
  assert.equal(unconfirmed(m), false);
  // The owner's file says only ok (ids are the chat's own token's).
  const own = await call('/send-media', { token, key, path: file });
  assert.deepEqual(own, { ok: true });
  assert.equal(sentLine({ ok: true }), 'sent', 'an owner\'s or a job\'s send prints as before');
  const kept = new ChatNotes(join(dir, 'posted-lines.json')).sentOf(key);
  assert.deepEqual(kept.map((n) => [n.text, n.source, n.status]), [['https://example.com', 'agent send', 'sent'], ['[file: fake-claude.mjs] chart', 'agent send', 'acked'], ['[file: fake-claude.mjs]', 'owner', undefined]]);
});

const kept = (dir: string, key: string) => new ChatNotes(join(dir, 'posted-lines.json')).sentOf(key).map((n) => [n.source, n.ids, n.status]);

test('a two-part agent send whose second part is refused: kept failed, and a receipt for part one never lifts it', async (t) => {
  let n = 0;
  const { o, dir, key } = orch(async () => {
    n++;
    if (n === 1) return { id: 'P1', status: 'acked' };
    throw Object.assign(new Error('whatsapp: the server refused message P2'), { final: true, sentId: 'P2' });
  });
  t.after(() => o.shutdown());
  await assert.rejects(o.postLine(key, `${'a'.repeat(3400)}\n\n${'b'.repeat(3400)}`, undefined, { source: null, byChat: true }), /refused/);
  assert.deepEqual(kept(dir, key), [['agent send', ['P1', 'P2'], 'failed']]);
  o.deliveryStatus('P1', 'delivered');
  o.deliveryStatus('P1', 'read');
  assert.deepEqual(kept(dir, key), [['agent send', ['P1', 'P2'], 'failed']], 'part one read, part two still refused');
});

test('a two-part agent send: the line is as far as its least delivered part', async (t) => {
  let n = 0;
  const { o, dir, key } = orch(async () => ({ id: `Q${++n}`, status: 'acked' }));
  t.after(() => o.shutdown());
  await o.postLine(key, `${'a'.repeat(3400)}\n\n${'b'.repeat(3400)}`, undefined, { source: null, byChat: true });
  o.deliveryStatus('Q1', 'read');
  assert.deepEqual(kept(dir, key), [['agent send', ['Q1', 'Q2'], 'acked']], 'one part read is not the line read');
  o.deliveryStatus('Q2', 'delivered');
  assert.deepEqual(kept(dir, key), [['agent send', ['Q1', 'Q2'], 'delivered']]);
});

test('a long agent send goes as parts plus a file, and the file counts in the line', async (t) => {
  let n = 0;
  const { o, dir, key, media } = orch(async (_c, _t, opt) => { assert.equal(opt?.confirm, true); return { id: `L${++n}`, status: 'acked' }; },
    { sendMedia: async (_p, opt) => { assert.equal(opt?.confirm, true); return { id: 'LF', status: 'sent' }; } });
  t.after(() => o.shutdown());
  const made = await o.postLine(key, Array.from({ length: 6 }, (_, i) => String(i).repeat(3400)).join('\n\n'), undefined, { source: null, byChat: true });
  assert.equal(media.length, 1);
  assert.deepEqual(made.map((s) => s.id), ['L1', 'L2', 'L3', 'L4', 'LF']);
  assert.deepEqual(kept(dir, key), [['agent send', ['L1', 'L2', 'L3', 'L4', 'LF'], 'sent']], 'the file had no ack: the line has none');
});

test('an agent file the platform refuses is kept as failed', async (t) => {
  const { o, dir, key } = orch(async () => ({}), { sendMedia: async () => { throw Object.assign(new Error('whatsapp: the server refused message F9'), { final: true, sentId: 'F9' }); } });
  t.after(() => o.shutdown());
  await assert.rejects(o.sendMediaTo(key, { path: join(here, 'fake-claude.mjs') }, false, null, true), /refused/);
  assert.deepEqual(kept(dir, key), [['agent send', ['F9'], 'failed']]);
});

test('a receipt that came before the line was kept is applied when it is kept', async (t) => {
  const { o, dir, key } = orch(async () => ({ id: 'E1', status: 'acked' }), { statusOf: (id) => (id === 'E1' ? 'delivered' : undefined) });
  t.after(() => o.shutdown());
  o.deliveryStatus('E1', 'delivered'); // no line yet: nothing to change
  await o.postLine(key, 'https://example.com', undefined, { source: null, byChat: true });
  assert.deepEqual(kept(dir, key), [['agent send', ['E1'], 'delivered']]);
});

test('setStatus: an unknown id, or no change, is false (no log line)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-b051-n-'));
  const notes = new ChatNotes(join(dir, 'p.json'));
  assert.equal(notes.setStatus('nope', 'read'), false);
  notes.add('k', null, 'x', 'agent send', new Date(), { seen: true, statuses: { A: 'acked' } });
  assert.equal(notes.setStatus('A', 'acked'), false, 'nothing new');
  assert.equal(notes.setStatus('A', 'sent'), false, 'never back');
  assert.equal(notes.setStatus('A', 'delivered'), true);
  assert.deepEqual(new ChatNotes(join(dir, 'p.json')).sentOf('k').map((n) => n.status), ['delivered'], 'kept across a reload');
});

test('setStatus: an older record with ids and no per-part statuses is false when nothing changes (L-new-1)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-b051-o-'));
  const notes = new ChatNotes(join(dir, 'p.json'));
  notes.add('k', null, 'x', 'agent send', new Date(), { seen: true, ids: ['O1'], status: 'acked' });
  assert.equal(notes.setStatus('O1', 'acked'), false);
  assert.equal(notes.setStatus('O1', 'sent'), false);
  assert.equal(notes.setStatus('O1', 'read'), true);
});

test('after a part with no ack, the rest of a long agent send goes without waiting (L-new-5)', async (t) => {
  const asked: (boolean | undefined)[] = [];
  let n = 0;
  const { o, dir, key } = orch(async (_c, _t, opt) => { asked.push(opt?.confirm); n++; return { id: `U${n}`, status: n === 1 ? 'sent' : 'acked' }; });
  t.after(() => o.shutdown());
  await o.postLine(key, `${'a'.repeat(3400)}\n\n${'b'.repeat(3400)}`, undefined, { source: null, byChat: true });
  assert.deepEqual(asked, [true, undefined]);
  assert.deepEqual(kept(dir, key), [['agent send', ['U1', 'U2'], 'sent']]);
});

test('an agent send with no id at all is untracked alike for text and file; a part with no id beside named ones is lost (L-new-2)', async (t) => {
  const { o, dir, key } = orch(async () => ({}), { sendMedia: async () => ({}) as Sent });
  t.after(() => o.shutdown());
  assert.deepEqual(await o.postLine(key, 'x', undefined, { source: null, byChat: true }), [{}]);
  const f = await o.sendMediaTo(key, { path: join(here, 'fake-claude.mjs') }, false, null, true);
  assert.equal((f as Sent).status, undefined);
  assert.deepEqual(kept(dir, key).map((r) => r[2]), ['sent', 'sent']);
  let n = 0;
  const b = orch(async () => (++n === 1 ? { id: 'N1', status: 'acked' } : {}));
  t.after(() => b.o.shutdown());
  const made = await b.o.postLine(b.key, `${'a'.repeat(3400)}\n\n${'b'.repeat(3400)}`, undefined, { source: null, byChat: true });
  assert.deepEqual(made.map((s) => s.status), ['acked', 'sent'], 'the API says not confirmed');
  assert.deepEqual(kept(b.dir, b.key), [['agent send', ['N1'], 'failed']]);
});

test('an agent send a plugin platform takes is still kept for export', async (t) => {
  const plugins = { onNotify: async () => true, platformSenders: () => ({}) };
  const { o, dir, key } = orch(async () => { throw new Error('not here'); }, { plugins: new Proxy(plugins, { get: (tg, p) => (p in tg ? tg[p as keyof typeof tg] : undefined) }) });
  t.after(() => o.shutdown());
  assert.deepEqual(await o.postLine(key, 'via plugin', undefined, { source: null, byChat: true }), []);
  assert.deepEqual(kept(dir, key), [['agent send', undefined, 'sent']]);
});
