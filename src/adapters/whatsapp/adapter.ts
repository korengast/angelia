import { mkdirSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import pino from 'pino';
import { ChatChains, MAX_INBOUND, SenderQuota, saveInbound } from '../inbox.js';
import { makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion, fetchLatestWaWebVersion, downloadMediaMessage, DisconnectReason, WAMessageStubType, type AnyMessageContent, type GroupMetadata, type WASocket } from 'baileys';
import qrcode from 'qrcode-terminal';
import type { Inbound } from '../../core/types.js';
import type { Sender, SendOptions, Sent } from '../../core/orchestrator.js';
import { isRateLimit } from '../../core/chat-info.js';
import { GroupNotMade } from '../../core/new-profile.js';
import { bareId, isGroupJid, LidMap, normalizeJid } from './ids.js';
import { byteLength, MAX_MENTIONS, parseMessage, SeenIds, toInbound, withMentions, type WaMessageLike } from './parse.js';

/** The stub types of a participant joining a group: Baileys emits its participants 'add' for these three. */
const ADD_STUBS = new Set<number>([WAMessageStubType.GROUP_PARTICIPANT_ADD, WAMessageStubType.GROUP_PARTICIPANT_INVITE, WAMessageStubType.GROUP_PARTICIPANT_ADD_REQUEST_JOIN]);
/** The fields of a join stub message read here. */
interface AddStub {
  key?: { remoteJid?: string | null; fromMe?: boolean | null; participant?: string | null; participantAlt?: string | null };
  messageStubType?: unknown;
  messageStubParameters?: unknown[] | null;
  messageTimestamp?: unknown;
}
import { GroupCache } from './groups.js';
import { SentMessages } from './sent.js';
import { Acks, ACK_WAIT_MS, waStatus } from './acks.js';
import type { DeliveryStatus } from '../../core/session/notes.js';
import { isOpus, type Media } from '../../core/deliver/media.js';
import { asVoice } from '../../voice/opus.js';

export interface WhatsAppAdapterOptions {
  authDir: string;
  pairing: 'code' | 'qr';
  /** E.164 digits, needed for pairing by code. */
  phone?: string;
  /** Profile cwd for a message that would pass routing and gating, else undefined: nothing is downloaded for anyone else. */
  inboxFor: (i: Omit<Inbound, 'media'>) => string | undefined;
  /** No route knows this chat (the hold for unknown chats): a file sent there is marked mediaNotFetched.
   *  Unset (the pairing wizard): never marked. */
  unrouted?: (i: Omit<Inbound, 'media'>) => boolean;
  /** A file of this message starts downloading: returns the function that ends the wait (core bursts). */
  fileComing?: (i: Pick<Inbound, 'platform' | 'chat' | 'thread' | 'sender'>) => () => void;
  onInbound: (i: Inbound) => Promise<void>;
  /** The bot was added to a group: the group, the one who added it by every id known (phone, lid), and
   *  when the add was seen (ms). Baileys gives the event no time of its own, so an add that arrives while
   *  the socket catches up on what it missed (a replay) is not passed on at all. */
  onJoined?: (chat: string, by: string[], at: number) => Promise<void>;
  /** A group's people changed (someone joined, left or was removed): what core keeps of them is
   *  stale. No chat: any group may have changed (a new socket, which heard nothing while none listened). */
  onMembersChanged?: (chat?: string) => void;
  /** WhatsApp reported on a message this daemon sent: its server took or refused it, or a reader got
   *  or read it (acks.ts). */
  onStatus?: (chat: string, id: string, status: DeliveryStatus) => void;
  /** How long a confirmed send waits for the server's ack (ACK_WAIT_MS). */
  ackWaitMs?: number;
  /** How long a send with no ack waits for the reopened socket before it reports `sent` (REOPEN_WAIT_MS). */
  reopenWaitMs?: number;
  log?: (line: string) => void;
  /** Pairing only: exit once the socket is open and credentials are saved. */
  pairOnly?: boolean;
  /** Lines meant for the terminal (pairing code, QR). Defaults to stdout. */
  say?: (line: string) => void;
  /** Baileys' socket maker, unless given (tests pass a fake: no network, no pairing). */
  makeSocket?: typeof makeWASocket;
  /** Baileys' media fetch, unless given (tests pass a fake: no network). */
  download?: typeof downloadMediaMessage;
  /** The waits before a media download is tried again after a network error (tests pass short ones). */
  retryMs?: number[];
  /** The clock and the pace of the not-connected check (tests pass a fake clock and a short pace). */
  now?: () => number;
  watchEveryMs?: number;
  /** Asks for the WhatsApp Web version to announce, unless given (tests pass a fake: no network). */
  fetchVersion?: () => Promise<WaVersionFound | undefined>;
  /** How long a connect waits for that version (VERSION_WAIT_MS; tests pass a short one). */
  versionWaitMs?: number;
}

type WaVersion = [number, number, number];
type WaVersionFound = { version: WaVersion; source: string };

/** WhatsApp Web's own current version (web.whatsapp.com), else the one Baileys' repository names,
 *  else none: Baileys then uses the one it ships with. Each Baileys call answers isLatest false when
 *  its fetch failed (it never rejects), so only a fresh answer counts. */
export async function fetchWaVersion(): Promise<WaVersionFound | undefined> {
  const web = await fetchLatestWaWebVersion().catch(() => undefined);
  if (web?.isLatest) return { version: web.version, source: 'web.whatsapp.com' };
  const repo = await fetchLatestBaileysVersion().catch(() => undefined);
  if (repo?.isLatest) return { version: repo.version, source: "Baileys' repository" };
  return undefined;
}

/** WhatsApp refuses the client version the socket announced. Not in Baileys' DisconnectReason: seen
 *  live on 2026-12-01, when every reconnect closed with it until a fresh version was announced. */
const CLIENT_VERSION_REFUSED = 405;
/** During a run of 405s the version is asked again at most this often, so a source that keeps
 *  failing is not asked at every reconnect. */
const VERSION_RETRY_MS = 5 * 60_000;
/** How long a connect waits for the version. web.whatsapp.com took 4.5-10.5 s on 2026-12-02, when a
 *  5 s wait announced Baileys' stale version and every reconnect closed with a 405 for 10+ minutes. */
const VERSION_WAIT_MS = 15_000;

const MAX_MEDIA = MAX_INBOUND;
/** How a note to the agent names a kind of file: "a photo", "a voice note", never "a image". */
const KIND_NAME: Record<string, string> = { image: 'photo', audio: 'voice note', video: 'video', document: 'document', sticker: 'sticker' };
/** A file download gives up after this long: a stalled one would hold its chat for good, /stop included. */
const DOWNLOAD_MS = 60_000;
/** A download that fails on the network is tried again after these waits, inside DOWNLOAD_MS: three tries
 *  in all. A flapping connection often has a good window seconds later. */
const RETRY_MS = [3_000, 10_000];
/** Node's and undici's codes for a connection that broke, or never came up. */
const NET_CODES = /^(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EPIPE|UND_ERR_[A-Z_]+)$/;

/** A network error worth another try: fetch's "fetch failed" (the real reason is in `cause`), a
 *  connection code, a hang-up. Not an HTTP status, an abort, or a file that is too big: those stay. */
export function transientNetError(e: unknown): boolean {
  const err = e as { message?: unknown; code?: unknown; cause?: { code?: unknown; message?: unknown } } | undefined;
  if ([err?.code, err?.cause?.code].some((c) => typeof c === 'string' && NET_CODES.test(c))) return true;
  return /fetch failed|socket hang up|other side closed/i.test(`${String(err?.message ?? '')} ${String(err?.cause?.message ?? '')}`);
}

/** The server said that this account may not have it, or that it is not there; not that it failed. */
function refusedUs(e: unknown): boolean {
  const err = e as { message?: unknown; output?: { statusCode?: number }; data?: unknown } | undefined;
  const code = err?.output?.statusCode ?? (typeof err?.data === 'number' ? err.data : undefined);
  return code === 401 || code === 403 || code === 404 || /forbidden|not-authorized|item-not-found|not found|not a participant/i.test(String(err?.message ?? e));
}

/** The error as one log line, with its cause: "fetch failed" alone hides what went wrong. */
export function errorLine(e: unknown): string {
  const err = e as { message?: unknown; cause?: { code?: unknown; message?: unknown } } | undefined;
  const cause = err?.cause ? [err.cause.code, err.cause.message].filter((x) => typeof x === 'string' && x).join(' ') : '';
  return `${String(err?.message ?? e)}${cause ? ` (cause: ${cause})` : ''}`.slice(0, 240);
}

/** A wait that an abort cuts short. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return before(new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); signal.addEventListener('abort', () => clearTimeout(t), { once: true }); }), signal);
}
/** `p`, or the signal's reason once it aborts, whichever comes first. */
function before<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return Promise.race([p, new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }))]);
}
/** Paired and not connected for this long, the adapter says 'dead' (see check()). Baileys' own keepalive turns a
 *  dead socket into a close within about a minute, and a reconnect takes seconds, so five minutes is never a
 *  working session. */
