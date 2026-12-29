import { WorktreeError } from '../../core/worktree.js';
import type { Grant, TurnOrigin } from '../../core/turn-origin.js';
import { AskError } from '../../brain/ask.js';
import { FileError } from '../../instance/profile-files.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, chownSync, existsSync, lstatSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { extractMediaTags, MediaError, type MediaRequest } from '../../core/deliver/media.js';
import { HandoffError } from '../../core/handoff.js';
import type { AnswerTaken, AttachFile, HandoffRequest, HandoffResult, Sent } from '../../core/orchestrator.js';
import { worstStatus, type DeliveryStatus } from '../../core/session/notes.js';
import { APP_COMMANDS, type AppCommand } from '../../core/commands.js';
import type { ChatListener } from '../../core/events.js';
import { DESK_API_VERSION, DESK_FEATURES, JobEditBody, NewProfileBody, NotifyBody, routeFor, TurnJobBody, TURN_FILES_MAX } from './routes.js';
import type { NewProfileRequest } from '../../core/new-profile.js';
import { NoticeError, type LedgerRow, type NoticeRequest } from '../../core/notices.js';
import { JobEditError, type JobCaller, type JobEditRequest, type JobEditResult } from '../../jobs/jobs-edit.js';
import { openApiDocument } from './openapi.js';
import type { ApiRouteEntry, PluginRegistry } from '../../plugin/registry.js';
import type { ApiCaller, ApiRequestContext, TokenPrincipal, TokenVerifier } from '../../plugin/types.js';

/** A job's grants and own session, for its turn (injectTurn). */
export interface TurnJob { grants?: string[]; session?: 'new'; timeoutMs?: number }

export interface ApiDeps {
  /** Post a line into a chat. `fromKey`: another profile's agent posted it, and the line says so. */
  /** `byChat`: the chat's own token posted it (its agent, or a script the agent ran). */
  send(key: string, text: string, fromKey?: string, source?: string | null, byChat?: boolean): Promise<Sent[] | void>;
  /** Type a prompt into a chat's session. `fromAgent`: an agent asked, with its own chat's token, so
   *  the prompt is plain text and never a CLI command; otherwise it runs as if an owner had sent it. */
  /** `source`: who the owner's token says it is (a job names itself, `job <name>`); none for a person.
   *  `job`: a job's grants and own session (owner's token only, ADR 0021). */
  turn(key: string, text: string, fromAgent: boolean, fromKey?: string, surface?: 'app', turnId?: string, media?: string[], source?: string, job?: TurnJob): Promise<void>;
  /** Copy files the owner dropped in the app into the chat's inbox; returns the copies. Rejects with a
   *  MediaError whose message is safe to show. */
  attach?(key: string, files: AttachFile[]): Promise<string[]>;
  /** A router command pressed in the app; the answer is for the app. */
  command?(key: string, name: AppCommand): Promise<string>;
  /** Attach a file to a chat. `byOwner`: the owner's token asked; otherwise an agent did, and the file
   *  must be one its profile may read. Rejects with a MediaError whose message is safe to show. */
  /** `source` (send and sendMedia): who posted it, as the chat's agent is told at its next turn;
   *  `null`: the agent itself. */
  sendMedia(key: string, req: MediaRequest, byOwner: boolean, source?: string | null, byChat?: boolean): Promise<Sent | void>;
  /** Is `key` a routed chat? */
  routed(key: string): boolean;
  /** A question for chat `key`, answered in a read-only copy of its session (`angelia ask`). `fromKey`:
   *  another profile's agent asked. Rejects with an AskError whose message is safe to show. */
  ask?(key: string, text: string, fromKey?: string, signal?: AbortSignal): Promise<string>;
  /** Has the chat as many turns running and waiting as it may? A /turn is then refused with 429. */
  queueFull?(key: string): boolean;
  /** May the agent of chat `from` ask chat `to` (answer_from) or give it a task (accept_from)?
   *  Undefined: yes; else why not. Checked before `reach`. */
  peerAllowed?(kind: 'ask' | 'turn', from: string, to: string): string | undefined;
  /** May the agent of chat `from` message chat `to`, another profile's? Undefined: yes; else why not. */
  reach?(from: string, to: string): string | undefined;
  /** `/angelia-handoff` from a terminal. Rejects with a HandoffError whose message is for the terminal. */
  handoff?(req: HandoffRequest): Promise<HandoffResult>;
  /** The owner's reads, for a client on this machine (a desktop app). Each is optional: a route
   *  whose dep is absent answers 404. */
  events?(fn: ChatListener): () => void;
  answerPermission?(key: string, id: string, allow: boolean, o?: { digest?: string; count?: number }): AnswerTaken;
  status?(): unknown;
  /** `angelia restart` from a chat's agent: hold the restart until that chat's turn ends
   *  (daemon/deferred-restart.ts). False when the chat has no turn running. */
  restartAfterTurn?(key: string): boolean;
  /** GET /turn-origin and its one-use grants (core/turn-origin.ts), for a chat's own token. */
  turnOrigin?(key: string): TurnOrigin;
  turnGrant?(key: string, secret: string): Grant | { refused: string };
  turnGrantCheck?(key: string, grant: string, secret: string): { valid: true; turn: string } | { valid: false; reason: string };
  /** `angelia worktree add|list|remove` from a chat's agent (core/worktree.ts). Throws WorktreeError. */
  worktree?(key: string, req: { op: string; repo?: string; branch?: string; from?: string; name?: string }): Promise<unknown>;
  /** `angelia notify` from a chat's agent (core/notices.ts): held until its requester's yes. Rejects with a NoticeError. */
  requestNotice?(key: string, req: NoticeRequest): Promise<{ id: string }>;
  /** `angelia profile new` from a chat's agent (core/new-profile.ts): held until its requester's yes. Rejects with a NoticeError. */
  requestProfile?(key: string, req: NewProfileRequest): Promise<{ id: string }>;
  /** `angelia reload` (core/table-reload.ts): from a chat's agent (`key`), or from a terminal with the owner's token (none). Rejects with a NoticeError. */
  requestReload?(key?: string): Promise<Record<string, unknown> & { status: string }>;
  /** The counter in this chat's token now (core/session/epochs.ts); absent: 0. */
  tokenEpoch?(key: string): number;
  /** The newest `limit` rows of the notify ledger. */
  notices?(limit: number): LedgerRow[];
  profiles?(): unknown;
  sessions?(key: string): unknown;
  history?(key: string, session?: string, limit?: number, before?: string): unknown;
  /** The permission requests waiting now, every chat. */
  permissions?(): unknown[];
  /** One profile's memory dream now (`angelia memory dream`); undefined for a profile that does not exist. */
  dream?(profile: string): Promise<string> | undefined;
  /** A profile's jobs and their last runs; undefined for a profile that does not exist. */
  jobs?(profile: string): unknown;
  /** Add, change or remove one job (jobs/jobs-edit.ts). Rejects with a JobEditError, safe to show. */
  editJob?(req: JobEditRequest, by: JobCaller): Promise<JobEditResult>;
  /** A profile's instruction file, a folder's entries, one file (instance/profile-files.ts); undefined
   *  for a profile that does not exist; a FileError for what the rules refuse. */
  instructions?(profile: string): unknown;
  files?(profile: string, path: string): unknown;
  file?(profile: string, path: string): unknown;
  /** Memory, skills (and one skill's text), capabilities (instance/profile-views.ts), same contract. */
  memory?(profile: string): unknown;
  skills?(profile: string): unknown;
  skill?(profile: string, name: string): unknown;
  capabilities?(profile: string): unknown;
}

