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
import { LABEL, backend, readService, serviceInstalled } from './service.js';
import { alertOwner, apiAnswers, watchOnce } from './watchdog.js';

/** `angelia watchdog`: one look at the daemon, what the watchdog timer runs every 5 minutes. Prints the
 *  state it saw. Asks the daemon nothing but whether its socket answers, and runs no model. */
export async function watchdogCommand(): Promise<void> {
  const svc = backend();
  // The table the service runs, as the owner accepted it: where the line may go (Telegram).
  let cfg: Config | undefined;
  try { const table = readService()?.config; if (table) cfg = effectiveTable(loadConfig(table), STATE_DIR).cfg; } catch { /* alerted on the screen instead */ }
  const uid = process.getuid?.() ?? 0;
  const state = await watchOnce({
    stateDir: STATE_DIR,
    serviceOn: () => !!svc && serviceInstalled(homedir(), STATE_DIR)
      && (svc.name === 'launchd' ? exec('launchctl', ['print', `gui/${uid}/${LABEL}`]).code === 0 : exec('systemctl', ['--user', 'is-enabled', UNIT]).code === 0),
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
