export const PLUGIN_ID = 'model-router';

export const VALID_ROUTER_BACKENDS = ['claude-code', 'agy', 'codex', 'pi'];
export const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const VALID_BADGES = ['off', 'switch', 'always'];
export const RESERVED_TIER_NAMES = new Set(['on', 'off', 'auto', 'set', 'confirm', 'cancel', 'help', 'global']);

export const DEFAULT_TIER_WHEN = Object.freeze({
  fast: 'Greetings, acknowledgements, simple factual questions, short translations, quick lookups, or trivial formatting',
  medium: 'Standard coding, debugging, drafting, analysis, multi-step reasoning, or everyday assistant work',
  heavy: 'Hard architecture design, subtle bugs, complex multi-file reasoning, deep research, or high-stakes decisions',
});

export const BANNED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TIER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
function hasControlChars(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

export const DEFAULT_HISTORY_MESSAGES = 6;
export const DEFAULT_CACHE_TTL_SECONDS = 300;
export const DEFAULT_TINY_CONTEXT_TOKENS = 5000;
export const DEFAULT_TINY_CONTEXT_TURNS = 2;
export const DEFAULT_TIMEOUT_MS = 12_000;
export const MIN_TIMEOUT_MS = 500;
export const MAX_TIMEOUT_MS = 25_000;
export const DEFAULT_COOLDOWN_FAILURES = 3;
export const DEFAULT_COOLDOWN_MS = 300_000;

export const ALLOWED_CONFIG_KEYS = new Set([
  'router',
  'tiers',
  'default',
  'badge',
  'history_messages',
  'cache_ttl_seconds',
  'tiny_context_tokens',
  'tiny_context_turns',
  'timeout_ms',
  'cooldown_failures',
  'cooldown_ms',
  'route_jobs',
  'route_peers',
  'enabled',
]);

export function isRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function clampInt(raw, fallback, min, max, label, errors) {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    errors.push(`${label} must be a finite number`);
    return fallback;
  }
  const n = Math.trunc(raw);
  if (n < 0 && min >= 0) {
    errors.push(`${label} must be >= ${min}`);
    return fallback;
  }
  return Math.min(Math.max(n, min), max);
}

function validateModelString(raw, label, errors) {
  if (typeof raw !== 'string') {
    errors.push(`${label} must be a non-empty string`);
    return '';
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || hasControlChars(trimmed)) {
    errors.push(`${label} must be a valid model identifier`);
    return '';
  }
  return trimmed;
}

/**
 * Validate and normalize a resolved `model-router` configuration object.
 * Rejects reserved tier names, unsafe prototype keys, and inline `bin`/`bins` paths.
 */