export { DESK_API_VERSION, DESK_FEATURES, TURN_FILES_MAX };
/** Keep-alive comment on an idle event stream, so a client can tell a quiet daemon from a dead one. */
const PING_MS = 15_000;
/** Bytes an event stream may hold for a client that is not reading before it is cut. */
export const STREAM_MAX_BUFFER = 1 << 20;

/**
 * The daemon's API for this machine: `angelia send`, `angelia turn`, `angelia send-media`, job
 * launchers. It listens on a Unix socket in the instance folder (mode 700, the socket itself 600),
 * never on a port: no web page can reach it, and no other user on the Mac can answer in its place
 * while the daemon is down and catch the token the next call sends.
 *
 * Two kinds of token. The owner's (`api.token`, mode 600) works for every routed chat; the terminal
 * and scheduled jobs use it. Each agent gets its own in `ANGELIA_API_TOKEN`, derived from the owner's
 * and its session key. It works for its own chat, and, when the agent names its own chat as `from`,
 * for `send` and `turn` into another profile's chat that `reach` allows (neither profile isolated).
 * A turn from another profile arrives labelled with that profile, never as an owner's message.
 */
export class ApiServer {
  private server?: Server;
  private originServer?: Server;
  readonly token: string;
  constructor(private readonly d: ApiDeps, token: string, private readonly plugins?: PluginRegistry) {
    this.token = token;
  }

