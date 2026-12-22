import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMap, isScalar, isSeq, parseDocument, YAMLMap } from 'yaml';
import { loadConfig, loadConfigText } from './config/load.js';
import { overRole } from './config/roles.js';
import type { Config, Route } from './config/schema.js';
import { backupConfig, DAEMON_LOCK_WAIT_MS, withTableLock, writeTable } from './init.js';
import { planProfile } from '../capabilities/compile.js';
import { INSTANCE_DIR } from './instance.js';
import { beyond, pendingRefusal, tablePath, writeAccepted } from './accepted.js';
import { readPlainText } from '../core/paths.js';

/** What a profile keeps when it becomes a customer one: which CLI answers and how it looks, nothing that
 *  grants. Everything else it wrote (a mode, a tool, a folder, a plugin) was chosen for the owner. */
const KEPT = new Set(['cwd', 'model', 'effort', 'router', 'backend', 'backends', 'bin', 'tui', 'midturn', 'session_prefix', 'idle_new_hours', 'progress_lines', 'woken_line', 'self_per_hour']);

export interface MakeCustomerOpts {
  table: string;
  /** The daemon's live config: the changed profile and route replace the old ones in it. */
  cfg: Config;
  profile: string;
  /** The chat the owner said it in: the profile's only one. */
  route: Pick<Route, 'platform' | 'chat' | 'thread'>;
  instance?: string;
  home?: string;
  self?: (profile: string) => string;
  now?: Date;
}

/** `removed`: the settings taken off the profile, for the owner to read and give back by hand. */
export interface MadeCustomer { removed: string[]; notes: string[] }

/** Refused for a reason the owner can act on: the chat hears it as it is. */
export class RoleError extends Error {}

/**
 * `/role customer`: the owner opens a profile's one chat to everyone in it. The one role change a chat
 * can make, since it only takes rights away from the agent; every other is an edit of the table and
 * /restart confirm. Written the way /backend writes it (switch-backend.ts): under the table's lock, on
 * an accepted table only, checked, compiled, accepted for this change alone, and put back on a failure.
 */
export function makeCustomer(o: MakeCustomerOpts): MadeCustomer {
  return withTableLock(o.table, 'changing the role', () => makeLocked(o));
}

