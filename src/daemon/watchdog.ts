import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../instance/config/schema.js';
import { isGroupChat } from '../core/types.js';
import { idsOn } from '../core/members.js';
import { readKept, writeKept, KEPT_DIR } from '../core/session/kept-file.js';
import { spanText } from './platform-watch.js';
import { exec } from './launchd.js';

/**
 * The daemon-down alert. The daemon tells the owner when WhatsApp or Telegram is down (platform-watch.ts),
 * but it cannot tell anyone when it is down itself. So `angelia service install` also installs this
 * check, which runs outside the daemon every WATCH_EVERY_S seconds (a second LaunchAgent on macOS, a
 * systemd user timer on Linux) and runs no model: `angelia watchdog`.
 *
 * Down means: the service is installed for this instance (its file on disk; an uninstalled service is
 * a stop on purpose, never an alert; on Linux a unit stopped cleanly is too), and either no daemon process is running or its API
 * socket gives no answer within API_WAIT_MS. Down for `defaults.daemon_down_alert_minutes` (default
 * 10; 0 never): the owner is told once, and once more when it runs again.
 *
 * Where the line goes: WhatsApp needs the daemon's own connection, which a second process must not
 * open beside it (the two would push each other off), so it is never used here. Telegram's bot API
 * takes a message from any process: when the table has Telegram and a direct chat with an owner there,
 * the line goes to that chat. Otherwise, on macOS, a notification on the Mac's screen; on Linux, the
 * log line is all. A WhatsApp-only instance therefore hears of a down daemon only on the Mac itself.
 */
export const WATCH_LABEL = 'angelia.watchdog';
export const WATCH_UNIT = 'angelia-watchdog';
export const WATCH_EVERY_S = 300;
const API_WAIT_MS = 10_000;
const STATE_FILE = 'daemon-down.json';
const SEND_WAIT_MS = 15_000;

export type DaemonState = 'up' | 'down' | 'off';

/** `angelia restart` writes this before it stops the service and removes it once the new daemon is up.
 *  Still there after RESTART_GRACE_MS, the restart failed: a cleanly stopped unit is then down, not a
 *  stop on purpose (Linux, where a stop and a failed start can both read inactive and success). */
const RESTART_MARK = 'restarting.json';
export const RESTART_GRACE_MS = 2 * 60_000;
export function markRestart(stateDir: string, now = Date.now()): void {
  try { writeKept(join(stateDir, KEPT_DIR, RESTART_MARK), { at: now }); } catch { /* the watchdog then reads a clean stop as one on purpose */ }
}
export function clearRestart(stateDir: string): void {
  try { unlinkSync(join(stateDir, KEPT_DIR, RESTART_MARK)); } catch { /* none */ }
}
/** A restart (or an update's) is under way: its mark is there and young. A stop now is the owner's. */
export function restartUnderWay(stateDir: string, now = Date.now()): boolean {
  const m = readKept(join(stateDir, KEPT_DIR, RESTART_MARK), 1024, (x) => !!x && typeof (x as { at?: unknown }).at === 'number', () => {}, now) as { at: number } | undefined;
  return !!m && now - m.at <= RESTART_GRACE_MS;
}

/** The daemon writes this at its start and removes it only when it stops through Angelia (a signal, a
 *  restart). A unit that reads cleanly stopped while it is still there exited without that: down. */
const RUNNING_MARK = 'daemon-running.json';
export function markRunning(stateDir: string, pid = process.pid): void {
  try { writeKept(join(stateDir, KEPT_DIR, RUNNING_MARK), { pid }); } catch { /* the watchdog then reads a clean exit as a stop */ }
}
export function clearRunning(stateDir: string): void {
  try { unlinkSync(join(stateDir, KEPT_DIR, RUNNING_MARK)); } catch { /* none */ }
}

/**
 * A restart with no rights over the service manager: the daemon stops itself, and a system unit's Restart=
 * brings it back. With `Restart=on-failure` a clean exit 0 stays down, so the caller asks for this exit code
 * instead. The daemon says in its running mark that it knows the request (an older one would exit 0 and stay
 * down), and the request names the pid it is for, so it never touches the next daemon.
 */
export const RESTART_EXIT = 75;
const EXIT_MARK = 'restart-exit.json';
const pidMark = (stateDir: string, name: string): { pid: number; at?: number; restartExit?: number } | undefined =>
  readKept(join(stateDir, KEPT_DIR, name), 1024, (x) => !!x && typeof (x as { pid?: unknown }).pid === 'number', () => {}) as { pid: number } | undefined;
