import { effectiveProfile, type Config, type Profile, type Route } from '../instance/config/schema.js';
import type { Inbound } from './types.js';
import { parseSessionKey } from './types.js';
import { matchRoute } from './router/match.js';
import type { SessionMap } from './session/map.js';
import type { RecentLog } from './session/recent.js';
import { locateBin, profileBin, type BackendName } from '../brain/index.js';
import { agyCatalogFromIds, catalog as askCatalog, effortsFor, LABELS, type Catalog } from '../brain/catalog.js';
import type { ChildEnv } from './env.js';
import type { BrainPool } from './brain-pool.js';
import type { ResolvedRoute } from '../plugin/types.js';
import type { Switched } from '../instance/switch-backend.js';

/** The backends /backend offers. */
const SWITCHABLE: BackendName[] = ['claude-code', 'grok', 'codex', 'pi', 'agy'];
/** What a profile gives up on agy, said when /backend agy switches to it (ADR 0017). */
export const AGY_LACKS = 'agy lacks, next to Claude Code: tmux mode (tui: true), chrome: true, the prompt cache, and permission asks for the work of its subagents, swarms, workflows and schedules (they run unasked; each use is logged).';
/** The limit of agy's sandbox, said with AGY_LACKS (red team round 2, docs/security.md). */
export const AGY_TOKEN_NOTE = 'One limit to know: agy must read its own sign-in file, a copy of your Google sign-in for agy (an access token and a long-lived refresh token, for the access Antigravity asked when you signed in), and the network stays open, so a command agy runs can read that token and send it anywhere. Sign out of agy (or revoke it in your Google account) if a profile on agy may have been misused.';
/** How long a CLI's model list is reused before it is asked again. */
const CATALOG_MS = 10 * 60_000;
/** A /backend that failed: nothing changed, and the reason is in the daemon log only. */
export const BACKEND_FAILED_LINE = 'Nothing changed: the backend could not be switched. The daemon log says why; try again in a moment.';

/** The executable profile `p` would run on CLI `b`: its own `bin` on its CLI; on another, the one /backend
 *  kept under `backends.<cli>.bin` when the profile last left that CLI (switch-backend.ts), else the
 *  default name. A CLI reachable only through that kept path would otherwise count as not installed. */
export function backendBin(p: Profile, b: BackendName): string {
  return b === p.backend ? profileBin(p) : profileBin({ ...p, backend: b, bin: p.backends?.[b]?.bin });
}

/** Executable profile `p` (optionally overridden by `r`) would run on CLI `b`. */
export function routeBackendBin(p: Profile, r: ResolvedRoute | undefined, b: BackendName): string {
  if (r?.backend === undefined) return backendBin(p, b);
  const eff = effectiveProfile(p, r);
  return b === eff.backend ? profileBin(eff) : profileBin({ ...p, backend: b, bin: r.backends?.[b]?.bin });
}

/** What /model, /effort and /backend need of the orchestrator. */
export interface CommandHost {
  cfg: Config;
  map: SessionMap;
  pool: BrainPool;
  recent: RecentLog;
  briefs: Map<string, string>;
  opts: {
    bins?: Partial<Record<BackendName, string>>;
    env?: NodeJS.ProcessEnv;
    catalog?: typeof askCatalog;
    switchBackend?: (profile: string, backend: BackendName, route?: Pick<Route, 'platform' | 'chat' | 'thread'>) => Switched | Promise<Switched>;
  };
  routeOf(key: string): ResolvedRoute | undefined;
  profileFor(key: string): Profile | undefined;
  binFor(profile: Profile): string | undefined;
  childEnv(profileName: string): ChildEnv;
  reply(i: Inbound, text: string): Promise<void>;
  log(line: string): void;
  onBackendSwitch?(keys: string[], from: BackendName, to: BackendName, sender: string, sourceKey: string): Promise<string[] | void> | string[] | void;
}

/** /model, /effort and /backend command handlers and CLI model catalog cache. */
export class ChatCommands {
  private readonly catalogs = new Map<string, { at: number; c: Catalog }>();

