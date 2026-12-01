import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import {
  alertOwner, apiAnswers, buildWatchPlist, buildWatchUnits, downText, installWatchdog, removeWatchdog, telegramOwnerChat, upText,
  watchdogExists, watchOnce, watchPlistPath, WATCH_EVERY_S, WATCH_LABEL, type Channel,
} from '../src/daemon/watchdog.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'angelia-watch-'));
const MIN = 60_000;

function rig(o: { on?: boolean; up?: boolean; minutes?: number; channel?: Channel } = {}) {
  const state = { on: o.on ?? true, up: o.up ?? false, now: 1_000_000, channel: o.channel ?? 'telegram' as Channel };
  const said: string[] = [];
  const logs: string[] = [];
  const dir = tmp();
  const look = () => watchOnce({
    stateDir: dir, serviceOn: () => state.on, daemonUp: async () => state.up, alertMinutes: o.minutes ?? 10, host: 'mac',
    alert: async (text) => { said.push(text); return { channel: state.channel }; }, log: (l) => logs.push(l), now: () => state.now,
  });
  return { state, said, logs, dir, look };
}

test('down for the alert time: the owner is told once, and once more when it runs again', async () => {
  const r = rig();
  assert.equal(await r.look(), 'down');
  r.state.now += 5 * MIN;
  await r.look();
  assert.deepEqual(r.said, [], 'not yet at 5 minutes');
  r.state.now += 5 * MIN;
  await r.look();
  assert.deepEqual(r.said, [downText(10 * MIN, 'mac')]);
  r.state.now += 5 * MIN;
  await r.look();
  assert.equal(r.said.length, 1, 'once per outage');
  r.state.up = true;
  r.state.now += 2 * MIN;
  assert.equal(await r.look(), 'up');
  assert.deepEqual(r.said.at(-1), upText(17 * MIN, 'mac'));
  assert.ok(r.logs.some((l) => /owner told by telegram/.test(l)));
  // A new outage starts its own clock.
  r.state.up = false;
  await r.look();
  r.state.now += 9 * MIN;
  await r.look();
  assert.equal(r.said.length, 2);
});

test('a short gap (a restart) says nothing; a service stopped on purpose is never down', async () => {
  const r = rig();
  await r.look();
  r.state.up = true;
  r.state.now += 5 * MIN;
  await r.look();
  assert.deepEqual(r.said, []);
  r.state.up = false;
  r.state.on = false;
  r.state.now += 60 * MIN;
  assert.equal(await r.look(), 'off');
  r.state.now += 60 * MIN;
  assert.equal(await r.look(), 'off');
  assert.deepEqual(r.said, []);
});

test('told nowhere: tried again at the next look; 0 minutes never tells', async () => {
  const r = rig({ channel: 'none' });
  await r.look();
  r.state.now += 10 * MIN;
  await r.look();
  r.state.now += 5 * MIN;
  await r.look();
  assert.equal(r.said.length, 2, 'no channel took it, so it is tried again');
  r.state.up = true;
  await r.look();
  assert.equal(r.said.length, 2, 'no back line for a down line nobody got');
  const off = rig({ minutes: 0 });
  await off.look();
  off.state.now += 600 * MIN;
  await off.look();
  assert.deepEqual(off.said, []);
});

test('the line goes by Telegram to a direct chat with an owner; else to the Mac\'s screen; never WhatsApp', async () => {
  const cfg = Config.parse({
    telegram: { token_env: 'TG_TOKEN' },
    profiles: { a: { cwd: tmp() } },
    routes: [{ platform: 'telegram', chat: '-100', profile: 'a', owners: ['42'] }, { platform: 'whatsapp', chat: '15550000000@s.whatsapp.net', profile: 'a', owners: ['15550000000'] }, { platform: 'telegram', chat: '42', profile: 'a', owners: ['42'] }],
  });
  assert.equal(telegramOwnerChat(cfg), '42', 'the DM, not the group');
  const posts: [string, unknown][] = [];
  const shown: string[] = [];
  const post = async (url: string, body: unknown) => { posts.push([url, body]); };
  const notify = (t: string) => { shown.push(t); return true; };
  assert.deepEqual(await alertOwner('down', cfg, { TG_TOKEN: 'tok' }, 'darwin', post, notify), { channel: 'telegram' });
  assert.deepEqual(posts, [['https://api.telegram.org/bottok/sendMessage', { chat_id: '42', text: 'down' }]]);
  const failing = async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); };
  const r = await alertOwner('down', cfg, { TG_TOKEN: 'tok' }, 'darwin', failing, notify);
  assert.deepEqual(r, { channel: 'notification', why: 'telegram send failed (TimeoutError)' });
  assert.ok(!JSON.stringify(r).includes('tok'), 'no token in what is logged');
  const waOnly = Config.parse({ profiles: { a: { cwd: tmp() } }, routes: [{ platform: 'whatsapp', chat: '15550000000@s.whatsapp.net', profile: 'a', owners: ['15550000000'] }] });
  assert.deepEqual(await alertOwner('down', waOnly, {}, 'darwin', post, notify), { channel: 'notification', why: 'no telegram in the table' });
  assert.deepEqual(await alertOwner('down', waOnly, {}, 'linux', post, notify), { channel: 'none', why: 'no telegram in the table' });
  assert.equal(posts.length, 1);
});

