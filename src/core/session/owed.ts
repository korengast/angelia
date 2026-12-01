import { readKept, writeKept } from './kept-file.js';
import { randomUUID } from 'node:crypto';

/** Undelivered answers kept per chat. */
export const OWED_MAX = 5;
/** Undelivered answers kept in all, across chats. */
export const OWED_TOTAL = 100;
/** One kept answer is cut to this many characters: the file stays small however long an answer was. */
export const OWED_CHARS = 100_000;
/** A kept answer older than this is dropped, with a log line: a day later it answers nothing. */
export const OWED_AGE_MS = 24 * 3600_000;
/** A file larger than this is not read (moved aside): OWED_TOTAL answers of OWED_CHARS, with room. */
export const OWED_FILE_MAX = 4 * OWED_TOTAL * OWED_CHARS + 1_000_000;

export interface OwedItem { id: string; key: string; text: string; at: number }
interface OwedFile { version: 1; items: OwedItem[] }

const isItem = (x: unknown): x is OwedItem => {
  const i = x as OwedItem;
  return !!i && typeof i.id === 'string' && typeof i.key === 'string' && typeof i.text === 'string' && typeof i.at === 'number' && Number.isFinite(i.at);
};
const CUT = ' [cut: too long to keep]';
const cut = (text: string) => (text.length > OWED_CHARS ? `${text.slice(0, OWED_CHARS - CUT.length)}${CUT}` : text);

export interface OwedOptions {
  log?: (line: string) => void;
  now?: () => number;
  /** A chat some route still reaches: an answer kept for any other is dropped at load, never sent. */
  routed?: (key: string) => boolean;
}

/**
 * The agent's answers a chat could not be sent (the platform was down), kept on disk in the state
 * folder (`kept/answers.json`, mode 0600), so a daemon restart does not lose them. They go out with the
 * next thing the chat is told, or when the platform is connected, oldest first; an item leaves the file
 * only once its send went out (at least once: a crash between the send and the removal sends it again).
 * Bounded: OWED_MAX a chat, OWED_TOTAL in all (a new answer past either is dropped and logged),
 * OWED_AGE_MS old at most. A file read back is held to the same limits.
 */
export class OwedStore {
  private items: OwedItem[];
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  constructor(private readonly path: string, o: OwedOptions = {}) {
    this.log = o.log ?? (() => {});
    this.now = o.now ?? Date.now;
    this.items = this.load(o.routed ?? (() => true));
    this.prune();
  }

  private load(routed: (key: string) => boolean): OwedItem[] {
    const raw = readKept(this.path, OWED_FILE_MAX, (x) => !!x && typeof x === 'object' && Array.isArray((x as OwedFile).items), this.log, this.now()) as OwedFile | undefined;
    if (!raw) return [];
    const now = this.now(), out: OwedItem[] = [], per = new Map<string, number>();
    let changed = false;
    const drop = (key: string, why: string) => { changed = true; this.log(`owed answer dropped key=${key} reason=${why}`); };
    for (const x of raw.items) {
      if (!isItem(x)) { changed = true; continue; }
      if (!routed(x.key)) { drop(x.key, 'no route reaches this chat'); continue; }
      const n = per.get(x.key) ?? 0;
      if (n >= OWED_MAX) { drop(x.key, `${OWED_MAX} kept for this chat already`); continue; }
      if (out.length >= OWED_TOTAL) { drop(x.key, `${OWED_TOTAL} kept in all already`); continue; }
      per.set(x.key, n + 1);
      const text = cut(x.text), at = Math.min(x.at, now);
      if (text !== x.text || at !== x.at) changed = true;
      out.push({ id: x.id, key: x.key, text, at });
    }
    if (changed) { this.items = out; this.write(); }
    return out;
  }

  /** A failed write is logged: the answer is still kept in memory until this daemon stops. */
  private write(): void {
    try { writeKept(this.path, { version: 1, items: this.items } satisfies OwedFile); }
    catch (e) { this.log(`owed answers not written: ${(e as Error).message}`); }
  }

  /** Keep an answer for a chat. False, and logged, when a cap left no room. */
  add(key: string, text: string): boolean {
    this.prune();
    const n = this.items.filter((i) => i.key === key).length;
    const why = n >= OWED_MAX ? `${OWED_MAX} kept for this chat already` : this.items.length >= OWED_TOTAL ? `${OWED_TOTAL} kept in all already` : '';
    if (why) { this.log(`owed answer dropped key=${key} reason=${why} chars=${text.length}`); return false; }
    this.items.push({ id: randomUUID(), key, text: cut(text), at: this.now() });
    this.write();
    return true;
  }

  /** The oldest answer kept for a chat. */
  first(key: string): OwedItem | undefined {
    this.prune();
    return this.items.find((i) => i.key === key);
  }

  /** It went out: not sent again. */
  remove(id: string): void {
    const n = this.items.length;
    this.items = this.items.filter((i) => i.id !== id);
    if (this.items.length !== n) this.write();
  }

  /** Part of it went out: only the rest stays. */
  update(id: string, text: string): void {
    const i = this.items.find((x) => x.id === id);
    if (!i || i.text === text) return;
    i.text = text;
    this.write();
  }

  /** The chats with answers kept, in the order their oldest answer was kept. */
  keys(): string[] {
    this.prune();
    return [...new Set(this.items.map((i) => i.key))];
  }

  count(key?: string): number {
    this.prune();
    return key === undefined ? this.items.length : this.items.filter((i) => i.key === key).length;
  }

  /** Answers past OWED_AGE_MS go, one log line each. */
  prune(): void {
    const limit = this.now() - OWED_AGE_MS;
    const old = this.items.filter((i) => i.at <= limit);
    if (!old.length) return;
    for (const i of old) this.log(`owed answer dropped key=${i.key} reason=older than ${OWED_AGE_MS / 3600_000} h chars=${i.text.length}`);
    this.items = this.items.filter((i) => i.at > limit);
    this.write();
  }
}
