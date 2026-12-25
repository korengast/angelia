import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Inbound, Platform } from '../types.js';
import { sessionKey } from '../types.js';
import { QUOTE_MAX } from '../envelope.js';
import { KEPT_DIR, readKept, writeKept } from './kept-file.js';

/** The file, in the state folder's `kept/` (mode 0600, written aside and renamed into place). */
export const HELD_UNMATCHED_FILE = 'held-unmatched.json';
/** At most this many messages kept for one chat; the oldest go first. */
export const HELD_PER_CHAT = 5;
/** At most this many messages kept in all; the oldest go first. */
export const HELD_TOTAL = 200;
/** A message whose text and quote together pass this many bytes (UTF-8) is not kept. */
export const HELD_MAX_MESSAGE_BYTES = 8 * 1024;
/** The file is kept under this size: past it the oldest messages go. */
export const HELD_MAX_BYTES = 8 * 1024 * 1024;
/** Writes are gathered for this long: a burst of messages is one write, not one each. */
export const HELD_SAVE_MS = 1000;
/** Put in place of a file sent while the chat had no route: no file is downloaded for such a chat. */
export const HELD_MEDIA_NOTE = '[a file was sent before this chat was connected and was not downloaded]';
const PLATFORMS: readonly string[] = ['whatsapp', 'telegram'];

/** One message kept: the fields of the Inbound the agent needs (never media paths, reply ids or
 *  tags), and when it came. */
export interface HeldEntry {
  key: string; receivedAt: number; i: Inbound;
  /** It only waits for `angelia profile new` to make its group (keepWaiting). Read back after a stop, one
   *  that does not address the bot is dropped: it would not have been held. */
  waiting?: true;
}

/**
 * `defaults.hold_unmatched_minutes`: a message dropped because no route knows its chat (a DM, or a
 * group message that mentions the bot) is kept here for that long, then handed to the orchestrator
 * again once a route for the chat exists. Holds message text: never logged, private file.
 */
export class HeldUnmatched {
  private entries: HeldEntry[] = [];
  private readonly path: string;
  private readonly replayed = new WeakSet<HeldEntry>();
  private timer: NodeJS.Timeout | undefined;
  /** flush() ran (a stop): every later change is written at once, no timer left to fire. */
  private closed = false;

  constructor(stateDir: string, private readonly minutes: number, private readonly log: (l: string) => void, private readonly now: () => number = Date.now) {
    this.path = join(stateDir, KEPT_DIR, HELD_UNMATCHED_FILE);
    if (minutes <= 0) {
      // Off: whatever an earlier run kept is deleted, its temporary and damaged copies too.
      this.deleteAll();
      return;
    }
    const data = readKept(this.path, HELD_MAX_BYTES, (x) => Array.isArray((x as { held?: unknown } | null)?.held), log) as { held: unknown[] } | undefined;
    const at = this.now();
    this.entries = (data?.held ?? []).map((x) => rebuild(x, at)).filter((e): e is HeldEntry => !!e);
    if (this.entries.length !== (data?.held.length ?? 0) || this.expire()) this.saveNow();
  }

  get enabled(): boolean { return this.minutes > 0; }
  get size(): number { return this.entries.length; }

  /** Keep one message. Returns whether it was kept. A file is never kept: a fixed note stands for it. */
  hold(key: string, i: Inbound): boolean { return !!this.keep(key, i); }

  /** Keep a message that only waits a moment, and is taken back then (remove). Not kept where it would push
   *  out one that is held already. */
  keepWaiting(key: string, i: Inbound): HeldEntry | undefined {
    if (this.entries.length >= HELD_TOTAL || this.entries.filter((e) => e.key === key).length >= HELD_PER_CHAT) return undefined;
    return this.keep(key, i, true);
  }

  private keep(key: string, i: Inbound, waiting = false): HeldEntry | undefined {
    if (!this.enabled) return undefined;
    const hadFile = i.media.length > 0 || !!i.mediaNotFetched;
    const text = hadFile ? (i.text ? `${i.text}\n${HELD_MEDIA_NOTE}` : HELD_MEDIA_NOTE) : i.text;
    if (!text) return undefined;
    const quoted = cutQuote(i.quoted);
    if (Buffer.byteLength(text) + Buffer.byteLength(quoted ?? '') > HELD_MAX_MESSAGE_BYTES) {
      this.log(`not held key=${key} reason=over-${HELD_MAX_MESSAGE_BYTES}-bytes`);
      return undefined;
    }
    this.expire();
    const kept = pick({ ...i, text, ...(quoted !== undefined ? { quoted } : {}) });
    const entry: HeldEntry = { key: sessionKey(kept), receivedAt: this.now(), i: kept, ...(waiting ? { waiting } : {}) };
    this.entries.push(entry);
    const inChat = this.entries.filter((e) => e.key === key);
    if (inChat.length > HELD_PER_CHAT) {
      const gone = new Set(inChat.slice(0, inChat.length - HELD_PER_CHAT));
      this.entries = this.entries.filter((e) => !gone.has(e));
    }
    if (this.entries.length > HELD_TOTAL) this.entries = this.entries.slice(this.entries.length - HELD_TOTAL);
    this.save();
    return entry;
  }