test('the API check: any answer on the socket is a daemon that runs; none, or no socket, is not', async (t) => {
  const dir = tmp();
  const sock = join(dir, 'api.sock');
  assert.equal(await apiAnswers(sock, 500), false, 'no socket');
  const srv = createServer((_q, res) => { res.statusCode = 403; res.end('{}'); });
  await new Promise<void>((r) => srv.listen(sock, r));
  t.after(() => srv.close());
  assert.equal(await apiAnswers(sock, 2000), true);
  const hung = createServer(() => { /* never answers */ });
  const sock2 = join(dir, 'hung.sock');
  await new Promise<void>((r) => hung.listen(sock2, r));
  t.after(() => { hung.closeAllConnections(); hung.close(); });
  assert.equal(await apiAnswers(sock2, 300), false, 'a loop that does not answer');
});

test('the timer files: launchd every 5 minutes running angelia watchdog; systemd a oneshot and its timer; install and remove', () => {
  const i = { node: '/opt/node', entry: '/opt/angelia & co/cli.js', stateDir: '/s', path: '/usr/bin:/bin', home: tmp() };
  const plist = buildWatchPlist(i);
  assert.match(plist, new RegExp(`<key>Label</key><string>${WATCH_LABEL}</string>`));
  assert.match(plist, /<string>\/opt\/angelia &amp; co\/cli\.js<\/string>\s*<string>watchdog<\/string>/);
  assert.match(plist, new RegExp(`<key>StartInterval</key><integer>${WATCH_EVERY_S}</integer>`));
  assert.match(plist, /<key>ANGELIA_STATE_DIR<\/key><string>\/s<\/string>/);
  const u = buildWatchUnits(i);
  assert.match(u.service, /Type=oneshot\nExecStart="\/opt\/node" "\/opt\/angelia & co\/cli\.js" "watchdog"/);
  assert.match(u.timer, /OnUnitActiveSec=300s/);
  const calls: string[] = [];
  const run = (cmd: string, args: string[]) => { calls.push(`${cmd} ${args.join(' ')}`); return { code: args[0] === 'print' ? 1 : 0, out: '' }; };
  assert.match(installWatchdog('launchd', i, run), /installed .*angelia\.watchdog\.plist/);
  assert.equal(readFileSync(watchPlistPath(i.home), 'utf8'), plist);
  assert.ok(calls.some((c) => /^launchctl bootstrap gui\/\d+ .*angelia\.watchdog\.plist$/.test(c)));
  assert.ok(watchdogExists('launchd', i.home));
  removeWatchdog('launchd', i.home, run);
  assert.equal(existsSync(watchPlistPath(i.home)), false);
  calls.length = 0;
  installWatchdog('systemd', i, run);
  assert.deepEqual(calls, ['systemctl --user daemon-reload', 'systemctl --user enable --now angelia-watchdog.timer']);
  assert.ok(watchdogExists('systemd', i.home));
  removeWatchdog('systemd', i.home, run);
  assert.equal(watchdogExists('systemd', i.home), false);
  rmSync(i.home, { recursive: true, force: true });
});

test('the instance\'s own owner comes first; a route\'s owner after', () => {
  const cfg = Config.parse({
    telegram: { token_env: 'TG_TOKEN' }, onboard: { owners: ['7'] },
    profiles: { a: { cwd: tmp() } },
    routes: [{ platform: 'telegram', chat: '42', profile: 'a', owners: ['42'] }, { platform: 'telegram', chat: '7', profile: 'a' }],
  });
  assert.equal(telegramOwnerChat(cfg), '7');
  const noOnboard = Config.parse({ telegram: { token_env: 'TG_TOKEN' }, profiles: { a: { cwd: tmp() } }, routes: [{ platform: 'telegram', chat: '42', profile: 'a', owners: ['42'] }] });
  assert.equal(telegramOwnerChat(noOnboard), '42');
});

