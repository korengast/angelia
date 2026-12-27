import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { configWarnings, loadConfigText } from './config/load.js';
import type { Config, Profile, Route } from './config/schema.js';
import { DAEMON_LOCK_WAIT_MS, withTableLock } from './init.js';
import { INSTANCE_DIR, workspaceDir } from './instance.js';
import { readAccepted, routeTableKey, tableDiff, writeAccepted, type TableChange } from './accepted.js';
import { EMPTY_FILE, closeGuard, keepCompiled, launchCheck, placeholderIn, planProfile, refreshFloor, withCompileLock, type ProfilePlan } from '../capabilities/compile.js';
import { allCapabilityEnv, connectorMode, resolveProfile } from '../capabilities/resolve.js';
import { enabledPluginIds } from '../plugin/config.js';
import { matchRoute } from '../core/router/match.js';

/**
 * A changed routing table taken by the running daemon (ADR 0028): /reload in a chat, `angelia reload`.
 *
 * What may go in live is an allow-list, by field: the ones the code reads from the daemon's config at the
 * moment it uses them. A field not listed here, one added to the schema later included, needs a restart.
 */

/** Profile fields the daemon itself reads at each use: a change needs no new CLI process. */
const DAEMON_PROFILE = new Set(['permissions', 'permission_prompts', 'max_in_per_hour', 'max_auto_approvals_per_day', 'shell', 'shell_timeout_seconds', 'media_tags',
  'self_per_hour', 'woken_line', 'idle_new_hours', 'memory', 'language', 'notify', 'new_profiles', 'progress_lines', 'agent_commands', 'answer_from', 'accept_from', 'jobs']);
/** Profile fields the CLI process holds from its launch: the session opens again. `plugins`: only of a
 *  plugin whose code is loaded (pluginProblem). */
const LAUNCH_PROFILE = new Set(['capabilities', 'except', 'connectors', 'deny', 'permission_mode', 'model', 'effort', 'router', 'add_dirs', 'unsafe_ok', 'chrome',
  'session_prefix', 'backend', 'bin', 'tui', 'midturn', 'backends', 'sandbox', 'isolated', 'shared_write', 'plugins']);
const DAEMON_ROUTE = new Set(['mention', 'allow_from', 'owners', 'dm_owner', 'idle_new_hours']);
const LAUNCH_ROUTE = new Set(['profile', 'backend', 'model', 'effort', 'router', 'tui', 'bin', 'backends', 'plugins']);
/** Defaults read at each use; the CLI ones (backend, model, ...) only fill in profiles as the table loads. */
const LIVE_DEFAULTS = new Set(['unmatched', 'max_in_per_hour', 'burst_ms', 'idle_exit_minutes', 'pane_idle_hours', 'idle_new_hours', 'memory', 'turn_stall_minutes',
  'open_tool_hold_minutes', 'api_retry_minutes', 'peer_in_a_row', 'max_auto_approvals_per_day', 'limit_resend', 'always_offer_after', 'backend', 'model', 'effort',
  'router', 'tui', 'capabilities', 'deny', 'connectors', 'handoff', 'session_prefix', 'language', 'new_profiles']);
/** They choose how the agent thinks, not what it may do: a session with background work keeps the old ones until that work ends. */
const NO_RIGHTS = new Set(['model', 'effort', 'router']);
/** The start guard's reason for a profile closed until nothing of it runs (applyReload). */
export const WAITS = 'the table went live while something of it ran, and its files are compiled once nothing does';
/** A compile's lines that take nothing away (planProfile); any other one may. */
const GIVES = /^(- (deny|sandbox denyRead)|\+ (mcp server|skill link|connectors?|additionalDirectories|sandbox socket))\b/;

