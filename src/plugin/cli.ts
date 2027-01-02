import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument, YAMLMap, YAMLSeq } from 'yaml';
import { safeGitEnv } from '../brain/argv.js';
import { expandHome, isInside } from '../core/paths.js';
import { beyond, pendingRefusal, routeTableKey, tablePath, writeAccepted } from '../instance/accepted.js';
import { loadConfig, loadConfigText } from '../instance/config/load.js';
import { PluginId, type Config } from '../instance/config/schema.js';
import { backupConfig, withTableLock, writeTable } from '../instance/init.js';
import { INSTANCE_DIR, configPath as resolveConfigPath, pluginsDir } from '../instance/instance.js';
import { enabledPluginIds, isPluginGloballyDisabled, normalizeProfilePlugin, profilePluginConfig } from './config.js';
import { readPluginManifest } from './loader.js';
import { pinPlugins, pluginCodeState } from './pins.js';

export const PLUGIN_USAGE = [
  'usage: angelia plugin install <name|source> [--name <id>] [--ref <git-ref>] [--force] [--no-install]',
  '       angelia plugin list [--json] [--config <routing.yaml>]',
  '       angelia plugin enable <id> [--profile <name> | --route <platform:chat[#thread]>] [--accept] [--config <routing.yaml>]',
  '       angelia plugin disable <id> [--profile <name> | --route <platform:chat[#thread]>] [--accept] [--config <routing.yaml>]',
  '       angelia plugin rm <id> [--force] [--config <routing.yaml>]',
].join('\n');

const PACKAGE_PLUGINS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins');

/** Return sorted IDs of non-symlink first-party plugins bundled with this Angelia package. */
export function bundledPlugins(bundledRoot = PACKAGE_PLUGINS_DIR): string[] {
  let realRoot: string;
  try {
    if (lstatSync(bundledRoot).isSymbolicLink()) return [];
    realRoot = realpathSync(bundledRoot);
    if (!statSync(realRoot).isDirectory()) return [];
  } catch { return []; }
  const out: string[] = [];
  for (const entry of readdirSync(realRoot, { withFileTypes: true })) {
    if (!PluginId.safeParse(entry.name).success) continue;
    const full = join(realRoot, entry.name);
    try {
      const lst = lstatSync(full);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      const realCand = realpathSync(full);
      if (!isInside(realCand, realRoot)) continue;
      const pkgStat = lstatSync(join(realCand, 'package.json'));
      if (pkgStat.isSymbolicLink() || !pkgStat.isFile()) continue;
      readPluginManifest(realCand, entry.name);
      out.push(entry.name);
    } catch { /* skip invalid entry */ }
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function resolveBundledPlugin(source: string, bundledRoot = PACKAGE_PLUGINS_DIR): string | undefined {
  if (source.includes('/') || source.includes('\\') || source.startsWith('.') || source.startsWith('~')) return undefined;
  if (!PluginId.safeParse(source).success) return undefined;
  if (!lstatSafe(bundledRoot)) return undefined;
  if (lstatSync(bundledRoot).isSymbolicLink()) {
    throw new Error(`bundled plugins directory must not be a symbolic link: ${bundledRoot}`);
  }
  const realRoot = realpathSync(bundledRoot);
  const candidate = join(realRoot, source);
  if (!lstatSafe(candidate)) return undefined;
  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink()) throw new Error('must not be a symbolic link');
    if (!lst.isDirectory()) throw new Error('not a directory');
    const realCand = realpathSync(candidate);
    if (!isInside(realCand, realRoot)) throw new Error(`escapes ${realRoot}`);
    const pkgPath = join(realCand, 'package.json');
    if (!lstatSafe(pkgPath)) throw new Error('missing package.json');
    const pkgStat = lstatSync(pkgPath);
    if (pkgStat.isSymbolicLink() || !pkgStat.isFile()) throw new Error('package.json must be a plain file');
    readPluginManifest(realCand, source);
    return realCand;
  } catch (e) {
    throw new Error(`bundled plugin "${source}" is invalid: ${(e as Error).message}`);
  }
}

