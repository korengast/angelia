import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { profileFloor } from '../src/capabilities/compile.js';
import { claudeArgv, claudeTuiArgv } from '../src/brain/argv.js';
import { Config, Profile } from '../src/instance/config/schema.js';
import { jobLabel, jobPin, type Job } from '../src/jobs/jobs.js';
import { cronCalendar } from '../src/jobs/job-rules.js';
import { buildJobUnits, jobZone, onCalendar, osTimers, systemdTimers } from '../src/jobs/timers.js';
import { installTimers, jobsState } from '../src/jobs/jobs-cli.js';

// The systemd side of jobs (ADR 0021): the unit text, what systemctl is asked, and the floor that
// keeps a sandboxed agent off the user bus. Nothing here calls a real systemctl.

const tmp = () => mkdtempSync(join(tmpdir(), 'angelia-jobs-linux-'));
const job = (j: Partial<Job>): Job => ({ timeout_seconds: 600, enabled: true, ...j }) as Job;
const input = (j: Job, o: Partial<{ path: string; stateDir: string; config: string; cwd: string }> = {}) => ({
  label: jobLabel('p', 'x'), node: '/n', entry: '/e', profile: 'p', job: 'x', hash: 'abc', config: o.config ?? '/c/routing.yaml',
  stateDir: o.stateDir ?? '/s', path: o.path ?? '/usr/bin', home: '/h', cwd: o.cwd ?? '/w/p', j,
});
const parts = (text: string) => text.split('\n# ---- timer ----\n');

test('systemd units: an at: job runs once at its local time, in the zone named, and is Persistent', () => {
  const [service, timer] = parts(buildJobUnits(input(job({ at: '2026-12-01 09:00', send: 'hi' })), 'Asia/Jerusalem'));
  assert.match(timer, /^OnCalendar=2026-12-01 09:00:00 Asia\/Jerusalem$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^ExecStart="\/n" "\/e" "jobs" "run" "p" "x" "--hash" "abc" "--once" "2026-12-01 09:00"$/m);
  // The run reads the at: in the timer's zone, whatever zone systemd itself has.
  assert.match(service, /^Environment="PATH=\/usr\/bin" "HOME=\/h" "ANGELIA_STATE_DIR=\/s" "ANGELIA_CONFIG=\/c\/routing\.yaml" "TZ=Asia\/Jerusalem"$/m);
  assert.match(service, /^WorkingDirectory=\/w\/p$/m);
  assert.match(service, /^StandardOutput=append:\/s\/jobs\.out$/m);
});

test('systemd units: an interval counts from the timer and each run; a recurring calendar is not Persistent', () => {
  const [, every] = parts(buildJobUnits(input(job({ every: '2h', send: 'hi' })), 'UTC'));
  assert.match(every, /^OnActiveSec=7200s$\n^OnUnitActiveSec=7200s$/m);
  assert.doesNotMatch(every, /Persistent/);
  const [, cron] = parts(buildJobUnits(input(job({ schedule: '30 9 * * mon-fri', send: 'hi' })), 'UTC'));
  assert.match(cron, /^OnCalendar=Mon,Tue,Wed,Thu,Fri \*-\*-\* 09:30:00 UTC$/m);
  assert.doesNotMatch(cron, /Persistent/);
});

test('cron to OnCalendar: a day of the month and a weekday together are two values (cron runs on either)', () => {
  assert.deepEqual(onCalendar('0 8 1,15 * 1', 'UTC'), ['*-*-01,15 08:00:00 UTC', 'Mon *-*-* 08:00:00 UTC']);
  assert.deepEqual(onCalendar('*/30 6-7 * 1 *', 'UTC'), ['*-01-* 06,07:00,30:00 UTC']);
  assert.deepEqual(onCalendar('0 0 * * 7', 'UTC'), ['Sun *-*-* 00:00:00 UTC']);
});

