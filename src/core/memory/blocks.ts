import { closeSync, constants, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { CHECKED_SHAPES, SECRET_SHAPES } from '../../instance/secrets.js';

/** One file the model returns: its full text, or a delete. */
export type Block = { kind: 'file'; name: string; text: string } | { kind: 'delete'; name: string };

/** The line that closes an answer without a run marker (tests, older callers). A real run passes a marker. */
export const END = '=== end';
const NAME = /^[A-Za-z0-9._-]+\.md$/;
const MAX_BYTES = 65_536;
const MAX_INDEX_LINES = 150;
/** active.md is short-term memory, loaded each turn: kept short so the dream prunes what is done. */
const MAX_ACTIVE_LINES = 100;
/** The index names Angelia knows: MEMORY.md (the default) or index.md (profiles that kept memory/ by hand before). */
export const INDEX_NAMES = ['MEMORY.md', 'index.md'] as const;
export type IndexName = typeof INDEX_NAMES[number];
/** The names code keeps rules for. Compared without case: on a case-insensitive disk (the macOS default)
 *  `LESSONS.md` opens lessons.md, so a guard that compares exact names is no guard. */
const RESERVED = ['lessons.md', 'active.md', 'inbox.md', ...INDEX_NAMES];
/** Two memory file names are one file when they differ only in case. */
export const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A fresh marker for one run: block headers must carry it, so a chat line the model copies cannot pose as one. */
export const runMarker = () => randomBytes(4).toString('hex');
/** The end line of an answer for this marker. */
export const endLine = (marker?: string) => (marker ? `=== ${marker} end` : END);

/** `@` then a character that is not a space, with no letter or digit before the `@`: Claude Code reads such a
 *  token as a file mention, also in a `-p` prompt with no tools (measured 2026-12-18, claude 2.x: `@.env`
 *  and `see @notes.md` in the prompt put the file's text in the run; `` `@notes.md` `` did not). */
const MENTION = /(^|[^\p{L}\p{N}])@(?=[^\s\u200b])/gu;
/** Each `@` mention in an input gets a zero-width space after the `@`: the run never opens that file. */
export const breakMentions = (text: string) => text.replace(MENTION, '$1@\u200b');

/** An `@` token in the model's answer, with any zero-width space the model kept or dropped after the `@`. */
const MENTION_OUT = /(^|[^\p{L}\p{N}])@\u200b*(\S*)/gu;
/** The zero-width space breakMentions puts in the inputs, set right in code on the way out, so the model's
 *  handling of it does not matter: a path-like token (`/`, `.`, `~` or `\`) gets it, so no session imports
 *  that file; any other token (`@dana_k`, a bare `@name`) loses it, so the stored handle is the real one. */
export const fixMentions = (text: string) => text.replace(MENTION_OUT, (_m, pre: string, tok: string) => `${pre}@${pathLike(tok) ? '\u200b' : ''}${tok}`);
/** Punctuation that ends a sentence or a clause after a handle (`ask @dana.`): not part of the token. */
const TRAIL = /[.,;:!?)\]}'"\u2019\u201d]+$/u;
/** A token with a `/`, `.`, `~` or `\` once the punctuation at its end is taken off: a file path. */
const pathLike = (tok: string) => /[/.~\\]/.test(tok.replace(TRAIL, '') || tok);

const badName = (name: string) => !NAME.test(name) || sameName(name, 'inbox.md');
const bad = (why: string) => ({ ok: false as const, why });
/** An `@path` token: Claude Code follows `@` imports in a file CLAUDE.md imports, so a memory line `@.env`
 *  would load that file into each session. Any `@` token with a `/`, `.`, `~` or `\` in it is refused, in a
 *  code span or not (markdown's span rules have edge cases a line check gets wrong); a bare `@name`, an email,
 *  and a token broken by breakMentions (`@` then a zero-width space) are fine. */