  constructor(private readonly h: CommandHost) {}

  /** The backend's catalog, asked of the CLI at most every ten minutes. Kept per profile: a CLI lists
   *  the models its keys reach, and each profile is given its own keys. */
  async catalogFor(profileName: string, key?: string): Promise<Catalog> {
    const p = (key ? this.h.profileFor(key) : undefined) ?? this.h.cfg.profiles[profileName];
    return this.catalogForBackend(profileName, p.backend, key);
  }

  /** Cached catalog lookup for a specific backend on `(profileName, key)`, reusing live `agy` models and `CATALOG_MS`. */
  async catalogForBackend(profileName: string, backend: BackendName, key?: string): Promise<Catalog> {
    const base = this.h.cfg.profiles[profileName];
    const route = key ? this.h.routeOf(key) : undefined;
    const eff = (key ? this.h.profileFor(key) : undefined) ?? base;
    const bin = this.h.opts.bins?.[backend]
      ?? (eff && backend === eff.backend
        ? this.h.binFor(eff)
        : base
          ? locateBin(routeBackendBin(base, route, backend), this.h.opts.env ?? process.env)
          : undefined);
    const k = `${profileName} ${backend} ${bin ?? ''}`;
    if (backend === 'agy' && key) {
      const b = this.h.pool.brains.get(key) ?? this.h.pool.parked.get(key);
      const ids = (b as { availableModels?: string[] } | undefined)?.availableModels;
      if (ids?.length) { const c = agyCatalogFromIds(ids); this.catalogs.set(k, { at: Date.now(), c }); return c; }
    }
    const hit = this.catalogs.get(k);
    if (hit && Date.now() - hit.at < CATALOG_MS) return hit.c;
    const c = await (this.h.opts.catalog ?? askCatalog)(backend, bin, this.h.childEnv(profileName).env);
    if (c.models.length) this.catalogs.set(k, { at: Date.now(), c });
    return c;
  }

  /** What this chat runs with now, and where that comes from. */
  private current(key: string, profileName: string, what: 'model' | 'effort'): { value?: string; from: string } {
    const row = this.h.map.getActive(key);
    if (row?.[what]) return { value: row[what], from: 'this session' };
    const route = this.h.routeOf(key);
    if (route?.[what]) return { value: route[what], from: 'this chat' };
    const eff = this.h.profileFor(key) ?? this.h.cfg.profiles[profileName];
    const v = eff?.[what];
    return v ? { value: v, from: `profile ${profileName}` } : { from: 'default' };
  }

  async modelCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> {
    const p = this.h.profileFor(key) ?? this.h.cfg.profiles[profileName];
    const c = await this.catalogFor(profileName, key);
    const cli = LABELS[p.backend];
    if (!value) {
      const cur = this.current(key, profileName, 'model');
      const def = c.models.find((m) => m.isDefault)?.id;
      const now = cur.value ? `${cur.value} (${cur.from})` : `${cli}'s default${def ? `, ${def}` : ''}`;
      const list = c.models.length ? c.models.map((m) => `• ${m.id}${m.isDefault ? ' (default)' : ''}`).join('\n') : `(${cli} did not list its models)`;
      return this.h.reply(i, [`Model: ${now}`, '', `${cli} models:`, list, ...(c.note ? [c.note] : []), '', 'Set for this session: /model <name>. Back to the profile\'s: /model default'].join('\n'));
    }
    const clear = /^(default|reset|none)$/i.test(value);
    let effort: string | undefined;
    if (p.backend === 'agy' && !clear) {
      const m = /^(.+)-(low|medium|high|xhigh)$/.exec(value);
      if (m && (c.anyModel || c.models.some((x) => x.id === m[1]))) { value = m[1]; effort = m[2]; }
    }
    if (!clear && !c.anyModel && !c.models.some((m) => m.id === value)) {
      return this.h.reply(i, `${cli} has no model ${value}. Choose one of: ${c.models.map((m) => m.id).join(', ')}.`);
    }
    if (effort) {
      const { levels } = effortsFor(c, value);
      if (!levels.includes(effort)) return this.h.reply(i, `${cli} has no ${value} at effort ${effort}. Its efforts: ${levels.join(', ')}.`);
    }
    this.h.map.ensureActive(key, '', p.backend);
    this.h.map.setOverride(key, { model: clear ? null : value, ...(effort ? { effort } : {}) });
    await this.h.pool.dropBrain(key);
    return this.h.reply(i, clear ? 'model back to the profile default.' : `model set to ${value}${effort ? ` at effort ${effort}` : ''} for this session.`);
  }

