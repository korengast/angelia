import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

export type Lang = 'en' | 'he';
export type Vars = Record<string, string | number>;

const isMap = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A line in two forms, chosen by `count`: a map with exactly `one` and `other`. */
const isPlural = (v: unknown): v is { one: unknown; other: unknown } => {
  const k = isMap(v) ? Object.keys(v) : [];
  return k.length === 2 && k.includes('one') && k.includes('other');
};

/** A line of a file: the placeholders it holds (of both forms), and whether it has two forms. */
export interface Leaf { names: string[]; plural: boolean }

/** Each line of a language file by its dotted key. `bad` hears of every key whose value is no line; it throws, or the key is left out. */
export function leaves(file: unknown, bad: (key: string, why: string) => void): Map<string, Leaf> {
  const out = new Map<string, Leaf>();
  const add = (key: string, forms: unknown[], plural: boolean): void => {
    if (!forms.every((f): f is string => typeof f === 'string')) return bad(key, plural ? 'its forms "one" and "other" must both be text' : 'it must be text, or a pair of "one" and "other"');
    out.set(key, { names: [...new Set(forms.flatMap((f) => [...f.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!)))].sort(), plural });
  };
  const walk = (node: unknown, key: string): void => {
    if (isPlural(node)) return add(key, [node.one, node.other], true);
    if (!isMap(node)) return add(key, [node], false);
    if (!Object.keys(node).length) return bad(key, 'it holds no lines');
    for (const [k, v] of Object.entries(node)) walk(v, key ? `${key}.${k}` : k);
  };
  if (isMap(file)) walk(file, ''); else bad('', 'it is not a map of keys to lines');
  return out;
}

/** What to do about a bad language file. `angelia update` stops at "Already up to date" when the newest release is installed: then npm puts the files back. */
const REPAIR = 'To repair it, run angelia update. If that says "Already up to date", run npm install -g --ignore-scripts angelia-gateway (add @ and an older version if the newest one has this fault). Then run angelia restart.';

/** The lines of the language files in one folder. Nothing is read before the first line is asked for. */
export function openLocales(dir: string) {
  const cache = new Map<Lang, unknown>();
  /** What is wrong with he.yaml, once it is read: then its lines are the English ones. */
  let heFault: string | undefined;
  const fileOf = (lang: Lang): string => join(dir, `${lang}.yaml`);
  const read = (lang: Lang): unknown => {
    try { return parse(readFileSync(fileOf(lang), 'utf8')); }
    catch (e) { throw new Error(`Angelia cannot read its language file ${fileOf(lang)} (${(e as Error).message.split('\n')[0]}). ${REPAIR}`); }
  };
  const fault = (lang: Lang) => (key: string, why: string): never => {
    throw new Error(`Angelia's language file ${fileOf(lang)} is broken${key ? ` at ${key}` : ''}: ${why}. ${REPAIR}`);
  };
  /** he.yaml, checked against en.yaml; throws on the first fault. */
  const readHe = (en: Map<string, Leaf>): unknown => {
    const file = read('he'), bad = fault('he'), he = leaves(file, bad);
    for (const [key, { names, plural }] of he) {
      const base = en.get(key);
      if (!base) { bad(key, 'en.yaml has no such line'); continue; }
      // A language may leave a value out (he says no "the other N"), never use one the code does not give.
      const extra = names.find((x) => !base.names.includes(x));
      if (extra) bad(key, `en.yaml has no {${extra}} there`);
      // Two forms are chosen by `count`: a line whose English shows no count may be given none.
      if (plural && !base.plural && !base.names.includes('count')) bad(key, 'it has two forms, but en.yaml has no {count} there');
    }
    for (const key of en.keys()) if (!he.has(key)) bad(key, 'the line is missing');
    return file;
  };
  const load = (lang: Lang): unknown => {
    if (cache.has(lang)) return cache.get(lang);
    let file: unknown;
    if (lang === 'en') file = read('en');
    else {
      const en = leaves(load('en'), fault('en'));
      try { file = readHe(en); } catch (e) { heFault = `${(e as Error).message} Until then, the Hebrew lines are in English.`; file = {}; }
    }
    cache.set(lang, file);
    return file;
  };
  const find = (lang: Lang, key: string): unknown => {
    let node = load(lang);
    for (const part of key.split('.')) {
      if (!isMap(node) || !Object.hasOwn(node, part)) return undefined;
      node = node[part];
    }
    return node;
  };
  return {
    /** Reads and checks both files. A fault in en.yaml throws; one in he.yaml is returned, and its lines are then the English ones. Both name the file and the key. */
    check(): string | undefined {
      load('he');
      return heFault;
    },
    /** True only when the key is in that language's own file. */
    has: (lang: Lang, key: string): boolean => find(lang, key) !== undefined,
    /** Line `key` in `lang`, falling back to en. Two forms need `vars.count`. */
    t(lang: Lang, key: string, vars: Vars = {}): string {
      let node = find(lang, key) ?? find('en', key);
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
    },
  };
}

const own = openLocales(fileURLToPath(new URL('../../locales/', import.meta.url)));
export const { t, has } = own;
/** The daemon calls it at start: a bad en.yaml stops it there and not at the first chat line, a bad he.yaml is logged. The CLI does not: `angelia update` must work to repair one. */
export const loadLocales = own.check;
