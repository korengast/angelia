import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { AskError, ASK_NOTE } from '../src/brain/ask.js';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const FAKE_CODEX = join(here, 'fake-codex.mjs');
const FAKE_PI = join(here, 'fake-pi.mjs');
const FAKE_GROK_ASK = join(here, 'fake-grok-ask.mjs');

function setup(extra: Record<string, unknown> = {}) {
  const cfg = Config.parse({
    profiles: { home: { cwd: here, model: 'opus', add_dirs: ['/tmp'], answer_from: ['social'] }, social: { cwd: here, answer_from: ['home'] }, side: { cwd: here, backend: 'grok', answer_from: ['*'] }, quiet: { cwd: here }, cx: { cwd: here, backend: 'codex', answer_from: ['social'] }, pp: { cwd: here, backend: 'pi', answer_from: ['social'] } },
    routes: [
      { platform: 'telegram', chat: 1, profile: 'home' },
      { platform: 'telegram', chat: 2, profile: 'social' },
      { platform: 'telegram', chat: -100, profile: 'home' },
      { platform: 'telegram', chat: 3, profile: 'side' },
      { platform: 'telegram', chat: 4, profile: 'social' },
      { platform: 'telegram', chat: 5, profile: 'social' },
      { platform: 'telegram', chat: 6, profile: 'quiet' },
      { platform: 'telegram', chat: 7, profile: 'cx' },
      { platform: 'telegram', chat: 8, profile: 'pp' },
    ],
    defaults: { max_out_per_min: 1000 },
    onboard: { owners: ['1'] },
    ...extra,
  });
  const sent: { chat: string; text: string }[] = [];
  // A group's people as the platform would tell them (Sender.people); unset: it cannot tell.
  const people = new Map<string, string[] | Error>();
  const lookups: string[] = [];
  const sender = {
    send: async (chat: string, text: string) => { sent.push({ chat, text }); },
    people: async (chat: string) => { lookups.push(chat); const v = people.get(chat); if (v instanceof Error) throw v; return v; },
  };
  const o = new Orchestrator(cfg, { telegram: sender, whatsapp: sender }, {
    stateDir: mkdtempSync(join(tmpdir(), 'angelia-ask-')), bins: { 'claude-code': FAKE, codex: FAKE_CODEX, pi: FAKE_PI, grok: FAKE_GROK_ASK },
    env: { ...process.env, GROK_HOME: mkdtempSync(join(tmpdir(), 'angelia-ask-grok-')) },
  });
  return { o, sent, cfg, people, lookups };
}
const settle = () => new Promise((r) => setTimeout(r, 50));
const dm = (chat: string, text: string): Inbound => ({ platform: 'telegram', chat, sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });
const parsed = (answer: string) => JSON.parse(answer) as { argv: string[]; prompt: string; cwd: string };

