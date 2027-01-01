import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { stringify } from 'yaml';
import { sessionToken, loadOrMintToken } from '../src/daemon/api/server.js';
import { Config } from '../src/instance/config/schema.js';
import { installTimers, jobsState, showJob } from '../src/jobs/jobs-cli.js';
import { jobHash, jobLabel, jobPin, jobWhat, readJobs, runJob, JOBS_FILE, type Job } from '../src/jobs/jobs.js';
import { fakeTimers } from './jobs-rig.js';
import { DM, GROUP, here, OWNER_CHAT, rig, turnOf } from './jobs-tools-rig.js';

/** `chat_token: true` on a run: job: its command gets its chat's own token, and only the owner says so. */

const run = promisify(execFile);
const RUN = 'sh scripts/card.sh';
const DUMP = 'node -e "console.log(JSON.stringify(process.env))"';
const TWO = ['ANGELIA_API_TOKEN', 'ANGELIA_SESSION_KEY'];

/** One unsandboxed profile p with one chat, and its job file. */
function single(jobs: Record<string, unknown>, profile: Record<string, unknown> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-jobct-'));
  mkdirSync(join(cwd, 'scripts'));
  writeFileSync(join(cwd, 'scripts', 'card.sh'), 'echo card\n');
  const write = (j: Record<string, unknown>) => writeFileSync(join(cwd, JOBS_FILE), stringify({ jobs: j }));
  write(jobs);
  const cfg = Config.parse({ profiles: { p: { cwd, shell: true, ...profile } }, routes: [{ platform: 'telegram', chat: 1, profile: 'p' }] });
  return { cwd, cfg, write, job: (n: string): Job => readJobs(cfg, 'p').jobs[n] };
}

/** What a job's command finds in its environment. */
async function envOf(cfg: Config, name: string): Promise<Record<string, string>> {
  let out = '';
  await runJob(cfg, 'p', name, async (_k, _c, text) => { out = text; }, { env: { PATH: process.env.PATH, ANGELIA_API_TOKEN: 'owner-token', ANGELIA_SESSION_KEY: 'telegram:other', ANGELIA_TURN_SECRET: 's' }, chatToken: (k) => `token-for-${k}` });
  return JSON.parse(out) as Record<string, string>;
}

/** The daemon with a profile that has a shell and runs every command unasked, so its agent may write a run: job. */
async function daemon(t: { after(fn: () => unknown): void }) {
  const r = await rig(t, { permissions: 'approve', profile: { shell: true, permission_mode: 'bypassPermissions' } });
  mkdirSync(join(r.cwd, 'scripts'));
  writeFileSync(join(r.cwd, 'scripts', 'card.sh'), 'echo card\n');
  return {
    ...r,
    asAgent: (body: Record<string, unknown>) => r.agent(DM, turnOf(DM, ['1']), body),
    text: () => readFileSync(join(r.cwd, JOBS_FILE), 'utf8'),
    timer: (n: string) => r.timers.get(jobLabel('a', n)),
  };
}

test('chat_token: the command gets the two variables of its own chat, and nothing else changes; without it neither', async () => {
  const s = single({ on: { every: '1d', run: DUMP, chat_token: true }, off: { every: '1d', run: DUMP }, no: { every: '1d', run: DUMP, chat_token: false } });
  const on = await envOf(s.cfg, 'on'), off = await envOf(s.cfg, 'off');
  assert.equal(on.ANGELIA_API_TOKEN, 'token-for-telegram:1');
  assert.equal(on.ANGELIA_SESSION_KEY, 'telegram:1');
  for (const k of TWO) { assert.ok(!(k in off), k); delete on[k]; }
  assert.deepEqual(on, off, 'only the two');
  assert.deepEqual(await envOf(s.cfg, 'no'), off, 'false is off');
});

test('chat_token: goes with run: only, and is true or false', () => {
  for (const j of [{ turn: 'hi' }, { send: 'hi' }]) assert.throws(() => single({ a: { every: '1d', ...j, chat_token: true } }).job('a'), /chat_token goes with a run: job only/);
  assert.throws(() => single({ a: { every: '1d', run: RUN, chat_token: 'yes' } }).job('a'), /chat_token/);
});