export function validateRouterConfig(raw) {
  const errors = [];
  const warnings = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: ['model-router config must be a mapping'], warnings };
  }

  if (Object.hasOwn(raw, 'bin') || Object.hasOwn(raw, 'bins')) {
    errors.push('model-router config cannot set executable bin/bins paths');
  }

  for (const k of Object.keys(raw)) {
    if (BANNED_KEYS.has(k)) errors.push(`invalid config key "${k}"`);
    else if (k !== 'bin' && k !== 'bins' && !ALLOWED_CONFIG_KEYS.has(k)) {
      errors.push(`unknown model-router config key "${k}"`);
    }
  }

  const routerRaw = raw.router;
  if (!isRecord(routerRaw)) {
    errors.push('router must be a mapping with { backend, model }');
  }

  let routerBackend = '';
  let routerModel = '';
  let routerEffort;
  if (isRecord(routerRaw)) {
    if (Object.hasOwn(routerRaw, 'bin') || Object.hasOwn(routerRaw, 'bins')) {
      errors.push('router cannot set executable bin/bins paths');
    }
    if (routerRaw.backend === 'grok') {
      errors.push('router.backend "grok" is not supported as a classifier backend until zero-tool isolation is measured; use one of: claude-code, agy, codex, pi');
    } else if (typeof routerRaw.backend !== 'string' || !VALID_ROUTER_BACKENDS.includes(routerRaw.backend)) {
      errors.push(`router.backend must be one of: ${VALID_ROUTER_BACKENDS.join(', ')}`);
    } else {
      routerBackend = routerRaw.backend;
    }
    routerModel = validateModelString(routerRaw.model, 'router.model', errors);
    if (routerRaw.effort !== undefined) {
      if (typeof routerRaw.effort !== 'string' || !VALID_EFFORTS.includes(routerRaw.effort)) {
        errors.push(`router.effort must be one of: ${VALID_EFFORTS.join(', ')}`);
      } else {
        routerEffort = routerRaw.effort;
      }
    }
  }

  const tiersRaw = raw.tiers;
  if (!isRecord(tiersRaw)) {
    errors.push('tiers must be a non-empty mapping ordered cheapest to heaviest');
  }

  const tiers = Object.create(null);
  const tierOrder = [];
  const lowerMap = new Map();

  if (isRecord(tiersRaw)) {
    const keys = Object.keys(tiersRaw);
    if (!keys.length) errors.push('tiers must contain at least one tier');
    for (const name of keys) {
      if (BANNED_KEYS.has(name)) {
        errors.push(`invalid tier key "${name}"`);
        continue;
      }
      if (!TIER_NAME_RE.test(name)) {
        errors.push(`tier "${name}" must match ${TIER_NAME_RE.source}`);
        continue;
      }
      const lower = name.toLowerCase();
      if (/^\d+$/.test(name)) {
        errors.push(`tier name "${name}" cannot be all digits`);
        continue;
      }
      if (RESERVED_TIER_NAMES.has(lower)) {
        errors.push(`tier name "${name}" is reserved by /router commands`);
        continue;
      }
      if (lowerMap.has(lower)) {
        errors.push(`duplicate tier name "${name}" (case-insensitive collision with "${lowerMap.get(lower)}")`);
        continue;
      }
      const entry = tiersRaw[name];
      if (!isRecord(entry)) {
        errors.push(`tiers.${name} must be a mapping with { model }`);
        continue;
      }
      if (Object.hasOwn(entry, 'bin') || Object.hasOwn(entry, 'bins')) {
        errors.push(`tiers.${name} cannot set executable bin/bins paths`);
      }
      const model = validateModelString(entry.model, `tiers.${name}.model`, errors);
      let effort;
      if (entry.effort !== undefined) {
        if (typeof entry.effort !== 'string' || !VALID_EFFORTS.includes(entry.effort)) {
          errors.push(`tiers.${name}.effort must be one of: ${VALID_EFFORTS.join(', ')}`);
        } else {
          effort = entry.effort;
        }
      }
      let when = typeof entry.when === 'string' ? entry.when.trim() : '';
      if (!when) {
        if (Object.hasOwn(DEFAULT_TIER_WHEN, lower)) {
          when = DEFAULT_TIER_WHEN[lower];
        } else {
          when = `Tasks suited for tier ${name}`;
          warnings.push(`tiers.${name} omits "when:" description; using generic fallback`);
        }
      } else if (when.length > 500) {
        when = when.slice(0, 500);
      }
      lowerMap.set(lower, name);
      tierOrder.push(name);
      tiers[name] = {
        name,
        model,
        ...(effort ? { effort } : {}),
        when,
      };
    }
  }

  let defaultTier = '';
  if (raw.default === undefined) {
    defaultTier = lowerMap.get('medium') ?? tierOrder[0] ?? '';
  } else if (typeof raw.default !== 'string' || !lowerMap.has(raw.default.trim().toLowerCase())) {
    errors.push(`default tier ${JSON.stringify(raw.default)} does not match any configured tier (${tierOrder.join(', ')})`);
  } else {
    defaultTier = lowerMap.get(raw.default.trim().toLowerCase());
  }

  let badge = 'switch';
  if (raw.badge !== undefined) {
    if (typeof raw.badge !== 'string' || !VALID_BADGES.includes(raw.badge)) {
      errors.push(`badge must be one of: ${VALID_BADGES.join(', ')}`);
    } else {
      badge = raw.badge;
    }
  }

  const historyMessages = clampInt(raw.history_messages, DEFAULT_HISTORY_MESSAGES, 0, 20, 'history_messages', errors);
  const cacheTtlSeconds = clampInt(raw.cache_ttl_seconds, DEFAULT_CACHE_TTL_SECONDS, 1, 86_400, 'cache_ttl_seconds', errors);
  const tinyContextTokens = clampInt(raw.tiny_context_tokens, DEFAULT_TINY_CONTEXT_TOKENS, 0, 1_000_000, 'tiny_context_tokens', errors);
  const tinyContextTurns = clampInt(raw.tiny_context_turns, DEFAULT_TINY_CONTEXT_TURNS, 0, 100, 'tiny_context_turns', errors);
  const timeoutMs = clampInt(raw.timeout_ms, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, 'timeout_ms', errors);
  const cooldownFailures = clampInt(raw.cooldown_failures, DEFAULT_COOLDOWN_FAILURES, 1, 20, 'cooldown_failures', errors);
  const cooldownMs = clampInt(raw.cooldown_ms, DEFAULT_COOLDOWN_MS, 1000, 3_600_000, 'cooldown_ms', errors);

  let routeJobs = false;
  if (raw.route_jobs !== undefined) {
    if (typeof raw.route_jobs !== 'boolean') errors.push('route_jobs must be a boolean');
    else routeJobs = raw.route_jobs;
  }

  let routePeers = false;
  if (raw.route_peers !== undefined) {
    if (typeof raw.route_peers !== 'boolean') errors.push('route_peers must be a boolean');
    else routePeers = raw.route_peers;
  }

  let enabled = true;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') errors.push('enabled must be a boolean');
    else enabled = raw.enabled;
  }

  if (errors.length) {
    return { ok: false, errors, warnings };
  }

  return {
    ok: true,
    warnings,
    config: {
      enabled,
      router: {
        backend: routerBackend,
        model: routerModel,
        ...(routerEffort ? { effort: routerEffort } : {}),
      },
      tiers,
      tierOrder,
      default: defaultTier,
      badge,
      historyMessages,
      cacheTtlMs: cacheTtlSeconds * 1000,
      tinyContextTokens,
      tinyContextTurns,
      timeoutMs,
      cooldownFailures,
      cooldownMs,
      routeJobs,
      routePeers,
    },
  };
}

