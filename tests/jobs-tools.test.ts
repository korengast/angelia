import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { readFileSync } from 'node:fs';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { grantRefusal, jobEditOpenTasks, personTurn, type OriginItem, type TurnOrigin } from '../src/core/turn-origin.js';
import { CodexBrain } from '../src/brain/codex.js';
import { PiBrain } from '../src/brain/pi.js';
import { GrokBrain } from '../src/brain/grok.js';
import { AgyBrain } from '../src/brain/agy.js';
import { ClaudeBrain } from '../src/brain/claude.js';
import type { PluginRegistry } from '../src/plugin/registry.js';
import { jobGrants, mayAsk, toolLevel } from '../src/jobs/job-rules.js';
import { JOBS_FILE, readJobs, runJob, type Deliver, type Job, type JobTurn } from '../src/jobs/jobs.js';
import { jobsState } from '../src/jobs/jobs-cli.js';
import { fakeTimers } from './jobs-rig.js';

// ADR 0021: who may ask an agent for a job, the tools a job's turn may use, and a job's own session.

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const GROUP = 'telegram:-100', DM = 'telegram:1', OWNER_CHAT = 'telegram:9';
const RM = 'Bash(rm -rf /tmp/*)';

/** Profile a: a group (owner 10, anyone may talk, 20 listed in jobs.ask_from) and a DM; its levels ask. */
function table(cwd: string, o: { owners?: string[]; permissions?: unknown; askFrom?: string[] } = {}) {
  return Config.parse({
    profiles: {
      a: { cwd, permissions: o.permissions ?? 'ask', jobs: { agent_edit: true, turn_runs_per_day: 10, ask_from: o.askFrom ?? ['telegram:20'] } },
      m: { cwd: join(cwd, '..', 'm') },
    },
    routes: [
      { platform: 'telegram', chat: -100, profile: 'a', owners: o.owners ?? ['10'], allow_from: ['*'] },
      { platform: 'telegram', chat: 1, profile: 'a' },
      { platform: 'telegram', chat: 9, profile: 'm' },
    ],
    telegram: {},
    defaults: { max_out_per_min: 1000, handoff: OWNER_CHAT },
  });
}

/** The turn running in `key`, as the daemon would show it: one message from each of `senders`. */
const turnOf = (key: string, senders: string[], kind: OriginItem['kind'] = 'member'): TurnOrigin => ({
  running: true, turn: 't', started: '', backend: 'claude-code', pending: false, session_clean: true,
  items: senders.map((sender) => ({ kind, sender, chat: key, at: '' })),
});

async function rig(t: { after(fn: () => unknown): void }, o: { owners?: string[]; permissions?: unknown; plugins?: PluginRegistry; env?: NodeJS.ProcessEnv } = {}) {
  const inst = mkdtempSync(join(tmpdir(), 'angelia-jobtools-'));
  const cwd = join(inst, 'a');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(inst, 'm'), { recursive: true });
  const cfg = table(cwd, o);
  const sent: [string, string][] = [];
  const orch = new Orchestrator(cfg, { telegram: { send: async (chat: string, text: string) => { sent.push([chat, text]); } } },
    { stateDir: inst, bins: { 'claude-code': FAKE }, sendRetryMs: [], sessionToken: (k) => sessionToken(token, k), ...(o.plugins ? { plugins: o.plugins } : {}), ...(o.env ? { env: o.env } : {}) });
  const token = loadOrMintToken(join(inst, 'api.token'));
  let origin: ((key: string) => TurnOrigin) | undefined;
  const openTasks: { n: number | undefined } = { n: 0 };
  const timers = new Map<string, string>();
  const api = new ApiServer(apiDeps(orch, cfg, () => ({}), inst, {
    timers: fakeTimers(timers), table: join(inst, 'routing.yaml'), commit: async () => 'not committed: a test',
    turnOrigin: (key) => (origin ? origin(key) : orch.turnOrigin(key)),
    openTasks: () => openTasks.n,
  }), token);
  const socket = join(inst, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(async () => { await api.close(); await orch.shutdown(); });
  const call = (path: string, tok: string, body: Record<string, unknown>) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ socketPath: socket, path, method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  /** The agent of `key` changes a job, in a turn `who` typed (none: the daemon's own view, no turn). */
  const agent = (key: string, who: TurnOrigin | undefined, body: Record<string, unknown>) => {
    origin = who ? () => who : undefined;
    return call('/job', sessionToken(token, key), { key, ...body });
  };
  const owner = (body: Record<string, unknown>) => call('/job', token, { profile: 'a', ...body });
  const jobs = () => parse(readFileSync(join(cwd, JOBS_FILE), 'utf8'))?.jobs ?? {};
  return { inst, cwd, cfg, orch, sent, token, timers, call, agent, owner, jobs, openTasks };
}

