import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { configWarnings, loadConfigText } from './config/load.js';
import type { Config, Profile, Route } from './config/schema.js';
import { DAEMON_LOCK_WAIT_MS, withTableLock } from './init.js';
import { INSTANCE_DIR, workspaceDir } from './instance.js';
import { readAccepted, routeTableKey, tableDiff, writeAccepted, type TableChange } from './accepted.js';
import { launchCheck, mcpSettingsFile, planProfile, readRecord, RECORD, refreshFloors, withCompileLock, type ProfilePlan } from '../capabilities/compile.js';
import { allCapabilityEnv, connectorMode, resolveProfile } from '../capabilities/resolve.js';
import { enabledPluginIds } from '../plugin/config.js';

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

/** The profiles whose compiled files or sessions the changes reach. */
function reached(was: Config, now: Config, changes: TableChange[]): { compile: Set<string>; relaunch: Map<string, Relaunch> } {
  const compile = new Set<string>(), relaunch = new Map<string, Relaunch>();
  const mark = (name: string, how?: Relaunch) => {
    if (!Object.hasOwn(now.profiles, name)) return;
    compile.add(name);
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
      for (const r of [routeOf(was, name!), routeOf(now, name!)]) if (r) mark(r.profile);
    } else if (top === 'capabilities') {
      const has = (cfg: Config, p: string) => { if (!Object.hasOwn(cfg.profiles, p)) return false; const r = resolveProfile(cfg, p); return r.allowed.has(name!) || r.denied.has(name!) || cfg.profiles[p]!.except.includes(name!); };
      for (const p of Object.keys(now.profiles)) if (has(was, p) || has(now, p)) mark(p, Object.hasOwn(was.capabilities, name!) ? 'hard' : 'soft');
    } else if (top === 'defaults' && ['capabilities', 'deny', 'connectors'].includes(name!)) {
      const k = name as 'capabilities';
      for (const p of Object.keys(now.profiles)) if (gets(was, p) !== gets(now, p)) mark(p, onlyGives(k, was.defaults[k], now.defaults[k]) ? 'soft' : 'hard');
    }
  }
  return { compile, relaunch };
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

/** Refused for a reason that may be said in the chat as it is: no path, no id. */
export class ReloadError extends Error {
  constructor(message: string, readonly detail?: string) { super(message); }
}
/** The table is not the one the plan was made from: it is shown again. */
export class ReloadChanged extends ReloadError {}

export interface ReloadPlan {
  /** What the owner has not accepted yet, as /restart lists it. */
  ask: string[];
  /** What differs from the running table and needs no yes: the free fields, or accepted already on the host. */
  free: string[];
  /** What cannot go in live, one line each, and the fields alone (no value: for whoever may not see it). */
  restart: string[];
  restartFields: string[];
  /** Of the running table, the accepted one and the one on disk, whole: a yes is for these three and no other. */
  fingerprint: string;
}

export interface ReloadOpts {
  table: string;
  /** The daemon's live config: changed in place. */
  cfg: Config;
  instance?: string;
  home?: string;
  self?: (profile: string) => string;
}

export interface Applied {
  /** The table before, for what was routed where. */
  was: Config;
  changes: string[];
  added: string[];
  removed: string[];
  /** The profiles compiled again. */
  compiled: string[];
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
  const free = [...live, ...restart].map((c) => c.line).filter((l) => !ask.includes(l));
  return {
    now, live,
    plan: {
      ask, free, restart: restart.map((c) => `${c.line} (${c.why})`), restartFields: [...new Set(restart.map((c) => fieldOf(c)))],
      fingerprint: createHash('sha256').update([acc, o.cfg, now].map((x) => JSON.stringify(x)).join('\n')).digest('hex').slice(0, 16),
    },
  };
}

