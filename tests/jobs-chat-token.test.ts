import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { stringify } from 'yaml';
import { sessionToken, loadOrMintToken } from '../src/daemon/api/server.js';
import { Config } from '../src/instance/config/schema.js';
import { installTimers, jobsState, showJob } from '../src/jobs/jobs-cli.js';
import { jobHash, jobLabel, jobPin, jobWhat, readJobs, runJob, JOBS_FILE, type Job } from '../src/jobs/jobs.js';
import { jobEditor } from '../src/jobs/jobs-edit.js';
import { jobsView } from '../src/jobs/jobs-view.js';
import { launchdTimers, systemdTimers } from '../src/jobs/timers.js';
import { fakeTimers } from './jobs-rig.js';
import { DM, GROUP, here, OWNER_CHAT, rig, turnOf } from './jobs-tools-rig.js';

/** `chat_token: true` on a run: job: its command gets its chat's own token, and only the owner says so. */

const run = promisify(execFile);
const RUN = 'sh scripts/card.sh';
// Encoded: the token's own text is taken out of what a job prints.
const DUMP = 'node -e "console.log(Buffer.from(JSON.stringify(process.env)).toString(`base64`))"'.replaceAll('`', "'");
const CHAT = 'telegram:1';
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
  return JSON.parse(Buffer.from(out, 'base64').toString('utf8')) as Record<string, string>;
}

