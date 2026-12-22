import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { effectiveTable } from '../instance/accepted.js';
import { loadConfig } from '../instance/config/load.js';
import type { Config } from '../instance/config/schema.js';
import { STATE_DIR, envFile, logLine } from './daemon.js';
import { apiSocket } from './api/client.js';
import { isDaemonPid } from './pid.js';
import { exec } from './launchd.js';
import { UNIT } from './systemd.js';
import { backend, readService, serviceInstalled } from './service.js';
import { daemonOwner, type Owner } from './owner.js';
import { alertOwner, apiAnswers, restartFailed, runningMarked, watchOnce } from './watchdog.js';

/** `systemctl show -p ActiveState -p Result`: inactive after a stop or an exit 0. A crash reads
 *  failed, or activating while Restart= waits. */
export function cleanlyStopped(show: string): boolean {
  return /^ActiveState=inactive$/m.test(show) && /^Result=success$/m.test(show);
}

/** Does the owner want the daemon up? A system unit is asked for its own state, never the user unit's. When it
 *  cannot be asked, a daemon that never stopped through Angelia is still missed. */
export function serviceWanted(owner: Owner, userWanted: () => boolean, stateDir: string): boolean {
  const cut = () => restartFailed(stateDir) || runningMarked(stateDir);
  if (owner.kind === 'system') return !cleanlyStopped(owner.unit.show) || cut();
  if (owner.kind === 'unknown') return userWanted() || cut();
  return userWanted();
}

/** `angelia watchdog`: one look at the daemon, what the watchdog timer runs every 5 minutes. Prints the
 *  state it saw. Asks the daemon nothing but whether its socket answers, and runs no model. */
export async function watchdogCommand(): Promise<void> {
  const svc = backend();
  // The table the service runs, as the owner accepted it: where the line may go (Telegram).
  let cfg: Config | undefined;
  const owner = daemonOwner();
  try { const table = (owner.kind === 'system' ? owner.unit.program : readService())?.config; if (table) cfg = effectiveTable(loadConfig(table), STATE_DIR).cfg; } catch { /* alerted on the screen instead */ }
  const state = await watchOnce({
    stateDir: STATE_DIR,
    // The service file on disk for this instance is the owner's wish that the daemon runs: a restart whose
    // bootstrap failed leaves launchd without the job, and that is down, not off. On Linux a unit stopped
    // cleanly (`systemctl --user stop`) is a stop on purpose; a failed or restarting one is not, nor one
    // that exited 0 without stopping through Angelia (its running mark is still there).
    serviceOn: () => serviceWanted(owner, () => !!svc && serviceInstalled(homedir(), STATE_DIR)
      && (svc.name === 'launchd' || !cleanlyStopped(exec('systemctl', ['--user', 'show', UNIT, '-p', 'ActiveState', '-p', 'Result']).out) || restartFailed(STATE_DIR) || runningMarked(STATE_DIR)), STATE_DIR),
    daemonUp: async () => {
      let pid = 0;
      try { pid = Number(readFileSync(join(STATE_DIR, 'daemon.pid'), 'utf8').trim()) || 0; } catch { /* none */ }
      return isDaemonPid(pid) && apiAnswers(apiSocket(STATE_DIR));
    },
    alert: (text) => alertOwner(text, cfg, envFile(STATE_DIR)),
    alertMinutes: cfg?.defaults.daemon_down_alert_minutes ?? 10,
    log: (line) => logLine(line, true),
  });
  console.log(state === 'off' ? 'daemon: the service is not installed or not loaded here; nothing to watch' : `daemon: ${state}`);
}