/** Why this change cannot go in live, or undefined when it can. */
function restartReason(c: TableChange, was: Config, now: Config): string | undefined {
  const [top, name, field] = c.at;
  const plugins = (id: string | undefined, a: unknown, b: unknown) => pluginProblem(id !== undefined ? [id] : [...keysOf(a), ...keysOf(b)], was, now);
  switch (top) {
    case 'profiles':
      if (name === undefined) return 'the whole table';
      if (field === undefined) return undefined;
      if (field === 'plugins') return plugins(c.at[3], c.was, c.now);
      // Every field of a new profile is new with it: nothing runs on an old value.
      if (!Object.hasOwn(was.profiles, name)) return undefined;
      return DAEMON_PROFILE.has(field) || LAUNCH_PROFILE.has(field) ? undefined : 'read when the daemon starts';
    case 'routes':
      if (name === undefined || field === undefined) return name === undefined ? 'the whole table' : undefined;
      if (field === 'plugins') return plugins(c.at[3], c.was, c.now);
      if (field === 'platform' || field === 'chat' || field === 'thread') return undefined; // only in a new route: they are its name
      return DAEMON_ROUTE.has(field) || LAUNCH_ROUTE.has(field) ? undefined : 'read when the daemon starts';
    case 'capabilities': {
      // The names of the secrets are taken out of what every agent and the tmux server inherit, at the start.
      const a = new Set(allCapabilityEnv(was)), b = new Set(allCapabilityEnv(now));
      const mine = [was.capabilities[name!], now.capabilities[name!]].flatMap((x) => (x?.kind === 'mcp' ? x.env : []));
      return mine.some((k) => a.has(k) !== b.has(k)) ? 'its secret is read when the daemon starts' : undefined;
    }
    case 'onboard': return undefined;
    case 'defaults': return name !== undefined && LIVE_DEFAULTS.has(name) ? undefined : 'read when the daemon starts';
    default: return 'read when the daemon starts';
  }
}

const keysOf = (v: unknown): string[] => (v && typeof v === 'object' ? Object.keys(v) : []);

/** Plugin code is loaded once, at the start: a plugin this change turns on for the first time is not there,
 *  and one it turns off everywhere would go on hearing every chat's events. */
function pluginProblem(ids: string[], was: Config, now: Config): string | undefined {
  const a = new Set(enabledPluginIds(was)), b = new Set(enabledPluginIds(now));
  return ids.some((id) => a.has(id) !== b.has(id)) ? 'plugin code is loaded when the daemon starts' : undefined;
}

/** The changes from the table the daemon runs on to a new one, sorted: what may go in live, and what needs a restart, each with why. */
export function classifyTable(was: Config, now: Config): { live: TableChange[]; restart: (TableChange & { why: string })[] } {
  const live: TableChange[] = [], restart: (TableChange & { why: string })[] = [];
  for (const c of tableDiff(was, now, { free: true })) {
    const why = restartReason(c, was, now);
    if (why) restart.push({ ...c, why }); else live.push(c);
  }
  return { live, restart };
}

/** How a session on a changed profile or route goes over. `hard`: something may have been taken away, so it
 *  ends as soon as no turn runs, its background work with it. `soft`: only more was given, or nothing that
 *  is a right: with background work open it goes on as it was until that ends. */
export type Relaunch = 'soft' | 'hard';
const worse = (a: Relaunch | undefined, b: Relaunch): Relaunch => (a === 'hard' ? a : b);

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
/** Does this change only give? An allow-list again: anything else may take something away. */
function onlyGives(field: string, a: unknown, b: unknown): boolean {
  const more = (x: unknown, y: unknown) => strings(x).every((v) => strings(y).includes(v));
  if (field === 'capabilities' || field === 'add_dirs') return more(a, b);
  if (field === 'deny' || field === 'except') return more(b, a);
  if (field === 'unsafe_ok' || field === 'chrome' || field === 'shared_write') return b === true;
  return field === 'connectors' && b === 'all';
}

/** Daemon fields and route fields whose change only gives when the list only grew. */
const LISTS = new Set(['answer_from', 'accept_from', 'agent_commands', 'owners', 'allow_from']);
/** May this change take anything from anyone? False only where it provably does not: a new profile, route or
 *  capability, a grown list, a switch turned on, the model. */
function mayTake(c: TableChange, was: Config, now: Config): boolean {
  const [top, name, field] = c.at;
  const gives = (a: unknown, b: unknown) => NO_RIGHTS.has(field!) || onlyGives(field!, a, b) || (field === 'shell' && b === true) || (LISTS.has(field!) && strings(a).every((x) => strings(b).includes(x)));
  if (top === 'profiles') {
    if (!Object.hasOwn(was.profiles, name!)) return false;
    if (field === undefined || !Object.hasOwn(now.profiles, name!)) return true;
    return !gives(was.profiles[name!]![field as keyof Profile], now.profiles[name!]![field as keyof Profile]);
  }
  if (top === 'routes') {
    const at = (cfg: Config) => cfg.routes.find((_, i) => routeTableKey(cfg, i) === name), a = at(was), b = at(now);
    // A new route for one thread takes that thread from the chat's own route.
    if (!a) return !!b && !!matchRoute(was, b);
    return !b || field === undefined || !gives(a[field as keyof Route], b[field as keyof Route]);
  }
  if (top === 'capabilities') return Object.hasOwn(was.capabilities, name!);
  if (top === 'defaults') return !(NO_RIGHTS.has(name!) || (['capabilities', 'deny', 'connectors'].includes(name!) && onlyGives(name!, was.defaults[name as 'deny'], now.defaults[name as 'deny'])));
  return true;
}