test('ask: a fresh chat is asked in a read-only session of its own, and the asker gets the answer', async (t) => {
  const { o, sent } = setup(); t.after(() => o.shutdown());
  const a = parsed(await o.ask('telegram:1', 'what is in the inbox?', 'telegram:2'));
  for (const f of ['-p', '--no-session-persistence', '--strict-mcp-config']) assert.ok(a.argv.includes(f), f);
  assert.equal(a.argv[a.argv.indexOf('--settings') + 1], '{"disableAllHooks":true}');
  assert.ok(a.argv[a.argv.indexOf('--append-system-prompt') + 1].endsWith(ASK_NOTE));
  assert.equal(a.argv[a.argv.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(a.argv[a.argv.indexOf('--permission-mode') + 1], 'default');
  assert.equal(a.argv[a.argv.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  assert.ok(!a.argv.includes('--resume'), 'no session yet: nothing to fork');
  assert.deepEqual([a.argv[a.argv.indexOf('--model') + 1], a.argv[a.argv.indexOf('--add-dir') + 1]], ['opus', '/tmp']);
  assert.match(a.prompt, /^\[telegram dm 1 · profile social \(telegram:2\) \(profile\)\]\n\nwhat is in the inbox\?$/);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat, '1');
  assert.equal(sent[0].text, '📨 social asked: what is in the inbox? (answered)');
  // A DM with someone who is not an owner hears nothing: another profile's topic is not theirs.
  sent.length = 0;
  await o.ask('telegram:4', 'a question', 'telegram:1');
  await settle();
  assert.deepEqual(sent, []);
});

test('ask: a chat with a session is asked in a fork of it, beside a turn still running, and a group hears nothing', async (t) => {
  const { o, sent } = setup(); t.after(() => o.shutdown());
  await o.handle(dm('1', 'hello'));
  const id = o.map.getActive('telegram:1')!.id;
  const slow = o.handle(dm('1', 'SLOW work'));
  await new Promise((r) => setTimeout(r, 300));
  const t0 = Date.now();
  const a = parsed(await o.ask('telegram:1', 'how is it going?', 'telegram:2'));
  assert.ok(Date.now() - t0 < 2500, 'answered without waiting for the running turn');
  assert.deepEqual(a.argv.slice(a.argv.indexOf('--resume'), a.argv.indexOf('--resume') + 3), ['--resume', id, '--fork-session']);
  await slow;
  sent.length = 0;
  await o.ask('telegram:-100', 'a group question', 'telegram:2');
  await settle();
  assert.deepEqual(sent, [], 'no line in a group: its members must not see another profile\'s topic');
});

test('ask: a group hears the line only when every person in it is an owner, asked of the platform once in a while', async (t) => {
  const { o, sent, people, lookups } = setup(); t.after(() => o.shutdown());
  people.set('-100', ['1']);
  await o.ask('telegram:-100', 'how far along?', 'telegram:2');
  await settle();
  assert.deepEqual(sent, [{ chat: '-100', text: '📨 social asked: how far along? (answered)' }], 'only the owner is there');
  // Kept a while: the next question does not ask the platform again, even when the group changed.
  people.set('-100', ['1', '555']);
  sent.length = 0;
  await o.ask('telegram:-100', 'and now?', 'telegram:2');
  await settle();
  assert.equal(sent.length, 1);
  assert.deepEqual(lookups, ['-100']);
  // Someone else in the group, an unknown group, a failed lookup: nothing in the chat, a line in the log.
  const { o: o2, sent: sent2, people: people2, lookups: lookups2 } = setup(); t.after(() => o2.shutdown());
  const logs: string[] = [];
  (o2 as unknown as { log: (l: string) => void }).log = (l) => logs.push(l);
  people2.set('-100', ['1', '555']);
  await o2.ask('telegram:-100', 'a question', 'telegram:2');
  people2.set('-100', new Error('Bad Request: chat not found'));
  await o2.ask('telegram:-100:7', 'a question', 'telegram:2');
  await settle();
  assert.deepEqual(sent2, []);
  assert.equal(lookups2.length, 1, 'kept even for a group with others');
  assert.ok(logs.some((l) => /ask note skipped key=telegram:-100 reason=group-not-owners-only/.test(l)));
  // A message from someone but an owner (here one the gate drops): asked again at the next question.
  people.set('-100', ['1']);
  await o.handle({ platform: 'telegram', chat: '-100', sender: '1', senderName: 'Owner', text: 'by the owner', isGroup: true, mentioned: false, media: [] });
  await o.ask('telegram:-100', 'one more', 'telegram:2');
  assert.deepEqual(lookups, ['-100'], 'an owner\'s message changes nothing');
  await o.handle({ platform: 'telegram', chat: '-100', sender: '555', senderName: 'New', text: 'hi all', isGroup: true, mentioned: false, media: [] });
  sent.length = 0;
  await o.ask('telegram:-100', 'and after?', 'telegram:2');
  await settle();
  assert.deepEqual(lookups, ['-100', '-100'], 'someone else wrote: the group is asked again');
});

test('group members: kept for a while, asked again after; a failure or a slow platform is unknown and not kept', async () => {
  const { GroupMembers } = await import('../src/core/members.js');
  let now = 0, n = 0;
  let answer: () => Promise<string[] | undefined> = async () => ['1'];
  const m = new GroupMembers(() => { n++; return answer(); }, 1000, 50, () => now);
  assert.equal(await m.ownersOnly('telegram', '-1', ['1']), true);
  assert.equal(await m.ownersOnly('telegram', '-1', ['2']), false, 'a person who is not an owner');
  assert.equal(n, 1);
  now = 1000;
  answer = async () => { throw new Error('offline'); };
  assert.equal(await m.people('telegram', '-1'), undefined);
  answer = () => new Promise(() => {});
  // The wait's timer is unref'd (it must not hold the daemon open): hold the test's loop meanwhile.
  const hold = setInterval(() => {}, 10);
  try { assert.equal(await m.ownersOnly('telegram', '-1', ['1']), false, 'no answer within the wait'); } finally { clearInterval(hold); }
  answer = async () => [];
  assert.equal(await m.ownersOnly('telegram', '-1', ['1']), true, 'nobody but the instance\'s own account');
  assert.equal(n, 4);
  assert.equal(await new GroupMembers(() => undefined).people('whatsapp', 'x@g.us'), undefined, 'an adapter that cannot tell');
  // By default a group is kept one minute: someone who joined is seen within it.
  let at = 0, asked = 0;
  const d = new GroupMembers(async () => { asked++; return ['1']; }, undefined, undefined, () => at);
  await d.people('telegram', '-2');
  at = 59_999;
  await d.people('telegram', '-2');
  assert.equal(asked, 1);
  at = 60_000;
  await d.people('telegram', '-2');
  assert.equal(asked, 2, 'asked again after a minute');
});


test('ask: a made-up thread is the same chat for every limit, and an asker cannot ask itself through one', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  const two = [o.ask('telegram:1:a', 'ASKSLOW a', 'telegram:2'), o.ask('telegram:1:b', 'ASKSLOW b', 'telegram:2')];
  await assert.rejects(o.ask('telegram:1:c', 'a third', 'telegram:2'), (e: AskError) => e.status === 429);
  await Promise.all(two);
  await assert.rejects(o.ask('telegram:2:x', 'me?', 'telegram:2'), (e: AskError) => e.status === 400);
  // Four at once across chats, then no more.
  const four = [o.ask('telegram:1', 'ASKSLOW 1', 'telegram:2'), o.ask('telegram:1', 'ASKSLOW 2', 'telegram:2'), o.ask('telegram:-100', 'ASKSLOW 3', 'telegram:2'), o.ask('telegram:-100', 'ASKSLOW 4', 'telegram:2')];
  await assert.rejects(o.ask('telegram:5', 'a fifth', 'telegram:1'), (e: AskError) => e.status === 429 && /4 questions/.test(e.message));
  await Promise.all(four);
});

test('ask: a question the asker gave up on stops its copy', async (t) => {
  const { o, sent } = setup(); t.after(() => o.shutdown());
  const gone = new AbortController();
  const p = o.ask('telegram:1', 'ASKSLOW then gone', 'telegram:2', gone.signal);
  setTimeout(() => gone.abort(), 200);
  await assert.rejects(p, (e: AskError) => e.status === 499);
  assert.deepEqual(sent, []);
});

test('ask: refusals say why, and at most two questions run at once per chat', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  await assert.rejects(o.ask('telegram:9', 'x', 'telegram:2'), (e: AskError) => e.status === 404);
  await assert.rejects(o.ask('telegram:1', 'ASKFAIL', 'telegram:2'), (e: AskError) => e.status === 502);
  const two = [o.ask('telegram:1', 'ASKSLOW a', 'telegram:2'), o.ask('telegram:1', 'ASKSLOW b', 'telegram:2')];
  await assert.rejects(o.ask('telegram:1', 'a third', 'telegram:2'), (e: AskError) => e.status === 429);
  await Promise.all(two);
  assert.ok(parsed(await o.ask('telegram:1', 'after', 'telegram:2')).prompt.endsWith('after'));
});

function post(socket: string, path: string, body: unknown) {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = request({ socketPath: socket, path, method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('ask over the API (the daemon\'s wiring): another chat\'s agent gets the answer; its own chat is refused', async (t) => {
  const { o } = setup();
  const dir = mkdtempSync(join(tmpdir(), 'angelia-ask-api-'));
  const token = loadOrMintToken(join(dir, 'api.token'));
  const api = new ApiServer(apiDeps(o, Config.parse({ profiles: {}, routes: [] }), () => ({})), token);
  const socket = join(dir, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(async () => { await api.close(); await o.shutdown(); });
  const social = sessionToken(token, 'telegram:2');
  const r = await post(socket, '/ask', { token: social, key: 'telegram:1', from: 'telegram:2', text: 'what changed today?' });
  assert.equal(r.status, 200);
  assert.match(parsed(String(r.body.answer)).prompt, /profile social \(telegram:2\)/);
  assert.equal((await post(socket, '/ask', { token: sessionToken(token, 'telegram:1'), key: 'telegram:1', text: 'me?' })).status, 400);
  assert.equal((await post(socket, '/ask', { token: social, key: 'telegram:9', from: 'telegram:2', text: 'x' })).status, 404);
});

test('ask: a profile answers only the profiles in its answer_from; the owner always', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  await assert.rejects(o.ask('telegram:6', 'what is new?', 'telegram:2'), (e: AskError) => e.status === 403 && /does not answer questions from social; its owner can add it to answer_from/.test(e.message));
  await assert.rejects(o.ask('telegram:1', 'x', 'telegram:-100'), (e: AskError) => e.status === 403, 'home asking home through another chat is not in its own list');
  assert.ok(parsed(await o.ask('telegram:6', 'from the owner')).prompt.endsWith('from the owner'), 'the owner, from a terminal, needs no list');
  if (process.platform === 'darwin') assert.match(JSON.parse(await o.ask('telegram:3', 'x', 'telegram:6')).prompt, /x$/, '"*" lets everyone ask');
});

test('ask a Codex chat: a fork of its thread in the read-only sandbox, no network, web search or session kept', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  await o.handle(dm('7', 'hello'));
  const thread = o.map.getActive('telegram:7')!.id;
  const a = parsed(await o.ask('telegram:7', 'what changed?', 'telegram:2'));
  assert.deepEqual(a.argv.slice(0, 2), ['exec', '--ephemeral']);
  for (const c of ['permissions.angelia.extends=":read-only"', 'permissions.angelia.network.enabled=false', 'web_search="disabled"', 'approval_policy="never"',
    'features.apps=false', 'features.plugins=false', 'features.hooks=false', 'notify=[]', '--ignore-rules']) assert.ok(a.argv.includes(c), c);
  // The profile's floor and the other profiles' caches reach the sandbox's filesystem rules.
  const fsArg = a.argv.find((x) => x.startsWith('permissions.angelia.filesystem='))!;
  assert.match(fsArg, /cache\/codex/);
  assert.ok(a.argv.some((x) => x.startsWith('developer_instructions=') && x.includes('read-only copy')));
  assert.deepEqual(a.argv.slice(-3), ['fork', thread, '-']);
  assert.match(a.prompt, /^\[telegram dm 7 · profile social/);
});

test('ask: work files live under the state folder\'s closed compiled/ and are gone afterwards; a project Codex config refuses', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  const state = (o as unknown as { opts: { stateDir: string } }).opts.stateDir;
  await o.ask('telegram:7', 'one', 'telegram:2');
  await o.ask('telegram:1', 'two', 'telegram:2');
  const { readdirSync, mkdirSync, writeFileSync } = await import('node:fs');
  assert.deepEqual(readdirSync(join(state, 'compiled', 'ask')), []);
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-ask-cx-'));
  mkdirSync(join(cwd, '.codex'));
  writeFileSync(join(cwd, '.codex', 'config.toml'), 'model = "x"\n');
  const cfg = Config.parse({ profiles: { cx: { cwd, backend: 'codex', answer_from: ['*'] }, s: { cwd: here } }, routes: [{ platform: 'telegram', chat: 7, profile: 'cx' }, { platform: 'telegram', chat: 2, profile: 's' }] });
  const o2 = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-ask-')), bins: { codex: FAKE_CODEX } });
  t.after(() => o2.shutdown());
  await assert.rejects(o2.ask('telegram:7', 'q', 'telegram:2'), (e: AskError) => e.status === 409);
});

test('ask a pi chat: read tools only, Angelia\'s gate in plan mode, nothing kept', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  const a = parsed(await o.ask('telegram:8', 'what is here?', 'telegram:2')) as ReturnType<typeof parsed> & { policy: { mode: string } };
  assert.equal(a.argv[a.argv.indexOf('--tools') + 1], 'read,grep,find,ls');
  for (const f of ['-p', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates']) assert.ok(a.argv.includes(f), f);
  assert.match(a.argv[a.argv.indexOf('-e') + 1], /pi-gate/);
  assert.equal(a.policy.mode, 'plan');
});

test('pi: a chat\'s session file is found by its id, and a fork goes into a folder of its own', async () => {
  const { piSessionFile, piAskArgv } = await import('../src/brain/ask.js');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'angelia-ask-home-'));
  const dir = join(home, '.pi', 'agent', 'sessions', '--Users-x-p--');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '2026-10-04T10-00-00-000Z_aaaa-bbbb.jsonl'), '{}\n');
  assert.equal(piSessionFile('aaaa-bbbb', home), join(dir, '2026-10-04T10-00-00-000Z_aaaa-bbbb.jsonl'));
  assert.equal(piSessionFile('nope', home), undefined);
  const p = Config.parse({ profiles: { x: { cwd: '/x', backend: 'pi' } }, routes: [] }).profiles.x;
  const argv = piAskArgv(p, { file: '/s/f.jsonl', into: '/t/fork' }, 'pi', undefined, '/g.ts');
  assert.ok(!argv.includes('--no-session'), 'pi refuses --fork with --no-session');
  assert.deepEqual(argv.slice(argv.indexOf('--fork'), argv.indexOf('--fork') + 4), ['--fork', '/s/f.jsonl', '--session-dir', '/t/fork']);
});

