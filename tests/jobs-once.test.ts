import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import { buildJobPlist, jobHash, jobLabel, jobPlistPath, logJob, onceRan, readJobs, recordOnce, JOBS_FILE } from '../src/jobs/jobs.js';
import { installTimers, jobsState, runAndReport } from '../src/jobs/jobs-cli.js';
import { launchdTimers } from '../src/jobs/timers.js';
import { jobsView, lastRuns } from '../src/jobs/jobs-view.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'angelia-once-'));
const AT = '2030-06-01 09:00';
const moment = new Date(2030, 5, 1, 9, 0);
const plus = (ms: number) => new Date(moment.getTime() + ms);
const H = 3600_000;

function rig(yaml: string, routes = [{ platform: 'whatsapp', chat: 'g@g.us', profile: 'p' }]) {
  const cwd = tmp();
  const state = tmp();
  writeFileSync(join(cwd, JOBS_FILE), yaml);
  const cfg = Config.parse({ profiles: { p: { cwd } }, routes });
  return { cwd, state, cfg };
}

/** One record of everything a run does, in order: deliveries, unloads, and what jobs.log held at the unload. */
function run(r: ReturnType<typeof rig>, fail?: (text: string) => boolean) {
  const events: string[] = [];
  const log = () => (existsSync(join(r.state, 'jobs.log')) ? readFileSync(join(r.state, 'jobs.log'), 'utf8') : '');
  return {
    events,
    log,
    /** `once`: the date a one-time job's timer carries (--once). */
    go: (job: string, hash: string | undefined, now: Date, once?: string) => runAndReport(r.cfg, 'p', job, hash, {
      stateDir: r.state, now, once,
      deliver: async (kind, key, text) => { events.push(`${kind} ${key} ${text}`); if (fail?.(text)) throw new Error('the daemon did not answer'); },
      unload: (label) => events.push(`unload ${label} after log: ${log().trim().split('\n').pop()}`),
    }),
  };
}

const hashOf = (r: ReturnType<typeof rig>, job: string) => jobHash(readJobs(r.cfg, 'p').jobs[job]!);

test('a one-time timer removes itself after its run, last, and only from a timer', async () => {
  const r = rig(`jobs:\n  once: {at: "${AT}", send: hi}\n  tick: {every: 1h, send: tock}\n`);
  const x = run(r);
  assert.equal(await x.go('once', hashOf(r, 'once'), plus(5_000), AT), 'sent to whatsapp:g@g.us');
  assert.deepEqual(x.events, ['send whatsapp:g@g.us hi', `unload ${jobLabel('p', 'once')} after log: ${x.log().trim().split('\n').pop()}`]);
  assert.match(x.events[1]!, /p\/once sent to whatsapp:g@g.us$/, 'the log line is written before the unload');
  x.events.length = 0;
  await x.go('once', undefined, plus(5_000));
  await x.go('tick', hashOf(r, 'tick'), plus(5_000));
  assert.deepEqual(x.events, ['send whatsapp:g@g.us hi', 'send whatsapp:g@g.us tock'], 'by hand, or not an at: job: no unload');
});

test('language: he: the timer\'s own lines in the job\'s chat are Hebrew; the reason stays as it came', async () => {
  const r = rig(`jobs:\n  once: {at: "${AT}", send: hi}\n`);
  r.cfg.profiles.p.language = 'he';
  const x = run(r, (t) => t === 'hi');
  await assert.rejects(x.go('once', hashOf(r, 'once'), plus(5_000), AT), /did not answer/);
  assert.equal(x.events[1], 'send whatsapp:g@g.us המשימה המתוזמנת once לא הורצה: the daemon did not answer');
  const z = run(r);
  await assert.rejects(z.go('once', hashOf(r, 'once'), plus(13 * H), AT), /more than 12 h after that/);
  assert.equal(z.events[0], `send whatsapp:g@g.us המשימה המתוזמנת once החמיצה את הזמן שלה, ${AT}: באותו זמן המחשב היה כבוי או במצב שינה, או שהמשתמש לא היה מחובר, ולכן היא לא תרוץ.`);
});

