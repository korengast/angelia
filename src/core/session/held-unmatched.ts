import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Inbound } from '../types.js';
import { KEPT_DIR, readKept, writeKept } from './kept-file.js';

/** The file, in the state folder's `kept/` (mode 0600, written aside and renamed into place). */
export const HELD_UNMATCHED_FILE = 'held-unmatched.json';
/** At most this many messages kept for one chat; the oldest go first. */
export const HELD_PER_CHAT = 5;
/** At most this many messages kept in all; the oldest go first. */
export const HELD_TOTAL = 200;
const MAX_BYTES = 8 * 1024 * 1024;

/** One message kept: the Inbound as the adapter gave it (media are paths, never the files), and when it came. */
export interface HeldEntry { key: string; receivedAt: number; i: Inbound }

/**
 * `defaults.hold_unmatched_minutes`: a message dropped because no route knows its chat (a DM, or a
 * group message that mentions the bot) is kept here for that long, then handed to the orchestrator
 * again once a route for the chat exists. Holds message text: never logged, private file.
 */
export class HeldUnmatched {
  private entries: HeldEntry[] = [];
  /** Entries read back from the file (an earlier run): their origin is marked as read from disk on replay. */
  private readonly loaded = new WeakSet<HeldEntry>();
  private readonly path: string;

  constructor(stateDir: string, private readonly minutes: number, private readonly log: (l: string) => void, private readonly now: () => number = Date.now) {
    this.path = join(stateDir, KEPT_DIR, HELD_UNMATCHED_FILE);
    if (minutes <= 0) {
      // Off: whatever an earlier run kept is deleted.
      if (existsSync(this.path)) {
        try { unlinkSync(this.path); this.log(`${HELD_UNMATCHED_FILE} deleted: hold_unmatched_minutes is 0`); } catch (e) { this.log(`${HELD_UNMATCHED_FILE} not deleted: ${(e as Error).message}`); }
      }
      return;
    }
    const data = readKept(this.path, MAX_BYTES, (x) => Array.isArray((x as { held?: unknown } | null)?.held), log) as { held: unknown[] } | undefined;
    this.entries = (data?.held ?? []).filter(valid);
    for (const e of this.entries) this.loaded.add(e);
    if (this.expire()) this.save();
  }

  get enabled(): boolean { return this.minutes > 0; }
  get size(): number { return this.entries.length; }

  /** Keep one message. Returns whether it was kept. */
  hold(key: string, i: Inbound): boolean {
    if (!this.enabled) return false;
    this.expire();
    this.entries.push({ key, receivedAt: this.now(), i: { ...i, media: [...i.media] } });
    const inChat = this.entries.filter((e) => e.key === key);
    if (inChat.length > HELD_PER_CHAT) {
      const gone = new Set(inChat.slice(0, inChat.length - HELD_PER_CHAT));
      this.entries = this.entries.filter((e) => !gone.has(e));
    }
    if (this.entries.length > HELD_TOTAL) this.entries = this.entries.slice(this.entries.length - HELD_TOTAL);
    this.save();
    return true;
  }

  /** Take out, in order, every message whose chat `routed` says now has a route. */
  take(routed: (i: Inbound) => boolean): HeldEntry[] {
    if (!this.enabled || !this.entries.length) return [];
    const expired = this.expire();
    const out = this.entries.filter((e) => routed(e.i));
    if (!out.length) { if (expired) this.save(); return []; }
    const taken = new Set(out);
    this.entries = this.entries.filter((e) => !taken.has(e));
    this.save();
    return out;
  }

  /** Was this entry read back from the file, not kept by this run? */
  fromDisk(e: HeldEntry): boolean { return this.loaded.has(e); }

  private expire(): boolean {
    const cut = this.now() - this.minutes * 60_000, before = this.entries.length;
    this.entries = this.entries.filter((e) => e.receivedAt > cut);
    return this.entries.length !== before;
  }

  private save(): void {
    try {
      if (!this.entries.length) { if (existsSync(this.path)) unlinkSync(this.path); return; }
      writeKept(this.path, { held: this.entries });
    } catch (e) { this.log(`${HELD_UNMATCHED_FILE} not written: ${(e as Error).message}`); }
  }
}

function valid(x: unknown): x is HeldEntry {
  const e = x as HeldEntry | null;
  return !!e && typeof e.key === 'string' && typeof e.receivedAt === 'number' && !!e.i && typeof e.i.chat === 'string'
    && typeof e.i.platform === 'string' && typeof e.i.text === 'string' && typeof e.i.sender === 'string' && Array.isArray(e.i.media);
}
