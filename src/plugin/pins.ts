import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { Config } from '../instance/config/schema.js';
import { pluginsDir } from '../instance/instance.js';
import { enabledPluginIds } from './config.js';

/**
 * The code of each plugin the owner accepted, pinned by a content hash in the state folder, next to the
 * accepted table. An agent that can write `~/.angelia/plugins/<id>` (an unsandboxed one, or through
 * `plugin install --force`) could otherwise swap the code of an accepted plugin, and the daemon would
 * run it at the next start. Pins are written only by owner accept paths (`angelia accept`,
 * `/restart confirm`, `angelia plugin enable --accept`, the daemon's very first start).
 */
export const PLUGIN_PINS_FILE = join('compiled', 'table', 'plugins.json');

/**
 * sha256 over every file, link and folder name under `dir`, in sorted order. Each file record carries
 * its size, so one file's bytes cannot imitate a later record. A link is hashed by its target text and
 * must resolve inside `dir` (its content is then hashed where it lives); a link that leaves the folder
 * (a hand-placed or `npm link` dependency) throws, because code behind it could change unpinned.
 */
export function pluginHash(dir: string): string {
  const h = createHash('sha256');
  const rootReal = realpathSync(dir);
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const rel = relative(dir, full);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        let real: string;
        try { real = realpathSync(full); } catch { throw new Error(`plugin link ${rel} points to nothing`); }
        const r = relative(rootReal, real);
        if (r === '' || r.startsWith('..' + sep) || r === '..' || isAbsolute(r)) throw new Error(`plugin link ${rel} leads outside the plugin folder (${real})`);
        h.update(`L\0${rel}\0${readlinkSync(full)}\0`);
      } else if (st.isDirectory()) { h.update(`D\0${rel}\0`); walk(full); }
      else if (st.isFile()) {
        const data = readFileSync(full);
        h.update(`F\0${rel}\0${st.mode & 0o111 ? 'x' : '-'}\0${data.length}\0`); h.update(data); h.update('\0');
      }
    }
  };
  walk(dir);
  return h.digest('hex');
}

/** Short form of a code hash in a change line: the owner and the fingerprint see which code is pinned. */
export const shortHash = (h: string): string => h.slice(0, 12);

export interface PluginCodeState {
  /** One line per enabled plugin whose code is not the accepted code, with its short hash
   *  (`plugin <id>: code changed (sha256 1a2b3c4d5e6f)`): the /restart list and its fingerprint. */
  lines: string[];
  /** Plugins whose code cannot be pinned at all (a link out of the folder): no change, nothing to accept. */
  warnings: string[];
  /** The hash of every enabled, installed plugin, computed once: an accept pins exactly these. */
  hashes: Record<string, string>;
}

/**
 * The installed code of every enabled plugin against the pins, for `angelia accept --check`, the /restart
 * list and its fingerprint. Without these lines an accept of an unrelated table change would pin changed
 * code nobody saw; with the hash in the line, a second change after the owner looked changes the
 * fingerprint, and the accept pins the hashes computed here, not a fresh read.
 */
export function pluginCodeState(cfg: Pick<Config, 'plugins' | 'profiles'> & { routes?: Config['routes'] }, stateDir: string): PluginCodeState {
  const root = pluginsDir(stateDir);
  const pins = readPins(stateDir);
  const out: PluginCodeState = { lines: [], warnings: [], hashes: {} };
  for (const id of enabledPluginIds(cfg)) {
    const dir = join(root, id);
    let hash: string | undefined;
    try {
      if (existsSync(dir) && !lstatSync(dir).isSymbolicLink() && lstatSync(dir).isDirectory()) hash = pluginHash(dir);
    } catch (e) { out.warnings.push(`plugin ${id}: code cannot be accepted (${(e as Error).message})`); continue; }
    if (!hash) continue; // not installed: nothing to pin, the loader says so
    out.hashes[id] = hash;
    if (!pins[id]) out.lines.push(`plugin ${id}: code not accepted yet (sha256 ${shortHash(hash)})`);
    else if (pins[id] !== hash) out.lines.push(`plugin ${id}: code changed (sha256 ${shortHash(hash)})`);
  }
  return out;
}

/** The change lines of `pluginCodeState`. */
export function pluginCodeChanges(cfg: Pick<Config, 'plugins' | 'profiles'> & { routes?: Config['routes'] }, stateDir: string): string[] {
  return pluginCodeState(cfg, stateDir).lines;
}

export function readPins(stateDir: string): Record<string, string> {
  try {
    const v = JSON.parse(readFileSync(join(stateDir, PLUGIN_PINS_FILE), 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, string> : {};
  } catch { return {}; }
}

/** Pin the installed code of every plugin `cfg` enables (and drop pins of the ones it does not). With
 *  `hashes` (from `pluginCodeState`), pin exactly those values: the code the owner was shown. */
export function pinPlugins(cfg: Pick<Config, 'plugins' | 'profiles'> & { routes?: Config['routes'] }, stateDir: string, hashes?: Record<string, string>): Record<string, string> {
  const root = pluginsDir(stateDir);
  const pins: Record<string, string> = {};
  for (const id of enabledPluginIds(cfg)) {
    if (hashes) { if (hashes[id]) pins[id] = hashes[id]; continue; }
    const dir = join(root, id);
    try {
      if (existsSync(dir) && !lstatSync(dir).isSymbolicLink() && lstatSync(dir).isDirectory()) pins[id] = pluginHash(dir);
    } catch { /* unreadable: no pin, so it does not load */ }
  }
  const file = join(stateDir, PLUGIN_PINS_FILE);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, JSON.stringify(pins) + '\n', { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  return pins;
}
