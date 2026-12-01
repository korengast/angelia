import type { Platform } from '../core/types.js';
import { finalSendError } from '../core/deliver/rate.js';
import { readKept, writeKept } from '../core/session/kept-file.js';

const NAME: Record<Platform, string> = { whatsapp: 'WhatsApp', telegram: 'Telegram' };
/** The first wait before a failed down line or a connect round with answers left is tried again; it
 *  doubles each time, up to RETRY_MAX_MS. */
const RETRY_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;
/** An outage clock read back from disk older than this is stale (a daemon off for a week): dropped. */
const CLOCK_MAX_AGE_MS = 7 * 24 * 3600_000;
const CLOCK_FILE_MAX = 64_000;

/** "4 h 22 min", "12 min", "under a minute". */
export function spanText(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'under a minute';
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
}

export function downLine(p: Platform, ms: number, owed: number): string {
  return `${NAME[p]} has not been connected for ${spanText(ms)}. Answers for its chats are kept (up to 24 h) and sent when it is back.${owed ? ` Kept now: ${owed}.` : ''}`;
}

export function backLine(p: Platform, ms: number, sent: number): string {
  return `${NAME[p]} is back after ${spanText(ms)}. ${sent ? `${sent} kept answer${sent === 1 ? '' : 's'} sent.` : 'No answers were waiting.'}`;
}

export interface PlatformWatchOptions {
  /** The platforms set up, and whether each is connected right now. */
  connected: () => Partial<Record<Platform, boolean>>;
  /** Send the kept answers of the platform a round may try now; how many went (Orchestrator.flushOwedOn).
   *  `up` says whether the platform is still connected, so a round stops when it drops again. */
  flush: (p: Platform, up: () => boolean, fresh: boolean) => Promise<number>;
  /** Kept answers waiting for the platform (Orchestrator.owedCount): the down line says how many. */
  owed: (p: Platform) => number;
  /** Chats whose kept answers a round may try now (Orchestrator.owedDue). Default: owed. */
  due?: (p: Platform) => number;
  /** Kept answers sent on the platform so far (Orchestrator.lateSentCount). */
  sentCount: (p: Platform) => number;
  /** A direct chat with an owner on the platform (Orchestrator.ownerChat). */
  ownerChat: (p: Platform) => string | undefined;
  /** Tell that chat a line; rejects when it did not go out. */
  tell: (key: string, text: string) => Promise<void>;
  /** Not connected this long, the owner is told over another platform. 0: never. */
  alertAfterMs: number;
  /** Where each platform's outage clock is kept, so a restart during an outage keeps it. */
  statePath?: string;
  log?: (line: string) => void;
  now?: () => number;
}

/** One outage of one platform, from the first look that saw it down. */
interface Outage {
  since: number;
  /** The chat the down line reached: only then does a back line go, and there. */
  toldIn?: string;
  /** The down line on its way out. */
  alerting?: Promise<void>;
  /** A failed down line: when it may be tried again, the wait after that, or never (a final refusal). */
  retryAt?: number;
  waitMs?: number;
  gaveUp?: boolean;
  /** "No other platform to tell" was logged for this outage. */
  noneLogged?: boolean;
}

interface State {
  up?: boolean;
  outage?: Outage;
  /** A connect round running: one at a time. */
  flushing?: Promise<void>;
  /** The platform connected anew while a round ran: a fresh round follows it. */
  freshPending?: boolean;
  /** Answers were left after a round while the platform stayed up: the next round waits until then. */
  flushAt?: number;
  flushWaitMs?: number;
}

type Clock = Partial<Record<Platform, { since: number; toldIn?: string }>>;
const isClock = (x: unknown): boolean => !!x && typeof x === 'object' && !Array.isArray(x);

/**
 * Watches each platform's connection (tick, every few seconds, and at once on a WhatsApp open). When a
 * platform comes up (or is up at the first look: a restart), its kept answers go out; while it stays up
 * with answers left (a send that failed with the platform connected), rounds are tried again, the wait
 * doubling. When one stays down for alertAfterMs, the owner is told once, over another platform that
 * is connected, in a direct chat with them; once it is back, and only if that line went out, told how
 * long it was down and how many kept answers went. With no other platform connected nobody is told
 * (logged once); a platform that comes up later during the same outage carries the line then. The
 * outage clock is kept on disk (statePath), so a restart in the middle of an outage keeps counting.
 */