/** The field of a change without its value, a chat's id or a profile's name: `routes.<chat>.plugins`. */
function fieldOf(c: TableChange): string {
  const [top, , ...rest] = c.at;
  return top === 'profiles' ? ['profiles.<name>', ...rest.slice(0, 1)].join('.') : top === 'routes' ? ['routes.<chat>', ...rest.slice(0, 1)].join('.') : c.at.slice(0, 2).join('.');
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
    const { compile, relaunch } = reached(was, now, live);
    const added = Object.keys(now.profiles).filter((n) => !Object.hasOwn(was.profiles, n)), removed = Object.keys(was.profiles).filter((n) => !Object.hasOwn(now.profiles, n));
    const opts = { self: o.self, stateDir: state, home };
    const undo: (() => void)[] = [], compiled: string[] = [], notes: string[] = [], problems: string[] = [];
    try {
      withCompileLock(state, () => {
        const plans: ProfilePlan[] = [];
        for (const name of compile) {
          const pl = planProfile(now, name, opts);
          if (pl.conflicts.length) throw new ReloadError(`the files of profile ${name} cannot be compiled (${pl.conflicts.length} conflict${pl.conflicts.length > 1 ? 's' : ''}; angelia compile ${name} on the host lists them)`, pl.conflicts.join('; '));
          const real = pl.changes.filter((c) => !pl.stateOnly.includes(c));
          if (!real.length && !launchCheck(now, name, state, home).length) continue;
          plans.push(pl);
          // Files behind the table (an edit accepted earlier, never compiled): the session has the old ones.
          // Only a deny that is gone (another profile was removed) takes nothing away.
          if (real.length && Object.hasOwn(was.profiles, name) && !relaunch.has(name)) relaunch.set(name, real.every((c) => /^- (deny|sandbox denyRead) /.test(c)) ? 'soft' : 'hard');
        }
        for (const pl of plans) {
          undo.push(keepFiles(now, pl.profile, state, () => { if (Object.hasOwn(was.profiles, pl.profile)) planProfile(was, pl.profile, opts).apply(); }));
          pl.apply();
          compiled.push(pl.profile);
          notes.push(...pl.notes.map((n) => `${pl.profile}: ${n}`));
          const no = launchCheck(now, pl.profile, state, home);
          if (no.length) problems.push(`${pl.profile} will not start: ${no.join('; ')}`);
        }
        // A new profile's folder is closed to every other one, whose rules name it (onboard.ts does the same).
        if (added.length || compiled.length) { const floors = refreshFloors(now, compiled, state, home); undo.push(() => floors.undo()); }
        writeAccepted(now, state);
      }, DAEMON_LOCK_WAIT_MS);
    } catch (e) {
      for (const u of undo.reverse()) try { u(); } catch (x) { (e as Error).message += ` (and a file was not put back: ${(x as Error).message})`; }
      throw e;
    }
    // From here on nothing can fail. The same objects are filled again: every part of the daemon holds them.
    refill(o.cfg.profiles, now.profiles);
    refill(o.cfg.capabilities, now.capabilities);
    refill(o.cfg.defaults, now.defaults);
    o.cfg.routes.splice(0, o.cfg.routes.length, ...now.routes);
    if (now.onboard) o.cfg.onboard = now.onboard; else delete o.cfg.onboard;
    const ws = workspaceDir(state), before = safely(() => configWarnings(was, ws)) ?? [];
    problems.push(...(safely(() => configWarnings(o.cfg, ws)) ?? []).filter((w) => !before.includes(w)).map((w) => `config warning: ${w}`));
    return { was, changes: live.map((c) => c.line), added, removed, compiled, relaunch, notes, problems };
  });
}

const safely = <T>(f: () => T): T | undefined => { try { return f(); } catch { return undefined; } };

/** `into` becomes a copy of `from`, key by key; a value that is the same stays the same object. */
function refill(into: Record<string, any>, from: Record<string, any>): void {
  for (const k of Object.keys(into)) if (!Object.hasOwn(from, k)) delete into[k];
  for (const [k, v] of Object.entries(from)) if (JSON.stringify(into[k]) !== JSON.stringify(v)) into[k] = v;
}

/** Remember what a compile of this profile writes; the function returned puts it back. `again`: the compile
 *  of the old table, for what is not a plain file (a skill's link); the files then get their old bytes. */
function keepFiles(cfg: Config, name: string, state: string, again: () => void): () => void {
  const cwd = cfg.profiles[name]!.cwd;
  const files = [join(cwd, '.claude', 'settings.json'), join(cwd, '.mcp.json'), join(cwd, 'CLAUDE.md'), join(cwd, RECORD),
    join(state, 'compiled', `${encodeURIComponent(name)}.json`), mcpSettingsFile(state, name)];
  const kept = files.map((f) => { try { return { f, mode: lstatSync(f).mode & 0o777, text: readFileSync(f) }; } catch { return { f, text: undefined, mode: 0o600 }; } });
  const linkDirs = [join(cwd, '.claude', 'skills'), join(cwd, '.agents', 'skills')];
  const links = new Set(linkDirs.flatMap((d) => (safely(() => readdirSync(d)) ?? []).map((n) => join(d, n))));
  return () => {
    const made = Object.keys(readRecord(cwd)?.links ?? {});
    try { again(); } catch { /* the bytes below are what counts */ }
    for (const d of linkDirs) for (const n of made) { const at = join(d, n); if (!links.has(at) && safely(() => lstatSync(at).isSymbolicLink())) rmSync(at, { force: true }); }
    for (const k of kept) {
      if (k.text === undefined) { if (existsSync(k.f)) rmSync(k.f, { force: true }); continue; }
      if (safely(() => readFileSync(k.f).equals(k.text!))) continue;
      mkdirSync(dirname(k.f), { recursive: true });
      rmSync(k.f, { force: true });
      writeFileSync(k.f, k.text, { mode: k.mode, flag: 'wx' });
    }
  };
}
