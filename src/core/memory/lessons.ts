import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { INDEX_NAMES, sameName, type Block, type IndexName } from './blocks.js';

/**
 * The parts of the memory layout that code, not the model, keeps (ADR 0023):
 * - the index: MEMORY.md, or index.md for a profile that kept memory/ by hand before;
 * - lessons.md: one dated line for each correction; the dream may change only a few lines a night,
 *   and every line it takes out is kept in memory/archive/lessons.md;
 * - lines marked `#shared` move to the instance's shared lessons file;
 * - a lint of the index: files it does not name, links to files that are not there.
 */

/** At most this many lessons.md lines dropped or rewritten in one dream: many rewrites at once is how a memory drifts. */
export const MAX_LESSON_CHANGES = 5;
/** At most this many new lessons.md lines in one dream, and this many lines in all: lessons.md is loaded in
 *  every session, so it is where an injected rule would do the most harm. Over either, lessons.md stays as it was. */
export const MAX_LESSON_ADDS = 10;
export const MAX_LESSON_LINES = 200;
/** The lines of a lessons.md text that count against MAX_LESSON_LINES (check-config warns over it). */
export const lessonLines = (text: string) => text.split('\n').filter((l) => /\S/.test(l)).length;
export const SHARED_TAG = /\s+#shared\s*$/;
/** A lesson: any line with text that is not a heading. A hand-kept file may number its lines, or not mark them. */
const ENTRY = /^(?!\s*#)\s*\S/;
const LINK = /\]\(([^)\s#]+\.md)\)/g;
/** Files the index never has to name: the inbox, which the dream empties. */
const NO_INDEX = new Set(['inbox.md']);

/** The index this profile uses: MEMORY.md when it is there, else index.md when that is there, else MEMORY.md (new).
 *  An exact name first, then one in another case (`memory.md`): on a case-insensitive disk (macOS) that file is
 *  the index, and a block for it is mapped to its name on disk (parseBlocks). */
export function indexName(memDir: string): IndexName {
  let names: string[] = [];
  try { names = readdirSync(memDir); } catch { /* none */ }
  for (const n of INDEX_NAMES) if (names.includes(n)) return n;
  for (const n of INDEX_NAMES) if (names.some((x) => sameName(x, n))) return n;
  return 'MEMORY.md';
}

const entries = (text: string) => text.split('\n').filter((l) => ENTRY.test(l)).map((l) => l.trimEnd());
/** Every line with text, headings too: what a session loads, so what the add and size caps count. */
const lineKeys = (text: string) => text.split('\n').filter((l) => /\S/.test(l)).map(lessonKey);
/** A lesson's text without its date, its marks, its case, its punctuation and a "(replaces the rule of …)"
 *  tail: two lines that say the same rule in nearly the same words match. */
export const lessonKey = (l: string) => l.normalize('NFKC').replace(SHARED_TAG, '').replace(/^\s*(?:[-*]|\d+[.)])\s+/, '')
  .replace(/^\d{4}-\d{2}-\d{2}\s*[·:-]?\s*/, '').replace(/\(replaces the rule of [^)]*\)\s*$/i, '')
  .toLowerCase().replace(/[^\p{L}\p{N}_\s]+/gu, ' ').replace(/\s+/g, ' ').trim();

export interface LessonPlan {
  /** The blocks to write: lessons.md with its #shared tags taken off, or without lessons.md when it was refused. */
  blocks: Block[];
  /** Lines taken out of lessons.md, for the archive. */
  archived: string[];
  /** Lines the dream marked #shared (tag off), not yet in the shared file: candidates, not promoted yet. */
  candidates: string[];
  /** Why lessons.md was left as it was; the other blocks are still written. */
  refused?: string;
}

/**
 * Check the dream's lessons.md against the one it read. When it drops or rewrites more than MAX_LESSON_CHANGES
 * lines, only the lessons.md block is left out (partial apply): the rest of the dream still lands.
 * A #shared line stays in lessons.md, its tag taken off; it becomes a candidate for the shared file.
 */
export function planLessons(blocks: Block[], before: string | undefined, shared: string | undefined): LessonPlan {
  const b = blocks.find((x) => sameName(x.name, 'lessons.md') && x.kind === 'file');
  if (!b || b.kind !== 'file') return { blocks, archived: [], candidates: [] };
  const lines = b.text.split('\n');
  const tagged = lines.filter((l) => ENTRY.test(l) && SHARED_TAG.test(l));
  const text = lines.map((l) => (ENTRY.test(l) ? l.replace(SHARED_TAG, '') : l)).join('\n');
  const now = new Set(entries(text).map(lessonKey));
  const gone = entries(before ?? '').filter((l) => !now.has(lessonKey(l)));
  if (gone.length > MAX_LESSON_CHANGES) {
    return { blocks: blocks.filter((x) => x !== b), archived: [], candidates: [], refused: `lessons.md drops or rewrites ${gone.length} lines; at most ${MAX_LESSON_CHANGES} a dream, so it stays as it was` };
  }
  // Headings count too: a `# Always do X` line loads in every session like any lesson.
  const was = new Set(lineKeys(before ?? ''));
  const added = lineKeys(text).filter((k) => !was.has(k)).length;
  if (added > MAX_LESSON_ADDS) {
    return { blocks: blocks.filter((x) => x !== b), archived: [], candidates: [], refused: `lessons.md adds ${added} lines; at most ${MAX_LESSON_ADDS} a dream, so it stays as it was` };
  }
  // A file already over the cap (kept by hand) may still change, as long as it does not grow.
  const total = lineKeys(text).length;
  const had = lineKeys(before ?? '').length;
  if (total > MAX_LESSON_LINES && total > had) {
    return { blocks: blocks.filter((x) => x !== b), archived: [], candidates: [], refused: `lessons.md would hold ${total} lines; at most ${MAX_LESSON_LINES}, so it stays as it was: merge or archive old ones` };
  }
  const have = new Set(entries(shared ?? '').map(lessonKey));
  const candidates = shared === undefined ? [] : tagged.map((l) => l.replace(SHARED_TAG, '').trimEnd()).filter((l) => !have.has(lessonKey(l)));
  return { blocks: blocks.map((x) => (x === b ? { ...b, text } : x)), archived: gone, candidates };
}