  /** Take one back. False only when it was replayed (take): one that went by its time or a limit is the caller's to handle. */
  remove(entry: HeldEntry): boolean {
    const at = this.entries.indexOf(entry);
    if (at >= 0) { this.entries.splice(at, 1); this.save(); }
    return !this.replayed.has(entry);
  }

  /** Take out, in order, every message whose chat `routed` says now has a route. */
  take(routed: (i: Inbound) => boolean): HeldEntry[] {
    if (!this.enabled || !this.entries.length) return [];
    const expired = this.expire();
    const out = this.entries.filter((e) => routed(e.i));
    if (!out.length) { if (expired) this.save(); return []; }
    const taken = new Set(out);
    for (const e of out) this.replayed.add(e);
    this.entries = this.entries.filter((e) => !taken.has(e));
    // On disk before any of them runs: a stop right after never replays them a second time.
    this.cancelTimer();
    this.saveNow();
    return out;
  }

  /** Drop what has expired (the daemon's 60 s timer), so text never outlives the setting by more than a minute. */
  expireNow(): void { if (this.enabled && this.expire()) this.save(); }

  /** Write what is pending now (a stop). From here on every change is written at once. */
  flush(): void {
    this.closed = true;
    if (this.timer) { this.cancelTimer(); this.saveNow(); }
  }

  private cancelTimer(): void { if (this.timer) { clearTimeout(this.timer); this.timer = undefined; } }

  private expire(): boolean {
    const cut = this.now() - this.minutes * 60_000, before = this.entries.length;
    this.entries = this.entries.filter((e) => e.receivedAt > cut);
    return this.entries.length !== before;
  }

  private save(): void {
    if (this.closed) { this.saveNow(); return; }
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.saveNow(); }, HELD_SAVE_MS);
    this.timer.unref?.();
  }

  private saveNow(): void {
    try {
      if (!this.entries.length) { if (existsSync(this.path)) unlinkSync(this.path); return; }
      // The file must load again at the next start: past the size readKept takes, the oldest go.
      while (this.entries.length > 1 && Buffer.byteLength(JSON.stringify({ held: this.entries })) > HELD_MAX_BYTES - 1024) this.entries.shift();
      writeKept(this.path, { held: this.entries });
    } catch (e) { this.log(`${HELD_UNMATCHED_FILE} not written: ${(e as Error).message}`); }
  }

  private deleteAll(): void {
    const dir = dirname(this.path), name = basename(this.path);
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (n !== name && n !== `${name}.tmp` && !n.startsWith(`${name}.damaged-`)) continue;
      try { unlinkSync(join(dir, n)); this.log(`${n} deleted: hold_unmatched_minutes is 0`); } catch (e) { this.log(`${n} not deleted: ${(e as Error).message}`); }
    }
  }
}

function cutQuote(q: string | undefined): string | undefined {
  if (q === undefined) return undefined;
  const chars = Array.from(q);
  return chars.length > QUOTE_MAX ? chars.slice(0, QUOTE_MAX).join('') : q;
}

/** The fields kept, and nothing else: no media paths, no reply id, no mentions, no origin, surface or turn id. */
function pick(i: Inbound): Inbound {
  return {
    platform: i.platform, chat: i.chat, ...(i.thread !== undefined ? { thread: i.thread } : {}),
    sender: i.sender, ...(i.senderName !== undefined ? { senderName: i.senderName } : {}),
    text: i.text, isGroup: i.isGroup, mentioned: i.mentioned, media: [],
    ...(i.quoted !== undefined ? { quoted: i.quoted } : {}), ...(i.at !== undefined ? { at: i.at } : {}),
  };
}

/** An entry read back, checked field by field and built again from those fields alone; its key is
 *  computed again. Anything off, or a receive time in the future, is dropped. */
function rebuild(x: unknown, now: number): HeldEntry | undefined {
  const e = x as { receivedAt?: unknown; waiting?: unknown; i?: Record<string, unknown> } | null;
  const i = e?.i;
  if (!e || !i || typeof i !== 'object') return undefined;
  if (typeof e.receivedAt !== 'number' || !Number.isFinite(e.receivedAt) || e.receivedAt > now) return undefined;
  const str = (v: unknown) => typeof v === 'string';
  const opt = (v: unknown) => v === undefined || str(v);
  if (!str(i.platform) || !PLATFORMS.includes(i.platform as string) || !str(i.chat) || !str(i.sender) || !str(i.text)) return undefined;
  if (typeof i.isGroup !== 'boolean' || typeof i.mentioned !== 'boolean') return undefined;
  if (e.waiting && i.isGroup && !i.mentioned) return undefined;
  if (!opt(i.thread) || !opt(i.senderName) || !opt(i.quoted)) return undefined;
  if (i.at !== undefined && (typeof i.at !== 'number' || !Number.isFinite(i.at))) return undefined;
  if (Buffer.byteLength(i.text as string) + Buffer.byteLength((i.quoted as string | undefined) ?? '') > HELD_MAX_MESSAGE_BYTES + 64) return undefined;
  const kept = pick({ ...(i as unknown as Inbound), platform: i.platform as Platform, media: [] });
  return { key: sessionKey(kept), receivedAt: e.receivedAt, i: kept };
}