test('a timer that fires before the date: logged only, timer kept; a minute early still runs', async () => {
  const r = rig(`jobs:\n  once: {at: "${AT}", send: hi}\n`);
  const x = run(r);
  assert.match(await x.go('once', hashOf(r, 'once'), plus(-365 * 24 * H), AT), /^early: job p\/once is due at 2030-06-01 09:00, not before/);
  assert.deepEqual(x.events, [], 'no chat line, no unload');
  assert.match(x.log(), /p\/once early: /);
  await assert.rejects(x.go('once', undefined, plus(-H)), /due at 2030-06-01 09:00, not before/, 'by hand it is refused and said');
  assert.deepEqual(x.events, []);
  assert.equal(await x.go('once', hashOf(r, 'once'), plus(-30_000), AT), 'sent to whatsapp:g@g.us', 'a timer 30 s early is not refused');
});

test('after its moment the timer goes in every outcome: a failure, a refusal, a missed time', async () => {
  const r = rig(`jobs:\n  once: {at: "${AT}", send: hi}\n`);
  const label = jobLabel('p', 'once');
  const x = run(r, (t) => t === 'hi');
  const hash = hashOf(r, 'once');
  await assert.rejects(x.go('once', hash, plus(5_000), AT), /did not answer/);
  assert.deepEqual(x.events.map((e) => e.replace(/ after log: .*/, '')), ['send whatsapp:g@g.us hi', 'send whatsapp:g@g.us Scheduled job once did not run: the daemon did not answer', `unload ${label}`]);
  assert.match(x.events[2]!, /error: the daemon did not answer$/);

  const y = run(r);
  await assert.rejects(y.go('once', 'not-the-hash', plus(5_000), AT), /changed since it was installed/);
  assert.match(y.events[0]!, /Scheduled job once did not run: .*changed since/);
  assert.equal(y.events[1]?.startsWith(`unload ${label}`), true, 'a refused run after its moment removes the timer too');

  const z = run(r);
  await assert.rejects(z.go('once', hash, plus(13 * H), AT), /more than 12 h after that/);
  assert.deepEqual(z.events.map((e) => e.replace(/ after log: .*/, '')), [
    'send whatsapp:g@g.us Scheduled job once missed its time, 2030-06-01 09:00: the machine was asleep, off or logged out then, so it does not run.',
    `unload ${label}`,
  ]);
  assert.match(z.log(), /p\/once missed: /);
  assert.equal(await z.go('once', undefined, plus(13 * H)), 'sent to whatsapp:g@g.us', 'by hand a missed job still runs');
  assert.equal(await run(r).go('once', hash, plus(11 * H), AT), 'sent to whatsapp:g@g.us', 'within the grace a late fire (a wake) runs');
});

test('a one-time timer waits for a daemon that is down for a moment, and runs once', async () => {
  const r = rig(`jobs:\n  once: {at: "${AT}", send: hi}\n`);
  let tries = 0;
  const go = (downWaitMs: number, up: number) => runAndReport(r.cfg, 'p', 'once', hashOf(r, 'once'), {
    stateDir: r.state, now: plus(1_000), once: AT, downWaitMs,
    deliver: async () => { if (++tries < up) throw new Error('the daemon is not running (no answer on api.sock)'); },
    unload: () => {},
  });
  assert.equal(await go(500, 2), 'sent to whatsapp:g@g.us');
  assert.equal(tries, 2);
  tries = 0;
  await assert.rejects(go(0, 100), /the daemon is not running/);
});

test('a job file edited during a run that worked posts no failure line', async () => {
  const r = rig(`jobs:\n  once: {at: "${AT}", send: hi}\n`);
  const events: string[] = [];
  const line = await runAndReport(r.cfg, 'p', 'once', hashOf(r, 'once'), {
    stateDir: r.state, now: plus(1_000), once: AT,
    deliver: async (_k, _c, text) => { events.push(text); writeFileSync(join(r.cfg.profiles.p!.cwd, JOBS_FILE), 'jobs: [broken'); },
    unload: (l) => events.push(`unload ${l}`),
  });
  assert.equal(line, 'sent to whatsapp:g@g.us');
  assert.deepEqual(events, ['hi', `unload ${jobLabel('p', 'once')}`]);
});