  async effortCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> {
    const p = this.h.profileFor(key) ?? this.h.cfg.profiles[profileName];
    const c = await this.catalogFor(profileName, key);
    const model = this.current(key, profileName, 'model').value;
    const { levels, defaultLevel } = effortsFor(c, model);
    const forWhat = model ?? c.models.find((m) => m.isDefault)?.id ?? `${LABELS[p.backend]}'s default model`;
    if (!value) {
      const cur = this.current(key, profileName, 'effort');
      const list = levels.map((l) => `${l}${l === defaultLevel ? ' (default)' : ''}`).join(', ');
      return this.h.reply(i, [`Effort: ${cur.value ? `${cur.value} (${cur.from})` : `the default${defaultLevel ? `, ${defaultLevel}` : ''}`}`, `Levels for ${forWhat}: ${list}`, '', 'Set for this session: /effort <level>. Back to the profile\'s: /effort default'].join('\n'));
    }
    const clear = /^(default|reset|none)$/i.test(value);
    const level = value.toLowerCase();
    if (!clear && !levels.includes(level)) return this.h.reply(i, `effort for ${forWhat} is one of ${levels.join(', ')}, or default.`);
    this.h.map.ensureActive(key, '', p.backend);
    this.h.map.setOverride(key, { effort: clear ? null : level });
    await this.h.pool.dropBrain(key);
    return this.h.reply(i, clear ? 'effort back to the profile default.' : `effort set to ${level} for this session.`);
  }

