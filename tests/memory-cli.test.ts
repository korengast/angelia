import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import type { ApiDeps } from '../src/daemon/api/server.js';

async function setup(t: { after(fn: () => unknown): void }, dream: ApiDeps['dream']) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-memcli-'));
  const token = loadOrMintToken(join(dir, 'api.token'));
  const api = new ApiServer({ dream } as ApiDeps, token);
  const socket = join(dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(() => api.close());
  return { token, socket };
}

const post = (socket: string, token: string, body: unknown) => new Promise<{ status: number; body: any }>((resolve, reject) => {
  const req = request({ socketPath: socket, path: '/memory/dream', method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
  });
  req.on('error', reject);
  req.end(JSON.stringify(body));
});

test('POST /memory/dream: owner token runs the dream of the profile and returns its result', async (t) => {
  const ran: string[] = [];
  const { token, socket } = await setup(t, (p) => { if (p !== 'a') return undefined; ran.push(p); return Promise.resolve('done'); });
  const r = await post(socket, token, { profile: 'a' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { result: 'done' });
  assert.deepEqual(ran, ['a']);
});

test('POST /memory/dream: a chat token is refused; an unknown profile is 404; a running dream is 409', async (t) => {
  const { token, socket } = await setup(t, (p) => (p === 'a' ? Promise.resolve('running') : p === 'b' ? Promise.resolve('nothing new') : undefined));
  const chat = await post(socket, sessionToken(token, 'telegram:1'), { profile: 'b', key: 'telegram:1' });
  assert.equal(chat.status, 403);
  assert.equal((await post(socket, token, { profile: 'nope' })).status, 404);
  assert.equal((await post(socket, token, { profile: 'a' })).status, 409);
  assert.deepEqual((await post(socket, token, { profile: 'b' })).body, { result: 'nothing new' });
});

test('angelia memory with no subcommand prints the usage', () => {
  const r = spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, '..', 'src', 'cli', 'cli.ts'), 'memory'], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /usage: angelia memory dream <profile>/);
});

test('angelia memory dream exits 1 when the dream failed, 0 when done', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-memcli-'));
  const token = loadOrMintToken(join(dir, 'api.token'));
  const api = new ApiServer({ dream: (p: string) => Promise.resolve(p === 'bad' ? 'failed' : 'done') } as ApiDeps, token);
  const socket = join(dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(() => api.close());
  // Not spawnSync: the server answers on this process's event loop.
  const run = (p: string) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const c = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, '..', 'src', 'cli', 'cli.ts'), 'memory', 'dream', p], { env: { ...process.env, ANGELIA_STATE_DIR: dir, ANGELIA_API_TOKEN: '' } });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    c.on('close', (code) => resolve({ code, out }));
  });
  const bad = await run('bad');
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /dream bad: failed/);
  const good = await run('a');
  assert.equal(good.code, 0, good.out);
});
