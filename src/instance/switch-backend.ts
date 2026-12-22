import { readFileSync } from 'node:fs';
import { isSeq, parseDocument, YAMLMap, type Document } from 'yaml';
import { profileNode } from './profile-node.js';
import { loadConfig } from './config/load.js';
import type { Config, Route } from './config/schema.js';
import { backupConfig, DAEMON_LOCK_WAIT_MS, withTableLock, writeTable } from './init.js';
import { planProfile } from '../capabilities/compile.js';
import type { BackendName } from '../brain/brain.js';
import { INSTANCE_DIR } from './instance.js';
import { beyond, routeTableKey, tablePath, pendingRefusal, writeAccepted } from './accepted.js';

/** Fields that belong to one CLI and mean nothing, or something wrong, to another. */
const CLI_FIELDS = ['model', 'effort', 'router', 'bin'] as const;

export interface SwitchOpts {
  table: string;
  /** The daemon's live config: the changed profile or route replaces the old one in it. */
  cfg: Config;
  profile: string;
  backend: BackendName;
  /** When set, switches that route's `backend:` override instead of `profiles.<profile>`. */
  route?: Pick<Route, 'platform' | 'chat' | 'thread'>;
  instance?: string;
  home?: string;
  self?: (profile: string) => string;
  now?: Date;
}

/** What /backend changed: the fields it took off the profile, the ones it put back from the profile's
 *  `backends:` record of the new CLI, and the compile's notes. */
export interface Switched { removed: string[]; restored: string[]; notes: string[] }

/**
 * `/backend <cli>`: one profile moves to another CLI, the way onboarding writes the table. The table
 * is edited in place (the owner's layout kept), loaded again, and the profile compiled for the new
 * CLI before anything runs on it; any failure puts the old table back. `model`, `effort` and `bin`
 * are taken off: a Claude model name is no Codex model, and the old CLI's path runs the old CLI.
 * `tui: true` goes too when leaving Claude Code, where it is the only CLI that reads it. What comes off is
 * kept under `backends: <old cli>:` in the profile, and a switch back to that CLI puts it on again; the
 * entry is then spent. What is on the profile at switch time wins over an older entry for the same CLI:
 * the owner may have changed a field by hand since the last switch.
 */
export function switchBackend(o: SwitchOpts): Switched {
  // The table's read-change-write holds its lock, as a bind and an onboarding do.
  return withTableLock(o.table, 'switching', () => switchLocked(o));
}

/** `setBackend: false` for a route that inherits the profile's CLI: its CLI fields follow the profile's
 *  switch (kept and restored under its own `backends:`), and it stays without a `backend:` of its own. */
function applySwitch(doc: Document, node: YAMLMap, from: BackendName, to: BackendName, setBackend = true): { removed: string[]; restored: string[] } {
  const removed: string[] = [];
  const kept: Record<string, unknown> = {};
  for (const f of [...CLI_FIELDS, ...(to !== 'claude-code' ? ['tui'] as const : [])]) {
    if (node.has(f)) { removed.push(`${f}: ${String(node.get(f))}`); kept[f] = node.get(f); node.delete(f); }
  }
  if (Object.keys(kept).length) node.setIn(['backends', from], doc.createNode(kept));
  else if (node.get('backends') instanceof YAMLMap) node.deleteIn(['backends', from]);
  const restored: string[] = [];
  const saved = node.getIn(['backends', to]);
  if (saved instanceof YAMLMap) {
    for (const f of [...CLI_FIELDS, ...(to === 'claude-code' ? ['tui'] as const : [])]) {
      if (saved.has(f) && !node.has(f)) { node.set(f, saved.get(f)); restored.push(`${f}: ${String(saved.get(f))}`); }
    }
    node.deleteIn(['backends', to]);
  }
  const backends = node.get('backends');
  if (backends instanceof YAMLMap && !backends.items.length) node.delete('backends');
  if (setBackend) node.set('backend', to);
  return { removed, restored };
}

const sameRouteTarget = (a: Pick<Route, 'platform' | 'chat' | 'thread'>, b: Pick<Route, 'platform' | 'chat' | 'thread'>) =>
  a.platform === b.platform && a.chat === b.chat && (a.thread ?? undefined) === (b.thread ?? undefined);