test('install skips a past one-time job, removes a timer left for it, and the list says done or passed', () => {
  const r = rig([
    'jobs:',
    `  ran: {at: "${AT}", send: a}`,
    `  missed: {at: "${AT}", send: b}`,
    '  later: {at: "2031-01-01 08:00", send: c}',
    `  off: {at: "${AT}", send: d, enabled: false}`,
  ].join('\n'));
  const home = tmp();
  const table = join(r.state, 'routing.yaml');
  const jobs = readJobs(r.cfg, 'p').jobs;
  const left = jobLabel('p', 'missed');
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
  writeFileSync(jobPlistPath(left, home), buildJobPlist({ label: left, node: '/n', entry: '/e', profile: 'p', job: 'missed', hash: jobHash(jobs.missed!), config: table, stateDir: r.state, path: '/usr/bin', home, cwd: r.cfg.profiles.p!.cwd, j: jobs.missed! }));
  writeFileSync(join(r.state, 'jobs.log'), [
    '2030-05-01T07:00:00.000Z p/ran early: job p/ran is due at 2030-06-01 09:00, not before',
    `${plus(2_000).toISOString()} p/ran sent to whatsapp:g@g.us`,
    `${plus(2_000).toISOString()} p/missed error: the daemon did not answer`,
  ].join('\n') + '\n');
  const at = { stateDir: r.state, home, now: plus(24 * H) };

  const before = jobsState(r.cfg, table, ['p'], at, launchdTimers(at.stateDir, at.home));
  // The state column of `angelia jobs`: after a name of 18 and a when of 22, 13 wide.
  const state = (lines: string[], name: string) => lines.find((l) => l.startsWith(`  ${name} `))?.slice(44, 57).trim();
  assert.deepEqual(['ran', 'missed', 'later', 'off'].map((n) => state(before.lines, n)), ['done', 'passed', 'not installed', 'disabled']);
  assert.equal(before.drift, 2, 'the later job is not installed, and a timer is left for a past one');

  const calls: string[] = [];
  const out = installTimers(r.cfg, table, ['p'], at, launchdTimers(at.stateDir, at.home, { load: (l) => calls.push(`load ${l}`), unload: (l) => calls.push(`unload ${l}`), loaded: () => false }));
  assert.deepEqual(calls, [`unload ${left}`, `load ${jobLabel('p', 'later')}`]);
  assert.deepEqual(out, [
    `removed ${left}: at ${AT} has passed, and it did not run (missed)`,
    // 'ran' had no timer left: nothing to say, the list shows it.
    `installed ${jobLabel('p', 'later')}: at 2031-01-01 08:00 → whatsapp:g@g.us, send "c"`,
    'Timers match the job files.',
  ]);
  const later = readFileSync(jobPlistPath(jobLabel('p', 'later'), home), 'utf8');
  assert.match(later, /<key>Month<\/key><integer>1<\/integer><key>Day<\/key><integer>1<\/integer><key>Hour<\/key><integer>8<\/integer>/);
  assert.match(later, /<string>--hash<\/string>\s*<string>[0-9a-f]+<\/string>\s*<string>--once<\/string>\s*<string>2031-01-01 08:00<\/string>/, 'the timer carries its date');

  const v = jobsView(r.cfg, 'p', r.state, home, plus(24 * H));
  assert.deepEqual(v.jobs.map((j) => [j.name, j.state]), [['ran', 'done'], ['missed', 'passed'], ['later', undefined], ['off', undefined]]);
  assert.equal(jobsView(r.cfg, 'p', r.state, home, plus(-H)).jobs[0]?.state, undefined, 'before its moment it has no state');
});

test('the timer knows it is one-time from its own date, whatever the file says by the fire', async () => {
  const yaml = `jobs:\n  once: {at: "${AT}", send: hi}\n`;
  const label = jobLabel('p', 'once');
  const r = rig(yaml);
  const hash = hashOf(r, 'once');
  const strip = (e: string[]) => e.map((x) => x.replace(/ after log: .*/, ''));

  writeFileSync(join(r.cwd, JOBS_FILE), 'jobs: [broken');
  const x = run(r);
  await assert.rejects(x.go('once', hash, plus(5_000), AT));
  assert.equal(strip(x.events).length, 2);
  assert.match(x.events[0]!, /^send whatsapp:g@g.us Scheduled job once did not run: /, 'with no job to read, said in the profile\'s one chat');
  assert.equal(strip(x.events)[1], `unload ${label}`, 'a file that broke still lets the timer go');

  const two = rig('jobs: [broken', [{ platform: 'whatsapp', chat: 'a@g.us', profile: 'p' }, { platform: 'telegram', chat: '5', profile: 'p' }]);
  const y = run(two);
  await assert.rejects(y.go('once', hash, plus(5_000), AT));
  assert.deepEqual(strip(y.events), [`unload ${label}`], 'two chats and no job to say which: log only');

  writeFileSync(join(r.cwd, JOBS_FILE), 'jobs:\n  once: {schedule: "0 9 * * *", send: hi}\n');
  const z = run(r);
  await assert.rejects(z.go('once', hash, plus(5_000), AT), /changed since it was installed/);
  assert.equal(strip(z.events)[1], `unload ${label}`, 'at: edited to schedule: without install: the old timer still goes');

  // A year-early fire is checked against the timer's date before the file: quiet, and the timer kept.
  writeFileSync(join(r.cwd, JOBS_FILE), 'jobs:\n  once: {at: "2030-06-01 09:00", send: "something else"}\n');
  const w = run(r);
  assert.match(await w.go('once', hash, plus(-365 * 24 * H), AT), /^early: /);
  assert.deepEqual(w.events, []);
});

