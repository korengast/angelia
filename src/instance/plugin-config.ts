import { closeSync, constants, existsSync, fchmodSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isAlias, isMap, isSeq, parseDocument, YAMLMap, type Document } from 'yaml';
import { loadConfigText } from './config/load.js';
import { PluginId, type Config, type Route } from './config/schema.js';
import { withTableLock } from './init.js';
import { INSTANCE_DIR, pluginsDir } from './instance.js';
import { beyond, pendingRefusal, routeTableKey, tablePath, writeAccepted } from './accepted.js';
import { effectivePluginConfig, isPluginGloballyDisabled, normalizeInstancePlugin, pluginScopedToRoute } from '../plugin/config.js';
import { pluginHash, readPins } from '../plugin/pins.js';

export type PluginConfigScope =
  | { kind: 'instance' }
  | { kind: 'profile'; profile: string }
  | { kind: 'route'; profile: string; route: Pick<Route, 'platform' | 'chat' | 'thread'> };

export interface SetPluginConfigOpts {
  table: string;
  /** The daemon's live config: updated in place once the change is accepted and on disk. */
  cfg: Config;
  pluginId: string;
  scope: PluginConfigScope;
  /** New plugin entry value (`null` deletes the entry at `scope`). */
  value: boolean | Record<string, unknown> | null;
  instance?: string;
  now?: Date;
  /** Verify the plugin's installed folder matches its owner-accepted SHA-256 pin (default true). */
  checkPin?: boolean;
}

const sameRouteTarget = (a: Pick<Route, 'platform' | 'chat' | 'thread'>, b: Pick<Route, 'platform' | 'chat' | 'thread'>) =>
  a.platform === b.platform && a.chat === b.chat && (a.thread ?? undefined) === (b.thread ?? undefined);

/** Resolve any YAML alias on `parent.get(key)` and ensure a plain `YAMLMap` at `parent[key]`. */
function ensurePlainMap(doc: Document, parent: YAMLMap, key: string): YAMLMap {
  let node: unknown = parent.get(key, true);
  if (isAlias(node)) {
    const target = node.resolve(doc);
    if (target === undefined || !isMap(target)) throw new Error(`${key} alias does not resolve to a YAML mapping`);
    const copy = doc.createNode(target.toJS(doc));
    if (!isMap(copy)) throw new Error(`${key} is not a YAML mapping`);
    parent.set(key, copy);
    return copy;
  }
  if (node === undefined || node === null) {
    const empty = new YAMLMap();
    parent.set(key, empty);
    return empty;
  }
  if (!isMap(node)) throw new Error(`${key} is not a YAML mapping`);
  return node;
}

function normalizeInstanceValue(value: boolean | Record<string, unknown>): boolean | { enabled: boolean; config: Record<string, unknown> } {
  if (typeof value === 'boolean') return value;
  const keys = Object.keys(value);
  const looksLikeEntry = keys.length > 0 && keys.every((k) => k === 'enabled' || k === 'config')
    && (typeof value.enabled === 'boolean' || (value.config !== undefined && typeof value.config === 'object' && value.config !== null && !Array.isArray(value.config)));
  if (looksLikeEntry) {
    return {
      enabled: typeof value.enabled === 'boolean' ? value.enabled : true,
      config: value.config && typeof value.config === 'object' && !Array.isArray(value.config)
        ? value.config as Record<string, unknown>
        : {},
    };
  }
  return { enabled: true, config: value };
}

function assertPinnedCode(pluginId: string, state: string): void {
  const root = pluginsDir(state);
  if (!existsSync(root) || lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) {
    throw new Error('not updating plugin config: plugins directory is missing or a symbolic link');
  }
  const pins = readPins(state);
  const expected = pins[pluginId];
  if (!expected) throw new Error(`not updating plugin config: plugin "${pluginId}" is not pinned; run angelia accept or /restart confirm`);
  const dir = join(root, pluginId);
  if (!existsSync(dir) || lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) {
    throw new Error(`not updating plugin config: plugin "${pluginId}" directory is missing or a link`);
  }
  const actual = pluginHash(dir);
  if (actual !== expected) {
    throw new Error(`not updating plugin config: plugin "${pluginId}" code changed since last accept; run angelia accept or /restart confirm`);
  }
}

/**
 * Owner-confirmed atomic plugin config edit (`plugins:`, `profiles.<name>.plugins:`, or
 * `routes[].plugins:`): runs under the routing table lock, requires an already-accepted table and
 * matching code pin, refuses widening enablement beyond already-accepted scopes, validates the table,
 * verifies no unrelated diff via `beyond()`, writes a 0600 backup + atomic table write +
 * `accepted.json` (rolling back on error), and mutates `o.cfg` in place.
 */
