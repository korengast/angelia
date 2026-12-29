import { closeSync, constants, fstatSync, readFileSync, readdirSync, realpathSync, statSync, existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, relative, resolve, join } from 'node:path';
import { parse } from 'yaml';
import { connectorMode, droppedConnectorNote, droppedConnectors } from '../../capabilities/resolve.js';
import type { z } from 'zod';
import { Config, Profile, effectiveProfile, hasBackend, permissionPolicy } from './schema.js';
import { checkable } from '../../core/permission-rules.js';
import { runsCommands } from '../../core/permission-digest.js';
import { expandHome, isInside, openNoFollow } from '../../core/paths.js';
import { isGroupChat } from '../../core/types.js';
import { EVERYONE } from '../../core/router/gate.js';
import { handoffDefault } from '../../core/handoff.js';
import { idleHours } from '../../core/idle-reset.js';
import { memoryFor, memoryOn, memoryRuns } from '../../core/memory/settings.js';
import { MAX_LESSON_LINES, lessonLines, lintMemory } from '../../core/memory/lessons.js';
import { routerConfigWarning } from '../../brain/native-router.js';
import { offerableRule } from '../../core/always.js';
import { expandRoles, overRole, rolesOn, withRole } from './roles.js';

export class ConfigError extends Error {}

/** Can someone who is not an owner talk to the agent on this route? A named or open allow list, or a DM
 *  whose own user is no owner (dm_owner: false). */
function othersTalk(r: Config['routes'][number]): boolean {
  if (r.allow_from.some((x) => x === EVERYONE || !r.owners.includes(x))) {
    // In a DM, `*` is its one user: an owner's own DM stays the owner's.
    return isGroupChat(r.platform, r.chat) || (r.dm_owner === false && !r.owners.includes(r.chat.replace(/@.*$/, '')) && !r.owners.includes(r.chat));
  }
  return false;
}

/** Is this a DM whose own user the table says is no owner? To the rules about groups it is one: somebody
 *  else writes there. */
const strangersDm = (r: Config['routes'][number]): boolean => !isGroupChat(r.platform, r.chat) && othersTalk(r);

/** A rule a customer profile may approve with no unsafe_ok: it names one MCP tool or one web site. */
const narrowRule = (rule: string): boolean => rule !== 'WebSearch' && offerableRule(rule);

/** The load rules of a role (docs/plans/roles.md, section 5). Throws the first one broken. */
function checkRoles(cfg: Config): void {
  if (cfg.onboard?.profile.role === 'admin') throw new ConfigError('onboard.profile.role: a new profile never starts as admin; give one profile that role by name');
  cfg.routes.forEach((r, i) => {
    const p = cfg.profiles[r.profile];
    if (!p?.role) return;
    const where = `routes[${i}] (${r.platform} ${r.chat})`;
    if (p.role === 'admin' && r.allow_from.includes(EVERYONE)) throw new ConfigError(`${where}: the profile ${r.profile} is admin, which can change every other profile, so it is never open to everyone (allow_from: "*"). List who may in allow_from, or give this chat another profile`);
    if (p.role !== 'customer') return;
    const backend = effectiveProfile(p, r).backend;
    if (backend !== 'claude-code') throw new ConfigError(`${where}: the profile ${r.profile} is customer, which runs on claude-code only: ${backend} does not hold its limits (no shell, a sandbox around every command)`);
    if (!othersTalk(r)) return;
    if (p.permission_mode === 'bypassPermissions') throw new ConfigError(`${where}: the profile ${r.profile} is customer, and bypassPermissions would let anyone who writes there run anything. A sandbox does not count: on Linux it does not hold in that mode`);
    const pol = permissionPolicy(p);
    if (pol.default === 'approve') throw new ConfigError(`${where}: the profile ${r.profile} is customer, so permissions: approve (every request approved at once) is refused, with unsafe_ok too. List the exact tools under permissions.approve`);
    if (!pol.approve.length || p.unsafe_ok) return;
    const wide = pol.approve.filter((x) => !narrowRule(x));
    if (wide.length) throw new ConfigError(`${where}: the profile ${r.profile} is customer, and ${wide.join(', ')} approves more than one tool or one web site. Name exact tools (mcp__server__tool) or sites (WebFetch(domain:example.com)), or set unsafe_ok: true on the profile`);
    if (!p.sandbox || pol.default !== 'refuse') throw new ConfigError(`${where}: the profile ${r.profile} is customer, and approve rules there need sandbox: true and a permissions default of refuse, or unsafe_ok: true`);
  });
  for (const [name, p] of Object.entries(cfg.profiles)) if (p.role === 'customer' && p.backend !== 'claude-code') throw new ConfigError(`profiles.${name}: a customer profile runs on claude-code only: ${p.backend} does not hold its limits (no shell, a sandbox around every command)`);
}