const IMPORT = /(^|[^\p{L}\p{N}])@(?!\u200b)(\S*)/gu;
const hasImport = (line: string) => [...line.matchAll(IMPORT)].some((m) => pathLike(m[2]!));

/** A block left out by a check of its text: the other blocks still land (partial apply). */
export interface Dropped { name: string; why: string }

/** Model output to checked blocks. The model has no tools, so these checks are the only guard on what gets written.
 *  The answer's shape (block headers, names, the end line) fails the whole answer; a check of one block's text
 *  (a secret, an `@` import, a size or line limit) leaves out only that block, listed in `dropped`.
 *  `why` names the failed check, never the text that failed it.
 *  `marker`: the run's marker (runMarker); a header or end line without it is text. `disk`: the .md names in the
 *  folder now. A block name is mapped to the name on disk that differs only in case, or to the reserved name it
 *  spells, before any check: every guard and the archive see the file the write would really touch. A name
 *  that matches two files on disk (a case-sensitive disk) is left out. */
export function parseBlocks(out: string, mode: 'note' | 'dream', index: IndexName = 'MEMORY.md', o: { marker?: string; disk?: readonly string[] } = {}): { ok: true; blocks: Block[]; dropped: Dropped[] } | { ok: false; why: string } {
  const header = o.marker ? new RegExp(`^=== ${o.marker} (file|delete): (.*)$`) : /^=== (file|delete): (.*)$/;
  const end = endLine(o.marker);
  const lines = out.split('\n');
  while (lines.length && !lines[lines.length - 1]!.replace(/\r$/, '').trim()) lines.pop();
  if (lines[lines.length - 1]?.replace(/\r$/, '') !== end) return bad(`no end line at the end: the answer is cut off or has text after its last block`);
  lines.pop();
  const blocks: Block[] = [];
  let body: string[] = [];
  let cur: { kind: 'file' | 'delete'; name: string } | undefined;
  const close = (): string | undefined => {
    if (!cur) return;
    const text = body.map((l) => l + '\n').join('');
    if (cur.kind === 'delete') {
      if (text.trim()) return `delete block ${cur.name} has text`;
      blocks.push({ kind: 'delete', name: cur.name });
    } else blocks.push({ kind: 'file', name: cur.name, text: fixMentions(text) });
  };
  for (let line of lines) {
    line = line.replace(/\r$/, '');
    const h = header.exec(line);
    if (h) {
      const err = close();
      if (err) return bad(err);
      cur = { kind: h[1] as 'file' | 'delete', name: h[2]! };
      body = [];
    // A stored line that starts like a header is shown with one more `\` (and written back with it): taken off here.
    } else if (cur) body.push(line.replace(/^\\(\\*(?:---|===) )/, '$1'));
    else if (line.trim()) return bad('text before the first block');
  }
  const err = close();
  if (err) return bad(err);
  if (!blocks.length) return bad('no block');

  const seen = new Set<string>();
  const other = INDEX_NAMES.find((n) => n !== index)!;
  const disk = o.disk ?? [];
  const dropped: Dropped[] = [];
  const mapped: Block[] = [];
  for (const b of blocks) {
    if (badName(b.name)) return bad('bad file name');
    if (seen.has(b.name.toLowerCase())) return bad(`duplicate block ${b.name}`);
    seen.add(b.name.toLowerCase());
    if (b.kind === 'delete') {
      if (sameName(b.name, index)) return bad(`${index} cannot be deleted`);
      if (sameName(b.name, 'lessons.md')) return bad('lessons.md cannot be deleted');
    }
    // The name the write would touch: the file on disk, else the reserved spelling, else the block's own.
    const onDisk = disk.includes(b.name) ? [b.name] : disk.filter((n) => sameName(n, b.name));
    if (onDisk.length > 1) { dropped.push({ name: b.name, why: `${b.name} matches ${onDisk.length} files that differ only in case` }); continue; }
    const name = onDisk[0] ?? (sameName(b.name, index) ? index : RESERVED.find((r) => sameName(r, b.name)) ?? b.name);
    mapped.push(name === b.name ? b : { ...b, name });
  }
  if (mode === 'note' && !(mapped.length === 1 && mapped[0]!.kind === 'file' && mapped[0]!.name === 'note.md')) {
    return bad('a note is exactly one file block named note.md');
  }
  const kept = mapped.filter((b) => {
    // The profile's index stays the one it has: a block for the other name would switch it. Only that
    // block is left out: a profile with both files sees the other as a topic file and may answer for it.
    const why = sameName(b.name, other) ? `${other} is not this profile's index (${index})` : b.kind === 'file' ? textProblem(b.name, b.text, mode, index) : undefined;
    if (why) dropped.push({ name: b.name, why });
    return !why;
  });
  if (mode === 'note' && dropped.length) return bad(dropped[0]!.why);
  return { ok: true, blocks: kept, dropped };
}

