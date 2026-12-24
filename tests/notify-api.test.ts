import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken, type ApiDeps } from '../src/daemon/api/server.js';
import { notifyCall } from '../src/daemon/api/notify-cli.js';
import { NoticeError, type LedgerRow } from '../src/core/notices.js';

const ROW: LedgerRow = { id: 'ab12cd34', at: Date.parse('2026-12-21T10:00:00Z'), profile: 'managers', chat: 'whatsapp:1@g.us', requester: '9725@s.whatsapp.net', sha256: 'f'.repeat(64), length: 12, answer: 'yes', target: 'whatsapp:15551234567', status: 'acked' };

/** The API on a real socket, with stub deps: `requestNotice` records its calls and does what `next` says. */
async function setup(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-notify-api-'));
  const token = loadOrMintToken(join(dir, 'api.token'));
  const calls: { key: string; req: unknown }[] = [];
  const s = { next: (): Promise<{ id: string }> => Promise.resolve({ id: 'ab12cd34' }) };
  const deps: ApiDeps = {
    send: async () => {}, turn: async () => {}, sendMedia: async () => {}, routed: (k) => k === 'whatsapp:1@g.us' || k === 'telegram:2',
    requestNotice: (key, req) => { calls.push({ key, req }); return s.next(); },
    notices: (limit) => [ROW].slice(-limit),
  };
  const api = new ApiServer(deps, token);
  const socket = join(dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(() => api.close());
  return { dir, token, socket, calls, s, mine: sessionToken(token, 'whatsapp:1@g.us') };
}

function call(socket: string, method: string, path: string, token: string, body?: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ socketPath: socket, path, method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const good = { key: 'whatsapp:1@g.us', targets: ['whatsapp:15551234567'], names: ['Dana'], text: 'The meeting moved to 18:00.' };

test('POST /notify: only the chat\'s own token for its own key; the owner\'s and another chat\'s are refused', async (t) => {
  const { token, socket, calls } = await setup(t);
  assert.equal((await call(socket, 'POST', '/notify', token, good)).status, 403);
  assert.equal((await call(socket, 'POST', '/notify', sessionToken(token, 'telegram:2'), good)).status, 403);
  assert.equal((await call(socket, 'POST', '/notify', sessionToken(token, 'telegram:2'), { ...good, from: 'telegram:2' })).status, 403);
  assert.equal(calls.length, 0);
});

test('POST /notify: the chat\'s own token gets { ok } only and the request reaches requestNotice as given', async (t) => {
  const { socket, calls, mine } = await setup(t);
  const r = await call(socket, 'POST', '/notify', mine, good);
  assert.deepEqual(r, { status: 200, body: { ok: true } }, 'N5: the chat\'s token never gets the id');
  assert.deepEqual(calls, [{ key: 'whatsapp:1@g.us', req: { targets: good.targets, names: good.names, text: good.text } }]);
});

test('POST /notify: a bad body is 400 and never reaches requestNotice', async (t) => {
  const { socket, calls, mine } = await setup(t);
  for (const bad of [
    { ...good, targets: undefined }, { ...good, targets: [] }, { ...good, targets: 'whatsapp:15551234567' }, { ...good, targets: [5] },
    { ...good, names: 'Dana' }, { ...good, names: ['Dana', 'Avi'] }, { ...good, names: [] }, { ...good, names: [3] }, { ...good, text: undefined }, { ...good, text: 7 },
  ]) {
    const r = await call(socket, 'POST', '/notify', mine, bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(typeof r.body.error, 'string');
  }
  assert.equal(calls.length, 0);
});

test('POST /notify: a NoticeError keeps its status and message; an unrouted key is 404', async (t) => {
  const { token, socket, s, mine } = await setup(t);
  for (const status of [400, 403, 404, 429, 503] as const) {
    s.next = () => Promise.reject(new NoticeError(status, `refused ${status}`));
    assert.deepEqual(await call(socket, 'POST', '/notify', mine, good), { status, body: { error: `refused ${status}` } });
  }
  const other = sessionToken(token, 'whatsapp:9@g.us');
  assert.equal((await call(socket, 'POST', '/notify', other, { ...good, key: 'whatsapp:9@g.us' })).status, 404);
});

test('GET /notify: the owner\'s token reads the ledger; a chat\'s token is refused', async (t) => {
  const { token, socket, mine } = await setup(t);
  assert.deepEqual(await call(socket, 'GET', '/notify?limit=50', token), { status: 200, body: { rows: [ROW] } });
  assert.equal((await call(socket, 'GET', '/notify', mine)).status, 403);
});

test('angelia notify: prints "waiting for yes" and never the id; one --name a target; and --list prints one row a line with the owner\'s token', async (t) => {
  const { dir, token, socket, calls } = await setup(t);
  const saved = { k: process.env.ANGELIA_SESSION_KEY, t: process.env.ANGELIA_API_TOKEN, d: process.env.ANGELIA_STATE_DIR };
  t.after(() => { for (const [n, v] of [['ANGELIA_SESSION_KEY', saved.k], ['ANGELIA_API_TOKEN', saved.t], ['ANGELIA_STATE_DIR', saved.d]] as const) if (v === undefined) delete process.env[n]; else process.env[n] = v; });
  const out: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  try {
    process.env.ANGELIA_SESSION_KEY = 'whatsapp:1@g.us'; process.env.ANGELIA_API_TOKEN = sessionToken(token, 'whatsapp:1@g.us');
    await notifyCall(['whatsapp:15551234567,whatsapp:120363000000000000@g.us', '--name', 'Dana, the teacher', '--name', 'Course', 'The', 'meeting', 'moved.'], socket);
    // L4: a count that does not match is refused before anything is asked.
    await assert.rejects(notifyCall(['whatsapp:15551234567,whatsapp:15551234568', '--name', 'Dana', 'hi'], socket), /1 --name for 2 targets/);
    await assert.rejects(notifyCall(['whatsapp:15551234567'], socket), /usage/);
    await assert.rejects(notifyCall(['whatsapp:15551234567', '--name'], socket), /usage/);
    await notifyCall(['--answer', 'c0de', 'whatsapp:15551234567', 'It', 'is', '--name', 'ok'], socket);
    assert.deepEqual(calls.pop(), { key: 'whatsapp:1@g.us', req: { targets: ['whatsapp:15551234567'], text: 'It is --name ok', answer: 'c0de' } });
    assert.match(out.pop()!, /^on its way/);
    for (const bad of [['--answer', 'c0de', 'whatsapp:15551234567'], ['--answer', 'whatsapp:15551234567', 'ok'], ['whatsapp:15551234567', '--answer', 'c0de', 'ok'], ['--answer', 'c0de', 'whatsapp:15551234567', '--name', 'Dana', 'ok']]) await assert.rejects(notifyCall(bad, socket), /usage/);
    delete process.env.ANGELIA_SESSION_KEY; delete process.env.ANGELIA_API_TOKEN;
    await assert.rejects(notifyCall(['whatsapp:15551234567', 'hi'], socket), /chat's agent/);
    process.env.ANGELIA_STATE_DIR = dir;
    await notifyCall(['--list'], socket);
  } finally { console.log = log; }
  assert.deepEqual(calls, [{ key: 'whatsapp:1@g.us', req: { targets: ['whatsapp:15551234567', 'whatsapp:120363000000000000@g.us'], names: ['Dana, the teacher', 'Course'], text: 'The meeting moved.' } }]);
  assert.equal(out[0], 'waiting for yes');
  assert.ok(!out[0].includes('ab12cd34'), 'L1: the agent never gets the id');
  assert.equal(out.length, 2);
  assert.match(out[1], /^2026-12-21T10:00:00\.000Z ab12cd34 managers whatsapp:1@g\.us yes whatsapp:15551234567 acked/);
});

test('angelia guide notify: what an agent must know, and the help line points to it', async () => {
  const { guideText } = await import('../src/instance/guide.js');
  const { COMMANDS } = await import('../src/cli/cli-args.js');
  const g = guideText('notify').replace(/\s+/g, ' ');
  assert.match(g, /^notify: /);
  for (const must of ['international form without +', 'drop the leading 0', 'country code', 'mention: required', '@g.us', '--name', 'one person', 'preview', 'do not answer for', 'do not say', 'daily_cap', 'gap_seconds', 'never reach you', '--answer', 'any doubt'])
    assert.ok(g.includes(must), must);
  assert.match(COMMANDS.notify.line, /angelia guide notify/);
});
