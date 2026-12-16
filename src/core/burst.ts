import type { Inbound } from './types.js';

/** Most files one burst carries: the next file starts a new burst, so one turn stays readable. */
export const BURST_MAX_FILES = 20;

/** A photo, video, document or voice note with no text or only a caption, from a person in a chat:
 *  one that may wait a moment for more of the same (a burst). Never a command caption, never a message
 *  made on this machine (an app, a job, a peer, a replay): those go as they are. */
export function burstable(i: Inbound): boolean {
  if (!i.media.length || i.mediaNotFetched) return false;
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

interface Open { sender: string; items: Inbound[]; files: number; timer?: NodeJS.Timeout; done: Promise<void>; settle: (p: Promise<void>) => void }

/**
 * Back-to-back file-only messages from one sender in one chat, gathered into one: each new one waits
 * `quietMs` more, and the burst goes when the chat is quiet that long, when another message comes to the
 * chat (`cut`, before that message), or at BURST_MAX_FILES files. `run` takes the merged message; the
 * promise `add` returns settles when that run does.
 */
export class Bursts {
  private open = new Map<string, Open>();

  constructor(private quietMs: () => number, private run: (i: Inbound) => Promise<void>) {}

  add(key: string, i: Inbound): Promise<void> {
    let b = this.open.get(key);
    if (b && (b.sender !== i.sender || b.files + i.media.length > BURST_MAX_FILES)) { this.cut(key); b = undefined; }
    if (!b) {
      let settle!: (p: Promise<void>) => void;
      const done = new Promise<void>((r) => { settle = r; });
      this.open.set(key, b = { sender: i.sender, items: [], files: 0, done, settle });
    } else clearTimeout(b.timer);
    b.items.push(i);
    b.files += i.media.length;
    b.timer = setTimeout(() => this.cut(key), this.quietMs());
    return b.done;
  }

  /** The chat's open burst goes now (another message came, or the daemon stops). The merged message
   *  starts at once, in this tick, so it takes its place in the chat's queue before anything after it. */
  cut(key: string): void {
    const b = this.open.get(key);
    if (!b) return;
    this.open.delete(key);
    clearTimeout(b.timer);
    // Called here, not in a later tick: its place in the queue is taken before the caller goes on.
    b.settle(this.run(mergeInbound(b.items)));
  }

  /** Every open burst goes now. */
  cutAll(): void {
    for (const k of this.open.keys()) this.cut(k);
  }

  has(key: string): boolean {
    return this.open.has(key);
  }
}
