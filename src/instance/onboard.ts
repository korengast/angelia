import { cleanName } from '../core/types.js';
import { NewProfileError } from '../core/new-profile.js';
import type { NewProfileOption } from '../core/orchestrator.js';
import { idsOn } from '../core/members.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument, YAMLSeq } from 'yaml';
import { loadConfig, expandHome } from './config/load.js';
import type { Config, Profile, Route } from './config/schema.js';
import { rolesOn } from './config/roles.js';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { INSTANCE_DIR, buildSkeleton, commitFlags, initRepo, isRepo, profilesDir, workspaceDir } from './instance.js';
import { backupConfig, DAEMON_LOCK_WAIT_MS, instructionFile, withTableLock } from './init.js';
import { wantsTmux, type NoTmux } from './new-tmux.js';
import { tmuxState, type TmuxState } from '../brain/tui-launch.js';
import { builtinVoiceTools } from '../voice/setup.js';
import { planProfile, refreshFloors } from '../capabilities/compile.js';
import type { Platform } from '../core/types.js';
import { beyond, tablePath, pendingRefusal, writeAccepted } from './accepted.js';

/**
 * A new profile for a chat nobody routed yet (`defaults.unmatched: onboard`).
 *
 * The daemon does the mechanical part, the same way every time: a folder, a starter instruction
 * file, a profile and a route in the table, the profile's capabilities compiled. What the chat is
 * for is not something code can know, so the rest is the agent's first job, steered by the
 * onboarding prompt. The prompt ships with Angelia and an owner may replace it (onboard.prompt).
 */

/** The prompt used when onboard.prompt is not set. */
export const DEFAULT_PROMPT = fileURLToPath(new URL('../../prompts/onboarding.md', import.meta.url));

/** Every backend Angelia runs reads CLAUDE.md. */
const INSTRUCTIONS = 'CLAUDE.md';