/** Legal, and worth saying: what a role leaves open, and what a table set over it. */
function roleWarnings(cfg: Config): string[] {
  const out: string[] = [];
  cfg.routes.forEach((r, i) => {
    const p = cfg.profiles[r.profile];
    if (!p?.role) return;
    const where = `routes[${i}] (${r.platform} ${r.chat})`;
    if (p.role !== 'customer') {
      const named = isGroupChat(r.platform, r.chat) || strangersDm(r) ? r.allow_from.filter((x) => x !== EVERYONE && !r.owners.includes(x)) : [];
      if (named.length) out.push(`${where}: ${named.join(', ')} may talk to ${r.profile}, which is ${p.role}: full access with nothing asked. They can have it do anything you can`);
    } else if (othersTalk(r)) {
      const pol = permissionPolicy(p);
      if (pol.approve.length) out.push(`${where}: anyone who writes there can have ${r.profile} use ${pol.approve.join(', ')} with nobody asked`);
    }
  });
  for (const [name, p] of Object.entries(cfg.profiles)) {
    if (!p.role) continue;
    if (p.role === 'customer' && !p.sandbox) out.push(`profiles.${name}: customer with sandbox: false: nothing but the CLI's own rules keeps its commands inside its folder`);
    const over = overRole(p);
    if (over.length) out.push(`profiles.${name}: role ${p.role}, with its own ${over.join(', ')}`);
  }
  if (cfg.onboard?.allow_from && rolesOn(cfg)) out.push('onboard.allow_from is not used for a profile with a role: a new profile starts as owner, with full access, so only owners can talk to it until it is made a customer profile (/role customer)');
  return out;
}

