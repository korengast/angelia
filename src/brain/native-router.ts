import type { BackendName } from './brain.js';
import { LABELS, type Catalog, type ModelInfo } from './catalog.js';

export const CLAUDE_ADVISORS = ['opus', 'fable', 'sonnet'] as const;
export const CLAUDE_DEFAULT_MAIN = 'sonnet';
export const CLAUDE_DEFAULT_ADVISOR = 'opus';

const CLAUDE_ALIASES = new Set(['haiku', 'sonnet', 'opus', 'fable']);

/** Relative capability rank for Claude Code model aliases and full model names. */
export function claudeTier(model?: string): number | undefined {
  if (!model) return undefined;
  const s = model.trim().toLowerCase().replace(/\[1m\]$/, '');
  if (s === 'haiku' || s.startsWith('claude-haiku')) return 1;
  if (s === 'sonnet' || s.startsWith('claude-sonnet')) return 2;
  if (s === 'opus' || s.startsWith('claude-opus')) return 3;
  if (s === 'fable' || s.startsWith('claude-fable')) return 4;
  return undefined;
}

export function isValidClaudeModelName(s: string): boolean {
  const base = s.trim().replace(/\[1m\]$/i, '');
  return CLAUDE_ALIASES.has(base.toLowerCase()) || /^claude-[a-z0-9._-]+$/i.test(base);
}

export function isValidClaudeAdvisorName(s: string): boolean {
  const t = s.trim();
  const lower = t.toLowerCase();
  const valid = CLAUDE_ALIASES.has(lower) || /^claude-[a-z0-9._-]+$/i.test(t);
  return valid && lower !== 'haiku' && !lower.startsWith('claude-haiku');
}

export function normalizeClaudeAlias(s: string): string {
  const t = s.trim();
  const base = t.replace(/\[1m\]$/i, '').toLowerCase();
  if (CLAUDE_ALIASES.has(base)) {
    return /\[1m\]$/i.test(t) ? `${base}[1m]` : base;
  }
  return t;
}

/** Parse a Claude Code router setting (`opus`, `fable`, `sonnet+opus`, etc.). */
export function parseClaudeRouterSpec(raw: string): { main?: string; advisor: string } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: 'Specify an advisor (opus, fable, sonnet) or <main>+<advisor> (e.g. sonnet+opus).' };
  if (trimmed.includes('+')) {
    const parts = trimmed.split('+');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
      return { error: `Invalid router pair "${raw}". Use <main>+<advisor>, e.g. sonnet+opus.` };
    }
    const main = normalizeClaudeAlias(parts[0]);
    const advisor = normalizeClaudeAlias(parts[1]);
    if (!isValidClaudeModelName(main)) {
      return { error: `Claude Code has no model "${main}". Choose haiku, sonnet, opus, fable, or a claude-* model name.` };
    }
    if (!isValidClaudeAdvisorName(advisor)) {
      const lower = advisor.toLowerCase();
      if (lower === 'haiku' || lower.startsWith('claude-haiku')) {
        return { error: 'Claude Code cannot use haiku as an advisor. Choose opus, fable, or sonnet.' };
      }
      return { error: `Claude Code has no advisor "${advisor}". Choose opus, fable, sonnet, or a claude-* model name.` };
    }
    const mainTier = claudeTier(main);
    const advTier = claudeTier(advisor);
    if (mainTier !== undefined && advTier !== undefined && advTier < mainTier) {
      return { error: `Claude Code requires the advisor (${advisor}) to be at least as capable as the main model (${main}).` };
    }
    return { main, advisor };
  }
  const adv = normalizeClaudeAlias(trimmed);
  const lower = adv.toLowerCase();
  if (lower === 'haiku' || lower.startsWith('claude-haiku')) {
    return { error: 'Claude Code cannot use haiku as an advisor. Choose opus, fable, sonnet, or <main>+<advisor> (e.g. haiku+opus).' };
  }
  if (!isValidClaudeAdvisorName(adv)) {
    return { error: `Claude Code has no advisor "${raw}". Choose opus, fable, sonnet, a claude-* model name, or <main>+<advisor> (e.g. sonnet+opus).` };
  }
  return { advisor: adv };
}