/** A profile name from the chat's own name, unique in the table and on disk. Non-Latin names stay as they are. */
export function profileName(chatName: string | undefined, chat: string, taken: (n: string) => boolean): string {
  const fromName = (chatName ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const base = fromName || `chat-${chat.replace(/\D/g, '').slice(-6) || 'new'}`;
  let n = base;
  for (let k = 2; taken(n); k++) n = `${base}-${k}`;
  return n;
}

/** The prompt text: the leading comment dropped, the placeholders filled. */
export function onboardingPrompt(file: string, vars: Record<string, string>): string {
  const raw = readFileSync(file, 'utf8').replace(/^\s*<!--[\s\S]*?-->\s*/, '');
  return raw.replace(/\{(profile|folder|instructions|chat_name|chat)\}/g, (_, k: string) => vars[k] ?? '').trim();
}

/** Added to the onboarding prompt, the shipped one or an owner's own, while roles are on (Q: whose chat is it). */
export const ROLE_PROMPT = `Before anything else, ask one question: is this chat for the owner, or for customers (people who are not the owner)?
- For the owner: nothing to change; go on with the setup.
- For customers: finish the setup with the owner first, and write your whole instruction file for the people who will write here, because once the chat is theirs you cannot edit your instructions. Leave nothing private in the folder: whoever writes here can ask you to read it out. Then tell the owner to send /role customer in this chat. Until the owner does, only the owner can talk to you. You cannot send that command yourself. After it you have no shell and no outside tools unless the owner grants them, so do not plan on them in the instructions.`;

/** The starter file says setup is unfinished, so a later turn without the prompt still knows. */
export function starterFile(name: string): string {
  return instructionFile(name, builtinVoiceTools())
    + '\nThis chat is still being set up. Until this file says what the chat is for, your first job is to find out from the owner and write it here.\n';
}

export interface OnboardOpts {
  /** The routing table on disk. It is edited, then loaded again to check it. */
  table: string;
  /** The daemon's live config: the new profile and route are added to it, so no restart is needed. */
  cfg: Config;
  platform: Platform;
  chat: string;
  chatName?: string;
  /** The owner who asked for it with `angelia profile new`, as they write (a lid the table may name by
   *  phone): an owner of the new chat too. The group is that owner's and the bot's alone, so it needs no
   *  mention unless the onboard: block says so. */
  owner?: string;
  instance?: string;
  self?: (profile: string) => string;
  now?: Date;
  /** Is there a tmux for its panes? Default: looked for and asked its version. */
  tmux?: () => TmuxState;
}

export interface Onboarded {
  name: string; folder: string; prompt: string;
  /** What happened in git, in words. It settles after the new chat's first reply can go out: a push
   *  to a slow remote must not hold that reply, nor any other chat. Never rejects. */
  git?: Promise<string>;
  /** Set when tmux is missing or too old, so the profile runs in print mode. */
  noTmux?: NoTmux;
}

export function onboardChat(o: OnboardOpts): Onboarded {
  return withTableLock(o.table, 'onboarding', () => onboardLocked(o));
}

/** Where the onboard: block puts new profile folders. */
const rootOf = (cfg: Config, instance: string): string => cfg.onboard?.folder ? resolve(expandHome(cfg.onboard.folder)) : profilesDir(instance);

/** The onboarding prompt of a new profile's first turn. */
function firstPrompt(cfg: Config, name: string, folder: string, chat: string, chatName?: string): string {
  const ob = cfg.onboard;
  const prompt = onboardingPrompt(ob?.prompt ? resolve(expandHome(ob.prompt)) : DEFAULT_PROMPT, {
    profile: name, folder, instructions: INSTRUCTIONS, chat, chat_name: chatName ? cleanName(chatName, 80) : 'no name',
  });
  return rolesOn(cfg) ? `${prompt}\n\n${ROLE_PROMPT}` : prompt;
}

/** What the orchestrator's `newProfile` option is (`angelia profile new`): one object for the daemon and its tests. */
export function newProfileWiring(o: { table: string; cfg: Config; instance: string; self?: (profile: string) => string; after?: (profile: string) => Promise<void>; tmux?: () => TmuxState }): NewProfileOption {
  return {
    check(name) {
      if (!o.cfg.onboard) throw new NewProfileError(400, 'a new profile takes its settings from the onboard: block in the routing table, and there is none (angelia guide onboard)', 'onboard');
      let disk: Config, pending: string | undefined;
      try { disk = loadConfig(o.table); pending = pendingRefusal(disk, o.instance); } catch (e) { throw new NewProfileError(400, `the routing table does not load: ${(e as Error).message.split('\n')[0]}`, 'table'); }
      if (pending) throw new NewProfileError(400, `the routing table is not the accepted one: ${pending}`, 'table');
      const profile = profileName(name, '', () => false);
      if (Object.hasOwn(o.cfg.profiles, profile) || Object.hasOwn(disk.profiles, profile) || existsSync(join(rootOf(o.cfg, o.instance), profile))) throw new NewProfileError(400, `the name is taken: a profile or a folder ${profile} exists`, 'taken');
      return profile;
    },
    async make(chat, name, owner) {
      const made = onboardChat({ table: o.table, cfg: o.cfg, platform: 'whatsapp', chat, chatName: name, owner, instance: o.instance, self: o.self, tmux: o.tmux });
      await o.after?.(made.name);
      return made;
    },
    // The table does not say why a profile is in print mode: it is so for want of tmux when the owner's
    // settings ask for tmux mode and there is still none.
    noTmux(profile) {
      const p = o.cfg.profiles[profile], state = p?.backend === 'claude-code' && !p.tui && wantsTmux(o.cfg) ? (o.tmux ?? tmuxState)() : 'ok';
      return state === 'ok' ? undefined : state;
    },
    prompt(profile, chat, name) {
      const of = (cfg: Config) => firstPrompt(cfg, profile, o.cfg.profiles[profile].cwd, `whatsapp:${chat}`, name);
      // The profile is live: an onboard.prompt that cannot be read any more must not stop its first turn.
      try { return of(o.cfg); } catch { return of({ ...o.cfg, onboard: o.cfg.onboard && { ...o.cfg.onboard, prompt: undefined } }); }
    },
  };
}

function onboardLocked(o: OnboardOpts): Onboarded {
  const ob = o.cfg.onboard;
  if (!ob) throw new Error('no onboard: block in the routing table');
  const instance = o.instance ?? INSTANCE_DIR;
  const root = rootOf(o.cfg, instance);
  // In the workspace, a new profile is versioned from its first minute: the repo is made if missing.
  const ws = ob.folder ? undefined : workspaceDir(instance);
  // Local git only, once per instance; the timeout keeps a stuck hook or lock from holding the daemon.
  if (ws && !isRepo(ws)) { buildSkeleton([], instance); initRepo(ws, (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 })); }
  const name = profileName(o.chatName, o.chat, (n) => n in o.cfg.profiles || existsSync(join(root, n)));
  const folder = join(root, name);

  // Built on the table as it stands, so that table must be the accepted one (accepted.ts).
  const pending = pendingRefusal(loadConfig(o.table), instance);
  if (pending) throw new Error(`not onboarding: ${pending}`);
  const doc = parseDocument(readFileSync(o.table, 'utf8'));
  // With roles, a new profile is the owner's until the owner says the chat is for customers (/role
  // customer), whatever role is the default: it has full access, so nobody else talks to it yet.
  const roles = rolesOn(o.cfg);
  // No anchors (&a1 / *a1) when two fields hold the same list: the table stays plain to read and edit.
  const plain = { aliasDuplicateObjects: false };
  // Claude Code: in tmux, unless the owner chose print mode or tmux is not here. Written either way, so the
  // table says which. The key means nothing to another CLI.
  const { tui: _, ...fields } = ob.profile, want = wantsTmux(o.cfg);
  const state = want ? (o.tmux ?? tmuxState)() : 'ok', tui = want && state === 'ok';
  doc.setIn(['profiles', name], doc.createNode({ ...fields, ...(roles ? { role: 'owner' } : {}), ...(want === undefined ? {} : { tui }), cwd: folder }, plain));
  const route: Record<string, unknown> = { platform: o.platform, chat: o.chat, profile: name };
  const mention = ob.mention ?? (o.owner ? 'any' : undefined);
  if (mention) route.mention = mention;
  const listed = idsOn(ob.owners, o.platform);
  const owners = o.owner && !listed.includes(o.owner) ? [...listed, o.owner] : listed;
  route.owners = owners;
  if (!roles) route.allow_from = ob.allow_from ?? owners;
  const routes = doc.get('routes', true);
  if (!(routes instanceof YAMLSeq)) throw new Error(`${o.table}: routes is not a list`);
  const node = doc.createNode(route, { ...plain, flow: true });
  node.commentBefore = ` Onboarded ${(o.now ?? new Date()).toISOString().slice(0, 10)}${o.chatName ? ` from "${o.chatName.replace(/\s+/g, ' ')}"` : ''}.`;
  routes.add(node);

  // Everything that can fail and changes nothing goes first: once the table is committed, nothing may throw.
  const prompt = firstPrompt(o.cfg, name, folder, `${o.platform}:${o.chat}`, o.chatName);
  mkdirSync(root, { recursive: true });
  // Not recursive: a folder someone else made since profileName looked is refused, never taken or removed.
  mkdirSync(folder);
  let done: { profile: Profile; route: Route };
  try { done = commitTable(o, { instance, name, folder, doc }); } catch (e) {
    // The table was put back, so the name is free for the next try. If it could not be, it still names the
    // folder, and a table whose folder is gone does not load.
    if (!(e instanceof NotPutBack)) rmSync(folder, { recursive: true, force: true });
    throw e;
  }
  o.cfg.profiles[name] = done.profile;
  o.cfg.routes.push(done.route);
  return { name, folder, prompt, ...(state !== 'ok' ? { noTmux: state } : {}), ...(ws ? { git: commitProfile(ws, name, `Onboard ${name}`) } : {}) };
}