const until = async (ok: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); } };

test('who may ask: every message of the turn is an owner\'s of the chat or from jobs.ask_from, or the change is refused', async (t) => {
  const s = await rig(t);
  const add = (name: string) => ({ action: 'add', name, job: { every: '1d', send: 'hi', chat: GROUP } });
  const none = await s.agent(GROUP, undefined, add('x'));
  assert.equal(none.status, 403);
  assert.match(none.body.error, /no turn of this chat runs now; an agent changes its jobs only in a turn of this chat whose every message is from one of its owners or from a sender in profiles\.a\.jobs\.ask_from/);
  const member = await s.agent(GROUP, turnOf(GROUP, ['10', '30']), add('x'));
  assert.equal(member.status, 403);
  assert.match(member.body.error, /telegram:30 may not ask for jobs here/);
  for (const kind of ['job', 'turn', 'profile', 'app'] as const) {
    const r = await s.agent(GROUP, turnOf(GROUP, ['10'], kind), add('x'));
    assert.equal(r.status, 403, kind);
    assert.match(r.body.error, new RegExp(`not a person's in this chat \\(${kind}\\)`));
  }
  const other = await s.agent(GROUP, { ...turnOf(GROUP, ['10']), items: [{ kind: 'member', sender: '10', chat: DM, at: '' }] }, add('x'));
  assert.equal(other.status, 403, 'a message from another chat');
  // An owner, and a listed sender together: taken, and who asked is written down.
  const ok = await s.agent(GROUP, turnOf(GROUP, ['20', '10']), add('x'));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(s.jobs().x, { every: '1d', send: 'hi', chat: GROUP, by: 'agent', asked_in: GROUP, asked_by: ['telegram:10', 'telegram:20'] });
  // In a DM, its one person is the owner. rm is held to the same rule.
  assert.equal((await s.agent(DM, undefined, { action: 'rm', name: 'x' })).status, 403);
  assert.equal((await s.agent(DM, turnOf(DM, ['1']), { action: 'rm', name: 'x' })).status, 200);
  // The owner's token needs no turn.
  assert.equal((await s.owner(add('y'))).status, 200);
  assert.equal(s.jobs().y.asked_in, undefined);
});

test('tools: an agent\'s job never grants, even asked by an owner; it waits, off, for the owner\'s own edit', async (t) => {
  const s = await rig(t);
  const add = (name: string, tools: string[]) => ({ action: 'add', name, job: { every: '1d', turn: 'Tidy /tmp.', chat: GROUP, tools, session: 'new' } });
  // An owner typing in the chat is no proof the change is theirs (a loop or planted text may make it).
  const byOwner = await s.agent(GROUP, turnOf(GROUP, ['10']), add('tidy', [RM]));
  assert.equal(byOwner.status, 200, JSON.stringify(byOwner.body));
  assert.equal(s.jobs().tidy.enabled, false, 'off');
  assert.deepEqual(jobGrants(s.cfg, 'a', readJobs(s.cfg, 'a').jobs.tidy), { grants: [], waiting: [RM] });

  const byListed = await s.agent(GROUP, turnOf(GROUP, ['20']), add('tidy2', [RM]));
  assert.equal(byListed.status, 200, JSON.stringify(byListed.body));
  assert.equal(s.jobs().tidy2.enabled, false);
  assert.equal(byListed.body.timer, 'none (disabled)');
  const told = s.sent.filter(([c]) => c === '9').at(-1)![1];
  assert.match(told, /It is off until the owner says yes to its tools «Bash\(rm -rf \/tmp\/\*\)»: the owner turns it on with angelia jobs edit tidy2 --profile a --enable \(its tools grant only with --session new, which it has\)\.$/);
  // The agent cannot turn it on; the owner's edit does, and vouches for the job.
  const self = await s.agent(GROUP, turnOf(GROUP, ['20']), { action: 'edit', name: 'tidy2', job: { enabled: true } });
  assert.equal(self.status, 403);
  assert.match(self.body.error, /wait for the owner's yes, so only the owner turns it on/);
  const yes = await s.owner({ action: 'edit', name: 'tidy2', job: { enabled: true } });
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.deepEqual(s.jobs().tidy2, { every: '1d', turn: 'Tidy /tmp.', chat: GROUP, tools: [RM], session: 'new', enabled: true });
  assert.deepEqual(jobGrants(s.cfg, 'a', readJobs(s.cfg, 'a').jobs.tidy2).grants, [RM]);
});

test('tools: a rule the profile refuses, a bad rule, or tools on a send are refused at once', async (t) => {
  const s = await rig(t, { permissions: { default: 'ask', refuse: ['Bash(rm *)'] } });
  const who = turnOf(GROUP, ['10']);
  const refused = await s.agent(GROUP, who, { action: 'add', name: 'x', job: { every: '1d', turn: 'go', chat: GROUP, tools: [RM] } });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /the profile refuses Bash\(rm -rf \/tmp\/\*\)/);
  assert.equal((await s.owner({ action: 'add', name: 'x', job: { every: '1d', turn: 'go', chat: GROUP, tools: [RM] } })).status, 400, 'the owner too');
  assert.equal((await s.agent(GROUP, who, { action: 'add', name: 'x', job: { every: '1d', send: 'go', chat: GROUP, tools: ['WebFetch'] } })).status, 400);
  assert.equal((await s.agent(GROUP, who, { action: 'add', name: 'x', job: { every: '1d', send: 'go', chat: GROUP, session: 'new' } })).status, 400);
  // A broad rule that covers a refuse rule is refused too.
  assert.equal(toolLevel(s.cfg.profiles.a, 'Bash(*)'), 'refuse');
  assert.equal(toolLevel(s.cfg.profiles.a, 'WebFetch(domain:example.com)'), 'ask');
  // A profile's own .claude/settings.json deny counts first.
  mkdirSync(join(s.cwd, '.claude'), { recursive: true });
  writeFileSync(join(s.cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['WebFetch'], allow: ['Bash(git status:*)'] } }));
  assert.equal(toolLevel(s.cfg.profiles.a, 'WebFetch(domain:example.com)'), 'refuse');
  assert.equal(toolLevel(s.cfg.profiles.a, 'Bash(git status:*)'), 'approve');
});

