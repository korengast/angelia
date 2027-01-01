import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken } from '../src/daemon/api/server.js';
import { jobsView, lastRuns } from '../src/jobs/jobs-view.js';
import { jobLabel } from '../src/jobs/jobs.js';
import { systemdTimers, timerKnown, timerReader } from '../src/jobs/timers.js';

function instance() {
  const state = mkdtempSync(join(tmpdir(), 'angelia-jobsview-'));
  const cwd = join(state, 'garden');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'angelia-jobs.yaml'), [
    'jobs:',
    '  morning:',
    '    schedule: "0 7 * * *"',
    '    turn: Plan the day in the garden.',
    '  weekly:',
    '    every: 7d',
    '    send: Water the pots.',
    '    enabled: false',
  ].join('\n'));
  writeFileSync(join(state, 'jobs.log'), [
    '2026-10-01T07:00:01.000Z garden/morning turn queued in telegram:1',
    '2026-10-01T07:00:02.000Z other/morning ran, nothing to send',
    'not a log line',
    '2026-10-02T07:00:01.000Z garden/morning error: the daemon did not answer',
  ].join('\n') + '\n');
  const cfg = Config.parse({ profiles: { garden: { cwd }, empty: { cwd: state } }, routes: [{ platform: 'telegram', chat: 1, profile: 'garden' }] });
  return { state, cwd, cfg };
}

test('jobs view: each job with when, what, where, and its last runs newest first', () => {
  const { state, cfg } = instance();
  const v = jobsView(cfg, 'garden', state, state, new Date(), () => false);
  assert.equal(v.error, undefined);
  assert.deepEqual(v.jobs.map((j) => [j.name, j.when, j.kind, j.what, j.chat, j.enabled, j.installed]), [
    ['morning', 'cron 0 7 * * *', 'turn', 'Plan the day in the garden.', 'telegram:1', true, false],
    ['weekly', 'every 7d', 'send', 'Water the pots.', 'telegram:1', false, false],
  ]);
  assert.deepEqual(v.jobs[0]?.runs.map((r) => r.result), ['error: the daemon did not answer', 'turn queued in telegram:1']);
  assert.deepEqual(v.jobs[1]?.runs, []);
  assert.deepEqual(jobsView(cfg, 'empty', state, state).jobs, [], 'no jobs file: no jobs');
  assert.equal(lastRuns(join(state, 'nowhere')).size, 0, 'no log: no runs');
});

test('jobs view: a jobs file that does not load is reported, not thrown', () => {
  const { state, cwd, cfg } = instance();
  writeFileSync(join(cwd, 'angelia-jobs.yaml'), 'jobs:\n  bad:\n    every: soon\n    send: x\n');
  const v = jobsView(cfg, 'garden', state, state);
  assert.deepEqual(v.jobs, []);
  assert.match(v.error ?? '', /every/);
});

test('jobs view over the API: owner only, and an unknown profile is 404', async (t) => {
  const { state, cfg } = instance();
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: state });
  const token = loadOrMintToken(join(state, 'api.token'));
  const api = new ApiServer(apiDeps(o, cfg, () => ({}), state), token);
  const socket = join(state, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(async () => { await api.close(); await o.shutdown(); });
  const get = (path: string, bearer?: string) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ socketPath: socket, path, headers: bearer ? { authorization: `Bearer ${bearer}` } : {} }, (res) => {
      let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(s) }));
    });
    req.on('error', reject); req.end();
  });
  const ok = await get('/jobs?profile=garden', token);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.jobs.length, 2);
  assert.ok(ok.body.jobs.every((j: any) => (typeof j.installed === 'boolean') !== (j.timerUnknown === true)), 'known, or said not to be');
  assert.equal((await get('/jobs?profile=nope', token)).status, 404);
  assert.equal((await get('/jobs?profile=__proto__', token)).status, 404);
  assert.equal((await get('/jobs?profile=garden')).status, 403);
});

/** The timers of `jobs` of profile garden, written as `angelia jobs install` does on Linux. `enable: false`: systemd refuses that step. */
function onLinux(state: string, home: string, cfg: Config, jobs: string[], of = state, enable = true) {
  const units = join(home, '.config', 'systemd', 'user'), wants = join(units, 'timers.target.wants');
  const systemctl = ([verb, unit]: string[]) => {
    if (verb !== 'enable') return { code: 0, out: '' };
    if (!enable) return { code: 1, out: 'no' };
    mkdirSync(wants, { recursive: true });
    symlinkSync(join(units, unit!), join(wants, unit!));
    return { code: 0, out: '' };
  };
  const t = systemdTimers(of, home, systemctl, 'UTC');
  for (const name of jobs) t.put(jobLabel('garden', name), t.text(cfg, '/c/routing.yaml', 'garden', name, { every: '1h', send: 'x', timeout_seconds: 60, enabled: true } as never));
  return units;
}
const seen = (v: ReturnType<typeof jobsView>) => v.jobs.map((j) => ['installed' in j, j.installed, j.timerUnknown]);

