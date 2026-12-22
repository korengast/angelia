import { dirname, join, resolve } from 'node:path';
import { isGroupChat } from '../../core/types.js';
import type { Platform } from '../../core/types.js';

/**
 * Roles and shortcuts (docs/plans/roles.md, ADR 0025): a short table expanded to the full one the rest of
 * Angelia reads. It runs once, on the parsed YAML, before the schema (load.ts). The file itself is never
 * rewritten with what a role means, so a short table stays short. A table with none of the new keys
 * comes back as the same object, untouched.
 *
 * Order: what the profile or route writes, then its role, then `defaults`, then the built-in default.
 * Anything of the wrong shape is left as it is, for the schema to name.
 */
export type RoleName = 'admin' | 'owner' | 'customer';
type Raw = Record<string, unknown>;

const FULL_ACCESS: Raw = {
  permission_mode: 'bypassPermissions', unsafe_ok: true, shell: true, sandbox: false, isolated: false,
  connectors: 'all', answer_from: ['*'], accept_from: ['*'],
};

/** What each role sets on a profile that does not say otherwise. Capabilities ("all but denied", or only
 *  the listed ones) and folder rules are not fields: resolve.ts and compile.ts read `role` for them. */
export const ROLES: Record<RoleName, Raw> = {
  // jobs.agent_edit stays unset for admin: shared_write keeps its job file the owner's (jobs-edit.ts).
  admin: { ...FULL_ACCESS, shared_write: true },
  owner: { ...FULL_ACCESS, shared_write: false, jobs: { agent_edit: true } },
  customer: {
    permission_mode: 'acceptEdits', permissions: 'refuse', unsafe_ok: false, shell: false, sandbox: true, isolated: true,
    shared_write: false, connectors: 'granted', answer_from: [], accept_from: [], jobs: { agent_edit: false },
    chrome: false, media_tags: false, agent_commands: [], memory: { session_notes: false, dream: false }, max_in_per_hour: 20,
  },
};

/** The keys of `defaults` that belong to one CLI: a profile takes them only when it runs that CLI. */
const CLI_DEFAULTS = ['model', 'effort', 'router', 'tui'] as const;

const isMap = (o: unknown): o is Raw => !!o && typeof o === 'object' && !Array.isArray(o);
const has = (o: Raw, k: string) => Object.hasOwn(o, k) && o[k] !== undefined;
const roleOf = (v: unknown): RoleName | undefined => (typeof v === 'string' && Object.hasOwn(ROLES, v) ? v as RoleName : undefined);
const clone = (v: unknown): unknown => structuredClone(v);

/** One profile (or the onboard: template) with its role's values under what it wrote. */
export function withRole(p: Raw, role: RoleName | undefined): Raw {
  if (!role) return p;
  const out: Raw = { ...p, role };
  for (const [k, v] of Object.entries(ROLES[role])) {
    // The older spelling of `permissions`: the two together are an error unless they agree.
    if (k === 'permissions' && has(p, 'permission_prompts')) continue;
    if (!has(p, k)) out[k] = clone(v);
    // Blocks merge key by key: `jobs: { agent_jobs_max: 3 }` does not undo the role's agent_edit.
    else if (isMap(v) && isMap(p[k])) out[k] = { ...clone(v) as Raw, ...p[k] };
  }
  // Rules with no default of their own keep the customer's refuse, never the schema's ask: `approve: [x]`
  // must not turn every other request into a question in a customer's chat.
  if (role === 'customer' && isMap(p.permissions) && !has(p.permissions, 'default')) out.permissions = { ...p.permissions, default: 'refuse' };
  return out;
}

/** `whatsapp:15551234567` as it stands; a bare id when the table sets up one platform. Throws why not. */
function ownerIds(list: unknown[], platforms: Platform[]): string[] {
  return list.map((x) => {
    const s = String(x).trim();
    if (/^(whatsapp|telegram):[^\s:]+$/.test(s)) return s;
    if (!s || /[\s:]/.test(s)) throw new Error(`owners: "${s}" is not a platform:id, like whatsapp:15551234567`);
    if (platforms.length !== 1) throw new Error(`owners: write "${s}" with its platform (whatsapp:${s} or telegram:${s}): an id means something only on its own platform`);
    return `${platforms[0]}:${s}`;
  });
}