/** A failed onboarding whose table could not be put back: the new profile is still in it. */
class NotPutBack extends Error {}

/** The starter file, the table with the new profile and route, its rules, and the accepted record. Throws
 *  with the old table back in place, or a NotPutBack. */
function commitTable(o: OnboardOpts, { instance, name, folder, doc }: { instance: string; name: string; folder: string; doc: ReturnType<typeof parseDocument> }): { profile: Profile; route: Route } {
  writeFileSync(join(folder, INSTRUCTIONS), starterFile(name));
  // The table is only replaced by a version that loads; a failure puts the old one back.
  const backup = backupConfig(o.table, o.now);
  let others: { undo(): void } | undefined;
  try {
    // These options write an untouched table back byte for byte (checked on a real one), so the owner's
    // own layout survives: only the new profile and route are new text.
    writeFileSync(o.table, doc.toString({ lineWidth: 0, flowCollectionPadding: false }));
    const fresh = loadConfig(o.table);
    // Only the new profile and route may differ from the accepted table: anything else came in between.
    const extra = beyond(instance, fresh, [tablePath('profiles', name), tablePath('routes', `${o.platform}:${o.chat}`)]);
    if (extra.length) throw new Error(`not onboarding: the routing table changed while it was written (${extra.join('; ')})`);
    const profile = fresh.profiles[name], route = fresh.routes.find((r) => r.profile === name && r.chat === o.chat)!;
    // An agent must not start before its deny rules are written, so a failure here undoes the route
    // too. Every profile is compiled, capabilities or not: the floor keeps its file tools off
    // Angelia's own secrets, and for grok the same step writes the self block.
    const plan = planProfile(fresh, name, { self: o.self, stateDir: instance });
    if (plan.conflicts.length) throw new Error(`capabilities for ${name}: ${plan.conflicts.join('; ')}`);
    plan.apply({ waitMs: DAEMON_LOCK_WAIT_MS });
    // Every other profile's floor names the new one (its folder; its agy folder, without which an agy
    // profile refuses to start): those deny rules are added before the route goes live (review M2).
    // A short wait for the compile lock, as for the plan above: the wait blocks every chat (review fix C2).
    others = refreshFloors(fresh, [name], instance, undefined, { waitMs: DAEMON_LOCK_WAIT_MS });
    // The last step that can fail: from here on the profile is there.
    writeAccepted(fresh, instance);
    return { profile, route };
  } catch (e) {
    // What a later step left behind goes back too: the other profiles' rules for a profile not made.
    try { others?.undo(); } catch { /* the first error is the one to say */ }
    try { copyFileSync(backup, o.table); } catch (back) { throw new NotPutBack(`${(e as Error).message}; and the table was not put back from ${backup}: ${(back as Error).message}`); }
    throw e;
  }
}