/** The daemon with a profile that has a shell and runs every command unasked, so its agent may write a run: job. */
async function daemon(t: { after(fn: () => unknown): void }) {
  const r = await rig(t, { commit: 'committed', permissions: 'approve', profile: { shell: true, permission_mode: 'bypassPermissions' } });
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
  const s = single({ on: { every: '1d', run: DUMP, chat: CHAT, chat_token: true }, off: { every: '1d', run: DUMP }, no: { every: '1d', run: DUMP, chat_token: false } });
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

test('chat_token: needs the chat written in the file, so the pin holds whose token it is', () => {
  assert.equal(single({ a: { every: '1d', run: RUN, chat_token: false } }).job('a').chat, undefined, 'off, it needs none');
  const s = single({ a: { every: '1d', run: RUN, chat: CHAT, chat_token: true } });
  assert.notEqual(jobHash(s.job('a')), jobHash({ ...s.job('a'), chat: 'telegram:2' }));
});

test('chat_token: in the pin when it is on, so turning it on needs an install; a job without it keeps its old hash', async () => {
  const s = single({ a: { every: '1d', run: RUN } });
  // Computed by the code of the v0.4.56 tag for this very job: an update must not make its timer "changed since it was installed".
  assert.equal(jobHash(s.job('a')), '5461ac8a70b0d450');
  const before = jobPin(s.job('a'), s.cfg.profiles.p), deliver = async () => {};
  s.write({ a: { every: '1d', run: RUN, chat_token: false } });
  assert.equal(jobPin(s.job('a'), s.cfg.profiles.p), before, 'off and not written are the same job');
  s.write({ a: { every: '1d', run: RUN, chat: CHAT, chat_token: true } });
  await assert.rejects(runJob(s.cfg, 'p', 'a', deliver, { hash: before }), /changed since it was installed: its definition in the file is another one, and once installed it runs with the token of telegram:1 \(chat_token: true\); if that change was yours, run angelia jobs install p/);
  const pin = jobPin(s.job('a'), s.cfg.profiles.p);
  assert.match(await runJob(s.cfg, 'p', 'a', deliver, { hash: pin }), /^ran/);
  // Another field changed by hand on a job that had the token: the line does not call the token new.
  s.write({ a: { every: '2d', run: RUN, chat: CHAT, chat_token: true } });
  await assert.rejects(runJob(s.cfg, 'p', 'a', deliver, { hash: pin }), (e: Error) => /its definition in the file is another one/.test(e.message) && !/now asks/.test(e.message));
  s.write({ a: { every: '1d', run: RUN, chat: CHAT, chat_token: true } });
  // Only its script changed: said so, with the token it would run with.
  writeFileSync(join(s.cwd, 'scripts', 'card.sh'), 'echo other\n');
  await assert.rejects(runJob(s.cfg, 'p', 'a', deliver, { hash: pin }), /changed since it was installed: its script changed, and once installed it runs with the token of telegram:1/);
  writeFileSync(join(s.cwd, 'scripts', 'card.sh'), 'echo card\n');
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
  s.write({ a: { every: '1d', run: RUN, chat: CHAT, chat_token: true } });
  const list = jobsState(s.cfg, '/t', ['p'], at, timers);
  assert.equal(list.drift, 1);
  assert.match(list.lines.join('\n'), /out of date .*\(with the chat's token\)/);
  const own = /^chat token: p\/a runs with the token of telegram:1 and acts as its agent \(chat_token: true\); its timer before was made from another definition; .*--no-chat-token$/;
  const lines = installTimers(s.cfg, '/t', ['p'], at, timers);
  assert.match(lines.join('\n'), /installed .*run sh scripts\/card\.sh \(with the chat's token\)/);
  assert.equal(lines.filter((l) => own.test(l)).length, 1, 'on a line of its own');
  assert.ok(!lines.some((l) => l.startsWith('warning')), 'its script is in the pin');
  // The script rewritten: a line of its own too, which says what changed.
  writeFileSync(join(s.cwd, 'scripts', 'card.sh'), 'echo other\n');
  const again = installTimers(s.cfg, '/t', ['p'], at, timers);
  assert.ok(again.some((l) => l.startsWith('installed ')) && !again.some((l) => own.test(l)), again.join('\n'));
  assert.equal(again.filter((l) => /^chat token: p\/a runs with the token of telegram:1 .*; its script changed since its timer before; if that change was not yours, read the script now$/.test(l)).length, 1, again.join('\n'));
  // Another field changed by hand, and no timer at all: neither is called a new token.
  s.write({ a: { every: '2d', run: RUN, chat: CHAT, chat_token: true } });
  const other = installTimers(s.cfg, '/t', ['p'], at, timers);
  assert.ok(other.some((l) => own.test(l)) && !/now gets/.test(other.join('\n')), other.join('\n'));
  const fresh = installTimers(s.cfg, '/t', ['p'], at, fakeTimers(new Map()));
  assert.ok(fresh.some((l) => /^chat token: .*; it had no timer before; /.test(l)), fresh.join('\n'));
  assert.match(showJob(s.cfg, 'p', 'a'), /^chat_token: true \(the command gets the token of telegram:1 and acts as its agent\)$/m);
  s.write({ a: { every: '1d', run: RUN } });
  assert.doesNotMatch(showJob(s.cfg, 'p', 'a') + jobWhat(s.job('a')), /token/);
});

test('chat_token: a job marked by: agent that has it in the file does not run', async () => {
  const agent = { permission_mode: 'bypassPermissions', jobs: { agent_edit: true } };
  const s = single({ a: { every: '1d', run: RUN, chat: CHAT, by: 'agent', chat_token: true }, b: { every: '1d', run: RUN, by: 'agent' } }, agent);
  let said = 0;
  const deliver = async () => { said++; };
  await assert.rejects(runJob(s.cfg, 'p', 'a', deliver), /the file has chat_token: true on a job marked by: agent; the owner takes the field out, or runs angelia jobs edit a --profile p --chat-token/);
  await assert.rejects(runJob(s.cfg, 'p', 'a', deliver, { hash: jobPin(s.job('a'), s.cfg.profiles.p) }), /marked by: agent/);
  assert.equal(said, 0);
  assert.match(await runJob(s.cfg, 'p', 'b', deliver), /^ran, sent/, 'its other jobs run as before');
});

test('chat_token: an agent cannot set it, on a new job or its own', async (t) => {
  const d = await daemon(t);
  const add = (job: Record<string, unknown>) => d.asAgent({ action: 'add', name: 'x', job: { every: '1d', run: RUN, chat: DM, ...job } });
  const r = await add({ chat_token: true });
  assert.equal(r.status, 403);
  assert.match(r.body.error, /chat_token is the owner's to set/);
  assert.equal(d.timers.size, 0);
  assert.deepEqual(d.sent, []);
  assert.equal((await add({})).status, 200, 'the same job without it is taken');
  const before = d.text();
  assert.equal((await d.asAgent({ action: 'edit', name: 'x', job: { chat_token: true } })).status, 403);
  assert.equal(d.text(), before);
  // false asks for the default, so it is no request for the token.
  assert.equal((await d.asAgent({ action: 'add', name: 'y', job: { every: '1d', run: RUN, chat: DM, chat_token: false } })).status, 200);
  assert.ok(!('chat_token' in d.jobs().y));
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
  const plain = { every: '1d', run: RUN, chat: DM };
  // With the mark, without the mark, and under another name: a timer installed for the very same job without
  // the field runs none of them, so the field alone is what stops it.
  for (const [name, j] of [['x', mine], ['x', plain], ['y', plain]] as const) {
    write({ [name]: j });
    const atTimer = (hash: string) => runJob(d.cfg, 'a', name, async () => {}, { hash, chatToken: (k) => k });
    const hash = jobPin(readJobs(d.cfg, 'a').jobs[name], d.cfg.profiles.a);
    assert.match(await atTimer(hash), /^ran/);
    write({ [name]: { ...j, chat_token: true } });
    await assert.rejects(atTimer(hash), /changed since it was installed/);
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
  assert.equal((await d.owner({ action: 'edit', name: 'x', job: { every: '2d' } })).status, 409);
  assert.deepEqual([d.jobs().x.chat_token, d.jobs().x.by], [true, 'agent'], 'refused, nothing changed');
  // Disabled, the mark that stopped it goes, so the field goes with it, and the answer says so.
  const off = await d.owner({ action: 'edit', name: 'x', job: { enabled: false } });
  assert.equal(off.status, 200);
  assert.ok(!('chat_token' in d.jobs().x) && !('by' in d.jobs().x));
  assert.match(off.body.notes.join('\n'), /marked by: agent, which never runs so; this change took it out/);
  planted();
  await d.owner({ action: 'edit', name: 'x', job: { chat_token: true } });
  assert.equal(d.jobs().x.chat_token, true, 'asked for, it is on');
});

const UNKNOWN = /^job x has chat_token: true in the file, and it is not known if the owner set it .*; say --chat-token to keep it or --no-chat-token to take it out$/;

test('chat_token: an owner\'s edit of something else is refused while no timer carries the field, until it says keep or take out', async (t) => {
  const d = await daemon(t);
  const line = () => d.sent.filter(([c]) => `telegram:${c}` === OWNER_CHAT).at(-1)![1];
  const base = { every: '1d', run: RUN, chat: DM };
  const plant = () => writeFileSync(join(d.cwd, JOBS_FILE), stringify({ jobs: { x: { ...base, chat_token: true } } }));
  assert.equal((await d.owner({ action: 'add', name: 'x', job: base })).status, 200);
  plant();
  const before = d.text(), timer = d.timer('x');
  const other = await d.owner({ action: 'edit', name: 'x', job: { every: '2d' } });
  assert.equal(other.status, 409);
  assert.match(other.body.error, UNKNOWN);
  assert.deepEqual([d.text(), d.timer('x')], [before, timer], 'nothing changed');
  assert.equal((await d.owner({ action: 'edit', name: 'x', job: { every: '2d', chat_token: false } })).status, 200);
  assert.ok(!('chat_token' in d.jobs().x));
  // Asked for, it is on, and the line shows that it was not before.
  plant();
  assert.equal((await d.owner({ action: 'edit', name: 'x', job: { chat_token: true } })).status, 200);
  assert.equal(d.jobs().x.chat_token, true);
  assert.match(line(), /now .*, with the chat's token; was (?!.*token)/);
  // In force, it stays through an edit of something else.
  const plain = await d.owner({ action: 'edit', name: 'x', job: { every: '3d' } });
  assert.deepEqual([d.jobs().x.chat_token, plain.body.notes], [true, []]);
  // Its script rewritten since: kept too, and said, as this edit puts the new script in the pin.
  writeFileSync(join(d.cwd, 'scripts', 'card.sh'), 'echo other\n');
  const kept = await d.owner({ action: 'edit', name: 'x', job: { every: '4d' } });
  assert.equal(d.jobs().x.chat_token, true);
  assert.match(kept.body.notes.join('\n'), /^a script of job x changed since its timer was installed, and it runs with the token of telegram:1/);
});

test('chat_token: one the owner set is never dropped when its timer is gone or older; disable and remove need no word', async (t) => {
  const d = await daemon(t);
  const edit = (job: Record<string, unknown>) => d.owner({ action: 'edit', name: 'x', job });
  const refused = async (job: Record<string, unknown>) => { const r = await edit(job); assert.equal(r.status, 409, JSON.stringify(r.body)); assert.match(r.body.error, UNKNOWN); assert.equal(d.jobs().x.chat_token, true); };
  assert.equal((await d.owner({ action: 'add', name: 'x', job: { every: '1d', run: RUN, chat: DM, chat_token: true } })).status, 200);
  // Disabled, then enabled.
  assert.equal((await edit({ enabled: false })).status, 200);
  assert.deepEqual([d.timer('x'), d.jobs().x.chat_token], [undefined, true]);
  await refused({ enabled: true });
  assert.equal((await edit({ enabled: true, chat_token: true })).status, 200);
  assert.equal(d.jobs().x.chat_token, true);
  // Its timer removed (angelia jobs remove, or a one-time job that fired).
  d.timers.clear();
  await refused({ at: '2099-01-01 09:00' });
  // Another field changed by hand, its timer older than the file.
  await edit({ every: '1d', chat_token: true });
  writeFileSync(join(d.cwd, JOBS_FILE), stringify({ jobs: { x: { ...d.jobs().x, every: '5d' } } }));
  await refused({ timeout_seconds: 60 });
  const off = await edit({ enabled: false });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(d.jobs().x.chat_token, true, 'kept, not dropped');
  assert.match(d.sent.filter(([c]) => `telegram:${c}` === OWNER_CHAT).at(-1)![1], /with the chat's token; was .*with the chat's token/);
  assert.equal((await d.owner({ action: 'rm', name: 'x' })).status, 200);
});

test('chat_token: without a chat only that job stops, at install and at its run, and --no-chat-token takes it out', async (t) => {
  const s = single({ a: { every: '1d', run: RUN, chat_token: true }, b: { every: '1d', run: RUN } });
  const at = { stateDir: mkdtempSync(join(tmpdir(), 'angelia-jobct-st-')), home: s.cwd }, map = new Map<string, string>();
  const lines = installTimers(s.cfg, '/t', ['p'], at, fakeTimers(map));
  assert.deepEqual([...map.keys()], [jobLabel('p', 'b')]);
  assert.match(lines.join('\n'), /^not installed .*\.a: chat_token: true needs the job's chat written too .*angelia jobs edit a --profile p --no-chat-token$/m);
  assert.equal(lines.at(-1), 'Timers match the job files, except 1 not installed.');
  let said = 0;
  const deliver = async () => { said++; };
  for (const hash of [undefined, jobPin(s.job('a'), s.cfg.profiles.p)]) await assert.rejects(runJob(s.cfg, 'p', 'a', deliver, { hash }), /job a does not run: chat_token: true needs the job's chat written too/);
  assert.equal(said, 0);
  assert.match(await runJob(s.cfg, 'p', 'b', deliver), /^ran/);
  const d = await daemon(t);
  d.cfg.routes = d.cfg.routes.filter((r) => String(r.chat) !== '-100');
  writeFileSync(join(d.cwd, JOBS_FILE), stringify({ jobs: { x: { every: '1d', run: RUN, chat_token: true } } }));
  const r = await d.owner({ action: 'edit', name: 'x', job: { chat_token: false } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(!('chat_token' in d.jobs().x));
});

test('chat_token: with no timers on the machine the file is in force, so an edit of something else keeps it', async () => {
  const s = single({ a: { every: '1d', run: RUN, chat: CHAT, chat_token: true } });
  const edit = jobEditor({ cfg: s.cfg, stateDir: mkdtempSync(join(tmpdir(), 'angelia-jobct-st-')), table: '/t', profileOf: () => 'p', notify: async () => {}, commit: async () => 'committed' });
  const r = await edit({ action: 'edit', name: 'a', profile: 'p', job: { every: '2d' } }, { kind: 'owner' });
  assert.deepEqual([s.job('a').chat_token, r.warnings, r.notes], [true, [], []]);
});

test('chat_token: both kinds of timer say which pin they carry', () => {
  const s = single({ a: { every: '1d', run: RUN, chat: CHAT, chat_token: true } });
  const pin = jobPin(s.job('a'), s.cfg.profiles.p);
  for (const timers of [launchdTimers(s.cwd, s.cwd), systemdTimers(s.cwd, s.cwd, () => ({ code: 0, out: '' }), 'Europe/Rome')]) assert.equal(timers.pin(timers.text(s.cfg, '/t', 'p', 'a', s.job('a'))), pin);
});

test('chat_token: the owner\'s command writes the profile\'s one chat in, and asks for it where there are more', async (t) => {
  const d = await daemon(t);
  assert.match((await d.owner({ action: 'add', name: 'x', job: { every: '1d', run: RUN, chat_token: true } })).body.error, /needs the job's chat written too/);
  d.cfg.routes = d.cfg.routes.filter((r) => String(r.chat) !== '-100');
  const r = await d.owner({ action: 'add', name: 'x', job: { every: '1d', run: RUN, chat_token: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(d.jobs().x.chat, DM);
});

test('chat_token: a command whose code no pin covers is taken with a warning', async (t) => {
  const d = await daemon(t);
  const out = join(d.inst, 'out.sh');
  writeFileSync(out, 'echo hi\n');
  const warned = async (name: string, command: string, token = true) => {
    const r = await d.owner({ action: 'add', name, job: { every: '1d', run: command, chat: DM, chat_token: token } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.warnings, [], 'nothing failed');
    return (r.body.notes as string[]).filter((w) => /pin does not cover/.test(w)).join('\n');
  };
  assert.match(await warned('a', `sh ${out}`), /does not cover .*out\.sh: whoever can change that code runs it with the token of telegram:1/);
  assert.match(await warned('b', 'make report'), /does not cover any file its command runs/);
  assert.match(await warned('c', `${RUN} && sh ${out}`), /does not cover .*out\.sh/);
  assert.equal(await warned('d', RUN), '');
  assert.equal(await warned('e', `sh ${out}`, false), '', 'without the token nothing is new');
  const edit = await d.owner({ action: 'edit', name: 'a', job: { every: '2d' } });
  assert.match(edit.body.notes.join('\n'), /does not cover .*out\.sh/);
});

test('chat_token: a file that can be replaced in its folder is named too, and every install that writes the timer says so', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-jobct-out-')), out = join(dir, 'run.sh');
  writeFileSync(out, 'echo hi\n');
  chmodSync(out, 0o444);
  const job = { every: '1d', run: `${RUN} && sh ${out}`, chat: CHAT, chat_token: true };
  const s = single({ a: job });
  const at = { stateDir: mkdtempSync(join(tmpdir(), 'angelia-jobct-st-')), home: s.cwd }, timers = fakeTimers(new Map());
  const warns = () => installTimers(s.cfg, '/t', ['p'], at, timers).filter((l) => /^warning: .*does not cover .*run\.sh/.test(l)).length;
  assert.equal(warns(), 1);
  assert.equal(warns(), 0, 'no timer written, nothing said');
  writeFileSync(join(s.cwd, 'scripts', 'card.sh'), 'echo other\n');
  assert.equal(warns(), 1, 'its script alone changed');
  timers.loaded = () => false;
  assert.equal(warns(), 1, 'the same timer, loaded again');
});

test('chat_token: the token\'s own text is taken out of what the job prints, when it works and when it fails', async () => {
  const s = single({ ok: { every: '1d', run: 'echo "t=$ANGELIA_API_TOKEN."', chat: CHAT, chat_token: true }, bad: { every: '1d', run: 'echo "t=$ANGELIA_API_TOKEN." >&2; exit 3', chat: CHAT, chat_token: true } });
  const said: string[] = [];
  for (const n of ['ok', 'bad']) await runJob(s.cfg, 'p', n, async (_k, _c, text) => { said.push(text); }, { chatToken: () => 'secret-of-the-chat' });
  assert.equal(said.length, 2);
  for (const x of said) { assert.match(x, /t=\[chat token\]\./); assert.doesNotMatch(x, /secret-of-the-chat/); }
});

test('chat_token: the read API says which job has it', () => {
  const s = single({ on: { every: '1d', run: RUN, chat: CHAT, chat_token: true }, off: { every: '1d', run: RUN, chat_token: false }, no: { every: '1d', run: RUN } });
  assert.deepEqual(jobsView(s.cfg, 'p', s.cwd, s.cwd).jobs.map((j) => [j.name, j.chat_token]), [['on', true], ['off', undefined], ['no', undefined]]);
});

test('chat_token: angelia jobs from the owner\'s terminal: the flags, show, and a run that is given the chat\'s token, never the owner\'s', async (t) => {
  const d = await daemon(t);
  const table = join(d.inst, 'routing.yaml');
  writeFileSync(table, stringify({ telegram: {}, profiles: { a: { cwd: d.cwd, shell: true } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }] }));
  const out = join(d.inst, 'out.json');
  writeFileSync(join(d.cwd, 'scripts', 'dump.mjs'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: d.inst, ANGELIA_STATE_DIR: d.inst, ANGELIA_CONFIG: table };
  for (const k of TWO) delete env[k];
  let code: number | undefined;
  const angelia = async (...args: string[]) => {
    code = 0;
    return (await run(process.execPath, ['--import', 'tsx', join(here, '..', 'src', 'cli', 'cli.ts'), 'jobs', ...args], { env, timeout: 20_000 }).catch((e: { stdout: string; stderr: string; code?: number }) => { code = e.code; return e; })).stdout;
  };
  assert.match(await angelia('add', 'x', '--profile', 'a', '--every', '1d', '--chat', DM, '--run', 'node scripts/dump.mjs', '--chat-token'), /\(with the chat's token\)/);
  assert.match(await angelia('show', 'a', 'x', '--config', table), /^chat_token: true/m);
  await angelia('run', 'a', 'x', '--config', table);
  const got = readFileSync(out, 'utf8'), seen = JSON.parse(got) as Record<string, string>, owners = loadOrMintToken(join(d.inst, 'api.token'));
  assert.equal(seen.ANGELIA_API_TOKEN, sessionToken(owners, DM));
  assert.equal(seen.ANGELIA_SESSION_KEY, DM);
  assert.ok(!got.includes(owners), 'the owner\'s token is nowhere in it');
  assert.doesNotMatch(await angelia('edit', 'x', '--profile', 'a', '--no-chat-token'), /with the chat's token/);
  // The advice on a pin that covers nothing is no failure: the change worked, so the exit code is 0.
  assert.match(await angelia('add', 'r', '--profile', 'a', '--every', '1d', '--chat', DM, '--run', 'make report', '--chat-token'), /^note: .*does not cover any file/m);
  assert.equal(code, 0);
  assert.ok(!('chat_token' in d.jobs().x));
});