  listen(socket: string): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res).catch((e) => json(res, { error: publicMessage(e) }, e instanceof BodyError ? e.status : 500)));
    return new Promise((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(socket, () => { chmodSync(socket, 0o600); resolve(); });
    });
  }

  /**
   * The turn-origin socket (turn_origin.socket): a second socket that serves only GET /turn-origin and
   * POST /turn-origin/check, mode 660 with group `gid`, so a helper that runs as another user (in that
   * group) can check a grant itself rather than trust the agent's word. It takes the same chat token
   * as the main socket: the helper passes on the key and token its caller gave it. Grants are made
   * only on the main socket, by the chat's agent.
   */
  async listenOrigin(socket: string, gid: number): Promise<void> {
    await claimSocket(socket, true);
    this.originServer = createServer((req, res) => void this.handleOrigin(req, res).catch((e) => json(res, { error: publicMessage(e) }, e instanceof BodyError ? e.status : 500)));
    await new Promise<void>((resolve, reject) => {
      this.originServer!.once('error', reject);
      this.originServer!.listen(socket, () => {
        // A socket left at the umask's mode would let the wrong users in, or keep the helper out: closed (L2).
        try { chownSync(socket, process.getuid?.() ?? -1, gid); chmodSync(socket, 0o660); resolve(); } catch (e) {
          const srv = this.originServer; this.originServer = undefined;
          srv?.close(() => { try { unlinkSync(socket); } catch { /* gone */ } }); reject(e as Error);
        }
      });
    });
  }

  private async handleOrigin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'GET' && url.pathname === '/turn-origin') return this.originGet(req, res, url);
    if (req.method === 'POST' && url.pathname === '/turn-origin/check') {
      const body = await readJson(req);
      return this.originPost('/turn-origin/check', body, bearer(req) ?? String(body.token ?? ''), res);
    }
    return json(res, { error: 'not found: this socket serves only GET /turn-origin and POST /turn-origin/check' }, 404);
  }

  /** GET /turn-origin: a chat's own token for its own key, as the POST routes of the agent's own chat; not the owner's. */
  private originGet(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const tk = url.searchParams.get('key') ?? '';
    if (!tk || !same(this.chatToken(tk), bearer(req) ?? '')) return json(res, { error: 'bad token: only a chat\'s own agent asks about its turn, with its own chat as key' }, 403);
    if (!this.d.turnOrigin) return json(res, { error: 'not found' }, 404);
    if (!this.d.routed(tk)) return json(res, { error: 'not a routed chat' }, 404);
    return json(res, this.d.turnOrigin(tk));
  }

  /** POST /turn-origin/grant and /check: a chat's own token only, for its own key: never the owner's
   *  (a helper must learn the chat's turn from the chat's agent, not from a terminal) nor a peer's. */
  private originPost(route: string, body: Record<string, any>, given: string, res: ServerResponse): void {
    const tk = typeof body.key === 'string' ? body.key : '';
    if (!tk || !same(this.chatToken(tk), given)) return json(res, { error: 'bad token: only a chat\'s own agent asks about its turn, with its own chat as key' }, 403);
    if (!this.d.turnGrant || !this.d.turnGrantCheck) return json(res, { error: 'not found' }, 404);
    if (!this.d.routed(tk)) return json(res, { error: 'not a routed chat' }, 404);
    // The turn secret of the CLI process (ANGELIA_TURN_SECRET), passed along by the helper as the token is.
    const secret = typeof body.secret === 'string' ? body.secret : '';
    if (!secret) return json(res, { error: 'secret required: ANGELIA_TURN_SECRET from the agent\'s environment' }, 400);
    if (route === '/turn-origin/grant') {
      const g = this.d.turnGrant(tk, secret);
      return 'refused' in g ? json(res, { error: g.refused }, 409) : json(res, g);
    }
    const grant = typeof body.grant === 'string' ? body.grant : '';
    if (!grant) return json(res, { error: 'grant required' }, 400);
    return json(res, this.d.turnGrantCheck(tk, grant, secret));
  }

  /** Open event streams are cut, or closing would wait for every client to hang up. */
  close(): Promise<void> {
    const one = (srv?: Server) => new Promise<void>((r) => { if (!srv) return r(); srv.close(() => r()); srv.closeAllConnections(); });
    return Promise.all([one(this.server), one(this.originServer)]).then(() => undefined);
  }

  /** The token that opens this chat now: the counter in it rises when the chat goes to another profile, so what the old one's agent holds opens nothing. */
  private chatToken(key: string): string { return sessionToken(this.token, key, this.d.tokenEpoch?.(key) ?? 0); }

  /** 'owner', 'chat' (an agent's token, for this key), 'peer' (an agent's token for `from`, asking
   *  into another chat), or null. */
  private who(token: string, key: string, from: string): 'owner' | 'chat' | 'peer' | null {
    if (same(this.token, token)) return 'owner';
    if (key && same(this.chatToken(key), token)) return 'chat';
    if (from && from !== key && same(this.chatToken(from), token)) return 'peer';
    return null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    if (!routeFor(req.method, url.pathname)) {
      const pluginRoute = this.plugins?.matchApiRoute(req.method, url.pathname);
      if (!pluginRoute) return json(res, { error: 'not found' }, 404);
      return this.handlePluginRoute(pluginRoute, req, res, url);
    }
    if (url.pathname === '/healthz') {
      const features = this.plugins ? [...new Set([...DESK_FEATURES, ...this.plugins.healthFeatures()])] : DESK_FEATURES;
      return json(res, { ok: true, api: DESK_API_VERSION, features });
    }
    // The contract of this very daemon, for a client or an agent that reads it before calling.
    if (url.pathname === '/openapi.json') return json(res, openApiDocument(this.plugins));
    if (req.method === 'GET' && url.pathname === '/turn-origin') return this.originGet(req, res, url);
    if (req.method === 'GET') return this.read(req, res, url);
    const route = url.pathname;
    const body = await readJson(req);
    // The header when there is one (a client keeps the token out of bodies and logs); the body
    // field for the clients that predate it.
    const given = bearer(req) ?? String(body.token ?? '');
    if (route === '/permission') {
      // The owner's token only: an agent must never answer its own permission request.
      if (!same(this.token, given)) return json(res, { error: 'bad token: only the owner answers a permission request' }, 403);
      if (!this.d.answerPermission) return json(res, { error: 'not found' }, 404);
      const key = String(body.key ?? ''), id = String(body.id ?? '');
      if (!key || !id || typeof body.allow !== 'boolean') return json(res, { error: 'key, id and allow (true or false) required' }, 400);
      const digest = body.digest;
      if (digest !== undefined && typeof digest !== 'string') return json(res, { error: 'digest must be a string' }, 400);
      const count = body.count;
      if (count !== undefined && (digest === undefined || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1)) return json(res, { error: 'count must be a whole number, 1 or more, and needs a digest' }, 400);
      const r = this.d.answerPermission(key, id, body.allow, { digest, count });
      if (!r.ok && r.reason === 'count') return json(res, { error: `one answer covers ${r.count} identical requests now, more than the ${count} it was given for; nothing was answered`, count: r.count }, 409);
      if (!r.ok) return json(res, { error: digest === undefined ? 'nothing with that id is waiting (answered already, or timed out)' : 'no request with that whole id and that digest is waiting; nothing was answered' }, 409);
      return json(res, { ok: true });
    }
    if (route === '/command') {
      // The owner's token only: these are an owner's chat commands, pressed in the app.
      if (!same(this.token, given)) return json(res, { error: 'bad token: only the owner sends a command from the app' }, 403);
      if (!this.d.command) return json(res, { error: 'not found' }, 404);
      const key = String(body.key ?? ''), name = String(body.command ?? '');
      if (!(APP_COMMANDS as readonly string[]).includes(name)) return json(res, { error: `command must be one of ${APP_COMMANDS.join(', ')}` }, 400);
      if (!this.d.routed(key)) return json(res, { error: 'not a routed chat' }, 404);
      return json(res, { ok: true, text: await this.d.command(key, name as AppCommand) });
    }
    if (route === '/handoff') {
      // The owner's token only: an agent that could hand a session to a chat could pick any chat.
      if (!same(this.token, given)) return json(res, { error: 'bad token: a handoff runs from a terminal session, with the owner\'s token' }, 403);
      if (!this.d.handoff) return json(res, { error: 'this daemon cannot take a handoff' }, 404);
      const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
      try {
        return json(res, { ok: true, ...(await this.d.handoff({
          cwd: String(body.cwd ?? ''), summary: String(body.summary ?? ''),
          session: str(body.session), brief: str(body.brief), project: str(body.project), chat: str(body.chat),
        })) });
      } catch (e) {
        if (e instanceof HandoffError) return json(res, { error: e.message }, 400);
        throw e;
      }
    }
    if (route === '/restart-after-turn') {
      // A chat's own token only, for its own key: the token proves which chat asks. Not the owner's
      // (a terminal restarts at once) nor a peer's.
      const rk = typeof body.key === 'string' ? body.key : '';
      if (!rk || !same(this.chatToken(rk), given)) return json(res, { error: 'bad token: only a chat\'s own agent defers a restart, with its own chat as key' }, 403);
      if (!this.d.restartAfterTurn) return json(res, { error: 'not found' }, 404);
      return json(res, { deferred: this.d.restartAfterTurn(rk) });
    }
    if (route === '/turn-origin/grant' || route === '/turn-origin/check') return this.originPost(route, body, given, res);
    if (route === '/memory/dream') {
      if (!same(this.token, given)) return json(res, { error: 'bad token: only the owner runs a memory dream' }, 403);
      if (!this.d.dream) return json(res, { error: 'not found' }, 404);
      const run = this.d.dream(typeof body.profile === 'string' ? body.profile : '');
      if (!run) return json(res, { error: 'no such profile' }, 404);
      const result = await run;
      return result === 'running' ? json(res, { error: 'a dream of this profile is running already' }, 409) : json(res, { result });
    }
    if (route === '/job') {
      // The owner's token for any profile, or a chat's own token for its own profile's jobs. Never a
      // peer's (from) nor a person's: a job runs later with nobody there, so only its profile sets it.
      const jobKey = typeof body.key === 'string' ? body.key : '';
      const by: JobCaller | undefined = same(this.token, given) ? { kind: 'owner' }
        : jobKey && same(this.chatToken(jobKey), given) ? { kind: 'chat', key: jobKey } : undefined;
      if (!by) return json(res, { error: 'bad token: an agent changes its own profile\'s jobs with its own token and its own chat as key; the owner\'s token names the profile' }, 403);
      if (!this.d.editJob) return json(res, { error: 'this daemon cannot change jobs' }, 404);
      const parsed = JobEditBody.safeParse(body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return json(res, { error: issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message }, 400);
      }
      const { token: _t, key: _k, ...req } = parsed.data;
      try { return json(res, { ok: true, ...(await this.d.editJob(req, by)) }); }
      catch (e) { if (e instanceof JobEditError) return json(res, { error: e.message }, e.status); throw e; }
    }
    if (route === '/worktree') {
      // A chat's own token, for its own key: the profile, and so the folders, are the token's.
      const wk = typeof body.key === 'string' ? body.key : '';
      if (!wk || !same(this.chatToken(wk), given)) return json(res, { error: 'bad token: only a chat\'s own agent makes a worktree, with its own chat as key' }, 403);
      if (!this.d.worktree) return json(res, { error: 'not found' }, 404);
      if (!this.d.routed(wk)) return json(res, { error: 'not a routed chat' }, 404);
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      const op = String(body.op ?? '');
      if (!['add', 'list', 'remove'].includes(op)) return json(res, { error: 'op must be add, list or remove' }, 400);
      try { return json(res, await this.d.worktree(wk, { op, repo: str(body.repo), branch: str(body.branch), from: str(body.from), name: str(body.name) })); }
      catch (e) { if (e instanceof WorktreeError) return json(res, { error: e.message }, 400); throw e; }
    }
    if (route === '/notify') {
      // A chat's own token, for its own key: the requester is the person whose turn runs in that chat.
      // Not the owner's: no person's turn runs behind it to own the yes.
      const nk = typeof body.key === 'string' ? body.key : '';
      if (!nk || !same(this.chatToken(nk), given)) return json(res, { error: 'bad token: only a chat\'s own agent asks for a notification, with its own chat as key' }, 403);
      if (!this.d.requestNotice) return json(res, { error: 'not found' }, 404);
      if (!this.d.routed(nk)) return json(res, { error: 'not a routed chat' }, 404);
      const parsed = NotifyBody.safeParse(body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return json(res, { error: issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message }, 400);
      }
      const { targets, names, text } = parsed.data;
      if (names && names.length !== targets.length) return json(res, { error: 'names: one name for each target, or none' }, 400);
      // Only { ok: true } to the chat's token: the id is the requester's to read in the preview, never the agent's.
      try { await this.d.requestNotice(nk, { targets, ...(names ? { names } : {}), text }); return json(res, { ok: true }); }
      catch (e) { if (e instanceof NoticeError) return json(res, { error: e.message }, e.status); throw e; }
    }
    if (route === '/profile/new') {
      // As /notify: a chat's own token for its own key, since a person's turn there must own the yes.
      const pk = typeof body.key === 'string' ? body.key : '';
      if (!pk || !same(this.chatToken(pk), given)) return json(res, { error: 'bad token: only a chat\'s own agent asks for a new profile, with its own chat as key' }, 403);
      if (!this.d.requestProfile) return json(res, { error: 'not found' }, 404);
      if (!this.d.routed(pk)) return json(res, { error: 'not a routed chat' }, 404);
      const parsed = NewProfileBody.safeParse(body);
      if (!parsed.success) { const issue = parsed.error.issues[0]; return json(res, { error: `${issue.path.join('.')}: ${issue.message}` }, 400); }
      const { name, purpose } = parsed.data;
      try { await this.d.requestProfile(pk, { name, ...(purpose !== undefined ? { purpose } : {}) }); return json(res, { ok: true }); }
      catch (e) { if (e instanceof NoticeError) return json(res, { error: e.message }, e.status); throw e; }
    }
    if (route === '/reload') {
      // The owner's token (a terminal), or a chat's own for its own key. Neither says yes: the owner answers in a chat.
      const rk = typeof body.key === 'string' ? body.key : '';
      const owner = same(this.token, given);
      if (!owner && (!rk || !same(this.chatToken(rk), given))) return json(res, { error: 'bad token: an agent asks with its own token and its own chat as key' }, 403);
      if (!this.d.requestReload) return json(res, { error: 'not found' }, 404);
      if (!owner && !this.d.routed(rk)) return json(res, { error: 'not a routed chat' }, 404);
      try { return json(res, await this.d.requestReload(owner ? undefined : rk)); }
      catch (e) { if (e instanceof NoticeError) return json(res, { error: e.message }, e.status); throw e; }
    }
    const key = String(body.key ?? '');
    const from = String(body.from ?? '');
    const who = this.who(given, key, from);
    if (!who) return json(res, { error: 'bad token (an agent\'s token works for its own chat, and for another profile\'s only with its own chat as from)' }, 403);
    if (who === 'peer') {
      if (route === '/send-media') return json(res, { error: 'files go only into your own chat; send the other profile a path in a message instead' }, 403);
      if (!this.d.routed(key)) return json(res, { error: 'not a routed chat' }, 404);
      // Whether this profile may ask or task that one at all, before the hourly count: a refusal is free.
      const kind = route === '/ask' ? 'ask' : route === '/turn' ? 'turn' : undefined;
      const denied = kind ? (this.d.peerAllowed ? this.d.peerAllowed(kind, from, key) : 'profiles cannot message each other here') : undefined;
      if (denied) return json(res, { error: denied }, 403);
      const no = this.d.reach ? this.d.reach(from, key) : 'profiles cannot message each other here';
      if (no) return json(res, { error: no }, 403);
    }
    // Who posted, for the chat's agent: a peer is always its profile (notify labels it); the owner's
    // token is the owner unless it says otherwise (a job names itself); the chat's own token is the
    // agent itself, which is not told its own words back, unless it names a source.
    const label = sourceLabel(body.source);
    if (label === null) return json(res, { error: `source must be a printable text of at most ${SOURCE_MAX} characters, without [ ] or ·` }, 400);
    // The agent's own token may not pose as the owner, Angelia or a profile; a job's `job <name>` is its own.
    if (who === 'chat' && label && SOURCE_RESERVED.test(label)) return json(res, { error: 'source: owner, angelia and profile are not a script\'s to claim' }, 400);
    const source = who === 'peer' ? undefined : label ?? (who === 'owner' ? 'owner' : null);
    if (route === '/send-media') {
      const path = String(body.path ?? '');
      if (!key || !path) return json(res, { error: 'key and path required' }, 400);
      if (!this.d.routed(key)) return json(res, { error: 'not a routed chat' }, 404);
      let sent: Sent | void;
      try {
        sent = await this.d.sendMedia(key, { path, caption: body.caption ? String(body.caption) : undefined, voice: body.voice === undefined ? undefined : body.voice !== false, fileName: body.file_name ? String(body.file_name) : undefined }, who === 'owner', source, who === 'chat');
      } catch (e) {
        if (e instanceof MediaError) return json(res, { error: e.message }, 400);
        throw e;
      }
      return json(res, { ok: true, ...delivery(sent ? [sent] : []) });
    }
    const text = String(body.text ?? '');
    const files = body.files === undefined ? undefined : attachFiles(body.files);
    if (files !== undefined && route !== '/turn') return json(res, { error: 'files go with /turn only' }, 400);
    if (files === null) return json(res, { error: `files must be 1 to ${TURN_FILES_MAX} paths, each a string or { path, from }` }, 400);
    if (!key || (!text && !files)) return json(res, { error: files === undefined ? 'key and text required' : 'key required' }, 400);
    if (!this.d.routed(key)) return json(res, { error: 'not a routed chat' }, 404);
    if (route === '/ask') {
      // A question answered in a read-only copy of the chat's session; the answer is this response.
      if (!this.d.ask) return json(res, { error: 'this daemon cannot answer questions' }, 404);
      if (who === 'chat') return json(res, { error: 'ask another chat; your own session is you' }, 400);
      if (files !== undefined) return json(res, { error: 'files go with /turn only' }, 400);
      // The asker's command stopped waiting: its copy is stopped too.
      const gone = new AbortController();
      res.on('close', () => { if (!res.writableEnded) gone.abort(); });
      try { return json(res, { answer: await this.d.ask(key, text, who === 'peer' ? from : undefined, gone.signal) }); }
      catch (e) { if (e instanceof AskError) return json(res, { error: e.message }, e.status); throw e; }
    }
    if (route === '/send') {
      // `MEDIA:<absolute path>` lines are honoured here too, so a script that already writes them
      // can post text and files in one call.
      const { text: rest, media } = who === 'peer' ? { text, media: [] } : extractMediaTags(text);
      const made: Sent[] = [];
      if (rest) made.push(...((await this.d.send(key, rest, who === 'peer' ? from : undefined, source, who === 'chat')) ?? []));
      try { for (const item of media) { const s = await this.d.sendMedia(key, item, who === 'owner', source, who === 'chat'); if (s) made.push(s); } }
      catch (e) { if (e instanceof MediaError) return json(res, { error: e.message }, 400); throw e; }
      return json(res, { ok: true, ...(media.length ? { media: media.length } : {}), ...delivery(made) });
    }
    // `reply: 'caller'`: the owner typing in a client; the answer comes back as events, not in the chat.
    const app = body.reply === 'caller';
    if (app && who !== 'owner') return json(res, { error: 'reply to the caller is for the owner\'s token only' }, 403);
    // Files only from the owner in the app: an agent hands another profile a path in its message.
    if (files !== undefined && !app) return json(res, { error: 'files go with an app turn only (owner\'s token, reply: caller)' }, 403);
    // Before any file is copied: a refused turn must not leave its files in the inbox.
    if (this.d.queueFull?.(key)) return json(res, { error: 'this chat already has as many messages waiting as it takes; try again after it answers, or /stop it' }, 429);
    let media: string[] = [];
    if (files !== undefined) {
      if (!this.d.attach) return json(res, { error: 'this daemon cannot take files from the app' }, 404);
      try { media = await this.d.attach(key, files); }
      catch (e) { if (e instanceof MediaError) return json(res, { error: e.message }, 400); throw e; }
    }
    // What a job's timer adds (grants, a session of its own): the owner's token only, as the timer has.
    const job = body.job === undefined ? undefined : TurnJobBody.safeParse(body.job);
    if (job && !job.success) return json(res, { error: `job: ${job.error.issues.map((x) => `${x.path.join('.') || 'job'} ${x.message}`).join('; ')}` }, 400);
    if (job?.data && (who !== 'owner' || app)) return json(res, { error: 'job is for a job\'s timer, with the owner\'s token' }, 403);
    const j = job?.data;
    // The id the turn's events carry, so a client can tell its turns apart in the stream.
    const turn = randomUUID();
    void this.d.turn(key, text, who !== 'owner' || !!j?.by_agent, who === 'peer' ? from : undefined, app ? 'app' : undefined, turn, media, who === 'owner' ? label : undefined,
      j ? { grants: j.grants, session: j.session, timeoutMs: j.timeout_seconds === undefined ? undefined : j.timeout_seconds * 1000 } : undefined);
    return json(res, { ok: true, queued: true, turn });
  }

  /** Dispatch a plugin-registered HTTP route inside fault isolation. */
  private async handlePluginRoute(entry: ApiRouteEntry, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { pluginId, route } = entry;
    const body = req.method === 'GET' ? {} : await readJson(req);
    const given = bearer(req) ?? String(body.token ?? '');
    let who: ApiCaller | undefined;
    if (route.token === 'none') {
      who = { kind: 'none' };
    } else if (route.token === 'owner') {
      if (same(this.token, given)) who = { kind: 'owner' };
    } else if (route.token === 'chat') {
      if (url.searchParams.getAll('key').length > 1) return json(res, { error: 'duplicate key query parameter' }, 400);
      if (body.key !== undefined && typeof body.key !== 'string') return json(res, { error: 'key must be a string' }, 400);
      const qKey = url.searchParams.get('key');
      if (typeof body.key === 'string' && qKey !== null && body.key !== qKey) return json(res, { error: 'key in body and query must match' }, 400);
      const rk = String(body.key ?? qKey ?? '');
      if (rk && same(this.chatToken(rk), given)) who = { kind: 'chat', key: rk };
    } else if (route.token === 'any') {
      if (url.searchParams.getAll('key').length > 1) return json(res, { error: 'duplicate key query parameter' }, 400);
      if (body.key !== undefined && typeof body.key !== 'string') return json(res, { error: 'key must be a string' }, 400);
      if (body.from !== undefined && typeof body.from !== 'string') return json(res, { error: 'from must be a string' }, 400);
      const qKey = url.searchParams.get('key');
      if (typeof body.key === 'string' && qKey !== null && body.key !== qKey) return json(res, { error: 'key in body and query must match' }, 400);
      const rk = String(body.key ?? qKey ?? '');
      const from = String(body.from ?? '');
      const matched = this.who(given, rk, from);
      if (matched === 'owner') who = { kind: 'owner' };
      else if (matched === 'chat') who = { kind: 'chat', key: rk };
      else if (matched === 'peer') who = { kind: 'peer', from };
    } else if (same(this.token, given)) {
      who = { kind: 'owner' };
    } else if (this.plugins) {
      const principal = await this.plugins.verifyToken(route.token, given, req);
      if (principal) who = principal;
    }
    if (!who) return json(res, { error: 'bad token' }, 403);

    if (route.query) {
      const q = route.query.safeParse(Object.fromEntries(url.searchParams));
      if (!q.success) {
        const issue = q.error.issues[0];
        return json(res, { error: issue?.path.length ? `${issue.path.join('.')}: ${issue.message}` : (issue?.message ?? 'invalid query') }, 400);
      }
    }
    if (route.body) {
      const b = route.body.safeParse(body);
      if (!b.success) {
        const issue = b.error.issues[0];
        return json(res, { error: issue?.path.length ? `${issue.path.join('.')}: ${issue.message}` : (issue?.message ?? 'invalid body') }, 400);
      }
    }

    const ctx: ApiRequestContext = {
      req,
      res,
      url,
      query: url.searchParams,
      body,
      token: given,
      who,
      json: (data, status = 200, headers = {}) => {
        if (res.writableEnded) return;
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(data));
      },
    };
    try {
      const out = await route.handler(ctx);
      if (out !== undefined && !res.writableEnded) {
        if (out && typeof out === 'object' && 'body' in out && 'status' in out && typeof (out as { status?: unknown }).status === 'number') {
          const typed = out as { status: number; headers?: Record<string, string>; body: unknown };
          res.writeHead(typed.status, { 'content-type': 'application/json', ...typed.headers });
          res.end(JSON.stringify(typed.body));
        } else {
          json(res, out, 200);
        }
      }
    } catch (e) {
      this.plugins?.fail(pluginId, `api:${route.method} ${route.path}`, e);
      if (!res.headersSent) json(res, { error: 'plugin error' }, 500);
      else if (!res.writableEnded) res.destroy();
    }
  }

  /** GET with the owner's token in `Authorization: Bearer` (or a plugin token verifier on `/events`). */
  private async read(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const given = bearer(req) ?? '';
    let streamAuth: { pluginId: string; principal: TokenPrincipal; verifier: TokenVerifier } | undefined;
    if (!same(this.token, given)) {
      // A plugin token reads /events only: the client names its verifier (only that one sees the
      // token), and a verifier with no filterEvent is never granted the stream (fail closed).
      const kindHeader = req.headers['x-angelia-token-kind'];
      const kind = url.searchParams.get('token_kind') ?? (Array.isArray(kindHeader) ? kindHeader[0] : kindHeader);
      if (url.pathname === '/events' && this.plugins && given && kind) {
        const verified = await this.plugins.verifyTokenEntry(kind, given, req);
        if (verified?.verifier.filterEvent) streamAuth = verified;
      }
      if (!streamAuth) return json(res, { error: 'bad token: reads take the owner\'s token' }, 403);
    }
    const key = url.searchParams.get('key') ?? '';
    const d = this.d;
    switch (url.pathname) {
      case '/status': return d.status ? json(res, d.status()) : json(res, { error: 'not found' }, 404);
      case '/profiles': return d.profiles ? json(res, d.profiles()) : json(res, { error: 'not found' }, 404);
      case '/permissions': return d.permissions ? json(res, { permissions: d.permissions() }) : json(res, { error: 'not found' }, 404);
      case '/notify': return d.notices ? json(res, { rows: d.notices(Math.min(Number(url.searchParams.get('limit')) || 50, 1000)) }) : json(res, { error: 'not found' }, 404);
      case '/jobs': {
        if (!d.jobs) return json(res, { error: 'not found' }, 404);
        const page = d.jobs(url.searchParams.get('profile') ?? '');
        return page === undefined ? json(res, { error: 'no such profile' }, 404) : json(res, page);
      }
      case '/instructions':
      case '/files':
      case '/file':
      case '/memory':
      case '/skills':
      case '/skill':
      case '/capabilities': {
        const views: Record<string, ((profile: string, arg: string) => unknown) | undefined> = {
          '/instructions': d.instructions, '/files': d.files, '/file': d.file, '/memory': d.memory, '/skills': d.skills, '/skill': d.skill, '/capabilities': d.capabilities,
        };
        const fn = views[url.pathname];
        if (!fn) return json(res, { error: 'not found' }, 404);
        const arg = url.pathname === '/skill' ? url.searchParams.get('name') ?? '' : url.searchParams.get('path') ?? '';
        let page: unknown;
        try { page = fn(url.searchParams.get('profile') ?? '', arg); }
        catch (e) {
          if (e instanceof FileError) return json(res, { error: e.message }, e.status);
          throw e;
        }
        return page === undefined ? json(res, { error: 'no such profile' }, 404) : json(res, page);
      }
      case '/sessions':
        if (!d.sessions) return json(res, { error: 'not found' }, 404);
        if (!d.routed(key)) return json(res, { error: 'not a routed chat' }, 404);
        return json(res, d.sessions(key));
      case '/history': {
        if (!d.history) return json(res, { error: 'not found' }, 404);
        if (!d.routed(key)) return json(res, { error: 'not a routed chat' }, 404);
        const limit = Number(url.searchParams.get('limit') ?? '') || undefined;
        let page: unknown;
        try { page = await d.history(key, url.searchParams.get('session') ?? undefined, limit, url.searchParams.get('before') ?? undefined); }
        catch (e) {
          // A CLI that could not give the history (orchestrator HistoryError): said, not shown as empty.
          const status = typeof (e as { status?: unknown }).status === 'number' ? (e as { status: number }).status : 500;
          return json(res, { error: publicMessage(e) }, status);
        }
        return page === undefined ? json(res, { error: 'this chat has no session with that id' }, 404) : json(res, page);
      }
      case '/events': {
        if (!d.events) return json(res, { error: 'not found' }, 404);
        if (key && !d.routed(key)) return json(res, { error: 'not a routed chat' }, 404);
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(': angelia events\n\n');
        // A client that stops reading is cut off rather than buffered for: it reconnects and reads
        // what it missed from /history.
        const write = (chunk: string) => { if (res.writableLength > STREAM_MAX_BUFFER) res.destroy(); else res.write(chunk); };
        // A plugin-token client: filters run as events come, but write in event order (one chain per connection).
        let inOrder: Promise<void> = Promise.resolve();
        const off = d.events((e) => {
          if (key && e.key !== key) return;
          if (streamAuth) {
            const auth = streamAuth, plugins = this.plugins!;
            const verdict = plugins.filterEvent(auth, e);
            inOrder = inOrder.then(() => verdict).then((allow) => {
              if (!plugins.isActive(auth.pluginId)) { res.destroy(); return; }
              if (allow && !res.destroyed) write(`data: ${JSON.stringify(e)}\n\n`);
            });
            return;
          }
          write(`data: ${JSON.stringify(e)}\n\n`);
        });
        const ping = setInterval(() => write(': ping\n\n'), PING_MS);
        req.on('close', () => { off(); clearInterval(ping); });
        return;
      }
    }
    return json(res, { error: 'not found' }, 404);
  }
}

