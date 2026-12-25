/**
 * How a list of table changes is shown for an owner's yes (table-reload.ts). The values, and most names, may be
 * an agent's text, so a line can hold no character that does not show, none that Angelia's own lines are
 * known by, and no word that only looks like another one. Nothing is taken out: it is written another way.
 */

/** Controls, bidi marks, fillers and other characters that do not show or turn the text beside them. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
/** What Angelia's own lines start with or are framed by (locales/): a value never shows one. */
const OURS = /[┃┗┏━│└║╚🗂📨🆕🔐⏳↩↪]/gu;
/** A gap of any width: one plain space stays, a run says how long it is, so it cannot push words onto a line of their own. */
const GAP = /[\p{Zs}⠀]+/gu;
const code = (c: string): string => `\\u{${c.codePointAt(0)!.toString(16)}}`;

/** Alphabets that are written together in one word (Japanese, Korean); any other two are not. */
const EAST = 'East';
const SCRIPTS: [string, RegExp][] = [
  ['Latin', /\p{Script=Latin}/u], ['Cyrillic', /\p{Script=Cyrillic}/u], ['Greek', /\p{Script=Greek}/u], ['Armenian', /\p{Script=Armenian}/u], ['Hebrew', /\p{Script=Hebrew}/u], ['Arabic', /\p{Script=Arabic}/u],
  [EAST, /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u],
];
const scriptOf = (c: string): string | undefined => (/\p{L}/u.test(c) ? SCRIPTS.find(([, re]) => re.test(c))?.[0] ?? (/\p{Script=Common}|\p{Script=Inherited}/u.test(c) ? undefined : 'other') : undefined);
/** A word with letters of two alphabets (`hоme` with a Cyrillic о): the ones that are not Latin are written out. */
function oneAlphabet(word: string): string {
  const chars = Array.from(word), found = new Set(chars.map(scriptOf).filter(Boolean));
  if (found.size < 2) return word;
  const keep = found.has('Latin') ? 'Latin' : [...found][0];
  return chars.map((c) => { const s = scriptOf(c); return s !== undefined && s !== keep ? code(c) : c; }).join('');
}

export const visible = (line: string): string => line
  .replace(HIDDEN, code).replace(OURS, code)
  .replace(GAP, (g) => (g === ' ' ? g : g.length === 1 ? code(g) : `[${g.length} spaces]`))
  .replace(/[\p{L}\p{M}\p{N}_]+/gu, oneAlphabet);

/** The most of one quoted value, and of one whole line, that a list shows. */
const VALUE_MAX = 120, LINE_MAX = 600;
const cutAt = (s: string, n: number): string => { const x = s.slice(0, n).replace(/\\+$/, ''); return /[\uD800-\uDBFF]$/.test(x) ? x.slice(0, -1) : x; };

/** One line for the list. A long value keeps its start and says how much is left out; `cut` then says that the
 *  owner has not seen all of it. */
export function shown(line: string): { text: string; cut: boolean } {
  let cut = false;
  let s = line.replace(/"(?:[^"\\]|\\.)*"/g, (q) => {
    if (q.length <= VALUE_MAX) return q;
    cut = true;
    const start = cutAt(q, VALUE_MAX - 30);
    return `${start}" [${q.length - 1 - start.length} more characters not shown]`;
  });
  if (s.length > LINE_MAX) { cut = true; const start = cutAt(s, LINE_MAX - 60); s = `${start} [${s.length - start.length} more characters not shown]`; }
  return { text: visible(s), cut };
}

/** The first lines whose list, as `text` makes it, fits `limit`; `more`: how many do not. */
export function fitting(lines: string[], limit: number, text: (lines: string[], more: number) => string): string {
  for (let n = lines.length; n > 0; n--) { const t = text(lines.slice(0, n), lines.length - n); if (t.length <= limit) return t; }
  return text([], lines.length);
}