test('at every run: who asked and the grants are checked again against the table as it is now', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-jobtools-run-'));
  writeFileSync(join(cwd, JOBS_FILE), [
    'jobs:',
    `  t: {every: 1d, chat: "${GROUP}", turn: "Tidy.", tools: ["${RM}"], session: new, by: agent, asked_in: "${GROUP}", asked_by: ["telegram:10"]}`,
    `  s: {every: 1d, chat: "${GROUP}", send: "hi", by: agent, asked_in: "${GROUP}", asked_by: ["telegram:20"]}`,
    `  own: {every: 1d, chat: "${GROUP}", turn: "Owner.", tools: ["${RM}"]}`,
    `  ownNew: {every: 1d, chat: "${GROUP}", turn: "Owner.", tools: ["${RM}"], session: new}`,
  ].join('\n'));
  const turns: JobTurn[] = [];
  const deliver: Deliver = async (_k, _c, _t, _a, _s, turn) => { if (turn) turns.push(turn); };
  // An agent's job never grants, even when an owner asked for it: it waits for the owner's own edit.
  await assert.rejects(runJob(table(cwd), 'a', 't', deliver), /job t waits for the owner's yes to its tools Bash\(rm -rf \/tmp\/\*\)/);
  // A 0.4.35 file: an owner's job with tools and no session: new still loads, and its run says so.
  assert.match(await runJob(table(cwd), 'a', 'own', deliver), /tools need session: new; running without grants$/);
  assert.doesNotMatch(await runJob(table(cwd), 'a', 'ownNew', deliver), /running without grants/);
  // In the chat's own session an owner's job runs with no grants (and says so); in a session of its own it has them.
  assert.deepEqual(turns, [
    { grants: [], byAgent: false, timeoutSeconds: 600 },
    { grants: [RM], session: 'new', byAgent: false, timeoutSeconds: 600 },
  ]);
  // Neither an owner nor listed: what it asked for stops.
  await assert.rejects(runJob(table(cwd, { owners: ['11'] }), 'a', 't', deliver), /job t does not run: telegram:10, who asked for it, may no longer ask for jobs there/);
  await assert.rejects(runJob(table(cwd, { askFrom: [] }), 'a', 's', deliver), /telegram:20, who asked for it, may no longer ask/);
  // The profile refuses a tool now: the owner's job stops too.
  await assert.rejects(runJob(table(cwd, { permissions: { default: 'ask', refuse: ['Bash(rm *)'] } }), 'a', 'own', deliver), /does not run: the profile refuses/);
  assert.ok(mayAsk(table(cwd), 'a', GROUP, 'telegram:20'));
  assert.ok(!mayAsk(table(cwd), 'a', GROUP, 'telegram:30'));
  assert.ok(mayAsk(table(cwd), 'a', DM, 'telegram:1'), 'a DM\'s person');
});

test('a job turn: the owner\'s token only; in the chat\'s session grants are not honoured and the chat is asked', async (t) => {
  const s = await rig(t);
  const job = { grants: [RM] };
  assert.equal((await s.call('/turn', sessionToken(s.token, DM), { key: DM, text: 'PERM do it', job })).status, 403);
  // The chat's session may hold text nobody vouched for: even with grants, the profile's ask goes to the chat.
  const r = await s.call('/turn', s.token, { key: DM, text: 'PERM do it', source: 'job tidy', job });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await until(() => s.sent.some(([, l]) => /rm -rf \/tmp\/x/.test(l) && /yes|no/i.test(l)));
  assert.ok(!s.sent.some(([, l]) => l === 'tool allowed: rm -rf /tmp/x'), 'no grant approved it');
});