/** Resolve canonical tier key case-insensitively, returning `undefined` when missing. */
export function findTierName(config, candidate) {
  if (typeof candidate !== 'string' || !config?.tierOrder) return undefined;
  const want = candidate.trim().toLowerCase();
  if (!want) return undefined;
  return config.tierOrder.find((name) => name.toLowerCase() === want);
}

/** Export plain JSON/YAML-compatible object with allow-listed keys only. */
export function sanitizeRouterConfigObject(raw) {
  if (!isRecord(raw)) return null;
  const out = Object.create(null);
  for (const key of Object.keys(raw)) {
    if (BANNED_KEYS.has(key) || !ALLOWED_CONFIG_KEYS.has(key)) continue;
    if (key === 'router' && isRecord(raw.router)) {
      const r = Object.create(null);
      if (typeof raw.router.backend === 'string') r.backend = raw.router.backend.trim();
      if (typeof raw.router.model === 'string') r.model = raw.router.model.trim();
      if (typeof raw.router.effort === 'string') r.effort = raw.router.effort.trim();
      out.router = r;
    } else if (key === 'tiers' && isRecord(raw.tiers)) {
      const tiers = Object.create(null);
      for (const tierName of Object.keys(raw.tiers)) {
        if (BANNED_KEYS.has(tierName)) continue;
        const tRaw = raw.tiers[tierName];
        if (!isRecord(tRaw)) continue;
        const t = Object.create(null);
        if (typeof tRaw.model === 'string') t.model = tRaw.model.trim();
        if (typeof tRaw.effort === 'string') t.effort = tRaw.effort.trim();
        if (typeof tRaw.when === 'string' && tRaw.when.trim()) t.when = tRaw.when.trim();
        tiers[tierName] = t;
      }
      out.tiers = tiers;
    } else {
      out[key] = raw[key];
    }
  }
  return toPlainObject(out);
}

function toPlainObject(obj) {
  if (!isRecord(obj)) return obj;
  const plain = {};
  for (const [k, v] of Object.entries(obj)) {
    if (BANNED_KEYS.has(k)) continue;
    plain[k] = isRecord(v) ? toPlainObject(v) : v;
  }
  return plain;
}