export class PlatformWatch {
  private states = new Map<Platform, State>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly o: PlatformWatchOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    if (o.statePath) {
      const clock = (readKept(o.statePath, CLOCK_FILE_MAX, isClock, this.log, this.now()) ?? {}) as Clock;
      for (const p of ['whatsapp', 'telegram'] as Platform[]) {
        const c = clock[p];
        if (!c || typeof c.since !== 'number' || !Number.isFinite(c.since)) continue;
        const since = Math.min(c.since, this.now());
        if (this.now() - since > CLOCK_MAX_AGE_MS) continue;
        this.states.set(p, { up: false, outage: { since, ...(typeof c.toldIn === 'string' ? { toldIn: c.toldIn } : {}) } });
      }
    }
  }

  /** The outage clocks to disk. A failed write is logged: the clock still runs in memory. */
  private save(): void {
    if (!this.o.statePath) return;
    const clock: Clock = {};
    for (const [p, st] of this.states) if (st.outage) clock[p] = { since: st.outage.since, ...(st.outage.toldIn ? { toldIn: st.outage.toldIn } : {}) };
    try { writeKept(this.o.statePath, clock); } catch (e) { this.log(`platform watch: outage clock not written: ${(e as Error).message}`); }
  }

  /** One look at every platform. Settles when the work it started (rounds, lines) is done. */
  async tick(): Promise<void> {
    const now = this.now();
    const conn = this.o.connected();
    const work: Promise<void>[] = [];
    for (const p of Object.keys(conn) as Platform[]) {
      const st = this.states.get(p) ?? {};
      this.states.set(p, st);
      if (conn[p]) {
        if (st.up !== true) work.push(this.cameUp(p, st, now));
        else if (!st.flushing && (st.flushAt ?? 0) <= now) work.push(this.flush(p, st));
      } else {
        st.up = false;
        if (!st.outage) { st.outage = { since: now }; this.save(); }
        work.push(this.maybeAlert(p, st.outage, now, conn));
      }
    }
    await Promise.all(work);
  }

  private async cameUp(p: Platform, st: State, now: number): Promise<void> {
    const out = st.outage;
    // Kept answers can go out only while the platform is up: the ones sent from here on are this
    // outage's, whatever starts meanwhile (a new outage gets its own object).
    const before = this.o.sentCount(p);
    st.up = true;
    st.outage = undefined;
    st.flushAt = undefined;
    st.flushWaitMs = undefined;
    if (out) {
      this.save();
      this.log(`${p}: connected again after ${spanText(now - out.since)}, ${this.o.owed(p)} kept answer(s) to send`);
    }
    await this.flush(p, st, true);
    if (!out) return;
    // A down line still on its way: its result decides whether a back line goes.
    await out.alerting;
    if (!out.toldIn) return;
    const sent = this.o.sentCount(p) - before;
    await this.o.tell(out.toldIn, backLine(p, now - out.since, sent)).then(
      () => this.log(`${p}: owner told it is back key=${out.toldIn} sent=${sent}`),
      (e) => this.log(`${p}: back line failed key=${out.toldIn} ${(e as Error).message}`));
  }

  /** A round of kept answers (`fresh`: the platform just connected). Answers a round may still try left
   *  after it, with the platform up: the next round waits, the wait doubling up to RETRY_MAX_MS; a round
   *  that leaves none resets it. */
  private flush(p: Platform, st: State, fresh = false): Promise<void> {
    // A reconnect while a round runs (its sends may sit in a retry ladder for minutes): that round may
    // have skipped refused or waiting chats, so one fresh round more runs right after it.
    if (st.flushing) { if (fresh) st.freshPending = true; return st.flushing; }
    const due = this.o.due ?? this.o.owed;
    // A new connection tries every chat again, so it goes on owed, not on what the last round left due.
    if (!(fresh ? this.o.owed : due)(p)) return Promise.resolve();
    const up = () => !!this.o.connected()[p];
    st.flushing = (async () => {
      for (let f = fresh; ; f = true) {
        try { const n = await this.o.flush(p, up, f); if (n) this.log(`${p}: sent ${n} kept answer(s)`); }
        catch (e) { this.log(`${p}: kept answers failed ${(e as Error).message}`); }
        if (!st.freshPending || !st.up || !this.o.owed(p)) return;
        st.freshPending = false;
      }
    })()
      .finally(() => {
        st.flushing = undefined;
        st.freshPending = false;
        // On what a round may still try, not on all that is kept: a chat refused for good waits for
        // its next message, and must not keep the rounds of the others backing off for a day.
        if (due(p) && st.up) {
          st.flushWaitMs = Math.min(Math.max((st.flushWaitMs ?? 0) * 2, RETRY_MS), RETRY_MAX_MS);
          st.flushAt = this.now() + st.flushWaitMs;
        } else { st.flushAt = undefined; st.flushWaitMs = undefined; }
      });
    return st.flushing;
  }

  private async maybeAlert(p: Platform, out: Outage, now: number, conn: Partial<Record<Platform, boolean>>): Promise<void> {
    if (!this.o.alertAfterMs || out.toldIn || out.alerting || out.gaveUp || now - out.since < this.o.alertAfterMs || (out.retryAt ?? 0) > now) return;
    const via = (Object.keys(conn) as Platform[]).filter((q) => q !== p && conn[q]).map((q) => this.o.ownerChat(q)).find((k) => k);
    if (!via) {
      if (!out.noneLogged) this.log(`${p}: not connected for ${spanText(now - out.since)}; no other connected platform has a direct chat with an owner to tell`);
      out.noneLogged = true;
      return;
    }
    out.alerting = (async () => {
      try {
        await this.o.tell(via, downLine(p, now - out.since, this.o.owed(p)));
        out.toldIn = via;
        // The outage may be over by now (cameUp took it): its clock is gone from the file then.
        if (this.states.get(p)?.outage === out) this.save();
        this.log(`${p}: owner told it is down key=${via}`);
      } catch (e) {
        if (finalSendError(e)) { out.gaveUp = true; this.log(`${p}: down line refused key=${via} ${(e as Error).message}; not tried again this outage`); return; }
        out.waitMs = Math.min(Math.max((out.waitMs ?? 0) * 2, RETRY_MS), RETRY_MAX_MS);
        out.retryAt = this.now() + out.waitMs;
        this.log(`${p}: down line failed key=${via} ${(e as Error).message}; again in ${spanText(out.waitMs)}`);
      } finally { out.alerting = undefined; }
    })();
    await out.alerting;
  }
}