test('who may ask: a turn whose prompt is still pending, or with a background task open, is refused (a loop cannot ride an owner\'s turn)', async (t) => {
  const s = await rig(t);
  const add = { action: 'add', name: 'x', job: { every: '1d', send: 'hi', chat: GROUP } };
  const pending = await s.agent(GROUP, { ...turnOf(GROUP, ['10']), pending: true } as TurnOrigin, add);
  assert.equal(pending.status, 403);
  assert.match(pending.body.error, /idle session/);
  s.openTasks.n = 2;
  const open = await s.agent(GROUP, turnOf(GROUP, ['10']), add);
  assert.equal(open.status, 403);
  assert.match(open.body.error, /2 background task\(s\)/);
  // A CLI that has background commands it does not count (agy): fail closed.
  s.openTasks.n = undefined;
  const unknown = await s.agent(GROUP, turnOf(GROUP, ['10']), add);
  assert.equal(unknown.status, 403);
  assert.match(unknown.body.error, /does not count its background commands \(agy\)/);
  s.openTasks.n = 0;
  assert.equal((await s.agent(GROUP, turnOf(GROUP, ['10']), add)).status, 200);
});

test('tools: with no session: new is refused on add and edit, the owner\'s and the agent\'s, naming --session new', async (t) => {
  const s = await rig(t);
  const job = { every: '1d', turn: 'Tidy.', chat: GROUP, tools: [RM] };
  const own = await s.owner({ action: 'add', name: 'o', job });
  assert.equal(own.status, 400);
  assert.match(own.body.error, /--session new/);
  const ag = await s.agent(GROUP, turnOf(GROUP, ['10']), { action: 'add', name: 'a', job });
  assert.equal(ag.status, 400);
  assert.match(ag.body.error, /--session new/);
  assert.equal((await s.owner({ action: 'add', name: 'o', job: { ...job, session: 'new' } })).status, 200);
  const back = await s.owner({ action: 'edit', name: 'o', job: { session: 'chat' } });
  assert.equal(back.status, 400);
  assert.match(back.body.error, /--session new/);
  // A turn: job keeps the caps POST /turn has.
  const long = await s.owner({ action: 'add', name: 'l', job: { every: '1d', turn: 'x', chat: GROUP, timeout_seconds: 172_800 } });
  assert.equal(long.status, 400);
  assert.match(long.body.error, /at most 86400 for a turn: job/);
});

test('M3: an agent\'s approve-level rule that a sample request misjudges is never a grant', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-jobtools-m3-'));
  const cfg = table(cwd, { permissions: { default: 'approve', ask: ['Bash(*--force*)'] } });
  assert.equal(toolLevel(cfg.profiles.a, 'Bash(git commit:*)'), 'approve', 'judged by one sample request');
  const j = { every: '1d', turn: 'go', chat: GROUP, tools: ['Bash(git commit:*)'], session: 'new', by: 'agent', asked_in: GROUP, asked_by: ['telegram:10'], timeout_seconds: 600, enabled: true } as unknown as Job;
  assert.deepEqual(jobGrants(cfg, 'a', j), { grants: [], waiting: [] });
});

test('session: new runs beside the chat\'s own session, with its grants and nobody to ask, and posts its answer', async (t) => {
  const s = await rig(t);
  await s.orch.handle({ platform: 'telegram', chat: '1', sender: '1', text: 'warm up', isGroup: false, mentioned: false, media: [] });
  const before = s.orch.map.getActive(DM)?.id;
  let n = 0;
  // A job name each: one run of a job at a time (the test below).
  const turn = (text: string, job: Record<string, unknown>) => s.call('/turn', s.token, { key: DM, text, source: `job tidy${++n}`, job: { session: 'new', ...job } });
  await turn('PERM do it', { grants: [RM] });
  await until(() => s.sent.some(([, l]) => l === 'tool allowed: rm -rf /tmp/x'));
  assert.equal(s.orch.map.getActive(DM)?.id, before, 'the chat\'s session is as it was');
  // Its environment names no routed chat: the API takes nothing from it in the chat's name.
  await turn('SESSIONKEY', {});
  await until(() => s.sent.some(([, l]) => l === `key=job:${DM}`));
  // An answer whose last line is [SILENT] posts nothing.
  const log: string[] = [];
  (s.orch as unknown as { log: (l: string) => void }).log = (l) => log.push(l);
  await turn('WHYSILENT', {});
  await until(() => log.some((l) => l === `silent key=${DM} job tidy3 (26 chars before it not posted)`));
  assert.ok(!s.sent.some(([, l]) => l.includes('No change since')));
  // An ask no grant covers is refused, and said once.
  await turn('PERM do it', {});
  await until(() => s.sent.some(([, l]) => l === 'tool denyed'));
  assert.ok(s.sent.some(([, l]) => l === 'Scheduled job tidy4: Bash was refused (not in its tools, and nobody to ask in its own session).'));
  // Past its time it is stopped, and the chat hears why.
  await turn('SLOW', { timeout_seconds: 0.2 });
  await until(() => s.sent.some(([, l]) => /^Scheduled job tidy5 did not finish: stopped after 0 s$/.test(l)));
});