/** Said once the daemon's signal handlers are in place. */
export function offerRestartExit(stateDir: string, pid = process.pid): void {
  try { writeKept(join(stateDir, KEPT_DIR, RUNNING_MARK), { pid, restartExit: RESTART_EXIT }); } catch { /* a restart then needs root */ }
}
export function restartExitOffered(stateDir: string, pid: number): boolean {
  const m = pidMark(stateDir, RUNNING_MARK);
  return m?.pid === pid && m.restartExit === RESTART_EXIT;
}
export function askRestartExit(stateDir: string, pid: number, now = Date.now()): void {
  writeKept(join(stateDir, KEPT_DIR, EXIT_MARK), { pid, at: now });
}
/** The code a daemon stopped by a signal exits with: RESTART_EXIT when a restart just asked this pid for it. */
export function stopExitCode(stateDir: string, pid = process.pid, now = Date.now()): number {
  const m = pidMark(stateDir, EXIT_MARK);
  return m?.pid === pid && now - (m.at ?? 0) <= RESTART_GRACE_MS ? RESTART_EXIT : 0;
}
export function runningMarked(stateDir: string): boolean {
  return existsSync(join(stateDir, KEPT_DIR, RUNNING_MARK));
}

/** A restart began more than RESTART_GRACE_MS ago and never finished. */
export function restartFailed(stateDir: string, now = Date.now(), log: (line: string) => void = () => {}): boolean {
  const m = readKept(join(stateDir, KEPT_DIR, RESTART_MARK), 1024, (x) => !!x && typeof (x as { at?: unknown }).at === 'number', log, now) as { at: number } | undefined;
  return !!m && now - m.at > RESTART_GRACE_MS;
}
export type Channel = 'telegram' | 'notification' | 'none';

interface DownState { since: number; told?: Channel; via?: string }

export function downText(ms: number, host = hostname()): string {
  return `Angelia's daemon on ${host} has not been running for ${spanText(ms)}, so its chats get no answers. On that machine: angelia service status, then angelia restart.`;
}
export function upText(ms: number, host = hostname()): string {
  return `Angelia's daemon on ${host} runs again, after ${spanText(ms)} down.`;
}

/** A direct Telegram chat with an owner, from the table alone (Orchestrator.ownerChat reads the same
 *  routes, and its session map too, which this process does not have). */
export function telegramOwnerChat(cfg: Config): string | undefined {
  const dms = cfg.routes.filter((r) => r.platform === 'telegram' && r.thread === undefined && !isGroupChat('telegram', String(r.chat))).map((r) => ({ chat: String(r.chat), owners: r.owners.map(String) }));
  // The instance's own owners first (onboard.owners): the person who runs it. Then a route's owner.
  const instance = idsOn(cfg.onboard?.owners, 'telegram');
  return dms.find((d) => instance.includes(d.chat))?.chat ?? dms.find((d) => d.owners.includes(d.chat))?.chat;
}