/** One commit with the new folder only, pushed when the workspace has a remote (the owner chose one;
 *  angelia init offers it). A failed push leaves the commit in place for the next push.
 *  `quietIfNone`: a folder with nothing new is no commit and says 'nothing to commit' (a profile
 *  connected to a chat); without it, every word as onboarding always had them. */
export async function commitProfile(ws: string, name: string, message: string, o: { quietIfNone?: boolean } = {}): Promise<string> {
  // This runs inside the daemon: off the event loop, and a remote that does not answer is given up on.
  const git = async (args: string[]) => (await run('git', args, { cwd: ws, encoding: 'utf8', timeout: 20_000 })).stdout;
  try {
    await git(['add', '--', join('profiles', name)]);
    if (o.quietIfNone) {
      try { await git(['diff', '--cached', '--quiet', '--', join('profiles', name)]); return 'nothing to commit'; } catch { /* staged changes: commit them */ }
    }
    await git([...commitFlags(ws), 'commit', '-q', '-m', message, '--', join('profiles', name)]);
    if (!(await git(['remote'])).trim()) return 'committed';
    try { await git(['push', '-q', 'origin', 'HEAD']); return 'committed and pushed'; }
    catch (e) { return `committed, not pushed: ${firstLine(e)}`; }
  } catch (e) {
    return `not committed: ${firstLine(e)}`;
  }
}

const run = promisify(execFile);

/** execFile's error says "Command failed: git …" first and the reason on a later line; a timeout says neither. */
function firstLine(e: unknown): string {
  const err = e as Error & { killed?: boolean; stderr?: string };
  if (err.killed) return 'git did not answer in 20 seconds';
  return (err.stderr?.trim() || err.message).split('\n')[0];
}