test('systemd units: % and $ are escaped, a line break is refused, and the zone is checked before it goes in', () => {
  const [service] = parts(buildJobUnits(input(job({ every: '1h', send: 'x' }), { config: '/c/50%/r.yaml', cwd: '/w/50%' }), 'UTC'));
  assert.match(service, /"ANGELIA_CONFIG=\/c\/50%%\/r\.yaml"/);
  assert.match(service, /^WorkingDirectory=\/w\/50%%$/m);
  assert.throws(() => buildJobUnits(input(job({ every: '1h', send: 'x' }), { path: '/bin\nExecStart=/evil' }), 'UTC'), /line break/);
  for (const z of ['UTC; rm', 'Europe/Berlin\nX=1', '../etc', 'Not/A_Zone', '']) assert.throws(() => jobZone(z), /cannot go into a systemd timer/, z);
  assert.equal(jobZone('America/Argentina/Buenos_Aires'), 'America/Argentina/Buenos_Aires');
  assert.equal(jobZone('Etc/GMT+3'), 'Etc/GMT+3');
});

test('systemd timers: put writes both units and (re)starts the timer; drop disables it first; another instance is not ours', () => {
  const home = tmp();
  const calls: string[][] = [];
  const t = systemdTimers('/s1', home, (a) => { calls.push(a); return { code: 0, out: '' }; }, 'UTC');
  const cfg = Config.parse({ profiles: { p: { cwd: tmp() } }, routes: [{ platform: 'telegram', chat: 1, profile: 'p' }] });
  const j = job({ every: '1h', send: 'hi' });
  const label = jobLabel('p', 'x');
  t.put(label, t.text(cfg, '/c/routing.yaml', 'p', 'x', j));
  const dir = join(home, '.config', 'systemd', 'user');
  assert.ok(existsSync(join(dir, `${label}.service`)) && existsSync(join(dir, `${label}.timer`)));
  assert.match(readFileSync(join(dir, `${label}.service`), 'utf8'), new RegExp(`"--hash" "${jobPin(j, cfg.profiles.p)}"`));
  assert.deepEqual(calls, [['daemon-reload'], ['enable', `${label}.timer`], ['restart', `${label}.timer`]]);
  assert.deepEqual([...t.installed().keys()], [label]);
  assert.equal(systemdTimers('/s2', home, () => ({ code: 0, out: '' })).installed().size, 0, 'another state folder');
  // What a timer does, not which node or PATH the installer's shell had.
  const other = systemdTimers('/s1', home, () => ({ code: 0, out: '' }), 'UTC');
  const a = t.installed().get(label)!, b = a.replace('"PATH=', '"PATH=/other:').replace('ExecStart="', 'ExecStart="/x');
  assert.ok(other.same(a, b));
  assert.ok(!other.same(a, a.replace('3600s', '7200s')));
  assert.ok(other.same(a, a.replace(/"TZ=[^"]*"/, '"TZ=Europe/Paris"')), 'the installer\'s TZ is not drift');
  calls.length = 0;
  t.drop(label);
  assert.deepEqual(calls, [['disable', '--now', `${label}.timer`], ['daemon-reload']]);
  assert.ok(!existsSync(join(dir, `${label}.service`)) && !existsSync(join(dir, `${label}.timer`)));
  const failing = systemdTimers('/s1', home, (a) => ({ code: a[0] === 'enable' ? 1 : 0, out: 'no bus' }), 'UTC');
  assert.throws(() => failing.put(label, t.text(cfg, '/c', 'p', 'x', j)), /systemctl --user enable .* failed: no bus/);
});

test('angelia jobs install and list on Linux go through the same interface as on macOS', () => {
  const home = tmp(), state = tmp(), cwd = tmp();
  writeFileSync(join(cwd, 'angelia-jobs.yaml'), 'jobs:\n  tick: {every: 1h, send: tock}\n  once: {at: "2099-01-01 08:00", send: hi}\n');
  const cfg = Config.parse({ profiles: { p: { cwd } }, routes: [{ platform: 'telegram', chat: 1, profile: 'p' }] });
  const active = new Set<string>();
  const t = systemdTimers(state, home, (a) => {
    if (a[0] === 'restart') active.add(a[1]);
    if (a[0] === 'disable') active.delete(a[2]);
    return { code: a[0] === 'is-active' ? (active.has(a[2]) ? 0 : 3) : 0, out: '' };
  }, 'UTC');
  const at = { stateDir: state, home };
  assert.deepEqual(jobsState(cfg, 'routing.yaml', ['p'], at, t).drift, 2);
  const out = installTimers(cfg, 'routing.yaml', ['p'], at, t);
  assert.equal(out.filter((l) => l.startsWith('installed ')).length, 2);
  assert.equal(jobsState(cfg, 'routing.yaml', ['p'], at, t).drift, 0);
  assert.deepEqual(installTimers(cfg, 'routing.yaml', ['p'], at, t), ['Timers match the job files.'], 'nothing to do the second time');
});

test('osTimers: launchd on macOS, systemd where a user manager answers, none elsewhere', () => {
  assert.ok(osTimers('/s', '/h', 'darwin'));
  assert.ok(osTimers('/s', '/h', 'linux', () => ({ code: 0, out: '' })));
  assert.equal(osTimers('/s', '/h', 'linux', () => ({ code: 1, out: 'Failed to connect to bus' })), undefined);
  assert.equal(osTimers('/s', '/h', 'win32'), undefined);
});

test('Linux floor hides the systemd user bus; darwin does not', () => {
  const cfg = Config.parse({ profiles: { a: { cwd: '/tmp/a' } }, routes: [] });
  const linux = profileFloor(cfg, 'a', '/s/.angelia', '/home/example', { platform: 'linux', uid: 1001 });
  assert.ok(linux.includes('Read(//run/user/1001/bus)'));
  assert.ok(linux.includes('Read(//run/user/1001/systemd/**)'));
  const mac = profileFloor(cfg, 'a', '/s/.angelia', '/home/example', { platform: 'darwin', uid: 501 });
  assert.ok(!mac.some((r) => r.includes('/run/user/')));
  // Unsandboxed, the Read deny does nothing: the two commands that reach the manager are denied as Bash.
  assert.ok(linux.includes('Bash(systemd-run:*)') && linux.includes('Bash(systemctl --user start:*)') && linux.includes('Bash(systemctl --user enable:*)') && linux.includes('Bash(systemctl --user link:*)'));
  assert.ok(!linux.includes('Bash(systemctl --user:*)') && !linux.some((r) => /--user (status|is-active|list-timers|show|cat)/.test(r)), 'read-only systemctl stays open for ops profiles');
  assert.ok(!mac.some((r) => r.startsWith('Bash(') && !r.startsWith('Bash(tmux -')), 'no launchctl deny: out of scope');
  const codex = Config.parse({ profiles: { a: { cwd: '/tmp/a', backend: 'codex' } }, routes: [] });
  assert.ok(profileFloor(codex, 'a', '/s/.angelia', '/home/example', { platform: 'linux', uid: 1001 }).includes('Bash(systemd-run:*)'));
});

test('both launch paths disallow the CLI\'s own scheduling tools, once', () => {
  const p = Profile.parse({ cwd: '/tmp' });
  const tui = claudeTuiArgv({ ...p, tui: true }, { id: 'x', started: false }, 'claude', '/s.json', 'n');
  for (const a of [claudeArgv(p, { id: 'x', started: false }), tui]) {
    const d = a.filter((x) => x.startsWith('--disallowed-tools='));
    assert.equal(d.length, 1);
    for (const tool of ['AskUserQuestion', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'RemoteTrigger']) assert.ok(d[0].includes(tool), tool);
  }
});

test('cron day and weekday: a field starting with * ANDs as in Vixie cron, so it is refused on both timers; plain fields OR', () => {
  for (const s of ['0 9 */2 * 1', '0 9 1 * */2']) {
    assert.throws(() => onCalendar(s, 'UTC'), /match both/, s);
    assert.throws(() => cronCalendar(s), /match both/, s);
  }
  assert.deepEqual(onCalendar('0 9 1 * 1', 'UTC'), ['*-*-01 09:00:00 UTC', 'Mon *-*-* 09:00:00 UTC']);
  assert.deepEqual(cronCalendar('0 9 1 * 1'), [{ Minute: 0, Hour: 9, Day: 1, Weekday: 1 }]);
  assert.deepEqual(onCalendar('0 9 * * 1', 'UTC'), ['Mon *-*-* 09:00:00 UTC']);
  assert.deepEqual(cronCalendar('0 9 * * 1'), [{ Minute: 0, Hour: 9, Weekday: 1 }]);
  assert.deepEqual(onCalendar('0 9 */1 * 1', 'UTC'), ['Mon *-*-* 09:00:00 UTC']);
  assert.deepEqual(onCalendar('0 9 */2 * *', 'UTC').length, 1);
});

test('systemd timers: a relative or trailing-slash state folder is stored resolved, so installed() and drop() match it', () => {
  const home = tmp(), state = tmp();
  const cfg = Config.parse({ profiles: { p: { cwd: tmp() } }, routes: [{ platform: 'telegram', chat: 1, profile: 'p' }] });
  const ok = () => ({ code: 0, out: '' });
  const label = jobLabel('p', 'x');
  const t = systemdTimers(`${state}/`, home, ok, 'UTC');
  t.put(label, t.text(cfg, '/c/routing.yaml', 'p', 'x', job({ every: '1h', send: 'hi' })));
  assert.match(readFileSync(join(home, '.config', 'systemd', 'user', `${label}.service`), 'utf8'), new RegExp(`"ANGELIA_STATE_DIR=${state}"`));
  assert.deepEqual([...systemdTimers(state, home, ok).installed().keys()], [label]);
  assert.deepEqual([...systemdTimers(relative(process.cwd(), state), home, ok).installed().keys()], [label]);
  assert.deepEqual([...t.installed().keys()], [label]);
});

test('workspace commit gate on Linux: only timers Angelia installed are checked (a job fired by a timer or cron of its own passes); skipped with none', async () => {
  const { workspaceGates } = await import('../src/instance/workspace-gates.js');
  const home = tmp(), state = tmp(), ws = tmp(), cwd = join(ws, 'profiles', 'p');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'angelia-jobs.yaml'), 'jobs:\n  tick: {every: 1h, send: tock}\n');
  const table = join(ws, 'routing.yaml');
  writeFileSync(table, `telegram: { token_env: QA_TG }\nprofiles:\n  p: {cwd: ${JSON.stringify(cwd)}}\nroutes:\n  - {platform: telegram, chat: 1, profile: p}\n`);
  const t = systemdTimers(state, home, () => ({ code: 0, out: '' }), 'UTC');
  const at = { stateDir: state, home };
  const gate = (timers: () => ReturnType<typeof osTimers>) => {
    const g = workspaceGates(table, ws, at, timers);
    g.find((x) => x.name === 'check-config')!.check([]);
    return g.find((x) => x.name === 'jobs')!.check([join(cwd, 'notes.md')]);
  };
  // No Angelia timer for the job: a hand-made timer or cron line may fire it, so the commit passes.
  assert.equal(gate(() => t), undefined);
  const cfg = Config.parse({ profiles: { p: { cwd } }, routes: [{ platform: 'telegram', chat: 1, profile: 'p' }] });
  installTimers(cfg, table, ['p'], at, t);
  assert.equal(gate(() => t), undefined);
  // A timer Angelia installed that no longer matches the file is still drift.
  writeFileSync(join(cwd, 'angelia-jobs.yaml'), 'jobs:\n  tick: {every: 2h, send: tock}\n');
  assert.match(gate(() => t) ?? '', /1 job timer out of step/);
  assert.equal(gate(() => undefined), undefined, 'no timers on this machine: nothing to compare');
});

test('the deny floor closes every systemctl --user verb that starts, changes or adds units', async () => {
  const { LINUX_BUS_BASH } = await import('../src/capabilities/compile.js');
  for (const v of ['exit', 'add-wants', 'add-requires', 'reload', 'daemon-reexec', 'unset-environment', 'start', 'enable']) assert.ok(LINUX_BUS_BASH.includes(`Bash(systemctl --user ${v}:*)`), v);
  for (const v of ['status', 'is-active', 'list-timers']) assert.ok(!LINUX_BUS_BASH.includes(`Bash(systemctl --user ${v}:*)`), v);
});