/** The profiles whose compiled files or sessions the changes reach. */
function reached(was: Config, now: Config, changes: TableChange[]): { compile: Set<string>; relaunch: Map<string, Relaunch>; launch: Set<string> } {
  // launch: what the CLI is started with changed, on the profile or on a route of it.
  const compile = new Set<string>(), launch = new Set<string>(), relaunch = new Map<string, Relaunch>();
  const mark = (name: string, how?: Relaunch) => {
    if (!Object.hasOwn(now.profiles, name)) return;
    compile.add(name);
    if (how) launch.add(name);
    if (how && Object.hasOwn(was.profiles, name)) relaunch.set(name, worse(relaunch.get(name), how));
  };
  const routeOf = (cfg: Config, key: string) => cfg.routes.find((_, i) => routeTableKey(cfg, i) === key);
  const gets = (cfg: Config, name: string) => { if (!Object.hasOwn(cfg.profiles, name)) return ''; const r = resolveProfile(cfg, name); return JSON.stringify([[...r.allowed], [...r.denied], connectorMode(cfg, name)]); };
  for (const c of changes) {
    const [top, name, field] = c.at;
    if (top === 'profiles') {
      if (field === undefined || !Object.hasOwn(was.profiles, name!)) { mark(name!); continue; }
      // A customer profile's launch takes its tools from its approve rules (brain/argv.ts, customerArgs).
      const launch = LAUNCH_PROFILE.has(field) || ((field === 'permissions' || field === 'permission_prompts') && now.profiles[name!]?.role === 'customer');
      mark(name!, !launch ? undefined : NO_RIGHTS.has(field) || onlyGives(field, was.profiles[name!]?.[field as keyof Profile], now.profiles[name!]?.[field as keyof Profile]) ? 'soft' : 'hard');
    } else if (top === 'routes') {
      // Which CLIs a profile is compiled for comes from its routes too. Its sessions are looked at chat by chat (chatChange).
      for (const r of [routeOf(was, name!), routeOf(now, name!)]) if (r) { mark(r.profile); if (field !== undefined && LAUNCH_ROUTE.has(field) && field !== 'profile') launch.add(r.profile); }
    } else if (top === 'capabilities') {
      const has = (cfg: Config, p: string) => { if (!Object.hasOwn(cfg.profiles, p)) return false; const r = resolveProfile(cfg, p); return r.allowed.has(name!) || r.denied.has(name!) || cfg.profiles[p]!.except.includes(name!); };
      for (const p of Object.keys(now.profiles)) if (has(was, p) || has(now, p)) mark(p, Object.hasOwn(was.capabilities, name!) ? 'hard' : 'soft');
    } else if (top === 'defaults' && ['capabilities', 'deny', 'connectors'].includes(name!)) {
      const k = name as 'capabilities';
      for (const p of Object.keys(now.profiles)) if (gets(was, p) !== gets(now, p)) mark(p, onlyGives(k, was.defaults[k], now.defaults[k]) ? 'soft' : 'hard');
    }
  }
  return { compile, relaunch, launch };
}

/** What a chat's route says to the CLI process, beside its profile. */
type LaunchRoute = { profile: string } & Partial<Pick<Route, 'backend' | 'model' | 'effort' | 'router' | 'tui' | 'bin' | 'backends' | 'plugins'>>;
const routeLaunch = (r: LaunchRoute) => [r.backend, r.tui, r.bin, r.backends, r.plugins];

/** What the change means for the session of one chat, given the route that took it before and the one that
 *  takes it now. `moved`: the chat has no route any more, or another profile's. */
