import { closeSync, constants, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHECKED_SHAPES, SECRET_SHAPES } from '../../instance/secrets.js';

/** One file the model returns: its full text, or a delete. */
export type Block = { kind: 'file'; name: string; text: string } | { kind: 'delete'; name: string };

const HEADER = /^=== (file|delete): (.*)$/;
/** The line that closes an answer: an answer cut off, or with a remark after its last block, has none. */
export const END = '=== end';
const NAME = /^[A-Za-z0-9._-]+\.md$/;
const MAX_BYTES = 65_536;
const MAX_INDEX_LINES = 150;
/** active.md is short-term memory, loaded each turn: kept short so the dream prunes what is done. */
const MAX_ACTIVE_LINES = 100;
/** The index names Angelia knows: MEMORY.md (the default) or index.md (profiles that kept memory/ by hand before). */
export const INDEX_NAMES = ['MEMORY.md', 'index.md'] as const;
export type IndexName = typeof INDEX_NAMES[number];

const badName = (name: string) => !NAME.test(name) || name === 'inbox.md';
const bad = (why: string) => ({ ok: false as const, why });
/** An `@path` token outside a code span: Claude Code follows `@` imports in a file CLAUDE.md imports, so a
 *  memory line `@.env` would load that file into each session. Any `@` token with a `/`, `.`, `~` or `\` in it
 *  is refused; a bare `@name` is fine. */
const IMPORT = /(^|\s)@\S*[/.~\\]/;
/** The line with its code spans blanked, as markdown reads them: a run of N backticks opens a span that only
 *  a run of exactly N closes; an escaped backtick (`\``) opens none. An unclosed run is plain text. */
export function withoutCodeSpans(line: string): string {
  const s = line.replace(/\\`/g, '\\x');
  let out = '', i = 0;
  while (i < s.length) {
    if (s[i] !== '`') { out += s[i++]; continue; }
    let n = 0;
    while (s[i + n] === '`') n++;
    const run = '`'.repeat(n);
    let j = i + n, close = -1;
    while ((j = s.indexOf(run, j)) >= 0) {
      if (s[j - 1] !== '`' && s[j + n] !== '`') { close = j; break; }
      while (s[j] === '`') j++;
    }
    if (close < 0) { out += s.slice(i, i + n); i += n; continue; }
    out += ' ';
    i = close + n;
  }
  return out;
}
const hasImport = (line: string) => IMPORT.test(withoutCodeSpans(line));

/** A block left out by a check of its text: the other blocks still land (partial apply). */
export interface Dropped { name: string; why: string }

/** Model output to checked blocks. The model has no tools, so these checks are the only guard on what gets written.
 *  The answer's shape (block headers, names, the end line) fails the whole answer; a check of one block's text
 *  (a secret, an `@` import, a size or line limit) leaves out only that block, listed in `dropped`.
 *  `why` names the failed check, never the text that failed it. */
export function parseBlocks(out: string, mode: 'note' | 'dream', index: IndexName = 'MEMORY.md'): { ok: true; blocks: Block[]; dropped: Dropped[] } | { ok: false; why: string } {
  const lines = out.split('\n');
  while (lines.length && !lines[lines.length - 1]!.replace(/\r$/, '').trim()) lines.pop();
  if (lines[lines.length - 1]?.replace(/\r$/, '') !== END) return bad(`no ${END} line at the end: the answer is cut off or has text after its last block`);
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
    } else blocks.push({ kind: 'file', name: cur.name, text });
  };
  for (let line of lines) {
    line = line.replace(/\r$/, '');
    const h = HEADER.exec(line);
    if (h) {
      const err = close();
      if (err) return bad(err);
      cur = { kind: h[1] as 'file' | 'delete', name: h[2]! };
      body = [];
    // A stored line that starts like a header is shown with a `\` (and written back with it): taken off here.
    } else if (cur) body.push(line.replace(/^\\(---|===) /, '$1 '));
    else if (line.trim()) return bad('text before the first block');
  }
  const err = close();
  if (err) return bad(err);
  if (!blocks.length) return bad('no block');

  const seen = new Set<string>();
  const other = INDEX_NAMES.find((n) => n !== index)!;
  for (const b of blocks) {
    if (badName(b.name)) return bad('bad file name');
    if (seen.has(b.name)) return bad(`duplicate block ${b.name}`);
    seen.add(b.name);
    if (b.kind === 'delete') {
      if (b.name === index) return bad(`${index} cannot be deleted`);
      if (b.name === 'lessons.md') return bad('lessons.md cannot be deleted');
    }
  }
  if (mode === 'note' && !(blocks.length === 1 && blocks[0]!.kind === 'file' && blocks[0]!.name === 'note.md')) {
    return bad('a note is exactly one file block named note.md');
  }
  const dropped: Dropped[] = [];
  const kept = blocks.filter((b) => {
    // The profile's index stays the one it has: a block for the other name would switch it. Only that
    // block is left out: a profile with both files sees the other as a topic file and may answer for it.
    const why = b.name === other ? `${other} is not this profile's index (${index})` : b.kind === 'file' ? textProblem(b.name, b.text, mode, index) : undefined;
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
    if (hasImport(line)) return `${name} holds an @ path outside a code span`;
  }
  if (name === index) {
    if (text.split('\n').length - 1 > MAX_INDEX_LINES) return `${index} is over ${MAX_INDEX_LINES} lines`;
    if (mode === 'dream' && !text.trim()) return `${index} is empty`;
  }
  if (name === 'active.md' && text.split('\n').length - 1 > MAX_ACTIVE_LINES) return `active.md is over ${MAX_ACTIVE_LINES} lines`;
  return undefined;
}

/** Write each block: a file is written aside, flushed, then renamed into place; a delete ignores a missing file.
 *  The index goes last of the files, so the index is never ahead of its files; the deletes follow every write,
 *  so a failed write deletes nothing. The temporary file is made with O_EXCL | O_NOFOLLOW: a link planted at its
 *  name is never followed. Each file is atomic; the set is not. */
export function writeBlocks(memDir: string, blocks: Block[], index: IndexName = 'MEMORY.md', unchanged?: (b: Block) => boolean): Block[] {
  if (blocks.some((b) => badName(b.name))) throw new Error('bad memory file name');
  const rank = (b: Block) => (b.kind === 'delete' ? 2 : b.name === index ? 1 : 0);
  /** `unchanged`: checked right before each rename or delete; a block whose file changed since is left out and returned. */
  const left: Block[] = [];
  for (const b of [...blocks].sort((x, y) => rank(x) - rank(y))) {
    const path = join(memDir, b.name);
    if (b.kind === 'delete') {
      if (unchanged && !unchanged(b)) { left.push(b); continue; }
      rmSync(path, { force: true });
      continue;
    }
    const tmp = `${path}.tmp`;
    rmSync(tmp, { force: true });
    try {
      const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, b.text); fsyncSync(fd); } finally { closeSync(fd); }
      if (unchanged && !unchanged(b)) { rmSync(tmp, { force: true }); left.push(b); continue; }
      renameSync(tmp, path);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }
  return left;
}
