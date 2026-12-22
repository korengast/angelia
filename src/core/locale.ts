import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

export type Lang = 'en' | 'he';
export type Vars = Record<string, string | number>;

const DEFAULT_DIR = fileURLToPath(new URL('../../locales/', import.meta.url));
let dir = DEFAULT_DIR;
const cache = new Map<Lang, Record<string, unknown>>();

/** Tests only: reset the cache and read from `d` (default dir when omitted). */
export function useLocaleDir(d: string = DEFAULT_DIR): void {
  dir = d;
  cache.clear();
}
/** Loads both language files now: the daemon calls it at start, so a broken file stops it there and not at the first chat line. */
export function loadLocales(): void {
  load('en');
  load('he');
}

function load(lang: Lang): Record<string, unknown> {
  let m = cache.get(lang);
  if (!m) {
    const file = `${dir}/${lang}.yaml`;
    try {
      m = (parse(readFileSync(file, 'utf8')) ?? {}) as Record<string, unknown>;
    } catch (e) {
      throw new Error(`Angelia cannot read its language file ${file} (${(e as Error).message.split('\n')[0]}). Reinstall or update Angelia.`);
    }
    cache.set(lang, m);
  }
  return m;
}

const isMap = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function find(lang: Lang, key: string): unknown {
  let node: unknown = load(lang);
  for (const part of key.split('.')) {
    if (!isMap(node) || !Object.hasOwn(node, part)) return undefined;
    node = node[part];
  }
  return node;
}

const isPlural = (v: unknown): v is { one: string; other: string } => {
  const k = isMap(v) ? Object.keys(v) : [];
  return k.length === 2 && k.includes('one') && k.includes('other');
};

/** True only when the key is in that language's own file. */
export function has(lang: Lang, key: string): boolean {
  return find(lang, key) !== undefined;
}

/** Line `key` in `lang`, falling back to en. Plural keys need `vars.count`. */
export function t(lang: Lang, key: string, vars: Vars = {}): string {
  let node = find(lang, key);
  if (node === undefined) node = find('en', key);
  if (node === undefined) throw new Error(`locale: missing key ${key}`);
  if (isPlural(node)) {
    if (typeof vars.count !== 'number') throw new Error(`locale: ${key} needs a numeric count`);
    node = vars.count === 1 ? node.one : node.other;
  }
  if (typeof node !== 'string') throw new Error(`locale: ${key} is not a line`);
  return node.replace(/\{(\w+)\}/g, (_, name: string) => {
    if (!Object.hasOwn(vars, name)) throw new Error(`locale: ${key} needs {${name}}`);
    return String(vars[name]);
  });
}

/** Tests only: each leaf key (plural forms as `key.one`) to its sorted placeholder names. */
export function keysOf(lang: Lang): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const walk = (node: unknown, path: string): void => {
    if (isMap(node)) {
      for (const [k, v] of Object.entries(node)) walk(v, path ? `${path}.${k}` : k);
    } else {
      const names = new Set([...String(node).matchAll(/\{(\w+)\}/g)].map((m) => m[1]!));
      out.set(path, [...names].sort());
    }
  };
  walk(load(lang), '');
  return out;
}