  async backendCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> {
    const p = this.h.cfg.profiles[profileName];
    const route = this.h.routeOf(key);
    const routeScoped = route?.backend !== undefined;
    const eff = effectiveProfile(p, route);
    const cur = eff.backend;
    const installed = (b: BackendName) => !!(this.h.opts.bins?.[b] ?? locateBin(routeBackendBin(p, route, b), this.h.opts.env ?? process.env));
    const others = routeScoped ? 0 : this.h.cfg.routes.filter((r) => r.profile === profileName && r.backend === undefined).length - 1;
    if (!value) {
      const rows = SWITCHABLE.map((b) => `• ${b} (${LABELS[b]})${b === cur ? ' — now' : installed(b) ? '' : ' — not installed'}`);
      const head = routeScoped
        ? `Backend of this chat: ${cur} (${LABELS[cur]}) (profile ${profileName} stays on ${LABELS[p.backend]})`
        : `Backend of profile ${profileName}: ${cur} (${LABELS[cur]})`;
      const foot = routeScoped
        ? `Switch: /backend <name>. It changes this chat only and starts a fresh session; other chats on ${profileName} stay as they are.`
        : `Switch: /backend <name>. It changes the profile${others > 0 ? ` for all ${others + 1} chats that use it` : ''} and starts a fresh session.`;
      return this.h.reply(i, [head, '', ...rows, '', foot].join('\n'));
    }
    const b = value.toLowerCase() as BackendName;
    if (!SWITCHABLE.includes(b)) return this.h.reply(i, `No backend ${value}. Choose one of: ${SWITCHABLE.join(', ')}.`);
    if (b === cur) return this.h.reply(i, routeScoped ? `This chat already runs on ${LABELS[b]}.` : `Profile ${profileName} already runs on ${LABELS[b]}.`);
    if (!installed(b)) return this.h.reply(i, `${LABELS[b]} is not installed on this computer, so nothing changed.`);
    if (!this.h.opts.switchBackend) return this.h.reply(i, 'This daemon cannot change the routing table. Edit backend in routing.yaml, then angelia compile and angelia restart.');
    const from = cur;
    const isCorePlatform = route?.platform === 'whatsapp' || route?.platform === 'telegram';
    if (routeScoped && !isCorePlatform) return this.h.reply(i, 'This virtual platform chat cannot switch backend via /backend.');
    const targetRoute = routeScoped && isCorePlatform
      ? { platform: route!.platform as Route['platform'], chat: route!.chat, ...(route!.thread !== undefined ? { thread: route!.thread } : {}) }
      : undefined;
    let done: Switched;
    try { done = await this.h.opts.switchBackend(profileName, b, targetRoute); }
    catch (e) {
      this.h.log(`backend switch failed key=${key} profile=${profileName} to=${b} ${(e as Error).message}`);
      return this.h.reply(i, BACKEND_FAILED_LINE);
    }
    this.h.log(`backend switched key=${key} profile=${profileName}${routeScoped ? ' scope=route' : ''} to=${b} sender=${i.sender}`);
    const sameRoute = (mr: Route | undefined) => !!mr && mr.platform === route!.platform && mr.chat === route!.chat && (mr.thread ?? undefined) === (route!.thread ?? undefined);
    const affected = (k: string): boolean => {
      const mr = matchRoute(this.h.cfg, parseSessionKey(k));
      if (!mr || mr.profile !== profileName) return false;
      return routeScoped ? sameRoute(mr) : mr.backend === undefined;
    };
    for (const k of new Set([...this.h.pool.brains.keys(), ...this.h.pool.parked.keys()])) {
      if (affected(k)) await this.h.pool.dropBrain(k);
    }
    for (const k of this.h.map.keys()) {
      if (affected(k) && !this.h.map.getActive(k)?.started) this.h.map.setOverride(k, { model: null, effort: null });
    }
    const resetKeys = [...new Set([key, ...[...this.h.map.keys()].filter(affected)])];
    const row = this.h.map.startNew(key, '', b);
    const hookNotes = (await this.h.onBackendSwitch?.(resetKeys, from, b, i.sender, key)) ?? [];
    if (this.h.cfg.defaults.session_brief) {
      for (const k of this.h.recent.keys()) {
        if (!affected(k)) continue;
        if (this.h.recent.of(k).length) this.h.briefs.set(k, `the ${routeScoped ? 'chat' : 'profile'} moved from ${LABELS[from]} to ${LABELS[b]} (/backend)`);
      }
    }
    const scopeLabel = routeScoped ? `this chat's route` : 'the profile';
    return this.h.reply(i, [
      routeScoped
        ? `This chat now runs on ${LABELS[b]} (profile ${profileName} stays on ${LABELS[p.backend]}). New session ${row.id.slice(0, 8)} started.${this.h.briefs.has(key) ? ' Its first turn gets the last messages of this chat as a brief.' : ''}`
        : `Profile ${profileName} now runs on ${LABELS[b]}. New session ${row.id.slice(0, 8)} started.${this.h.briefs.has(key) ? ' Its first turn gets the last messages of this chat as a brief.' : ''}`,
      ...(done.removed.length ? [`Taken off ${scopeLabel}, they belonged to ${LABELS[from]}: ${done.removed.join(', ')}.`] : []),
      ...(done.restored.length ? [`Put back on ${scopeLabel}, as it was on ${LABELS[b]} before: ${done.restored.join(', ')}.`] : []),
      ...(others > 0 ? [`${others} other chat${others > 1 ? 's on this profile switch' : ' on this profile switches'} at their next message.`] : []),
      ...(b === 'pi' ? ['Pick a model with /model: pi\'s own default may be a provider with no login here.'] : []),
      ...(b === 'agy' ? [AGY_LACKS, AGY_TOKEN_NOTE] : []),
      ...done.notes.map((n) => `Note: ${n}`),
      ...hookNotes.map((n) => `Note: ${n}`),
    ].join('\n'));
  }
}