export { API_SOCKET } from '../../instance/instance.js';

/** What a failed request says to its client. A system error (EACCES, ENOENT…) carries a path, and with
 *  it the user's name: a client, possibly a phone, gets a fixed line instead. */
export function publicMessage(e: unknown): string {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return `a file could not be read (${code})`;
  return (e as Error | undefined)?.message ?? 'internal error';
}

/** A `source` label on /send and /send-media: this long at most, printable, trimmed, and never the
 *  characters the agent's preface frames a label with (`[`, `]`, `·`). */
export const SOURCE_MAX = 60;
/** Labels only the daemon gives: the owner's token says `owner`, a peer is its profile, and Angelia's
 *  own lines are `angelia`. A chat's own token may not claim them. */
export const SOURCE_RESERVED = /^(owner|angelia|profile)\b/i;
/** The label as given, trimmed; undefined when none was given; null when it is not a label. */
export function sourceLabel(v: unknown): string | undefined | null {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > SOURCE_MAX || /[\p{C}[\]·]/u.test(s)) return null;
  return s;
}

/** The token of one chat's agent: stable across restarts, so a tmux pane that outlives the daemon
 *  keeps a working one, and worthless for any other chat. `epoch`: the chat's counter
 *  (core/session/epochs.ts), a key of its own; 0 gives the token as it was before there was one. */
