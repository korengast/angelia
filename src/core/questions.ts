import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { effectiveProfile, type Config, type Profile, type Route } from '../instance/config/schema.js';
import type { Inbound, Platform } from './types.js';
import { cleanText, isGroupChat, parseSessionKey, rowBackend } from './types.js';
import { withOverrides, type SessionMap } from './session/map.js';
import { AskError, claudeAskArgv, codexAskArgv, fileAnswer, piAskArgv, piSessionFile, runAsk, textAnswer, type AskReader } from '../brain/ask.js';
import { gatePath, piPolicy, piSandboxed } from '../brain/pi.js';
import { profileCacheDir } from '../brain/cache.js';
import { profileBin } from '../brain/index.js';
import { placedPermissions } from '../capabilities/compile.js';
import type { ChildEnv } from './env.js';
import { agentText } from './envelope.js';
import type { ResolvedRoute } from '../plugin/types.js';
import { GroupMembers, platformOwners } from './members.js';

/** Questions (`angelia ask`) one chat answers at the same time; each is a CLI process. */
const ASK_MAX = 2;
/** Questions answered at the same time across all chats. */
const ASK_TOTAL = 4;

/** What the read-only question runner needs of the orchestrator. */
export interface QuestionHost {
  cfg: Config;
  map: SessionMap;
  opts: {
    stateDir?: string;
    launchGuard?: (profile: string, start?: boolean) => string[];
    selfPrompt?: (profileName: string) => string;
  };
  chatKey(key: string): string | undefined;
  routeOf(i: Inbound): ResolvedRoute | undefined;
  profileName(key: string): string | undefined;
  peerAllowed(kind: 'ask' | 'turn', from: string, to: string): string | undefined;
  binFor(profile: Profile): string | undefined;
  childEnv(profileName?: string): ChildEnv;
  notify(key: string, text: string): Promise<void>;
  /** A group's people, from its platform's adapter (Sender.people). */
  people(platform: Platform, chat: string): Promise<string[] | undefined> | undefined;
  log(line: string): void;
}

/** Where questions keep their work files: under compiled/, which every profile's deny floor closes.
 *  Emptied on first use in a process, so a daemon that died mid-question leaves nothing behind. */