/** Does a new profile get a role (onboarding asks whom the chat is for), given the expanded table? */
export const rolesOn = (cfg: { defaults: { role?: RoleName }; onboard?: { profile: Raw } }): boolean => cfg.defaults.role !== undefined || has(cfg.onboard?.profile ?? {}, 'role');

/** Expand roles and shortcuts. `tablePath`: where the table is, the base of an omitted `cwd`. */
export function expandRoles(raw: unknown, tablePath: string): unknown {
  if (!isMap(raw)) return raw;
  const d = isMap(raw.defaults) ? raw.defaults : {};
  const profiles = isMap(raw.profiles) ? raw.profiles : {};
  const cliDefaults = has(d, 'backend') || CLI_DEFAULTS.some((k) => has(d, k));
  const used = has(raw, 'owners') || has(d, 'role') || cliDefaults
    || Object.values(profiles).some((p) => p === null || (isMap(p) && (has(p, 'role') || !has(p, 'cwd'))));
  if (!used) return raw;

  const out: Raw = { ...raw };
  const owners = Array.isArray(raw.owners)
    ? ownerIds(raw.owners, (['whatsapp', 'telegram'] as const).filter((x) => has(raw, x)))
    : undefined;
  const ownersOn = (platform: unknown) => (owners ?? []).filter((x) => x.startsWith(`${String(platform)}:`)).map((x) => x.slice(x.indexOf(':') + 1));
  if (owners) {
    out.owners = owners;
    // Ids here carry no platform (schema.ts); platformOwners counts one only where the table knows it.
    if (isMap(raw.onboard) && !has(raw.onboard, 'owners')) out.onboard = { ...raw.onboard, owners: [...new Set(owners.map((x) => x.slice(x.indexOf(':') + 1)))] };
    if (!has(raw, 'turn_origin')) out.turn_origin = { owners };
    else if (isMap(raw.turn_origin) && !has(raw.turn_origin, 'owners')) out.turn_origin = { ...raw.turn_origin, owners };
  }

  const defaultBackend = has(d, 'backend') ? d.backend : 'claude-code';
  const roles = new Map<string, RoleName>();
  if (isMap(raw.profiles)) {
    out.profiles = Object.fromEntries(Object.entries(profiles).map(([name, v]) => {
      // `accountant:` with nothing after it is a profile with every default.
      const given = v === null ? {} : v;
      if (!isMap(given)) return [name, v];
      const role = roleOf(has(given, 'role') ? given.role : d.role);
      if (role) roles.set(name, role);
      const p = { ...withRole(given, role) };
      if (!has(p, 'cwd')) {
        if (/[/\\]|^\.{1,2}$|^$/.test(name)) throw new Error(`profiles.${JSON.stringify(name)}: this name cannot be a folder name, so give it a cwd`);
        p.cwd = join(dirname(resolve(tablePath)), 'profiles', name);
      }
      if (!has(p, 'backend') && has(d, 'backend')) p.backend = clone(d.backend);
      if ((has(p, 'backend') ? p.backend : 'claude-code') === defaultBackend) for (const k of CLI_DEFAULTS) if (!has(p, k) && has(d, k)) p[k] = clone(d[k]);
      return [name, p];
    }));
  }

  if (Array.isArray(raw.routes)) {
    out.routes = raw.routes.map((r: unknown) => {
      if (!isMap(r)) return r;
      const route = { ...r };
      const role = roles.get(String(r.profile));
      if (owners && !has(r, 'owners')) route.owners = ownersOn(r.platform);
      if (role === 'customer') {
        if (!has(r, 'allow_from')) route.allow_from = ['*'];
        if (!has(r, 'dm_owner')) route.dm_owner = false;
      }
      if ((role === 'owner' || role === 'admin') && !has(r, 'mention') && (r.platform === 'whatsapp' || r.platform === 'telegram') && isGroupChat(r.platform, String(r.chat))) route.mention = 'any';
      return route;
    });
  }
  return out;
}

/** The role's fields a profile sets to something else, for `angelia profiles` and check-config. */
export function overRole(p: { role?: RoleName } & Raw): string[] {
  if (!p.role) return [];
  const same = (want: unknown, got: unknown): boolean => (isMap(want)
    ? Object.entries(want).every(([k, v]) => same(v, isMap(got) ? got[k] : undefined))
    : JSON.stringify(want) === JSON.stringify(got));
  return Object.entries(ROLES[p.role]).filter(([k, v]) => !same(v, p[k])).map(([k]) => k);
}