function makeLocked(o: MakeCustomerOpts): MadeCustomer {
  const state = o.instance ?? INSTANCE_DIR;
  const text = readFileSync(o.table, 'utf8');
  const live = loadConfigText(text, o.table);
  const pending = pendingRefusal(live, state);
  if (pending) throw new RoleError(pending);
  const was = live.profiles[o.profile];
  if (!was) throw new RoleError(`no profile ${o.profile} in the routing table`);
  if (was.role === 'customer') throw new RoleError(`${o.profile} is a customer profile already`);
  if (was.role !== 'owner') throw new RoleError(`${o.profile} is ${was.role === 'admin' ? 'the admin profile, which is never opened to others' : 'a profile with no role'}; change its role in routing.yaml, then /restart confirm`);
  if (was.backend !== 'claude-code') throw new RoleError(`a customer profile runs on Claude Code only, and ${o.profile} runs on ${was.backend}; switch with /backend claude-code first`);
  const mine = live.routes.filter((r) => r.profile === o.profile);
  if (mine.length !== 1) throw new RoleError(`${o.profile} serves ${mine.length} chats, and all of them would open; give this chat a profile of its own`);
  const same = (r: { platform: unknown; chat: unknown; thread?: unknown }) => String(r.platform) === o.route.platform && String(r.chat) === o.route.chat && String(r.thread ?? '') === String(o.route.thread ?? '');
  if (!same(mine[0])) throw new RoleError(`this chat is not ${o.profile}'s own in the routing table`);
  localGrants(was.cwd);

  const doc = parseDocument(text);
  const node = doc.getIn(['profiles', o.profile], true);
  const routes = doc.get('routes', true);
  const route = isSeq(routes) ? routes.items.find((r): r is YAMLMap => isMap(r) && String(r.get('profile')) === o.profile) : undefined;
  if (!route || !same({ platform: route.get('platform'), chat: route.get('chat'), thread: route.get('thread') })) throw new RoleError('this chat\'s route is not a plain map in the routing table; change it by hand');
  const removed: string[] = [];
  if (isMap(node)) {
    for (const k of node.items.map((x) => String(x.key))) if (!KEPT.has(k) && k !== 'role') { removed.push(k); node.delete(k); }
    node.set('role', 'customer');
  } else if (node && !(isScalar(node) && node.value === null)) throw new RoleError(`${o.profile} is not a plain map in the routing table (an alias?); change its role by hand`);
  else doc.setIn(['profiles', o.profile], doc.createNode({ role: 'customer' }));
  // Left out, so the role decides them: everyone in the chat, when the bot is mentioned.
  for (const k of ['allow_from', 'mention', 'dm_owner', 'plugins']) route.delete(k);

  const backup = backupConfig(o.table, o.now);
  writeTable(o.table, doc.toString({ lineWidth: 0, flowCollectionPadding: false }));
  const putBack = (e: unknown): never => {
    try { writeTable(o.table, readFileSync(backup)); } catch (r) {
      if (e instanceof Error) e.message += ` (and ${o.table} was not put back: ${(r as Error).message}; the old table is in ${backup})`;
    }
    throw e;
  };
  let fresh: Config, notes: string[], undo: (() => void) | undefined;
  try {
    fresh = loadConfig(o.table);
    const p = fresh.profiles[o.profile], now = fresh.routes.find((r) => r.profile === o.profile);
    // An anchor or an alias the edit could not see would leave a right on: read back, never assumed.
    const left = [...overRole(p), ...(['add_dirs', 'capabilities'] as const).filter((k) => p[k].length), ...(p.notify ? ['notify'] : []), ...(Object.keys(p.plugins).length ? ['plugins'] : [])];
    if (p.role !== 'customer' || left.length) throw new RoleError(`the profile would keep ${left.join(', ') || 'its old role'}; change it by hand`);
    if (!now || !now.allow_from.includes('*') || now.dm_owner !== false) throw new RoleError('the chat\'s route did not take the change; change it by hand');
    const extra = beyond(state, fresh, [tablePath('profiles', o.profile), tablePath('routes', `${o.route.platform}:${o.route.chat}${o.route.thread !== undefined ? `#${o.route.thread}` : ''}`)]);
    if (extra.length) throw new RoleError(`the routing table changed while it was written (${extra.join('; ')})`);
    const plan = planProfile(fresh, o.profile, { self: o.self, stateDir: state, ...(o.home ? { home: o.home } : {}) });
    if (plan.conflicts.length) throw new Error(`capabilities for ${o.profile}: ${plan.conflicts.join('; ')}`);
    undo = () => { try { planProfile(live, o.profile, { self: o.self, stateDir: state, ...(o.home ? { home: o.home } : {}) }).apply({ waitMs: DAEMON_LOCK_WAIT_MS }); } catch { /* the first error is the one to say */ } };
    plan.apply({ waitMs: DAEMON_LOCK_WAIT_MS });
    notes = plan.notes;
    writeAccepted(fresh, state);
  } catch (e) { undo?.(); return putBack(e); }
  o.cfg.profiles[o.profile] = fresh.profiles[o.profile];
  o.cfg.routes.splice(0, o.cfg.routes.length, ...fresh.routes);
  return { removed, notes };
}

/** The folder's own Claude settings outrank the compiled ones, and the owner's agent had a shell to
 *  write them with: any that grants something stops the change. */
function localGrants(cwd: string): void {
  const file = join(cwd, '.claude', 'settings.local.json');
  if (!existsSync(file)) return;
  let s: Record<string, unknown> | undefined;
  try { s = JSON.parse(readPlainText(file)) as Record<string, unknown>; } catch { /* named below */ }
  const perms = (s?.permissions ?? {}) as Record<string, unknown>;
  if (!s || s.sandbox !== undefined || s.hooks !== undefined || s.env !== undefined || perms.allow !== undefined || perms.additionalDirectories !== undefined || perms.defaultMode !== undefined) {
    throw new RoleError('the profile folder\'s .claude/settings.local.json grants rights of its own (or cannot be read); clear or remove it first');
  }
}
