import { randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ACCEPTED_FILE } from '../../instance/accepted.js';
import { KEPT_DIR, readKept, writeKept } from './kept-file.js';

/** The file of the chats' token counters, in the state folder's kept/. */
export const EPOCHS_FILE = 'chat-epochs.json';
/** Beside the accepted table, not in kept/: that the file was there, and how far its counters were. */
const EPOCHS_MARK = 'chat-epochs.mark';
const MAX_BYTES = 4 * 1024 * 1024;
/** `n`: the counter in the chat's token. `p`: the profile it was last given to; '' while no route takes the chat. */
interface Row { n: number; p: string }
interface File { base: number; chats: Record<string, Row> }
const total = (f: File): number => Object.values(f.chats).reduce((n, r) => n + r.n, f.base);
const isFile = (x: unknown): x is File => { const f = x as Partial<File> | null; return typeof f?.base === 'number' && !!f.chats && typeof f.chats === 'object' && Object.values(f.chats).every((r) => Number.isSafeInteger(r?.n) && typeof r?.p === 'string'); };

/**
 * An agent's API token names its chat, not its profile (api/server.ts, sessionToken). So each chat has a
 * counter in its token, which rises when the chat goes to another profile or loses its route: whatever the
 * old profile's agent kept, or left running, opens nothing from then on. 0, where nearly every chat stays,
 * is the token as it was before the counter, so a pane that outlives an update keeps a working one.
 */
export class ChatEpochs {
  private readonly path: string;
  private readonly mark: string;
  private data: File = { base: 0, chats: {} };

  constructor(stateDir: string, private readonly log: (line: string) => void) {
    this.path = join(stateDir, KEPT_DIR, EPOCHS_FILE);
    this.mark = join(stateDir, dirname(ACCEPTED_FILE), EPOCHS_MARK);
    let damaged = false;
    const kept = readKept(this.path, MAX_BYTES, isFile, (l) => { if (l.startsWith(EPOCHS_FILE)) damaged = true; log(l); }) as File | undefined;
    if (kept) this.data = kept;
    // The counters are gone, or an older copy came back: revoked tokens would work again. All of them change instead.
    // With no file and no mark there never was one (a version before it): every token stays as it is.
    const mark = this.marked();
    if (kept ? total(kept) < (mark ?? 0) : damaged || mark !== undefined) {
      if (kept) this.data = { base: 0, chats: kept.chats }; this.data.base = randomInt(1, 2 ** 40); this.save(); log(`${EPOCHS_FILE}: every chat's API token is new; a session that outlived the daemon gets its own when it opens again`); }
  }

  of(key: string): number { return this.data.base + (this.data.chats[key]?.n ?? 0); }

  /** A token of this chat is given to `profile`. */
  given(key: string, profile: string): void { this.set(key, profile, false); }

  /** The chat's profile now ('' for none), and whether it was another's: then every token out there is void. */
  serves(key: string, profile: string, moved = false): void { this.set(key, profile, moved); }

  private marked(): number | undefined { try { const n = Number(readFileSync(this.mark, 'utf8')); return Number.isFinite(n) ? n : Infinity; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : Infinity; } }

  /** At a start, and now and then: a restart, an onboarding or a command gives chats to profiles too. Returns the
   *  chats that are another profile's than before. `now`: the profile of a chat, undefined where it cannot be told yet. */
  sync(keys: Iterable<string>, now: (key: string) => string | undefined): string[] {
    const moved: string[] = [];
    for (const key of new Set([...Object.keys(this.data.chats), ...keys])) { const p = now(key); if (p !== undefined && this.set(key, p, false)) moved.push(key); }
    return moved;
  }

  /** True when the counter rose. */
  private set(key: string, profile: string, moved: boolean): boolean {
    const was = this.data.chats[key];
    if (was?.p === profile && !moved) return false;
    // From no route to one: the counter rose when the route went.
    const up = moved || (!!was && was.p !== '');
    if (!was && !up && !profile) return false;
    this.data.chats[key] = { n: (was?.n ?? 0) + (up ? 1 : 0), p: profile };
    if (up) this.log(`the API token of ${key} is new: the chat is not ${was?.p || 'the old profile'}'s any more`);
    this.save();
    return up;
  }

  private save(): void { try { writeKept(this.path, this.data); mkdirSync(dirname(this.mark), { recursive: true, mode: 0o700 }); writeFileSync(this.mark, `${total(this.data)}\n`, { mode: 0o600 }); } catch (e) { this.log(`${EPOCHS_FILE} not written: ${(e as Error).message}`); } }
}

/** The counters as they are now, for a process beside the daemon (a job's). Reads only, once: a chat that moves
 *  while the job runs then has another token than the one this gives. */
export function epochsNow(stateDir: string): (key: string) => number {
  let f: unknown;
  try { f = JSON.parse(readFileSync(join(stateDir, KEPT_DIR, EPOCHS_FILE), 'utf8')); } catch { /* none */ }
  return (key) => (isFile(f) ? f.base + (f.chats[key]?.n ?? 0) : 0);
}