test('session: new stops with the daemon and says so; one run of a job at a time', async (t) => {
  const s = await rig(t);
  const turn = () => s.call('/turn', s.token, { key: DM, text: 'SLOW', source: 'job tidy', job: { session: 'new' } });
  await turn();
  await turn();
  await new Promise((r) => setTimeout(r, 300));
  await s.orch.beforeStop();
  await until(() => s.sent.some(([, l]) => l === 'Scheduled job tidy did not finish: Angelia restarted'));
  assert.equal(s.sent.filter(([, l]) => l.startsWith('Scheduled job tidy')).length, 1, 'the second fire was skipped while the first ran');
});

test('session: new gets the plugin brain patches a chat\'s session gets', async (t) => {
  const plugins = {
    platformLaunchGuard: () => undefined,
    customizeBrain: async () => [{ env: { CANARY_CUSTOM: 'yes' } }],
    runBeforeLaunch: async () => [{ env: { CANARY_LAUNCH: 'yes' } }],
    stopChecksForProfile: () => [],
    dispatchStreamRow: () => {},
    dispatchBrainEvent: () => {},
    dispatchChatEvent: () => {},
    onNotify: async () => false,
    resolvePlatform: () => undefined,
  } as unknown as PluginRegistry;
  const s = await rig(t, { plugins });
  await s.call('/turn', s.token, { key: DM, text: 'ENVDUMP', source: 'job tidy', job: { session: 'new' } });
  await until(() => s.sent.some(([, l]) => l.startsWith('env: ')));
  const env = s.sent.find(([, l]) => l.startsWith('env: '))![1];
  assert.match(env, /CANARY_CUSTOM=yes/);
  assert.match(env, /CANARY_LAUNCH=yes/);
});

