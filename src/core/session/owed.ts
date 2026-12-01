import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

/** Undelivered answers kept per chat. */
export const OWED_MAX = 5;
/** Undelivered answers kept in all, across chats. */
export const OWED_TOTAL = 100;
/** One kept answer is cut to this many characters: the file stays small however long an answer was. */
export const OWED_CHARS = 100_000;
/** A kept answer older than this is dropped, with a log line: a day later it answers nothing. */
export const OWED_AGE_MS = 24 * 3600_000;

export interface OwedItem { id: string; key: string; text: string; at: number }
interface OwedFile { version: 1; items: OwedItem[] }

const isItem = (x: unknown): x is OwedItem => {
  const i = x as OwedItem;
  return !!i && typeof i.id === 'string' && typeof i.key === 'string' && typeof i.text === 'string' && typeof i.at === 'number';
};

/**
 * The agent's answers a chat could not be sent (the platform was down), kept on disk in the state
 * folder (`owed.json`, mode 0600), so a daemon restart does not lose them. They go out with the next
 * thing the chat is told, or when the platform reports it is connected again, oldest first; an item
 * leaves the file only once its send went out. Bounded: OWED_MAX a chat, OWED_TOTAL in all (a new
 * answer past either is dropped and logged), OWED_AGE_MS old at most.
 */
export class OwedStore {
  private items: OwedItem[];

  constructor(private readonly path: string, private readonly log: (line: string) => void = () => {}, private readonly now: () => number = Date.now) {
    this.items = this.read();
    this.prune();
  }

  /** A file that cannot be read is moved aside: the answers in it are lost, the daemon still starts. */
  private read(): OwedItem[] {
    if (!existsSync(this.path)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<OwedFile>;
      if (!Array.isArray(raw.items)) throw new Error('not an owed list');
      return raw.items.filter(isItem);
    } catch (e) {
      if (!(e instanceof SyntaxError) && (e as Error).message !== 'not an owed list') throw e;
      const aside = `${this.path}.damaged-${Date.now()}`;
      renameSync(this.path, aside);
      this.log(`owed.json could not be read (${(e as Error).message}); moved to ${aside}, no kept answers`);
      return [];
    }
  }

  /** Written aside, flushed, renamed into place, as sessions.json is. A failed write is logged: the
   *  answer is still kept in memory until this daemon stops. */
  private write(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const tmp = `${this.path}.tmp`;
      const fd = openSync(tmp, 'w', 0o600);
      try { writeFileSync(fd, JSON.stringify({ version: 1, items: this.items } satisfies OwedFile)); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, this.path);
      chmodSync(this.path, 0o600);
    } catch (e) { this.log(`owed answers not written: ${(e as Error).message}`); }
  }

  /** Keep an answer for a chat. False, and logged, when a cap left no room. */
  add(key: string, text: string): boolean {
    this.prune();
    const n = this.items.filter((i) => i.key === key).length;
    const why = n >= OWED_MAX ? `${OWED_MAX} kept for this chat already` : this.items.length >= OWED_TOTAL ? `${OWED_TOTAL} kept in all already` : '';
    if (why) { this.log(`owed answer dropped key=${key} reason=${why} chars=${text.length}`); return false; }
    const cut = ' [cut: too long to keep]';
    this.items.push({ id: randomUUID(), key, text: text.length > OWED_CHARS ? `${text.slice(0, OWED_CHARS - cut.length)}${cut}` : text, at: this.now() });
    this.write();
    return true;
  }

  /** The oldest answer kept for a chat. */
  first(key: string): OwedItem | undefined {
    this.prune();
    return this.items.find((i) => i.key === key);
  }

  /** It went out: never sent again. */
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
