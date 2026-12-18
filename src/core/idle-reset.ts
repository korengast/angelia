/**
 * Idle reset (`idle_new_hours`): a turn that comes after that many hours with no turn starts a new
 * session, whose first turn gets the chat's last messages as a brief. The orchestrator starts the
 * session; the pure parts live here.
 */

type Hours = { idle_new_hours?: number };

/** The chat's limit in hours, 0 when off: the route's, else the profile's, else the defaults'. */
export function idleHours(defaults: Hours, profile: Hours, route?: Hours): number {
  return route?.idle_new_hours ?? profile.idle_new_hours ?? defaults.idle_new_hours ?? 0;
}

/** Is a reset due: a started session idle past the limit. */
export function idleDue(row: { started: boolean; last_used_at: string } | undefined, hours: number, now: number): boolean {
  if (hours <= 0 || !row?.started) return false;
  return now - Date.parse(row.last_used_at) > hours * 3_600_000;
}

/** How long a chat was idle, for the brief's reason: hours, or minutes under one hour. */
export function idleLength(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h`;
}

/** CLI commands that only read or tidy the session: typed as is, they are no use of it (idle_new_hours). */
const NEUTRAL = new Set(['compact', 'context', 'cost', 'usage', 'help', 'status', 'doctor']);

/** Is this text such a command (`/compact`, `/cost …`). Any other slash command or skill counts as use. */
export function idleNeutral(text: string): boolean {
  const m = /^\/([a-z0-9:_-]+)/i.exec(text.trim());
  return !!m && NEUTRAL.has(m[1].toLowerCase());
}