/** Legal but risky combinations. Printed by check-config and logged by the daemon; never fatal. */
export function configWarnings(cfg: Config, workspace?: string): string[] {
  const out: string[] = [];
  cfg.routes.forEach((r, i) => {
    const p = cfg.profiles[r.profile];
    if (!p) return;
    const where = `routes[${i}] (${r.platform} ${r.chat})`;
    const groupish = isGroupChat(r.platform, r.chat);
    if (groupish && p.shell && !r.owners.length) out.push(`${where}: shell: true on a group route with no owners: /sh is refused for everyone there`);
    // What the role of a full-access profile says, where by default only owners talk: nothing to point out.
    if (groupish && r.mention === 'any' && !((p.role === 'owner' || p.role === 'admin') && !othersTalk(r))) out.push(`${where}: mention: any in a group: every message goes to the agent`);
    const everyone = r.allow_from.includes(EVERYONE);
    if (groupish && everyone) out.push(`${where}: allow_from: "*", so every member of this group can talk to the agent and steer it within ${p.permission_mode}: reading your files, and anything its approvals let through${p.isolated ? '' : `. It can also message your other profiles; set isolated: true on ${r.profile} unless it needs them`}. A list of numbers is safer than "*"`);
    if (groupish && !everyone && !r.allow_from.length && !r.owners.length) out.push(`${where}: no owners and no allow_from: nobody in this group can talk to the agent`);
    if (r.backend !== undefined || r.tui !== undefined || r.model !== undefined || r.effort !== undefined || r.router !== undefined || r.bin !== undefined) {
      const eff = effectiveProfile(p, r);
      if (r.tui && eff.backend !== 'claude-code') out.push(`${where}: tui: true is Claude Code only and is ignored by ${eff.backend}`);
      if (r.router !== undefined) {
        const rw = routerConfigWarning(eff.backend, r.router);
        if (rw) out.push(`${where}: ${rw}`);
      }
      if (r.backend === 'pi' && !eff.model) out.push(`${where}: backend pi with no model uses pi's own default provider, which may be one with no login here; set model: provider/model`);
      if (r.backend && r.backend !== 'claude-code' && p.chrome) out.push(`${where}: chrome: true on profile ${r.profile} is Claude Code only and is ignored by ${r.backend}`);
      const pol = permissionPolicy(p);
      const rules = [...pol.refuse, ...pol.ask, ...pol.approve];
      if (r.backend && r.backend !== p.backend && rules.length) {
        const blind = rules.filter((rule) => !checkable(eff.backend, rule));
        if (blind.length) out.push(`${where}: ${eff.backend} does not tell Angelia enough to check ${blind.join(', ')}: on its requests ${blind.length === 1 ? 'that rule never matches' : 'those rules never match'} and the default (${pol.default}${pol.default === 'approve' && (pol.refuse.length || pol.ask.length) ? ', asked instead while refuse or ask rules exist' : ''}) decides`);
      }
      if (rules.length && eff.backend === 'claude-code' && eff.tui && !(p.backend === 'claude-code' && p.tui)) {
        out.push(`${where}: tmux mode: a permission dialog the hook did not relay (one read off the screen) cannot be checked against the rules and is never approved by them`);
      }
    }
  });
  for (const [name, p] of Object.entries(cfg.profiles)) {
    if (p.tui && p.backend !== 'claude-code') out.push(`profiles.${name}: tui: true is Claude Code only and is ignored by ${p.backend}`);
    if (p.backend === 'pi' && !p.model) out.push(`profiles.${name}: backend pi with no model uses pi's own default provider, which may be one with no login here; set model: provider/model`);
    if (p.chrome && p.backend !== 'claude-code') out.push(`profiles.${name}: chrome: true is Claude Code only and is ignored by ${p.backend}`);
    if (p.router !== undefined) {
      const rw = routerConfigWarning(p.backend, p.router);
      if (rw) out.push(`profiles.${name}: ${rw}`);
    }
    // It reads like protection, and protects nothing: the mode never asks, so there is nothing to refuse.
    const pol = permissionPolicy(p);
    const rules = [...pol.refuse, ...pol.ask, ...pol.approve];
    if (p.permission_mode === 'bypassPermissions' && !p.permissions && p.permission_prompts === 'deny') out.push(`profiles.${name}: permission_prompts: deny with bypassPermissions refuses nothing: that mode never asks. Pick a mode that asks (default or acceptEdits) for deny to refuse those requests`);
    else if (p.permission_mode === 'bypassPermissions' && (pol.default !== 'ask' || rules.length)) out.push(`profiles.${name}: permissions with bypassPermissions decides nothing: that mode never asks, so no request reaches the default or the rules. Pick a mode that asks (default or acceptEdits) for them to decide`);
    const commands = p.late_yes.filter(runsCommands);
    if (commands.length) out.push(`profiles.${name}: late_yes names ${commands.join(', ')}, but a tool that runs commands never has a late yes: what it does depends on the folder the shell is in by then`);
    // A rule the backend's requests do not carry enough to check never matches there: it neither
    // refuses nor approves; the default decides (and approve all asks instead, when refuse or ask rules exist).
    const blind = rules.filter((r) => !checkable(p.backend, r));
    if (blind.length) out.push(`profiles.${name}: ${p.backend} does not tell Angelia enough to check ${blind.join(', ')}: on its requests ${blind.length === 1 ? 'that rule never matches' : 'those rules never match'} and the default (${pol.default}${pol.default === 'approve' && (pol.refuse.length || pol.ask.length) ? ', asked instead while refuse or ask rules exist' : ''}) decides`);
    if (rules.length && p.backend === 'claude-code' && p.tui) out.push(`profiles.${name}: tmux mode: a permission dialog the hook did not relay (one read off the screen) cannot be checked against the rules and is never approved by them`);
  }
  out.push(...roleWarnings(cfg));
  const used = new Set(cfg.routes.map((r) => r.profile));
  for (const name of Object.keys(cfg.profiles)) {
    // Dead config is not harmless: it reads like a live grant, and the day a route is added back
    // nobody rereads what the profile allows.
    if (!used.has(name)) out.push(`profiles.${name}: no route names it, so nothing reaches it — delete it, or add the route it is waiting for`);
  }
  for (const [name, c] of Object.entries(cfg.capabilities)) {
    if ((c.kind === 'skill' || c.kind === 'directory') && !existsSync(expandHome(c.path))) out.push(`capabilities.${name}: ${c.path} does not exist`);
    // A skill is instance knowledge and belongs in the repo. A directory is usually data, which stays out.
    if (c.kind === 'skill' && workspace && !isInside(c.path, workspace)) out.push(`capabilities.${name}: the skill lives outside the workspace (${c.path}), so it is not in git and does not move with the instance; move it to _capabilities/skills/${name}/ and write path: _capabilities/skills/${name} (angelia guide capabilities)`);
  }
  let memoryOnAny = false;
  for (const [name, p] of Object.entries(cfg.profiles)) {
    const m = memoryFor(cfg.defaults, p);
    if (!memoryOn(m)) continue;
    memoryOnAny = true;
    // Memory skips an agy profile (it cannot run a one-shot copy); a config error would block the daemon start.
    // The profile's own backend, as at runtime: a route on agy does not stop the profile's memory.
    if (p.backend === 'agy') out.push(`profiles.${name}: memory: agy cannot run a one-shot copy of a session, so Memory skips this profile; turn memory off for it`);
    else if (!memoryRuns(p.backend)) out.push(`profiles.${name}: memory: a ${p.backend} run is not proven to have no tools, so Memory skips this profile (Claude Code only); turn memory off for it`);
    const mine = cfg.routes.filter((r) => r.profile === name);
    // No owner id can be verified: every chat line reads as `member`, and the dream never writes a lesson.
    if (!mine.some((r) => r.owners.length) && !cfg.onboard?.owners.length && !cfg.turn_origin?.owners.length) {
      out.push(`profiles.${name}: memory: no route of this profile lists owners, and onboard.owners and turn_origin.owners are empty, so no chat line counts as the owner's and the dream writes no lesson; add the owner's id to the route's owners`);
    }
    // Memory is one store per profile: what the owner says in a DM reaches files a group open to everyone loads.
    // Any chat where someone who is not an owner talks (as the approve check judges a route), next to any other chat.
    const open = mine.filter((r) => r.allow_from.includes(EVERYONE) || r.allow_from.some((x) => !r.owners.includes(x)) || (!isGroupChat(r.platform, r.chat) && r.owners.length > 0 && !r.owners.includes(String(r.chat))));
    if (mine.length > 1 && open.length) {
      out.push(`profiles.${name}: memory: this profile serves more than one chat, and in ${open.map((r) => `${r.platform} ${r.chat}`).join(', ')} people who are not owners talk to it; its memory files load in every chat, so they can ask for what was said in the others; give that chat a profile of its own, or turn memory off`);
    }
    if (m.dream_prompt) {
      const file = resolve(p.cwd, m.dream_prompt);
      if (!isInside(file, p.cwd)) out.push(`profiles.${name}: memory.dream_prompt ${m.dream_prompt} is outside the profile folder; Memory will not read it`);
      else {
        // The same open as the runtime (Memory.dreamPrompt): no link on any part below the profile folder, a plain file with one name.
        let why: string | undefined;
        try {
          const fd = openNoFollow(join(realpathSync(p.cwd), relative(p.cwd, file)), constants.O_RDONLY);
          try { const st = fstatSync(fd); if (!st.isFile() || st.nlink > 1) why = 'not'; } finally { closeSync(fd); }
        } catch (e) { why = (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'not'; }
        if (why === 'missing') out.push(`profiles.${name}: memory.dream_prompt ${m.dream_prompt} does not exist in the profile folder`);
        else if (why) out.push(`profiles.${name}: memory.dream_prompt ${m.dream_prompt} is not a plain file (a link, a linked folder on its path, or a folder); Memory will not read it`);
      }
    }
    if (m.shared_lessons) {
      const f = resolve(p.cwd, expandHome(m.shared_lessons));
      if (!existsSync(dirname(f))) out.push(`profiles.${name}: memory.shared_lessons ${m.shared_lessons}: its folder does not exist; the dream cannot move lessons there`);
    }
    if (m.dream) for (const w of lintMemory(join(p.cwd, 'memory'))) out.push(`profiles.${name}: memory: ${w}`);
    if (m.dream) {
      let names: string[] = [];
      try { names = readdirSync(join(p.cwd, 'memory')); } catch { /* none */ }
      if (names.includes('MEMORY.md') && names.includes('index.md')) out.push(`profiles.${name}: memory/ has both MEMORY.md and index.md; MEMORY.md is the index, and the dream leaves out each block for index.md: merge them into one`);
    }
    try {
      const st = lstatSync(join(p.cwd, 'memory', 'lessons.md'));
      const n = st.isFile() ? lessonLines(readFileSync(join(p.cwd, 'memory', 'lessons.md'), 'utf8')) : 0;
      if (n > MAX_LESSON_LINES) out.push(`profiles.${name}: memory/lessons.md has ${n} lines, over ${MAX_LESSON_LINES}; the dream may change it but not add to it: merge or archive old lessons by hand`);
    } catch { /* none */ }
    const bytes = memoryBytes(p.cwd);
    if (bytes > m.max_bytes) out.push(`profiles.${name}: memory/ holds ${bytes} bytes of markdown, over max_bytes ${m.max_bytes}; the dream stops: shrink memory/ by hand or raise max_bytes`);
  }
  if (memoryOnAny) {
    const home = homedir();
    const agents = join(home, 'Library', 'LaunchAgents');
    const old = [join(home, '.config', 'systemd', 'user', 'angelia-dream.timer')];
    try { for (const f of readdirSync(agents)) if (f.includes('angelia-dream')) old.push(join(agents, f)); } catch { /* no folder */ }
    for (const f of old) if (existsSync(f)) out.push(`${f}: an old angelia-dream timer is still installed; with Memory on it dreams twice, so remove it`);
  }
  for (const [name, p] of Object.entries(cfg.profiles)) for (const w of selfDenyWarnings(name, p.cwd)) out.push(w);
  for (const k of removed.get(cfg) ?? []) out.push(`${k}: ${REMOVED_NOTE}`);
  const nd = cfg.defaults.notify;
  if (nd.daily_cap > 100) out.push(`defaults.notify.daily_cap: ${nd.daily_cap}: that many messages to other numbers a day may get the number banned by WhatsApp`);
  if (nd.gap_seconds < 5) out.push(`defaults.notify.gap_seconds: ${nd.gap_seconds}: sends this close together may get the number banned by WhatsApp`);
  if (cfg.defaults.unmatched === 'reply') out.push('defaults.unmatched: reply answers strangers and confirms the bot is alive; drop is the quiet default');
  return out;
}

/** What check-config says beside the warnings: `connectors: all` reaches further than the table says,
 *  to what the owner connects in the Claude app later. Not a warning: it is what the owner chose. */
export function configNotes(cfg: Config): string[] {
  const out: string[] = [];
  for (const [n] of Object.entries(cfg.profiles)) {
    if (!hasBackend(cfg, n, 'claude-code') || connectorMode(cfg, n) !== 'all') continue;
    const dropped = droppedConnectors(cfg, n).map(([c]) => c);
    out.push(`profiles.${n}: connectors: all: every Claude app connector of your claude.ai account, including ones you add later in the Claude app, reaches it at its next start${dropped.length ? `; it drops ${dropped.join(', ')}` : ''}`);
    for (const [c] of droppedConnectors(cfg, n)) out.push(`profiles.${n}: ${droppedConnectorNote(c)}`);
  }
  for (const [n, p] of Object.entries(cfg.profiles)) {
    const h = idleHours(cfg.defaults, p);
    if (h > 0) out.push(`profiles.${n}: idle_new_hours ${h}: a turn after ${h} h of idle starts a new session${cfg.defaults.session_brief ? ', whose first turn gets the chat\'s last messages as a brief' : ' with no brief (defaults.session_brief: false)'}${cfg.routes.some((r) => r.profile === n && r.idle_new_hours !== undefined) ? ' (a route may set its own, below)' : ''}`);
  }
  cfg.routes.forEach((r, i) => {
    if (r.idle_new_hours === undefined || !cfg.profiles[r.profile]) return;
    const h = idleHours(cfg.defaults, cfg.profiles[r.profile], r);
    out.push(`routes[${i}] (${r.platform} ${r.chat}): idle_new_hours ${h}: ${h > 0 ? `a turn after ${h} h of idle starts a new session` : 'off for this chat'}`);
  });
  for (const [n, p] of Object.entries(cfg.profiles)) {
    const m = memoryFor(cfg.defaults, p);
    if (memoryOn(m)) out.push(`profiles.${n}: memory: notes ${m.session_notes ? 'on' : 'off'}, dream ${m.dream ? m.dream_at : 'off'}, model ${m.model || "the profile's"}`);
  }
  const hold = cfg.defaults.hold_unmatched_minutes;
  if (hold > 0) out.push(`defaults.hold_unmatched_minutes: ${hold}: the text of messages from chats no route knows (DMs, group messages that mention the bot) is kept for up to ${hold} minutes in the state folder (kept/held-unmatched.json, mode 600), and handed in when a route for the chat appears; while angelia profile new makes a group, every message of an unknown WhatsApp group is kept there until that is done`);
  const lang = cfg.defaults.language ?? 'en';
  if (lang !== 'en') out.push(`defaults.language: ${lang}: notify, jobs, permission (and the "only an owner" refusal), /stop /new /resume, stall and scheduled-turn lines in a chat whose profile sets no language are in ${lang}; every other line stays English`);
  for (const [n, p] of Object.entries(cfg.profiles)) {
    if (p.language && p.language !== lang) out.push(`profiles.${n}: language: ${p.language}: notify, jobs, permission (and the "only an owner" refusal), /stop /new /resume, stall and scheduled-turn lines in its chats are in ${p.language}; every other line stays English`);
    if (p.notify?.enabled) out.push(`profiles.${n}: notify: its agent may ask to send WhatsApp messages to up to ${p.notify.max_recipients} other numbers${p.notify.groups ? ' and to groups' : ''} at once; each goes out only after the requester's yes (at most ${p.notify.daily_cap} a day for it, ${cfg.defaults.notify.daily_cap} for the instance, ${cfg.defaults.notify.gap_seconds} s apart); ${cfg.defaults.notify.reply_hours > 0 ? `a number's replies are relayed into the chat that asked for ${cfg.defaults.notify.reply_hours} h after each send, as text Angelia never gives the agent (defaults.notify.reply_hours: 0 turns this off)` : 'replies of a number are not relayed (defaults.notify.reply_hours above 0 turns that on)'}`);
  }
  for (const [n, p] of Object.entries(cfg.profiles)) {
    if (!p.new_profiles?.enabled) continue;
    if (p.role === 'customer' || p.isolated) out.push(`profiles.${n}: new_profiles has no effect: ${p.role === 'customer' ? 'a customer' : 'an isolated'} profile may not create profiles`);
    else out.push(`profiles.${n}: new_profiles: an owner may ask its agent for a new profile with its own WhatsApp group (angelia profile new); each is made only after that owner's yes (at most ${cfg.defaults.new_profiles.daily_cap} groups a day for the instance)${cfg.onboard ? '' : '. It needs an onboard: block, and the table has none'}`);
  }
  return out;
}

/** The bytes of the .md files directly in memory/ and in memory/sessions/ of a profile folder, measured as the
 *  dream measures them: names that match `^[A-Za-z0-9._-]+\.md$`, plain files only (no link, no hard link). */
export function memoryBytes(cwd: string): number {
  let sum = 0;
  // The topic files only, as the dream measures them: the inbox and the session notes are emptied by each dream.
  for (const dir of [join(cwd, 'memory')]) {
    try {
      for (const f of readdirSync(dir)) {
        if (!/^[A-Za-z0-9._-]+\.md$/.test(f) || f.toLowerCase() === 'inbox.md') continue;
        try { const st = lstatSync(join(dir, f)); if (st.isFile() && st.nlink === 1) sum += st.size; } catch { /* gone */ }
      }
    } catch { /* no folder */ }
  }
  return sum;
}

/**
 * A deny rule in the profile's own settings that covers the profile's own folder. Seen 2026-09-22:
 * a profile moved into the instance kept `Edit(~/.angelia/**)`, written when that path was only
 * the router's state, and could no longer write its own memory. The CLI enforces the rule silently.
 */
export function selfDenyWarnings(name: string, cwd: string, home = homedir()): string[] {
  let deny: unknown;
  try { deny = JSON.parse(readFileSync(join(cwd, '.claude', 'settings.json'), 'utf8'))?.permissions?.deny; } catch { return []; }
  if (!Array.isArray(deny)) return [];
  const real = resolve(cwd);
  const out: string[] = [];
  for (const rule of deny as unknown[]) {
    const m = /^(Read|Edit)\((.+)\)$/.exec(String(rule));
    if (!m) continue;
    // Only a folder rule can cover a whole home: `x/**`, or `//x/**` in Claude's absolute form.
    const g = /^(.*?)\/?\*\*$/.exec(m[2]);
    if (!g) continue;
    // Claude's four forms: //abs is absolute, ~/x is under home, /x is from the project root (the folder
    // holding .claude/), and x or ./x from the folder it runs in: for a profile, both are its cwd.
    const r = g[1];
    const root = m[2].startsWith('//') ? resolve(r.slice(1) || '/') : r === '~' || r.startsWith('~/') ? resolve(join(home, r.slice(1))) : resolve(real, r.replace(/^\/+/, ''));
    if (isInside(real, root)) out.push(`profiles.${name}: .claude/settings.json denies ${rule}, which covers the profile's own folder ${cwd}; the agent cannot ${m[1] === 'Edit' ? 'write its own files' : 'read its own files'} there`);
  }
  return out;
}

export { expandHome };

const SECRET_MARKERS = ['.env', 'secrets'];

/**
 * Keys Angelia no longer has. Payments and fingerprint approvals were removed on 2026-09-23; a table
 * written before that still loads, so an upgrade never stops a running instance, and check-config
 * and the daemon name each leftover so it can be deleted.
 */
const REMOVED_KEYS = ['pay', 'approvals'];
const REMOVED_NOTE = 'payments and fingerprint approvals were removed from Angelia on 2026-09-23; this is ignored, delete it';
const removed = new WeakMap<Config, string[]>();

function removedKeys(raw: unknown): string[] {
  const has = (o: unknown, k: string) => !!o && typeof o === 'object' && k in o;
  const r = raw as { profiles?: Record<string, unknown>; onboard?: { profile?: unknown } } | undefined;
  const out = REMOVED_KEYS.filter((k) => has(r, k));
  for (const [name, p] of Object.entries(r?.profiles ?? {})) for (const k of REMOVED_KEYS) if (has(p, k)) out.push(`profiles.${name}.${k}`);
  for (const k of REMOVED_KEYS) if (has(r?.onboard?.profile, k)) out.push(`onboard.profile.${k}`);
  return out;
}

/**
 * The table with the removed keys taken out, as a copy. Every object in the schema is strict now, and
 * a table written before the removal must keep loading; removedKeys still reads the original to name
 * each leftover. Anything odd (an empty file, a list) comes back as it is, for Config to report.
 */
export function withoutRemoved(raw: unknown): unknown {
  const isMap = (o: unknown): o is Record<string, unknown> => !!o && typeof o === 'object' && !Array.isArray(o);
  const drop = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([k]) => !REMOVED_KEYS.includes(k)));
  if (!isMap(raw)) return raw;
  const out = drop(raw);
  if (isMap(out.profiles)) out.profiles = Object.fromEntries(Object.entries(out.profiles).map(([n, p]) => [n, isMap(p) ? drop(p) : p]));
  if (isMap(out.onboard) && isMap(out.onboard.profile)) out.onboard = { ...out.onboard, profile: drop(out.onboard.profile) };
  return out;
}

