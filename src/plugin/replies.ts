/** How long a reply to a message a plugin sent with `trackReplies` still reaches its reply handler. */
export const REPLY_KEEP_MS = 24 * 3600_000;
/** After that, and for an id dropped early, how long after the send a reply is still known for what it is:
 *  it is not passed on as a message, where a "yes" could be read as the answer to something else. */
export const REPLY_GONE_MS = 2 * REPLY_KEEP_MS;
/** Message ids that still reach the handler, for one plugin in one chat; the oldest go first. Each chat has
 *  its own count, so what a plugin sends in one never drops a question of its that waits in another. */
export const REPLY_IDS_MAX = 500;

/** One send with `trackReplies`: its messages share it. */
export interface TrackedSend {
  /** `once`: its ids are forgotten once the handler took a reply to it. */
  readonly once: boolean;
  /** True when all of it is out and the plugin has the ids; false when it failed part way. */
  readonly over: Promise<boolean>;
  /** The handler runs for a reply to it (`once`: a second reply waits for the first one's end). */
  busy?: Promise<unknown>;
  add(id: string): void;
  done(ok: boolean): void;
  forget(): void;
}

interface Kept { at: number; send: TrackedSend; gone?: true }

export interface FoundReply {
  pluginId: string;
  send: TrackedSend;
  /** When the message went out, by this machine's clock (ms). */
  sentAt: number;
  /** False: its id was dropped (age, the count, a send that failed part way), so no handler gets the reply. */
  live: boolean;
}

/**
 * Which plugin sent which message, for `registerReplyHandler`: the platform's message id within one chat
 * key, never the text. In memory only: after a restart a reply to an older message is a message like any other.
 */
export class PluginReplies {
  /** chat key -> plugin -> message id. */
  private readonly chats = new Map<string, Map<string, Map<string, Kept>>>();

  /** Each message is known from the moment it is out: the first part of a long text can be replied to
   *  while the rest still waits for its turn. */
  open(pluginId: string, key: string, once = false): TrackedSend {
    let settle!: (ok: boolean) => void;
    const over = new Promise<boolean>((r) => { settle = r; });
    const mine: string[] = [];
    const ids = this.idsOf(pluginId, key);
    const send: TrackedSend = {
      once, over,
      add: (id) => {
        mine.push(id);
        ids.delete(id);
        ids.set(id, { at: Date.now(), send });
        trim(ids);
      },
      done: (ok) => {
        if (!ok) for (const id of mine) { const k = ids.get(id); if (k) k.gone = true; }
        // Not in this step: the plugin's own code after `await send()` runs first and can note the ids.
        setImmediate(() => settle(ok));
      },
      forget: () => { for (const id of mine) if (ids.get(id)?.send === send) ids.delete(id); },
    };
    return send;
  }

  find(key: string, id: string): FoundReply | undefined {
    for (const [pluginId, ids] of this.chats.get(key) ?? []) {
      const k = ids.get(id), age = k ? Date.now() - k.at : Infinity;
      if (k && age < REPLY_GONE_MS) return { pluginId, send: k.send, sentAt: k.at, live: !k.gone && age < REPLY_KEEP_MS };
    }
    return undefined;
  }

  clear(): void { this.chats.clear(); }

  private idsOf(pluginId: string, key: string): Map<string, Kept> {
    let plugins = this.chats.get(key);
    if (!plugins) this.chats.set(key, plugins = new Map());
    let ids = plugins.get(pluginId);
    if (!ids) plugins.set(pluginId, ids = new Map());
    return ids;
  }
}

/** Past REPLY_IDS_MAX the oldest are gone for the handler; as many again are still known as gone. */
function trim(ids: Map<string, Kept>): void {
  const now = Date.now();
  let extra = ids.size - REPLY_IDS_MAX;
  for (const [id, k] of ids) {
    if (ids.size > 2 * REPLY_IDS_MAX || now - k.at >= REPLY_GONE_MS) ids.delete(id);
    else if (extra > 0) k.gone = true;
    else break;
    extra--;
  }
}
