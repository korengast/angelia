import { PLUGIN_ID, findTierName, validateRouterConfig } from './schema.mjs';

function formatCounters(stats) {
  const entries = Object.entries(stats ?? {});
  if (!entries.length) return 'none';
  return entries.map(([k, v]) => `${k}:${v}`).join(', ');
}

function modelMatchesBackend(model, toBackend, catalog) {
  if (!catalog) return false;
  if (toBackend === 'claude-code') {
    if (catalog.models?.some((m) => m.id === model)) return true;
    return /^claude-/i.test(model);
  }
  if (!catalog.models?.length) return false;
  if (catalog.models.some((m) => m.id === model)) return true;
  if (toBackend === 'agy') {
    const base = model.replace(/-(low|medium|high|xhigh)$/i, '');
    return catalog.models.some((m) => m.id === base);
  }
  return false;
}

function inheritedProfileConfig(api, profileName) {
  const profCfg = api.profileConfig(profileName);
  if (profCfg !== undefined) return profCfg;
  const profRaw = api.cfg?.profiles?.[profileName]?.plugins?.[PLUGIN_ID];
  if (profRaw === false) return undefined;
  const top = api.cfg?.plugins?.[PLUGIN_ID];
  if (top === false) return undefined;
  if (top && typeof top === 'object' && top.enabled === false) return undefined;
  if (top && typeof top === 'object' && top.enabled === true) {
    return top.config && typeof top.config === 'object' ? { ...top.config } : {};
  }
  return top === true ? {} : undefined;
}

function renderStatusReply({ ctx, activeConfig, validation, store, now }) {
  const chat = store.getChat(ctx.key);
  const enabled = ctx.config !== undefined;
  const lines = [`model-router: ${enabled ? 'on' : 'off'} (route: ${ctx.key})`];

  if (enabled && validation && !validation.ok) {
    lines.push(`Config invalid: ${validation.errors.join('; ')}`);
  } else if (activeConfig) {
    const r = activeConfig.router;
    lines.push(`Router: ${r.backend} / ${r.model}${r.effort ? ` (${r.effort})` : ''}`);
    const tiersDesc = activeConfig.tierOrder.map((name) => {
      const t = activeConfig.tiers[name];
      const def = name === activeConfig.default ? '*' : '';
      return `${name}${def}=${t.model}${t.effort ? `/${t.effort}` : ''}`;
    });
    lines.push(`Tiers: ${tiersDesc.join(', ')} (badge=${activeConfig.badge})`);
  } else {
    lines.push('No active router/tiers config on this route.');
  }

  const pinMode = chat.pinnedTier ? `router:${chat.pinnedTier}` : 'auto';
  const activeDesc = chat.activeTier
    ? `${chat.activeTier} (${chat.activeModel ?? '?'}${chat.activeEffort ? `/${chat.activeEffort}` : ''})`
    : 'none';
  lines.push(`Active: ${activeDesc} | Pin: ${pinMode}`);

  if (activeConfig) {
    const ttl = chat.cacheTtlMs ?? activeConfig.cacheTtlMs;
    const within = chat.lastTurnAt !== null && (now - chat.lastTurnAt) < ttl;
    const tiny = chat.lastInputTokens !== null
      ? chat.lastInputTokens < activeConfig.tinyContextTokens
      : chat.sessionTurns < activeConfig.tinyContextTurns;
    const cacheLabel = within && !tiny && chat.activeTier ? 'hot' : 'cold';
    const tokLabel = chat.lastInputTokens !== null ? `${chat.lastInputTokens} tok` : `${chat.sessionTurns} turns`;
    lines.push(`Cache: ${cacheLabel} (TTL ${Math.round(ttl / 1000)}s, ${tokLabel})`);
  }

  const breaker = store.getBreaker();
  if (breaker.cooldownUntil > now) {
    lines.push(`Cooldown: paused for ${Math.ceil((breaker.cooldownUntil - now) / 1000)}s (${breaker.consecutiveFailures} failures)`);
  }

  lines.push(`Stats (session): ${formatCounters(chat.sessionStats)}`);
  lines.push(`Stats (total): ${formatCounters(chat.cumulativeStats)}`);
  return lines.join('\n');
}

export function formatChatStatus(ctx, store) {
  if (!ctx.config) return undefined;
  const v = validateRouterConfig(ctx.config);
  const chat = store.getChat(ctx.key);
  if (!v.ok) return `Router: invalid config`;
  const active = chat.activeTier ?? `${v.config.default} (default)`;
  const pin = chat.pinnedTier ? `pinned:${chat.pinnedTier}` : 'auto';
  return `Router: on (${active}, ${pin}, via ${v.config.router.backend}/${v.config.router.model})`;
}