test('group members: a forget during a lookup wins over its old answer; callers at the same time share one lookup', async () => {
  const { GroupMembers } = await import('../src/core/members.js');
  let n = 0;
  const pending: ((v: string[]) => void)[] = [];
  const m = new GroupMembers(() => { n++; return new Promise<string[]>((r) => pending.push(r)); }, 60_000, 5_000);
  const a = m.people('whatsapp', 'g@g.us'), b = m.people('whatsapp', 'g@g.us');
  assert.equal(n, 1, 'one lookup for both');
  // A stranger joins while the platform is asked: the old "owners only" must not be kept.
  m.forget('whatsapp', 'g@g.us');
  pending[0](['1']);
  assert.equal(await a, undefined, 'a caller across the forget gets nothing: a person may have joined');
  assert.equal(await b, undefined);
  const c = m.people('whatsapp', 'g@g.us');
  assert.equal(n, 2, 'asked again: the answer from before the forget was not kept');
  pending[1](['1', '555']);
  assert.equal(await m.ownersOnly('whatsapp', 'g@g.us', ['1']), false);
  await c;
  assert.equal(n, 2, 'the new answer is kept');
  // forgetAll: every group of that platform, and no other.
  const t = new GroupMembers(async () => ['1']);
  await t.people('whatsapp', 'x@g.us'); await t.people('telegram', '-5');
  t.forgetAll('whatsapp');
  assert.equal(t.ownersOnlyNow('whatsapp', 'x@g.us', ['1']), false);
  assert.equal(t.ownersOnlyNow('telegram', '-5', ['1']), true);
});

