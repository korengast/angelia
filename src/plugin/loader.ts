import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Config } from '../instance/config/schema.js';
import { PluginId } from '../instance/config/schema.js';
import { isInside } from '../core/paths.js';
import { configPath as resolveConfigPath, pluginsDir, workspaceDir } from '../instance/instance.js';
import { effectivePluginConfig, enabledPluginIds, instancePluginConfig, profilePluginConfig } from './config.js';
import { PluginRegistry, withTimeout, type PluginTimeouts } from './registry.js';
import { pluginHash, readPins } from './pins.js';
import {
  CORE_FEATURES,
  PLUGIN_API_VERSION,
  type AngeliaPlugin,
  type PluginApi,
  type PluginManifest,
  type PluginMode,
} from './types.js';

let cachedAngeliaVersion: string | undefined;

function angeliaPackageVersion(): string {
  if (cachedAngeliaVersion !== undefined) return cachedAngeliaVersion;
  let dir = dirname(realpathSync(fileURLToPath(import.meta.url)));
  for (let i = 0; i < 6; i++, dir = dirname(dir)) {
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown; version?: unknown };
      if (pkg.name === 'angelia-gateway' && typeof pkg.version === 'string' && pkg.version.trim()) {
        cachedAngeliaVersion = pkg.version.trim();
        return cachedAngeliaVersion;
      }
    } catch { /* keep walking */ }
  }
  cachedAngeliaVersion = '0.0.0';
  return cachedAngeliaVersion;
}

let contractHookInstalled = false;
/** Real paths of the plugin roots this process loaded from (tests use several). */
const pluginRoots = new Set<string>();

/**
 * The plugin folder (`<root>/<id>`) that holds `file`, when `file` is inside a known plugins root.
 * Exported for tests.
 */
export function pluginFolderOf(file: string, roots: Iterable<string> = pluginRoots): string | undefined {
  for (const root of roots) {
    const rel = relative(root, file);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    const id = rel.split(sep)[0];
    if (id && id !== 'node_modules') return join(root, id);
  }
  return undefined;
}

/**
 * Whether a module that `parentURL` imports may resolve to `url`: code inside a plugin folder may load
 * only `node:` builtins, the contract, and files inside its own folder (its pinned node_modules among
 * them). A bare import that Node finds higher up (`~/.angelia/node_modules`, `~/node_modules`, a
 * package the plugin did not declare) is outside the pin, so it is refused. Exported for tests.
 */
export function pluginImportProblem(parentURL: string | undefined, url: string, roots: Iterable<string> = pluginRoots): string | undefined {
  if (!parentURL?.startsWith('file:') || !url.startsWith('file:')) return undefined;
  let parent: string;
  try { parent = realpathSync(fileURLToPath(parentURL)); } catch { parent = fileURLToPath(parentURL); }
  const folder = pluginFolderOf(parent, roots);
  if (!folder) return undefined;
  let target: string;
  try { target = realpathSync(fileURLToPath(url)); } catch { target = fileURLToPath(url); }
  if (isInside(target, folder)) return undefined;
  return `plugin code may import only node: builtins, angelia-gateway/plugin and files in its own folder; refused ${target}`;
}

/**
 * Map `import 'angelia-gateway/plugin'` inside loaded plugins to this runtime's own contract
 * entrypoint (working both from `src/` under `tsx` and from `dist/` after install/build without
 * planting symlinks inside `~/.angelia/plugins/`), and keep every other import of plugin code inside
 * its own folder (pluginImportProblem).
 */
export function ensurePluginContractHook(): void {
  if (contractHookInstalled) return;
  contractHookInstalled = true;
  const selfUrl = import.meta.url.endsWith('.ts')
    ? new URL('./index.ts', import.meta.url).href
    : new URL('./index.js', import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'angelia-gateway/plugin') {
        return { url: selfUrl, shortCircuit: true };
      }
      const out = nextResolve(specifier, context);
      const problem = pluginRoots.size ? pluginImportProblem(context.parentURL, out.url) : undefined;
      if (problem) throw new Error(problem);
      return out;
    },
  });
}

export interface InspectedPlugin {
  id: string;
  version: string;
  apiVersion: number;
  dir: string;
  entry: string;
  manifest: PluginManifest;
}