test('chat_token: in the pin when it is on, so turning it on needs an install; a job without it keeps its old hash', async () => {
  const s = single({ a: { every: '1d', run: RUN } });
  // The hash 0.4.56 gave this job: an update must not make its timer "changed since it was installed".
  assert.equal(jobHash(s.job('a')), '5461ac8a70b0d450');
  const before = jobPin(s.job('a'), s.cfg.profiles.p), deliver = async () => {};
  s.write({ a: { every: '1d', run: RUN, chat_token: false } });
  assert.equal(jobPin(s.job('a'), s.cfg.profiles.p), before, 'off and not written are the same job');
  s.write({ a: { every: '1d', run: RUN, chat_token: true } });
  await assert.rejects(runJob(s.cfg, 'p', 'a', deliver, { hash: before }), /changed since it was installed/);
  const pin = jobPin(s.job('a'), s.cfg.profiles.p);
  assert.match(await runJob(s.cfg, 'p', 'a', deliver, { hash: pin }), /^ran/);
  // The definition's hash alone (timers from before scripts were pinned) does not cover the script.
  await assert.rejects(runJob(s.cfg, 'p', 'a', deliver, { hash: jobHash(s.job('a')) }), /changed since it was installed/);
  // Turned off again by hand: the timer with the token's pin does not run it either.
  s.write({ a: { every: '1d', run: RUN } });
  await assert.rejects(runJob(s.cfg, 'p', 'a', deliver, { hash: pin }), /changed since it was installed/);
});

