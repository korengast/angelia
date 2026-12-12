import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config, permissionPolicy, taskZone } from '../src/instance/config/schema.js';
import { API_SOCKET, ApiServer, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { request } from 'node:http';

const here = dirname(fileURLToPath(import.meta.url));
const cfgOf = (extra: object = {}, prof: object = {}) => Config.parse({ profiles: { a: { cwd: here, ...prof } }, routes: [], ...extra });
const bash = (command: string) => ({ tool: 'Bash', input: { command } }) as never;

test('schedulers: platform:id only', () => {
  assert.deepEqual(cfgOf({}, { schedulers: ['whatsapp:972500000000'] }).profiles.a.schedulers, ['whatsapp:972500000000']);
  assert.throws(() => cfgOf({}, { schedulers: ['972500000000'] }));
});

test('gate: angelia schedule is approved under default refuse, refuse list still wins', (t) => {
  const o = new Orchestrator(cfgOf(), {}, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-sched-')) });
  t.after(() => o.shutdown());
  const p = cfgOf({}, { permissions: { default: 'refuse', refuse: [], ask: [], approve: [] } }).profiles.a;
  assert.equal(o.gateDecision(p, bash('angelia schedule list')).level, 'approve');
  assert.equal(o.gateDecision(p, bash('angelia send x y')).level, 'refuse');
  const q = cfgOf({}, { permissions: { default: 'refuse', refuse: ['Bash(angelia *)'], ask: [], approve: [] } }).profiles.a;
  assert.equal(o.gateDecision(q, bash('angelia schedule list')).level, 'refuse');
  // The profile's own rules carry no schedule rule: a rule-less profile has nothing "not checkable".
  assert.deepEqual(permissionPolicy(cfgOf().profiles.a), { default: 'ask', refuse: [], ask: [], approve: [] });
  assert.deepEqual(o.gateDecision(cfgOf().profiles.a, undefined), { level: 'ask' });
});

test('gateDecision with grants: an ask becomes approve when granted, else refuse; refuse still wins', (t) => {
  const o = new Orchestrator(cfgOf(), {}, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-sched-')) });
  t.after(() => o.shutdown());
  const p = cfgOf({}, { permissions: { default: 'ask', refuse: ['Bash(curl *)'], ask: [], approve: [] } }).profiles.a;
  assert.equal(o.gateDecision(p, bash('rm -rf /tmp/x'), ['Bash(rm -rf /tmp/*)']).level, 'approve');
  assert.equal(o.gateDecision(p, bash('git push'), ['Bash(rm -rf /tmp/*)']).level, 'refuse');
  assert.equal(o.gateDecision(p, bash('curl x'), ['Bash(curl *)']).level, 'refuse');
  assert.equal(o.gateDecision(p, bash('git push')).level, 'ask', 'no grants: the chat is asked as before');
});

test('taskZone: profile, then defaults, then machine', () => {
  assert.equal(taskZone(cfgOf({ defaults: { timezone: 'Asia/Tokyo' } }, { timezone: 'UTC' }), 'a'), 'UTC');
  assert.equal(taskZone(cfgOf({ defaults: { timezone: 'Asia/Tokyo' } }), 'a'), 'Asia/Tokyo');
  assert.equal(taskZone(cfgOf(), 'a'), Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(cfgOf().defaults.schedule_judge.model, 'haiku');
});

test('timezone: unknown zone is refused', () => {
  assert.throws(() => cfgOf({ defaults: { timezone: 'Mars/Base' } }), /unknown time zone/);
  assert.throws(() => cfgOf({}, { timezone: 'Mars/Base' }), /unknown time zone/);
  cfgOf({ defaults: { timezone: 'UTC' } });
});

test('/send: the chat token may not claim source "task ..."', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-sched-'));
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }] });
  const token = loadOrMintToken(join(dir, 'api.token'));
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} }, whatsapp: { send: async () => {} } }, { stateDir: dir, bins: { 'claude-code': join(here, 'fake-claude.mjs') } });
  t.after(() => o.shutdown());
  const api = new ApiServer({ send: (k, x, f, source) => o.notify(k, x, f, { source }), turn: (k, x, a) => o.injectTurn(k, x, a), sendMedia: (k, m) => o.sendMediaTo(k, m), routed: (k) => o.routed(k) }, token);
  const socket = join(dir, API_SOCKET);
  await api.listen(socket); t.after(() => api.close());
  const status = await new Promise<number>((resolve, reject) => {
    const req = request({ socketPath: socket, path: '/send', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', reject);
    req.end(JSON.stringify({ token: sessionToken(token, 'telegram:1'), key: 'telegram:1', text: 'hi', source: 'task abc' }));
  });
  assert.equal(status, 400);
});
