import { parseSessionKey } from '../src/core/types.js';
import type { TurnOrigin } from '../src/core/turn-origin.js';
import { jobPin } from '../src/jobs/jobs.js';
import { launchdTimers, type JobTimers } from '../src/jobs/timers.js';

/** The turn of chat `key` runs now, typed by the chat's one person (a DM, so an owner): what an
 *  agent's `angelia jobs add|edit|rm` needs from the daemon (ADR 0021). */
export const asOwnerTurn = (key: string): TurnOrigin => ({
  running: true, turn: 't', started: '2030-01-01T00:00:00.000Z', backend: 'claude-code', pending: false, session_clean: true,
  items: [{ kind: 'member', sender: parseSessionKey(key).chat, chat: key, at: '2030-01-01T00:00:00.000Z' }],
});

/** Timers kept in `map`, touching no launchctl or systemctl. Their text is the job's pin, or with
 *  `real` (a state folder, also used as home) the plist launchd would get. */
export function fakeTimers(map: Map<string, string>, o: { fail?: boolean; real?: string } = {}): JobTimers {
  const real = o.real === undefined ? undefined : launchdTimers(o.real, o.real);
  return {
    text: (cfg, table, profile, name, j) => (real ? real.text(cfg, table, profile, name, j) : `pin=${jobPin(j, cfg.profiles[profile])}`),
    installed: () => new Map(map),
    put: (l, p) => { if (o.fail) throw new Error('launchd said no'); map.set(l, p); },
    drop: (l) => { map.delete(l); },
    loaded: (l) => map.has(l),
    pin: (text) => (real ? real.pin(text) : text.slice('pin='.length)),
    same: (a, b) => a === b,
  };
}
