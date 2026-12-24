import { rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import type { Config, Profile } from '../../instance/config/schema.js';
import type { Inbound } from '../types.js';
import { parseSessionKey, sessionKey } from '../types.js';
import { chunk, LIMITS } from './chunk.js';
import { extractMediaTags, resolveMedia, snapshotMedia, stagingDir, MediaError, type MediaRequest } from './media.js';
import { finalSendError, RateLimiter } from './rate.js';
import { OwedStore } from '../session/owed.js';
import { KEPT_DIR } from '../session/kept-file.js';
import { agentDenyRules } from '../../capabilities/compile.js';
import type { ChatEventBody } from '../events.js';
import type { SendOptions, Sender, Sent } from '../orchestrator.js';
import type { ResolvedRoute } from '../../plugin/types.js';
import { lineStatus, type DeliveryStatus } from '../session/notes.js';

/** More chunks than this and an answer goes as its start plus a file. */
const LONG_ANSWER_PARTS = 4;
/** The waits between attempts at a failed send: about two minutes in all, enough for a reconnect. */
const SEND_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
/** The wait before a connect round tries again a chat whose kept answers failed; it doubles with
 *  each failed round, up to OWED_RETRY_MAX_MS. */
const OWED_RETRY_MS = 60_000;
const OWED_RETRY_MAX_MS = 30 * 60_000;

/** The chat's own agent sent it (`angelia send`, `send-media`): kept for export as `agent send`, with
 *  the platform's ids and how far it got, and never told back to the agent. */
/** `statuses`: each message id's status; `lost`: a part never went out (no id), so the line failed. */
export interface OwnSend { own: true; statuses: Record<string, DeliveryStatus>; lost?: boolean }

/** How far a confirmed send got: the adapter's word, else a platform whose send call answers only once
 *  its server took the message (Telegram) counts as acked. */
export const sentStatus = (s: Sent | void): DeliveryStatus => s?.status ?? (s?.id ? 'acked' : 'sent');

/** What outbound delivery needs of the orchestrator. */
export interface OutboundHost {
  cfg: Config;
  senders: Partial<Record<string, Sender>>;
  stateDir: string;
  now: () => number;
  opts: {
    stateDir?: string;
    sendRetryMs?: number[];
    owedGapMs?: number;
    chunkGapMs?: [number, number];
  };
  routeOf(i: Inbound): ResolvedRoute | undefined;
  profileName(key: string): string | undefined;
  profileFor(key: string): Profile | undefined;
  chatOf(key: string): Inbound;
  emit(key: string, body: ChatEventBody): void;
  keepSent(key: string, text: string, fromKey?: string, source?: string | null, o?: OwnSend, ownLine?: boolean): void;
  /** Something other than a notify line of its own goes to this chat (notify: a bare word may be meant for it). */
  spoke?(key: string): void;
  log(line: string): void;
}

/** Outbound text, media, chunking, rate limiting, send retries, and kept (owed) answers. */
export class Outbound {
  /** One outbound bucket per platform: a busy Telegram chat must not slow WhatsApp down. */
  private readonly rates = new Map<string, RateLimiter>();
  /** Answers a chat could not be sent, kept on disk: they go out with the next thing the chat is told,
   *  or when its platform is connected again (flushOwedOn). session/owed.ts has the caps. */
  private readonly owed: OwedStore;
  /** Chats whose kept answers are being sent right now: one sender at a time, so none goes twice. */
  private readonly flushing = new Set<string>();
  /** Per chat, after its kept answers failed in a connect round: how many rounds failed in a row, when
   *  the next round may try it, and whether the platform refused it for good (flushOwedOn). */
  private readonly owedRetry = new Map<string, { n: number; at: number; final: boolean }>();
  /** Kept answers sent, per platform, since the daemon started (the "back" line counts from it). */
  private readonly lateSent = new Map<string, number>();

  constructor(private readonly h: OutboundHost) {
    this.owed = new OwedStore(join(h.stateDir, KEPT_DIR, 'answers.json'), {
      log: (line) => h.log(line),
      now: h.now,
      routed: (key) => !!h.profileFor(key),
    });
  }

  rateFor(p: string): RateLimiter {
    let r = this.rates.get(p);
    if (!r) this.rates.set(p, r = new RateLimiter(this.h.cfg.defaults.max_out_per_min, this.h.opts.chunkGapMs));
    return r;
  }

  /** Send a file to a routed chat (`angelia send-media`, or a `MEDIA:` line in the agent's text). */
  /** `own`: the chat's own agent sent it: the server's ack is waited for, and it is kept as `agent send`. */
  async sendMediaTo(key: string, req: MediaRequest, byOwner = false, source: string | null = null, own = false): Promise<Sent> {
    const { platform: p, chat, thread } = parseSessionKey(key);
    const sender = this.h.senders[p];
    if (!sender?.sendMedia) throw new MediaError(`${p}: this adapter cannot send files`);
    let deny: string[] | undefined;
    if (!byOwner) {
      const name = this.h.profileName(key);
      if (!name) throw new MediaError('not a routed chat');
      deny = agentDenyRules(this.h.cfg, name, this.h.opts.stateDir ?? join(homedir(), '.angelia'));
    }
    const m = resolveMedia(req, p, { stateDir: this.h.opts.stateDir, deny, privatePaths: this.h.cfg.defaults.private_paths });
    const snap = snapshotMedia(m, this.h.stateDir);
    const line = `[file: ${basename(req.path)}]${req.caption ? ` ${req.caption}` : ''}`;
    this.h.spoke?.(key);
    let sent: Sent | void;
    try {
      await this.rateFor(p).acquire(true);
      sent = await sender.sendMedia(chat, snap.media, thread, own ? { confirm: true } : {});
    } catch (e) {
      if (own) this.h.keepSent(key, line, undefined, null, { own: true, statuses: refused(e), lost: !sentIds(e).length });
      throw e;
    } finally { snap.cleanup(); }
    // No id: not tracked, the same as a text line from a platform that names no message (L-new-2).
    const status = own && sent?.id ? sentStatus(sent) : undefined;
    this.h.log(`media key=${key} kind=${m.kind} bytes=${m.bytes}${own ? ` id=${sent?.id ?? '-'} status=${status}` : ''}`);
    this.h.keepSent(key, line, undefined, source, own ? { own: true, statuses: sent?.id ? { [sent.id]: status! } : {} } : undefined);
    // Ids and status are the chat's own agent's alone (routes.ts): an owner's or a job's file says only ok.
    return own ? { ...sent, ...(status ? { status } : {}) } : {};
  }

  /** `held`: the caller already took the first chunk's slot (a progress batch). `mentions`: the agent's
   *  own words, which may tag group members (SendOptions); every other line goes as written. */
  async reply(i: Inbound, text: string, held = false, mentions = false, plain = false): Promise<void> {
    await this.post(i, text, held, mentions, undefined, plain);
  }

  /** The chat's own agent's `angelia send`: each part waits for the server's ack (SendOptions.confirm),
   *  and the line is kept as `agent send` with its ids and status, a failed one too. */
  async postOwn(i: Inbound, text: string): Promise<Sent[]> {
    const key = sessionKey(i);
    let made: Sent[];
    try { made = await this.post(i, text, false, true, undefined, false, true); }
    catch (e) {
      // The parts that went out keep their own status; the refused one is failed; a part that never
      // got an id makes the line lost (failed whatever later receipts say of the others).
      const before = (e as { sentMade?: Sent[] }).sentMade ?? [];
      this.h.keepSent(key, text, undefined, null, { own: true, statuses: { ...byId(before), ...refused(e) }, lost: !sentIds(e).length });
      throw e;
    }
    const statuses = byId(made);
    // A platform that names no message at all is not tracked: no status in the record or the API, as
    // for a file with no id (L-new-2). Some parts named and one not: that one can get no receipt, so
    // the record says failed and the API not confirmed.
    const lost = made.some((s) => !s.id) && made.some((s) => s.id);
    if (lost) made = made.map((s) => (s.id ? s : { ...s, status: 'sent' as const }));
    this.h.log(`agent send key=${key} parts=${made.length} ids=${made.map((s) => s.id ?? '-').join(',')} status=${lineStatus(statuses, lost)}`);
    this.h.keepSent(key, text, undefined, null, { own: true, statuses, lost });
    return made;
  }

  /** A line of Angelia's own that ends or replaces a turn's answer: said to the chat and recorded as `angelia`. */
  async told(i: Inbound, text: string, notice = false, onSent?: (s: Sent) => void, ownLine = false): Promise<void> {
    await this.post(i, text, false, false, undefined, false, false, false, notice, undefined, onSent);
    this.h.keepSent(sessionKey(i), text, undefined, 'angelia', undefined, ownLine);
  }

  /** `reply`, giving back what each part's send said of its message (nothing for a line that went to
   *  no platform). `ask`: the line is that permission request's (SendOptions). `asWritten`: the adapter
   *  rewrites nothing (a notify preview, sent the way its text will be). `notice`: a line of notify's own,
   *  which its caller marks; every other line, held progress included, is told to the host (spoke).
   *  `onSent`: each message, the file of a long text too, as soon as it is out;
   *  `last` with the one that ends the text, before the chat's kept answers go. */
  async post(i: Inbound, text: string, held = false, mentions = false, ask?: string, plain = false, confirm = false, asWritten = false, notice = false, askLabels?: { yes: string; no: string }, onSent?: (s: Sent, last: boolean) => void): Promise<Sent[]> {
    const made: Sent[] = [];
    if (!notice) this.h.spoke?.(sessionKey(i));
    // `held` is a batch of progress lines, which a client already saw as they came.
    if (!held) this.h.emit(sessionKey(i), { type: 'out', text });
    if (i.surface === 'app') return made;
    const sender = this.h.senders[i.platform];
    if (!sender) throw new Error(`${i.platform} is not set up in the routing table`);
    const all = chunk(text, (LIMITS as Record<string, number>)[i.platform] ?? 4000);
    let parts = all;
    // A very long answer as a hundred messages would hold the platform's bucket for minutes, every
    // other chat behind it: the start goes as text, the whole of it as a file.
    const whole = all.length > LONG_ANSWER_PARTS && sender.sendMedia && !plain ? text : undefined;
    if (whole) parts = [...all.slice(0, LONG_ANSWER_PARTS - 1), `… ${all.length - LONG_ANSWER_PARTS + 1} more messages' worth: the whole answer is in the attached file.`];
    const failed = (e: unknown, sentParts: number): unknown => {
      const err = e as { unsent?: string; sentParts?: number; sentMade?: Sent[] };
      err.sentMade = [...made];
      err.unsent = sentParts ? all.slice(whole ? Math.min(sentParts, LONG_ANSWER_PARTS - 1) : sentParts).join('\n\n') : text;
      err.sentParts = sentParts;
      return e;
    };
    const send = <T>(f: () => Promise<T>) => (held ? f() : this.retrySend(f));
    const unacked = () => made.some((s) => s.status === 'sent');
    for (let n = 0; n < parts.length; n++) {
      if (!(held && n === 0)) await this.rateFor(i.platform).acquire(n === 0);
      // After a part with no ack the rest go unconfirmed: each would wait the same 20 s or more, and a
      // long answer would outlast the agent's shell call (L-new-5). The line is not confirmed anyway.
      const o: SendOptions = { ...(ask !== undefined && n === parts.length - 1 ? { mentions, ask, ...(askLabels ? { askLabels } : {}) } : { mentions }), ...(confirm && !unacked() ? { confirm } : {}), ...(asWritten ? { asWritten } : {}) };
      try { const s = (await send(() => sender.send(i.chat, parts[n], i.thread, o))) ?? {}; made.push(s); onSent?.(s, !whole && n === parts.length - 1); }
      catch (e) { throw failed(e, n); }
    }
    if (whole) {
      // In the state folder's staging folder, never the temp folder: the adapter reads the file by path
      // after the rate-limit wait, and a sandbox that writes the temp folder could swap it (review).
      const dir = stagingDir(this.h.stateDir, 'answer-');
      const path = join(dir, 'answer.md');
      try {
        writeFileSync(path, sender.hidePhones?.(i.chat, whole) ?? whole, { mode: 0o600 });
        await this.rateFor(i.platform).acquire(true);
        const file = await this.retrySend(() => sender.sendMedia!(i.chat, { path, kind: 'document', mime: 'text/markdown', bytes: statSync(path).size, fileName: 'answer.md' }, i.thread, confirm && !unacked() ? { confirm } : {}));
        // A confirmed line counts its file too; for every other caller the parts stay the text's alone.
        if (confirm) made.push(file ?? {});
        onSent?.(file ?? {}, true);
      } catch (e) { throw failed(e, parts.length); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    }
    this.owedRetry.delete(sessionKey(i));
    if (!held) await this.flushOwed(i);
    return made;
  }

  /** The answers kept for this chat, oldest first, each under "An answer that could not be delivered earlier". */
  async flushOwed(i: Inbound): Promise<{ sent: number; ok: boolean; final?: boolean }> {
    const key = sessionKey(i);
    if (!this.owed.count(key)) { this.owedRetry.delete(key); return { sent: 0, ok: true }; }
    if (this.flushing.has(key)) return { sent: 0, ok: true };
    this.flushing.add(key);
    let sent = 0;
    try {
      const route = this.h.routeOf(i);
      for (let item = this.owed.first(key); item; item = this.owed.first(key)) {
        const late = `An answer that could not be delivered earlier:\n\n${item.text}`;
        try { await (route ? this.replyFromAgent(i, late, this.h.cfg.profiles[route.profile], false, true) : this.reply(i, late, false, false, true)); }
        catch (e) {
          const { unsent, sentParts } = e as { unsent?: string; sentParts?: number };
          if (unsent && sentParts) this.owed.update(item.id, unsent);
          this.h.log(`late answer failed key=${key} ${(e as Error).message}`);
          return { sent, ok: false, final: finalSendError(e) };
        }
        this.owed.remove(item.id);
        sent++;
        this.lateSent.set(i.platform, (this.lateSent.get(i.platform) ?? 0) + 1);
        this.h.log(`late answer delivered key=${key} chars=${item.text.length}`);
      }
      this.owedRetry.delete(key);
      return { sent, ok: true };
    } finally { this.flushing.delete(key); }
  }

  /** The platform is connected: every chat of it with answers kept gets them now. */
  async flushOwedOn(p: string, o: { up?: () => boolean; gapMs?: number; fresh?: boolean } = {}): Promise<number> {
    const gapMs = o.gapMs ?? this.h.opts.owedGapMs ?? 1_000;
    if (o.fresh) for (const k of this.owedRetry.keys()) if (parseSessionKey(k).platform === p) this.owedRetry.delete(k);
    for (const k of this.owedRetry.keys()) if (!this.owed.count(k)) this.owedRetry.delete(k);
    let n = 0, first = true;
    for (const key of this.owed.keys()) {
      if (parseSessionKey(key).platform !== p) continue;
      const wait = this.owedRetry.get(key);
      if (wait && (wait.final || wait.at > this.h.now())) continue;
      if (o.up && !o.up()) break;
      if (!first && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
      first = false;
      const r = await this.flushOwed(this.h.chatOf(key));
      n += r.sent;
      if (!r.ok) {
        const k = (r.sent ? 0 : wait?.n ?? 0) + 1;
        this.owedRetry.set(key, { n: k, at: this.h.now() + Math.min(OWED_RETRY_MS * 2 ** (k - 1), OWED_RETRY_MAX_MS), final: !!r.final });
        if (r.final) this.h.log(`late answers held key=${key}: the platform refused the chat; tried again with its next message or the platform's next connect`);
      }
    }
    return n;
  }

  /** Answers a connect round may try now (flushOwedOn), for one platform's chats. */
  owedDue(p: string): number {
    const now = this.h.now();
    return this.owed.keys().filter((k) => parseSessionKey(k).platform === p).filter((k) => { const w = this.owedRetry.get(k); return !w || (!w.final && w.at <= now); }).length;
  }

  /** Keep an answer the chat could not be sent. */
  keepOwed(key: string, text: string): void {
    if (!this.owed.count(key)) this.owedRetry.delete(key);
    this.owed.add(key, text);
  }

  /** Answers kept, for one platform's chats or in all. */
  owedCount(p?: string): number {
    return p ? this.owed.keys().filter((k) => parseSessionKey(k).platform === p).reduce((n, k) => n + this.owed.count(k), 0) : this.owed.count();
  }

  /** Kept answers sent on a platform since the daemon started. */
  lateSentCount(p: string): number { return this.lateSent.get(p) ?? 0; }

  /** One send, tried again when the platform is down for a moment. */
  private async retrySend<T>(send: () => Promise<T>): Promise<T> {
    const waits = this.h.opts.sendRetryMs ?? SEND_RETRY_MS;
    for (let n = 0; ; n++) {
      try { return await send(); }
      catch (e) {
        const err = e as { parameters?: { retry_after?: number } };
        if (finalSendError(e) || n >= waits.length) throw e;
        const wait = err.parameters?.retry_after ? Math.min(err.parameters.retry_after * 1000, 300_000) : waits[n];
        this.h.log(`send failed, again in ${Math.round(wait / 1000)} s: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  /** The agent's own words, with optional `MEDIA:<path>` extraction. */
  async replyFromAgent(i: Inbound, text: string, profile: Profile, held = false, plain = false): Promise<void> {
    const mentions = !held;
    if (!profile.media_tags || i.surface === 'app') return this.reply(i, text, held, mentions, plain);
    const { text: rest, media } = extractMediaTags(text);
    if (rest) {
      try { await this.reply(i, rest, held, mentions, plain); }
      catch (e) {
        if (media.length && e && typeof e === 'object') {
          const err = e as { unsent?: string; sentParts?: number };
          if (!err.sentParts) err.unsent = text;
          else if (err.unsent) err.unsent = `${err.unsent}\n${media.map((m) => `MEDIA:${m.path}`).join('\n')}`;
        }
        throw e;
      }
    }
    for (const req of media) {
      try { await this.sendMediaTo(sessionKey(i), req); }
      catch (e) {
        this.h.log(`media failed key=${sessionKey(i)} ${(e as Error).message}`);
        await this.reply(i, e instanceof MediaError ? `Could not attach that file: ${e.message}` : 'Could not attach that file.')
          .catch((err) => this.h.log(`media failure line not sent key=${sessionKey(i)} ${(err as Error).message}`));
      }
    }
  }
}

/** The message id a refused send names (`sentId`, acks.ts), if any. */
const sentIds = (e: unknown): string[] => { const id = (e as { sentId?: unknown } | undefined)?.sentId; return typeof id === 'string' ? [id] : []; };

/** The refused message of a failed send, as failed. */
const refused = (e: unknown): Record<string, DeliveryStatus> => Object.fromEntries(sentIds(e).map((id) => [id, 'failed' as const]));
/** Each part's id with its status (sentStatus). */
const byId = (made: Sent[]): Record<string, DeliveryStatus> => Object.fromEntries(made.flatMap((s) => (s.id ? [[s.id, sentStatus(s)]] : [])));