/** A lesson moves to the shared file only when this many profiles marked it #shared on their own. */
export const SHARED_QUORUM = 2;
/** A candidate no second profile confirmed in this time is dropped. */
export const VOTE_TTL_MS = 30 * 24 * 3600_000;
/** `at`: the time of the first vote (ms). A record from before `at` was kept counts as voted now. */
export type Candidates = Record<string, { line: string; profiles: string[]; at?: number }>;

/** Drop the candidates older than VOTE_TTL_MS. */
export function expireVotes(c: Candidates, now: number): void {
  for (const [k, e] of Object.entries(c)) if (now - (e.at ?? now) >= VOTE_TTL_MS) delete c[k];
}

/** Record one profile's candidates; returns the lines that now reach the quorum (and drops them from the record). */
export function voteShared(c: Candidates, profile: string, lines: string[], now = Date.now()): string[] {
  expireVotes(c, now);
  const out: string[] = [];
  for (const line of lines) {
    const k = lessonKey(line);
    // An own property only: a key such as `constructor` or `__proto__` is a lesson, not a member of Object.
    if (!Object.hasOwn(c, k)) Object.defineProperty(c, k, { value: { line, profiles: [], at: now }, enumerable: true, writable: true, configurable: true });
    const e = c[k]!;
    e.at ??= now;
    if (!e.profiles.includes(profile)) e.profiles.push(profile);
    if (e.profiles.length >= SHARED_QUORUM) { out.push(e.line); delete c[k]; }
  }
  return out;
}

/** memory/archive/, made when missing; never a link. */
export function archiveDir(memDir: string): string {
  const dir = join(memDir, 'archive');
  mkdirSync(dir, { recursive: true });
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
  return dir;
}

/**
 * Non-lossy writes: the old text of a file a block replaces is kept in memory/archive/<day>-<name>: on its
 * first change of the day always, and again on a later change that day when the block deletes the file or
 * shrinks it to less than half. A model pass that rewrites or collapses a file (ACE's "context collapse")
 * loses nothing: the text of each day before its first dream stays in archive/.
 */
export function snapshotBefore(memDir: string, blocks: Block[], read: Map<string, string>, day: string): string[] {
  const kept: string[] = [];
  for (const b of blocks) {
    // The same lookup as the dream's change check: a name in another case is the same file.
    const old = read.get(b.name) ?? [...read].find(([n]) => sameName(n, b.name))?.[1];
    if (old === undefined || !old.trim()) continue;
    if (b.kind === 'file' && b.text === old) continue;
    const first = !existsSync(join(memDir, 'archive', `${day}-${b.name}`));
    if (!first && b.kind === 'file' && Buffer.byteLength(b.text) * 2 >= Buffer.byteLength(old)) continue;
    appendFile(join(archiveDir(memDir), `${day}-${b.name}`), old);
    kept.push(b.name);
  }
  return kept;
}

/** Append text to a file, atomically: read, add, write aside, rename. Never through a link. */
export function appendFile(path: string, add: string, head = ''): void {
  let old = '';
  try {
    if (!lstatSync(path).isFile()) throw new Error(`${path} is not a plain file`);
    old = readFileSync(path, 'utf8');
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; old = head; }
  const tmp = `${path}.tmp`;
  rmSync(tmp, { force: true });
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, (old && !old.endsWith('\n') ? `${old}\n` : old) + add); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

/** Keep each line the dream took out of lessons.md in memory/archive/lessons.md: nothing a person taught is lost. */
export function archiveLessons(memDir: string, lines: string[], day: string): void {
  if (!lines.length) return;
  appendFile(join(archiveDir(memDir), 'lessons.md'), lines.map((l) => `${l} (archived ${day})\n`).join(''), '# Archived lessons\n\nTaken out of lessons.md by the dream. Not loaded; kept for undo.\n\n');
}

/**
 * Problems in the index, zero LLM: a .md file in memory/ the index does not name (a file no one finds),
 * and a markdown link to a .md file that is not there. Paths in links are relative to memory/.
 */
export function lintMemory(memDir: string): string[] {
  const index = indexName(memDir);
  let text: string;
  try { text = readFileSync(join(memDir, index), 'utf8'); } catch { return []; }
  const out: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(memDir).filter((f) => /^[A-Za-z0-9._-]+\.md$/.test(f)); } catch { /* none */ }
  for (const f of names) if (!sameName(f, index) && !NO_INDEX.has(f.toLowerCase()) && !text.includes(f)) out.push(`${f} is not named in ${index}`);
  for (const m of text.matchAll(LINK)) {
    const target = m[1]!;
    if (/^[a-z]+:/i.test(target) || target.startsWith('/')) continue;
    if (!existsSync(join(memDir, target))) out.push(`${index} links ${target}, which is not there`);
  }
  return out;
}
