import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KEPT_DIR, readKept, writeKept } from './kept-file.js';

/** The file of the chats' token counters, in the state folder's kept/. */
export const EPOCHS_FILE = 'chat-epochs.json';
const MAX_BYTES = 4 * 1024 * 1024;
/** `n`: the counter in the chat's token. `p`: the profile it was last given to; '' while no route takes the chat. */
interface Row { n: number; p: string }
interface File { base: number; chats: Record<string, Row> }
const isFile = (x: unknown): x is File => { const f = x as Partial<File> | null; return typeof f?.base === 'number' && !!f.chats && typeof f.chats === 'object' && Object.values(f.chats).every((r) => Number.isSafeInteger(r?.n) && typeof r?.p === 'string'); };

/**
 * An agent's API token names its chat, not its profile (api/server.ts, sessionToken). So each chat has a
 * counter in its token, which rises when the chat goes to another profile or loses its route: whatever the
 * old profile's agent kept, or left running, opens nothing from then on. 0, where nearly every chat stays,
 * is the token as it was before the counter, so a pane that outlives an update keeps a working one.
 */
export class ChatEpochs {
  private readonly path: string;
  private data: File = { base: 0, chats: {} };

  constructor(stateDir: string, private readonly log: (line: string) => void) {
    this.path = join(stateDir, KEPT_DIR, EPOCHS_FILE);
    let damaged = false;
    const kept = readKept(this.path, MAX_BYTES, isFile, (l) => { if (l.startsWith(EPOCHS_FILE)) damaged = true; log(l); }) as File | undefined;
    if (kept) this.data = kept;
    // The counters are gone: starting at 0 would bring every revoked token back. All of them change instead.
    else if (damaged) { this.data.base = randomInt(1, 2 ** 40); this.save(); log(`${EPOCHS_FILE}: every chat's API token is new; a session that outlived the daemon gets its own when it opens again`); }
  }

  of(key: string): number { return this.data.base + (this.data.chats[key]?.n ?? 0); }

  /** A token of this chat is given to `profile`. */
  given(key: string, profile: string): void { this.set(key, profile, false); }

  /** The chat's profile now ('' for none), and whether it was another's: then every token out there is void. */
  serves(key: string, profile: string, moved = false): void { this.set(key, profile, moved); }

  /** At a start: a table taken by a restart moves chats too. `now`: the profile of a chat, undefined where it cannot be told yet. */
  sync(keys: Iterable<string>, now: (key: string) => string | undefined): void {
    for (const key of new Set([...Object.keys(this.data.chats), ...keys])) { const p = now(key); if (p !== undefined) this.set(key, p, false); }
  }

  private set(key: string, profile: string, moved: boolean): void {
    const was = this.data.chats[key];
    if (was?.p === profile && !moved) return;
    // From no route to one: the counter rose when the route went.
    const up = moved || (!!was && was.p !== '');
    if (!was && !up && !profile) return;
    this.data.chats[key] = { n: (was?.n ?? 0) + (up ? 1 : 0), p: profile };
    if (up) this.log(`the API token of ${key} is new: the chat is not ${was?.p || 'the old profile'}'s any more`);
    this.save();
  }

  private save(): void { try { writeKept(this.path, this.data); } catch (e) { this.log(`${EPOCHS_FILE} not written: ${(e as Error).message}`); } }
}

/** The counter of one chat, for a process beside the daemon (a job's). Reads only. */
export function epochOf(stateDir: string, key: string): number {
  try { const f: unknown = JSON.parse(readFileSync(join(stateDir, KEPT_DIR, EPOCHS_FILE), 'utf8')); return isFile(f) ? f.base + (f.chats[key]?.n ?? 0) : 0; } catch { return 0; }
}