test('group members: ownersOnlyNow never waits; a miss is not owners-only and asks in the background, an old answer counts a while', async () => {
  const { GroupMembers } = await import('../src/core/members.js');
  let now = 0, n = 0;
  let answer: string[] = ['1'];
  const m = new GroupMembers(async () => { n++; return answer; }, 1000, 50, () => now, 5000);
  assert.equal(m.ownersOnlyNow('telegram', '-1', ['1']), false, 'not kept yet');
  assert.equal(n, 1, 'asked in the background');
  await settle();
  assert.equal(m.ownersOnlyNow('telegram', '-1', ['1']), true);
  assert.equal(m.ownersOnlyNow('telegram', '-1', ['2']), false);
  assert.equal(n, 1);
  now = 2000;
  answer = ['1', '555'];
  assert.equal(m.ownersOnlyNow('telegram', '-1', ['1']), true, 'past the keep, within the stale while: the old answer, asked again');
  await settle();
  assert.equal(n, 2);
  assert.equal(m.ownersOnlyNow('telegram', '-1', ['1']), false, 'the new answer');
  now = 10_000;
  answer = ['1'];
  assert.equal(m.ownersOnlyNow('telegram', '-1', ['1']), false, 'too old to count');
  m.warm('telegram', '-9');
  await settle();
  assert.equal(m.ownersOnlyNow('telegram', '-9', ['1']), true, 'warmed');
});

