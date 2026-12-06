import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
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
import { originSandboxRefusal, pathRule } from '../src/capabilities/compile.js';
import type { Inbound } from '../src/core/types.js';
import { ROW, stubChat, until, wait } from './tui-stub.js';

const here = dirname(fileURLToPath(import.meta.url));
process.env.ANGELIA_STATE_DIR ??= mkdtempSync(join(tmpdir(), 'angelia-turn-origin-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-turn-origin-${process.pid}`;

const GROUP = 'telegram:-100';
/** The owner's DM with profile d: a profile of its own (isolated, its own folder), the only setup that gets grants. */
const DM = 'telegram:1';
const OWNER = 'u1', MEMBER = 'u2';

/** A daemon's API on a fake print-mode Claude: a group (owner u1, everyone may talk) on profile a, a DM
 *  on profile b, the owner's DM (chat 1 is u1) on isolated profile d, and profile m with a group and
 *  the owner's DM 3 both. `sandbox`: what the daemon's sandbox check says (undefined: it passes). */
async function setup(t: { after(fn: () => unknown): void }, owners: string[] = [`telegram:${OWNER}`, 'telegram:1', 'telegram:3'], sandbox?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-origin-'));
  const own = (n: string) => { const d = join(dir, n); mkdirSync(d); return d; };
  const cfg = Config.parse({
    profiles: { a: { cwd: here, accept_from: ['b'], answer_from: ['b'] }, b: { cwd: here }, d: { cwd: own('d'), isolated: true, answer_from: ['b'] }, m: { cwd: own('m'), isolated: true } },
    routes: [
      { platform: 'telegram', chat: -100, profile: 'a', owners: [OWNER], allow_from: ['*'], mention: 'any' },
      { platform: 'telegram', chat: 2, profile: 'b' },
      { platform: 'telegram', chat: 1, profile: 'd' },
      { platform: 'telegram', chat: 3, profile: 'm' },
      { platform: 'telegram', chat: -200, profile: 'm', owners: ['3'], allow_from: ['*'], mention: 'any' },
    ],
    defaults: { max_out_per_min: 1000 },
    ...(owners.length ? { turn_origin: { owners } } : {}),
  });
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} }, whatsapp: { send: async () => {} } },
    { stateDir: dir, bins: { 'claude-code': join(here, 'fake-claude.mjs') }, originGuard: () => sandbox });
  const token = loadOrMintToken(join(dir, 'api.token'));
  const api = new ApiServer(apiDeps(o, cfg, () => ({})), token);
  const socket = join(dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  daemons.set(socket, o);
  t.after(async () => { await api.close(); await o.shutdown(); });
  return { o, api, dir, token, socket, chat: sessionToken(token, GROUP), peer: sessionToken(token, 'telegram:2'), dm: sessionToken(token, DM) };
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
const origin = (s: string, tok: string, key = DM) => call(s, 'GET', `/turn-origin?key=${encodeURIComponent(key)}`, tok);
/** The live CLI process's ANGELIA_TURN_SECRET, as the agent has it in its environment. */
const secretOf = (o: Orchestrator, key: string): string => {
  const x = o as any;
  const b = x.origins.get(key)?.brain ?? x.brains.get(key);
  return (b && x.turnSecrets.get(b)) ?? '';
};
/** Each socket's daemon, so a call can carry that daemon's live secret for the chat (tests run at once). */
const daemons = new Map<string, Orchestrator>();
/** With no live process, a secret no process holds: an empty one is a bad request (L5). */
const sec = (s: string, key: string, given?: string) => given ?? ((daemons.has(s) ? secretOf(daemons.get(s)!, key) : '') || 'no-live-process');
const grant = (s: string, tok: string, key = DM, secret?: string) => call(s, 'POST', '/turn-origin/grant', tok, { key, secret: sec(s, key, secret) });
const check = (s: string, tok: string, g: string, key = DM, secret?: string) => call(s, 'POST', '/turn-origin/check', tok, { key, grant: g, secret: sec(s, key, secret) });

const msg = (sender: string, text: string, chat = '-100'): Inbound => ({ platform: 'telegram', chat, sender, senderName: sender, text, isGroup: chat.startsWith('-'), mentioned: true, media: [] });

async function untilA(ok: () => Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await ok())) { if (Date.now() > end) throw new Error('timed out'); await wait(20); }
}

