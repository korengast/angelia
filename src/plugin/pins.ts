import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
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

/** sha256 over every file, link and folder name under `dir`, in sorted order. */
export function pluginHash(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const rel = relative(dir, full);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) h.update(`L\0${rel}\0${readlinkSync(full)}\0`);
      else if (st.isDirectory()) { h.update(`D\0${rel}\0`); walk(full); }
      else if (st.isFile()) { h.update(`F\0${rel}\0${st.mode & 0o111 ? 'x' : '-'}\0`); h.update(readFileSync(full)); h.update('\0'); }
    }
  };
  walk(dir);
  return h.digest('hex');
}

export function readPins(stateDir: string): Record<string, string> {
  try {
    const v = JSON.parse(readFileSync(join(stateDir, PLUGIN_PINS_FILE), 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, string> : {};
  } catch { return {}; }
}

/** Pin the installed code of every plugin `cfg` enables (and drop pins of the ones it does not). */
export function pinPlugins(cfg: Pick<Config, 'plugins' | 'profiles'>, stateDir: string): Record<string, string> {
  const root = pluginsDir(stateDir);
  const pins: Record<string, string> = {};
  for (const id of enabledPluginIds(cfg)) {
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