/** Resolve effective main model + advisorModel setting for Claude Code given base model and router config. */
export function resolveClaudeRouter(
  baseModel: string | undefined,
  router: boolean | string | undefined,
): { model: string | undefined; advisor: string | undefined; active: boolean } {
  if (router === undefined) return { model: baseModel, advisor: undefined, active: false };
  if (router === false) return { model: baseModel, advisor: '', active: false };
  if (router === true) {
    const tier = claudeTier(baseModel);
    const model = tier === 1 || tier === 2 ? baseModel : CLAUDE_DEFAULT_MAIN;
    return { model, advisor: CLAUDE_DEFAULT_ADVISOR, active: true };
  }
  const parsed = parseClaudeRouterSpec(router);
  if ('error' in parsed) return { model: baseModel, advisor: undefined, active: false };
  if (parsed.main) return { model: parsed.main, advisor: parsed.advisor, active: true };
  const advTier = claudeTier(parsed.advisor);
  const baseTier = claudeTier(baseModel);
  if (baseModel && baseTier !== undefined && advTier !== undefined && baseTier < advTier) {
    return { model: baseModel, advisor: parsed.advisor, active: true };
  }
  if (advTier !== undefined) {
    const main = advTier <= 2 ? 'haiku' : 'sonnet';
    return { model: main, advisor: parsed.advisor, active: true };
  }
  return { model: baseModel, advisor: parsed.advisor, active: true };
}

export const AGY_DEFAULT_ORCHESTRATOR = 'gemini-pro-orchestrator-neon';

const AGY_ORCHESTRATOR_ALIASES: Record<string, string> = {
  neon: 'gemini-pro-orchestrator-neon',
  carbon: 'gemini-pro-orchestrator',
  argon: 'gemini-pro-orchestrator-argon',
};

export function isAgyOrchestrator(model: string): boolean {
  return /(?:^|-)orchestrator(?:$|-)/i.test(model);
}

export function agyOrchestratorAlias(m: Pick<ModelInfo, 'id' | 'name'>): string {
  const fromName = m.name && /orchestrator\s*\(([^)]+)\)/i.exec(m.name);
  if (fromName) return fromName[1].trim().toLowerCase();
  const fromId = /orchestrator-([a-z0-9-]+)$/i.exec(m.id);
  if (fromId) return fromId[1].toLowerCase();
  if (m.id.toLowerCase() === 'gemini-pro-orchestrator') return 'carbon';
  return m.id;
}

export function agyOrchestrators(c: Catalog): { id: string; alias: string; name: string }[] {
  return c.models
    .filter((m) => isAgyOrchestrator(m.id))
    .map((m) => ({ id: m.id, alias: agyOrchestratorAlias(m), name: m.name ?? m.id }));
}

export function resolveAgyOrchestratorChoice(
  choice: true | string,
  c: Catalog,
): { id: string; alias: string } | { error: string } {
  const orchs = agyOrchestrators(c);
  if (choice === true) {
    if (orchs.length) {
      const picked = orchs.find((o) => o.alias === 'neon') ?? orchs.find((o) => o.alias === 'carbon') ?? orchs[0];
      return { id: picked.id, alias: picked.alias };
    }
    if (c.models.length > 0) {
      return { error: 'This Antigravity account lists no Orchestrator models (Orchestrator requires Google AI Pro, Ultra, or Enterprise).' };
    }
    return { id: AGY_DEFAULT_ORCHESTRATOR, alias: 'neon' };
  }
  const v = choice.trim().toLowerCase();
  const hit = orchs.find((o) => o.id.toLowerCase() === v || o.alias.toLowerCase() === v);
  if (hit) return { id: hit.id, alias: hit.alias };
  if (orchs.length) {
    return { error: `Antigravity has no Orchestrator "${choice}". Choose one of: ${orchs.map((o) => `${o.alias} (${o.id})`).join(', ')}.` };
  }
  if (c.models.length > 0) {
    return { error: 'This Antigravity account lists no Orchestrator models (Orchestrator requires Google AI Pro, Ultra, or Enterprise).' };
  }
  if (Object.hasOwn(AGY_ORCHESTRATOR_ALIASES, v)) {
    return { id: AGY_ORCHESTRATOR_ALIASES[v], alias: v };
  }
  if (isAgyOrchestrator(choice.trim())) {
    const id = choice.trim();
    return { id, alias: agyOrchestratorAlias({ id }) };
  }
  return { error: `Antigravity has no Orchestrator "${choice}". Choose one of: neon, carbon, argon.` };
}