async function running(socket: string, tok: string) {
  const end = Date.now() + 10_000;
  for (;;) {
    const r = await origin(socket, tok, GROUP);
    if (r.body.running) return r.body;
    if (Date.now() > end) throw new Error('no turn started');
    await wait(20);
  }
}


const stop = async (o: Orchestrator, socket: string, tok: string) => {
  await o.appCommand(GROUP, 'stop');
  await untilA(async () => !(await origin(socket, tok, GROUP)).body.running);
};
const kinds = (r: { items: { kind: string }[] }) => r.items.map((x) => x.kind);

const dmMsg = (sender: string, text: string, chat = '1'): Inbound => ({ platform: 'telegram', chat, sender, senderName: sender, text, isGroup: false, mentioned: true, media: [] });
/** The owner's turn in the DM, running and no longer pending. */
async function ownerTurn(o: Orchestrator, socket: string, dm: string, text = 'HANG please', key = DM, chat = '1', sender = '1') {
  void o.handle(dmMsg(sender, text, chat));
  const end = Date.now() + 10_000;
  let r;
  while (!(r = (await origin(socket, dm, key)).body).running) { if (Date.now() > end) throw new Error('no turn started'); await wait(20); }
  await untilA(async () => (await origin(socket, dm, key)).body.pending === false);
  return r;
}
const stopDm = async (o: Orchestrator, socket: string, tok: string, key = DM) => {
  await o.appCommand(key, 'stop');
  await untilA(async () => !(await origin(socket, tok, key)).body.running);
};

