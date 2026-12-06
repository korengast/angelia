import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import { Config } from '../src/instance/config/schema.js';
import { markFromDisk, Orchestrator } from '../src/core/orchestrator.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { GrantBook, grantRefusal, listedOwner, SessionLedger, type TurnOrigin } from '../src/core/turn-origin.js';
import { unreadJoinsText } from '../src/brain/tui.js';
import type { Inbound } from '../src/core/types.js';
import { ROW, stubChat, until, wait } from './tui-stub.js';

const here = dirname(fileURLToPath(import.meta.url));
process.env.ANGELIA_STATE_DIR ??= mkdtempSync(join(tmpdir(), 'angelia-turn-origin-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-turn-origin-${process.pid}`;

const GROUP = 'telegram:-100';
const OWNER = 'u1', MEMBER = 'u2';

/** A daemon's API on a fake print-mode Claude: a group (owner u1, everyone may talk), a DM, another profile. */
async function setup(t: { after(fn: () => unknown): void }, owners: string[] = [`telegram:${OWNER}`]) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-origin-'));
  const cfg = Config.parse({
    profiles: { a: { cwd: here, accept_from: ['b'], answer_from: ['b'] }, b: { cwd: here } },
    routes: [
      { platform: 'telegram', chat: -100, profile: 'a', owners: [OWNER], allow_from: ['*'], mention: 'any' },
      { platform: 'telegram', chat: 2, profile: 'b' },
    ],
    defaults: { max_out_per_min: 1000 },
    ...(owners.length ? { turn_origin: { owners } } : {}),
  });
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} }, whatsapp: { send: async () => {} } },
    { stateDir: dir, bins: { 'claude-code': join(here, 'fake-claude.mjs') } });
  const token = loadOrMintToken(join(dir, 'api.token'));
  const api = new ApiServer(apiDeps(o, cfg, () => ({})), token);
  const socket = join(dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(async () => { await api.close(); await o.shutdown(); });
  return { o, api, dir, token, socket, chat: sessionToken(token, GROUP), peer: sessionToken(token, 'telegram:2') };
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


const stop = async (o: Orchestrator, socket: string, tok: string) => {
  await o.appCommand(GROUP, 'stop');
  await untilA(async () => !(await origin(socket, tok)).body.running);
};
const kinds = (r: { items: { kind: string }[] }) => r.items.map((x) => x.kind);

describe('turn origin API, print mode', { concurrency: true, timeout: 60_000 }, () => {
  test('idle: running false, session not known clean; the owner\'s and another chat\'s tokens are refused', async (t) => {
    const { socket, token, chat, peer } = await setup(t);
    const idle = (await origin(socket, chat)).body;
    assert.equal(idle.running, false);
    assert.equal(idle.session_clean, false);
    assert.match(idle.session_reason, /no turn/);
    assert.equal((await origin(socket, token)).status, 403, 'owner token');
    assert.equal((await origin(socket, peer)).status, 403, 'another session\'s token');
    assert.equal((await grant(socket, token)).status, 403);
    assert.equal((await grant(socket, peer)).status, 403);
    assert.equal((await check(socket, token, 'x')).status, 403);
    assert.equal((await grant(socket, chat)).status, 409, 'no turn: refused');
  });

  test('an owner\'s message in a new session: clean, a grant works once, a second replaces it, it dies at turn end', async (t) => {
    const { o, socket, chat } = await setup(t);
    void o.handle(msg(OWNER, 'HANG please'));
    const r = await running(socket, chat);
    assert.equal(r.backend, 'claude-code');
    assert.deepEqual({ kind: r.items[0].kind, sender: r.items[0].sender, chat: r.items[0].chat }, { kind: 'owner', sender: OWNER, chat: GROUP });
    assert.equal(r.items.length, 1);
    await untilA(async () => (await origin(socket, chat)).body.pending === false);
    assert.equal((await origin(socket, chat)).body.session_clean, true);
    const g = await grant(socket, chat);
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.equal(g.body.turn, r.turn);
    assert.deepEqual((await check(socket, chat, g.body.grant)).body, { valid: true, turn: r.turn });
    assert.equal((await check(socket, chat, g.body.grant)).body.valid, false, 'one use');
    const a = await grant(socket, chat), b = await grant(socket, chat);
    assert.equal((await check(socket, chat, a.body.grant)).body.valid, false, 'replaced by the next grant of the turn');
    const c = await grant(socket, chat);
    assert.equal((await check(socket, chat, b.body.grant)).body.valid, false);
    await stop(o, socket, chat);
    assert.equal((await check(socket, chat, c.body.grant)).body.valid, false, 'dies at turn end');
  });

  test('no turn_origin.owners: even a route owner gets no grant', async (t) => {
    const { o, socket, chat } = await setup(t, []);
    void o.handle(msg(OWNER, 'HANG please'));
    const r = await running(socket, chat);
    assert.equal(r.items[0].kind, 'member', 'a route owner is not an instance owner');
    const g = await grant(socket, chat);
    assert.equal(g.status, 409);
    assert.match(g.body.error, /turn_origin\.owners/);
  });

  test('a DM from a person not listed: member, no grant', async (t) => {
    const { o, socket, peer } = await setup(t);
    void o.handle(msg('2', 'HANG hi', '2'));
    const end = Date.now() + 10_000;
    let r;
    while (!(r = (await origin(socket, peer, 'telegram:2')).body).running) { if (Date.now() > end) throw new Error('no turn'); await wait(20); }
    assert.equal(r.items[0].kind, 'member');
    assert.equal((await grant(socket, peer, 'telegram:2')).status, 409);
    await o.appCommand('telegram:2', 'stop');
  });

  test('a group member: member, grant refused', async (t) => {
    const { o, socket, chat } = await setup(t);
    void o.handle(msg(MEMBER, 'HANG please'));
    const r = await running(socket, chat);
    assert.equal(r.items[0].kind, 'member');
    const g = await grant(socket, chat);
    assert.equal(g.status, 409);
    assert.match(g.body.error, /member/);
  });

  test('a member\'s earlier turn leaves the session not clean; /new starts a clean one', async (t) => {
    const { o, socket, chat } = await setup(t);
    await o.handle(msg(MEMBER, 'hello'));
    void o.handle(msg(OWNER, 'HANG now'));
    let r = await running(socket, chat);
    assert.deepEqual(kinds(r), ['owner']);
    assert.equal(r.session_clean, false);
    assert.match(r.session_reason, /member/);
    const g = await grant(socket, chat);
    assert.equal(g.status, 409);
    assert.match(g.body.error, /session is not clean/);
    await o.appCommand(GROUP, 'new');
    await untilA(async () => !(await origin(socket, chat)).body.running);
    void o.handle(msg(OWNER, 'HANG again'));
    r = await running(socket, chat);
    await untilA(async () => (await origin(socket, chat)).body.pending === false);
    const after = (await origin(socket, chat)).body;
    assert.equal(after.session_clean, true, after.session_reason);
    assert.equal((await grant(socket, chat)).status, 200);
  });

  test('lines posted into the chat go into the owner\'s turn as items: no grant', async (t) => {
    const { o, socket, token, chat } = await setup(t);
    assert.equal((await call(socket, 'POST', '/send', token, { key: GROUP, text: 'a line from a script' })).status, 200);
    void o.handle(msg(OWNER, 'HANG please'));
    const r = await running(socket, chat);
    assert.deepEqual(kinds(r), ['owner', 'turn']);
    assert.match(r.items[1].sender, /posted/);
    assert.equal((await grant(socket, chat)).status, 409);
  });

  test('kinds: another profile\'s turn, a job, the owner\'s token, the chat\'s own token', async (t) => {
    const { o, socket, token, chat, peer } = await setup(t);
    assert.equal((await call(socket, 'POST', '/turn', peer, { key: GROUP, from: 'telegram:2', text: 'HANG task' })).status, 200);
    let r = await running(socket, chat);
    assert.equal(r.items[0].kind, 'profile');
    assert.equal(r.items[0].chat, 'telegram:2');
    await stop(o, socket, chat);
    assert.equal((await call(socket, 'POST', '/turn', token, { key: GROUP, text: 'HANG job', source: 'job digest' })).status, 200);
    r = await running(socket, chat);
    assert.deepEqual([r.items[0].kind, r.items[0].sender], ['job', 'digest']);
    await stop(o, socket, chat);
    assert.equal((await call(socket, 'POST', '/turn', token, { key: GROUP, text: 'HANG plain' })).status, 200);
    r = await running(socket, chat);
    assert.equal(r.items[0].kind, 'turn');
    await stop(o, socket, chat);
    assert.equal((await call(socket, 'POST', '/turn', chat, { key: GROUP, text: 'HANG self' })).status, 200);
    r = await running(socket, chat);
    assert.equal(r.items[0].kind, 'turn');
    assert.equal((await grant(socket, chat)).status, 409);
  });

  test('angelia ask: an ask item, no grant while it runs, and a check after it starts fails', async (t) => {
    const { o, socket, chat } = await setup(t);
    void o.handle(msg(OWNER, 'HANG please'));
    await running(socket, chat);
    await untilA(async () => (await origin(socket, chat)).body.pending === false);
    const g = await grant(socket, chat);
    assert.equal(g.status, 200);
    const q = o.ask(GROUP, 'ASKSLOW what is up', 'telegram:2');
    await untilA(async () => (await origin(socket, chat)).body.items.length === 2);
    const r = (await origin(socket, chat)).body;
    assert.deepEqual(kinds(r), ['owner', 'ask']);
    assert.equal((await grant(socket, chat)).status, 409);
    assert.equal((await check(socket, chat, g.body.grant)).body.valid, false);
    await q;
    assert.equal((await grant(socket, chat)).status, 200, 'an ask runs in a copy: the session stays clean');
  });

  test('a grant of turn N fails in turn N+1; another chat\'s key and token cannot use it', async (t) => {
    const { o, socket, chat, peer } = await setup(t);
    void o.handle(msg(OWNER, 'HANG one'));
    await running(socket, chat);
    await untilA(async () => (await origin(socket, chat)).body.pending === false);
    const g = await grant(socket, chat);
    assert.equal((await check(socket, peer, g.body.grant, 'telegram:2')).body.valid, false, 'another chat');
    const g2 = await grant(socket, chat);
    await stop(o, socket, chat);
    void o.handle(msg(OWNER, 'HANG two'));
    await running(socket, chat);
    assert.equal((await check(socket, chat, g2.body.grant)).body.valid, false);
  });

  test('a member\'s message behind the turn waits in the queue and is not counted in it', async (t) => {
    const { o, socket, chat } = await setup(t);
    void o.handle(msg(OWNER, 'HANG please'));
    await running(socket, chat);
    void o.handle(msg(MEMBER, 'later'));
    await wait(200);
    assert.deepEqual(kinds((await origin(socket, chat)).body), ['owner']);
    // Stopped here: a message left in the queue behind a hung CLI holds the shutdown.
    await stop(o, socket, chat);
  });

  test('the turn-origin socket: GET and check only, mode 660, same tokens', async (t) => {
    const { o, api, dir, socket, chat, token } = await setup(t);
    const side = join(dir, 'origin.sock');
    await api.listenOrigin(side, process.getgid!());
    assert.equal(statSync(side).mode & 0o777, 0o660);
    void o.handle(msg(OWNER, 'HANG please'));
    await running(socket, chat);
    await untilA(async () => (await origin(socket, chat)).body.pending === false);
    assert.equal((await origin(side, chat)).body.running, true);
    assert.equal((await origin(side, token)).status, 403);
    assert.equal((await grant(side, chat)).status, 404, 'no grants on the helper socket');
    assert.equal((await call(side, 'POST', '/send', token, { key: GROUP, text: 'x' })).status, 404);
    const g = await grant(socket, chat);
    assert.deepEqual((await check(side, chat, g.body.grant)).body.valid, true);
  });
});

describe('turn origin API, tmux (claude-code tui)', { concurrency: true, timeout: 60_000 }, () => {
  const setupTmux = async (t: { after(fn: () => unknown): void }) => {
    const c = await stubChat();
    t.after(() => c.o.shutdown());
    const cfg = (c.o as any).cfg;
    Object.assign(cfg.routes[0], { owners: [OWNER], allow_from: ['*'], mention: 'any' });
    cfg.turn_origin = { owners: [`telegram:${OWNER}`] };
    const say = (sender: string, text: string) => c.o.handle({ platform: 'telegram', chat: '1', sender, senderName: sender, text, isGroup: true, mentioned: true, media: [] });
    return { c, say };
  };

  test('pending until the own prompt row is read; a member pressed in refuses; a task end joins as an item', { timeout: 30_000 }, async (t) => {
    const { c, say } = await setupTmux(t);
    let go!: () => void;
    const rowWritten = new Promise<void>((r) => { go = r; });
    c.onEnter((n, p) => { if (n === 1) void rowWritten.then(() => { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); }); });
    const first = say(OWNER, 'one');
    await until(() => c.pane()?.enters === 1);
    let o = c.o.turnOrigin(c.key) as Extract<TurnOrigin, { running: true }>;
    assert.equal(o.pending, true, 'Enter pressed, its row not read');
    assert.ok('refused' in c.o.turnGrant(c.key));
    go();
    await until(() => (c.o.turnOrigin(c.key) as { pending?: boolean }).pending === false);
    o = c.o.turnOrigin(c.key) as Extract<TurnOrigin, { running: true }>;
    assert.deepEqual(o.items.map((x) => x.kind), ['owner']);
    assert.equal(o.session_clean, true);
    const g = c.o.turnGrant(c.key);
    assert.ok('grant' in g, JSON.stringify(g));
    // A task's end nobody here typed, written but not read yet: it joins the turn.
    c.pane().rows(ROW.queuedPrompt('<task-notification>x</task-notification>', 'task-notification'));
    o = c.o.turnOrigin(c.key) as Extract<TurnOrigin, { running: true }>;
    assert.ok(o.items.some((x) => x.kind === 'turn' && /CLI/.test(x.sender)), JSON.stringify(o.items));
    assert.equal(c.o.turnGrantCheck(c.key, (g as { grant: string }).grant).valid, false);
    assert.equal(o.session_clean, false);
    await say(MEMBER, 'two').catch(() => {});
    const p = c.pane();
    p.show('idle');
    p.stop('Done.');
    await first.catch(() => {});
  });
});