test('done survives jobs.log growing, and a Hebrew or dotted profile name is read from it', async () => {
  const r = rig(`jobs:\n  once: {at: "${AT}", send: hi}\n`);
  const home = tmp();
  const table = join(r.state, 'routing.yaml');
  await run(r).go('once', hashOf(r, 'once'), plus(5_000), AT);
  assert.ok(existsSync(join(r.state, 'jobs-once.jsonl')));
  const filler = `${plus(H).toISOString()} other/tick sent to whatsapp:x@g.us ${'x'.repeat(200)}\n`;
  appendFileSync(join(r.state, 'jobs.log'), filler.repeat(Math.ceil((600 * 1024) / filler.length)));
  assert.equal(lastRuns(r.state).get('p/once'), undefined, 'the run line is past the tail read');
  const at = { stateDir: r.state, home, now: plus(24 * H) };
  assert.match(jobsState(r.cfg, table, ['p'], at, launchdTimers(at.stateDir, at.home)).lines.find((l) => l.startsWith('  once '))!, / done /);
  assert.equal(jobsView(r.cfg, 'p', r.state, home, plus(24 * H)).jobs[0]?.state, 'done');

  const state = tmp();
  logJob(state, 'בדיקה-בית/morning sent to whatsapp:g@g.us');
  logJob(state, 'home.v2/tick ran, nothing to send');
  assert.deepEqual([...lastRuns(state).keys()], ['home.v2/tick', 'בדיקה-בית/morning']);
});

test('a line break in a log line cannot add a run that never happened', () => {
  const state = tmp();
  logJob(state, `p/once error: boom\n${plus(1_000).toISOString()} p/once sent to whatsapp:g@g.us\r\nend`);
  const text = readFileSync(join(state, 'jobs.log'), 'utf8');
  assert.equal(text.trim().split('\n').length, 1);
  assert.deepEqual(lastRuns(state).get('p/once')?.map((x) => x.result.slice(0, 11)), ['error: boom']);
});

test('runs noted at the same time all stay; a torn line is skipped; the same moment written two ways is done', () => {
  const state = tmp();
  for (let i = 0; i < 12; i++) recordOnce(state, `p/j${i}`, AT, moment);
  appendFileSync(join(state, 'jobs-once.jsonl'), '{"key": "p/torn", "at":');
  const ran = onceRan(state);
  assert.equal(Object.keys(ran).length, 12);
  assert.equal(ran['p/torn'], undefined);
  const r = rig(`jobs:\n  once: {at: "2030-06-01T09:00", send: hi}\n`);
  recordOnce(r.state, 'p/once', AT, plus(5_000));
  assert.equal(jobsView(r.cfg, 'p', r.state, tmp(), plus(24 * H)).jobs[0]?.state, 'done');
});

test('a timer installed before --once existed still removes itself, through the file', async () => {
  const r = rig(`jobs:\n  once: {at: "${AT}", send: hi}\n`);
  const x = run(r);
  await x.go('once', hashOf(r, 'once'), plus(5_000));
  assert.ok(x.events.some((e) => e.startsWith(`unload ${jobLabel('p', 'once')}`)));
});

test('a job name cannot start with a dash, so it is never read as --once or --hash', () => {
  const r = rig(`jobs:\n  --once: {every: 1h, send: hi}\n`);
  assert.throws(() => readJobs(r.cfg, 'p'), /jobs\.--once/);
});

test('an at: with whitespace or line breaks around it is refused', () => {
  const r = rig('jobs:\n  once: {at: "\\n\\n2099-01-01 09:00\\n\\n", send: hi}\n');
  assert.throws(() => readJobs(r.cfg, 'p'), /is not YYYY-MM-DD HH:MM/);
  const s = rig('jobs:\n  once: {at: " 2099-01-01 09:00", send: hi}\n');
  assert.throws(() => readJobs(s.cfg, 'p'), /is not YYYY-MM-DD HH:MM/);
});