test('platformOwners: onboard.owners counts only where a route of that platform knows the id', async () => {
  const { platformOwners } = await import('../src/core/members.js');
  const cfg = { onboard: { owners: ['15550000001', '777'] }, routes: [
    { platform: 'whatsapp', chat: 'g@g.us', owners: ['15550000001'] },
    { platform: 'telegram', chat: '777', owners: [] },
  ] } as never;
  assert.deepEqual(platformOwners(cfg, 'whatsapp', { owners: ['9'] }).sort(), ['15550000001', '9']);
  assert.deepEqual(platformOwners(cfg, 'telegram'), ['777'], 'a WhatsApp number is no Telegram owner; a DM route makes its user known');
});

test('ask: a join the adapter tells forgets the group at once, and a stranger\'s message does; an owner\'s does not', async (t) => {
  const { o, sent, people, lookups } = setup(); t.after(() => o.shutdown());
  people.set('-100', ['1']);
  await o.ask('telegram:-100', 'q1', 'telegram:2');
  await settle();
  assert.equal(sent.length, 1);
  people.set('-100', ['1', '555']);
  o.membersChanged('telegram', '-100');
  sent.length = 0;
  await o.ask('telegram:-100', 'q2', 'telegram:2');
  await settle();
  assert.deepEqual(sent, [], 'the new person must not read the line');
  assert.equal(lookups.length, 2);
  // No chat: every group of the platform (a new WhatsApp socket heard nothing while none listened).
  o.membersChanged('telegram');
  await o.ask('telegram:-100', 'q3', 'telegram:2');
  assert.equal(lookups.length, 3);
});

