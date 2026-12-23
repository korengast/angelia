/** How long a reply to a message a plugin sent with `trackReplies` still reaches its reply handler. */
export const REPLY_KEEP_MS = 24 * 3600_000;
/** After that, and for an id dropped early, how long after the send a reply is still known for what it is:
 *  it is not passed on as a message, where a "yes" could be read as the answer to something else. */
export const REPLY_GONE_MS = 2 * REPLY_KEEP_MS;
/** Message ids that still reach the handler, for one plugin in one chat; the oldest go first. Each chat has
 *  its own count, so what a plugin sends in one never drops a question of its that waits in another. */
export const REPLY_IDS_MAX = 500;
/** All ids of one plugin, the gone ones too: past it the oldest are forgotten at once. More than two
 *  platforms send in REPLY_GONE_MS at the default outgoing limit (10 a minute each: 57,600). */
export const REPLY_IDS_ALL_MAX = 60_000;

/** One send with `trackReplies`: its messages share it. */
export interface TrackedSend {
  /** True when all of it is out and the plugin has the ids; false when it failed part way. */
  readonly over: Promise<boolean>;
  add(id: string): void;
  done(ok: boolean): void;
}

interface Kept { key: string; at: number; send: TrackedSend; gone?: true }

export interface FoundReply {
  pluginId: string;
  send: TrackedSend;
  /** When the message went out, by this machine's clock (ms). */
  sentAt: number;
  /** False: its id was dropped (age, the count, a send that failed part way), so no handler gets the reply. */
  live: boolean;
}

/** One plugin's ids, oldest first. */
class Ids {
  readonly all = new Map<string, Kept>();
  /** chat key -> those that count against REPLY_IDS_MAX, oldest first. */
  readonly live = new Map<string, Set<Kept>>();

  constructor(private readonly max: number) {}

  add(key: string, id: string, send: TrackedSend): Kept {
    this.forget(at(key, id));
    const k: Kept = { key, at: Date.now(), send };
    this.all.set(at(key, id), k);
    let live = this.live.get(key);
    if (!live) this.live.set(key, live = new Set());
    live.add(k);
    if (live.size > REPLY_IDS_MAX) this.drop(live.values().next().value!);
    return k;
  }

  /** No handler gets a reply to it any more; it is still known. */
  drop(k: Kept): void {
    k.gone = true;
    const live = this.live.get(k.key);
    live?.delete(k);
    if (live && !live.size) this.live.delete(k.key);
  }

  sweep(): void {
    const now = Date.now();
    for (const [name, k] of this.all) {
      if (this.all.size <= this.max && now - k.at < REPLY_GONE_MS) break;
      this.forget(name);
    }
  }

  private forget(name: string): void {
    const k = this.all.get(name);
    if (k) { this.drop(k); this.all.delete(name); }
  }
}

/**
 * Which plugin sent which message, for `registerReplyHandler`: the platform's message id within one chat
 * key, never the text. In memory only: after a restart a reply to an older message is a message like any other.
 */
export class PluginReplies {
  private readonly plugins = new Map<string, Ids>();

  constructor(private readonly max = REPLY_IDS_ALL_MAX) {}

  /** Each message is known from the moment it is out: the first part of a long text can be replied to
   *  while the rest still waits for its turn. */
  open(pluginId: string, key: string): TrackedSend {
    let settle!: (ok: boolean) => void;
    const over = new Promise<boolean>((r) => { settle = r; });
    const mine: { ids: Ids; k: Kept }[] = [];
    const send: TrackedSend = {
      over,
      add: (id) => {
        let ids = this.plugins.get(pluginId);
        if (!ids) this.plugins.set(pluginId, ids = new Ids(this.max));
        mine.push({ ids, k: ids.add(key, id, send) });
        this.sweep();
      },
      done: (ok) => {
        if (!ok) for (const { ids, k } of mine) ids.drop(k);
        // Not in this step: the plugin's own code after `await send()` runs first and can note the ids.
        setImmediate(() => settle(ok));
      },
    };
    return send;
  }

  find(key: string, id: string): FoundReply | undefined {
    this.sweep();
    for (const [pluginId, ids] of this.plugins) {
      const k = ids.all.get(at(key, id));
      if (k) return { pluginId, send: k.send, sentAt: k.at, live: !k.gone && Date.now() - k.at < REPLY_KEEP_MS };
    }
    return undefined;
  }

  clear(): void { this.plugins.clear(); }

  /** What is kept now: ids and chats, over every plugin (tests). */
  size(): { ids: number; chats: number; plugins: number } {
    const all = [...this.plugins.values()];
    return { ids: all.reduce((n, x) => n + x.all.size, 0), chats: all.reduce((n, x) => n + x.live.size, 0), plugins: all.length };
  }

  private sweep(): void {
    for (const [pluginId, ids] of this.plugins) {
      ids.sweep();
      if (!ids.all.size) this.plugins.delete(pluginId);
    }
  }
}

const at = (key: string, id: string): string => `${key}\n${id}`;