function excludeDotGit(root: string): (src: string) => boolean {
  return (src: string) => {
    const rel = relative(root, src);
    return !rel || !rel.split(sep).includes('.git');
  };
}

export interface PluginCliOptions {
  stateDir?: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  bundledDir?: string;
}

const VALUE_FLAGS = new Set(['--name', '--ref', '--profile', '--route', '--config']);

function parseFlags(argv: string[]): { pos: string[]; vals: Record<string, string>; bools: Set<string> } {
  const pos: string[] = [];
  const vals: Record<string, string> = {};
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force' || a === '--no-install' || a === '--json' || a === '--accept') {
      bools.add(a);
      continue;
    }
    if (VALUE_FLAGS.has(a)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${a} requires a value`);
      vals[a] = next;
      i++;
      continue;
    }
    pos.push(a);
  }
  return { pos, vals, bools };
}

function assertNoEscapingSymlinks(dir: string, realRoot = realpathSync(dir)): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) {
      let target: string;
      try { target = realpathSync(full); }
      catch { throw new Error(`dangling symlink inside plugin: ${full}`); }
      if (!isInside(target, realRoot)) {
        throw new Error(`symlink inside plugin escapes its folder: ${entry.name}`);
      }
      continue;
    }
    if (lst.isDirectory()) assertNoEscapingSymlinks(full, realRoot);
  }
}

function isTarball(path: string): boolean {
  return /\.(?:tgz|tar\.gz)$/i.test(path);
}

function isGitSource(source: string): boolean {
  return /^(?:https?:\/\/|ssh:\/\/|file:\/\/|git@)/i.test(source) || /\.git(?:#[^#]+)?$/i.test(source);
}

function extractTarball(file: string, stagedDir: string): void {
  const listing = execFileSync('tar', ['-tzf', file], { encoding: 'utf8', timeout: 30_000 });
  const entries = listing.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!entries.length) throw new Error(`archive ${file} is empty`);
  for (const entry of entries) {
    if (isAbsolute(entry) || entry.split('/').includes('..')) {
      throw new Error(`unsafe path inside plugin archive: ${entry}`);
    }
  }
  const extractDir = `${stagedDir}-extract`;
  mkdirSync(extractDir, { recursive: true, mode: 0o700 });
  try {
    execFileSync('tar', ['-xzf', file, '-C', extractDir], { encoding: 'utf8', timeout: 60_000 });
    const top = readdirSync(extractDir).filter((n) => n !== '.' && n !== '..');
    const single = top.length === 1 ? join(extractDir, top[0]) : undefined;
    const root = single && statSync(single).isDirectory() && existsSync(join(single, 'package.json'))
      ? single
      : extractDir;
    cpSync(root, stagedDir, { recursive: true, verbatimSymlinks: true });
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

function copySourceIntoStage(source: string, stagedDir: string, ref: string | undefined, env: NodeJS.ProcessEnv, bundledRoot: string): void {
  const bundled = resolveBundledPlugin(source, bundledRoot);
  if (bundled) {
    if (ref !== undefined) throw new Error('--ref is only valid for git URL sources');
    cpSync(bundled, stagedDir, {
      recursive: true,
      verbatimSymlinks: true,
      filter: excludeDotGit(bundled),
    });
    assertNoEscapingSymlinks(stagedDir);
    return;
  }
  const expanded = expandHome(source, env.HOME ?? homedir());
  if (existsSync(expanded)) {
    const st = statSync(expanded);
    if (st.isDirectory()) {
      const realSrc = realpathSync(expanded);
      cpSync(realSrc, stagedDir, {
        recursive: true,
        verbatimSymlinks: true,
        filter: excludeDotGit(realSrc),
      });
      assertNoEscapingSymlinks(stagedDir);
      return;
    }
    if (st.isFile() && isTarball(expanded)) {
      extractTarball(realpathSync(expanded), stagedDir);
      assertNoEscapingSymlinks(stagedDir);
      return;
    }
    throw new Error(`plugin source must be a directory, .tgz/.tar.gz archive, or git URL: ${source}`);
  }
  if (!isGitSource(source)) {
    const avail = bundledPlugins(bundledRoot);
    throw new Error(`plugin source not found: ${source}${avail.length ? ` (bundled plugins: ${avail.join(', ')})` : ''}`);
  }
  if (source.startsWith('-')) throw new Error(`invalid git URL: ${source}`);
  const hashAt = source.indexOf('#');
  const repoUrl = hashAt >= 0 ? source.slice(0, hashAt) : source;
  const branch = ref ?? (hashAt >= 0 ? source.slice(hashAt + 1) : undefined);
  if (branch?.startsWith('-')) throw new Error(`invalid git ref: ${branch}`);
  execFileSync(
    'git',
    ['-c', 'protocol.ext.allow=never', 'clone', '--depth', '1', ...(branch ? ['--branch', branch] : []), '-c', 'core.hooksPath=/dev/null', '--', repoUrl, stagedDir],
    { env: safeGitEnv({ ...env }), encoding: 'utf8', timeout: 120_000 },
  );
  rmSync(join(stagedDir, '.git'), { recursive: true, force: true });
  assertNoEscapingSymlinks(stagedDir);
}

/** The environment npm gets: no secrets, tokens or npm_config_* overrides from the caller. */
export function cleanInstallEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of ['PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'SHELL']) {
    if (env[k] !== undefined) out[k] = env[k];
  }
  return out;
}

function chmodTreePrivate(root: string): void {
  chmodSync(root, 0o700);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, entry.name);
    const lst = lstatSync(p);
    if (lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) chmodTreePrivate(p);
    else if (lst.isFile()) chmodSync(p, (lst.mode & 0o100) ? 0o700 : 0o600);
  }
}

function installCommand(argv: string[], stateDir: string, env: NodeJS.ProcessEnv, bundledRoot: string): string {
  const { pos, vals, bools } = parseFlags(argv);
  const source = pos[0];
  if (!source || pos.length > 1) throw new Error(PLUGIN_USAGE);
  const explicitName = vals['--name'];
  if (explicitName !== undefined) {
    const check = PluginId.safeParse(explicitName);
    if (!check.success) throw new Error(check.error.issues[0]?.message ?? 'invalid plugin id');
  }
  const ref = vals['--ref'];
  const force = bools.has('--force');
  const noInstall = bools.has('--no-install');

  const root = pluginsDir(stateDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // lstat before chmod: chmod follows a link, and would change the mode of whatever it points at.
  if (lstatSync(root).isSymbolicLink()) throw new Error(`plugins directory must not be a symbolic link: ${root}`);
  chmodSync(root, 0o700);

  const nonce = randomBytes(6).toString('hex');
  const stagedDir = join(root, `.staging-${nonce}`);
  try {
    copySourceIntoStage(source, stagedDir, ref, env, bundledRoot);
    const inspected = readPluginManifest(stagedDir, explicitName);
    const rawPkg = JSON.parse(readFileSync(join(stagedDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, unknown> };
    const hasDeps = !!rawPkg.dependencies && Object.keys(rawPkg.dependencies).length > 0;
    if (hasDeps && !existsSync(join(stagedDir, 'node_modules')) && !noInstall) {
      execFileSync('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: stagedDir,
        env: cleanInstallEnv(env),
        encoding: 'utf8',
        timeout: 120_000,
      });
    }
    assertNoEscapingSymlinks(stagedDir);
    chmodTreePrivate(stagedDir);

    const dest = join(root, inspected.id);
    const exists = existsSync(dest) || lstatSafe(dest);
    if (exists && !force) {
      throw new Error(`plugin "${inspected.id}" is already installed (pass --force to overwrite)`);
    }
    let backup: string | undefined;
    if (exists) {
      backup = join(root, `.old-${inspected.id}-${nonce}`);
      renameSync(dest, backup);
    }
    try {
      renameSync(stagedDir, dest);
      if (backup) rmSync(backup, { recursive: true, force: true });
    } catch (e) {
      if (backup && !existsSync(dest)) renameSync(backup, dest);
      throw e;
    }
    return [
      `Installed plugin ${inspected.id}@${inspected.version} (apiVersion ${inspected.apiVersion}) into ${dest}.`,
      'A plugin is daemon code. It can read every chat, secret and file the daemon can.',
      `Next: angelia plugin enable ${inspected.id} (or --profile <name>), then angelia accept (or /restart confirm) and restart.`,
    ].join('\n');
  } finally {
    rmSync(stagedDir, { recursive: true, force: true });
  }
}

function lstatSafe(p: string): boolean {
  try { lstatSync(p); return true; } catch { return false; }
}

interface PluginListItem {
  id: string;
  installed: boolean;
  version?: string;
  apiVersion?: number;
  valid?: boolean;
  manifestError?: string;
  instanceEnabled?: boolean;
  profiles?: string[];
  routes?: string[];
  daemonState?: string;
  daemonError?: string;
}

function listCommand(argv: string[], stateDir: string, defaultCfg: string | undefined, bundledRoot: string): string {
  const { pos, vals, bools } = parseFlags(argv);
  if (pos.length) throw new Error(PLUGIN_USAGE);
  const json = bools.has('--json');
  const cfgFile = vals['--config'] ?? defaultCfg;
  let cfg: Config | undefined;
  try {
    const p = resolveConfigPath(cfgFile);
    if (existsSync(p)) cfg = loadConfig(p);
  } catch { /* list still prints installed plugins if table is absent or broken */ }

  let daemonPlugins: Record<string, { state?: string; error?: string }> = {};
  try {
    const st = JSON.parse(readFileSync(join(stateDir, 'status.json'), 'utf8')) as { plugins?: { id: string; state?: string; error?: string }[] };
    if (Array.isArray(st.plugins)) {
      daemonPlugins = Object.fromEntries(st.plugins.map((p) => [p.id, { state: p.state, error: p.error }]));
    }
  } catch { /* no status.json yet */ }

  const root = pluginsDir(stateDir);
  const installedIds = new Set<string>();
  if (existsSync(root) && !lstatSync(root).isSymbolicLink()) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory() || entry.isSymbolicLink()) installedIds.add(entry.name);
    }
  }

  const configuredIds = new Set<string>(Object.keys(cfg?.plugins ?? {}));
  for (const p of Object.values(cfg?.profiles ?? {})) {
    for (const id of Object.keys(p.plugins)) configuredIds.add(id);
  }
  for (const r of cfg?.routes ?? []) {
    for (const id of Object.keys(r.plugins ?? {})) configuredIds.add(id);
  }
  const allIds = [...new Set([...installedIds, ...configuredIds, ...Object.keys(daemonPlugins)])].sort();

  const items: PluginListItem[] = allIds.map((id) => {
    const installed = installedIds.has(id);
    let version: string | undefined;
    let apiVersion: number | undefined;
    let valid: boolean | undefined;
    let manifestError: string | undefined;
    if (installed) {
      try {
        const info = readPluginManifest(join(root, id), id);
        version = info.version;
        apiVersion = info.apiVersion;
        valid = true;
      } catch (e) {
        valid = false;
        manifestError = (e as Error).message;
      }
    }
    const profiles = cfg
      ? Object.keys(cfg.profiles).filter((n) => profilePluginConfig(cfg, n, id) !== undefined)
      : undefined;
    const routes = cfg && !isPluginGloballyDisabled(cfg, id)
      ? cfg.routes
          .filter((r) => normalizeProfilePlugin(r.plugins?.[id]) !== undefined)
          .map((r) => `${r.platform}:${r.chat}${r.thread ? `#${r.thread}` : ''}`)
      : undefined;
    const instanceEnabled = cfg && Object.hasOwn(cfg.plugins, id) ? !isPluginGloballyDisabled(cfg, id) : undefined;
    const live = daemonPlugins[id];
    return {
      id,
      installed,
      ...(version ? { version } : {}),
      ...(apiVersion !== undefined ? { apiVersion } : {}),
      ...(valid !== undefined ? { valid } : {}),
      ...(manifestError ? { manifestError } : {}),
      ...(instanceEnabled !== undefined ? { instanceEnabled } : {}),
      ...(profiles?.length ? { profiles } : {}),
      ...(routes?.length ? { routes } : {}),
      ...(live?.state ? { daemonState: live.state } : {}),
      ...(live?.error ? { daemonError: live.error } : {}),
    };
  });

  if (json) return JSON.stringify(items, null, 2);
  if (!items.length) {
    const avail = bundledPlugins(bundledRoot);
    const hint = avail.length
      ? ` Bundled plugins available: ${avail.join(', ')} (install with: angelia plugin install <name>).`
      : '';
    return `No plugins installed in ${root}.${hint}`;
  }
  const lines = items.map((item) => {
    const ver = item.version ? `@${item.version}` : '';
    const where: string[] = [];
    if (!item.installed) where.push('missing');
    else if (item.valid === false) where.push(`invalid (${item.manifestError})`);
    if (item.instanceEnabled === true) where.push('instance: on');
    else if (item.instanceEnabled === false) where.push('instance: off');
    if (item.profiles?.length) where.push(`profiles: ${item.profiles.join(', ')}`);
    if (item.routes?.length) where.push(`routes: ${item.routes.join(', ')}`);
    if (!where.length) where.push('installed (not enabled)');
    if (item.daemonState) where.push(`daemon: ${item.daemonState}${item.daemonError ? ` (${item.daemonError})` : ''}`);
    return `${item.id}${ver} — ${where.join('; ')}`;
  });
  const notInstalled = bundledPlugins(bundledRoot).filter((id) => !installedIds.has(id));
  if (notInstalled.length) {
    lines.push(`Bundled plugins available to install: ${notInstalled.join(', ')} (install with: angelia plugin install <name>).`);
  }
  return lines.join('\n');
}

function parseRouteFlag(raw: string): { platform: 'whatsapp' | 'telegram'; chat: string; thread?: string } {
  const colon = raw.indexOf(':');
  if (colon <= 0) throw new Error(`invalid --route "${raw}" (expected whatsapp:<chat> or telegram:<chat>[#thread])`);
  const platform = raw.slice(0, colon);
  if (platform !== 'whatsapp' && platform !== 'telegram') {
    throw new Error(`invalid --route platform "${platform}" (expected whatsapp or telegram)`);
  }
  const rest = raw.slice(colon + 1);
  if (!rest) throw new Error(`invalid --route "${raw}" (missing chat id)`);
  const hashAt = rest.indexOf('#');
  if (hashAt >= 0) {
    const chat = rest.slice(0, hashAt);
    const thread = rest.slice(hashAt + 1);
    if (!chat || !thread) throw new Error(`invalid --route "${raw}"`);
    return { platform, chat, thread };
  }
  const threadColon = rest.indexOf(':');
  if (threadColon >= 0) {
    const chat = rest.slice(0, threadColon);
    const thread = rest.slice(threadColon + 1);
    if (!chat || !thread) throw new Error(`invalid --route "${raw}"`);
    return { platform, chat, thread };
  }
  return { platform, chat: rest };
}

function toggleCommand(
  enable: boolean,
  argv: string[],
  stateDir: string,
  defaultCfg: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const { pos, vals, bools } = parseFlags(argv);
  const id = pos[0];
  if (!id || pos.length > 1) throw new Error(PLUGIN_USAGE);
  const idCheck = PluginId.safeParse(id);
  if (!idCheck.success) throw new Error(idCheck.error.issues[0]?.message ?? `invalid plugin id "${id}"`);

  const profileName = vals['--profile'];
  const routeArg = vals['--route'];
  if (profileName && routeArg) throw new Error('cannot use --profile and --route together');
  const targetRoute = routeArg ? parseRouteFlag(routeArg) : undefined;
  const accept = bools.has('--accept');
  const table = resolve(resolveConfigPath(vals['--config'] ?? defaultCfg));
  if (!existsSync(table)) throw new Error(`routing table not found: ${table}`);

  if (enable) {
    const dir = join(pluginsDir(stateDir), id);
    if (!existsSync(dir)) throw new Error(`plugin "${id}" is not installed in ${pluginsDir(stateDir)}; run angelia plugin install first`);
    readPluginManifest(dir, id);
  }
  if (accept) {
    if (env.ANGELIA_SESSION_KEY) {
      throw new Error(`--accept is for a host terminal only (running as ${env.ANGELIA_SESSION_KEY}); leave --accept off and ask the owner to accept`);
    }
    const pending = pendingRefusal(loadConfig(table), stateDir);
    if (pending) throw new Error(`cannot --accept: ${pending}`);
  }

  return withTableLock(table, enable ? 'enabling plugin' : 'disabling plugin', () => {
    const live = loadConfig(table);
    if (profileName && !Object.hasOwn(live.profiles, profileName)) {
      throw new Error(`no profile "${profileName}" in ${table}`);
    }
    const routeIdx = targetRoute
      ? live.routes.findIndex((r) => r.platform === targetRoute.platform && r.chat === targetRoute.chat && (r.thread ?? undefined) === (targetRoute.thread ?? undefined))
      : -1;
    if (targetRoute && routeIdx < 0) {
      throw new Error(`no route "${routeArg}" in ${table}`);
    }
    if (accept) {
      const pending = pendingRefusal(live, stateDir);
      if (pending) throw new Error(`cannot --accept: ${pending}`);
    }
    const doc = parseDocument(readFileSync(table, 'utf8'));
    if (profileName) {
      const pNode = doc.getIn(['profiles', profileName], true);
      if (!(pNode instanceof YAMLMap)) throw new Error(`profiles.${profileName} must be a mapping in ${table}`);
      // A profile entry that holds config has no on/off key: writing true/false over it would lose it.
      if (doc.getIn(['profiles', profileName, 'plugins', id], true) instanceof YAMLMap) {
        throw new Error(`profiles.${profileName}.plugins.${id} holds config; edit it in ${table} by hand (remove the entry to turn the plugin off there)`);
      }
      doc.setIn(['profiles', profileName, 'plugins', id], enable);
    } else if (targetRoute) {
      const routesSeq = doc.getIn(['routes'], true);
      if (!(routesSeq instanceof YAMLSeq)) throw new Error(`routes must be a sequence in ${table}`);
      const rNode = doc.getIn(['routes', routeIdx], true);
      if (!(rNode instanceof YAMLMap)) throw new Error(`route "${routeArg}" must be a mapping in ${table}`);
      if (doc.getIn(['routes', routeIdx, 'plugins', id], true) instanceof YAMLMap) {
        throw new Error(`routes.${routeTableKey(live, routeIdx)}.plugins.${id} holds config; edit it in ${table} by hand (remove the entry to turn the plugin off there)`);
      }
      doc.setIn(['routes', routeIdx, 'plugins', id], enable);
    } else {
      const existing = doc.getIn(['plugins', id], true);
      if (existing instanceof YAMLMap) doc.setIn(['plugins', id, 'enabled'], enable);
      else doc.setIn(['plugins', id], enable);
    }
    const nextText = doc.toString();
    const fresh = loadConfigText(nextText, table);
    const backup = backupConfig(table);
    try {
      writeTable(table, nextText);
      if (accept) {
        const own = profileName
          ? [tablePath('profiles', profileName, 'plugins', id)]
          : targetRoute
            ? [tablePath('routes', routeTableKey(fresh, routeIdx), 'plugins', id)]
            : [tablePath('plugins', id)];
        const extra = beyond(stateDir, fresh, own).filter((line) => {
          if (!targetRoute) return true;
          const parent = tablePath('routes', routeTableKey(fresh, routeIdx), 'plugins');
          return !(live.routes[routeIdx]?.plugins === undefined && fresh.routes[routeIdx]?.plugins !== undefined && line === `${parent}: new`);
        });
        if (extra.length) {
          throw new Error(`refused --accept: routing table has unexpected changes (${extra.join('; ')})`);
        }
        // Pinning pins every enabled plugin: refuse when another one's code is not the accepted code.
        // Only a first enable may take the named plugin's code unseen (`code not accepted yet`); its
        // changed code, or code that cannot be pinned, goes through angelia accept --check like any other.
        const state = pluginCodeState(fresh, stateDir);
        const ownWarn = state.warnings.filter((l) => l.startsWith(`plugin ${id}: `));
        const code = [...ownWarn, ...state.lines.filter((l) => !(enable && l.startsWith(`plugin ${id}: code not accepted yet`)))];
        if (code.length) throw new Error(`refused --accept: plugin code is not accepted (${code.join('; ')}); run angelia accept --check`);
        writeAccepted(fresh, stateDir);
        pinPlugins(fresh, stateDir, state.hashes);
      }
    } catch (e) {
      copyFileSync(backup, table);
      throw e;
    }
    const overridden = !enable && profileName && !isPluginGloballyDisabled(fresh, id)
      ? fresh.routes
          .filter((r) => r.profile === profileName && normalizeProfilePlugin(r.plugins?.[id]) !== undefined)
          .map((r) => `${r.platform}:${r.chat}${r.thread ? `#${r.thread}` : ''}`)
      : [];
    const warnNote = overridden.length
      ? `\nNote: ${overridden.length} route(s) on profile "${profileName}" still override plugins.${id} directly (${overridden.join(', ')}).`
      : '';
    const scope = profileName
      ? `profiles.${profileName}.plugins.${id}`
      : targetRoute
        ? `routes.${routeTableKey(fresh, routeIdx)}.plugins.${id}`
        : `plugins.${id}`;
    const verb = enable ? 'Enabled' : 'Disabled';
    if (accept) return `${verb} ${scope} in ${table} and marked accepted. Restart the daemon to apply.${warnNote}`;
    return `${verb} ${scope} in ${table} (pending acceptance: run angelia accept or /restart confirm, then restart).${warnNote}`;
  });
}

function rmCommand(argv: string[], stateDir: string, defaultCfg?: string): string {
  const { pos, vals, bools } = parseFlags(argv);
  const id = pos[0];
  if (!id || pos.length > 1) throw new Error(PLUGIN_USAGE);
  const idCheck = PluginId.safeParse(id);
  if (!idCheck.success) throw new Error(idCheck.error.issues[0]?.message ?? `invalid plugin id "${id}"`);

  const force = bools.has('--force');
  const root = pluginsDir(stateDir);
  const dest = join(root, id);
  if (!lstatSafe(dest)) throw new Error(`plugin "${id}" is not installed in ${root}`);
  if (!isInside(dest, root)) throw new Error(`refusing to remove outside ${root}`);

  const cfgFile = vals['--config'] ?? defaultCfg;
  const table = resolveConfigPath(cfgFile);
  if (!force && existsSync(table)) {
    const cfg = loadConfig(table);
    if (enabledPluginIds(cfg).includes(id)) {
      throw new Error(`plugin "${id}" is still enabled in ${table}; disable it first or pass --force`);
    }
  }
  rmSync(dest, { recursive: true, force: true });
  return `Removed plugin "${id}" from ${dirname(dest)}.`;
}

/** Subcommands that change installed code or the table: the owner's, from a host terminal only. */
const HOST_ONLY = new Set(['install', 'rm', 'enable', 'disable']);

export async function pluginCommand(argv: string[], opts: PluginCliOptions = {}): Promise<string> {
  const stateDir = opts.stateDir ?? process.env.ANGELIA_STATE_DIR ?? INSTANCE_DIR;
  const env = opts.env ?? process.env;
  const [sub, ...rest] = argv;
  if (sub && HOST_ONLY.has(sub) && env.ANGELIA_SESSION_KEY) {
    throw new Error(`angelia plugin ${sub} is for the owner on a host terminal only (running as ${env.ANGELIA_SESSION_KEY}); ask the owner to run it`);
  }
  const bundledRoot = opts.bundledDir ?? PACKAGE_PLUGINS_DIR;
  switch (sub) {
    case 'install': return installCommand(rest, stateDir, env, bundledRoot);
    case 'list': return listCommand(rest, stateDir, opts.configPath, bundledRoot);
    case 'enable': return toggleCommand(true, rest, stateDir, opts.configPath, env);
    case 'disable': return toggleCommand(false, rest, stateDir, opts.configPath, env);
    case 'rm': return rmCommand(rest, stateDir, opts.configPath);
    default: throw new Error(PLUGIN_USAGE);
  }
}