const DEAD_MS = 5 * 60_000;
/** A send with no ack waits this long for the reopened socket (cycle()); a reconnect takes seconds. */
const REOPEN_WAIT_MS = 15_000;
const WATCH_EVERY_MS = 30_000;
const EXT: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'video/mp4': '.mp4', 'audio/ogg; codecs=opus': '.ogg', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'application/pdf': '.pdf' };

/**
 * WhatsApp as a linked device (Baileys, in-process). One socket per daemon. Pairing by code
 * printed to the terminal, QR as fallback. Reconnects on every close except a logout.
 * Learnings baked in from an earlier bridge: a device that cannot decrypt what we sent asks again,
 * and only `getMessage` can answer after a reconnect; our own echoes come back as fromMe; people
 * appear as `@lid` as often as by phone.
 */
export class WhatsAppAdapter extends EventEmitter implements Sender {
  private sock?: WASocket;
  private state: 'disconnected' | 'connecting' | 'connected' = 'disconnected';
  private stopping = false;
  private lids: LidMap;
  private typingTimers = new Map<string, NodeJS.Timeout>();
  private log: (line: string) => void;
  private say: (line: string) => void;
  private backoffMs = 3000;
  private reconnect?: NodeJS.Timeout;
  private lastBackoffNotice = 0;
  /** A field, not made in open(): what we sent must outlive a reconnect, when a retry needs it most. */
  private sent = new SentMessages();
  private readonly acks = new Acks((chat, id, st) => this.opts.onStatus?.(chat, id, st));
  private now: () => number;
  private watch?: NodeJS.Timeout;
  /** When the connection last opened or closed, or the check last acted: it counts from here. */
  private since = -1;
  /** The check has opened again once already: the next window says 'dead'. Cleared by an open. */
  private reopened = false;
  /** Set by a 440 close, cleared by the next attempt: another client holds the session, and a fresh process
   *  would only trade 440s with it faster. */
  private conflict = false;
  /** Group members for a minute, for tagging and for Baileys' own lookup on every group send (groups.ts). */
  private groups = new GroupCache<GroupMetadata>();

  constructor(private readonly opts: WhatsAppAdapterOptions) {
    super();
    this.log = opts.log ?? (() => {});
    this.say = opts.say ?? ((l) => console.log(l));
    this.now = opts.now ?? Date.now;
    this.lids = new LidMap(opts.authDir);
  }

  get connected(): boolean { return this.state === 'connected'; }

  async start(): Promise<void> {
    mkdirSync(this.opts.authDir, { recursive: true, mode: 0o700 });
    // Before open(), and counting from the first start only: a first open that throws is started again
    // by the daemon (30 s, then doubling), and a start that keeps throwing after open() read the
    // credentials (`registered` set: the check is silent before that) reaches the dead path after
    // DEAD_MS twice, like any other failure; a count reset at each retry would race the check's tick.
    // One timer however often start() is called; unref'd, so it never holds a process open.
    if (this.since < 0) this.since = this.now();
    clearInterval(this.watch);
    this.watch = setInterval(() => this.check(), this.opts.watchEveryMs ?? WATCH_EVERY_MS);
    this.watch.unref();
    await this.open();
  }