export function sessionToken(owner: string, key: string, epoch = 0): string {
  return createHmac('sha256', epoch ? createHmac('sha256', owner).update(`angelia-epoch:${epoch}`).digest() : owner).update(`angelia-session:${key}`).digest('base64url');
}

/** The token in `Authorization: Bearer`, or undefined when the header is absent. */
function bearer(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  return typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
}

/** `files` of a /turn: paths, or `{ path, from }` for a copy the app made of a file picked at `from`.
 *  Null when the field is not that. */
function attachFiles(v: unknown): AttachFile[] | null {
  if (!Array.isArray(v) || !v.length || v.length > TURN_FILES_MAX) return null;
  const out: AttachFile[] = [];
  for (const f of v) {
    if (typeof f === 'string' && f) out.push({ path: f });
    else if (f && typeof f === 'object' && typeof f.path === 'string' && f.path && (f.from === undefined || (typeof f.from === 'string' && f.from))) out.push({ path: f.path, ...(f.from !== undefined ? { from: f.from as string } : {}) });
    else return null;
  }
  return out;
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The owner's token: read, or made on the first start. An existing file is put back to mode 600 if
 *  something widened it; `onWiden` hears about it. */
export function loadOrMintToken(path: string, onWiden?: (mode: number) => void): string {
  if (existsSync(path)) {
    const mode = statSync(path).mode & 0o777;
    if (mode !== 0o600) { chmodSync(path, 0o600); onWiden?.(mode); }
    const t = readFileSync(path, 'utf8').trim();
    if (t) return t;
  }
  const t = randomBytes(24).toString('base64url');
  writeFileSync(path, t + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
  return t;
}

export function readApiToken(path: string): string | undefined {
  try { return readFileSync(path, 'utf8').trim() || undefined; } catch { return undefined; }
}

/**
 * Clear the way for the socket. A file left by a daemon that died is removed; a socket that answers
 * belongs to a daemon that is still running, and taking it over would cut that one off. The path
 * must fit a socket address (104 bytes on macOS).
 */
/** A group's id from its name or number: /etc/group, then (macOS) Directory Services. Throws when unknown. */
export function groupId(group: string): number {
  if (/^\d+$/.test(group)) return Number(group);
  try {
    for (const line of readFileSync('/etc/group', 'utf8').split('\n')) {
      const f = line.split(':');
      if (f[0] === group && /^\d+$/.test(f[2] ?? '')) return Number(f[2]);
    }
  } catch { /* not every system keeps it there */ }
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('/usr/bin/dscl', ['.', '-read', `/Groups/${group}`, 'PrimaryGroupID'], { encoding: 'utf8', timeout: 5000 });
      const m = /PrimaryGroupID:\s*(\d+)/.exec(out);
      if (m) return Number(m[1]);
    } catch { /* below */ }
  }
  throw new Error(`turn_origin.socket.group: no group named ${group}`);
}