export function resolveAgyRouterModel(
  baseModel: string | undefined,
  router: boolean | string | undefined,
  available: string[] = [],
): string | undefined {
  if (router === undefined || router === false) return baseModel;
  if (router === true) {
    if (available.length) {
      return available.find((id) => id === 'gemini-pro-orchestrator-neon')
        ?? available.find((id) => id === 'gemini-pro-orchestrator')
        ?? available.find(isAgyOrchestrator)
        ?? baseModel;
    }
    return AGY_DEFAULT_ORCHESTRATOR;
  }
  const trimmed = router.trim();
  const v = trimmed.toLowerCase();
  const mapped = Object.hasOwn(AGY_ORCHESTRATOR_ALIASES, v)
    ? AGY_ORCHESTRATOR_ALIASES[v]
    : (isAgyOrchestrator(trimmed) ? trimmed : undefined);
  if (available.length) {
    const hit = available.find((id) =>
      id.toLowerCase() === v
      || (mapped !== undefined && id.toLowerCase() === mapped.toLowerCase())
      || (isAgyOrchestrator(id) && agyOrchestratorAlias({ id }).toLowerCase() === v),
    );
    return hit ?? baseModel;
  }
  return mapped ?? baseModel;
}

export const NATIVE_AUTO_MODEL = /^(?:auto|router|auto-(?:cost|balance|intelligence))$/i;

/** Whether a profile's native router actively controls model selection given optional known available models. */
export function isNativeRouterActive(
  p: { backend: BackendName; model?: string; router?: boolean | string },
  available: string[] = [],
): boolean {
  if (p.router === undefined || p.router === false) return false;
  if (p.backend === 'claude-code') return resolveClaudeRouter(p.model, p.router).active;
  if (p.backend === 'agy') {
    const resolved = resolveAgyRouterModel(p.model, p.router, available);
    return !!resolved && isAgyOrchestrator(resolved);
  }
  return typeof p.router === 'string' && NATIVE_AUTO_MODEL.test(p.router);
}

/** Effective model name after native router resolution (for hooks/telemetry). */
export function effectiveRouterModel(
  p: { backend: BackendName; model?: string; router?: boolean | string },
  available: string[] = [],
): string | undefined {
  if (p.backend === 'claude-code') return resolveClaudeRouter(p.model, p.router).model;
  if (p.backend === 'agy') return resolveAgyRouterModel(p.model, p.router, available);
  return (typeof p.router === 'string' && NATIVE_AUTO_MODEL.test(p.router) ? p.router : undefined) ?? p.model;
}

export function catalogAutoModels(c: Catalog): ModelInfo[] {
  return c.models.filter((m) => NATIVE_AUTO_MODEL.test(m.id));
}

export function resolveCatalogAutoModel(
  choice: true | string,
  c: Catalog,
  backend: BackendName,
): { id: string } | { error: string } {
  const autos = catalogAutoModels(c);
  if (!autos.length) {
    return { error: `${LABELS[backend]} has no native model router or advisor${backend === 'pi' ? '' : ' yet'}. Use /model and /effort instead.` };
  }
  if (choice === true) {
    const picked = autos.find((m) => m.id.toLowerCase() === 'auto') ?? autos[0];
    return { id: picked.id };
  }
  const v = choice.trim().toLowerCase();
  const hit = autos.find((m) => m.id.toLowerCase() === v);
  if (hit) return { id: hit.id };
  return { error: `${LABELS[backend]} has no native router "${choice}". Choose one of: ${autos.map((m) => m.id).join(', ')}.` };
}

/** Config warning if `router:` is incompatible with `backend`. */
export function routerConfigWarning(backend: BackendName, router: boolean | string | undefined): string | undefined {
  if (router === undefined || router === false) return undefined;
  if (backend === 'claude-code') {
    if (typeof router === 'string') {
      const parsed = parseClaudeRouterSpec(router);
      if ('error' in parsed) return parsed.error;
    }
    return undefined;
  }
  if (backend === 'agy') {
    if (typeof router === 'string') {
      const v = router.trim().toLowerCase();
      if (!Object.hasOwn(AGY_ORCHESTRATOR_ALIASES, v) && !isAgyOrchestrator(router.trim())) {
        return `Antigravity has no Orchestrator "${router}". Choose neon, carbon, argon, or an orchestrator model id.`;
      }
    }
    return undefined;
  }
  if (router === true || (typeof router === 'string' && !NATIVE_AUTO_MODEL.test(router.trim()))) {
    return `${LABELS[backend]} has no native model router${backend === 'pi' ? '' : ' yet'} (unless its CLI catalog lists an auto/router model); router: ${String(router)} has no effect.`;
  }
  return undefined;
}
