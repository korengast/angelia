import type { Platform } from '../core/types.js';

const NAME: Record<Platform, string> = { whatsapp: 'WhatsApp', telegram: 'Telegram' };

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
  /** Send every kept answer of the platform; how many went (Orchestrator.flushOwedOn). */
  flush: (p: Platform) => Promise<number>;
  /** Kept answers waiting for the platform (Orchestrator.owedCount). */
  owed: (p: Platform) => number;
  /** Kept answers sent on the platform so far (Orchestrator.lateSentCount): the back line counts the
   *  ones of the outage, whichever path sent them. */
  sentCount: (p: Platform) => number;
  /** A direct chat with an owner on the platform (Orchestrator.ownerChat). */
  ownerChat: (p: Platform) => string | undefined;
  /** Tell that chat a line; rejects when it did not go out. */
  tell: (key: string, text: string) => Promise<void>;
  /** Not connected this long, the owner is told over another platform. 0: never. */
  alertAfterMs: number;
  log?: (line: string) => void;
  now?: () => number;
}

interface State {
  up?: boolean;
  /** When this outage began (the first look that saw it down). */
  downSince?: number;
  /** The chat the owner was told this outage in: the back line goes there too. */
  toldIn?: string;
  /** The kept answers sent before this outage (sentCount at its start). */
  sentBefore: number;
  /** "No other platform to tell" was logged for this outage. */
  noneLogged?: boolean;
  /** A flush running: one at a time. */
  flushing?: Promise<void>;
}

/**
 * Watches each platform's connection (tick, every few seconds, and at once on a WhatsApp open). When a
 * platform comes up (or is up at the first look: a restart), its kept answers go out. When one stays
 * down for alertAfterMs, the owner is told once, over another platform that is connected, in a direct
 * chat with them; and once it is back, told how long it was down and how many kept answers went. With
 * no other platform connected nobody is told (logged once); a platform that comes up later during the
 * same outage carries the line then.
 */
export class PlatformWatch {
  private states = new Map<Platform, State>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly o: PlatformWatchOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
  }

  /** One look at every platform. Settles when the work it started (flushes, lines) is done. */
  async tick(): Promise<void> {
    const now = this.now();
    const conn = this.o.connected();
    const work: Promise<void>[] = [];
    for (const p of Object.keys(conn) as Platform[]) {
      const st = this.states.get(p) ?? { sentBefore: this.o.sentCount(p) };
      this.states.set(p, st);
      const up = !!conn[p];
      if (up && st.up !== true) work.push(this.cameUp(p, st, now));
      else if (!up) {
        if (st.downSince === undefined) { st.downSince = now; st.sentBefore = this.o.sentCount(p); }
        st.up = false;
        work.push(this.maybeAlert(p, st, now, conn));
      }
    }
    await Promise.all(work);
  }

  private async cameUp(p: Platform, st: State, now: number): Promise<void> {
    const outage = st.downSince !== undefined ? now - st.downSince : undefined;
    const toldIn = st.toldIn;
    st.up = true;
    st.downSince = undefined;
    st.toldIn = undefined;
    st.noneLogged = undefined;
    if (outage !== undefined) this.log(`${p}: connected again after ${spanText(outage)}, ${this.o.owed(p)} kept answer(s) to send`);
    await this.flush(p, st);
    if (toldIn && outage !== undefined) {
      const sent = this.o.sentCount(p) - st.sentBefore;
      await this.o.tell(toldIn, backLine(p, outage, sent)).then(
        () => this.log(`${p}: owner told it is back key=${toldIn} sent=${sent}`),
        (e) => this.log(`${p}: back line failed key=${toldIn} ${(e as Error).message}`));
    }
  }

  private flush(p: Platform, st: State): Promise<void> {
    if (st.flushing) return st.flushing;
    if (!this.o.owed(p)) return Promise.resolve();
    st.flushing = this.o.flush(p)
      .then((n) => { if (n) this.log(`${p}: sent ${n} kept answer(s)`); }, (e) => this.log(`${p}: kept answers failed ${(e as Error).message}`))
      .finally(() => { st.flushing = undefined; });
    return st.flushing;
  }

  private async maybeAlert(p: Platform, st: State, now: number, conn: Partial<Record<Platform, boolean>>): Promise<void> {
    if (!this.o.alertAfterMs || st.toldIn || st.downSince === undefined || now - st.downSince < this.o.alertAfterMs) return;
    const via = (Object.keys(conn) as Platform[]).filter((q) => q !== p && conn[q]).map((q) => this.o.ownerChat(q)).find((k) => k);
    if (!via) {
      if (!st.noneLogged) this.log(`${p}: not connected for ${spanText(now - st.downSince)}; no other connected platform has a direct chat with an owner to tell`);
      st.noneLogged = true;
      return;
    }
    st.toldIn = via; // set before the send: a slow send must not let the next tick send it again
    try {
      await this.o.tell(via, downLine(p, now - st.downSince, this.o.owed(p)));
      this.log(`${p}: owner told it is down key=${via}`);
    } catch (e) {
      st.toldIn = undefined; // tried again at the next tick
      this.log(`${p}: down line failed key=${via} ${(e as Error).message}`);
    }
  }
}
