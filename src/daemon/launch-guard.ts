import { homedir } from 'node:os';
import type { Config } from '../instance/config/schema.js';
import { makeTmuxSocketDirs, tmuxBase } from '../brain/tmux.js';
import { compileHeld, floorMissing, launchCheck, recordTmuxBase, refreshFloor, withCompileLock } from '../capabilities/compile.js';

/**
 * The daemon's launch guard: why a profile's agent may not start, empty when it may. Fails closed.
 *
 * `start` is a real start (a session, an `angelia ask` copy). Only then the floor rules the profile's
 * settings lack are added first (refreshFloor: a new entry in the state folder, a profile added), and
 * the start is refused when that fails or when any rule of the floor is still missing after it (review
 * fixes H1, M1): an agent never starts without every current floor deny rule, whatever it did to the
 * files in its own folder. Without `start` it is a question (can this chat's agent start?), which
 * writes nothing (L3) and answers with launchCheck alone, what was compiled.
 */
export function makeLaunchGuard(cfg: Config, stateDir: string, log: (line: string) => void, home = homedir(), self?: (profile: string) => string): (name: string, start?: boolean, idle?: boolean) => string[] {
  const said = new Set<string>();
  return (name, start = false, idle = false) => {
    try {
      let floor: string[] | undefined;
      if (start) {
        // A profile a live table closed, or left waiting for its turn's end: compiled first (ADR 0028). It stays closed when that fails.
        // `idle`: nothing else of it runs, so an empty placeholder in its folder is no command's (PlanOptions.idle).
        try { if (compileHeld(cfg, name, { stateDir, home, self, idle })) log(`launch guard: ${name}: compiled before its start, for the live table`); }
        catch (e) { log(`launch guard: ${name}: not compiled before its start: ${(e as Error).message}`); }
        // Before the agent runs: a folder made later would be in view of a command already running.
        // Each problem is logged once per daemon: it is the same at every start.
        for (const w of makeTmuxSocketDirs(tmuxBase())) if (!said.has(w)) { said.add(w); log(`launch guard: the folder of the tmux socket, which the sandbox hides: ${w}`); }
        try {
          recordTmuxBase(stateDir);
          // A short wait for the compile lock: it blocks the daemon's event loop (review fix N3).
          const r = refreshFloor(cfg, name, stateDir, home, { waitMs: 200 });
          const { added, dropped, denyReadAdded } = r;
          floor = r.floor;
          if (added.length) log(`launch guard: ${name}: ${added.length} deny rule(s) added from the floor, such as ${added[0]}`);
          if (dropped.length) log(`launch guard: ${name}: ${dropped.length} deny rule(s) dropped for state entries that are gone, such as ${dropped[0]}`);
          if (denyReadAdded?.length) log(`launch guard: ${name}: ${denyReadAdded.length} sandbox denyRead path(s) added, such as ${denyReadAdded[0]}`);
        } catch (e) {
          log(`launch guard: ${name}: the floor rules could not be added: ${(e as Error).message}`);
          return [`its deny rules could not be brought up to date (${(e as Error).message})`];
        }
      }
      const refused = launchCheck(cfg, name, stateDir, home);
      if (refused.length || !start) return refused;
      // Against the floor the refresh just wrote from (review fix L1): an entry made in the state folder
      // since (a .lock, a .tmp, a backup) must not refuse this start; the next start adds its rule.
      const missing = floorMissing(cfg, name, stateDir, home, floor);
      if (missing.length) log(`launch guard: ${name}: ${missing.length} floor deny rule(s) missing after the refresh, such as ${missing[0]}`);
      return missing.length ? [`${missing.length} of the deny rules every agent must have are missing from its settings, such as ${missing[0]}`] : [];
    } catch (e) {
      log(`launch check ${name}: ${(e as Error).message}`);
      return [`the check failed: ${(e as Error).message}`];
    }
  };
}

/**
 * Once at the daemon's start: every compiled profile gets the floor rules and denyRead paths its settings
 * lack (an update that grew the floor), so `compile --check`, the commit gate and check-config agree with
 * the table before each agent's own next start. Only adds. A profile never compiled is left alone
 * (refreshFloor), and one that cannot be written is logged and refused at its own start, not here. No pane
 * is touched: a pane reads its settings when it is launched, and is compared with them at its next message.
 */
export function refreshAtStart(cfg: Config, stateDir: string, log: (line: string) => void, home = homedir()): void {
  const done: string[] = [];
  try {
    recordTmuxBase(stateDir);
    withCompileLock(stateDir, () => {
      for (const name of Object.keys(cfg.profiles)) {
        try {
          const r = refreshFloor(cfg, name, stateDir, home, { addOnly: true });
          if (r.added.length || r.denyReadAdded?.length) done.push(name);
        } catch (e) { log(`floor refresh: ${name}: its deny rules could not be added now, and its next start tries again: ${(e as Error).message}`); }
      }
    }, 2000);
  } catch (e) { log(`floor refresh: not done at this start; each agent's own start does it: ${(e as Error).message}`); }
  if (done.length) log(`floor refresh: missing deny rules added to ${done.join(', ')}`);
}