type Issue = z.ZodError['issues'][number];

/** zod names an unknown key by its parent's path and a list of keys; name each one by its full path. */
function issueText(issue: Issue, prefix: string[] = []): string {
  const path = [...prefix, ...issue.path.map(String)];
  if (issue.code === 'unrecognized_keys') return issue.keys.map((k) => `${[...path, k].join('.')}: unknown key; nothing reads it (a misspelling?)`).join('; ');
  return `${path.join('.') || '<root>'}: ${issue.message}`;
}

/** A folder that exists, or, inside Codex's or pi's sandbox, one this process may not look at: an agent
 *  that runs \`angelia profiles\` cannot stat the other profiles' folders, and that is not a broken table.
 *  Outside the sandbox an unreadable cwd stays an error (a typo under a locked folder, a macOS-protected one). */
function folderOrHidden(path: string): boolean {
  try { return statSync(path).isDirectory(); }
  catch (e) { const code = (e as NodeJS.ErrnoException).code; return !!(process.env.CODEX_SANDBOX || process.env.ANGELIA_SANDBOX) && (code === 'EPERM' || code === 'EACCES'); }
}

/**
 * Why a connector's url cannot be used, or undefined when it can. It is a pattern for Claude Code's
 * allowedMcpServers `serverUrl` (`*` matches anything), and one grant is one host: https only, a host
 * named in full (no `*` in it, no IP address), a path after it, and none of the characters that would
 * make the pattern mean something else (a space, `?`, `#`, a quote, `\`, `@`). `*` stays for the path.
 */
