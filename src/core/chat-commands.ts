import { effectiveProfile, type Config, type Profile, type Route } from '../instance/config/schema.js';
import type { Inbound } from './types.js';
import { parseSessionKey } from './types.js';
import { matchRoute } from './router/match.js';
import type { SessionMap } from './session/map.js';
import { withOverrides } from './session/map.js';
import type { RecentLog } from './session/recent.js';
import { locateBin, profileBin, type BackendName } from '../brain/index.js';
import { AGY_DEFAULT_MODEL } from '../brain/argv.js';
import { agyCatalogFromIds, catalog as askCatalog, effortsFor, LABELS, type Catalog } from '../brain/catalog.js';
import {
  agyOrchestrators,
  catalogAutoModels,
  claudeTier,
  isAgyOrchestrator,
  NATIVE_AUTO_MODEL,
  parseClaudeRouterSpec,
  resolveAgyOrchestratorChoice,
  resolveAgyRouterModel,
  resolveCatalogAutoModel,
  resolveClaudeRouter,
} from '../brain/native-router.js';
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

  private currentRouter(key: string, profileName: string): { value?: boolean | string; from: string } {
    const row = this.h.map.getActive(key);
    if (row?.router !== undefined) return { value: row.router, from: 'this session' };
    const route = this.h.routeOf(key);
    if (route?.router !== undefined) return { value: route.router, from: 'this chat' };
    const eff = this.h.profileFor(key) ?? this.h.cfg.profiles[profileName];
    const v = eff?.router;
    return v !== undefined ? { value: v, from: `profile ${profileName}` } : { from: 'default' };
  }

  private hasTableRouter(key: string, profileName: string): boolean {
    const route = this.h.routeOf(key);
    if (route?.router !== undefined) return true;
    const eff = this.h.profileFor(key) ?? this.h.cfg.profiles[profileName];
    return eff?.router !== undefined;
  }

  async modelCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> {
    const p = this.h.profileFor(key) ?? this.h.cfg.profiles[profileName];
    const c = await this.catalogFor(profileName, key);
    const cli = LABELS[p.backend];
    if (!value) {
      const cur = this.current(key, profileName, 'model');
      const curRouter = this.currentRouter(key, profileName);
      const def = c.models.find((m) => m.isDefault)?.id;
      let now = cur.value ? `${cur.value} (${cur.from})` : `${cli}'s default${def ? `, ${def}` : ''}`;
      if (p.backend === 'claude-code') {
        const resolved = resolveClaudeRouter(cur.value, curRouter.value);
        if (resolved.active && (resolved.model !== cur.value || resolved.advisor)) {
          now = `${resolved.model ?? `${cli}'s default`} (advisor: ${resolved.advisor}, via /router)`;
        }
      } else if (p.backend === 'agy') {
        const effModel = resolveAgyRouterModel(cur.value, curRouter.value, c.models.map((m) => m.id));
        if (curRouter.value && effModel && isAgyOrchestrator(effModel)) {
          now = `${effModel} (via /router)`;
        }
      } else if (typeof curRouter.value === 'string' && NATIVE_AUTO_MODEL.test(curRouter.value)) {
        now = `${curRouter.value} (via /router)`;
      }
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
    if (effort && p.backend === 'agy' && isAgyOrchestrator(value)) {
      return this.h.reply(i, `Effort does not apply to Antigravity Orchestrator (${value}); its planner and executor manage effort internally.`);
    }
    if (effort) {
      const { levels } = effortsFor(c, value);
      if (!levels.includes(effort)) return this.h.reply(i, `${cli} has no ${value} at effort ${effort}. Its efforts: ${levels.join(', ')}.`);
    }
    let routerNote = '';
    let routerPatch: { router?: string | false | null } = {};
    if (!clear) {
      const curRouter = this.currentRouter(key, profileName);
      const tableRouter = this.hasTableRouter(key, profileName);
      if (p.backend === 'claude-code') {
        const baseModel = this.current(key, profileName, 'model').value;
        const resolved = resolveClaudeRouter(baseModel, curRouter.value);
        if (resolved.active && resolved.advisor) {
          const newTier = claudeTier(value);
          const advTier = claudeTier(resolved.advisor);
          if (newTier !== undefined && advTier !== undefined && newTier > advTier) {
            routerPatch = { router: tableRouter ? false : null };
            routerNote = ` (router turned off: ${resolved.advisor} cannot advise ${value})`;
          } else if (
            curRouter.value === true
            || (typeof curRouter.value === 'string' && curRouter.value.includes('+'))
            || resolveClaudeRouter(value, curRouter.value).model !== value
          ) {
            const keepAdvisor = resolveClaudeRouter(value, resolved.advisor).model === value
              ? resolved.advisor
              : `${value}+${resolved.advisor}`;
            const check = parseClaudeRouterSpec(keepAdvisor);
            if ('error' in check) {
              routerPatch = { router: tableRouter ? false : null };
              routerNote = ` (router turned off: ${resolved.advisor} cannot be paired with ${value})`;
            } else {
              routerPatch = { router: keepAdvisor };
              routerNote = ` (router advisor stays ${resolved.advisor})`;
            }
          }
        }
      } else if (p.backend === 'agy') {
        if (curRouter.value) {
          routerPatch = { router: isAgyOrchestrator(value) ? value : (tableRouter ? false : null) };
        }
      } else if (curRouter.value) {
        routerPatch = { router: NATIVE_AUTO_MODEL.test(value) ? value : (tableRouter ? false : null) };
      }
    }
    this.h.map.ensureActive(key, '', p.backend);
    this.h.map.setOverride(key, { model: clear ? null : value, ...(effort ? { effort } : {}), ...routerPatch });
    await this.h.pool.dropBrain(key);
    return this.h.reply(i, clear ? 'model back to the profile default.' : `model set to ${value}${effort ? ` at effort ${effort}` : ''} for this session.${routerNote}`);
  }

  async effortCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> {
    const p = this.h.profileFor(key) ?? this.h.cfg.profiles[profileName];
    const c = await this.catalogFor(profileName, key);
    const model = this.current(key, profileName, 'model').value;
    if (p.backend === 'agy') {
      const curRouter = this.currentRouter(key, profileName);
      const effModel = resolveAgyRouterModel(model, curRouter.value, c.models.map((m) => m.id));
      if (effModel && isAgyOrchestrator(effModel)) {
        return this.h.reply(i, `Effort does not apply to Antigravity Orchestrator (${effModel}); its planner and executor manage effort internally.`);
      }
    }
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

  async routerCommand(i: Inbound, key: string, profileName: string, value?: string): Promise<void> {
    const p = this.h.profileFor(key) ?? this.h.cfg.profiles[profileName];
    const trimmed = value?.trim() ?? '';
    const lower = trimmed.toLowerCase();
    const isStatus = !trimmed || lower === 'help';
    const isDefault = /^(default|reset)$/i.test(trimmed);
    const isOff = /^(off|none)$/i.test(trimmed);
    const isOn = /^on$/i.test(trimmed);

    if (p.backend === 'claude-code') {
      const baseModel = this.current(key, profileName, 'model').value;
      const curRouter = this.currentRouter(key, profileName);
      const resolved = resolveClaudeRouter(baseModel, curRouter.value);
      if (isStatus) {
        const now = resolved.active
          ? `on — Claude Code Advisor (main: ${resolved.model ?? "Claude Code's default"}, advisor: ${resolved.advisor}) (${curRouter.from})`
          : `off (${curRouter.value === false ? curRouter.from : 'default'})`;
        return this.h.reply(i, [
          `Router: ${now}`,
          '',
          'Claude Code native router uses the Advisor tool (the main model calls the advisor when stuck):',
          '• /router on — sonnet + opus advisor (keeps haiku/sonnet if already set)',
          '• /router <advisor> — opus, fable, or sonnet (or a claude-* model)',
          '• /router <main>+<advisor> — e.g. sonnet+opus, haiku+opus, opus+fable',
          '• /router off — turn off for this session',
          '• /router default — back to the profile default',
        ].join('\n'));
      }
      if (isDefault) {
        this.h.map.ensureActive(key, '', p.backend);
        this.h.map.setOverride(key, { router: null });
        await this.h.pool.dropBrain(key);
        return this.h.reply(i, 'router back to the profile default.');
      }
      if (isOff) {
        this.h.map.ensureActive(key, '', p.backend);
        this.h.map.setOverride(key, { router: false });
        await this.h.pool.dropBrain(key);
        if (resolved.active && resolved.model !== baseModel) {
          return this.h.reply(i, `router off for this session (model back to ${baseModel ?? "Claude Code's default"}).`);
        }
        return this.h.reply(i, 'router off for this session.');
      }
      if (isOn) {
        const next = resolveClaudeRouter(baseModel, true);
        const stored = next.model && next.model !== baseModel ? `${next.model}+${next.advisor}` : next.advisor!;
        this.h.map.ensureActive(key, '', p.backend);
        this.h.map.setOverride(key, { router: stored });
        await this.h.pool.dropBrain(key);
        return this.h.reply(
          i,
          next.model !== baseModel
            ? `router on: Claude Code Advisor set to ${next.model} + ${next.advisor} advisor for this session.`
            : `router on: Claude Code Advisor set to ${next.advisor} (keeping ${baseModel}) for this session.`,
        );
      }
      const tokens = trimmed.split(/\s+/);
      if (tokens.length > 2) {
        return this.h.reply(i, 'Usage: /router [on | off | <advisor> | <main>+<advisor> | default]');
      }
      const spec = tokens.length === 2 ? `${tokens[0]}+${tokens[1]}` : tokens[0];
      const parsed = parseClaudeRouterSpec(spec);
      if ('error' in parsed) return this.h.reply(i, parsed.error);
      const next = resolveClaudeRouter(baseModel, spec);
      const stored = parsed.main
        ? `${parsed.main}+${parsed.advisor}`
        : (next.model && next.model !== baseModel ? `${next.model}+${next.advisor}` : parsed.advisor);
      this.h.map.ensureActive(key, '', p.backend);
      this.h.map.setOverride(key, { router: stored });
      await this.h.pool.dropBrain(key);
      return this.h.reply(i, `router set to Claude Code Advisor (${next.model ?? "Claude Code's default"} + ${next.advisor} advisor) for this session.`);
    }

    if (p.backend === 'agy') {
      const c = await this.catalogFor(profileName, key);
      const orchs = agyOrchestrators(c);
      const baseModel = this.current(key, profileName, 'model').value;
      const curRouter = this.currentRouter(key, profileName);
      const effModel = resolveAgyRouterModel(baseModel, curRouter.value, c.models.map((m) => m.id));
      const activeOrch = effModel && isAgyOrchestrator(effModel) ? effModel : undefined;
      const applyAgy = async (nextRouter: string | false | null, clearOrchestratorModel = false) => {
        this.h.map.ensureActive(key, '', p.backend);
        this.h.map.setOverride(key, { router: nextRouter, ...(clearOrchestratorModel ? { model: null } : {}) });
        const b = this.h.pool.brains.get(key);
        if (b?.alive && b.switchModel) {
          const row = this.h.map.getActive(key)!;
          const eff = withOverrides(p, row);
          const ok = await b.switchModel(eff.model, eff.effort, eff.router);
          if (!ok) await this.h.pool.dropBrain(key);
        } else {
          await this.h.pool.dropBrain(key);
        }
      };
      if (isStatus) {
        const fromLabel = curRouter.value ? curRouter.from : 'model';
        const now = activeOrch
          ? `on — Antigravity Orchestrator (${activeOrch}) (${fromLabel})`
          : curRouter.value
            ? `configured (${curRouter.value === true ? 'on' : curRouter.value}, ${curRouter.from}) — unavailable on this Antigravity account (using ${baseModel ?? AGY_DEFAULT_MODEL})`
            : `off (${curRouter.value === false ? curRouter.from : 'default'})`;
        const list = orchs.length
          ? orchs.map((o) => `• ${o.alias} (${o.id})`).join('\n')
          : '(no Orchestrator models listed on this Antigravity account)';
        return this.h.reply(i, [
          `Router: ${now}`,
          '',
          'Antigravity Orchestrators (native planner + executor):',
          list,
          '',
          'Set for this session: /router on | /router <variant> | /router off | /router default',
        ].join('\n'));
      }
      if (isDefault) {
        await applyAgy(null);
        return this.h.reply(i, 'router back to the profile default.');
      }
      if (isOff) {
        const row = this.h.map.getActive(key);
        const clearOrch = !!(row?.model && isAgyOrchestrator(row.model));
        await applyAgy(false, clearOrch);
        const restored = this.current(key, profileName, 'model').value;
        return this.h.reply(i, `router off for this session (model back to ${restored ?? AGY_DEFAULT_MODEL}).`);
      }
      if (!isOn && /\s/.test(trimmed)) {
        return this.h.reply(i, 'Usage: /router [on | off | <variant> | default]');
      }
      const res = resolveAgyOrchestratorChoice(isOn ? true : trimmed, c);
      if ('error' in res) return this.h.reply(i, res.error);
      await applyAgy(res.id);
      return this.h.reply(i, `router set to Antigravity Orchestrator (${res.alias}: ${res.id}) for this session.`);
    }

    const c = await this.catalogFor(profileName, key);
    const autos = catalogAutoModels(c);
    const curRouter = this.currentRouter(key, profileName);
    if (isDefault) {
      if (this.h.map.getActive(key)?.router !== undefined) {
        this.h.map.setOverride(key, { router: null });
        await this.h.pool.dropBrain(key);
        return this.h.reply(i, 'router back to the profile default.');
      }
      if (!autos.length) {
        return this.h.reply(i, `${LABELS[p.backend]} has no native model router or advisor${p.backend === 'pi' ? '' : ' yet'}. Use /model and /effort instead.`);
      }
      this.h.map.ensureActive(key, '', p.backend);
      this.h.map.setOverride(key, { router: null });
      await this.h.pool.dropBrain(key);
      return this.h.reply(i, 'router back to the profile default.');
    }
    if (isOff) {
      if (autos.length || (curRouter.value !== undefined && curRouter.value !== false)) {
        this.h.map.ensureActive(key, '', p.backend);
        this.h.map.setOverride(key, { router: false });
        await this.h.pool.dropBrain(key);
        return this.h.reply(i, 'router off for this session.');
      }
      return this.h.reply(i, `router is already off (${LABELS[p.backend]} has no native model router).`);
    }
    if (!autos.length) {
      return this.h.reply(i, `${LABELS[p.backend]} has no native model router or advisor${p.backend === 'pi' ? '' : ' yet'}. Use /model and /effort instead.`);
    }
    if (isStatus) {
      const now = typeof curRouter.value === 'string' && NATIVE_AUTO_MODEL.test(curRouter.value)
        ? `on — ${curRouter.value} (${curRouter.from})`
        : `off (${curRouter.value === false ? curRouter.from : 'default'})`;
      return this.h.reply(i, [
        `Router: ${now}`,
        '',
        `${LABELS[p.backend]} native router models:`,
        ...autos.map((m) => `• ${m.id}`),
        '',
        'Set for this session: /router on | /router <name> | /router off | /router default',
      ].join('\n'));
    }
    if (!isOn && /\s/.test(trimmed)) {
      return this.h.reply(i, 'Usage: /router [on | off | <name> | default]');
    }
    const res = resolveCatalogAutoModel(isOn ? true : trimmed, c, p.backend);
    if ('error' in res) return this.h.reply(i, res.error);
    this.h.map.ensureActive(key, '', p.backend);
    this.h.map.setOverride(key, { router: res.id });
    await this.h.pool.dropBrain(key);
    return this.h.reply(i, `router set to ${LABELS[p.backend]} native ${res.id} for this session.`);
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
    // Chats whose session is of the new backend already (/backend there and back): they never left it.
    const stayed = new Set([...this.h.map.keys()].filter((k) => { const x = this.h.map.getActive(k); return x?.started && x.backend === b; }));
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
    const pool = this.h.pool, why = `the ${routeScoped ? 'chat' : 'profile'} moved from ${LABELS[from]} to ${LABELS[b]} (/backend)`;
    // The other chats, all before the first wait. One with a CLI of the old backend is marked: a chat with a turn, or
    // one waiting, moves after it, and gets its brief then (moveBackend), since that turn would take it. The rest start
    // on the new backend, a turn in preparation too: their brief waits for them now, and a parked pane ends.
    // Marked by an earlier /backend and live on this one: it never left, so no brief.
    const onOld = (k: string): boolean => { const x = pool.brains.get(k); return !!x?.alive && (x as { profile?: Profile }).profile?.backend !== b; };
    const brief = (k: string): void => { if (this.h.cfg.defaults.session_brief && this.h.recent.of(k).length) this.h.briefs.set(k, why); };
    const held = [...pool.brains.keys()].filter((k) => k !== key && affected(k) && onOld(k));
    for (const k of held) pool.leaving.set(k, why);
    for (const k of stayed) if (k !== key && affected(k) && this.h.briefs.get(k)?.endsWith('(/backend)')) this.h.briefs.delete(k);
    for (const k of this.h.recent.keys()) if (k !== key && affected(k) && !stayed.has(k) && !onOld(k) && !(pool.leaving.has(k) && pool.brains.get(k)?.alive)) brief(k);
    const ended = [...pool.parked.keys()].filter((k) => k !== key && affected(k) && !pool.brains.get(k)?.alive).map((k) => pool.forget(k));
    pool.leaving.delete(key); // this chat moves now, its turn with it
    if (affected(key) && (pool.brains.has(key) || pool.parked.has(key))) await pool.dropBrain(key);
    for (const k of held) if (!pool.inTurn(k) && pool.leaving.delete(k)) { brief(k); await pool.dropBrain(k); }
    await Promise.all(ended);
    for (const k of this.h.map.keys()) {
      if (affected(k) && !this.h.map.getActive(k)?.started) this.h.map.setOverride(k, { model: null, effort: null, router: null });
    }
    const resetKeys = [...new Set([key, ...[...this.h.map.keys()].filter(affected)])];
    const row = this.h.map.startNew(key, '', b);
    const hookNotes = (await this.h.onBackendSwitch?.(resetKeys, from, b, i.sender, key)) ?? [];
    if (affected(key)) brief(key);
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
