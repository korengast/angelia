/** How long a reply to a message a plugin sent with `trackReplies` still reaches its reply handler. */
export const REPLY_KEEP_MS = 24 * 3600_000;
/** Message ids kept for one plugin; past it its oldest go. Each plugin has its own count, so one that
 *  sends a lot never drops another's. */
export const REPLY_IDS_MAX = 500;

interface Kept {
  at: number;
  /** The send that made the message is over: true when all of it went out and the plugin has the ids. */
  over: Promise<boolean>;
}

/** One tracked send, while its messages go out. */
export interface TrackedSend {
  add(id: string): void;
  /** The send is over. `ok` false: it failed part way, the plugin never gets the ids, so they are forgotten. */
  done(ok: boolean): void;
}

/**
 * Which plugin sent which message, for `registerReplyHandler`: the platform's message id within one chat
 * key, never the text. In memory only: after a restart a reply to an older message is a message like any other.
 */
export class PluginReplies {
  private readonly byPlugin = new Map<string, Map<string, Kept>>();

  /** Each message is known from the moment it is out: the first part of a long text can be replied to
   *  while the rest still waits for its turn. */
  open(pluginId: string, key: string): TrackedSend {
    let settle!: (ok: boolean) => void;
    const over = new Promise<boolean>((r) => { settle = r; });
    const mine: string[] = [];
    let ids = this.byPlugin.get(pluginId);
    if (!ids) this.byPlugin.set(pluginId, ids = new Map());
    const kept = ids;
    return {
      add: (id) => {
        const k = at(key, id), now = Date.now();
        mine.push(k);
        kept.delete(k);
        kept.set(k, { at: now, over });
        for (const [old, v] of kept) { if (kept.size <= REPLY_IDS_MAX && now - v.at < REPLY_KEEP_MS) break; kept.delete(old); }
      },
      done: (ok) => {
        if (!ok) for (const k of mine) kept.delete(k);
        // Not in this step: the plugin's own code after `await send()` runs first and can note the ids.
        setImmediate(() => settle(ok));
      },
    };
  }

  find(key: string, id: string): { pluginId: string; over: Promise<boolean> } | undefined {
    const k = at(key, id);
    for (const [pluginId, ids] of this.byPlugin) {
      const v = ids.get(k);
      if (v && Date.now() - v.at < REPLY_KEEP_MS) return { pluginId, over: v.over };
    }
    return undefined;
  }

  clear(): void { this.byPlugin.clear(); }
}

const at = (key: string, id: string): string => `${key}\n${id}`;