describe('turn origin API, print mode', { concurrency: true, timeout: 60_000 }, () => {
  test('idle: running false, session not known clean; the owner\'s and another chat\'s tokens are refused', async (t) => {
    const { socket, token, dm, peer } = await setup(t);
    const idle = (await origin(socket, dm)).body;
    assert.equal(idle.running, false);
    assert.equal(idle.session_clean, false);
    assert.match(idle.session_reason, /no turn/);
    assert.equal((await origin(socket, token)).status, 403, 'owner token');
    assert.equal((await origin(socket, peer)).status, 403, 'another session\'s token');
    assert.equal((await grant(socket, token)).status, 403);
    assert.equal((await grant(socket, peer)).status, 403);
    assert.equal((await check(socket, token, 'x')).status, 403);
    assert.equal((await grant(socket, dm)).status, 409, 'no turn: refused');
  });

  test('the owner\'s DM on a profile of its own: clean, a grant works once, a second replaces it, it dies at turn end', async (t) => {
    const { o, socket, dm } = await setup(t);
    const r = await ownerTurn(o, socket, dm);
    assert.equal(r.backend, 'claude-code');
    assert.deepEqual({ kind: r.items[0].kind, sender: r.items[0].sender, chat: r.items[0].chat }, { kind: 'owner', sender: '1', chat: DM });
    assert.equal(r.items.length, 1);
    assert.equal((await origin(socket, dm)).body.session_clean, true);
    const g = await grant(socket, dm);
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.equal(g.body.turn, r.turn);
    assert.deepEqual((await check(socket, dm, g.body.grant)).body, { valid: true, turn: r.turn });
    assert.equal((await check(socket, dm, g.body.grant)).body.valid, false, 'one use');
    const a = await grant(socket, dm), b = await grant(socket, dm);
    assert.equal((await check(socket, dm, a.body.grant)).body.valid, false, 'replaced by the next grant of the turn');
    const c = await grant(socket, dm);
    assert.equal((await check(socket, dm, b.body.grant)).body.valid, false);
    await stopDm(o, socket, dm);
    assert.equal((await check(socket, dm, c.body.grant)).body.valid, false, 'dies at turn end');
  });

  test('H1: the turn secret: none or a wrong one gets no grant and no check; /new makes a new one', async (t) => {
    const { o, socket, dm } = await setup(t);
    await ownerTurn(o, socket, dm);
    const old = secretOf(o, DM);
    assert.ok(old.length > 20);
    let g = await grant(socket, dm, DM, '');
    assert.equal(g.status, 400, 'L5: a missing secret is a bad request, as the schema says');
    assert.match(g.body.error, /secret required/);
    assert.equal((await check(socket, dm, 'x', DM, '')).status, 400);
    assert.equal((await grant(socket, dm, DM, old + 'x')).status, 409);
    g = await grant(socket, dm);
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const no = (await check(socket, dm, g.body.grant, DM, 'wrong')).body;
    assert.equal(no.valid, false);
    assert.match(no.reason, /turn secret/);
    await o.appCommand(DM, 'new');
    await untilA(async () => !(await origin(socket, dm)).body.running);
    await ownerTurn(o, socket, dm, 'HANG again');
    assert.notEqual(secretOf(o, DM), old, 'a new CLI process, a new secret');
    assert.equal((await grant(socket, dm, DM, old)).status, 409, 'a process of the old session holds a stale secret');
    assert.equal((await grant(socket, dm)).status, 200);
  });

  test('H2: a profile with a group and the owner\'s DM gives no grant even in that DM; a DM-only profile does', async (t) => {
    const { o, api, socket, dm } = await setup(t);
    const mixed = sessionToken(api.token, 'telegram:3');
    await ownerTurn(o, socket, mixed, 'HANG please', 'telegram:3', '3', '3');
    const r = (await origin(socket, mixed, 'telegram:3')).body;
    assert.deepEqual(kinds(r), ['owner']);
    assert.equal(r.session_clean, true, 'the DM session itself is clean');
    const g = await grant(socket, mixed, 'telegram:3');
    assert.equal(g.status, 409);
    assert.match(g.body.error, /not a DM/);
    await ownerTurn(o, socket, dm);
    assert.equal((await grant(socket, dm)).status, 200);
  });

  test('H2: a DM with someone not listed on the profile, or a profile not isolated, gives no grant', async (t) => {
    const { o, socket, dm } = await setup(t, [`telegram:${OWNER}`, 'telegram:1']);
    const cfg = (o as any).cfg;
    cfg.routes.push({ ...cfg.routes[2], chat: '9' });
    await ownerTurn(o, socket, dm);
    let g = await grant(socket, dm);
    assert.equal(g.status, 409);
    assert.match(g.body.error, /telegram:9, who is not in turn_origin\.owners/);
    cfg.routes.pop();
    cfg.profiles.d.isolated = false;
    g = await grant(socket, dm);
    assert.match(g.body.error, /not isolated/);
    cfg.profiles.d.isolated = true;
    cfg.profiles.b.add_dirs = [cfg.profiles.d.cwd];
    g = await grant(socket, dm);
    assert.match(g.body.error, /shares a folder/);
    cfg.profiles.b.add_dirs = [];
    assert.equal((await grant(socket, dm)).status, 200);
  });

  test('H3: the daemon\'s sandbox check refuses, or is absent: no grant', async (t) => {
    const { o, socket, dm } = await setup(t, undefined, 'profile d runs claude-code outside a sandbox');
    await ownerTurn(o, socket, dm);
    const g = await grant(socket, dm);
    assert.equal(g.status, 409);
    assert.match(g.body.error, /outside a sandbox/);
    delete (o as any).opts.originGuard;
    assert.match((await grant(socket, dm)).body.error, /cannot check the profile's sandbox/);
  });

  test('no turn_origin.owners: even a route owner gets no grant', async (t) => {
    const { o, socket, chat } = await setup(t, []);
    void o.handle(msg(OWNER, 'HANG please'));
    const r = await running(socket, chat);
    assert.equal(r.items[0].kind, 'member', 'a route owner is not an instance owner');
    const g = await grant(socket, chat, GROUP);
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
    const g = await grant(socket, chat, GROUP);
    assert.equal(g.status, 409);
    assert.match(g.body.error, /member/);
  });

  test('another profile\'s turn earlier leaves the session not clean; /new starts a clean one', async (t) => {
    const { o, socket, token, dm } = await setup(t);
    assert.equal((await call(socket, 'POST', '/turn', token, { key: DM, text: 'hello' })).status, 200);
    await untilA(async () => (await origin(socket, dm)).body.session_clean === false && !(await origin(socket, dm)).body.running);
    let r = await ownerTurn(o, socket, dm, 'HANG now');
    assert.deepEqual(kinds(r), ['owner']);
    assert.equal(r.session_clean, false);
    assert.match(r.session_reason, /turn/);
    const g = await grant(socket, dm);
    assert.equal(g.status, 409);
    assert.match(g.body.error, /session is not clean/);
    await o.appCommand(DM, 'new');
    await untilA(async () => !(await origin(socket, dm)).body.running);
    r = await ownerTurn(o, socket, dm, 'HANG again');
    const after = (await origin(socket, dm)).body;
    assert.equal(after.session_clean, true, after.session_reason);
    assert.equal((await grant(socket, dm)).status, 200);
  });

  test('M2: /resume leaves the session not clean until /new', async (t) => {
    const { o, socket, dm } = await setup(t);
    await ownerTurn(o, socket, dm);
    await stopDm(o, socket, dm);
    const id = (o as any).map.getActive(DM).id as string;
    await o.handle(dmMsg('1', `/resume ${id.slice(0, 8)}`));
    await ownerTurn(o, socket, dm, 'HANG back');
    const r = (await origin(socket, dm)).body;
    assert.equal(r.session_clean, false);
    assert.match(r.session_reason, /resume/);
    assert.equal((await grant(socket, dm)).status, 409);
  });

  test('lines posted into the chat go into the owner\'s turn as items: no grant', async (t) => {
    const { o, socket, token, dm } = await setup(t);
    assert.equal((await call(socket, 'POST', '/send', token, { key: DM, text: 'a line from a script' })).status, 200);
    const r = await ownerTurn(o, socket, dm);
    assert.deepEqual(kinds(r), ['owner', 'turn']);
    assert.match(r.items[1].sender, /posted/);
    assert.equal((await grant(socket, dm)).status, 409);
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
    assert.equal((await grant(socket, chat, GROUP)).status, 409);
  });

  test('angelia ask: an ask item, no grant while it runs, and a check after it starts fails', async (t) => {
    const { o, socket, dm } = await setup(t);
    await ownerTurn(o, socket, dm);
    const g = await grant(socket, dm);
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const q = o.ask(DM, 'ASKSLOW what is up', 'telegram:2');
    await untilA(async () => (await origin(socket, dm)).body.items.length === 2);
    const r = (await origin(socket, dm)).body;
    assert.deepEqual(kinds(r), ['owner', 'ask']);
    assert.equal((await grant(socket, dm)).status, 409);
    assert.equal((await check(socket, dm, g.body.grant)).body.valid, false);
    await q;
    assert.equal((await grant(socket, dm)).status, 200, 'an ask runs in a copy: the session stays clean');
  });

  test('a grant of turn N fails in turn N+1; another chat\'s key and token cannot use it', async (t) => {
    const { o, socket, dm, peer } = await setup(t);
    await ownerTurn(o, socket, dm, 'HANG one');
    const g = await grant(socket, dm);
    assert.equal((await check(socket, peer, g.body.grant, 'telegram:2')).body.valid, false, 'another chat');
    const g2 = await grant(socket, dm);
    await stopDm(o, socket, dm);
    void o.handle(dmMsg('1', 'HANG two'));
    await untilA(async () => (await origin(socket, dm)).body.running);
    assert.equal((await check(socket, dm, g2.body.grant)).body.valid, false);
  });

  test('a member\'s message behind the turn waits in the queue and is not counted in it', async (t) => {
    const { o, socket, chat } = await setup(t);
    void o.handle(msg(OWNER, 'HANG please'));
    await running(socket, chat);
    void o.handle(msg(MEMBER, 'later'));
    await wait(200);
    assert.deepEqual(kinds((await origin(socket, chat, GROUP)).body), ['owner']);
    // Stopped here: a message left in the queue behind a hung CLI holds the shutdown.
    await stop(o, socket, chat);
  });

  test('the turn-origin socket: GET and check only, mode 660, same tokens', async (t) => {
    const { o, api, dir, socket, dm, token } = await setup(t);
    const side = join(dir, 'origin.sock');
    await api.listenOrigin(side, process.getgid!());
    daemons.set(side, o);
    assert.equal(statSync(side).mode & 0o777, 0o660);
    await ownerTurn(o, socket, dm);
    assert.equal((await origin(side, dm)).body.running, true);
    assert.equal((await origin(side, token)).status, 403);
    assert.equal((await grant(side, dm)).status, 404, 'no grants on the helper socket');
    assert.equal((await call(side, 'POST', '/send', token, { key: DM, text: 'x' })).status, 404);
    const g = await grant(socket, dm);
    assert.deepEqual((await check(side, dm, g.body.grant)).body.valid, true);
  });

  test('L1: the turn-origin socket path never removes a file that is not a socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-origin-'));
    const f = join(dir, 'plain');
    writeFileSync(f, 'keep');
    await assert.rejects(claimSocket(f, true), /not a socket/);
    assert.ok(statSync(f).isFile());
  });
});

