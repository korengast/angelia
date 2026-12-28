import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMap, isSeq, parseDocument, YAMLMap } from 'yaml';
import { loadConfig, loadConfigText } from './config/load.js';
import { overRole } from './config/roles.js';
import type { Config, Route } from './config/schema.js';
import { backupConfig, DAEMON_LOCK_WAIT_MS, withTableLock, writeTable } from './init.js';
import { customerGrants, customerLock, noFile, planProfile, readRecord, userLoginKeys, userLoginLine } from '../capabilities/compile.js';
import { readJobs } from '../jobs/jobs.js';
import { INSTANCE_DIR } from './instance.js';
import { effectivePluginConfig } from '../plugin/config.js';
import { beyond, pendingRefusal, tablePath, writeAccepted } from './accepted.js';
import { readPlainText } from '../core/paths.js';
import { profileNode } from './profile-node.js';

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
  /** Only say whether it can be done (throws why not): nothing is written. */
  check?: boolean;
}

/** `removed`: the settings taken off the profile, for the owner to read and give back by hand. `stays`:
 *  what from the owner's time goes on, one sentence each. */
export interface MadeCustomer { removed: string[]; notes: string[]; stays: string[] }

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

  const doc = parseDocument(text);
  const node = profileNode(doc, o.profile);
  const routes = doc.get('routes', true);
  const route = isSeq(routes) ? routes.items.find((r): r is YAMLMap => isMap(r) && String(r.get('profile')) === o.profile) : undefined;
  if (!route || !same({ platform: route.get('platform'), chat: route.get('chat'), thread: route.get('thread') })) throw new RoleError('this chat\'s route is not a plain map in the routing table; change it by hand');
  const removed: string[] = [];
  if (isMap(node)) {
    for (const k of node.items.map((x) => String(x.key))) if (!KEPT.has(k) && k !== 'role') { removed.push(k); node.delete(k); }
    node.set('role', 'customer');
  } else if (node) throw new RoleError(`${o.profile} is not a plain map in the routing table (an alias?); change its role by hand`);
  else doc.setIn(['profiles', o.profile], doc.createNode({ role: 'customer' }));
  // Left out, so the role decides them: everyone in the chat, when the bot is mentioned.
  for (const k of ['allow_from', 'mention', 'dm_owner', 'plugins']) route.delete(k);
  // The folder last: it takes reading, and the table's own reasons are plainer.
  // The skills its capabilities linked in come off with the role.
  const locks = customerLock({ ...was, role: 'customer' }, o.home, 'claude-code', { dirs: [], skills: Object.values(readRecord(was.cwd)?.links ?? {}) });
  if (locks.problems.length) throw new RoleError(locks.problems[0]!);
  if (locks.grants.length) throw new RoleError(`files in the profile's folder have rights of their own: ${locks.grants.join('; ')}; take those lines out or remove the files first`);
  folderGrants(live, o.profile, state);
  const stays = leftovers(live, o.profile), login = userLoginKeys(o.home);
  if (login.length) stays.push(`Check that it still answers: ${userLoginLine(login)}.`);
  if (o.check) return { removed, notes: [], stays };
  const text2 = doc.toString({ lineWidth: 0, flowCollectionPadding: false });

  const backup = backupConfig(o.table, o.now);
  writeTable(o.table, text2);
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
    // The list above leaves out what no owner has to accept (a model, a deny): the whole table must be the one written.
    if (JSON.stringify(fresh) !== JSON.stringify(loadConfigText(text2, o.table))) throw new RoleError('the routing table changed while it was written; send it again');
    const plan = planProfile(fresh, o.profile, { self: o.self, stateDir: state, ...(o.home ? { home: o.home } : {}) });
    if (plan.conflicts.length) throw new Error(`capabilities for ${o.profile}: ${plan.conflicts.join('; ')}`);
    undo = () => { try { planProfile(live, o.profile, { self: o.self, stateDir: state, ...(o.home ? { home: o.home } : {}) }).apply({ waitMs: DAEMON_LOCK_WAIT_MS }); } catch { /* the first error is the one to say */ } };
    plan.apply({ waitMs: DAEMON_LOCK_WAIT_MS });
    notes = plan.notes;
    writeAccepted(fresh, state);
  } catch (e) { undo?.(); return putBack(e); }
  o.cfg.profiles[o.profile] = fresh.profiles[o.profile];
  o.cfg.routes.splice(0, o.cfg.routes.length, ...fresh.routes);
  return { removed, notes, stays };
}

/** What the folder's own Claude settings grant goes past every rule in the table, and the owner's agent had
 *  a shell to write them with: any grant stops the change (customerGrants; checked at each start too). */
function folderGrants(live: Config, name: string, state: string): void {
  const as: Config = { ...live, profiles: { ...live.profiles, [name]: { ...live.profiles[name], role: 'customer', isolated: true, capabilities: [], unsafe_ok: false } } };
  for (const f of ['settings.json', 'settings.local.json']) {
    const file = join(live.profiles[name].cwd, '.claude', f);
    if (noFile(file, live.profiles[name].cwd)) continue; // an empty settings.local.json is a running sandbox's (compile.ts)
    let s: unknown;
    try { s = JSON.parse(readPlainText(file)); } catch { /* named below */ }
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new RoleError(`the profile folder's .claude/${f} cannot be read; mend or remove it first`);
    // The folders the last compile added are its own to take away again.
    const mine = f === 'settings.json' ? readRecord(live.profiles[name].cwd)?.additionalDirectories ?? [] : [];
    const o = s as { permissions?: { additionalDirectories?: unknown } };
    if (mine.length && Array.isArray(o.permissions?.additionalDirectories)) o.permissions.additionalDirectories = o.permissions.additionalDirectories.filter((x) => !mine.includes(x as string));
    const grants = customerGrants(as, name, s as Record<string, unknown>, state);
    if (grants.length) throw new RoleError(`the profile folder's .claude/${f} grants rights of its own (${grants.join(', ')}); remove them first`);
  }
}

/** What the owner's time left that a new session does not end: its jobs, its notes, the plugins of the whole
 *  instance. A job that may use tools, or runs a command, would do it in a folder strangers write to. */
function leftovers(live: Config, name: string): string[] {
  const out: string[] = [];
  let jobs: ReturnType<typeof readJobs>['jobs'];
  try { jobs = readJobs(live, name).jobs; } catch (e) { throw new RoleError(`its scheduled jobs cannot be read (${(e as Error).message})`); }
  const strong = Object.entries(jobs).filter(([, j]) => j.run || j.tools?.length).map(([n]) => n);
  if (strong.length) throw new RoleError(`its scheduled job${strong.length > 1 ? 's' : ''} ${strong.join(', ')} may run a command or use tools with nobody asked; remove ${strong.length > 1 ? 'them' : 'it'} first (angelia jobs rm, or ask the agent now)`);
  if (Object.keys(jobs).length) out.push(`Its scheduled jobs go on: ${Object.keys(jobs).join(', ')}.`);
  let notes: string[] = [];
  try { notes = readdirSync(join(live.profiles[name].cwd, 'memory')); } catch { /* none */ }
  if (notes.length) out.push('Its notes in memory/ stay, and people here can ask it for them: take out what is private.');
  const plugins = Object.keys(live.plugins).filter((id) => effectivePluginConfig(live, name, id) !== undefined && !(id in live.profiles[name].plugins));
  if (plugins.length) out.push(`Plugins on for every profile stay on here: ${plugins.join(', ')}.`);
  return out;
}