test('jobs view on Linux: a job whose systemd timer is there is installed, read from the files with no user manager to ask', () => {
  const { state, cfg } = instance(), home = mkdtempSync(join(tmpdir(), 'angelia-jobsview-home-'));
  onLinux(state, home, cfg, ['morning']);
  const view = (managed: boolean, of = state) => seen(jobsView(cfg, 'garden', state, home, new Date(), timerKnown(of, home, 'linux', () => managed)));
  assert.deepEqual(view(true), [[true, true, undefined], [true, false, undefined]]);
  // As the daemon calls it, on a Linux machine: one with no user manager and no linger does not know.
  if (process.platform === 'linux') assert.notEqual(jobsView(cfg, 'garden', state, home).jobs[0]?.installed, false);
  // No user manager runs, and none comes with the boot: no timer fires, whatever the files say, and cron may call the jobs.
  assert.deepEqual(view(false), [[false, undefined, true], [false, undefined, true]]);
  assert.deepEqual(view(true, join(state, 'other')), [[true, false, undefined], [true, false, undefined]], 'the timers of another instance are not ours');
});

test('jobs view on Linux: a timer that was written and not enabled, or disabled since, is not installed', () => {
  const { state, cfg } = instance(), home = mkdtempSync(join(tmpdir(), 'angelia-jobsview-home-'));
  const view = () => seen(jobsView(cfg, 'garden', state, home, new Date(), timerKnown(state, home, 'linux', () => true)))[0];
  assert.throws(() => onLinux(state, home, cfg, ['morning'], state, false), /enable/);
  assert.deepEqual(view(), [true, false, undefined], 'the files are there');
  const dir = onLinux(state, home, cfg, ['morning']);
  assert.deepEqual(view(), [true, true, undefined]);
  rmSync(join(dir, 'timers.target.wants', `${jobLabel('garden', 'morning')}.timer`));
  assert.deepEqual(view(), [true, false, undefined]);
});

test('jobs view: the timers are read once for the jobs of all profiles, and again after some seconds or when one came or went', () => {
  const { state, cfg } = instance(), home = mkdtempSync(join(tmpdir(), 'angelia-jobsview-home-'));
  let now = 0, reads = 0;
  const timers = timerReader(state, home, () => { reads++; return timerKnown(state, home, 'linux', () => true); }, () => now), morning = () => timers()(jobLabel('garden', 'morning'));
  assert.deepEqual([morning(), morning(), reads], [false, false, 1]);
  onLinux(state, home, cfg, ['morning']);
  assert.deepEqual([morning(), morning(), reads], [true, true, 2], 'who installs one sees it at once');
  now += 5000;
  assert.deepEqual([morning(), reads], [true, 3]);
});

test('jobs view: where the timers cannot be read, or the system has none of ours, that is said, and never "not installed"', (t) => {
  const { state, cfg } = instance(), home = mkdtempSync(join(tmpdir(), 'angelia-jobsview-home-'));
  const view = (platform: string) => seen(jobsView(cfg, 'garden', state, home, new Date(), timerKnown(state, home, platform, () => true)));
  const unknown = [[false, undefined, true], [false, undefined, true]];
  assert.deepEqual(view('freebsd'), unknown);
  assert.deepEqual(view('linux'), [[true, false, undefined], [true, false, undefined]], 'no folder: no timer');
  assert.deepEqual(view('darwin'), [[true, false, undefined], [true, false, undefined]]);
  const dir = onLinux(state, home, cfg, ['morning']);
  if (process.getuid?.() === 0) return t.skip('root reads everything');
  chmodSync(join(dir, `${jobLabel('garden', 'morning')}.service`), 0o000);
  assert.deepEqual(view('linux'), [[false, undefined, true], [true, false, undefined]], 'one file that cannot be read');
  chmodSync(dir, 0o000);
  t.after(() => chmodSync(dir, 0o700));
  assert.deepEqual(view('linux'), unknown);
});