test('Linux: a unit stopped cleanly is a stop on purpose; a failed or restarting one is down', async () => {
  const { cleanlyStopped } = await import('../src/daemon/watchdog-cli.js');
  assert.equal(cleanlyStopped('ActiveState=inactive\nResult=success\n'), true);
  assert.equal(cleanlyStopped('ActiveState=failed\nResult=exit-code\n'), false);
  assert.equal(cleanlyStopped('ActiveState=activating\nResult=exit-code\n'), false);
  assert.equal(cleanlyStopped('ActiveState=active\nResult=success\n'), false);
});

test('a restart that never finished: its mark, once old, reads as a failed restart; the daemon up clears it', async () => {
  const { markRestart, restartFailed, RESTART_GRACE_MS } = await import('../src/daemon/watchdog.js');
  const dir = tmp();
  const t0 = 5_000_000;
  assert.equal(restartFailed(dir, t0), false, 'no mark');
  markRestart(dir, t0);
  assert.equal(restartFailed(dir, t0 + 30_000), false, 'a restart under way');
  assert.equal(restartFailed(dir, t0 + RESTART_GRACE_MS + 1000), true, 'old: it failed');
  await watchOnce({ stateDir: dir, serviceOn: () => true, daemonUp: async () => true, alert: async () => ({ channel: 'none' }), alertMinutes: 10, log: () => {}, now: () => t0 });
  assert.equal(restartFailed(dir, t0 + RESTART_GRACE_MS + 1000), false, 'cleared once the daemon runs');
});

test('the daemon adds the watchdog when its file is there but not loaded (an install whose load failed)', async () => {
  const { watchdogLoaded } = await import('../src/daemon/watchdog.js');
  const home = tmp();
  const i = { node: '/n', entry: '/e', stateDir: '/s', path: '/usr/bin', home };
  installWatchdog('launchd', i, () => ({ code: 0, out: '' }));
  assert.equal(watchdogLoaded('launchd', home, () => ({ code: 113, out: 'not found' })), false);
  assert.equal(watchdogLoaded('launchd', home, () => ({ code: 0, out: '' })), true);
  assert.equal(watchdogLoaded('launchd', tmp(), () => ({ code: 0, out: '' })), false, 'no file');
});

test('a restart under way: the stop is the owner\'s, not one a turn caused; the daemon passes that to the cut', async () => {
  const { markRestart, restartUnderWay, RESTART_GRACE_MS } = await import('../src/daemon/watchdog.js');
  const dir = tmp();
  const t0 = 9_000_000;
  assert.equal(restartUnderWay(dir, t0), false);
  markRestart(dir, t0);
  assert.equal(restartUnderWay(dir, t0 + 1000), true);
  assert.equal(restartUnderWay(dir, t0 + RESTART_GRACE_MS + 1000), false, 'old: not under way any more');
  const src = readFileSync(join(import.meta.dirname, '..', 'src', 'daemon', 'daemon.ts'), 'utf8');
  assert.match(src, /const counted = \(sig: string\) => sig !== 'whatsapp dead' && !restartUnderWay\(STATE_DIR\)/);
  assert.match(src, /orch\.beforeStop\(owedCut\(\), counted\(sig\)\)/);
  assert.match(src, /orch\.cutTurns\(owedCut\(\), counted\(sig\)\)/);
});

test('Linux: the running mark makes a clean exit that did not stop through Angelia read as down', async () => {
  const { clearRunning, markRunning, runningMarked } = await import('../src/daemon/watchdog.js');
  const dir = tmp();
  assert.equal(runningMarked(dir), false);
  markRunning(dir);
  assert.equal(runningMarked(dir), true);
  clearRunning(dir);
  assert.equal(runningMarked(dir), false);
  const src = readFileSync(join(import.meta.dirname, '..', 'src', 'daemon', 'daemon.ts'), 'utf8');
  assert.match(src, /writeFileSync\(pidFile, String\(process\.pid\)\);\n  markRunning\(STATE_DIR\);/);
  assert.match(src, /if \(code === 0\) clearRunning\(STATE_DIR\);/);
  const cli = readFileSync(join(import.meta.dirname, '..', 'src', 'daemon', 'watchdog-cli.ts'), 'utf8');
  assert.match(cli, /restartFailed\(STATE_DIR\) \|\| runningMarked\(STATE_DIR\)/);
});