export async function claimSocket(path: string, socketOnly = false): Promise<void> {
  if (Buffer.byteLength(path) > 100) throw new Error(`the API socket path is too long for a socket (${path}); use a shorter ANGELIA_STATE_DIR`);
  if (!existsSync(path)) return;
  // `socketOnly`: a path from the table (turn_origin.socket.path) may name a file that is not ours to remove (L1).
  if (socketOnly && !lstatSync(path).isSocket()) throw new Error(`${path} exists and is not a socket; turn_origin.socket.path must name a socket`);
  const live = await new Promise<boolean>((resolve) => {
    const s = connect(path);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
  if (live) throw new Error(`another daemon answers on ${path}`);
  unlinkSync(path);
}

function json(res: ServerResponse, o: unknown, status = 200): void { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); }

/** A request body over this is refused (413). */
export const BODY_MAX = 256 * 1024;

/** A body the client got wrong: not JSON, not an object, too large. */
class BodyError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function readJson(req: IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; if (size > BODY_MAX) { reject(new BodyError(`body too large (at most ${BODY_MAX / 1024} KB)`, 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      let v: unknown;
      try { v = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { return reject(new BodyError('bad json', 400)); }
      if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(new BodyError('the body must be a JSON object', 400));
      resolve(v as Record<string, any>);
    });
    req.on('error', reject);
  });
}

/** What /send and /send-media say of the messages made, where the platform named them: their ids and
 *  the least delivered status among them (`sent`: handed over, no ack yet; `acked`: the server took it). */
function delivery(made: Sent[]): { ids?: string[]; status?: DeliveryStatus } {
  const ids = made.flatMap((s) => (s.id ? [s.id] : []));
  const st = made.map((s) => s.status).filter((x): x is DeliveryStatus => !!x);
  return { ...(ids.length ? { ids } : {}), ...(st.length ? { status: worstStatus(st) } : {}) };
}