describe('turn origin parts', () => {
  test('grant book: expires, one use, wrong key, turn end, one live per turn', () => {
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
    const g4 = b.give('k', 't'), g5 = b.give('k', 't'), other = b.give('k', 'u');
    assert.equal(b.size, 2);
    assert.equal(b.take('k', g4.grant), undefined, 'replaced');
    assert.deepEqual(b.take('k', g5.grant), { turn: 't' });
    assert.deepEqual(b.take('k', other.grant), { turn: 'u' });
  });

  test('refusals', () => {
    const own = { kind: 'owner' as const, sender: 'a', chat: 'c', at: '' };
    const run = (x: Partial<Extract<TurnOrigin, { running: true }>> = {}): TurnOrigin => ({ running: true, turn: 't', started: '', backend: 'x', pending: false, items: [own], session_clean: true, ...x });
    const f = { owners: true };
    assert.match(grantRefusal({ running: false, session_clean: true }, f)!, /no turn/);
    assert.equal(grantRefusal(run(), f), undefined);
    assert.match(grantRefusal(run(), { owners: false })!, /turn_origin\.owners/);
    assert.match(grantRefusal(run({ items: [own, { ...own, kind: 'app' }] }), f)!, /app/);
    assert.match(grantRefusal(run({ pending: true }), f)!, /idle/);
    assert.match(grantRefusal(run({ session_clean: false, session_reason: 'member (x)' }), f)!, /member \(x\)/);
    assert.match(grantRefusal(run(), { owners: true, openTasks: 2 })!, /background/);
  });

  test('owners list: matched per platform, with or without the server part', () => {
    assert.equal(listedOwner(['whatsapp:15551234567'], 'whatsapp', '15551234567@s.whatsapp.net'), true);
    assert.equal(listedOwner(['whatsapp:15551234567'], 'telegram', '15551234567'), false);
    assert.equal(listedOwner([], 'whatsapp', '1'), false);
    assert.equal(listedOwner(undefined, 'whatsapp', '1'), false);
  });

  test('session ledger: fresh clean, started not, taint and note keep the first reason, reset', () => {
    const l = new SessionLedger();
    const fresh = { started: false }, old = { started: true };
    assert.equal(l.state('k', fresh).clean, false);
    l.bind('k', fresh);
    assert.equal(l.state('k', fresh).clean, true);
    assert.equal(l.state('k', old).clean, false, 'another active row');
    l.note('k', { kind: 'owner', sender: 'o', chat: 'k', at: '1' });
    assert.equal(l.state('k', fresh).clean, true);
    l.note('k', { kind: 'member', sender: 'm', chat: 'k', at: '2' });
    l.taint('k', 'later');
    assert.match(l.state('k', fresh).reason!, /member \(m\)/);
    l.bind('k', old);
    assert.match(l.state('k', old).reason!, /before this daemon/);
    l.reset('k');
    l.bind('k', { started: false });
    assert.equal(l.state('k', undefined).clean, false);
    const n = { started: false };
    l.reset('k'); l.bind('k', n);
    assert.equal(l.state('k', n).clean, true);
    l.reset('k'); l.bind('k', old);
    assert.equal(l.state('k', old).clean, false, '/resume of an old session after /new');
  });

  test('a message read back from a file is turn, and a forged owner tag is not trusted', (t) => {
    const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: -100, profile: 'a', owners: [OWNER] }], turn_origin: { owners: [`telegram:${OWNER}`] } });
    const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-origin-')) });
    t.after(() => o.shutdown());
    const item = (i: Inbound) => (o as any).originItem(i).kind;
    assert.equal(item(msg(OWNER, 'x')), 'owner');
    assert.equal(item(markFromDisk(msg(OWNER, 'x'), GROUP)), 'turn');
    assert.equal(item({ ...markFromDisk(msg(OWNER, 'x'), GROUP), turnId: 'copy' }), 'turn', 'a copy keeps the tag');
    assert.equal(item({ ...msg(MEMBER, 'x'), origin: { kind: 'owner', sender: 'x', chat: GROUP } } as unknown as Inbound), 'member', 'a tag never says owner');
  });

  test('unread rows: tool results do not join; a prompt, a queued row, a task end or a system origin do', () => {
    const j = (o: object) => JSON.stringify(o);
    assert.equal(unreadJoinsText(''), '');
    assert.equal(unreadJoinsText(j(ROW.result('t1')) + '\n' + j(ROW.text('hi')) + '\n'), '');
    assert.notEqual(unreadJoinsText(j(ROW.prompt('hi'))), '');
    assert.notEqual(unreadJoinsText(j(ROW.queuedPrompt('hi'))), '');
    assert.notEqual(unreadJoinsText(j(ROW.notification())), '');
    assert.notEqual(unreadJoinsText(j({ type: 'system', origin: { kind: 'x' } })), '');
    assert.notEqual(unreadJoinsText('{"type":"user","message":{"content":"hal'), '', 'a half row');
  });
});