  /**
   * Every close reconnects, and Baileys' keepalive turns a dead socket into a close, so a session that
   * once worked comes back by itself; during a WhatsApp outage Baileys closes every 20-40 s, each close
   * resets the count, and this check never fires there, by design. What it catches is a socket that
   * neither opens nor closes: open() throwing or hanging in the auth state or the socket maker, a socket
   * that never says open, a reopen that fails. The adapter would sit as 'connecting' in status for good,
   * with nothing in the log. Paired and not connected for DEAD_MS, it first does in this process what a
   * fresh one would: ends the socket and opens again. A second DEAD_MS with no open and no close, and it
   * says 'dead': under launchd the daemon exits non-zero for a fresh process; started by hand it logs
   * that a restart is needed, and the reopen here goes on every DEAD_MS. Not while pairing (the owner is
   * typing a code), after a logout (pairing again is the fix), while stopping, or during a 440 backoff.
   */
  private check(): void {
    // The clock first, every tick: a test counts its calls to see the timer end with stop().
    const idle = this.now() - this.since;
    if (this.connected || this.stopping || this.conflict || !this.registered || this.opts.pairOnly || idle < DEAD_MS) return;
    this.since = this.now();
    if (this.reopened) { this.log('whatsapp: still not connected after opening again; a fresh process is needed'); this.emit('dead'); }
    else this.log(`whatsapp: not connected for ${DEAD_MS / 60_000} min; ending the socket and opening again`);
    this.reopened = true;
    const sock = this.sock;
    this.sock = undefined;
    this.retire(sock);
    this.reopenIn(0);
  }