test('an agent\'s own job turn (by_agent) is recorded with its job origin, and still may not change jobs', async (t) => {
  const s = await rig(t);
  const r = await s.call('/turn', s.token, { key: DM, text: 'SLOW tick', source: 'job tick', job: { by_agent: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await until(() => !!s.orch.turnOrigin(DM)?.running);
  const o = s.orch.turnOrigin(DM)!;
  assert.deepEqual(o.items.map((x) => [x.kind, x.sender]), [['job', 'tick']]);
  const edit = await s.agent(DM, undefined, { action: 'add', name: 'x', job: { every: '1d', send: 'hi', chat: DM } });
  assert.equal(edit.status, 403);
  assert.match(edit.body.error, /not a person's in this chat \(job\)/);
});

test('a new session\'s brief does not stop the person who asks in its first turn; the brief itself asks for nothing', async (t) => {
  const s = await rig(t);
  const add = (name: string) => ({ action: 'add', name, job: { every: '1d', send: 'hi', chat: GROUP } });
  const say = (sender: string, text: string) => s.orch.handle({ platform: 'telegram', chat: '-100', sender, senderName: sender, text, isGroup: true, mentioned: true, media: [] });
  const started = async () => { await until(() => { const o = s.orch.turnOrigin(GROUP); return o.running && o.items.some((x) => x.brief) && !o.pending; }); return s.orch.turnOrigin(GROUP) as Extract<TurnOrigin, { running: true }>; };
  // The real trigger: the chat's session was idle past the limit, so its next message starts a new one.
  s.cfg.defaults.idle_new_hours = 12;
  const { map } = s.orch as unknown as { map: { getActive(k: string): { last_used_at: string } | undefined; write(): void } };
  const idle = () => { map.getActive(GROUP)!.last_used_at = new Date(Date.now() - 13 * 3_600_000).toISOString(); map.write(); };
  // The chat's last messages hold one of someone who may not ask (30): as in any later turn, that is no request.
  await say('30', 'hello');
  // The person asking is still checked.
  idle();
  const other = say('30', 'SLOW remind me');
  await started();
  const no = await s.agent(GROUP, undefined, add('y'));
  assert.equal(no.status, 403);
  assert.match(no.body.error, /telegram:30 may not ask for jobs here/);
  await other;
  idle();
  const turn = say('10', 'SLOW remind me');
  const o = await started();
  assert.deepEqual(o.items.map((x) => [x.kind, x.brief]), [['member', undefined], ['turn', true]]);
  assert.match(grantRefusal(o, { owners: true, openTasks: 0 }) ?? '', /not every message in this turn is from an owner/, 'an owner grant is still refused');
  const ok = await s.agent(GROUP, undefined, add('x'));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(s.jobs().x.asked_by, ['telegram:10']);
  await turn;
  // A brief beside a job's turn, or alone, is no person's message.
  const item = (kind: OriginItem['kind'], brief?: true): OriginItem => ({ kind, sender: 'x', chat: GROUP, at: '', ...(brief ? { brief } : {}) });
  const run = (...items: OriginItem[]): TurnOrigin => ({ ...turnOf(GROUP, []), items } as TurnOrigin);
  assert.match(String(personTurn(run(item('job'), item('turn', true)), GROUP, () => 0)), /not a person's in this chat \(job\)/);
  assert.equal(personTurn(run(item('turn', true)), GROUP, () => 0), 'this turn holds no message');
});

/** A person's turn in GROUP that runs while `f` does; gives the turn, and its items beside the person's. */
async function during(s: Awaited<ReturnType<typeof rig>>, f: () => Promise<void>) {
  const turn = s.orch.handle({ platform: 'telegram', chat: '-100', sender: '10', senderName: '10', text: 'SLOW please', isGroup: true, mentioned: true, media: [] });
  await until(() => { const o = s.orch.turnOrigin(GROUP); return o.running && !o.pending; });
  const o = s.orch.turnOrigin(GROUP) as Extract<TurnOrigin, { running: true }>;
  await f();
  await turn;
  return { o, rest: o.items.slice(1).map((x) => [x.kind, x.own_lines]) };
}
const change = async (s: Awaited<ReturnType<typeof rig>>, body: Record<string, unknown>, status: number) => { const r = await s.agent(GROUP, undefined, body); assert.equal(r.status, status, JSON.stringify(r.body)); };
const addHi = (name: string) => ({ action: 'add', name, job: { every: '1d', send: 'hi', chat: GROUP } });

test('"Job x added" does not stop the next request; a script\'s line beside it does', async (t) => {
  const s = await rig(t);
  await during(s, () => change(s, addHi('x'), 200));
  const second = await during(s, () => change(s, addHi('y'), 200));
  assert.deepEqual(second.rest, [['turn', true]]);
  assert.match(grantRefusal(second.o, { owners: true, openTasks: 0 }) ?? '', /not every message in this turn is from an owner/, 'an owner grant is still refused');
  assert.equal((await s.call('/send', s.token, { key: GROUP, text: 'from a script', source: 'job digest' })).status, 200);
  assert.deepEqual((await during(s, () => change(s, addHi('z'), 403))).rest, [['job', undefined], ['turn', true]]);
});

test('the receipt of the owner\'s own change, and of the agent\'s edit of the owner\'s job, still stop the next request', async (t) => {
  const s = await rig(t);
  assert.equal((await s.owner(addHi('x'))).status, 200);
  assert.deepEqual((await during(s, () => change(s, addHi('z'), 403))).rest, [['turn', undefined]]);
  // This receipt quotes the owner's text.
  await during(s, () => change(s, { action: 'edit', name: 'x', job: { send: 'new' } }, 200));
  assert.deepEqual((await during(s, () => change(s, addHi('z'), 403))).rest, [['turn', undefined]]);
});

test('a file valid in 0.4.35 still reads: a run: job past 86400 s, an owner\'s turn with 51 tools and no session: new', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-jobtools-old-'));
  const many = Array.from({ length: 51 }, (_, k) => `"Bash(echo ${k}:*)"`).join(', ');
  writeFileSync(join(cwd, JOBS_FILE), [
    'jobs:',
    `  long: {every: 1d, chat: "${GROUP}", run: "sleep 1", timeout_seconds: 172800}`,
    `  own: {every: 1d, chat: "${GROUP}", turn: "Owner.", tools: ["${RM}"]}`,
    `  many: {every: 1d, chat: "${GROUP}", turn: "Many.", tools: [${many}], session: new}`,
  ].join('\n'));
  const cfg = table(cwd);
  cfg.profiles.a.shell = true;
  const { jobs } = readJobs(cfg, 'a');
  assert.equal(jobs.long.timeout_seconds, 172_800);
  assert.equal(jobs.many.tools!.length, 51);
  // Only the turn: job past a cap stops, at its run; the list names the job that runs without grants.
  await assert.rejects(runJob(cfg, 'a', 'many', async () => {}), /job many does not run: tools: at most 50/);
  const at = { stateDir: mkdtempSync(join(tmpdir(), 'angelia-jobtools-st-')), home: cwd } as unknown as Parameters<typeof jobsState>[3];
  const lines = jobsState(cfg, 'routing.yaml', ['a'], at, { text: () => '', installed: () => new Map(), put() {}, remove() {} } as unknown as Parameters<typeof jobsState>[4]).lines;
  assert.ok(lines.some((l) => l.startsWith('  own ') && l.endsWith('(tools need session: new; running without grants)')), lines.join('\n'));
});

test('M1: a job edit reads 0 open tasks from codex, pi and grok (no background work), agy stays unknown; the grant stays strict', () => {
  const profile = table(mkdtempSync(join(tmpdir(), 'angelia-jobtools-b-'))).profiles.a;
  const session = { id: 'unused', started: false };
  const live = <T extends object>(b: T): T => { Object.defineProperty(b, 'alive', { get: () => true }); return b; };
  for (const B of [CodexBrain, PiBrain, GrokBrain]) {
    const b = live(new B(profile, session));
    assert.equal(jobEditOpenTasks(b), 0, B.name);
    assert.equal(b.openTaskCount, undefined, `${B.name}: grantRefusal still reads it as unknown`);
  }
  assert.equal(jobEditOpenTasks(live(new AgyBrain(profile, session))), undefined, 'agy: fail closed');
  const claude = live(new ClaudeBrain(profile, session));
  assert.equal(jobEditOpenTasks(claude), claude.openTaskCount());
  assert.equal(jobEditOpenTasks(new CodexBrain(profile, session)), undefined, 'not running: unknown');
  const owners = { ...turnOf(GROUP, ['10'], 'owner') };
  assert.match(grantRefusal(owners, { owners: true, openTasks: undefined })!, /does not report its background tasks/);
});

test('M1: through the daemon, an agent on a codex, pi or grok profile changes its jobs; agy is refused', async (t) => {
  const s = await rig(t);
  const add = (name: string) => ({ action: 'add', name, job: { every: '1d', send: 'hi', chat: GROUP } });
  const orchBrains = (s.orch as unknown as { brains: Map<string, unknown> }).brains;
  const profile = s.cfg.profiles.a, session = { id: 'unused', started: false };
  // The rig's openTasks stands for the orchestrator's: wire the real one here.
  s.openTasks.n = 0;
  for (const [i, B] of ([CodexBrain, PiBrain, GrokBrain, AgyBrain] as const).entries()) {
    const b = new B(profile, session);
    Object.defineProperty(b, 'alive', { get: () => true });
    orchBrains.set(GROUP, b);
    s.openTasks.n = s.orch.openTasks(GROUP);
    const r = await s.agent(GROUP, turnOf(GROUP, ['10']), add(`j${i}`));
    if (B === AgyBrain) { assert.equal(r.status, 403, B.name); assert.match(r.body.error, /agy/); }
    else assert.equal(r.status, 200, `${B.name}: ${JSON.stringify(r.body)}`);
  }
  orchBrains.delete(GROUP);
});

test('L1: the owner can always disable or remove a legacy job that breaks the new caps', async (t) => {
  const s = await rig(t);
  writeFileSync(join(s.cwd, JOBS_FILE), [
    'jobs:',
    `  own: {every: 1d, chat: "${GROUP}", turn: "Owner.", tools: ["${RM}"]}`,
    `  long: {every: 1d, chat: "${GROUP}", turn: "Long.", timeout_seconds: 172800}`,
    `  own2: {every: 1d, chat: "${GROUP}", turn: "Owner.", tools: ["${RM}"]}`,
    `  long2: {every: 1d, chat: "${GROUP}", turn: "Long.", timeout_seconds: 172800}`,
  ].join('\n'));
  for (const name of ['own', 'long']) {
    const r = await s.owner({ action: 'edit', name, job: { enabled: false } });
    assert.equal(r.status, 200, `${name}: ${JSON.stringify(r.body)}`);
    assert.equal(s.jobs()[name].enabled, false);
    // Turning it on again checks the caps.
    assert.notEqual((await s.owner({ action: 'edit', name, job: { enabled: true } })).status, 200, name);
  }
  for (const name of ['own2', 'long2']) assert.equal((await s.owner({ action: 'rm', name })).status, 200, name);
});

test('L2: a 0.4.35 agent job with ask-level tools lists as waiting for owner, not installed', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-jobtools-l2-'));
  writeFileSync(join(cwd, JOBS_FILE), [
    'jobs:',
    `  tidy: {every: 1d, chat: "${GROUP}", turn: "Tidy.", tools: ["${RM}"], session: new, by: agent, asked_in: "${GROUP}", asked_by: ["telegram:10"]}`,
  ].join('\n'));
  const cfg = table(cwd);
  const label = 'x';
  const at = { stateDir: mkdtempSync(join(tmpdir(), 'angelia-jobtools-st-')), home: cwd } as unknown as Parameters<typeof jobsState>[3];
  const { lines, drift } = jobsState(cfg, 'routing.yaml', ['a'], at, { text: () => label, installed: () => new Map([[label, label]]), put() {}, remove() {} } as unknown as Parameters<typeof jobsState>[4]);
  const row = lines.find((l) => l.startsWith('  tidy '));
  assert.ok(row && row.includes('waiting for owner') && !row.includes(' installed ') && row.includes('--enable'), lines.join('\n'));
  assert.ok(drift > 0);
});

test('two job adds in one owner\'s turn: the end of a foreground shell call (a task to Claude Code) is not an input, so the second is taken', async (t) => {
  const go = join(mkdtempSync(join(tmpdir(), 'angelia-fg-')), 'go');
  const s = await rig(t, { env: { ...process.env, FAKE_CLAUDE_QUIET_GO: go } });
  const add = (name: string) => ({ action: 'add', name, job: { at: '2099-03-14 10:00', send: 'hi', chat: GROUP } });
  const open = () => (s.orch as unknown as { brains: Map<string, { openTools?: Set<string> }> }).brains.get(GROUP)?.openTools?.size ?? 0;
  void s.orch.handle({ platform: 'telegram', chat: '-100', sender: '10', senderName: '10', text: 'FGSHELL add two jobs', isGroup: true, mentioned: true, media: [] });
  // The first `angelia jobs add` runs in the foreground call, and is taken.
  await until(() => open() === 1);
  s.openTasks.n = s.orch.openTasks(GROUP);
  const one = await s.agent(GROUP, undefined, add('shimi-1403'));
  assert.equal(one.status, 200, JSON.stringify(one.body));
  // The call ends: Claude Code says its task ended (task_notification), then gives the result.
  writeFileSync(go, '');
  await until(() => open() === 0);
  s.openTasks.n = s.orch.openTasks(GROUP);
  assert.equal(s.openTasks.n, 0, 'a foreground call is not an open background task');
  const two = await s.agent(GROUP, undefined, add('shimi-1804'));
  assert.equal(two.status, 200, JSON.stringify(two.body));
  const o = s.orch.turnOrigin(GROUP);
  assert.deepEqual(o.running && o.items.map((x) => [x.kind, x.sender]), [['member', '10']]);
});

test('task ends: only a foreground call\'s is left out; a background task\'s, one moved to the background, or one not known still join the turn', () => {
  const b = new ClaudeBrain(table('/tmp').profiles.a, { id: 'unused', started: false });
  const ended: string[] = [];
  b.on('task-ended', (id: string) => ended.push(id));
  const line = (l: Record<string, unknown>) => (b as unknown as { noteTasks(l: Record<string, unknown>): void }).noteTasks({ type: 'system', ...l });
  line({ subtype: 'task_started', task_id: 'f', tool_use_id: 'tf', is_backgrounded: false });
  line({ subtype: 'task_notification', task_id: 'f', tool_use_id: 'tf' });
  line({ subtype: 'task_started', task_id: 'b', tool_use_id: 'tb', is_backgrounded: true });
  assert.equal(b.openTaskCount(), 1);
  line({ subtype: 'task_notification', task_id: 'b', tool_use_id: 'tb' });
  line({ subtype: 'task_started', task_id: 'm', tool_use_id: 'tm', is_backgrounded: false });
  line({ subtype: 'task_updated', task_id: 'm', patch: { is_backgrounded: true } });
  assert.equal(b.openTaskCount(), 1, 'moved to the background: open');
  line({ subtype: 'task_notification', task_id: 'm', tool_use_id: 'tm' });
  line({ subtype: 'task_notification', task_id: 'u', tool_use_id: 'tu' });
  assert.deepEqual(ended, ['tb', 'tm', 'tu']);
  assert.equal(b.openTaskCount(), 0);
});

test('session: new in a Hebrew chat: the reason Angelia gives is Hebrew too, and English in the log', async (t) => {
  const s = await rig(t);
  const o = s.orch as unknown as { log: (l: string) => void; cfg: { defaults: { language?: string } } };
  const log: string[] = [];
  o.log = (l) => log.push(l);
  o.cfg.defaults.language = 'he';
  await s.call('/turn', s.token, { key: DM, text: 'SLOW', source: 'job tidy', job: { session: 'new' } });
  await new Promise((r) => setTimeout(r, 300));
  await s.orch.beforeStop();
  await until(() => s.sent.some(([, l]) => l === 'הפעלה מתוזמנת (job tidy) לא הסתיימה: Angelia הופעלה מחדש'));
  assert.ok(log.includes(`job session failed key=${DM} job tidy: Angelia restarted`), log.join('\n'));
});