/** Why one file block's text may not be written, or undefined. Never the text itself. */
function textProblem(name: string, text: string, mode: 'note' | 'dream', index: IndexName): string | undefined {
  if (Buffer.byteLength(text) > MAX_BYTES) return `${name} is over 64 KB`;
  for (const line of text.split('\n')) {
    for (const [what, re] of SECRET_SHAPES) if (re.test(line)) return `${name} holds ${what}`;
    for (const [what, re, ok] of CHECKED_SHAPES) if ([...line.matchAll(re)].some((m) => ok(m[0]))) return `${name} holds ${what}`;
    if (hasImport(line)) return `${name} holds an @ path`;
  }
  if (sameName(name, index)) {
    if (text.split('\n').length - 1 > MAX_INDEX_LINES) return `${index} is over ${MAX_INDEX_LINES} lines`;
    if (mode === 'dream' && !text.trim()) return `${index} is empty`;
  }
  if (sameName(name, 'active.md') && text.split('\n').length - 1 > MAX_ACTIVE_LINES) return `active.md is over ${MAX_ACTIVE_LINES} lines`;
  return undefined;
}

/** Write each block: a file is written aside, flushed, then renamed into place; a delete ignores a missing file.
 *  The index goes last of the files, so the index is never ahead of its files; the deletes follow every write,
 *  so a failed write deletes nothing. The temporary file is made with O_EXCL | O_NOFOLLOW: a link planted at its
 *  name is never followed. Each file is atomic; the set is not.
 *  `unchanged`: checked right before each rename or delete; a block whose file changed since is left out (`late`).
 *  A block that throws (a folder at the temporary name, a full disk) is left out too (`failed`); the others still land. */
export function writeBlocks(memDir: string, blocks: Block[], index: IndexName = 'MEMORY.md', unchanged?: (b: Block) => boolean): { late: Block[]; failed: { block: Block; why: string }[] } {
  if (blocks.some((b) => badName(b.name))) throw new Error('bad memory file name');
  const rank = (b: Block) => (b.kind === 'delete' ? 2 : sameName(b.name, index) ? 1 : 0);
  const late: Block[] = [];
  const failed: { block: Block; why: string }[] = [];
  for (const b of [...blocks].sort((x, y) => rank(x) - rank(y))) {
    const path = join(memDir, b.name);
    const tmp = `${path}.tmp`;
    try {
      if (b.kind === 'delete') {
        if (unchanged && !unchanged(b)) { late.push(b); continue; }
        rmSync(path, { force: true });
        continue;
      }
      rmSync(tmp, { force: true });
      const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, b.text); fsyncSync(fd); } finally { closeSync(fd); }
      if (unchanged && !unchanged(b)) { rmSync(tmp, { force: true }); late.push(b); continue; }
      renameSync(tmp, path);
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch { /* a folder there: left as it is */ }
      failed.push({ block: b, why: (e as Error).message });
    }
  }
  return { late, failed };
}