describe('turn origin API, tmux (claude-code tui)', { concurrency: true, timeout: 60_000 }, () => {
  const setupTmux = async (t: { after(fn: () => unknown): void }) => {
    // The owner's DM (chat 1) on an isolated profile; members still write in, as a route lets them.
    const c = await stubChat({}, {}, { isolated: true }, { orch: { originGuard: () => undefined } });
    t.after(() => c.o.shutdown());
    const cfg = (c.o as any).cfg;
    Object.assign(cfg.routes[0], { owners: [OWNER], allow_from: ['*'], mention: 'any' });
    cfg.turn_origin = { owners: [`telegram:${OWNER}`, 'telegram:1'] };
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
    assert.ok('refused' in c.o.turnGrant(c.key, secretOf(c.o, c.key)));
    go();
    await until(() => (c.o.turnOrigin(c.key) as { pending?: boolean }).pending === false);
    o = c.o.turnOrigin(c.key) as Extract<TurnOrigin, { running: true }>;
    assert.deepEqual(o.items.map((x) => x.kind), ['owner']);
    assert.equal(o.session_clean, true);
    const g = c.o.turnGrant(c.key, secretOf(c.o, c.key));
    assert.ok('grant' in g, JSON.stringify(g));
    // A task's end nobody here typed, written but not read yet: it joins the turn.
    c.pane().rows(ROW.queuedPrompt('<task-notification>x</task-notification>', 'task-notification'));
    o = c.o.turnOrigin(c.key) as Extract<TurnOrigin, { running: true }>;
    assert.ok(o.items.some((x) => x.kind === 'turn' && /CLI/.test(x.sender)), JSON.stringify(o.items));
    assert.equal(c.o.turnGrantCheck(c.key, (g as { grant: string }).grant, secretOf(c.o, c.key)).valid, false);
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
    const f = { owners: true, openTasks: 0 };
    assert.match(grantRefusal({ running: false, session_clean: true }, f)!, /no turn/);
    assert.equal(grantRefusal(run(), f), undefined);
    assert.match(grantRefusal(run(), { owners: false })!, /turn_origin\.owners/);
    assert.match(grantRefusal(run({ items: [own, { ...own, kind: 'app' }] }), f)!, /app/);
    assert.match(grantRefusal(run({ pending: true }), f)!, /idle/);
    assert.match(grantRefusal(run({ session_clean: false, session_reason: 'member (x)' }), f)!, /member \(x\)/);
    assert.match(grantRefusal(run(), { owners: true, openTasks: 2 })!, /background/);
    assert.match(grantRefusal(run(), { owners: true })!, /does not report its background tasks/, 'M3: a CLI that cannot tell gets none');
  });

  test('owners list: matched per platform, with or without the server part', () => {
    assert.equal(listedOwner(['whatsapp:15551234567'], 'whatsapp', '15551234567@s.whatsapp.net'), true);
    assert.equal(listedOwner(['whatsapp:15551234567'], 'telegram', '15551234567'), false);
    assert.equal(listedOwner([], 'whatsapp', '1'), false);
    assert.equal(listedOwner(undefined, 'whatsapp', '1'), false);
    assert.equal(listedOwner(['whatsapp:1555'], 'whatsapp', '1555@lid'), false, 'L3: a bare number is not a lid');
    assert.equal(listedOwner(['whatsapp:1555@lid'], 'whatsapp', '1555@lid'), true);
    assert.equal(listedOwner(['whatsapp:1555@lid'], 'whatsapp', '1555@s.whatsapp.net'), false);
    assert.equal(listedOwner(['telegram:7'], 'telegram', '7'), true);
  });

  test('session ledger: a fresh row made here is clean, any other not; taint and note keep the first reason; reset, resume', () => {
    const l = new SessionLedger();
    const fresh = {}, old = {};
    assert.equal(l.state('k', fresh).clean, false);
    l.bind('k', fresh, true);
    assert.equal(l.state('k', fresh).clean, true);
    assert.equal(l.state('k', old).clean, false, 'another active row');
    l.note('k', { kind: 'owner', sender: 'o', chat: 'k', at: '1' });
    assert.equal(l.state('k', fresh).clean, true);
    l.note('k', { kind: 'member', sender: 'm', chat: 'k', at: '2' });
    l.taint('k', 'later');
    assert.match(l.state('k', fresh).reason!, /member \(m\)/);
    l.bind('k', old, false);
    assert.match(l.state('k', old).reason!, /before this daemon/);
    l.reset('k');
    l.bind('k', {}, true);
    assert.equal(l.state('k', undefined).clean, false);
    const n = {};
    l.reset('k'); l.bind('k', n, true);
    assert.equal(l.state('k', n).clean, true);
    l.reset('k'); l.bind('k', old, false);
    assert.equal(l.state('k', old).clean, false, '/resume of an old session after /new');
    const r = {};
    l.resumed('k'); l.bind('k', r, true);
    assert.match(l.state('k', r).reason!, /resume/, 'M2: after /resume, not clean until /new');
  });

  test('M1: a row this daemon did not make is not fresh, even with started false', () => {
    const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }] });
    const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-origin-')) });
    const map = (o as any).map;
    const made = map.startNew('telegram:1', '', 'claude-code');
    assert.equal(map.madeHere(made), true);
    assert.equal(map.madeHere({ ...made }), false, 'a row read from disk (a copy) is not');
    void o.shutdown();
  });

  test('a message read back from a file is turn, and a forged owner tag is not trusted', (t) => {
    const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: -100, profile: 'a', owners: [OWNER] }], turn_origin: { owners: [`telegram:${OWNER}`] } });
    const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-origin-')) });
    t.after(() => o.shutdown());
    const item = (i: Inbound) => (o as any).originItem(i).kind;
    assert.equal(item(msg(OWNER, 'x')), 'owner');
    assert.equal(item(markFromDisk(msg(OWNER, 'x'), GROUP)), 'turn');
    assert.equal(item({ ...markFromDisk(msg(OWNER, 'x'), GROUP), turnId: 'copy' }), 'turn', 'a copy keeps the tag');
    assert.equal(item({ ...msg(MEMBER, 'x'), origin: { kind: 'owner', sender: 'x', chat: GROUP } } as unknown as Inbound), 'turn', 'L4: a tag that says owner is turn');
    assert.equal(item({ ...msg(OWNER, 'x'), origin: { kind: 'owner', sender: 'x', chat: GROUP } } as unknown as Inbound), 'turn', 'even on a listed sender');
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
    assert.notEqual(unreadJoinsText(j({ type: 'system', subtype: 'scheduled_task_fire' })), '');
    // L5: a tool result or a model's text that quotes the words is not a queued row.
    assert.equal(unreadJoinsText(j({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'grep: queued_command task-notification scheduled_task_fire' }] } })), '');
    assert.equal(unreadJoinsText(j(ROW.text('<task-notification> queued_command'))), '');
    assert.notEqual(unreadJoinsText('{"type":"attachment","attachment":{"type":"queued_command","pro'), '', 'a half queued row');
    // M3: a queued task end or typed prompt, as Claude Code writes it, joins.
    assert.notEqual(unreadJoinsText(j({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification>x</task-notification>' })), '');
    assert.equal(unreadJoinsText(j({ type: 'queue-operation', operation: 'dequeue' })), '');
  });
});

