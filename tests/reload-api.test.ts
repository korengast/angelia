import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { request } from 'node:http';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken, type ApiDeps } from '../src/daemon/api/server.js';
import { reloadCall, reloadLine } from '../src/daemon/api/reload-cli.js';
import { NoticeError } from '../src/core/notices.js';
import { checkArgs } from '../src/cli/cli-args.js';
import { tmp } from './tmp.js';

/** POST /reload and `angelia reload` up to the daemon: whose token asks as whom, and what the command prints. */
const CHAT = 'whatsapp:1@g.us', OTHER = 'telegram:2';
async function setup(t: { after(fn: () => unknown): void }) {
  const dir = tmp(t, 'angelia-rel-api-'), token = loadOrMintToken(join(dir, 'api.token'));
  const calls: (string | undefined)[] = [], s: { fail?: Error; answer: { status: string }; moved?: string } = { answer: { status: 'nothing' } };
  const deps: ApiDeps = {
    send: async () => {}, turn: async () => {}, sendMedia: async () => {}, routed: (k) => k === CHAT || k === OTHER,
    requestReload: async (key) => { if (s.fail) throw s.fail; calls.push(key); return s.answer; }, sessionMoved: (k) => k === s.moved,
  };
  const api = new ApiServer(deps, token), socket = join(dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(() => api.close());
  const call = (tok: string, body: Record<string, unknown>, path = '/reload') => new Promise<[number, { error?: string; status?: string }]>((done, fail) => {
    const req = request({ socketPath: socket, path, method: 'POST', headers: { authorization: `Bearer ${tok}` } }, (res) => {
      let out = '';
      res.on('data', (c: Buffer) => { out += c.toString(); }).on('end', () => done([res.statusCode ?? 0, JSON.parse(out)]));
    });
    req.on('error', fail).end(JSON.stringify(body));
  });
  return { token, socket, calls, s, call };
}

test('POST /reload: a chat\'s token asks as its own chat only, the owner\'s as nobody\'s', async (t) => {
  const { token, calls, s, call } = await setup(t), mine = sessionToken(token, CHAT);
  assert.equal((await call(mine, {}))[0], 403);
  assert.equal((await call(mine, { key: OTHER }))[0], 403);
  assert.equal((await call('x', { key: CHAT }))[0], 403);
  assert.deepEqual(calls, []);
  assert.deepEqual(await call(mine, { key: CHAT }), [200, { status: 'nothing' }]);
  assert.deepEqual(await call(token, { key: CHAT }), [200, { status: 'nothing' }]);
  assert.deepEqual(calls, [CHAT, undefined], 'the owner\'s token never speaks for a chat');
  s.fail = new NoticeError(403, 'no');
  assert.deepEqual(await call(mine, { key: CHAT }), [403, { error: 'no' }]);
});

test('the token of a session whose chat went to another profile opens no route, for its own chat or as a peer; another chat\'s still does', async (t) => {
  const { token, s, call } = await setup(t), mine = sessionToken(token, CHAT);
  s.moved = CHAT;
  for (const path of ['/reload', '/send', '/turn', '/job', '/notify', '/worktree', '/restart-after-turn', '/turn-origin/grant']) assert.deepEqual([path, (await call(mine, { key: CHAT, text: 'x' }, path))[0]], [path, 403]);
  assert.match((await call(mine, { key: OTHER, from: CHAT, text: 'x' }, '/send'))[1].error!, /another profile/);
  assert.equal((await call(sessionToken(token, OTHER), { key: OTHER, text: 'x' }, '/send'))[0], 200);
  assert.equal((await call(token, { key: CHAT, text: 'x' }, '/send'))[0], 200, 'nor is the owner held back');
});

test('the command prints what came of it, and exits 1 when a restart is needed', async (t) => {
  const { token, socket, s, calls } = await setup(t), env = { ...process.env }, code = process.exitCode, said: string[] = [];
  t.after(() => { process.env = env; process.exitCode = code; });
  process.env.ANGELIA_SESSION_KEY = CHAT; process.env.ANGELIA_API_TOKEN = sessionToken(token, CHAT);
  t.mock.method(console, 'log', (l: string) => said.push(l));
  await reloadCall([], socket);
  assert.deepEqual([calls, process.exitCode], [[CHAT], code]);
  s.answer = { status: 'restart', fields: ['turn_origin.owners'] } as never;
  await reloadCall([], socket);
  assert.equal(process.exitCode, 1);
  assert.deepEqual(said, ['nothing to take: the daemon runs on the table as it is', 'not taken: these fields need a restart (/restart by the owner): turn_origin.owners']);
  await assert.rejects(reloadCall(['now'], socket), /usage/);
  assert.match(reloadLine({ status: 'asked', where: 'owner' }), /their own chat/);
  assert.deepEqual(checkArgs('reload', []), { ok: true });
  assert.ok('error' in checkArgs('reload', ['--yes']), 'no flag says yes');
});