function switchLocked(o: SwitchOpts): Switched {
  // Built on the table as it stands, so that table must be the accepted one (accepted.ts).
  const state = o.instance ?? INSTANCE_DIR;
  const live = loadConfig(o.table);
  const pending = pendingRefusal(live, state);
  if (pending) throw new Error(`not switching: ${pending}`);
  const doc = parseDocument(readFileSync(o.table, 'utf8'));
  const written = profileNode(doc, o.profile);
  if (!(written instanceof YAMLMap)) throw new Error(`no profile ${o.profile} in ${o.table}`);

  let node: YAMLMap = written;
  let routeIdx = -1;
  if (o.route) {
    const routesSeq = doc.get('routes', true);
    if (!isSeq(routesSeq)) throw new Error(`no routes in ${o.table}`);
    for (let i = 0; i < routesSeq.items.length; i++) {
      const item = routesSeq.items[i];
      if (!(item instanceof YAMLMap)) continue;
      const t = item.get('thread');
      const thread = t === undefined || t === null ? undefined : String(t);
      if (String(item.get('profile')) === o.profile
        && sameRouteTarget({ platform: String(item.get('platform')) as Route['platform'], chat: String(item.get('chat')), thread }, o.route)) {
        routeIdx = i;
        node = item;
        break;
      }
    }
    if (routeIdx < 0) throw new Error(`no route ${o.route.platform}:${o.route.chat} on profile ${o.profile} in ${o.table}`);
  }

  const from = String(node.get('backend') ?? live.profiles[o.profile]?.backend ?? 'claude-code') as BackendName;
  const { removed, restored } = applySwitch(doc, node, from, o.backend);
  // A profile-wide switch: a route with no `backend:` of its own inherits the profile's CLI, so its own
  // model, effort, bin or tui belonged to the old CLI too and must not reach the new one (review M1).
  const inheriting: number[] = [];
  if (!o.route) {
    const routesSeq = doc.get('routes', true);
    if (isSeq(routesSeq)) {
      routesSeq.items.forEach((item, i) => {
        if (!(item instanceof YAMLMap) || String(item.get('profile')) !== o.profile || item.has('backend')) return;
        const r = applySwitch(doc, item, from, o.backend, false);
        if (!r.removed.length && !r.restored.length) return;
        inheriting.push(i);
        const t = item.get('thread');
        const where = `${String(item.get('platform'))}:${String(item.get('chat'))}${t === undefined || t === null ? '' : `#${String(t)}`}`;
        removed.push(...r.removed.map((x) => `${where} ${x}`));
        restored.push(...r.restored.map((x) => `${where} ${x}`));
      });
    }
  }

  const backup = backupConfig(o.table, o.now);
  writeTable(o.table, doc.toString({ lineWidth: 0, flowCollectionPadding: false }));
  // Puts the table back and throws `e`: a restore that fails too never hides the first error.
  const putBack = (e: unknown): never => {
    try { writeTable(o.table, readFileSync(backup)); } catch (r) {
      if (e instanceof Error) e.message += ` (and ${o.table} was not put back: ${(r as Error).message}; the old table is in ${backup})`;
    }
    throw e;
  };
  let fresh: Config;
  try { fresh = loadConfig(o.table); } catch (e) { return putBack(e); }
  if (o.route && (!fresh.routes[routeIdx] || fresh.routes[routeIdx].profile !== o.profile || !sameRouteTarget(fresh.routes[routeIdx], o.route))) {
    putBack(new Error(`not switching: the route changed while ${o.table} was written`));
  }
  const ownPrefix = (f: string) => o.route
    ? tablePath('routes', routeTableKey(fresh, routeIdx), f)
    : tablePath('profiles', o.profile, f);
  const own = ['backend', 'tui', 'backends', ...CLI_FIELDS];
  // An inheriting route never gets a `backend:` from the switch: one that shows up mid-switch is refused (review L-c).
  const inherited = ['tui', 'backends', ...CLI_FIELDS];
  const allowed = [...own.map(ownPrefix), ...inheriting.flatMap((i) => inherited.map((f) => tablePath('routes', routeTableKey(fresh, i), f)))];
  const extra = beyond(state, fresh, allowed);
  if (extra.length) putBack(new Error(`not switching: the routing table changed while it was written (${extra.join('; ')})`));
  let notes: string[];
  try {
    const plan = planProfile(fresh, o.profile, { self: o.self, stateDir: o.instance, ...(o.home ? { home: o.home } : {}) });
    if (plan.conflicts.length) throw new Error(`capabilities for ${o.profile}: ${plan.conflicts.join('; ')}`);
    // The daemon runs this (/backend): a short wait for the compile lock, since the wait blocks every chat.
    plan.apply({ waitMs: DAEMON_LOCK_WAIT_MS });
    notes = plan.notes;
    // Inside the try, as for a bind: a failed write puts the table back.
    writeAccepted(fresh, state);
  } catch (e) { return putBack(e); }
  o.cfg.profiles[o.profile] = fresh.profiles[o.profile];
  if (o.route || inheriting.length) o.cfg.routes.splice(0, o.cfg.routes.length, ...fresh.routes);
  return { removed, restored, notes };
}