describe('turn origin, more inputs and the sandbox check', { concurrency: true, timeout: 60_000 }, () => {
  test('L7: a permission answered by a route owner not listed, or from the app, is an input; a listed owner\'s is not', (t) => {
    const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: -100, profile: 'a', owners: [OWNER, MEMBER] }], turn_origin: { owners: [`telegram:${OWNER}`] } });
    const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-origin-')) });
    t.after(() => o.shutdown());
    const x = o as any;
    x.origins.set(GROUP, { i: msg(OWNER, 'x'), turn: 't', started: '', backend: 'claude-code', items: [], pending: false });
    x.answered(GROUP, 'p1', true, 'chat', undefined, OWNER);
    x.answered(GROUP, 'p2', true, 'timeout');
    assert.deepEqual(x.origins.get(GROUP).items, []);
    x.answered(GROUP, 'p3', true, 'chat', undefined, MEMBER);
    x.answered(GROUP, 'p4', false, 'app');
    x.answered(GROUP, 'p5', true, 'terminal');
    assert.deepEqual(x.origins.get(GROUP).items.map((i: { kind: string }) => i.kind), ['member', 'app', 'turn']);
  });

  test('M3: print mode: a background task\'s end is an input of the session', async (t) => {
    const { o, socket, dm } = await setup(t);
    await ownerTurn(o, socket, dm);
    const b = (o as any).brains.get(DM);
    b.emit('task-ended', 'toolu_x');
    const r = (await origin(socket, dm)).body;
    assert.ok(r.items.some((x: { sender: string }) => /background task/.test(x.sender)), JSON.stringify(r.items));
    assert.equal(r.session_clean, false);
    assert.equal((await grant(socket, dm)).status, 409);
  });

  test('M3: a brain that cannot report its tasks gives no grant', async (t) => {
    const { o, socket, dm } = await setup(t);
    await ownerTurn(o, socket, dm);
    const b = (o as any).brains.get(DM);
    b.openTaskCount = undefined;
    const g = await grant(socket, dm);
    assert.equal(g.status, 409);
    assert.match(g.body.error, /does not report its background tasks/);
  });

  test('L6: a plugin\'s system text and model choice are inputs', async (t) => {
    const { o, socket, dm } = await setup(t);
    // Driven through runTurn by a stub registry: only the hook the turn calls.
    (o as any).opts.plugins = new Proxy({}, { get: (_t, k) => k === 'runBeforeTurn' ? async () => ({ system: 'be terse', model: 'opus' }) : k === 'platformLaunchGuard' ? () => undefined : k === 'stopChecksForProfile' ? () => [] : k === 'dispatchStreamRow' ? () => undefined : k === 'chatStatusLines' ? () => [] : k === 'runSessionReset' ? async () => {} : () => undefined });
    void o.handle(dmMsg('1', 'HANG please'));
    await untilA(async () => (await origin(socket, dm)).body.running);
    const r = (await origin(socket, dm)).body;
    assert.deepEqual(r.items.map((x: { sender: string }) => x.sender).filter((x: string) => /plugin/.test(x)), ['a plugin\'s system text', 'a plugin\'s model or effort choice']);
    await o.appCommand(DM, 'stop');
  });

  test('H3: the sandbox check: never compiled, a CLI with no sandbox, the token not closed, and a pass', () => {
    const state = mkdtempSync(join(tmpdir(), 'angelia-origin-state-'));
    const home = mkdtempSync(join(tmpdir(), 'angelia-origin-home-'));
    const cwd = join(home, 'p'); mkdirSync(join(cwd, '.claude'), { recursive: true });
    const cfg = (backend: string, sandbox?: boolean) => Config.parse({ profiles: { d: { cwd, backend, isolated: true, ...(sandbox === undefined ? {} : { sandbox }) } }, routes: [{ platform: 'telegram', chat: 1, profile: 'd' }] });
    assert.match(originSandboxRefusal(cfg('pi'), 'd', state, home)!, /never compiled/);
    const token = join(state, 'api.token');
    const write = (g: Record<string, unknown>, deny: string[]) => {
      mkdirSync(join(state, 'compiled'), { recursive: true });
      writeFileSync(join(state, 'compiled', 'd.json'), JSON.stringify({ cwd, backend: 'pi', ...g, deny }));
      writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny } }));
    };
    write({ piSandbox: false }, []);
    assert.match(originSandboxRefusal(cfg('pi'), 'd', state, home)!, /outside a sandbox/);
    write({ piSandbox: true }, []);
    assert.match(originSandboxRefusal(cfg('pi'), 'd', state, home)!, /no compiled deny rule/);
    write({ piSandbox: true }, [pathRule('Read', token, 'pi', home)]);
    assert.equal(originSandboxRefusal(cfg('pi'), 'd', state, home), undefined);
    assert.match(originSandboxRefusal(cfg('pi', false), 'd', state, home)!, /outside a sandbox|not as compiled/);
    write({ piSandbox: true }, [pathRule('Read', join(state, '**'), 'pi', home)]);
    assert.equal(originSandboxRefusal(cfg('pi'), 'd', state, home), undefined, 'a rule on a folder above covers it');
    assert.match(originSandboxRefusal(cfg('grok'), 'd', state, home)!, /outside a sandbox|compiled for/);
  });
});
