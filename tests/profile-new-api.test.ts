import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken, type ApiDeps } from '../src/daemon/api/server.js';
import { profileNewCall } from '../src/daemon/api/profile-new-cli.js';
import { NewProfileError } from '../src/core/new-profile.js';
import { checkArgs } from '../src/cli/cli-args.js';
import { Config } from '../src/instance/config/schema.js';
import { configNotes } from '../src/instance/config/load.js';

/** `angelia profile new` up to the daemon: whose token asks, the body, the command line, the setting's notes. */
const CHAT = 'whatsapp:1@g.us';
async function setup(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-pnew-api-')), token = loadOrMintToken(join(dir, 'api.token'));
  const calls: unknown[] = [], s: { fail?: Error } = {};
  const deps: ApiDeps = {
    send: async () => {}, turn: async () => {}, sendMedia: async () => {}, routed: (k) => k === CHAT || k === 'telegram:2',
    requestProfile: async (key, req) => { if (s.fail) throw s.fail; calls.push({ key, ...req }); return { id: 'ab12cd34' }; },
  };
  const api = new ApiServer(deps, token), socket = join(dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  const env = { key: process.env.ANGELIA_SESSION_KEY, token: process.env.ANGELIA_API_TOKEN };
  t.after(() => {
    for (const [k, v] of [['ANGELIA_SESSION_KEY', env.key], ['ANGELIA_API_TOKEN', env.token]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    return api.close();
  });
  return { dir, token, socket, calls, s, mine: sessionToken(token, CHAT) };
}

test('POST /profile/new: only a chat\'s own token for its own key, a whole body, and no id in the answer', async (t) => {
  const { token, socket, calls, s, mine } = await setup(t);
  const call = (tok: string, body: Record<string, unknown>) => new Promise<[number, { error?: string; ok?: boolean }]>((resolve, reject) => {
    const req = request({ socketPath: socket, path: '/profile/new', method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` } }, (res) => {
      let out = '';
      res.on('data', (c: Buffer) => { out += c.toString(); }).on('end', () => resolve([res.statusCode ?? 0, JSON.parse(out) as { error?: string }]));
    });
    req.on('error', reject).end(JSON.stringify(body));
  });
  for (const tok of [token, sessionToken(token, 'telegram:2')]) assert.equal((await call(tok, { key: CHAT, name: 'Trip' }))[0], 403);
  for (const bad of [{}, { name: 5 }, { name: 'Trip', purpose: 5 }]) assert.equal((await call(mine, { key: CHAT, ...bad }))[0], 400);
  assert.deepEqual(calls, []);
  assert.deepEqual(await call(mine, { key: CHAT, name: 'Trip', purpose: 'Plan it' }), [200, { ok: true }]);
  assert.deepEqual(calls, [{ key: CHAT, name: 'Trip', purpose: 'Plan it' }]);
  s.fail = new NewProfileError(403, 'no', 'off');
  assert.deepEqual(await call(mine, { key: CHAT, name: 'Trip' }), [403, { error: 'no' }]);
});

test('the command: words make the name, --purpose the description, and a terminal is told it is an agent\'s', async (t) => {
  const { dir, socket, calls, mine } = await setup(t);
  delete process.env.ANGELIA_SESSION_KEY; delete process.env.ANGELIA_API_TOKEN;
  await assert.rejects(profileNewCall(['Trip'], socket), /is for a chat's agent/);
  process.env.ANGELIA_SESSION_KEY = CHAT; process.env.ANGELIA_API_TOKEN = mine;
  for (const bad of [[], ['--purpose', 'x'], ['Trip', '--purpose'], ['Trip', '--shell', 'x']]) await assert.rejects(profileNewCall(bad, socket), /usage/);
  const file = join(dir, 'p.txt');
  writeFileSync(file, 'From a file');
  t.mock.method(console, 'log', () => {});
  await profileNewCall(['Trip', 'to', 'Rome'], socket);
  await profileNewCall(['Trip', '--purpose', 'Plan', 'it'], socket);
  await profileNewCall(['Trip', '--purpose', `@${file}`], socket);
  assert.deepEqual(calls, [{ key: CHAT, name: 'Trip to Rome' }, { key: CHAT, name: 'Trip', purpose: 'Plan it' }, { key: CHAT, name: 'Trip', purpose: 'From a file' }]);
  assert.deepEqual(checkArgs('profile', ['new', 'Trip', '--purpose', 'x']), { ok: true });
  assert.ok('error' in checkArgs('profile', ['new', 'Trip', '--shell']), 'no flag sets what the profile may do');
});

test('the setting is off by default, three groups a day, and check-config names where it is on', () => {
  const cfg = Config.parse({ profiles: { a: { cwd: '/a' }, b: { cwd: '/b', new_profiles: { enabled: true } }, c: { cwd: '/c', isolated: true, new_profiles: { enabled: true } } }, routes: [], onboard: { owners: ['1'] } });
  assert.equal(cfg.profiles.a.new_profiles, undefined);
  assert.equal(cfg.defaults.new_profiles.daily_cap, 3);
  const notes = configNotes(cfg).filter((l) => l.includes('new_profiles'));
  assert.equal(notes.length, 2);
  assert.match(notes[0], /profiles\.b: .*at most 3 groups a day/);
  assert.match(notes[1], /profiles\.c: new_profiles has no effect/);
  assert.throws(() => Config.parse({ profiles: { a: { cwd: '/a', new_profiles: { enabled: true, shell: true } } }, routes: [] }));
});
