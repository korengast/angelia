import type { Inbound } from './types.js';

/** Most files one burst carries: the next file starts a new burst, so one turn stays readable. */
export const BURST_MAX_FILES = 20;

/** A photo, video, document or voice note with no text or only a caption, from a person in a chat:
 *  one that may wait a moment for more of the same (a burst). Never a command caption, never a message
 *  made on this machine (an app, a job, a peer, a replay): those go as they are. */
export function burstable(i: Inbound): boolean {
  // A file the adapter could not fetch comes as a note with no file (mediaFailed): it stays in the burst
  // as a caption line, not a cut that splits the burst in three.
  if ((!i.media.length && !i.mediaFailed) || i.mediaNotFetched) return false;
  if (i.surface !== undefined || i.origin !== undefined || i.heldAt !== undefined || i.turnId !== undefined) return false;
  if (i.sender === '' || i.sender === 'profile' || i.sender === 'local') return false;
  return !i.text.trim().startsWith('/');
}

/** The messages of one burst as one message: every file, in order, and every caption, each on its
 *  own line. The first message gives the rest (its time, its quote, its reply); `mentioned` holds when
 *  any of them mentioned the bot. */
export function mergeInbound(items: readonly Inbound[]): Inbound {
  const [first, ...rest] = items;
  if (!rest.length) return first;
  const texts = items.map((m) => m.text.trim()).filter(Boolean);
  const mentions = [...new Set(items.flatMap((m) => m.botMentions ?? []))];
  return {
    ...first,
    text: texts.join('\n'),
    media: items.flatMap((m) => m.media),
    mentioned: items.some((m) => m.mentioned),
    ...(mentions.length ? { botMentions: mentions } : {}),
  };
}

/** Longest a burst is held open for a file still downloading (the adapters give up at 60 s). */
export const BURST_HOLD_MAX_MS = 65_000;

interface Open { sender: string; mentioned: boolean; held?: boolean; cap?: NodeJS.Timeout; items: Inbound[]; files: number; timer?: NodeJS.Timeout; done: Promise<void>; settle: (p: Promise<void>) => void }

/**
 * Back-to-back file-only messages from one sender in one chat, gathered into one: each new one waits
 * `quietMs` more, and the burst goes when the chat is quiet that long, when another message comes to the
 * chat (`cut`, before that message), or when one more file would pass BURST_MAX_FILES. A burst holds one
 * kind only, all mentioning the bot or none, so each message passes the group's mention gate on its own.
 * While the adapter still downloads a file from the burst's sender (`hold`), the quiet wait does not end
 * the burst, for at most BURST_HOLD_MAX_MS: a slow video stays with its photos. `run` takes the merged message; the
 * promise `add` returns settles when that run does.
 */
export class Bursts {
  private open = new Map<string, Open>();
  private holds = new Map<string, number>();

  constructor(private quietMs: () => number, private run: (i: Inbound) => Promise<void>) {}

  add(key: string, i: Inbound): Promise<void> {
    let b = this.open.get(key);
    if (b && (b.sender !== i.sender || b.mentioned !== !!i.mentioned || b.files + i.media.length > BURST_MAX_FILES)) { this.cut(key); b = undefined; }
    if (!b) {
      let settle!: (p: Promise<void>) => void;
      const done = new Promise<void>((r) => { settle = r; });
      this.open.set(key, b = { sender: i.sender, mentioned: !!i.mentioned, items: [], files: 0, done, settle });
    } else clearTimeout(b.timer);
    b.items.push(i);
    b.files += i.media.length;
    this.arm(key, b);
    return b.done;
  }

  private arm(key: string, b: Open): void {
    b.held = false;
    clearTimeout(b.cap);
    b.cap = undefined;
    b.timer = setTimeout(() => {
      if (!this.holds.get(`${key}\0${b.sender}`)) return this.cut(key);
      // A file from this sender is still downloading: the burst waits for it, up to the cap.
      b.held = true;
      b.cap ??= setTimeout(() => this.cut(key), BURST_HOLD_MAX_MS);
    }, this.quietMs());
  }

  /** The adapter starts fetching a file from `sender` in chat `key`: an open burst of that sender waits
   *  for it. The returned function ends the hold (once), after the file's message is handed on. */
  hold(key: string, sender: string): () => void {
    const h = `${key}\0${sender}`;
    this.holds.set(h, (this.holds.get(h) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.holds.get(h) ?? 1) - 1;
      if (n > 0) { this.holds.set(h, n); return; }
      this.holds.delete(h);
      const b = this.open.get(key);
      if (b?.held && b.sender === sender) this.arm(key, b);
    };
  }

  /** The chat's open burst goes now (another message came, or the daemon stops). The merged message
   *  starts at once, in this tick, so it takes its place in the chat's queue before anything after it. */
  cut(key: string): void {
    const b = this.open.get(key);
    if (!b) return;
    this.open.delete(key);
    clearTimeout(b.timer);
    clearTimeout(b.cap);
    // Called here, not in a later tick: its place in the queue is taken before the caller goes on.
    b.settle(this.run(mergeInbound(b.items)));
  }

  /** Every open burst goes now. */
  cutAll(): void {
    for (const k of this.open.keys()) this.cut(k);
  }
}
