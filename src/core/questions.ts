import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { homedir } from 'node:os';
import { effectiveProfile, type Config, type Profile, type Route } from '../instance/config/schema.js';
import type { Inbound, Platform } from './types.js';
import { cleanText, isGroupChat, parseSessionKey, rowBackend } from './types.js';
import { withOverrides, type SessionMap } from './session/map.js';
import { AskError, ASK_KILL_MS, ASK_NOTE, claudeAskArgv, codexAskArgv, fileAnswer, grokAnswer, grokAskArgv, grokAskSandbox, grokHome, grokSessionFolder, piAskArgv, piSessionFile, runAsk, sandboxedArgv, textAnswer, type AskReader } from '../brain/ask.js';
import { memoryRuns } from './memory/settings.js';
import { sandboxProblemAsync } from '../brain/pi-gate.js';
import { tmuxSocketPath } from '../brain/tmux.js';
import { gatePath, piPolicy, piSandboxed } from '../brain/pi.js';
import { profileCacheDir } from '../brain/cache.js';
import { profileBin } from '../brain/index.js';
import { agentDenyRules, placedPermissions, stateOpenPaths } from '../capabilities/compile.js';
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
 *  Emptied at the daemon's start (Questions.recover). */
function askRoot(stateDir: string): string {
  const root = join(stateDir, 'compiled', 'ask');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

/** Empty the work files' folder, and remove every grok fork named in a marker (forkMark): a daemon
 *  that died mid-question leaves nothing behind. */
function clearAsks(stateDir: string): void {
  const marks = join(stateDir, 'compiled', 'ask-forks');
  let names: string[] = [];
  try { names = readdirSync(marks); } catch { /* none */ }
  for (const n of names) {
    // Only a fork's own folder: a UUID name, one level below a project folder in grok's sessions.
    // Kept marked when the remove fails, so the next start tries again.
    try {
      const fork = readFileSync(join(marks, n), 'utf8').trim();
      if (forkPath(fork) && basename(fork) === n) rmSync(fork, { recursive: true, force: true });
      rmSync(join(marks, n), { force: true });
    } catch { /* tried again at the next start */ }
  }
  rmSync(join(stateDir, 'compiled', 'ask'), { recursive: true, force: true });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Is this a grok fork's folder: absolute, a UUID name, in `<grok home>/sessions/<project>/`? */
export function forkPath(p: string): boolean {
  if (!isAbsolute(p) || p !== normalize(p) || !UUID.test(basename(p))) return false;
  return basename(dirname(dirname(p))) === 'sessions' && dirname(p) !== dirname(dirname(p));
}

/** Name a grok fork's folder in a marker until it is removed: a daemon stopped mid-question removes
 *  it at its next start (clearAsks). Returns the marker's remover. */
function forkMark(stateDir: string, fork: string): () => void {
  const marks = join(stateDir, 'compiled', 'ask-forks');
  mkdirSync(marks, { recursive: true, mode: 0o700 });
  const mark = join(marks, basename(fork));
  writeFileSync(mark, `${fork}\n`, { mode: 0o600 });
  return () => rmSync(mark, { force: true });
}

/** One run's argv and what it leaves (Questions.build). `prompt`: what goes on stdin. */
interface Built { argv: string[]; read: AskReader | undefined; prompt: string; work: string; leftover?: string; unmark?: () => void }

/** Read-only questions (`angelia ask`): forked one-shot copies that never touch the chat's queue. */
export class Questions {
  /** Every question being answered, to stop at shutdown. */
  private readonly running = new Set<AbortController>();
  /** Every one-shot run (oneShot), to stop at shutdown. Apart from `running`: a memory run takes no
   *  question's place in ASK_TOTAL. */
  private readonly oneShots = new Set<AbortController>();
  /** Questions being answered per chat (`ask`), each in its own read-only copy. */
  private readonly asking = new Map<string, number>();
  /** The questions being answered per chat, for GET /turn-origin (kind ask). */
  private readonly asked = new Map<string, { id: string; kind: 'ask'; sender: string; chat: string; at: string }[]>();

  /** The questions being answered now from a copy of this chat's session. */
  inFlight(key: string): { id: string; kind: 'ask'; sender: string; chat: string; at: string }[] {
    const canon = this.h.chatKey(key);
    return canon ? [...(this.asked.get(canon) ?? [])] : [];
  }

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
    // Counted before the argv is built: building may wait (grok's sandbox check), and a question
    // started meanwhile must see this one in the limits.
    const stop = new AbortController();
    this.running.add(stop);
    this.asking.set(canon, (this.asking.get(canon) ?? 0) + 1);
    const release = () => {
      this.running.delete(stop);
      const n = (this.asking.get(canon) ?? 1) - 1;
      if (n > 0) this.asking.set(canon, n); else this.asking.delete(canon);
    };
    let built: Built;
    try { built = await this.build(route.profile, profile, effective, session, system, undefined, agentText(i, false), env, state); }
    catch (e) {
      release();
      if (e instanceof AskError && e.detail) this.h.log(`ask failed key=${canon} ${e.message}: ${e.detail}`);
      throw e;
    }
    const { argv, read, prompt } = built;
    const onAbort = () => stop.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const entry = { id: randomUUID(), kind: 'ask' as const, sender: fromKey ? `profile ${this.h.profileName(fromKey) ?? '?'}` : 'owner (this machine)', chat: fromKey ?? canon, at: new Date().toISOString() };
    let list = this.asked.get(canon);
    if (!list) this.asked.set(canon, list = []);
    list.push(entry);
    this.h.log(`ask key=${canon} from=${fromKey ?? 'owner'} session=${row?.started ? row.id.slice(0, 8) : 'fresh'}`);
    try {
      const answer = await runAsk(argv, profile.cwd, env, prompt, undefined, stop.signal, read);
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
      // Bookkeeping first: a failed remove below must not keep the question counted (a 429 for good).
      signal?.removeEventListener('abort', onAbort);
      release();
      const left = (this.asked.get(canon) ?? []).filter((x) => x !== entry);
      if (left.length) this.asked.set(canon, left); else this.asked.delete(canon);
      this.cleanup(built);
    }
  }

  /**
   * One fresh run of a profile's own CLI in its folder, with no tools at all, for Angelia's memory
   * (notes and dreams): no session, no fork, no self prompt, no note, no chat told. The answer is
   * plain text; Angelia checks and writes the files itself. `o.model`, when set, in place of the
   * profile's model (and router). agy cannot run one: it has no session-less copy.
   */
  async oneShot(profileName: string, prompt: string, o: { model?: string; timeoutMs?: number } = {}): Promise<string> {
    const base = this.h.cfg.profiles[profileName];
    if (!base) throw new AskError(`no profile ${profileName}`, 404);
    if (base.backend === 'agy') throw new AskError(`profile ${profileName} cannot run a one-shot copy`, 501, 'agy has no run without tools');
    // Only a CLI whose run with no tools was measured (MEMORY_BACKENDS): chat text in the prompt must not reach a shell.
    if (!memoryRuns(base.backend)) throw new AskError(`profile ${profileName} cannot run a one-shot copy`, 501, `a ${base.backend} run is not proven to have no tools`);
    if (!this.h.binFor(base)) throw new AskError(`profile ${profileName} cannot run now`, 502, `${profileBin(base)} not installed`);
    // A real start of the CLI, as for a question (launchGuard).
    const refused = this.h.opts.launchGuard?.(profileName, true) ?? [];
    if (refused.length) throw new AskError(`profile ${profileName} cannot run now`, 409, refused.join('; '));
    const effective = o.model ? { ...base, model: o.model, router: undefined } : base;
    // No capability secrets: the run has no tools to use them with.
    const env = this.h.childEnv().env;
    const state = this.h.opts.stateDir ?? join(homedir(), '.angelia');
    const fail = (e: unknown) => { if (e instanceof AskError && e.detail) this.h.log(`oneshot failed profile=${profileName} ${e.message}: ${e.detail}`); return e; };
    // Held before the build (grok's awaits), so a shutdown meanwhile reaches it: runAsk then refuses.
    const stop = new AbortController();
    this.oneShots.add(stop);
    let built: Built;
    try { built = await this.build(profileName, base, effective, undefined, undefined, '', prompt, env, state); } catch (e) { this.oneShots.delete(stop); throw fail(e); }
    try {
      return await runAsk(built.argv, base.cwd, env, built.prompt, o.timeoutMs, stop.signal, built.read);
    } catch (e) {
      throw fail(e);
    } finally {
      this.oneShots.delete(stop);
      this.cleanup(built);
    }
  }

  /**
   * The argv of one run for a profile's CLI, and what it leaves to remove: the per-backend part of
   * ask() and oneShot(). `profile` holds the backend, folder and rules; `effective` the model and
   * effort the argv carries. `tools` '': no tools at all (oneShot), and no ASK_NOTE. On a throw the
   * work folder and any fork marker are already removed.
   */
  private async build(name: string, profile: Profile, effective: Profile, session: string | undefined, system: string | undefined, tools: string | undefined, prompt: string, env: NodeJS.ProcessEnv, state: string): Promise<Built> {
    let argv: string[], read: AskReader | undefined;
    /** What the copy leaves behind that is not in `work`: grok's fork of the session. */
    let leftover: string | undefined, unmark: (() => void) | undefined;
    const bin = this.h.binFor(profile)!;
    const work = mkdtempSync(join(askRoot(state), 'q-'));
    try {
      // A run with no tools (oneShot, Memory) is measured on Claude Code only (memoryRuns): never built for another CLI.
      if (tools === '' && profile.backend !== 'claude-code') throw new AskError(`profile ${name} cannot run a one-shot copy`, 501, `a ${profile.backend} run is not proven to have no tools`);
      if (profile.backend === 'codex') {
        // A project .codex/config.toml merges with these overrides (measured: it can open a writable
        // folder) and its MCP servers are not switched off here; the chat itself checks it at start.
        if (existsSync(join(profile.cwd, '.codex', 'config.toml'))) throw new AskError(`profile ${name} cannot answer here now`, 409, 'a project .codex/config.toml');
        // Other profiles' cache folders stay closed, as for the chat's own agent (codex.ts start()).
        const cache = dirname(profileCacheDir(state, 'codex', name));
        const out = join(work, 'answer.txt');
        try { argv = codexAskArgv(effective, session, bin, system, [...placedPermissions(profile.cwd).deny, `Read(${cache})`, `Edit(${cache})`], out); }
        catch (e) { throw e instanceof AskError ? e : new AskError(`profile ${name} cannot answer here now`, 502, (e as Error).message); }
        read = fileAnswer(out);
      } else if (profile.backend === 'pi') {
        const file = session ? piSessionFile(session) : undefined;
        // A chat with a session whose file cannot be found would be answered blind: say so instead.
        if (session && !file) throw new AskError(`profile ${name} cannot answer here now`, 409, 'its pi session file was not found');
        argv = piAskArgv(effective, file ? { file, into: join(work, 'fork') } : undefined, bin, system, gatePath());
        // The gate in plan mode: reads only, held to the profile's deny rules (in its sandbox, if any),
        // and, as for the chat's own agent, the other profiles' caches closed.
        const policy = piPolicy({ ...profile, permission_mode: 'plan' }, piSandboxed(profile) ? profileCacheDir(state, 'pi', name) : undefined);
        Object.assign(env, { ANGELIA_PI_POLICY: JSON.stringify(policy) });
        if (policy.sandbox) delete env.SSH_AUTH_SOCK;
        read = textAnswer;
      } else if (profile.backend === 'grok') {
        // Its flags do not hold it read-only (measured 2026-10-04: plan mode wrote a file, and the
        // shell, subagents and X search stayed), so the whole process runs in macOS's sandbox.
        if (process.platform !== 'darwin') throw new AskError(`profile ${name} cannot answer here now`, 501, 'a grok copy runs only in macOS\'s sandbox');
        const grok = grokHome(env);
        // grok may key the folder by the resolved path when cwd is a link: the one that has the session.
        let keyed = profile.cwd;
        // A fresh copy: the OS gives grok the resolved path, so its fork goes under that key.
        if (!session) { try { keyed = realpathSync(profile.cwd); } catch { /* as written */ } }
        else if (!existsSync(join(grokSessionFolder(grok, keyed), session))) {
          try { const real = realpathSync(profile.cwd); if (existsSync(join(grokSessionFolder(grok, real), session))) keyed = real; } catch { /* as written */ }
        }
        const folder = grokSessionFolder(grok, keyed);
        if (session && !existsSync(join(folder, session))) throw new AskError(`profile ${name} cannot answer here now`, 409, 'its grok session folder was not found');
        const fork = randomUUID();
        // A fresh copy's session folder is made here: inside, only the fork's own folder is writable.
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        leftover = join(folder, fork);
        unmark = forkMark(state, leftover);
        // The other profiles' caches closed, as for their own agents (grok has none of its own).
        const deny = [...agentDenyRules(this.h.cfg, name, state), `Read(${join(state, 'cache')}/**)`, `Edit(${join(state, 'cache')}/**)`];
        const sb = grokAskSandbox(deny, { grok, cwd: keyed, session, fork, work, sockets: [tmuxSocketPath()], tmuxDirs: [...new Set([dirname(tmuxSocketPath()), `/private/tmp/tmux-${process.getuid?.() ?? 0}`])], closed: { dir: state, open: [...stateOpenPaths(this.h.cfg, name, state), profile.cwd, ...profile.add_dirs] } });
        const problem = await sandboxProblemAsync(sb);
        if (problem) throw new AskError(`profile ${name} cannot answer here now`, 502, problem);
        // The question goes in a file, not on argv, where any process on the machine could read it.
        // grok reads its self prompt from the profile's CLAUDE.md; the note comes first in the prompt.
        const file = join(work, 'prompt.txt');
        writeFileSync(file, `${ASK_NOTE}\n\n${prompt}`, { mode: 0o600 });
        prompt = '';
        argv = sandboxedArgv(sb, grokAskArgv(effective, session, fork, bin, file, grok));
        delete env.SSH_AUTH_SOCK;
        const tmp = join(work, 'tmp');
        mkdirSync(tmp, { mode: 0o700 });
        Object.assign(env, { TMPDIR: tmp });
        read = grokAnswer;
      } else {
        argv = claudeAskArgv(effective, session, bin, system, tools);
      }
    } catch (e) {
      rmSync(work, { recursive: true, force: true });
      unmark?.();
      throw e;
    }
    return { argv, read, prompt, work, leftover, unmark };
  }

  /** Remove what a run left: its work folder and grok's fork. Never throws. */
  private cleanup(b: Built): void {
    // A process of the copy's group can still write here: a failed remove is logged, never thrown
    // over the answer. The work folder is under compiled/ and emptied at the next start.
    try { rmSync(b.work, { recursive: true, force: true }); } catch (e) { this.h.log(`ask work not removed: ${(e as Error).message}`); }
    if (b.leftover) {
      // A process of the copy's group may outlive it until the SIGKILL (runAsk) and write the fork
      // again: removed once more after that, and only then unmarked.
      const fork = b.leftover, done = b.unmark;
      try { rmSync(fork, { recursive: true, force: true }); } catch (e) { this.h.log(`ask fork not removed yet: ${(e as Error).message}`); }
      // Not unmarked on a failure: the next start tries again. A throw here would end the daemon.
      setTimeout(() => { try { rmSync(fork, { recursive: true, force: true }); done?.(); } catch (e) { this.h.log(`ask fork not removed: ${(e as Error).message}`); } }, ASK_KILL_MS + 1000).unref();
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

  /** The same, asked of the platform when it is not known. */
  ownersOnly(platform: Platform, chat: string, route?: Route): Promise<boolean> {
    return this.members.ownersOnly(platform, chat, platformOwners(this.h.cfg, platform, route));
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

  /** What a daemon stopped mid-question left behind: the work files and the grok forks it was
   *  answering in (clearAsks). Run once at start, before any question. */
  recover(): void {
    clearAsks(this.h.opts.stateDir ?? join(homedir(), '.angelia'));
  }

  /** Stop every question being answered (shutdown). */
  abortAll(): void {
    for (const a of [...this.running, ...this.oneShots]) a.abort();
  }
}
