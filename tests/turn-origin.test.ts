import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { GrantBook, grantRefusal } from '../src/core/turn-origin.js';
import type { Inbound } from '../src/core/types.js';
import { ROW, stubChat, until, wait } from './tui-stub.js';

const here = dirname(fileURLToPath(import.meta.url));
process.env.ANGELIA_STATE_DIR ??= mkdtempSync(join(tmpdir(), 'angelia-turn-origin-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-turn-origin-${process.pid}`;

const GROUP = 'telegram:-100';
const OWNER = 'u1', MEMBER = 'u2';

/** A daemon's API on a fake print-mode Claude: a group (owner u1, everyone may talk), a DM, another profile. */
async function setup(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-origin-'));
  const cfg = Config.parse({
    profiles: { a: { cwd: here, accept_from: ['b'], answer_from: ['b'] }, b: { cwd: here } },
    routes: [
      { platform: 'telegram', chat: -100, profile: 'a', owners: [OWNER], allow_from: ['*'], mention: 'any' },
      { platform: 'telegram', chat: 2, profile: 'b' },
    ],
    defaults: { max_out_per_min: 1000 },
  });
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} }, whatsapp: { send: async () => {} } },
    { stateDir: dir, bins: { 'claude-code': join(here, 'fake-claude.mjs') } });
  const token = loadOrMintToken(join(dir, 'api.token'));
  const api = new ApiServer(apiDeps(o, cfg, () => ({})), token);
  const socket = join(dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(async () => { await api.close(); await o.shutdown(); });
  return { o, token, socket, chat: sessionToken(token, GROUP), peer: sessionToken(token, 'telegram:2') };
}

function call(socket: string, method: 'GET' | 'POST', path: string, bearer: string, body?: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ socketPath: socket, path, method, headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const origin = (s: string, tok: string, key = GROUP) => call(s, 'GET', `/turn-origin?key=${encodeURIComponent(key)}`, tok);
const grant = (s: string, tok: string, key = GROUP) => call(s, 'POST', '/turn-origin/grant', tok, { key });
const check = (s: string, tok: string, g: string, key = GROUP) => call(s, 'POST', '/turn-origin/check', tok, { key, grant: g });

const msg = (sender: string, text: string, chat = '-100'): Inbound => ({ platform: 'telegram', chat, sender, senderName: sender, text, isGroup: chat.startsWith('-'), mentioned: true, media: [] });

async function untilA(ok: () => Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await ok())) { if (Date.now() > end) throw new Error('timed out'); await wait(20); }
}

async function running(socket: string, tok: string) {
  const end = Date.now() + 10_000;
  for (;;) {
    const r = await origin(socket, tok);
    if (r.body.running) return r.body;
    if (Date.now() > end) throw new Error('no turn started');
    await wait(20);
  }
}

describe('turn origin, print mode', { concurrency: true, timeout: 120_000 }, () => {
  test('idle: running false; the owner\'s token and another chat\'s token are refused', async (t) => {
    const { socket, token, chat, peer } = await setup(t);
    assert.deepEqual((await origin(socket, chat)).body, { running: false });
    assert.equal((await origin(socket, token)).status, 403, 'owner token');
    assert.equal((await origin(socket, peer)).status, 403, 'another session\'s token');
    assert.equal((await grant(socket, token)).status, 403);
    assert.equal((await grant(socket, peer)).status, 403);
    assert.equal((await check(socket, token, 'x')).status, 403);
    assert.equal((await grant(socket, chat)).status, 409, 'no turn: refused');
  });

  test('an owner\'s message: running, one owner item; a grant works once and dies at turn end', async (t) => {
    const { o, socket, chat } = await setup(t);
    void o.handle(msg(OWNER, 'HANG please'));
    const r = await running(socket, chat);
    assert.equal(r.backend, 'claude-code');
    assert.equal(r.items.length, 1);
    assert.deepEqual({ kind: r.items[0].kind, sender: r.items[0].sender, chat: r.items[0].chat }, { kind: 'owner', sender: OWNER, chat: GROUP });
    const g = await grant(socket, chat);
    assert.equal(g.status, 200);
    assert.equal(g.body.turn, r.turn);
    assert.deepEqual((await check(socket, chat, g.body.grant)).body, { valid: true, turn: r.turn });
    assert.equal((await check(socket, chat, g.body.grant)).body.valid, false, 'one use');
    const g2 = await grant(socket, chat);
    assert.equal(g2.status, 200);
    await o.appCommand(GROUP, 'stop');
    await untilA(async () => !(await origin(socket, chat)).body.running);
    assert.equal((await check(socket, chat, g2.body.grant)).body.valid, false, 'dies at turn end');
  });

  test('a group member who is not an owner: member, grant refused', async (t) => {
    const { o, socket, chat } = await setup(t);
    void o.handle(msg(MEMBER, 'HANG please'));
    const r = await running(socket, chat);
    assert.equal(r.items[0].kind, 'member');
    assert.equal(r.items[0].sender, MEMBER);
    const g = await grant(socket, chat);
    assert.equal(g.status, 409);
    assert.match(g.body.error, /member/);
  });

  test('another profile\'s angelia turn: profile', async (t) => {
    const { socket, chat, peer } = await setup(t);
    assert.equal((await call(socket, 'POST', '/turn', peer, { key: GROUP, from: 'telegram:2', text: 'HANG task' })).status, 200);
    const r = await running(socket, chat);
    assert.equal(r.items[0].kind, 'profile');
    assert.equal(r.items[0].chat, 'telegram:2');
    assert.equal((await grant(socket, chat)).status, 409);
  });

  test('a job\'s turn: job; angelia turn with the owner\'s token: turn', async (t) => {
    const { o, socket, token, chat } = await setup(t);
    assert.equal((await call(socket, 'POST', '/turn', token, { key: GROUP, text: 'HANG job', source: 'job digest' })).status, 200);
    let r = await running(socket, chat);
    assert.deepEqual([r.items[0].kind, r.items[0].sender], ['job', 'digest']);
    await o.appCommand(GROUP, 'stop');
    await untilA(async () => !(await origin(socket, chat)).body.running);
    assert.equal((await call(socket, 'POST', '/turn', token, { key: GROUP, text: 'HANG plain' })).status, 200);
    r = await running(socket, chat);
    assert.equal(r.items[0].kind, 'turn');
    assert.equal((await grant(socket, chat)).status, 409);
    await o.appCommand(GROUP, 'stop');
    await untilA(async () => !(await origin(socket, chat)).body.running);
    // The chat's own agent cannot pass itself off as the owner: its own angelia turn is a turn.
    assert.equal((await call(socket, 'POST', '/turn', chat, { key: GROUP, text: 'HANG self' })).status, 200);
    r = await running(socket, chat);
    assert.equal(r.items[0].kind, 'turn');
  });

  test('angelia ask being answered: an ask item, and no grant while it runs', async (t) => {
    const { o, socket, chat } = await setup(t);
    void o.handle(msg(OWNER, 'HANG please'));
    await running(socket, chat);
    const q = o.ask(GROUP, 'ASKSLOW what is up', 'telegram:2');
    await untilA(async () => (await origin(socket, chat)).body.items.length === 2);
    const r = (await origin(socket, chat)).body;
    assert.deepEqual(r.items.map((x: { kind: string }) => x.kind), ['owner', 'ask']);
    assert.equal(r.items[1].chat, 'telegram:2');
    assert.equal((await grant(socket, chat)).status, 409);
    await q;
    assert.equal((await origin(socket, chat)).body.items.length, 1);
    assert.equal((await grant(socket, chat)).status, 200);
  });

  test('print mode: a message behind the turn waits in the queue and is not counted in it', async (t) => {
    const { o, socket, chat } = await setup(t);
    void o.handle(msg(OWNER, 'HANG please'));
    await running(socket, chat);
    void o.handle(msg(MEMBER, 'later'));
    await wait(200);
    const r = (await origin(socket, chat)).body;
    assert.deepEqual(r.items.map((x: { kind: string }) => x.kind), ['owner']);
  });
});

