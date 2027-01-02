import { cleanText, isGroupChat, parseSessionKey } from './types.js';
import type { Sender } from './orchestrator.js';

/** What the platform says of a group (ADR 0030). `name`: its subject, as it is written there; its members may change it, so it
 *  is free text and no proof of anything. `link`: its present invite link, which lets ANYONE WHO HAS IT JOIN; null when there
 *  is none to be had (the bot is no admin there, a private chat, Telegram). A field that is absent is not known now. */
export interface ChatInfo { name?: string; link?: string | null }

/** A name is asked again after an hour, a link after ten minutes, and what failed after five. */
export const NAME_MS = 3600_000, LINK_MS = 10 * 60_000, FAILED_MS = 5 * 60_000;
/** Between two questions to the platform, and after it said that there were too many. */
export const GAP_MS = 1500, LIMITED_MS = 15 * 60_000;
/** Who waits for an answer is told this long after the question went out that there is none; the time in the queue before it does not count. The question itself may still be out (Baileys gives up after a
 *  minute), and the next one waits for its end, but no longer than this more. */
export const ANSWER_MS = 20_000, LATE_MS = 60_000;

/** WhatsApp's own "too many questions", in the forms Baileys gives it. */
export function isRateLimit(e: unknown): boolean {
  const err = e as { message?: unknown; output?: { statusCode?: unknown }; data?: unknown } | undefined;
  return err?.output?.statusCode === 429 || err?.data === 429 || /rate-overlimit|rate limit/i.test(String(err?.message ?? e));
}

type Field = 'name' | 'link';
interface Known { value?: string | null; until: number; asking?: Promise<void> }
interface Waiting { id: string; first: boolean; run: (told: () => void) => Promise<void>; told: () => void }

/**
 * The names and links of groups, for plugins that show them (DaemonRuntime.chatInfo). Nothing is asked until somebody wants
 * it, then one question at a time with a pause between them, so that a list of chats never uses up what WhatsApp lets the chats
 * themselves ask. What was read is kept in memory for a while. It never throws, and a link is never in a log line.
 */
export class ChatInfos {
  private known = new Map<string, Known>();
  private waiting: Waiting[] = [];
  private busy = false;
  private askedAt = -Infinity;
  private stopped = false;
  private quietUntil = -Infinity;
  constructor(private readonly senderOf: (platform: string) => Sender | undefined, private readonly log: (line: string) => void, private readonly now: () => number = Date.now, private readonly gapMs = GAP_MS, private readonly answerMs = ANSWER_MS, private readonly lateMs = LATE_MS) {}

  /** `link`: the link too. The caller has checked that the chat is in the table; `still` says if it is when its turn to be asked comes. */
  async get(key: string, o: { link?: boolean; still?: () => boolean } = {}): Promise<ChatInfo> {
    const { platform, chat } = parseSessionKey(key);
    if (!isGroupChat(platform, chat)) return o.link ? { link: null } : {};
    const [name, link] = await Promise.all([this.field('name', platform, chat, o), o.link ? this.field('link', platform, chat, o) : undefined]);
    return { ...(typeof name === 'string' ? { name } : {}), ...(link !== undefined ? { link } : {}) };
  }

  private async field(what: Field, platform: string, chat: string, { link: first = false, still = () => true }: { link?: boolean; still?: () => boolean }): Promise<string | null | undefined> {
    const id = `${what} ${platform}:${chat}`, k: Known = this.known.get(id) ?? { until: -Infinity }, sender = this.senderOf(platform);
    const ask = what === 'name' ? sender?.chatName?.bind(sender) : sender?.presentInvite?.bind(sender);
    if (!ask) return what === 'link' && sender ? null : undefined;
    if (this.now() >= k.until && !k.asking && !this.stopped && this.now() >= this.quietUntil && sender?.connected !== false) {
      this.known.set(id, k);
      k.asking = this.queued(id, first, async (told) => {
        // It may have waited behind one that was refused for asking too much, and the table may have let the chat go.
        if (this.now() < this.quietUntil || !still()) return;
        let asked: Promise<string | null | undefined> | undefined;
        try {
          asked = ask(chat);
          const got = await this.within(this.answerMs, asked);
          // No name now (the connection is being made anew, say) is not another name.
          if (got !== undefined || what === 'link') k.value = typeof got === 'string' ? (what === 'name' ? cleanText(got).replace(/\s+/g, ' ').trim() || undefined : got) : got;
          k.until = this.now() + (got === undefined || k.value === undefined ? FAILED_MS : what === 'name' ? NAME_MS : LINK_MS);
        } catch (e) {
          if (isRateLimit(e)) this.quietUntil = this.now() + LIMITED_MS;
          k.until = this.now() + FAILED_MS;
          // The last name still says which group it is. A link may have been reset since.
          if (what === 'link') k.value = undefined;
          this.log(`chat info: ${what} not read key=${platform}:${chat.slice(0, 8)}…: ${isRateLimit(e) ? `too many questions, none for ${LIMITED_MS / 60_000} min` : String((e as Error)?.message ?? e).replace(/https?:\S+/g, '[link]').slice(0, 120)}`);
        }
        told();
        await this.within(this.lateMs, asked).catch(() => {});
      }).finally(() => { k.asking = undefined; });
    } else if (first && k.asking) this.hurry(id);
    await k.asking;
    return what === 'link' && this.now() >= k.until ? undefined : k.value;
  }

  /** `first`: somebody waits for a link, so it goes before the names that only fill a list, and so does the name of its chat. */
  private queued(id: string, first: boolean, run: Waiting['run']): Promise<void> {
    return new Promise((told) => { this.put({ id, first, run, told }); void this.next(); });
  }
  private put(one: Waiting): void {
    const at = one.first ? this.waiting.findIndex((w) => !w.first) : -1;
    if (at < 0) this.waiting.push(one); else this.waiting.splice(at, 0, one);
  }
  /** It waits among the names, and now somebody waits for it. */
  private hurry(id: string): void {
    const at = this.waiting.findIndex((w) => w.id === id && !w.first);
    if (at >= 0) this.put({ ...this.waiting.splice(at, 1)[0]!, first: true });
  }
  private async next(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    while (this.waiting.length) {
      const wait = this.askedAt + this.gapMs - performance.now();
      if (wait > 0 && this.now() >= this.quietUntil) await new Promise<void>((r) => setTimeout(r, wait).unref());
      const one = this.waiting.shift();
      await one?.run(one.told).finally(one.told);
      this.askedAt = performance.now();
    }
    this.busy = false;
  }
  private within<T>(ms: number, p: Promise<T> | undefined): Promise<T | undefined> {
    let t: NodeJS.Timeout | undefined;
    return Promise.race([p, new Promise<never>((_, no) => { t = setTimeout(() => no(new Error('no answer in time')), ms); t.unref(); })]).finally(() => clearTimeout(t));
  }
  /** Nothing more is asked; who waits gets what is known. */
  stop(): void { this.stopped = true; this.quietUntil = Infinity; }
}