test('a one-time job its agent wrote: a refusal at the run (the cap, a changed job) still removes its timer', async () => {
  const cwd = tmp();
  const state = tmp();
  writeFileSync(join(cwd, JOBS_FILE), `jobs:\n  once: {at: "${AT}", turn: hi, by: agent}\n`);
  const routes = [{ platform: 'whatsapp', chat: 'g@g.us', profile: 'p' }];
  // The owner lowered the turn cap to 0 since the agent wrote it.
  const cfg = Config.parse({ profiles: { p: { cwd, jobs: { agent_edit: true, turn_runs_per_day: 0 } } }, routes });
  const events: string[] = [];
  const go = (c: typeof cfg, hash: string) => runAndReport(c, 'p', 'once', hash, {
    stateDir: state, now: plus(5_000), once: AT,
    deliver: async (kind, _key, text) => { events.push(`${kind} ${text}`); },
    unload: (label) => events.push(`unload ${label}`),
  });
  const hash = jobHash(readJobs(cfg, 'p').jobs.once!);
  await assert.rejects(go(cfg, hash), /written by the profile's agent and is past what the table allows now: .*turn_runs_per_day/);
  assert.equal(events.at(-1), `unload ${jobLabel('p', 'once')}`);
  assert.ok(!events.some((e) => e === 'turn hi'), 'the turn did not run');
  // With room in the table, a timer whose job changed since is refused, and goes too.
  events.length = 0;
  const open = Config.parse({ profiles: { p: { cwd, jobs: { agent_edit: true } } }, routes });
  await assert.rejects(go(open, 'feedfacefeedface'), /changed since it was installed/);
  assert.deepEqual(events.map((e) => e.split(':')[0]), ['send Scheduled job once did not run', `unload ${jobLabel('p', 'once')}`.split(':')[0]]);
  assert.equal(onceRan(state)['p/once'], undefined, 'not noted as done');
});

test('one run of a job at a time: a timer that fires while the last run still works skips, in the log only', async () => {
  const { lockJob } = await import('../src/jobs/jobs.js');
  const r = rig(`jobs:\n  tick: {every: 1h, send: tock}\n`);
  const x = run(r);
  const label = jobLabel('p', 'tick');
  const locks = join(r.state, 'kept', 'jobs-running');
  // A live run holds the lock (this test's parent stands in for it: a pid that is alive).
  mkdirSync(locks, { recursive: true });
  writeFileSync(join(locks, `${label}.lock`), String(process.ppid));
  assert.equal(await x.go('tick', hashOf(r, 'tick'), plus(0)), `skipped: the last run still runs (pid ${process.ppid})`);
  assert.deepEqual(x.events, [], 'nothing sent');
  assert.match(x.log(), /p\/tick skipped: the last run still runs/);
  // A lock whose run is gone is a leftover: taken over, and released after the run.
  writeFileSync(join(locks, `${label}.lock`), '999999');
  assert.equal(await x.go('tick', hashOf(r, 'tick'), plus(0)), 'sent to whatsapp:g@g.us');
  assert.equal(existsSync(join(locks, `${label}.lock`)), false, 'released');
  // Two takes: the second sees the first, by its pid.
  const a = lockJob(r.state, label, 60_000);
  assert.ok('release' in a);
  assert.deepEqual(lockJob(r.state, label, 60_000), { heldBy: process.pid });
  if ('release' in a) a.release();
  assert.ok('release' in lockJob(r.state, label, 60_000), 'free again once released');
  // A stale lock taken over leaves nothing aside.
  writeFileSync(join(locks, 'old.lock'), '999999');
  assert.ok('release' in lockJob(r.state, 'old', 60_000));
  assert.deepEqual(readdirSync(locks).filter((f) => f.includes('.stale.')), []);
});

test('no lock can be had (the state folder will not take one): the job runs, and the log says so', async () => {
  const r = rig(`jobs:\n  tick: {every: 1h, send: tock}\n`);
  // kept/ is a file here, so no folder can be made in it.
  writeFileSync(join(r.state, 'kept'), '');
  const x = run(r);
  assert.equal(await x.go('tick', hashOf(r, 'tick'), plus(0)), 'sent to whatsapp:g@g.us');
  assert.match(x.log(), /p\/tick no lock \(.*\); runs without one/);
});

test('a failing job is said in the chat once, then not again until a run works, which is said in one line', async () => {
  const r = rig(`jobs:\n  tick: {every: 1h, send: tock}\n`);
  let down = true;
  const x = run(r, (text) => down && text === 'tock');
  const go = () => x.go('tick', hashOf(r, 'tick'), plus(0)).catch((e: Error) => e.message);
  await go();
  await go();
  await go();
  const notices = x.events.filter((e) => /Scheduled job tick did not run/.test(e));
  assert.equal(notices.length, 1, 'one notice for three failures');
  assert.match(x.log(), /not said in the chat: failing since /);
  down = false;
  x.events.length = 0;
  assert.equal(await go(), 'sent to whatsapp:g@g.us');
  assert.equal(x.events[0], 'send whatsapp:g@g.us tock');
  assert.match(x.events[1]!, /^send whatsapp:g@g.us Scheduled job tick works again \(it had failed since \d{4}-\d\d-\d\d \d\d:\d\d\)\.$/);
  x.events.length = 0;
  await go();
  assert.deepEqual(x.events, ['send whatsapp:g@g.us tock'], 'no second "works again"');
});

test('installing or removing a timer clears its failing mark, so its next failure is said again', async () => {
  const { jobFailing, setJobFailing } = await import('../src/jobs/jobs.js');
  const r = rig(`jobs:\n  tick: {every: 1h, send: tock}\n`);
  const label = jobLabel('p', 'tick');
  setJobFailing(r.state, label, '2030-06-01T09:00:00.000Z');
  assert.equal(jobFailing(r.state, label), '2030-06-01T09:00:00.000Z');
  const home = tmp();
  installTimers(r.cfg, 'routing.yaml', ['p'], { stateDir: r.state, home }, launchdTimers(r.state, home, { load: () => {}, unload: () => {}, loaded: () => false }));
  assert.equal(jobFailing(r.state, label), undefined);
});

test('a job name with ../ from the command line reaches no file: nothing read into the log, no lock removed', async () => {
  const { jobFailing, lockJob, setJobFailing } = await import('../src/jobs/jobs.js');
  const r = rig(`jobs:\n  tick: {every: 1h, send: tock}\n`);
  writeFileSync(join(r.state, 'env'), 'TOKEN=not-for-the-log');
  writeFileSync(join(r.state, 'victim.lock'), '999999');
  const x = run(r);
  for (const name of ['x/../../../env', 'x/../../../victim']) {
    await assert.rejects(x.go(name, 'h', plus(0)), /no job/);
  }
  assert.ok(!x.log().includes('not-for-the-log'), 'the env file was not read through the failing mark');
  assert.equal(readFileSync(join(r.state, 'victim.lock'), 'utf8'), '999999', 'the lock outside was not taken over');
  // The helpers refuse such a label whoever calls them.
  assert.deepEqual(lockJob(r.state, 'a/../../victim', 1000), { none: 'not a job name' });
  assert.equal(jobFailing(r.state, '../../env'), undefined);
  assert.equal(jobFailing(r.state, '..'), undefined);
  setJobFailing(r.state, '../../victim.lock', undefined);
  assert.ok(existsSync(join(r.state, 'victim.lock')), 'not deleted through the mark either');
});

test('a one-time job skipped for the lock still has its timer removed', async () => {
  const r = rig(`jobs:\n  once: {at: "${AT}", send: hi}\n`);
  const locks = join(r.state, 'kept', 'jobs-running');
  mkdirSync(locks, { recursive: true });
  writeFileSync(join(locks, `${jobLabel('p', 'once')}.lock`), String(process.ppid));
  const x = run(r);
  assert.match(await x.go('once', hashOf(r, 'once'), plus(5_000), AT), /^skipped: /);
  assert.ok(x.events.some((e) => e.startsWith(`unload ${jobLabel('p', 'once')}`)));
});

test('an early or missed fire is told by its date first, whatever lock is held', async () => {
  const r = rig(`jobs:\n  once: {at: "${AT}", send: hi}\n`);
  const locks = join(r.state, 'kept', 'jobs-running');
  mkdirSync(locks, { recursive: true });
  writeFileSync(join(locks, `${jobLabel('p', 'once')}.lock`), String(process.ppid));
  const x = run(r);
  assert.match(await x.go('once', hashOf(r, 'once'), plus(-365 * 24 * H), AT), /^early: /, 'not skipped for the lock');
  await assert.rejects(x.go('once', hashOf(r, 'once'), plus(13 * H), AT), /more than 12 h/);
  assert.match(x.log(), /p\/once missed: /);
});