const cleared = new Set<string>();
function askRoot(stateDir: string): string {
  const root = join(stateDir, 'compiled', 'ask');
  if (!cleared.has(root)) { rmSync(root, { recursive: true, force: true }); cleared.add(root); }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

/** Read-only questions (`angelia ask`): forked one-shot copies that never touch the chat's queue. */
export class Questions {
  /** Every question being answered, to stop at shutdown. */
  private readonly running = new Set<AbortController>();
  /** Questions being answered per chat (`ask`), each in its own read-only copy. */
  private readonly asking = new Map<string, number>();

  /** Who is in a group, for the line a question leaves there. */
  private readonly members: GroupMembers;

  constructor(private readonly h: QuestionHost) {
    this.members = new GroupMembers((p, chat) => this.h.people(p, chat));
  }

  /**
   * Read-only question for a routed chat (`angelia ask`). Runs a one-shot copy of the chat's active
   * session outside its queue, so a busy chat answers right away, a long question does not make chat
   * wait behind a long turn, and the copy changes nothing the turn could trip on. At most ASK_MAX at
   * once per chat and ASK_TOTAL in all. The chat hears one line only where nobody but the
   * instance's owners reads it (heard()); anywhere else the question stays in the log, so one
   * profile's topic does not reach other people.
   */
  async ask(key: string, text: string, fromKey?: string, signal?: AbortSignal): Promise<string> {
    // Counted on the chat the key reaches: a made-up thread on a chat-wide route is the same chat.
    const canon = this.h.chatKey(key);
    if (!canon) throw new AskError('not a routed chat', 404);
    if (fromKey && this.h.chatKey(fromKey) === canon) throw new AskError('ask another chat; your own session is you', 400);
    const k = parseSessionKey(key);
    const sender = fromKey ? `profile ${this.h.profileName(fromKey) ?? '?'} (${fromKey})` : 'the owner, from this machine';
    const i: Inbound = { ...k, sender: fromKey ? 'profile' : 'local', senderName: sender, text: cleanText(text), isGroup: isGroupChat(k.platform, k.chat), mentioned: true, media: [] };
    const route = this.h.routeOf(i)!;
    const profile = effectiveProfile(this.h.cfg.profiles[route.profile], route);
    if (fromKey) {
      const no = this.h.peerAllowed('ask', fromKey, key);
      if (no) throw new AskError(no, 403);
    }
    // Grok Build cannot be held read-only by its flags (measured 2026-10-04): later, in an OS sandbox.
    if (profile.backend === 'grok') throw new AskError('asking a grok profile is not supported yet; give it a task with angelia turn', 501);
    // agy has no fork of a conversation: --conversation and session/resume both write into the
    // chat's own, and its subagents run tools unasked (ADR 0017), so no read-only copy is held.
    if (profile.backend === 'agy') throw new AskError(`profile ${route.profile} cannot answer here now`, 501, 'an agy profile takes no questions: agy cannot fork the chat\'s conversation into a read-only copy');
    const bin = this.h.binFor(profile);
    if (!bin) throw new AskError(`profile ${route.profile} cannot answer here now`, 502, `${profileBin(profile)} not installed`);
    // A copy of the session starts here: a real start (launchGuard).
    const refused = this.h.opts.launchGuard?.(route.profile, true) ?? [];
    if (refused.length) throw new AskError(`profile ${route.profile} cannot answer here now`, 409, refused.join('; '));
    if ((this.asking.get(canon) ?? 0) >= ASK_MAX) throw new AskError(`this chat is already answering ${ASK_MAX} questions; ask again in a minute`, 429);
    if (this.running.size >= ASK_TOTAL) throw new AskError(`${ASK_TOTAL} questions are being answered already; ask again in a minute`, 429);
    const row = this.h.map.getActive(canon);
    const sameBackend = !row || rowBackend(row, profile.backend) === profile.backend;
    const effective = row && sameBackend ? withOverrides(profile, row) : profile;
    const session = row?.started && sameBackend ? row.id : undefined;
    const system = this.h.opts.selfPrompt?.(route.profile);
    // No capability secrets: the copy has no shell to use them with.
    const env = this.h.childEnv().env;
    // Work files of a copy (Codex's answer, pi's fork of the session) go in the state folder, which
    // every agent's rules close: never temp, where any sandboxed agent may read a transcript copy.
    const state = this.h.opts.stateDir ?? join(homedir(), '.angelia');
    let argv: string[], read: AskReader | undefined;
    const work = mkdtempSync(join(askRoot(state), 'q-'));
    try {
      if (profile.backend === 'codex') {
        // A project .codex/config.toml merges with these overrides (measured: it can open a writable
        // folder) and its MCP servers are not switched off here; the chat itself checks it at start.
        if (existsSync(join(profile.cwd, '.codex', 'config.toml'))) throw new AskError(`profile ${route.profile} cannot answer here now`, 409, 'a project .codex/config.toml');
        // Other profiles' cache folders stay closed, as for the chat's own agent (codex.ts start()).
        const cache = dirname(profileCacheDir(state, 'codex', route.profile));
        const out = join(work, 'answer.txt');
        try { argv = codexAskArgv(effective, session, bin, system, [...placedPermissions(profile.cwd).deny, `Read(${cache})`, `Edit(${cache})`], out); }
        catch (e) { throw e instanceof AskError ? e : new AskError(`profile ${route.profile} cannot answer here now`, 502, (e as Error).message); }
        read = fileAnswer(out);
      } else if (profile.backend === 'pi') {
        const file = session ? piSessionFile(session) : undefined;
        // A chat with a session whose file cannot be found would be answered blind: say so instead.
        if (session && !file) throw new AskError(`profile ${route.profile} cannot answer here now`, 409, 'its pi session file was not found');
        argv = piAskArgv(effective, file ? { file, into: join(work, 'fork') } : undefined, bin, system, gatePath());
        // The gate in plan mode: reads only, held to the profile's deny rules (in its sandbox, if any),
        // and, as for the chat's own agent, the other profiles' caches closed.
        const policy = piPolicy({ ...profile, permission_mode: 'plan' }, piSandboxed(profile) ? profileCacheDir(state, 'pi', route.profile) : undefined);
        Object.assign(env, { ANGELIA_PI_POLICY: JSON.stringify(policy) });
        if (policy.sandbox) delete env.SSH_AUTH_SOCK;
        read = textAnswer;
      } else {
        argv = claudeAskArgv(effective, session, bin, system);
      }
    } catch (e) {
      rmSync(work, { recursive: true, force: true });
      if (e instanceof AskError && e.detail) this.h.log(`ask failed key=${canon} ${e.message}: ${e.detail}`);
      throw e;
    }
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    this.running.add(stop);
    this.asking.set(canon, (this.asking.get(canon) ?? 0) + 1);
    this.h.log(`ask key=${canon} from=${fromKey ?? 'owner'} session=${row?.started ? row.id.slice(0, 8) : 'fresh'}`);
    try {
      const answer = await runAsk(argv, profile.cwd, env, agentText(i, false), undefined, stop.signal, read);
      if (fromKey) {
        // Format characters (bidi overrides, zero-width) out, cut by character, never mid-emoji.
        const short = Array.from(new Intl.Segmenter().segment(i.text.replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim()), (g) => g.segment);
        const line = `📨 ${this.h.profileName(fromKey) ?? 'another profile'} asked: ${short.length > 80 ? `${short.slice(0, 79).join('')}…` : short.join('')} (answered)`;
        // Not awaited: a group's member lookup and a paced outbox must not hold the answer.
        void this.heard(k, route).then((yes) => (yes ? this.h.notify(canon, line) : this.h.log(`ask note skipped key=${canon} reason=${i.isGroup ? 'group-not-owners-only' : 'dm-not-owner'}`)))
          .catch((e) => this.h.log(`ask note failed key=${canon} ${(e as Error).message}`));
      }
      return answer;
    } catch (e) {
      if (e instanceof AskError && e.detail) this.h.log(`ask failed key=${canon} ${e.message}: ${e.detail}`);
      throw e;
    } finally {
      rmSync(work, { recursive: true, force: true });
      signal?.removeEventListener('abort', onAbort);
      this.running.delete(stop);
      const n = (this.asking.get(canon) ?? 1) - 1;
      if (n > 0) this.asking.set(canon, n); else this.asking.delete(canon);
    }
  }

  /**
   * May the chat hear that a question was asked? Only where nobody but the instance's owners reads
   * it: a DM whose chat id (the person's id, without the platform's suffix) is one of the instance's
   * or the route's owners, or a group whose every person is one (GroupMembers, asked of the
   * platform). A chat nobody can place stays quiet.
   */
  private async heard(k: { platform: Platform; chat: string }, route: Pick<ResolvedRoute, 'owners'>): Promise<boolean> {
    const owners = platformOwners(this.h.cfg, k.platform, route);
    if (!isGroupChat(k.platform, k.chat)) return owners.includes(k.chat.replace(/@.*$/, ''));
    return this.members.ownersOnly(k.platform, k.chat, owners);
  }

  /** Is every person in this group one of its owners (platformOwners, as heard() counts them)? From
   *  what is kept, without waiting (GroupMembers.ownersOnlyNow); false when not known. */
  ownersOnlyNow(platform: Platform, chat: string, route?: Route): boolean {
    return this.members.ownersOnlyNow(platform, chat, platformOwners(this.h.cfg, platform, route));
  }

  /** Ask the platform who is in a group now, in the background. */
  warm(platform: Platform, chat: string): void {
    this.members.warm(platform, chat);
  }

  /** A group's people changed (an adapter heard a join or a leave): forget what was kept of them.
   *  No chat: every group of the platform. */
  forget(platform: Platform, chat?: string): void {
    if (chat === undefined) this.members.forgetAll(platform);
    else this.members.forget(platform, chat);
  }

  /** A message in a group: from anyone but an owner, the group's kept members are forgotten, since
   *  that person may have joined in a way no adapter told. */
  spoke(i: Pick<Inbound, 'platform' | 'chat' | 'sender' | 'isGroup'>, route?: Route): void {
    if (!i.isGroup) return;
    const owners = platformOwners(this.h.cfg, i.platform, route);
    if (!owners.includes(i.sender)) this.members.forget(i.platform, i.chat);
  }

  abortAll(): void {
    for (const a of this.running) a.abort();
  }
}
