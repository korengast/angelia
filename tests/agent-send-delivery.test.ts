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
import { sentLine } from '../src/daemon/api/client.js';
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
  constructor(readonly config: Record<string, unknown>, private readonly ack: (id: string) => 'ok' | 'error' | 'none') {}
  async sendMessage(chat: string, content: Record<string, unknown>) {
    this.posts.push({ chat, content });
    const id = `M${this.posts.length}`;
    const how = this.ack(id);
    if (how !== 'none') setImmediate(() => this.ws.emit('CB:ack,class:message', { attrs: { id, from: chat, ...(how === 'error' ? { error: '479' } : {}) } }));
    return { key: { id, remoteJid: chat, fromMe: true }, message: { conversation: 'x' } };
  }
  async groupMetadata(jid: string) { return { id: jid, subject: 'G', participants: [] }; }
  async end() {}
  open() { this.ev.emit('connection.update', { connection: 'open' }); }
}

async function waRig(ack: (id: string) => 'ok' | 'error' | 'none') {
  const root = mkdtempSync(join(tmpdir(), 'angelia-b051-wa-'));
  const statuses: string[] = [];
  let sock!: AckSocket;
  const a = new WhatsAppAdapter({
    authDir: join(root, 'auth'), pairing: 'qr', inboxFor: () => undefined, onInbound: async () => {}, log: () => {}, say: () => {},
    makeSocket: ((config: Record<string, unknown>) => (sock = new AckSocket(config, ack))) as never,
    fetchVersion: async () => undefined, ackWaitMs: 50,
    onStatus: (_c, id, st) => statuses.push(`${id}=${st}`),
  });
  Object.assign(a as unknown as Record<string, unknown>, { version: Promise.resolve(undefined) });
  await a.start();
  sock.open();
  for (let n = 0; n < 50 && !a.connected; n++) await new Promise((r) => setImmediate(r));
  return { a, sock: () => sock, statuses };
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

test('whatsapp: the stanza written but never acked (a quietly dead socket) is `sent`, not passed off as delivered', async () => {
  const { a } = await waRig(() => 'none');
  // Before B051 this resolved the same as a delivered one, and the API said ok with nothing else.
  assert.deepEqual(await a.send('1555@s.whatsapp.net', 'https://example.com', undefined, { confirm: true }), { id: 'M1', status: 'sent' });
  assert.deepEqual(await a.send('1555@s.whatsapp.net', 'answer text'), { id: 'M2' }, 'an answer does not wait');
  await a.stop();
});

test('whatsapp: a refused stanza throws a final error naming the message, so it is not retried', async () => {
  const { a } = await waRig(() => 'error');
  await assert.rejects(a.send('1555@s.whatsapp.net', 'https://example.com', undefined, { confirm: true }), (e: Error & { final?: boolean; sentId?: string }) => e.final === true && e.sentId === 'M1');
  await a.stop();
});

/** An orchestrator on a sender whose answer each test sets. */
function orch(send: (chat: string, text: string, o?: SendOptions) => Promise<Sent | void>) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-b051-'));
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'whatsapp', chat: '120363000000000000@g.us', profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const media: string[] = [];
  const o = new Orchestrator(cfg, {
    whatsapp: { send: async (c: string, t: string, _th?: string, opt?: SendOptions) => send(c, t, opt), sendMedia: async (_c: string, m: { path: string }) => { media.push(m.path); return { id: 'F1', status: 'acked' as const }; } },
  }, { stateDir: dir, sendRetryMs: [], bins: { 'claude-code': join(here, 'fake-claude.mjs') } });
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
  assert.match(sentLine(r), /^sent id=W2 status=sent \(no ack from the platform yet/);
  const file = join(here, 'fake-claude.mjs');
  const m = await call('/send-media', { token: mine, key, path: file, caption: 'chart' });
  assert.deepEqual(m, { ok: true, ids: ['F1'], status: 'acked' });
  assert.equal(sentLine(m), 'sent id=F1 status=acked');
  assert.equal(sentLine({ ok: true }), 'sent', 'an owner\'s or a job\'s send prints as before');
  const kept = new ChatNotes(join(dir, 'posted-lines.json')).sentOf(key);
  assert.deepEqual(kept.map((n) => [n.text, n.source, n.status]), [['https://example.com', 'agent send', 'sent'], ['[file: fake-claude.mjs] chart', 'agent send', 'acked']]);
});