export function chatChange(a: Applied, was: LaunchRoute | undefined, now: LaunchRoute | undefined): { how: Relaunch; moved: boolean } | undefined {
  if (!was) return undefined;
  if (!now || now.profile !== was.profile) return { how: 'hard', moved: true };
  let how = a.relaunch.get(now.profile);
  if (JSON.stringify(routeLaunch(was)) !== JSON.stringify(routeLaunch(now))) how = 'hard';
  else if (was.model !== now.model || was.effort !== now.effort || was.router !== now.router) how = worse(how, 'soft');
  return how && { how, moved: false };
}

/** Refused for a reason that may be said in the owner's chat as it is: no path, no id. `detail`: for the log.
 *  `plain`: the reason with no profile named, for an agent. */
export class ReloadError extends Error {
  constructor(message: string, readonly detail?: string, readonly plain = message) { super(message); }
}
/** A failed apply that could not put every file back: never said to have changed nothing. */
export class NotPutBack extends ReloadError {}
/** The table is not the one the plan was made from: it is shown again. */
export class ReloadChanged extends ReloadError {}

export interface ReloadPlan {
  /** What the owner has not accepted yet, as /restart lists it. */
  ask: string[];
  /** What differs from the running table and grants nothing, or is accepted already (`accepted`: on the host, by an owner). */
  free: { line: string; at: string[]; accepted: boolean }[];
  /** The names an owner knows from the table: a word that only looks like one is shown as such (table-list.ts). */
  names: string[];
  /** What cannot go in live, one line each, and the fields alone (no value: for whoever may not see it). */
  restart: string[];
  restartFields: string[];
  /** SHA-256 of the running table, the accepted one and the one on disk, whole: a yes is for these three and no other. */
  fingerprint: string;
}

export interface ReloadOpts {
  table: string;
  /** The daemon's live config: changed in place. */
  cfg: Config;
  instance?: string;
  home?: string;
  self?: (profile: string) => string;
  /** Does anything of this profile run now (the question OldSessions.end asks)? Its files are not compiled then (Applied.waiting). */
  busy?: ReadonlySet<string>;
}

export interface Applied {
  /** The table before, for what was routed where. */
  was: Config;
  changes: string[];
  added: string[];
  removed: string[];
  /** The profiles compiled again. */
  compiled: string[];
  /** The profiles whose files had to change and could not be compiled, in a table that may take something: they do not start until they are. */
  closed: string[];
  /** The profiles something of which ran: compiled once nothing does, or before a start; closed till then in a table that may take (LaunchGuard.waits). */
  waiting: string[];
  relaunch: Map<string, Relaunch>;
  /** For the daemon log: the compile's notes. */
  notes: string[];
  /** What the owner should look at: a profile that will not start, and what check-config says now and did not before. */
  problems: string[];
}

/** What /reload would do now. Writes nothing. */
export function planReload(o: ReloadOpts): ReloadPlan { return read(o).plan; }

function read(o: ReloadOpts): { plan: ReloadPlan; now: Config; live: TableChange[] } {
  const state = o.instance ?? INSTANCE_DIR;
  let now: Config, acc: Config | undefined;
  try { now = loadConfigText(readFileSync(o.table, 'utf8'), o.table); }
  catch (e) { throw new ReloadError('the routing table does not load', (e as Error).message); }
  try { acc = readAccepted(state); } catch (e) { throw new ReloadError('the accepted table cannot be read', (e as Error).message); }
  if (!acc) throw new ReloadError('there is no accepted table yet; restart Angelia once');
  const ask = tableDiff(acc, now).map((c) => c.line);
  const { live, restart } = classifyTable(o.cfg, now);
  // Every field that is not as the accepted copy has it, the free ones too.
  const open = new Set(tableDiff(acc, now, { free: true }).map((c) => c.at.join('\n')));
  const free = [...live, ...restart].filter((c) => !ask.includes(c.line)).map((c) => ({ line: c.line, at: c.at, accepted: !open.has(c.at.join('\n')) }));
  return {
    now, live,
    plan: {
      ask, free, names: [...new Set([acc, o.cfg, now].flatMap((x) => [...Object.keys(x.profiles), ...Object.keys(x.capabilities), ...Object.keys(x.plugins)]))], restart: restart.map((c) => `${c.line} (${c.why})`), restartFields: [...new Set(restart.map((c) => fieldOf(c)))],
      fingerprint: createHash('sha256').update([acc, o.cfg, now].map(canonical).join('\n')).digest('hex'),
    },
  };
}