function isGloballyDisabled(cfg) {
  const top = cfg?.plugins?.[PLUGIN_ID];
  if (top === false) return true;
  return isRecord(top) && top.enabled === false;
}

function effectiveForScope(cfg, profileName, route) {
  if (isGloballyDisabled(cfg)) return undefined;
  const top = cfg?.plugins?.[PLUGIN_ID];
  const instEnabled = top === true || (isRecord(top) && top.enabled === true);
  const instCfg = isRecord(top) && isRecord(top.config) ? top.config : {};
  const profRaw = cfg?.profiles?.[profileName]?.plugins?.[PLUGIN_ID];
  const profCfg = profRaw === true ? {} : isRecord(profRaw) ? profRaw : undefined;
  const routeRaw = route?.plugins?.[PLUGIN_ID];
  if (routeRaw === false) return undefined;
  if (routeRaw !== undefined) {
    const routeCfg = routeRaw === true ? {} : isRecord(routeRaw) ? routeRaw : undefined;
    return routeCfg !== undefined ? { ...instCfg, ...profCfg, ...routeCfg } : undefined;
  }
  if (profRaw === false) return undefined;
  if (profCfg !== undefined) return { ...instCfg, ...profCfg };
  return instEnabled ? { ...instCfg } : undefined;
}

/** Return human-readable warnings for `angelia check-config`. */
export function checkConfigWarnings(cfg) {
  if (!cfg || isGloballyDisabled(cfg)) return [];
  const out = [];

  const checkEntry = (where, raw) => {
    if (raw === undefined) return;
    if (raw.enabled === false && !Object.hasOwn(raw, 'router') && !Object.hasOwn(raw, 'tiers')) return;
    if (!Object.keys(raw).length) {
      out.push(`${PLUGIN_ID} at ${where} has no router/tiers configured yet; run /router set in the chat or add router + tiers`);
      return;
    }
    const v = validateRouterConfig(raw);
    if (!v.ok) {
      for (const err of v.errors) out.push(`${PLUGIN_ID} at ${where}: ${err}`);
      return;
    }
    if (!v.config.enabled) return;
    for (const w of v.warnings) out.push(`${PLUGIN_ID} at ${where}: ${w}`);
    if (v.config.tierOrder.length === 1) {
      out.push(`${PLUGIN_ID} at ${where} has only 1 tier ("${v.config.tierOrder[0]}"); add at least 2 tiers for routing`);
    }
  };

  const top = cfg.plugins?.[PLUGIN_ID];
  if (top === true || (isRecord(top) && top.enabled === true)) {
    checkEntry('plugins.model-router', isRecord(top) && isRecord(top.config) ? top.config : {});
  }

  for (const [name, p] of Object.entries(cfg.profiles ?? {})) {
    const raw = p?.plugins?.[PLUGIN_ID];
    if (raw === undefined || raw === false) continue;
    checkEntry(`profiles.${name}.plugins.model-router`, effectiveForScope(cfg, name, undefined));
  }

  for (const r of cfg.routes ?? []) {
    const raw = r?.plugins?.[PLUGIN_ID];
    if (raw === undefined || raw === false) continue;
    const key = r.thread ? `${r.platform}:${r.chat}:${r.thread}` : `${r.platform}:${r.chat}`;
    checkEntry(`routes.${key}.plugins.model-router`, effectiveForScope(cfg, r.profile, r));
  }

  return out;
}

/** Check whether `modelId` is supported by `catalog` for `backend`. */
export function modelMatchesCatalog(modelId, backend, catalog) {
  if (!catalog || !Array.isArray(catalog.models) || !catalog.models.length) return false;
  if (catalog.models.some((m) => m.id === modelId)) return true;
  if (catalog.anyModel) {
    if (backend === 'claude-code') return /^claude-[a-z0-9][a-z0-9._-]{2,63}$/i.test(modelId);
    if (backend === 'pi') return /^[a-z0-9][a-z0-9._-]{0,31}\/[a-z0-9][a-z0-9._:-]{1,63}$/i.test(modelId);
  }
  if (backend === 'agy') {
    const base = modelId.replace(/-(low|medium|high|xhigh)$/i, '');
    return catalog.models.some((m) => m.id === base);
  }
  return false;
}