  private async open(): Promise<void> {
    if (this.stopping) return;
    this.state = 'connecting';
    // The attempt a 440 backoff waited for gets its own DEAD_MS: the backoff itself may have been 30 min.
    if (this.conflict) { this.conflict = false; this.since = this.now(); }
    const { state, saveCreds } = await useMultiFileAuthState(this.opts.authDir);
    // A QR link sets `me` and never `registered`; a code link sets both. Known before the socket is made,
    // so a socket maker that throws leaves the not-connected check armed.
    this.registered = !!(state.creds.registered || state.creds.me);
    // Checked before any socket exists: a setup that cannot pair would otherwise leave a socket and
    // its reconnects behind at every retry of the start.
    if (!(state.creds.registered || state.creds.me) && this.opts.pairing === 'code' && !(this.opts.phone ?? '').replace(/\D/g, '')) throw new Error('whatsapp: pairing by code needs whatsapp.phone in routing.yaml (E.164, e.g. +15551234567)');
    const version = await this.waVersion();
    // stop() may have come during either wait: no socket after it (nothing would retire it, and its
    // messages.upsert would still reach onMessage).
    if (this.stopping) return;
    // ANGELIA_WA_DEBUG=<file>: full Baileys debug log to that file (pairing diagnostics). Never on by default: it contains message payloads.
    const debugFile = process.env.ANGELIA_WA_DEBUG;
    const logger = debugFile ? pino({ level: 'trace' }, pino.destination({ dest: debugFile, sync: true })) : pino({ level: 'silent' });
    const sock = (this.opts.makeSocket ?? makeWASocket)({
      ...(version ? { version } : {}),
      auth: state,
      logger,
      // Pairing by code is known to fail with some browser descriptors; a Chrome desktop identity works.
      browser: ['Angelia', 'Chrome', '120.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      // A retry receipt resends whatever this returns, so a blank stand-in arrives as an empty bubble.
      // Baileys' own cache answers first, but only for 5 minutes and it is cleared when the socket
      // ends. Unknown ids get undefined: Baileys then resends nothing, which is the honest outcome.
      getMessage: async (key) => this.sent.get(key.id),
      // Filled by groupMeta(); an empty answer and Baileys asks the server itself, as it would without it.
      // A change to disappearing messages or to the addressing mode emits no groups.update, so for those
      // an entry can be up to the cache's 60 s stale. Accepted: the next minute reads it fresh.
      cachedGroupMetadata: async (jid) => this.groups.get(jid),
    });
    // The socket this one replaces is ended, and from here on nothing it says counts: a late close
    // would start a second socket that trades 440s with this one, and a late save would write back
    // credentials a wipe removed.
    const old = this.sock;
    this.sock = sock;
    this.catchingUp = false;
    this.retire(old);
    // A change made while no socket listened was never heard: a new socket starts with no cached group.
    this.groups.clear();
    this.opts.onMembersChanged?.();
    sock.ev.on('groups.update', (us) => { for (const u of us) this.groups.drop(u.id); });
    // The cached members only: an add of the bot is read from its stub message below, which has a time.
    sock.ev.on('group-participants.update', (u) => { this.groups.drop(u.id); this.opts.onMembersChanged?.(u.id); });
    sock.ev.on('creds.update', () => { if (sock !== this.sock) return; void saveCreds(); this.lids.reload(); });
    sock.ev.on('connection.update', (u) => { if (sock === this.sock) void this.onConnection(u as Record<string, any>, sock); });
    // How far our own messages got (acks.ts): the server's ack of each stanza, which Baileys handles
    // only when it carries an error, and the receipts it turns into updates.
    const ws = (sock as unknown as { ws?: { on?: (ev: string, f: (node: { attrs?: Record<string, string> }) => void) => void } }).ws;
    ws?.on?.('CB:ack,class:message', (node) => {
      const a = node?.attrs ?? {};
      if (sock === this.sock && a.id) this.acks.report(a.from ?? '', a.id, a.error ? 'failed' : 'acked', a.error);
    });
    sock.ev.on('messages.update', (us) => {
      for (const u of us) {
        const st = u.key?.fromMe ? waStatus(u.update?.status) : undefined;
        if (st && u.key.id) this.acks.report(u.key.remoteJid ?? '', u.key.id, st);
      }
    });
    sock.ev.on('message-receipt.update', (us) => {
      for (const u of us) {
        if (!u.key?.fromMe || !u.key.id) continue;
        const st: DeliveryStatus | undefined = u.receipt?.readTimestamp ? 'read' : u.receipt?.receiptTimestamp ? 'delivered' : undefined;
        if (st) this.acks.report(u.key.remoteJid ?? '', u.key.id, st);
      }
    });
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      for (const m of messages) {
        if (ADD_STUBS.has(Number((m as { messageStubType?: unknown }).messageStubType))) this.onAddStub(m as unknown as AddStub);
        void this.onMessage(m as unknown as WaMessageLike).catch((e) => this.log(`whatsapp: message error ${(e as Error).message}`));
      }
    });
    if (!this.registered && this.opts.pairing === 'qr') this.say('Scan the QR below with WhatsApp > Linked devices > Link a device.');
  }

  private version?: Promise<WaVersion | undefined>;
  private versionAt = -Infinity;

  /** The WhatsApp Web version to announce (fetchWaVersion), waited on for VERSION_WAIT_MS at most (a late answer is kept for the next connect). Asked
   *  once per daemon, and again after a 405 at most every VERSION_RETRY_MS. Logged each time it is asked. */
  private waVersion(): Promise<WaVersion | undefined> {
    if (this.version) return this.version;
    this.versionAt = this.now();
    const ask = (this.opts.fetchVersion ?? fetchWaVersion)().catch(() => undefined);
    const wait = this.opts.versionWaitMs ?? VERSION_WAIT_MS;
    const asked: Promise<WaVersion | undefined> = Promise.race([ask, sleep(wait, 'timeout' as const, { ref: false })]).then((r) => {
      if (r === 'timeout') {
        this.log(`whatsapp: version check took over ${Math.round(wait / 1000)} s; announcing Baileys' own`);
        // A late answer is kept for the next connect: a slow source must not leave a run of 405s
        // until the next ask, VERSION_RETRY_MS later.
        void ask.then((late) => {
          // Kept while this ask is the current one, or none is (a 405 cleared it: the answer is still
          // newer than Baileys' own). Not after stop(), nor over a newer ask.
          if (!late || this.stopping || (this.version !== asked && this.version !== undefined)) return;
          this.version = Promise.resolve(late.version);
          this.log(`whatsapp: announcing version ${late.version.join('.')} from ${late.source} (late answer, next connect)`);
        });
        return undefined;
      }
      if (r) this.log(`whatsapp: announcing version ${r.version.join('.')} from ${r.source}`);
      else this.log("whatsapp: version check failed; announcing Baileys' own");
      return r?.version;
    });
    this.version = asked;
    return this.version;
  }

  private registered = false;
  private wipes = 0;
  private codeRequested = false;

  /** Ask for a pairing code once the server has opened the pairing window (the first `qr` update). */
  private async requestCode(sock: WASocket): Promise<void> {
    if (this.codeRequested) return;
    this.codeRequested = true;
    const phone = (this.opts.phone ?? '').replace(/\D/g, '');
    try {
      const code = await sock.requestPairingCode(phone);
      this.say(`WhatsApp pairing code: ${code.match(/.{1,4}/g)?.join('-') ?? code}`);
      this.say('On the phone: WhatsApp > Linked devices > Link a device > Link with phone number instead. The code is valid for about a minute.');
    } catch (e) {
      this.say(`pairing code request failed: ${(e as Error).message}`);
      this.say('WhatsApp has been rejecting pairing codes from third-party clients. Set `pairing: qr` and run `angelia pair` again.');
      this.emit('code-failed');
    }
  }

  private async onConnection(u: Record<string, any>, sock: WASocket): Promise<void> {
    // Baileys says false as a socket starts and true once the notifications it missed are handled.
    if (u.receivedPendingNotifications === false) this.catchingUp = true;
    else if (u.receivedPendingNotifications === true) this.catchingUp = false;
    if (u.qr && !this.registered) {
      if (this.opts.pairing === 'qr') { this.emit('qr', String(u.qr)); qrcode.generate(u.qr, { small: true }, (s: string) => this.say(s)); }
      else void this.requestCode(sock);
    }
    if (u.isNewLogin) { this.say('Phone accepted the link. Finishing…'); this.emit('scanned'); }
    if (u.connection === 'open') {
      this.state = 'connected';
      this.registered = true;
      this.backoffMs = 3000;
      this.since = this.now();
      this.conflict = false;
      this.reopened = false;
      const me = normalizeJid(sock.user?.id);
      this.log(`whatsapp: connected as ${me ? me.slice(0, 4) + '…' : '?'}`);
      this.emit('open');
      if (this.opts.pairOnly) { this.say('Paired. Credentials saved.'); setTimeout(() => this.emit('paired'), 2000); }
      return;
    }
    if (u.connection === 'close') {
      this.state = 'disconnected';
      this.since = this.now();
      this.emit('close');
      const code: number | undefined = u.lastDisconnect?.error?.output?.statusCode;
      this.conflict = code === DisconnectReason.connectionReplaced;
      const why: string = u.lastDisconnect?.error?.message ?? '';
      this.codeRequested = false; // a reconnect opens a new pairing window; a new code is requested if still unpaired
      if (this.stopping) return;
      if (why) this.log(`whatsapp: close reason=${why.slice(0, 120)}`);
      // A half-finished link leaves credentials the server no longer knows: while pairing, start clean instead of giving up.
      if (code === DisconnectReason.loggedOut && this.opts.pairOnly && this.wipes < 2) {
        this.wipes++;
        this.log('whatsapp: stale credentials from an unfinished link; starting clean');
        this.sock = undefined;
        this.retire(sock);
        rmSync(this.opts.authDir, { recursive: true, force: true });
        mkdirSync(this.opts.authDir, { recursive: true, mode: 0o700 });
        this.emit('restart');
        this.reopenIn(1000);
        return;
      }
      // Logged out, nothing reconnects, and a fresh process would not be paired either: the check ends too.
      if (code === DisconnectReason.loggedOut) { clearInterval(this.watch); this.log('whatsapp: logged out; delete the auth dir and pair again'); this.emit('logged-out'); return; }
      let delay = this.backoffMs;
      if (code === DisconnectReason.restartRequired) delay = 1000;
      else if (code === DisconnectReason.connectionReplaced) { delay = Math.min(this.backoffMs * 2, 30 * 60_000); this.backoffMs = delay; if (Date.now() - this.lastBackoffNotice > 6 * 3600_000) { this.lastBackoffNotice = Date.now(); this.log('whatsapp: conflict (440): another client holds this session; backing off'); } }
      else { this.backoffMs = Math.min(this.backoffMs * 2, 30_000); delay = this.backoffMs; }
      // The server refuses the version announced: ask for the current one before a next try, at most every VERSION_RETRY_MS.
      if (code === CLIENT_VERSION_REFUSED && this.now() - this.versionAt >= VERSION_RETRY_MS) this.version = undefined;
      this.log(`whatsapp: closed code=${code ?? '?'} reconnect_in=${delay}ms`);
      this.reopenIn(delay);
    }
  }

  /** One pending reopen at a time: the check() path and a close must not each start a socket. */
  private reopenIn(ms: number): void {
    clearTimeout(this.reconnect);
    this.reconnect = setTimeout(() => void this.open().catch((e) => this.log(`whatsapp: reopen failed ${(e as Error).message}`)), ms);
  }

  /** End a socket we are done with. end() is async: a rejection would escape the try and become an unhandled one. */
  private retire(sock: WASocket | undefined): void {
    try { sock?.end(undefined)?.catch(() => {}); } catch { /* already closed */ }
  }

  /** The socket is still handed the notifications it missed while closed (review fix L4). */
  private catchingUp = false;

  private ourIds(): string[] {
    const u = this.sock?.user as { id?: string; lid?: string } | undefined;
    return [normalizeJid(u?.id), normalizeJid(u?.lid)].filter(Boolean);
  }

  /**
   * Someone added to a group, as its stub message has it: the bot itself, and who added it, as a phone
   * number when the lid map knows it, and as given. Read from the stub, not from Baileys'
   * group-participants event (made from the same stub, emitted before it and with no time): the stub
   * carries the time of the add (messageTimestamp, from the notification's `t`), so an add from before
   * the arm, replayed after a reconnect, does not use it (review fix L5). Participants come as JSON
   * text (Baileys 7: {id, phoneNumber}) or as bare jids (older).
   */
  private onAddStub(m: AddStub): void {
    const chat = m.key?.remoteJid;
    if (!this.opts.onJoined || !chat || !isGroupJid(chat) || m.key?.fromMe) return;
    const ours = this.ourIds();
    const parse = (x: unknown): unknown => { if (typeof x !== 'string') return x; try { return JSON.parse(x); } catch { return x; } };
    const ids = (p: unknown) => (typeof p === 'string' ? [p] : [(p as { id?: string })?.id, (p as { lid?: string })?.lid, (p as { phoneNumber?: string })?.phoneNumber]).filter((x): x is string => typeof x === 'string' && !!x).map(normalizeJid);
    const added = (Array.isArray(m.messageStubParameters) ? m.messageStubParameters : []).map(parse);
    if (!added.some((p) => ids(p).some((id) => ours.includes(id)))) return;
    // A second net: one handed over while the socket catches up happened while it was closed (review
    // fix L4). An owner's first message still connects.
    if (this.catchingUp) { this.log('whatsapp: an add of the bot arrived while catching up after a connect; not used (it may be from before the arm)'); return; }
    const sec = byteLength(m.messageTimestamp);
    const at = sec && sec > 0 ? sec * 1000 : this.now();
    const by = [...new Set([m.key?.participantAlt, m.key?.participant].filter((x): x is string => typeof x === 'string' && !!x).flatMap((a) => [this.lids.phoneFor(a), bareId(a)]))];
    void this.opts.onJoined(normalizeJid(chat), by, at).catch((e) => this.log(`whatsapp: join handler error ${(e as Error).message}`));
  }

  private seen = new SeenIds();
  private chains = new ChatChains();
  private quota = new SenderQuota();

  private async onMessage(m: WaMessageLike): Promise<void> {
    const p = parseMessage(m, this.ourIds());
    if (!p) return;
    // Checked before any await: two deliveries of one message arriving together must not both pass.
    if (m.key.id && !this.seen.first(`${p.chat}/${m.key.id}`)) return;
    const senderId = this.lids.phoneFor(p.sender);
    // One builder for the Inbound (toInbound), so a field parseMessage adds cannot be dropped here again.
    const { media: _none, ...head }: Inbound = toInbound(p, senderId, []);
    // The lid map knew it: `senderId` is then the phone.
    head.senderJid = senderId === bareId(p.sender) ? p.sender : `${senderId}@s.whatsapp.net`;
    const inbox = this.opts.inboxFor(head);
    const note = (why: string) => { head.text = `${head.text}${head.text ? '\n' : ''}[${why}]`; head.mediaFailed = true; };
    let fetchIt = false;
    // The declared size is checked before a byte is fetched, as Telegram does; the download itself is
    // capped too, since the declaration is the sender's word. A file not fetched is said to the agent,
    // so it can tell the sender instead of answering as if nothing came.
    if (inbox && p.media && p.media.kind !== 'sticker') {
      if ((p.media.size ?? 0) > MAX_MEDIA) { this.log(`whatsapp: media over ${MAX_MEDIA >> 20} MB not downloaded chat=${p.chat.slice(0, 8)}…`); note(`a ${KIND_NAME[p.media.kind] ?? p.media.kind} over ${MAX_MEDIA >> 20} MB was sent and not downloaded`); }
      else if (!this.quota.take(senderId)) { this.log(`whatsapp: media not downloaded chat=${p.chat.slice(0, 8)}… reason=sender-hourly-limit`); note(`a ${p.media.kind} was sent and not downloaded: too many files from this sender this hour`); }
      else fetchIt = true;
    }
    // A burst of this sender's files waits while this one downloads (core/burst.ts): counted from arrival.
    const release = fetchIt ? this.opts.fileComing?.(head) : undefined;
    // In order within the chat (a text after a photo arrives after it), side by side across chats.
    try { await this.chains.run(p.chat, async () => {
      const media: string[] = [];
      if (fetchIt && inbox && p.media) {
        // Baileys' fetch takes no signal, so the wait is cut here, and a stream already flowing is
        // destroyed, which removes its partial file. The text still goes on.
        const halt = new AbortController();
        const timer = setTimeout(() => halt.abort(new Error(`no answer in ${DOWNLOAD_MS / 1000} s`)), DOWNLOAD_MS);
        const waits = this.opts.retryMs ?? RETRY_MS;
        try {
          for (let tried = 0; ; tried++) {
            try {
              const stream = (await before((this.opts.download ?? downloadMediaMessage)(m as never, 'stream', {}, { logger: pino({ level: 'silent' }), reuploadRequest: this.sock!.updateMediaMessage }), halt.signal)) as AsyncIterable<Buffer> & { destroy?: () => void };
              // Without an error: one not yet read from would raise it with no listener, an uncaught exception.
              halt.signal.addEventListener('abort', () => stream.destroy?.(), { once: true });
              const ext = p.media.fileName?.match(/\.[A-Za-z0-9]{1,5}$/)?.[0] ?? EXT[p.media.mime ?? ''] ?? '';
              const dest = await before(saveInbound(inbox, ext, stream, MAX_MEDIA), halt.signal);
              if (dest) media.push(dest);
              else { this.log(`whatsapp: media passed ${MAX_MEDIA >> 20} MB while downloading, dropped chat=${p.chat.slice(0, 8)}…`); note(`a ${KIND_NAME[p.media.kind] ?? p.media.kind} over ${MAX_MEDIA >> 20} MB was sent and not downloaded`); }
              break;
            } catch (e) {
              // Only a network error is tried again, and only while the overall limit has time left.
              if (halt.signal.aborted || tried >= waits.length || !transientNetError(e)) throw e;
              this.log(`whatsapp: media download try ${tried + 1} failed chat=${p.chat.slice(0, 8)}…: ${errorLine(e)}; again in ${Math.round(waits[tried] / 1000)} s`);
              await pause(waits[tried], halt.signal);
            }
          }
        } catch (e) {
          // Said to the agent too (#35): a file with no caption would otherwise be no turn at all.
          this.log(`whatsapp: media download failed chat=${p.chat.slice(0, 8)}…: ${errorLine(e)}`);
          note(`the ${KIND_NAME[p.media.kind] ?? p.media.kind} sent could not be downloaded`);
        }
        finally { clearTimeout(timer); }
      }
      // A chat no route knows gets no download: said so, for the hold for unknown chats (held-unmatched.ts).
      if (!inbox && p.media && p.media.kind !== 'sticker' && this.opts.unrouted?.(head)) { head.mediaNotFetched = true; head.mediaKind = p.media.kind; }
      if (!head.text && !media.length && !head.mediaNotFetched) return;
      // Not awaited: the chat's turn queue keeps the order from here, and a turn can run for hours.
      void this.opts.onInbound({ ...head, media }).catch((e) => this.log(`whatsapp: handler error ${(e as Error).message}`));
    }); } finally { release?.(); }
  }

  /**
   * `mentions`: an agent's answer or `angelia send` may tag group members with `@<number>`; Angelia's own
   * lines and progress lines never do. Every group text with `@<digit>` is rewritten either way: a phone
   * the lid map knows goes out as the lid (withMentions). A group whose members cannot be fetched gets
   * that text with no tags: the answer matters more than the tag. `asWritten` (a notify text) skips all of it.
   */
  async send(chat: string, text: string, _thread?: string, o: SendOptions = {}): Promise<Sent> {
    if (!this.sock || !this.connected) throw new Error('whatsapp: not connected');
    if (!o.asWritten && chat.endsWith('@g.us') && /@\+?\d/.test(text)) {
      const meta = o.mentions ? await this.groupMeta(chat).catch((e) => {
        this.log(`whatsapp: group members not fetched, sent without tags chat=${chat.slice(0, 8)}…: ${String((e as Error).message ?? e).slice(0, 120)}`);
        return undefined;
      }) : undefined;
      const m = withMentions(text, meta?.participants, { lidFor: this.lidRewrite(chat) });
      if (m.capped) this.log(`whatsapp: ${m.mentions.length + m.capped} members named in one message, ${m.capped} not tagged (at most ${MAX_MENTIONS}) chat=${chat.slice(0, 8)}…`);
      return this.post(chat, m.mentions.length ? { text: m.text, mentions: m.mentions } : { text: m.text }, o.confirm);
    }
    return this.post(chat, { text }, o.confirm);
  }

  /** The rewrite of a text with no tags (a caption, the file of a long answer): in a group, a phone
   *  the group hides goes out as its lid. */
  hidePhones(chat: string, text: string): string {
    return chat.endsWith('@g.us') ? withMentions(text, undefined, { lidFor: this.lidRewrite(chat) }).text : text;
  }

  /** The lid of a phone, for a group that may address members by lid. None in a group the cache knows
   *  addresses them by phone number: nothing is hidden there, and a lid would name nobody. */
  private lidRewrite(chat: string): ((phone: string) => string | undefined) | undefined {
    return this.groups.get(chat)?.addressingMode === 'pn' ? undefined : (n) => this.lids.lidFor(n);
  }

  /** A group's metadata, from the cache or the server (which then fills the cache). */
  private async groupMeta(chat: string): Promise<GroupMetadata> {
    const hit = this.groups.get(chat);
    if (hit) return hit;
    const stamp = this.groups.stamp(chat);
    const meta = await this.sock!.groupMetadata(chat);
    this.groups.set(chat, meta, stamp);
    return meta;
  }

  /** Every outgoing message goes through here, so a retry receipt can find it later. Gives back the
   *  message's id, which a reply to it names (contextInfo.stanzaId). No time: the one Baileys puts on a
   *  sent message is this machine's own. */
  private async post(chat: string, content: AnyMessageContent, confirm = false): Promise<Sent> {
    const sent = await this.sock!.sendMessage(chat, content);
    this.sent.remember(sent);
    const id = sent?.key?.id;
    if (!id) return {};
    // `confirm`: the server's ack, not the socket's write, says it was taken (acks.ts).
    if (!confirm) return { id };
    const first = this.sock;
    let status = await this.acks.wait(id, this.ackMs);
    // No ack: the socket took the stanza and may have lost it (B051). A server ack comes in well under
    // a second on a live socket, so a missed one says this socket is likely half dead: a resend on it
    // would be lost too, and so would every later send. It is ended and opened again (once: a send
    // that finds it already replaced only waits for the new one), and the message is relayed once on
    // the new socket under the same id, which WhatsApp keeps as one message (M-new-2: proven on the
    // fake socket only; ANGELIA_WA_ACK_WAIT_MS forces a short wait for a live check).
    if (status === 'sent' && sent?.message) {
      if (this.sock === first && first) this.cycle(id);
      const open = await this.waitOpen(this.opts.reopenWaitMs ?? REOPEN_WAIT_MS);
      if (open && this.sock) {
        try {
          await this.sock.relayMessage(chat, sent.message, { messageId: id });
          status = await this.acks.wait(id, this.ackMs);
        } catch (e) { this.log(`whatsapp: message ${id} not sent again: ${String((e as Error).message ?? e).slice(0, 120)}`); }
      } else this.log(`whatsapp: message ${id} not sent again: no open socket after the reopen`);
    }
    if (status === 'failed') {
      const code = this.acks.codeOf(id);
      this.log(`whatsapp: the server refused message ${id}${code ? ` (error ${code})` : ''}`);
      throw Object.assign(new Error(`whatsapp: the server refused message ${id}${code ? ` (error ${code})` : ''}`), { final: true, sentId: id });
    }
    return { id, status };
  }

  /** The ack wait: the option, else ANGELIA_WA_ACK_WAIT_MS (a live check of the resend forces it short), else ACK_WAIT_MS. */
  private get ackMs(): number { return this.opts.ackWaitMs ?? (Number(process.env.ANGELIA_WA_ACK_WAIT_MS) || ACK_WAIT_MS); }

  /** A send got no ack (B051): end this socket and open a new one now, as check() does after DEAD_MS. */
  private cycle(id: string): void {
    this.log(`whatsapp: no ack for message ${id} in ${this.ackMs} ms; ending the socket and opening again`);
    const sock = this.sock;
    this.sock = undefined;
    this.state = 'disconnected';
    this.since = this.now();
    this.emit('close');
    this.retire(sock);
    this.reopenIn(0);
  }

  /** True once a socket is open (now, or within `ms`). */
  private waitOpen(ms: number): Promise<boolean> {
    if (this.connected && this.sock) return Promise.resolve(true);
    return new Promise((done) => {
      const t = setTimeout(() => { this.off('open', f); done(false); }, ms);
      // Not unref'd, as in Acks.wait(): the send waits on this, so it must keep the process alive.
      const f = () => { clearTimeout(t); done(true); };
      this.once('open', f);
    });
  }

  /** The latest status WhatsApp reported of a message this daemon sent (acks.ts). */
  statusOf(id: string): DeliveryStatus | undefined { return this.acks.statusOf(id); }

  /** A group's subject, for naming its profile. A DM has no name here. */
  async chatName(chat: string): Promise<string | undefined> {
    if (!this.sock || !chat.endsWith('@g.us')) return undefined;
    return (await this.groupMeta(chat)).subject || undefined;
  }

  /** A group's people from its metadata: each by phone when WhatsApp or the lid files know it (as a
   *  sender is named), else by its bare id; this linked device's own account left out. Undefined for
   *  a list WhatsApp gives in part. */
  async people(chat: string): Promise<string[] | undefined> {
    if (!this.sock || !this.connected || !chat.endsWith('@g.us')) return undefined;
    // Always asked of the server: who reads a line is decided on this (core/members.ts keeps it its
    // own short while). The answer fills the cache that tags and Baileys' own group sends read.
    // A change heard while asking wins: the old answer is not put back in the cache.
    const stamp = this.groups.stamp(chat);
    const meta = await this.sock.groupMetadata(chat);
    this.groups.set(chat, meta, stamp);
    // A community's announcement group lists only some of the people who read it, and a list shorter
    // than the group's own count is missing someone: neither can say everyone is an owner.
    if (meta.isCommunityAnnounce || (meta.size !== undefined && meta.size !== meta.participants.length)) return undefined;
    const ours = new Set(this.ourIds().map(bareId));
    const out: string[] = [];
    for (const p of meta.participants) {
      const ids = [p.id, p.lid, p.phoneNumber].filter((x): x is string => !!x);
      if (ids.some((x) => ours.has(bareId(x)))) continue;
      out.push(p.phoneNumber ? bareId(p.phoneNumber) : this.lids.phoneFor(p.id));
    }
    return out;
  }

  /** Where a notify text goes (Sender.noticeTarget), asked after the yes: a number WhatsApp knows goes
   *  to the id WhatsApp gives it; a group from the group cache (groupMeta), if we are in it. Throws when
   *  it cannot tell now: offline, the lookup failed, WhatsApp's rate limit. */
  async noticeTarget(chat: string): Promise<{ jid: string } | { no: string }> {
    if (!this.sock || !this.connected) throw new Error('whatsapp: not connected');
    if (chat.endsWith('@s.whatsapp.net')) {
      const r = (await this.sock.onWhatsApp(chat))?.[0];
      if (!r?.exists) return { no: 'not on WhatsApp' };
      return { jid: typeof r.jid === 'string' && r.jid.endsWith('@s.whatsapp.net') ? r.jid : chat };
    }
    if (!chat.endsWith('@g.us')) return { no: 'not a WhatsApp number or group' };
    let meta: GroupMetadata;
    try { meta = await this.groupMeta(chat); } catch (e) {
      if (isRateLimit(e)) throw new Error('WhatsApp rate limit: not checked');
      // WhatsApp refuses a group's metadata to one not in it, or for a group that is gone.
      if (refusedUs(e)) return { no: 'not a member' };
      throw new Error(`group not checked: ${String((e as Error).message ?? e).slice(0, 120)}`);
    }
    const ours = new Set(this.ourIds().map(bareId));
    return meta.participants.some((p) => [p.id, p.lid, p.phoneNumber].some((x) => !!x && ours.has(bareId(x)))) ? { jid: chat } : { no: 'not a member' };
  }

  /** A new group with this one person (Sender.createGroup). Baileys gives an unanswered create as an error
   *  with no code of the server's; only the server's own no is surely no group. */
  async createGroup(subject: string, jid: string): Promise<string> {
    if (!this.sock || !this.connected) throw new GroupNotMade('whatsapp: not connected', true);
    try { return normalizeJid((await this.sock.groupCreate(subject, [jid])).id); } catch (e) {
      const data = (e as { data?: unknown }).data, code = typeof data === 'number' ? data : Number((data as { tag?: string; attrs?: { code?: string } } | undefined)?.tag === 'error' ? (data as { attrs?: { code?: string } }).attrs?.code : NaN);
      if (code >= 400 && code < 500) throw new GroupNotMade(`WhatsApp refused the group (${code}): ${errorLine(e)}`);
      throw e;
    }
  }

  /** The group of this name made by this account since `since` (ms): its id, or null when WhatsApp lists
   *  none. Throws when it cannot tell. The create's lost answer often comes with a reconnect, so it waits for one.
   *  Name and time are no proof: WhatsApp must name us as its creator. Where it leaves the creator out, we
   *  must be the creator in its list of people (superadmin), with at most one other person, the owner. */
  async findGroup(subject: string, since: number): Promise<string | null> {
    if (!await this.waitOpen(this.opts.reopenWaitMs ?? REOPEN_WAIT_MS)) throw new Error('whatsapp: not connected');
    const ours = new Set(this.ourIds().map(bareId));
    const isUs = (...ids: (string | null | undefined)[]) => ids.some((x) => !!x && ours.has(bareId(x)));
    // WhatsApp's clock, in whole seconds, against this machine's: a minute of slack.
    const named = Object.values(await this.sock!.groupFetchAllParticipating()).filter((g) => g.subject === subject && (g.creation ?? 0) * 1000 >= since - 60_000);
    const mine = named.filter((g) => {
      if (g.owner || g.ownerPn) return isUs(g.owner, g.ownerPn);
      if (g.participants.length > 2 || !g.participants.some((p) => p.admin === 'superadmin' && isUs(p.id, p.lid, p.phoneNumber))) throw new Error('a new group has this name, and it is not known who made it');
      return true;
    });
    if (mine.length > 1) throw new Error(`${mine.length} new groups have this name`);
    return mine.length ? normalizeJid(mine[0].id) : null;
  }

  async inviteLink(chat: string): Promise<string | undefined> {
    const code = await this.sock?.groupInviteCode(chat);
    return code ? `https://chat.whatsapp.com/${code}` : undefined;
  }

  /** The link the group has now (Sender.presentInvite). The server gives it to an admin alone, so where the group's list does not
   *  say that we are one it is not asked. The question is a 'get': it makes no link and resets none. */
  async presentInvite(chat: string): Promise<string | null> {
    if (!this.sock || !this.connected) throw new Error('whatsapp: not connected');
    if (!chat.endsWith('@g.us')) return null;
    try {
      const ours = new Set(this.ourIds().map(bareId)), meta = await this.groupMeta(chat);
      const us = meta.participants.find((p) => [p.id, p.lid, p.phoneNumber].some((x) => !!x && ours.has(bareId(x))));
      // Our own lid may not be known yet: that is not "no admin".
      if (!us) throw new Error('our place in the group\'s list is not known');
      if (!us.admin) return null;
      const code = await this.sock.groupInviteCode(chat);
      return code && /^[A-Za-z0-9_-]{8,64}$/.test(code) ? `https://chat.whatsapp.com/${code}` : null;
    } catch (e) {
      if (!isRateLimit(e) && refusedUs(e)) return null;
      throw e;
    }
  }

  /** A sender is named by phone once the lid map knows it, by lid before: two ids, one person. */
  samePerson(a: string, b: string): boolean {
    return a === b || this.lids.phoneFor(`${a}@lid`) === this.lids.phoneFor(`${b}@lid`);
  }

  /** The bare lid of a phone (bare digits), when the lid map knows it. */
  lidFor(phone: string): string | undefined { return this.lids.lidFor(phone); }

  /** Attach a file. Baileys streams it from disk, so a large document never sits in this process's heap. */
  async sendMedia(chat: string, m: Media, _thread?: string, o: SendOptions = {}): Promise<Sent> {
    if (!this.sock || !this.connected) throw new Error('whatsapp: not connected');
    // A caption in a group gets the same rewrite as a text: a phone the group hides goes out as its
    // lid. No tags on a caption: it needs no member fetch, and a file is rarely where a tag belongs.
    const caption = (m.caption && this.hidePhones(chat, m.caption)) || undefined;
    if (m.kind === 'image') return this.post(chat, { image: { url: m.path }, caption, mimetype: m.mime }, o.confirm);
    if (m.kind === 'video') return this.post(chat, { video: { url: m.path }, caption, mimetype: m.mime }, o.confirm);
    if (m.kind === 'audio' && m.voice !== false) {
      // WhatsApp shows a voice bubble only for ogg/opus; anything else is converted first.
      const v = await asVoice(m.path);
      try {
        const ptt = isOpus(v.path);
        return await this.post(chat, { audio: { url: v.path }, mimetype: ptt ? 'audio/ogg; codecs=opus' : m.mime, ptt }, o.confirm);
      } finally { v.cleanup(); }
    }
    return this.post(chat, { document: { url: m.path }, fileName: m.fileName, caption, mimetype: m.mime }, o.confirm);
  }

  async typing(chat: string, on: boolean): Promise<void> {
    const t = this.typingTimers.get(chat);
    if (t) { clearInterval(t); this.typingTimers.delete(chat); }
    if (!on) { await this.sock?.sendPresenceUpdate('paused', chat).catch(() => {}); return; }
    const ping = () => this.sock?.sendPresenceUpdate('composing', chat).catch(() => {});
    void ping();
    this.typingTimers.set(chat, setInterval(() => void ping(), 4000));
  }

  /** Log this linked device out on the phone's side, then forget the credentials. Other linked devices are untouched. */
  async logout(): Promise<void> {
    this.stopping = true;
    try { await this.sock?.logout(); } catch { /* not connected: the phone keeps listing the device until removed by hand */ }
    this.state = 'disconnected';
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const t of this.typingTimers.values()) clearInterval(t);
    this.typingTimers.clear();
    clearTimeout(this.reconnect);
    clearInterval(this.watch);
    this.retire(this.sock);
    this.state = 'disconnected';
  }
}