/** A table as text that is the same whatever order its maps were written in: the list shows no order either. */
function canonical(x: unknown): string {
  return JSON.stringify(x, (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v));
}

/** The maps whose keys are names the owner chose: never told to an agent. */
const NAMED: Record<string, string> = { profiles: '<name>', routes: '<chat>', capabilities: '<name>', plugins: '<name>' };
/** The field of a change without its value, a chat's id or a name: `routes.<chat>.plugins`. */
function fieldOf(c: TableChange): string {
  const [top, name, ...rest] = c.at, as = NAMED[top!];
  return [top!, ...(name === undefined ? [] : as ? [as, ...rest.slice(0, 1)] : [name])].join('.');
}

/**
 * Take the table on disk as the accepted and the running one, while it is still the one `fingerprint` was
 * made of. All or nothing: the files of the touched profiles are compiled first, then the accepted copy is
 * written, and only then the config in memory changes; a failure before that puts every file back. Nothing
 * waits in here, so no message is handled between two of its steps. The caller has the owner's yes, or a
 * plan with nothing to ask.
 */
export function applyReload(o: ReloadOpts, fingerprint: string): Applied {
  return withTableLock(o.table, 'taking the table', () => {
    const state = o.instance ?? INSTANCE_DIR, home = o.home ?? homedir();
    const { plan, now, live } = read(o);
    if (plan.fingerprint !== fingerprint) throw new ReloadChanged('the routing table changed since it was shown');
    if (plan.restart.length) throw new ReloadError('some of the changes need a restart');
    const was: Config = { ...o.cfg, profiles: { ...o.cfg.profiles }, routes: [...o.cfg.routes], capabilities: { ...o.cfg.capabilities }, defaults: { ...o.cfg.defaults } };
    const { compile, relaunch, launch } = reached(was, now, live);
    const added = Object.keys(now.profiles).filter((n) => !Object.hasOwn(was.profiles, n)), removed = Object.keys(was.profiles).filter((n) => !Object.hasOwn(now.profiles, n));
    const opts = { self: o.self, stateDir: state, home };
    const undo: { name: string; back: () => string[] }[] = [], compiled: string[] = [], closed: string[] = [], waiting: string[] = [], notes: string[] = [], problems: string[] = [];
    withCompileLock(state, () => {
      try {
        const plans: ProfilePlan[] = [];
        // An agent can put a file in the way of its own compile. In a table that may take anything from anyone that
        // stops nothing: a profile whose files had to change does not start until they are compiled. In one that
        // provably only gives, nothing is taken, and the owner clears the way first.
        const takes = live.some((c) => mayTake(c, was, now));
        const close = (name: string, why: string) => {
          undo.push({ name, back: keepCompiled(now, name, state) });
          closeGuard(state, name, now.profiles[name]!.cwd, 'the table went live and its files could not be compiled for it');
          closed.push(name);
          // What runs has the files as they were, whichever way they are behind.
          if (Object.hasOwn(was.profiles, name)) relaunch.set(name, 'hard');
          problems.push(`${name} does not start until angelia compile ${name} --write works: ${why}`);
        };
        for (const name of compile) {
          let pl: ProfilePlan | undefined;
          // Busy as OldSessions.end asks it (ReloadOpts.busy), or by its files: a sandboxed command has an empty one there.
          const busy = Object.hasOwn(was.profiles, name) && (!!o.busy?.has(name) || !!placeholderIn(was.profiles[name]!.cwd));
          try {
            pl = planProfile(now, name, opts);
            // Only that empty file in the way of a busy one: it waits. Any other failure as before, busy or not (review M3).
            if (pl.conflicts.length && !(busy && pl.conflicts.every((c) => c.startsWith(EMPTY_FILE)))) throw new ReloadError(`the files of profile ${name} cannot be compiled (${pl.conflicts.length} conflict${pl.conflicts.length > 1 ? 's' : ''}; angelia compile ${name} on the host lists them)`, pl.conflicts.join('; '), 'the files of a profile cannot be compiled');
          } catch (e) {
            if (!takes) throw e;
            const why = e instanceof ReloadError ? e.detail! : (e as Error).message;
            // Nothing the CLI holds changed, and the files are what the last compile wrote: they still fit.
            const fits = Object.hasOwn(was.profiles, name) && !launch.has(name) && !pl?.changes.some((c) => !pl!.stateOnly.includes(c)) && !launchCheck(now, name, state, home).length;
            if (fits) problems.push(`${name}: its files cannot be compiled, and did not have to change: ${why}`); else close(name, why);
            continue;
          }
          const real = pl.changes.filter((c) => !pl.stateOnly.includes(c));
          if (!real.length && !launchCheck(now, name, state, home).length) continue;
          // Not compiled while anything of it runs (LaunchGuard.waits); closed till then when its own change or plan takes something (M1, M2).
          const own = busy && (relaunch.get(name) === 'hard' || real.some((c) => !GIVES.test(c)));
          if (busy) { undo.push({ name, back: closeGuard(state, name, now.profiles[name]!.cwd, own ? WAITS : undefined, true) }); waiting.push(name); relaunch.set(name, own ? 'hard' : worse(relaunch.get(name), 'soft')); continue; }
          plans.push(pl);
          // Files behind the table (an edit accepted earlier, never compiled): the session has the old ones.
          // Only a deny that is gone (another profile was removed) takes nothing away.
          if (real.length && Object.hasOwn(was.profiles, name) && !relaunch.has(name)) relaunch.set(name, real.every((c) => /^- (deny|sandbox denyRead) /.test(c)) ? 'soft' : 'hard');
        }
        for (const pl of plans) {
          const back = keepCompiled(now, pl.profile, state);
          try { pl.apply(); } catch (e) {
            const left = back();
            if (left.length || !takes) { undo.push({ name: pl.profile, back }); throw e; }
            close(pl.profile, (e as Error).message);
            continue;
          }
          undo.push({ name: pl.profile, back });
          compiled.push(pl.profile);
          notes.push(...pl.notes.map((n) => `${pl.profile}: ${n}`));
          const no = launchCheck(now, pl.profile, state, home);
          if (no.length) problems.push(`${pl.profile} will not start: ${no.join('; ')}`);
        }
        // A new profile's folder is closed to every other one, whose rules name it (onboard.ts does the same).
        // One whose files cannot take it is no reason to stop: its next start tries again, and is refused without it (launch-guard.ts).
        if (added.length || compiled.length) for (const name of Object.keys(now.profiles)) {
          if (compiled.includes(name) || closed.includes(name) || waiting.includes(name)) continue;
          try { const r = refreshFloor(now, name, state, home); undo.push({ name, back: () => { r.undo(); return []; } }); }
          catch (e) { problems.push(`${name}: its deny rules could not be brought up to date, so it may not start: ${(e as Error).message}`); }
        }
        writeAccepted(now, state);
      } catch (e) {
        // Still under the lock: no other compile writes between a failure and its undo.
        const left = undo.reverse().flatMap((u) => { try { return u.back().map((x) => `${u.name}: ${x}`); } catch (x) { return [`${u.name}: ${(x as Error).message}`]; } });
        if (left.length) throw new NotPutBack('the new table was not taken, but some compiled files could not be put back as they were', `${(e as Error).message}${e instanceof ReloadError && e.detail ? `: ${e.detail}` : ''}; not put back: ${left.join('; ')}`);
        throw e;
      }
    }, DAEMON_LOCK_WAIT_MS);
    // From here on nothing can fail. The same objects are filled again: every part of the daemon holds them.
    refill(o.cfg.profiles, now.profiles);
    refill(o.cfg.capabilities, now.capabilities);
    refill(o.cfg.defaults, now.defaults);
    o.cfg.routes.splice(0, o.cfg.routes.length, ...now.routes);
    if (now.onboard) o.cfg.onboard = now.onboard; else delete o.cfg.onboard;
    const ws = workspaceDir(state), before = safely(() => configWarnings(was, ws)) ?? [];
    problems.push(...(safely(() => configWarnings(o.cfg, ws)) ?? []).filter((w) => !before.includes(w)).map((w) => `config warning: ${w}`));
    return { was, changes: live.map((c) => c.line), added, removed, compiled, closed, waiting, relaunch, notes, problems };
  });
}

const safely = <T>(f: () => T): T | undefined => { try { return f(); } catch { return undefined; } };

/** `into` becomes a copy of `from`, key by key; a value that is the same stays the same object. */
function refill(into: Record<string, any>, from: Record<string, any>): void {
  for (const k of Object.keys(into)) if (!Object.hasOwn(from, k)) delete into[k];
  for (const [k, v] of Object.entries(from)) if (JSON.stringify(into[k]) !== JSON.stringify(v)) into[k] = v;
}