export function connectorUrlProblem(url: string): string | undefined {
  if (!url.startsWith('https://')) return `must start with https:// (got ${JSON.stringify(url)})`;
  if (/\s/.test(url)) return 'must not hold a space';
  const bad = /[?#"'`\\@<>]/.exec(url);
  if (bad) return `must not hold ${JSON.stringify(bad[0])}: one grant is one address pattern, with * only in its path`;
  const rest = url.slice('https://'.length);
  const host = rest.split('/')[0];
  if (!rest.includes('/')) return `needs a path after the host, such as ${url}/* (Claude Code matches the whole address)`;
  if (!host) return 'needs a host';
  if (host.includes('*')) return `the host must be named in full, with no * (got ${host}): one grant is one host`;
  const name = host.replace(/:\d+$/, '');
  if (name.startsWith('[') || /^[\d.]+$/.test(name)) return `the host must be a name, not an IP address (got ${host})`;
  const labels = name.split('.');
  if (labels.length < 2 || labels.some((l) => !/^[A-Za-z0-9-]+$/.test(l))) return `the host must be a full name, such as gmailmcp.googleapis.com (got ${host})`;
  try { new URL(url.replace(/\*/g, 'x')); } catch { return `is not an address (${url})`; }
  return undefined;
}

export function loadConfig(path: string): Config {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (e) { throw new ConfigError(`cannot read ${path}: ${(e as Error).message}`); }
  return loadConfigText(text, path);
}

/** loadConfig on text already read (`path`: where it came from, the base of relative paths): a writer
 *  that checks and edits the table reads its bytes once (instance/approve-rule.ts). */
export function loadConfigText(text: string, path: string): Config {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    throw new ConfigError(`cannot read ${path}: ${(e as Error).message}`);
  }
  let full: unknown;
  try { full = expandRoles(withoutRemoved(raw), path); } catch (e) { throw new ConfigError((e as Error).message); }
  const parsed = Config.safeParse(full);
  if (!parsed.success) throw new ConfigError(issueText(parsed.error.issues[0]));
  const cfg = parsed.data;
  removed.set(cfg, removedKeys(raw));
  for (const [name, p] of Object.entries(cfg.profiles)) {
    if (p.session_prefix === undefined && cfg.defaults.session_prefix) p.session_prefix = cfg.defaults.session_prefix;
    p.cwd = resolve(expandHome(p.cwd));
    p.add_dirs = p.add_dirs.map((d) => resolve(expandHome(d)));
    if (!folderOrHidden(p.cwd)) throw new ConfigError(`profiles.${name}.cwd: not a directory: ${p.cwd}`);
    if (p.permission_mode === 'bypassPermissions' && !p.unsafe_ok) {
      // add_dirs are as reachable to the agent as cwd is, and are often the wider grant of the two:
      // a profile whose own folder is clean can still be handed a whole home directory next to it.
      for (const dir of [p.cwd, ...p.add_dirs]) {
        const hit = SECRET_MARKERS.find((m) => existsSync(join(dir, m)));
        if (hit) {
          const where = dir === p.cwd ? 'a directory' : `${dir}, which it can also reach,`;
          throw new ConfigError(
            `profiles.${name}: bypassPermissions on ${where} containing ${hit}; set unsafe_ok: true to allow`,
          );
        }
      }
    }
  }
  if (cfg.defaults.unmatched === 'onboard' && !cfg.onboard) throw new ConfigError('defaults.unmatched: onboard needs an onboard: { owners } block');
  if (cfg.onboard) {
    // Checked now, not on the day a new chat arrives and the profile it makes fails to load.
    const t = Profile.safeParse({ ...withRole(cfg.onboard.profile, rolesOn(cfg) ? 'owner' : undefined), cwd: '/' });
    if (!t.success) throw new ConfigError(issueText(t.error.issues[0], ['onboard', 'profile']));
    if ('cwd' in cfg.onboard.profile) throw new ConfigError('onboard.profile.cwd: each new profile gets its own folder; set onboard.folder for where they go');
  }
  try { handoffDefault(cfg); } catch (e) { throw new ConfigError(`defaults.handoff: ${(e as Error).message.replace(/^defaults\.handoff names /, '')}`); }
  // The unknown profile first: the role rules below read the profile of every route.
  cfg.routes.forEach((r, i) => { if (!cfg.profiles[r.profile]) throw new ConfigError(`routes[${i}].profile: unknown profile "${r.profile}"`); });
  checkRoles(cfg);
  cfg.routes.forEach((r, i) => {
    // Every member of the group would run commands on this machine with no prompt and nothing around them.
    const p = cfg.profiles[r.profile];
    const eff = effectiveProfile(p, r);
    if (((isGroupChat(r.platform, r.chat) && r.allow_from.includes(EVERYONE)) || strangersDm(r)) && (p.permission_mode === 'bypassPermissions' || ((eff.backend === 'codex' || eff.backend === 'agy') && p.sandbox === false)) && !((p.sandbox && eff.backend === 'claude-code') || ((eff.backend === 'codex' || eff.backend === 'agy') && p.sandbox !== false))) {
      throw new ConfigError(`routes[${i}] (${r.platform} ${r.chat}): ${strangersDm(r) ? `a direct chat whose user is no owner (dm_owner: false), on the profile ${r.profile}` : `a group on the profile ${r.profile}, open to every member (allow_from: "*")`}, that runs anything without asking and without a sandbox (bypassPermissions, or Codex with sandbox: false). List who may in allow_from, or keep a sandbox: sandbox: true on Claude Code, Codex's own and agy's by default (pi's does not stop a command from asking launchd or another app to act for it, so it does not count)`);
    }
    // Approving at once in a group of other people: anyone there could have the agent do what a rule
    // passes, with no owner asked. Any approve rule or default fails the load there, unless unsafe_ok. A
    // sandbox is no way out: under one, what is still asked is mostly the way out of it.
    const pol = permissionPolicy(p);
    const open = r.allow_from.includes(EVERYONE) || r.allow_from.some((x) => !r.owners.includes(x));
    const wide = pol.default === 'approve' ? 'permissions: approve (every request approved at once)' : pol.approve.length ? `the approve rule${pol.approve.length > 1 ? 's' : ''} ${pol.approve.join(', ')}` : undefined;
    if ((isGroupChat(r.platform, r.chat) || strangersDm(r)) && open && wide && p.permission_mode !== 'bypassPermissions' && !p.unsafe_ok && p.role !== 'customer') {
      throw new ConfigError(`routes[${i}] (${r.platform} ${r.chat}): a ${strangersDm(r) ? 'direct chat' : 'group'} on the profile ${r.profile} where people other than the owners talk to the agent, with ${wide}. Any of them could have the agent do what an approve rule passes, with nobody asked. Keep approvals to chats where only owners talk (list only owners in allow_from), or set unsafe_ok: true on the profile. A sandbox does not count: under one, the requests left to approve are mostly ways out of it`);
    }
    // A route for a platform the table does not set up passes the router and has nobody to reply
    // through: the daemon crashed in reply(), and the API answered with the raw TypeError.
    if (!cfg[r.platform]) throw new ConfigError(`routes[${i}]: a ${r.platform} route, and the table has no ${r.platform}: block to send through`);
  });
  // A relative capability path is read from the table's own folder, the workspace, and never from
  // wherever the command happened to run: `_capabilities/<name>` then works on any machine.
  const base = dirname(resolve(path));
  for (const [name, c] of Object.entries(cfg.capabilities)) {
    if (c.kind !== 'connector') continue;
    const bad = connectorUrlProblem(c.url);
    if (bad) throw new ConfigError(`capabilities.${name}.url: ${bad}`);
  }
  for (const c of Object.values(cfg.capabilities)) {
    if (c.kind === 'skill' || c.kind === 'directory') c.path = resolve(base, expandHome(c.path));
    if (c.kind === 'skill' || c.kind === 'mcp') c.secrets = c.secrets.map((s) => resolve(base, expandHome(s)));
  }
  // A misspelt name in a deny list is a hole that looks like a wall, so every name must exist.
  const known = (where: string, names: string[]) => {
    for (const n of names) if (!cfg.capabilities[n]) throw new ConfigError(`${where}: unknown capability "${n}"`);
  };
  known('defaults.capabilities', cfg.defaults.capabilities);
  known('defaults.deny', cfg.defaults.deny);
  const both = cfg.defaults.capabilities.filter((n) => cfg.defaults.deny.includes(n));
  if (both.length) throw new ConfigError(`defaults: ${both.join(', ')} both given and denied`);
  for (const [name, p] of Object.entries(cfg.profiles)) {
    known(`profiles.${name}.capabilities`, p.capabilities);
    // `*`: no capability by itself, for a profile whose role gives it all of them (resolve.ts).
    known(`profiles.${name}.except`, p.role === 'admin' || p.role === 'owner' ? p.except.filter((n) => n !== '*') : p.except);
    known(`profiles.${name}.deny`, p.deny);
    const clash = p.capabilities.filter((n) => p.deny.includes(n));
    if (clash.length) throw new ConfigError(`profiles.${name}: ${clash.join(', ')} both given and denied`);
  }
  if (cfg.whatsapp) cfg.whatsapp.auth_dir = resolve(expandHome(cfg.whatsapp.auth_dir));
  return cfg;
}
