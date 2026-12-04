import type { Config, InstancePluginEntry, ProfilePluginEntry } from '../instance/config/schema.js';

export interface NormalizedInstancePlugin {
  enabled: boolean;
  config: Record<string, unknown>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Normalize one top-level `plugins.<id>` entry to `{ enabled, config }`. */
export function normalizeInstancePlugin(entry: InstancePluginEntry | undefined): NormalizedInstancePlugin {
  if (entry === undefined) return { enabled: false, config: {} };
  if (typeof entry === 'boolean') return { enabled: entry, config: {} };
  return { enabled: entry.enabled, config: { ...entry.config } };
}

/** True when top-level `plugins.<id>` explicitly disables the plugin (`false` or `{ enabled: false }`).
 *  Acts as an instance-wide kill-switch even if individual profiles configure the plugin. */
export function isPluginGloballyDisabled(cfg: Pick<Config, 'plugins'>, id: string): boolean {
  if (!Object.hasOwn(cfg.plugins, id)) return false;
  return !normalizeInstancePlugin(cfg.plugins[id]).enabled;
}

/** Normalize one profile's `profiles.<name>.plugins.<id>` entry (`undefined` when off or absent). */
export function normalizeProfilePlugin(entry: ProfilePluginEntry | undefined): Record<string, unknown> | undefined {
  if (entry === undefined || entry === false) return undefined;
  if (entry === true) return {};
  return isRecord(entry) ? { ...entry } : undefined;
}

/** Sorted unique plugin IDs active for this table: enabled at top level (`plugins:`) OR enabled on
 *  at least one profile (`profiles.<name>.plugins:`), unless top-level explicitly disables it. */
export function enabledPluginIds(cfg: Pick<Config, 'plugins' | 'profiles'>): string[] {
  const active = new Set<string>();
  for (const [id, entry] of Object.entries(cfg.plugins)) {
    if (normalizeInstancePlugin(entry).enabled) active.add(id);
  }
  for (const p of Object.values(cfg.profiles)) {
    for (const [id, entry] of Object.entries(p.plugins)) {
      if (isPluginGloballyDisabled(cfg, id)) continue;
      if (normalizeProfilePlugin(entry) !== undefined) active.add(id);
    }
  }
  return [...active].sort();
}

/** Top-level config object for plugin `id` (defaults to `{}`). */
export function instancePluginConfig(cfg: Pick<Config, 'plugins'>, id: string): Record<string, unknown> {
  return normalizeInstancePlugin(cfg.plugins[id]).config;
}

/** Effective config for `id` on `profileName`, merging top-level config with profile overrides.
 *  Returns `undefined` when the plugin is globally disabled or not enabled on that profile. */
export function profilePluginConfig(
  cfg: Pick<Config, 'plugins' | 'profiles'>,
  profileName: string,
  id: string,
): Record<string, unknown> | undefined {
  if (isPluginGloballyDisabled(cfg, id)) return undefined;
  const profile = cfg.profiles[profileName];
  if (!profile) return undefined;
  const perProfile = normalizeProfilePlugin(profile.plugins[id]);
  if (perProfile === undefined) return undefined;
  return { ...instancePluginConfig(cfg, id), ...perProfile };
}