describe('turn origin, tmux (claude-code tui)', { concurrency: true, timeout: 120_000 }, () => {
  const working = (p: { rows: (...r: object[]) => void; prompt: () => object; show: (s: 'busy') => void }) => { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); };

  test('owner turn gives a grant; a non-owner pressed in late turns it into a refusal', { timeout: 60_000 }, async (t) => {
    const c = await stubChat();
    t.after(() => c.o.shutdown());
    // A group with one owner where everyone may talk.
    const cfg = (c.o as any).cfg;
    Object.assign(cfg.routes[0], { owners: [OWNER], allow_from: ['*'], mention: 'any' });
    c.onEnter((n, p) => { if (n === 1) working(p); });
    const say = (sender: string, text: string) => c.o.handle({ platform: 'telegram', chat: '1', sender, senderName: sender, text, isGroup: true, mentioned: true, media: [] });
    const first = say(OWNER, 'one');
    await until(() => c.pane()?.enters === 1);
    await wait(150);
    let o = c.o.turnOrigin(c.key);
    assert.equal(o.running, true);
    assert.ok(o.running && o.items.length === 1 && o.items[0].kind === 'owner');
    assert.ok(o.running && o.backend === 'claude-code');
    const g = c.o.turnGrant(c.key);
    assert.ok('grant' in g, JSON.stringify(g));
    await say(MEMBER, 'two');
    o = c.o.turnOrigin(c.key);
    assert.ok(o.running);
    assert.deepEqual(o.running && o.items.map((x) => x.kind), ['owner', 'member']);
    const refused = c.o.turnGrant(c.key);
    assert.ok('refused' in refused && /member/.test(refused.refused));
    const used = c.o.turnGrantCheck(c.key, (g as { grant: string }).grant);
    assert.equal(used.valid, false, 'the grant given before the member wrote no longer holds');
    const p = c.pane();
    p.rows(ROW.queuedPrompt(p.queued[0]), ROW.result('t1'), ROW.text('Both.'));
    p.show('idle');
    p.stop('Both.');
    await first;
    await until(() => !c.o.turnOrigin(c.key).running);
  });
});

describe('grant book', () => {
  test('expires, one use, wrong key, turn end', () => {
    let now = 1000;
    const b = new GrantBook(100, () => now);
    const g = b.give('k', 't');
    assert.equal(b.take('other', g.grant), undefined);
    assert.equal(b.take('k', g.grant), undefined, 'a wrong-key try used it up');
    const g2 = b.give('k', 't');
    now += 200;
    assert.equal(b.take('k', g2.grant), undefined, 'expired');
    const g3 = b.give('k', 't');
    b.endTurn('k', 't');
    assert.equal(b.take('k', g3.grant), undefined, 'ended with its turn');
    const g4 = b.give('k', 't');
    assert.deepEqual(b.take('k', g4.grant), { turn: 't' });
  });

  test('refusals', () => {
    assert.match(grantRefusal({ running: false })!, /no turn/);
    assert.equal(grantRefusal({ running: true, turn: 't', started: '', backend: 'x', items: [{ kind: 'owner', sender: 'a', chat: 'c', at: '' }] }), undefined);
    assert.match(grantRefusal({ running: true, turn: 't', started: '', backend: 'x', items: [{ kind: 'owner', sender: 'a', chat: 'c', at: '' }, { kind: 'app', sender: 'a', chat: 'c', at: '' }] })!, /app/);
  });
});
