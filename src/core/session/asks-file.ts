import { join } from 'node:path';
import { KEPT_DIR, readKept, writeKept } from './kept-file.js';
import { HOOK_GIVE_UP_MS } from '../../brain/tui-permissions.js';

/**
 * The permission requests open in the chats, on disk (kept/asks.json, 0600, closed to every agent), so
 * that a restart does not lose them. A tmux pane keeps its hook waiting through a restart and offers the
 * same request again under the same id (brain/tui-permissions.ts); the new daemon then joins it to what
 * was asked before: a reply to the request's first message answers it, and a bare word answers it at
 * once, as before the restart. A request older than the hook's own wait (HOOK_GIVE_UP_MS) is dropped:
 * no hook waits for it any more, so no stale yes can land on anything.
 */
export interface StoredAsk {
  key: string;
  id: string;
  tool: string;
  preview: string;
  /** When it was asked (ISO). */
  at: string;
  /** When its line reached the chat: this machine's clock, and the platform's where the send gave it. */
  local: number;
  platform?: number;
  /** It takes no bare word (orchestrator.ts, BARE_AFTER_CLOSE_MS): kept, so a restart does not lift that. */
  noBare?: true;
  /** The message ids its line went out as. */
  lines: string[];
}

const FILE = 'asks.json';
const MAX_BYTES = 512 * 1024;
const MAX_ASKS = 200;

function valid(x: unknown): boolean {
  const a = (x as { asks?: unknown } | null)?.asks;
  return Array.isArray(a) && a.every((r) => r && typeof r === 'object' && typeof (r as StoredAsk).key === 'string' && typeof (r as StoredAsk).id === 'string' && Array.isArray((r as StoredAsk).lines));
}

export class AsksFile {
  private readonly path: string;

  constructor(stateDir: string, private readonly log: (line: string) => void = () => {}, private readonly now: () => number = Date.now) {
    this.path = join(stateDir, KEPT_DIR, FILE);
  }

  /** The requests kept, those still within the hook's wait. */
  load(): StoredAsk[] {
    const data = readKept(this.path, MAX_BYTES, valid, this.log, this.now()) as { asks: StoredAsk[] } | undefined;
    return (data?.asks ?? []).filter((a) => this.fresh(a));
  }

  fresh(a: StoredAsk): boolean {
    const at = Date.parse(a.at);
    return Number.isFinite(at) && this.now() - at < HOOK_GIVE_UP_MS;
  }

  /** The whole set, as it is now. Never throws. */
  save(asks: StoredAsk[]): void {
    try { writeKept(this.path, { asks: asks.filter((a) => this.fresh(a)).slice(-MAX_ASKS) }); }
    catch (e) { this.log(`asks.json not written: ${(e as Error).message}`); }
  }
}