test('chat_token: written by hand, the list says out of date, and the install that takes it names it', () => {
  const s = single({ a: { every: '1d', run: RUN } });
  const at = { stateDir: mkdtempSync(join(tmpdir(), 'angelia-jobct-st-')), home: s.cwd }, timers = fakeTimers(new Map());
  installTimers(s.cfg, '/t', ['p'], at, timers);
  s.write({ a: { every: '1d', run: RUN, chat_token: true } });
  const list = jobsState(s.cfg, '/t', ['p'], at, timers);
  assert.equal(list.drift, 1);
  assert.match(list.lines.join('\n'), /out of date .*\(with the chat's token\)/);
  assert.match(installTimers(s.cfg, '/t', ['p'], at, timers).join('\n'), /installed .*run sh scripts\/card\.sh \(with the chat's token\)/);
  assert.match(showJob(s.cfg, 'p', 'a'), /^chat_token: true \(the command gets the token of telegram:1 and acts as its agent\)$/m);
  s.write({ a: { every: '1d', run: RUN } });
  assert.doesNotMatch(showJob(s.cfg, 'p', 'a') + jobWhat(s.job('a')), /token/);
});

test('chat_token: a job marked by: agent that has it in the file does not run', async () => {
  const agent = { permission_mode: 'bypassPermissions', jobs: { agent_edit: true } };
  const s = single({ a: { every: '1d', run: RUN, by: 'agent', chat_token: true }, b: { every: '1d', run: RUN, by: 'agent' } }, agent);
  let said = 0;
  const deliver = async () => { said++; };
  await assert.rejects(runJob(s.cfg, 'p', 'a', deliver), /chat_token is the owner's to set/);
  await assert.rejects(runJob(s.cfg, 'p', 'a', deliver, { hash: jobPin(s.job('a'), s.cfg.profiles.p) }), /chat_token is the owner's to set/);
  assert.equal(said, 0);
  assert.match(await runJob(s.cfg, 'p', 'b', deliver), /^ran, sent/, 'its other jobs run as before');
});

test('chat_token: an agent cannot set it, on a new job or its own', async (t) => {
  const d = await daemon(t);
  const add = (job: Record<string, unknown>) => d.asAgent({ action: 'add', name: 'x', job: { every: '1d', run: RUN, chat: DM, ...job } });
  for (const v of [true, false]) {
    const r = await add({ chat_token: v });
    assert.equal(r.status, 403, String(v));
    assert.match(r.body.error, /chat_token is the owner's to set/);
  }
  assert.equal(d.timers.size, 0);
  assert.deepEqual(d.sent, []);
  assert.equal((await add({})).status, 200, 'the same job without it is taken');
  const before = d.text();
  for (const v of [true, false]) assert.equal((await d.asAgent({ action: 'edit', name: 'x', job: { chat_token: v } })).status, 403, String(v));
  assert.equal(d.text(), before);
});

test('chat_token: an agent cannot edit, turn off, remove or take over a job that has it, in any chat of the profile', async (t) => {
  const d = await daemon(t);
  assert.equal((await d.owner({ action: 'add', name: 'x', job: { every: '1d', run: RUN, chat: DM, chat_token: true } })).status, 200);
  const before = d.text(), timer = d.timer('x');
  d.sent.length = 0;
  const tries: Record<string, unknown>[] = [
    { action: 'edit', name: 'x', job: { every: '2d' } },
    { action: 'edit', name: 'x', job: { run: 'sh scripts/card.sh other' } },
    { action: 'edit', name: 'x', job: { chat: GROUP } },
    { action: 'edit', name: 'x', job: { send: 'hi' } },
    { action: 'edit', name: 'x', job: { chat_token: false } },
    { action: 'edit', name: 'x', job: { enabled: false } },
    { action: 'rm', name: 'x' },
  ];
  for (const b of tries) {
    for (const r of [await d.asAgent(b), await d.agent(GROUP, turnOf(GROUP, ['10']), b)]) {
      assert.equal(r.status, 403, JSON.stringify(b));
      assert.match(r.body.error, /chat_token/);
    }
  }
  // The name is taken, so an add does not replace it.
  assert.equal((await d.asAgent({ action: 'add', name: 'x', job: { every: '1d', run: RUN, chat: DM } })).status, 409);
  assert.equal(d.text(), before);
  assert.equal(d.timer('x'), timer);
  assert.deepEqual(d.sent, []);
});

test('chat_token: a file written by hand gets the agent nothing: no edit, no timer for a renamed or changed job', async (t) => {
  const d = await daemon(t);
  const write = (jobs: Record<string, unknown>) => writeFileSync(join(d.cwd, JOBS_FILE), stringify({ jobs }));
  const mine = { every: '1d', run: RUN, chat: DM, by: 'agent', asked_in: DM, asked_by: ['telegram:1'] };
  assert.equal((await d.asAgent({ action: 'add', name: 'x', job: { every: '1d', run: RUN, chat: DM } })).status, 200);
  const timer = d.timer('x')!;
  const atTimer = (name: string) => runJob(d.cfg, 'a', name, async () => {}, { hash: timer.slice('pin='.length), chatToken: (k) => k });
  await atTimer('x');
  // With the mark, without the mark, and under another name: the timer that is there runs none of them.
  for (const [name, j] of [['x', { ...mine, chat_token: true }], ['x', { every: '1d', run: RUN, chat: DM, chat_token: true }], ['y', { every: '1d', run: RUN, chat: DM, chat_token: true }]] as const) {
    write({ [name]: j });
    await assert.rejects(atTimer(name), /changed since it was installed/);
    assert.equal((await d.asAgent({ action: 'edit', name, job: { every: '2d' } })).status, 403, 'and the daemon installs it for no agent');
  }
  // A change of another job installs that one only.
  write({ y: { every: '1d', run: RUN, chat: DM, chat_token: true }, z: mine });
  assert.equal((await d.asAgent({ action: 'edit', name: 'z', job: { every: '2d' } })).status, 200);
  assert.equal(d.timer('y'), undefined);
  // One node for two jobs (a YAML alias): the job reads as having it, so it is refused as well.
  writeFileSync(join(d.cwd, JOBS_FILE), `jobs:\n  y: &j {every: 1d, run: ${RUN}, chat: "${DM}", chat_token: true}\n  w: *j\n`);
  assert.equal((await d.asAgent({ action: 'edit', name: 'w', job: { every: '2d' } })).status, 403);
});

test('chat_token: the owner turns it on and off, and both lines say it; another kind of job drops it', async (t) => {
  const d = await daemon(t);
  const line = () => d.sent.filter(([c]) => `telegram:${c}` === OWNER_CHAT).at(-1)![1];
  const add = await d.owner({ action: 'add', name: 'x', job: { every: '1d', run: RUN, chat: DM } });
  assert.doesNotMatch(add.body.what + line(), /token/);
  const plain = d.timer('x');
  const on = await d.owner({ action: 'edit', name: 'x', job: { chat_token: true } });
  assert.equal(on.status, 200);
  assert.match(on.body.what, /\(with the chat's token\)/);
  assert.match(line(), /now .*, with the chat's token; was (?!.*token)/);
  assert.equal(d.jobs().x.chat_token, true);
  assert.notEqual(d.timer('x'), plain, 'installed with the new pin');
  // Another field's edit leaves it on.
  await d.owner({ action: 'edit', name: 'x', job: { every: '2d' } });
  assert.equal(d.jobs().x.chat_token, true);
  await d.owner({ action: 'edit', name: 'x', job: { every: '1d', chat_token: false } });
  assert.ok(!('chat_token' in d.jobs().x));
  assert.equal(d.timer('x'), plain);
  assert.match((await d.owner({ action: 'edit', name: 'x', job: { send: 'hi', chat_token: true } })).body.error, /chat_token goes with a run: job only/);
  await d.owner({ action: 'edit', name: 'x', job: { chat_token: true } });
  assert.equal((await d.owner({ action: 'edit', name: 'x', job: { send: 'hi' } })).status, 200);
  assert.ok(!('chat_token' in d.jobs().x));
});

test('chat_token: an owner\'s edit of a job marked as the agent\'s does not turn on what the file says', async (t) => {
  const d = await daemon(t);
  const planted = () => writeFileSync(join(d.cwd, JOBS_FILE), stringify({ jobs: { x: { every: '1d', run: RUN, chat: DM, by: 'agent', asked_in: DM, asked_by: ['telegram:1'], chat_token: true } } }));
  planted();
  assert.equal((await d.owner({ action: 'edit', name: 'x', job: { every: '2d' } })).status, 200);
  assert.ok(!('chat_token' in d.jobs().x) && !('by' in d.jobs().x));
  planted();
  await d.owner({ action: 'edit', name: 'x', job: { chat_token: true } });
  assert.equal(d.jobs().x.chat_token, true, 'asked for, it is on');
});

test('chat_token: angelia jobs from the owner\'s terminal: the flags, show, and a run that is given the chat\'s token, never the owner\'s', async (t) => {
  const d = await daemon(t);
  const table = join(d.inst, 'routing.yaml');
  writeFileSync(table, stringify({ telegram: {}, profiles: { a: { cwd: d.cwd, shell: true } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }] }));
  const out = join(d.inst, 'out.json');
  writeFileSync(join(d.cwd, 'scripts', 'dump.mjs'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: d.inst, ANGELIA_STATE_DIR: d.inst, ANGELIA_CONFIG: table };
  for (const k of TWO) delete env[k];
  const angelia = async (...args: string[]) => (await run(process.execPath, ['--import', 'tsx', join(here, '..', 'src', 'cli', 'cli.ts'), 'jobs', ...args], { env, timeout: 20_000 }).catch((e: { stdout: string; stderr: string }) => e)).stdout;
  assert.match(await angelia('add', 'x', '--profile', 'a', '--every', '1d', '--chat', DM, '--run', 'node scripts/dump.mjs', '--chat-token'), /\(with the chat's token\)/);
  assert.match(await angelia('show', 'a', 'x', '--config', table), /^chat_token: true/m);
  await angelia('run', 'a', 'x', '--config', table);
  const got = readFileSync(out, 'utf8'), seen = JSON.parse(got) as Record<string, string>, owners = loadOrMintToken(join(d.inst, 'api.token'));
  assert.equal(seen.ANGELIA_API_TOKEN, sessionToken(owners, DM));
  assert.equal(seen.ANGELIA_SESSION_KEY, DM);
  assert.ok(!got.includes(owners), 'the owner\'s token is nowhere in it');
  assert.doesNotMatch(await angelia('edit', 'x', '--profile', 'a', '--no-chat-token'), /with the chat's token/);
  assert.ok(!('chat_token' in d.jobs().x));
});