function resolveExportTarget(exp: unknown): string | undefined {
  if (typeof exp === 'string') return exp;
  if (!exp || typeof exp !== 'object') return undefined;
  const obj = exp as Record<string, unknown>;
  if ('.' in obj) return resolveExportTarget(obj['.']);
  if (typeof obj.import === 'string') return obj.import;
  if (typeof obj.default === 'string') return obj.default;
  if (obj.import && typeof obj.import === 'object') return resolveExportTarget(obj.import);
  return undefined;
}

/**
 * Inspect an installed or staged plugin directory without running its code. Validates `package.json`,
 * `angelia.apiVersion === 1`, and realpath containment of the resolved entrypoint inside `dir`.
 */
/** The `dependencies` names in a plugin's package.json. */
function declaredDependencies(dir: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies?: unknown };
    return pkg.dependencies && typeof pkg.dependencies === 'object' ? Object.keys(pkg.dependencies) : [];
  } catch { return []; }
}

export function readPluginManifest(dir: string, expectedId?: string): InspectedPlugin {
  let st;
  try { st = lstatSync(dir); }
  catch (e) { throw new Error(`cannot open plugin folder ${dir}: ${(e as Error).message}`); }
  if (st.isSymbolicLink()) throw new Error(`plugin folder must not be a symbolic link: ${dir}`);
  if (!st.isDirectory()) throw new Error(`plugin path is not a directory: ${dir}`);
  const realDir = realpathSync(dir);
  const pkgPath = join(realDir, 'package.json');
  let pkgStat;
  try { pkgStat = lstatSync(pkgPath); }
  catch { throw new Error(`plugin ${dir} has no package.json`); }
  if (pkgStat.isSymbolicLink() || !pkgStat.isFile()) throw new Error(`plugin package.json must be a plain file`);
  let manifest: PluginManifest;
  try { manifest = JSON.parse(readFileSync(pkgPath, 'utf8')) as PluginManifest; }
  catch (e) { throw new Error(`invalid plugin package.json: ${(e as Error).message}`); }

  const meta = manifest.angelia;
  if (!meta || typeof meta !== 'object') throw new Error(`package.json is missing "angelia": { "apiVersion": ${PLUGIN_API_VERSION} }`);
  if (meta.apiVersion !== PLUGIN_API_VERSION) {
    throw new Error(`plugin apiVersion ${String(meta.apiVersion)} is unsupported (expected ${PLUGIN_API_VERSION})`);
  }

  const rawId = expectedId ?? meta.name ?? manifest.name?.replace(/^@[^/]+\//, '')?.replace(/^angelia-plugin-/, '');
  const idCheck = PluginId.safeParse(rawId);
  if (!idCheck.success) throw new Error(`invalid plugin id "${String(rawId)}": ${idCheck.error.issues[0]?.message}`);
  if (meta.name && expectedId && meta.name !== expectedId) {
    throw new Error(`plugin declares name "${meta.name}", expected "${expectedId}"`);
  }

  const target = resolveExportTarget(manifest.exports)
    ?? (typeof manifest.main === 'string' && manifest.main ? manifest.main : undefined)
    ?? (existsSync(join(realDir, 'index.mjs')) ? './index.mjs' : './index.js');
  const candidate = join(realDir, target);
  if (!existsSync(candidate)) throw new Error(`plugin entry does not exist: ${target}`);
  const realEntry = realpathSync(candidate);
  if (!isInside(realEntry, realDir)) {
    throw new Error(`plugin entry escapes its folder: ${target}`);
  }
  return {
    id: idCheck.data,
    version: typeof manifest.version === 'string' ? manifest.version : '0.0.0',
    apiVersion: meta.apiVersion,
    dir: realDir,
    entry: realEntry,
    manifest,
  };
}

export interface LoadPluginsOptions {
  mode: PluginMode;
  stateDir: string;
  configPath?: string;
  log?: (line: string) => void;
  apiSocket?: string;
  apiToken?: string;
  notifyOwner?: (text: string) => Promise<boolean>;
  emitEvent?: (key: string, event: Record<string, unknown>) => void;
  /** Time limits for awaited plugin callbacks (tests shorten them). */
  timeouts?: Partial<PluginTimeouts>;
  /** Remembers the last alerted error per plugin across restarts (daemon mode). */
  alertStateFile?: string;
  /** Check each plugin's code against the hash pinned when the owner accepted it. Default true. */
  verifyPins?: boolean;
}

function normalizeModuleExport(mod: Record<string, unknown>): Partial<AngeliaPlugin> {
  const def = mod.default;
  if (def && typeof def === 'object' && !Array.isArray(def)) {
    return def as Partial<AngeliaPlugin>;
  }
  return {
    apiVersion: mod.apiVersion as AngeliaPlugin['apiVersion'],
    name: typeof mod.name === 'string' ? mod.name : undefined,
    register: typeof mod.register === 'function' ? (mod.register as AngeliaPlugin['register']) : undefined,
  };
}

function buildPluginApi(
  registry: PluginRegistry,
  cfg: Config,
  id: string,
  pluginDir: string,
  opts: LoadPluginsOptions,
): PluginApi {
  const log = opts.log ?? (() => {});
  const cfgPath = opts.configPath ?? resolveConfigPath();
  const wsDir = workspaceDir(opts.stateDir);
  const guard = <T>(phase: string, fn: () => T) => {
    if (!registry.isActive(id)) return;
    fn();
    void phase;
  };
  return {
    id,
    apiVersion: PLUGIN_API_VERSION,
    angeliaVersion: angeliaPackageVersion(),
    features: CORE_FEATURES,
    mode: opts.mode,
    pluginDir,
    stateDir: opts.stateDir,
    workspaceDir: wsDir,
    configPath: cfgPath,
    cfg,
    get config() { return instancePluginConfig(cfg, id); },
    ...(opts.apiSocket ? { apiSocket: opts.apiSocket } : {}),
    ...(opts.mode === 'daemon' && opts.apiToken ? { apiToken: opts.apiToken } : {}),
    profileConfig: (profileName) => profilePluginConfig(cfg, profileName, id),
    routeConfig: (route, profileName) => effectivePluginConfig(cfg, profileName, id, route),
    log: (line) => log(`plugin[${id}]: ${line}`),
    notifyOwner: (text) => (opts.notifyOwner ? opts.notifyOwner(text) : Promise.resolve(false)),
    // Namespaced: a plugin can never forge a core event type such as turn-end on /events.
    emitEvent: (key, event) => opts.emitEvent?.(key, { ...event, type: `plugin:${id}:${typeof event.type === 'string' && event.type ? event.type : 'event'}` }),
    onStart: (fn) => guard('onStart', () => registry.addStartHook(id, fn)),
    onStop: (fn) => guard('onStop', () => registry.addStopHook(id, fn)),
    registerPlatform: (platform) => guard('registerPlatform', () => registry.addPlatform(id, platform)),
    registerApiRoute: (route) => guard('registerApiRoute', () => registry.addApiRoute(id, route)),
    registerHealthFeature: (name) => guard('registerHealthFeature', () => registry.addHealthFeature(id, name)),
    registerTokenVerifier: (kind, verifier) => guard('registerTokenVerifier', () => registry.addTokenVerifier(id, kind, verifier)),
    onEvent: (fn) => guard('onEvent', () => registry.addEventListener(id, fn)),
    registerCliCommand: (command) => guard('registerCliCommand', () => registry.addCliCommand(id, command)),
    registerProfileSubcommand: (command) => guard('registerProfileSubcommand', () => registry.addProfileSubcommand(id, command)),
    registerChatCommand: (command) => guard('registerChatCommand', () => registry.addChatCommand(id, command)),
    registerChatStatus: (fn) => guard('registerChatStatus', () => registry.addChatStatus(id, fn)),
    registerReplyHandler: (handler) => guard('registerReplyHandler', () => registry.addReplyHandler(id, handler)),
    registerStatusProvider: (fn) => guard('registerStatusProvider', () => registry.addStatusProvider(id, fn)),
    registerConfigChecker: (fn) => guard('registerConfigChecker', () => registry.addConfigChecker(id, fn)),
    registerTurnHook: (hook) => guard('registerTurnHook', () => registry.addTurnHook(id, hook)),
    registerBrainHook: (hook) => guard('registerBrainHook', () => registry.addBrainHook(id, hook)),
    registerStopCheck: (spec) => guard('registerStopCheck', () => registry.addStopCheck(id, spec)),
  };
}

/**
 * Load every enabled plugin from `~/.angelia/plugins/<id>` into a `PluginRegistry`.
 * Fault-isolated per plugin: an invalid manifest, mismatched `apiVersion`, or throwing `register()`
 * disables only that plugin and records its error for `status`, `check-config`, and one owner alert.
 */
export async function loadPlugins(cfg: Config, opts: LoadPluginsOptions): Promise<PluginRegistry> {
  const registry = new PluginRegistry(opts.log, { timeouts: opts.timeouts, alertStateFile: opts.alertStateFile });
  const ids = enabledPluginIds(cfg);
  if (!ids.length) return registry;

  ensurePluginContractHook();
  const root = pluginsDir(opts.stateDir);
  let rootReal: string | undefined;
  try {
    if (lstatSync(root).isSymbolicLink()) {
      for (const id of ids) registry.fail(id, 'load', new Error(`plugins directory must not be a symbolic link: ${root}`));
      return registry;
    }
    rootReal = realpathSync(root);
    pluginRoots.add(rootReal);
  } catch {
    for (const id of ids) registry.fail(id, 'load', new Error(`plugin "${id}" is enabled in routing.yaml, but no plugins are installed in ${root}`));
    return registry;
  }

  const pins = opts.verifyPins === false ? undefined : readPins(opts.stateDir);
  for (const id of ids) {
    registry.initPlugin({ id });
    try {
      const dir = join(root, id);
      const inspected = readPluginManifest(dir, id);
      if (!isInside(inspected.dir, rootReal)) {
        throw new Error(`plugin folder escapes ${rootReal}`);
      }
      registry.initPlugin({ id, version: inspected.version, apiVersion: inspected.apiVersion, dir: inspected.dir });
      // A declared dependency must be in the plugin's own node_modules (pinned with it); else a bare
      // import would resolve from ~/.angelia/plugins/node_modules or higher, outside the pin.
      const missing = declaredDependencies(inspected.dir).filter((d) => !existsSync(join(inspected.dir, 'node_modules', d, 'package.json')));
      if (missing.length) throw new Error(`plugin "${id}" dependencies are not installed in its own node_modules: ${missing.join(', ')} (reinstall it without --no-install)`);
      // Always hashed: this also refuses a link that leads outside the plugin folder (pins.ts).
      const hash = pluginHash(inspected.dir);
      if (pins) {
        const pinned = pins[id];
        if (!pinned) throw new Error(`plugin "${id}" code was never accepted by the owner; run angelia accept (or /restart confirm) on the host`);
        if (hash !== pinned) {
          throw new Error(`plugin "${id}" code changed since the owner accepted it; check ${inspected.dir}, then run angelia accept (or /restart confirm)`);
        }
      }
      const mtime = statSync(inspected.entry).mtimeMs;
      const startMs = registry.timeouts.startMs;
      const mod = await withTimeout(
        import(`${pathToFileURL(inspected.entry).href}?v=${mtime}`) as Promise<Record<string, unknown>>,
        startMs,
        `plugin ${id} import`,
      );
      const plugin = normalizeModuleExport(mod);
      if (plugin.apiVersion !== PLUGIN_API_VERSION) {
        throw new Error(`plugin export apiVersion ${String(plugin.apiVersion)} !== ${PLUGIN_API_VERSION}`);
      }
      if (plugin.name && plugin.name !== id) {
        throw new Error(`plugin export name "${plugin.name}" does not match configured id "${id}"`);
      }
      if (typeof plugin.register !== 'function') {
        throw new Error('plugin module does not export a register(api) function');
      }
      const api = buildPluginApi(registry, cfg, id, inspected.dir, opts);
      const register = plugin.register;
      await withTimeout(Promise.resolve().then(() => register(api)), startMs, `plugin ${id} register`);
    } catch (e) {
      registry.fail(id, 'load', e);
    }
  }
  return registry;
}