export async function handleSessionReset(ctx, store, setup) {
  store.resetSession(ctx.key);
  setup.clear(ctx.key);

  if (ctx.reason !== 'backend' || !ctx.config || !ctx.toBackend || ctx.toBackend === ctx.fromBackend) {
    return undefined;
  }

  const v = validateRouterConfig(ctx.config);
  if (!v.ok) return undefined;

  let toCatalog;
  if (ctx.catalog) {
    try { toCatalog = await ctx.catalog(ctx.toBackend); } catch { toCatalog = undefined; }
  }

  const incompatible = v.config.tierOrder.filter((name) => {
    const model = v.config.tiers[name].model;
    return !modelMatchesBackend(model, ctx.toBackend, toCatalog);
  });

  if (!incompatible.length) return undefined;

  if (ctx.setConfig) {
    const res = ctx.setConfig('route', false);
    if (res.ok) {
      return {
        note: `Disabled model-router on this route (tiers [${incompatible.join(', ')}] do not match ${ctx.toBackend}); run /router set for ${ctx.toBackend}.`,
      };
    }
    return {
      note: `model-router tiers [${incompatible.join(', ')}] do not match ${ctx.toBackend} (auto-disable refused: ${res.reason}); run /router set or update routing.yaml.`,
    };
  }

  return {
    note: `model-router tiers [${incompatible.join(', ')}] may not match ${ctx.toBackend}; run /router set for ${ctx.toBackend}.`,
  };
}

/** Build the owner-only `/router` chat command definition. */
export function createRouterCommand({ api, store, setup, now = () => Date.now() }) {
  return {
    name: 'router',
    args: '[on|off|auto|<tier>|set|confirm|cancel|help]',
    description: 'inspect or configure model-router tiers and status',
    ownerOnly: true,
    timeoutMs: 25_000,
    async run(ctx) {
      const trimmed = ctx.args.trim();
      const spaceIdx = trimmed.search(/\s/);
      const sub = (spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
      const rest = spaceIdx < 0 ? '' : trimmed.slice(spaceIdx + 1).trim();

      const validation = ctx.config !== undefined ? validateRouterConfig(ctx.config) : undefined;
      const activeConfig = validation?.ok ? validation.config : undefined;

      if (!sub) {
        return renderStatusReply({ ctx, activeConfig, validation, store, now: now() });
      }

      if (sub === 'help') {
        return [
          'Model router commands (owners only):',
          '/router — current status, active tier, cache state & counters',
          '/router on | off — enable or disable routing on this chat',
          '/router <tier> | auto — pin one tier for this session or resume auto-routing',
          '/router set [global] [preferences] — guided setup with model catalog',
          '/router confirm | cancel — save or discard staged setup',
        ].join('\n');
      }

      if (sub === 'on') {
        if (!ctx.setConfig) return 'This daemon cannot edit routing.yaml.';
        if (activeConfig) {
          if (ctx.route?.plugins?.[PLUGIN_ID] === true || typeof ctx.route?.plugins?.[PLUGIN_ID] === 'object') {
            return 'Router is already enabled on this chat.';
          }
        }
        const fallbackRaw = activeConfig
          ? ctx.config
          : inheritedProfileConfig(api, ctx.profileName);
        const fallbackCheck = fallbackRaw ? validateRouterConfig(fallbackRaw) : undefined;
        if (!fallbackCheck?.ok) {
          return 'No valid router/tiers configuration found to inherit yet. Run /router set to configure tiers for this chat.';
        }
        const res = ctx.setConfig('route', true);
        return res.ok
          ? `Router enabled on this chat (${res.path ?? 'route'}).`
          : `Could not enable router: ${res.reason}`;
      }

      if (sub === 'off') {
        if (!ctx.setConfig) return 'This daemon cannot edit routing.yaml.';
        setup.clear(ctx.key);
        const res = ctx.setConfig('route', false);
        return res.ok
          ? `Router disabled on this chat (${res.path ?? 'route'}).`
          : `Could not disable router: ${res.reason}`;
      }

      if (sub === 'auto') {
        store.setPin(ctx.key, null);
        return 'Router resumed automatic tier selection for this session.';
      }

      if (sub === 'set') {
        const lowerRest = rest.toLowerCase();
        const isGlobal = lowerRest === 'global' || lowerRest.startsWith('global ');
        const scope = isGlobal ? 'instance' : 'route';
        const inlineText = isGlobal ? rest.slice(6).trim() : rest;
        return await setup.start(ctx, scope, inlineText, activeConfig);
      }

      if (sub === 'confirm') {
        return setup.confirm(ctx);
      }

      if (sub === 'cancel') {
        return setup.cancel(ctx);
      }

      if (activeConfig) {
        const tierName = findTierName(activeConfig, sub);
        if (tierName && !rest) {
          const tier = activeConfig.tiers[tierName];
          store.setPin(ctx.key, tierName);
          return `Pinned session to tier "${tierName}" (${tier.model}${tier.effort ? ` / ${tier.effort}` : ''}). Send /router auto to unpin.`;
        }
      }

      const validTiers = activeConfig ? activeConfig.tierOrder.join(', ') : '(none)';
      return `Unknown /router command "${sub}". Try on, off, auto, set, confirm, cancel, help${activeConfig ? `, or a tier (${validTiers})` : ''}.`;
    },
  };
}