import { GroupMembers } from "../src/core/members.js";
test('members: a fresh unknown answer drops a kept owners-only one; a forget during a lookup gives its callers nothing', async () => {
  let now = 0;
  let answer: string[] | undefined = ['o1'];
  const m = new GroupMembers(async () => answer, 1000, 50, () => now, 10_000);
  assert.equal(await m.ownersOnly('telegram', 'g', ['o1']), true);
  now = 1500; answer = undefined;
  assert.equal(m.ownersOnlyNow('telegram', 'g', ['o1']), true, 'stale but kept, refresh asked');
  await new Promise((r) => setImmediate(r));
  assert.equal(m.ownersOnlyNow('telegram', 'g', ['o1']), false, 'the refresh said unknown: fail closed');

  let release!: (v: string[]) => void;
  const slow = new GroupMembers(() => new Promise<string[]>((r) => { release = r; }));
  const waiting = slow.ownersOnly('whatsapp', 'x@g.us', ['o1']);
  slow.forget('whatsapp', 'x@g.us');
  release(['o1']);
  assert.equal(await waiting, false, 'a person may have joined during the lookup');
});

test('ask: an unstarted row stamped for another CLI does not put that CLI\'s /model on this one (review L-a)', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  o.map.startNew('telegram:1', '', 'codex');
  o.map.setOverride('telegram:1', { model: 'gpt-5.5' });
  const a = parsed(await o.ask('telegram:1', 'what is in the inbox?', 'telegram:2'));
  assert.equal(a.argv[a.argv.indexOf('--model') + 1], 'opus', 'the profile\'s own model, not the codex row\'s');
});