export function setPluginConfig(o: SetPluginConfigOpts): { path: string } {
  PluginId.parse(o.pluginId);
  return withTableLock(o.table, 'updating plugin config', () => setPluginConfigLocked(o));
}

function setPluginConfigLocked(o: SetPluginConfigOpts): { path: string } {
  const state = o.instance ?? INSTANCE_DIR;
  if (o.checkPin !== false) assertPinnedCode(o.pluginId, state);

  const table = realpathSync(o.table);
  const text = readFileSync(table, 'utf8');
  const live = loadConfigText(text, o.table);
  const pending = pendingRefusal(live, state);
  if (pending) throw new Error(`not updating plugin config: ${pending}`);

  const doc = parseDocument(text);
  const root = doc.contents;
  if (!(root instanceof YAMLMap)) throw new Error(`${o.table} root must be a YAML mapping`);

  let routeIdx = -1;
  if (o.scope.kind === 'instance') {
    const pluginsMap = ensurePlainMap(doc, root, 'plugins');
    if (o.value === null) {
      pluginsMap.delete(o.pluginId);
      if (!pluginsMap.items.length) root.delete('plugins');
    } else {
      pluginsMap.set(o.pluginId, doc.createNode(normalizeInstanceValue(o.value)));
    }
  } else if (o.scope.kind === 'profile') {
    const profilesMap = ensurePlainMap(doc, root, 'profiles');
    let profileNode: unknown = profilesMap.get(o.scope.profile, true);
    if (isAlias(profileNode)) {
      const target = profileNode.resolve(doc);
      if (target === undefined || !isMap(target)) throw new Error(`profile ${o.scope.profile} alias does not resolve to a mapping`);
      const copy = doc.createNode(target.toJS(doc));
      profilesMap.set(o.scope.profile, copy);
      profileNode = copy;
    }
    if (!(profileNode instanceof YAMLMap)) throw new Error(`no profile ${o.scope.profile} in ${o.table}`);
    const pluginsMap = ensurePlainMap(doc, profileNode, 'plugins');
    if (o.value === null) {
      pluginsMap.delete(o.pluginId);
      if (!pluginsMap.items.length) profileNode.delete('plugins');
    } else {
      pluginsMap.set(o.pluginId, doc.createNode(o.value));
    }
  } else {
    const routesSeq = doc.get('routes', true);
    if (!isSeq(routesSeq)) throw new Error(`no routes in ${o.table}`);
    let routeNode: YAMLMap | undefined;
    for (let idx = 0; idx < routesSeq.items.length; idx++) {
      let item: unknown = routesSeq.items[idx];
      if (isAlias(item)) item = item.resolve(doc);
      if (!(item instanceof YAMLMap)) continue;
      const t = item.get('thread');
      const thread = t === undefined || t === null ? undefined : String(t);
      if (String(item.get('profile')) === o.scope.profile
        && sameRouteTarget({ platform: String(item.get('platform')) as Route['platform'], chat: String(item.get('chat')), thread }, o.scope.route)) {
        routeIdx = idx;
        if (isAlias(routesSeq.items[idx])) {
          const copy = doc.createNode(item.toJS(doc));
          if (!(copy instanceof YAMLMap)) throw new Error('route alias does not resolve to a mapping');
          routesSeq.items[idx] = copy;
          routeNode = copy;
        } else {
          routeNode = item;
        }
        break;
      }
    }
    if (routeIdx < 0 || !routeNode) {
      throw new Error(`no route ${o.scope.route.platform}:${o.scope.route.chat} on profile ${o.scope.profile} in ${o.table}`);
    }
    const pluginsMap = ensurePlainMap(doc, routeNode, 'plugins');
    if (o.value === null) {
      pluginsMap.delete(o.pluginId);
      if (!pluginsMap.items.length) routeNode.delete('plugins');
    } else {
      pluginsMap.set(o.pluginId, doc.createNode(o.value));
    }
  }

  const next = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
  let fresh: Config;
  try { fresh = loadConfigText(next, o.table); }
  catch (e) { throw new Error(`not updating plugin config: the table would not load with it (${(e as Error).message})`); }

  if (o.scope.kind === 'route') {
    const r = fresh.routes[routeIdx];
    if (!r || r.profile !== o.scope.profile || !sameRouteTarget(r, o.scope.route)) {
      throw new Error('not updating plugin config: the route changed while the table was written');
    }
  }

  if (isPluginGloballyDisabled(live, o.pluginId)) {
    throw new Error(`not updating plugin config: plugin "${o.pluginId}" is disabled at instance level; edit routing.yaml and run angelia accept or /restart confirm`);
  }
  if (o.scope.kind === 'instance' && !normalizeInstancePlugin(live.plugins[o.pluginId]).enabled) {
    throw new Error(`not updating plugin config: plugin "${o.pluginId}" is not enabled at instance level; edit routing.yaml and run angelia accept or /restart confirm`);
  }
  if (o.scope.kind === 'profile' && effectivePluginConfig(live, o.scope.profile, o.pluginId) === undefined) {
    throw new Error(`not updating plugin config: plugin "${o.pluginId}" is not enabled on profile "${o.scope.profile}"; edit routing.yaml and run angelia accept or /restart confirm`);
  }
  if (o.scope.kind === 'route' && !pluginScopedToRoute(live, o.scope.profile, o.pluginId, live.routes[routeIdx])) {
    throw new Error(`not updating plugin config: plugin "${o.pluginId}" is not enabled on this route or profile; edit routing.yaml and run angelia accept or /restart confirm`);
  }

  const allowedPath = o.scope.kind === 'instance'
    ? tablePath('plugins', o.pluginId)
    : o.scope.kind === 'profile'
      ? tablePath('profiles', o.scope.profile, 'plugins', o.pluginId)
      : tablePath('routes', routeTableKey(fresh, routeIdx), 'plugins', o.pluginId);

  const extra = beyond(state, fresh, [allowedPath]).filter((line) => {
    if (o.scope.kind !== 'route') return true;
    const parent = tablePath('routes', routeTableKey(fresh, routeIdx), 'plugins');
    const had = live.routes[routeIdx]?.plugins;
    const has = fresh.routes[routeIdx]?.plugins;
    if (had === undefined && has !== undefined && line === `${parent}: new`) return false;
    if (o.value === null && has === undefined && line === `${parent}: removed`
      && (!had || Object.keys(had).every((k) => k === o.pluginId))) return false;
    return true;
  });
  if (extra.length) {
    throw new Error(`not updating plugin config: the routing table changed while it was read (${extra.join('; ')})`);
  }

  const stamp = (o.now ?? new Date()).toISOString().replace(/[:.]/g, '-').slice(0, 23);
  const mode = statSync(table).mode & 0o777;
  const backupName = `${basename(table)}.${stamp}-${++backupSeq}.bak`;
  writeAtomic(join(dirname(table), backupName), text, 0o600);
  prunePluginBackups(table, 20, backupName);
  writeAtomic(table, next, mode);
  try {
    writeAccepted(fresh, state);
  } catch (e) {
    writeAtomic(table, text, mode);
    throw e;
  }

  if (o.scope.kind === 'instance') {
    for (const k of Object.keys(o.cfg.plugins)) delete o.cfg.plugins[k];
    Object.assign(o.cfg.plugins, fresh.plugins);
  } else if (o.scope.kind === 'profile') {
    o.cfg.profiles[o.scope.profile] = fresh.profiles[o.scope.profile];
  } else {
    o.cfg.routes.splice(0, o.cfg.routes.length, ...fresh.routes);
  }
  return { path: allowedPath };
}

let backupSeq = 0;

function prunePluginBackups(table: string, keep = 20, preserve?: string): void {
  try {
    const dir = dirname(table);
    const escapedBase = basename(table).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${escapedBase}\\.(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3})-(\\d+)\\.bak$`);
    const found: { name: string; stamp: string; seq: number }[] = [];
    for (const name of readdirSync(dir)) {
      const m = re.exec(name);
      if (m) found.push({ name, stamp: m[1], seq: Number(m[2]) });
    }
    found.sort((a, b) => (b.stamp !== a.stamp ? b.stamp.localeCompare(a.stamp) : b.seq - a.seq));
    const kept = new Set<string>();
    if (preserve && found.some((f) => f.name === preserve)) kept.add(preserve);
    for (const f of found) {
      if (kept.size >= keep) break;
      kept.add(f.name);
    }
    for (const f of found) {
      if (kept.has(f.name)) continue;
      try { unlinkSync(join(dir, f.name)); } catch { /* best-effort */ }
    }
  } catch { /* best-effort */ }
}

function writeAtomic(path: string, text: string, mode: number): void {
  const tmp = `${path}.tmp-${process.pid}`;
  try { unlinkSync(tmp); } catch { /* not there */ }
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, text); fchmodSync(fd, mode); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
}