/** One line to the owner: Telegram when the table has a way there, else the Mac's screen. */
export async function alertOwner(text: string, cfg: Config | undefined, secrets: Record<string, string>, platform = process.platform,
  post: (url: string, body: unknown) => Promise<void> = postJson, notify: (text: string) => boolean = macNotify): Promise<{ channel: Channel; why?: string }> {
  const chat = cfg?.telegram ? telegramOwnerChat(cfg) : undefined;
  const token = cfg?.telegram ? process.env[cfg.telegram.token_env] ?? secrets[cfg.telegram.token_env] : undefined;
  let why: string | undefined;
  if (chat && token) {
    try { await post(`https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chat, text }); return { channel: 'telegram' }; }
    // The token must never reach a log: only the error's kind.
    catch (e) { why = `telegram send failed (${(e as Error).name})`; }
  } else why = !cfg ? 'the routing table did not load' : !cfg.telegram ? 'no telegram in the table' : !chat ? 'no direct telegram chat with an owner' : 'no telegram token';
  if (platform === 'darwin' && notify(text)) return { channel: 'notification', why };
  return { channel: 'none', why };
}

async function postJson(url: string, body: unknown): Promise<void> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(SEND_WAIT_MS) });
  if (!r.ok) throw Object.assign(new Error(`http ${r.status}`), { name: `HTTP${r.status}` });
}

/** A notification on the Mac's screen. The text goes as an argument, never inside the script. */
export function macNotify(text: string): boolean {
  const r = spawnSync('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "Angelia"', '-e', 'end run', text], { timeout: 10_000 });
  return r.status === 0;
}

/** Does the daemon's API socket answer? Any HTTP answer (a refusal for want of a token included) is
 *  a daemon whose event loop runs. */
export function apiAnswers(socket: string, waitMs = API_WAIT_MS): Promise<boolean> {
  return new Promise((done) => {
    const req = request({ socketPath: socket, path: '/status', method: 'GET', timeout: waitMs }, (res) => { res.resume(); done(true); });
    req.on('timeout', () => { req.destroy(); done(false); });
    req.on('error', () => done(false));
    req.end();
  });
}

export interface WatchDeps {
  stateDir: string;
  /** Is the service installed and loaded for this instance (a stop on purpose is not)? */
  serviceOn: () => boolean;
  /** Is the daemon running and answering? */
  daemonUp: () => Promise<boolean>;
  alert: (text: string) => Promise<{ channel: Channel; why?: string }>;
  /** defaults.daemon_down_alert_minutes; 0: never. */
  alertMinutes: number;
  log: (line: string) => void;
  now?: () => number;
  host?: string;
}

const isDown = (x: unknown): boolean => !!x && typeof x === 'object' && typeof (x as DownState).since === 'number';

/** One look: what the watchdog timer runs. Returns the state it saw. */
export async function watchOnce(d: WatchDeps): Promise<DaemonState> {
  const now = (d.now ?? Date.now)();
  const path = join(d.stateDir, KEPT_DIR, STATE_FILE);
  const st = readKept(path, 4096, isDown, d.log, now) as DownState | undefined;
  const clear = () => { try { unlinkSync(path); } catch { /* none */ } };
  if (!d.serviceOn()) { if (st) clear(); return 'off'; }
  if (await d.daemonUp()) {
    clearRestart(d.stateDir);
    if (st?.told && st.told !== 'none') {
      const r = await d.alert(upText(now - st.since, d.host)).catch(() => ({ channel: 'none' as Channel }));
      d.log(`watchdog: the daemon runs again after ${spanText(now - st.since)}; told by ${r.channel}`);
    } else if (st) d.log(`watchdog: the daemon runs again after ${spanText(now - st.since)}`);
    if (st) clear();
    return 'up';
  }
  const down: DownState = st ?? { since: now };
  if (!st) { d.log('watchdog: the daemon is not running (or does not answer)'); writeKept(path, down); }
  if (!d.alertMinutes || down.told || now - down.since < d.alertMinutes * 60_000) return 'down';
  const r = await d.alert(downText(now - down.since, d.host));
  d.log(`watchdog: the daemon is down for ${spanText(now - down.since)}; owner told by ${r.channel}${r.why ? ` (${r.why})` : ''}`);
  // Told nowhere: tried again at the next look, which may find Telegram reachable.
  if (r.channel !== 'none') writeKept(path, { ...down, told: r.channel });
  return 'down';
}

// ---- the timer ------------------------------------------------------------------------------

export interface WatchInput { node: string; entry: string; stateDir: string; path: string; home: string }

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const watchPlistPath = (home = homedir()): string => join(home, 'Library', 'LaunchAgents', `${WATCH_LABEL}.plist`);

export function buildWatchPlist(i: WatchInput): string {
  const env: Record<string, string> = { PATH: i.path, HOME: i.home, ANGELIA_STATE_DIR: i.stateDir };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by angelia service install: tells the owner when the daemon is down. Rewrite it with the same command, not by hand. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${WATCH_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${[i.node, i.entry, 'watchdog'].map((a) => `    <string>${esc(a)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key><string>${esc(i.stateDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${k}</key><string>${esc(v)}</string>`).join('\n')}
  </dict>
  <key>StartInterval</key><integer>${WATCH_EVERY_S}</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>${esc(join(i.stateDir, 'daemon.out'))}</string>
</dict>
</plist>
`;
}

/** systemd's two files: a oneshot service and the timer that starts it. */
export function buildWatchUnits(i: WatchInput): { service: string; timer: string } {
  for (const v of [i.node, i.entry, i.stateDir, i.path, i.home]) if (/[\n\r]/.test(v)) throw new Error('a path with a newline cannot go in a systemd unit');
  const word = (s: string, execArg = false) => { const q = s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%'); return `"${execArg ? q.replace(/\$/g, '$$$$') : q}"`; };
  return {
    service: `# Written by angelia service install: tells the owner when the daemon is down.
[Unit]
Description=Angelia watchdog

[Service]
Type=oneshot
ExecStart=${[i.node, i.entry, 'watchdog'].map((a, n) => word(a, n > 0)).join(' ')}
Environment=${[`PATH=${i.path}`, `HOME=${i.home}`, `ANGELIA_STATE_DIR=${i.stateDir}`].map((a) => word(a)).join(' ')}
`,
    timer: `# Written by angelia service install.
[Unit]
Description=Angelia watchdog, every ${WATCH_EVERY_S / 60} minutes

[Timer]
OnBootSec=${WATCH_EVERY_S}s
OnUnitActiveSec=${WATCH_EVERY_S}s

[Install]
WantedBy=timers.target
`,
  };
}

const unitDir = (home: string): string => join(home, '.config', 'systemd', 'user');
const domain = (): string => `gui/${userInfo().uid}`;

/** Write and load the watchdog timer beside the service. Returns what it did, for the install's output. */
export function installWatchdog(kind: 'launchd' | 'systemd', i: WatchInput, run: (cmd: string, args: string[]) => { code: number; out: string } = exec): string {
  if (kind === 'launchd') {
    const file = watchPlistPath(i.home), text = buildWatchPlist(i);
    const same = existsSync(file) && readFileSync(file, 'utf8') === text && run('launchctl', ['print', `${domain()}/${WATCH_LABEL}`]).code === 0;
    if (same) return 'watchdog: already installed';
    mkdirSync(join(i.home, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(file, text, { mode: 0o644 });
    run('launchctl', ['bootout', `${domain()}/${WATCH_LABEL}`]);
    const r = run('launchctl', ['bootstrap', domain(), file]);
    if (r.code !== 0) throw new Error(`launchctl bootstrap ${WATCH_LABEL} failed: ${r.out || `exit ${r.code}`}`);
    return `watchdog: installed ${file} (every ${WATCH_EVERY_S / 60} min, tells you when the daemon is down)`;
  }
  const u = buildWatchUnits(i), dir = unitDir(i.home);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${WATCH_UNIT}.service`), u.service, { mode: 0o644 });
  writeFileSync(join(dir, `${WATCH_UNIT}.timer`), u.timer, { mode: 0o644 });
  for (const args of [['daemon-reload'], ['enable', '--now', `${WATCH_UNIT}.timer`]]) {
    const r = run('systemctl', ['--user', ...args]);
    if (r.code !== 0) throw new Error(`systemctl --user ${args.join(' ')} failed: ${r.out || `exit ${r.code}`}`);
  }
  return `watchdog: installed ${WATCH_UNIT}.timer (every ${WATCH_EVERY_S / 60} min, tells you when the daemon is down)`;
}

/** Unload and remove the watchdog timer; nothing when there is none. */
export function removeWatchdog(kind: 'launchd' | 'systemd', home = homedir(), run: (cmd: string, args: string[]) => { code: number; out: string } = exec): void {
  if (kind === 'launchd') {
    const file = watchPlistPath(home);
    if (existsSync(file)) unlinkSync(file);
    run('launchctl', ['bootout', `${domain()}/${WATCH_LABEL}`]);
    return;
  }
  run('systemctl', ['--user', 'disable', '--now', `${WATCH_UNIT}.timer`]);
  for (const f of [`${WATCH_UNIT}.service`, `${WATCH_UNIT}.timer`]) { const p = join(unitDir(home), f); if (existsSync(p)) unlinkSync(p); }
  run('systemctl', ['--user', 'daemon-reload']);
}

/** A watchdog timer file is on disk (whatever it holds). */
export function watchdogExists(kind: 'launchd' | 'systemd', home = homedir()): boolean {
  return existsSync(kind === 'launchd' ? watchPlistPath(home) : join(unitDir(home), `${WATCH_UNIT}.timer`));
}

/** The watchdog timer is on disk and loaded: a file left by an install whose load failed is not enough. */
export function watchdogLoaded(kind: 'launchd' | 'systemd', home = homedir(), run: (cmd: string, args: string[]) => { code: number; out: string } = exec): boolean {
  if (!watchdogExists(kind, home)) return false;
  return kind === 'launchd' ? run('launchctl', ['print', `${domain()}/${WATCH_LABEL}`]).code === 0 : run('systemctl', ['--user', 'is-enabled', `${WATCH_UNIT}.timer`]).code === 0;
}


