import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, lchmodSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { readPlainText } from '../core/paths.js';

/**
 * agy's copy of a profile's CLAUDE.md (the owner's decision, 2026-11-21: CLAUDE.md stays the one instructions file).
 * Measured on agy 1.5.14 (ADR 0017, E): agy reads `<cwd>/AGENTS.md` and `<cwd>/GEMINI.md`, and expands
 * only the Markdown-link form `@[x](x.md)`, never Claude's bare `@path`. So Angelia writes the file
 * itself before every start, with Claude's imports expanded.
 *
 * The name is GEMINI.md, not AGENTS.md: only agy reads GEMINI.md, while Codex reads AGENTS.md instead
 * of CLAUDE.md and pi reads it first. A generated AGENTS.md left behind after a /backend switch would
 * shadow CLAUDE.md there with a stale copy.
 */
export const AGY_INSTRUCTIONS = 'GEMINI.md';

/**
 * What agy writes into its --gemini-dir itself and Angelia cannot vet file by file, removed by the
 * daemon before an agy start when no other agy of this daemon runs on the folder (agyClearOwn), so a
 * file planted there in an earlier session does not load in the next (a static plant). With
 * `sandbox: false` that is all it stops: an agent that already runs commands as the owner can write the
 * folders again while agy starts, after the clear (persistence, not new rights; review M1). The start
 * checks builtin/ against agy's own list afterwards (agyBuiltinProblems), which finds an added file but
 * not a listed one changed in place. In the sandbox all three stay closed to the agent.
 * - `antigravity-cli/bin`: its shell helpers, which must stay writable (AGY_CLOSED_DIRS, below).
 * - `antigravity-cli/builtin`: its built-in plugins (swarm, with sidecar programs) and skills, extracted
 *   from its own binary. Measured 2026-11-29, agy 1.5.20: extracted on the first session/new or
 *   session/resume when missing, signed in or not; a file changed or added there afterwards is kept (agy
 *   compares only its `.checksum`), so a planted skill or plugin would load. Removed, agy extracts a fresh
 *   copy. In the sandbox the folder stays closed (AGY_CLOSED_DIRS): agy logs "failed to populate
 *   builtins" and starts without it.
 * - `config/projects`: agy's project registry (from 1.5.19). A project file can carry settings
 *   (auto_execution_policy, shell_setup_script, permission_grants, sandbox_mode, security_plugins: the
 *   ProjectSettings fields in agy's binary). The owner's own registry names folders, never a
 *   conversation; in the sandbox agy cannot make the folder ("failed to start projects watcher") and starts.
 */
export const AGY_CLEARED = [join('antigravity-cli', 'bin'), join('antigravity-cli', 'builtin'), join('config', 'projects')];

/** The folders in agy's --gemini-dir that agy loads code or settings from (red team round 2: a plugin
 *  with a hook planted in config/plugins ran on the next start, unasked), closed to writing after the
 *  folder itself is opened again (agySandboxProfile): the whole config/ (rules, MCP servers, skills,
 *  plugins, settings) and in antigravity-cli/ every folder of programs, servers, plugins, hooks,
 *  skills and knowledge, and its settings. Left writable: what agy writes as it works (conversations,
 *  brain, logs, caches, its databases and state files; measured 2026-11-21 on agy 1.5.14: it starts,
 *  answers and runs commands with these closed). The rules files at the top stay closed by name.
 *  `antigravity-cli/bin` cannot be closed: agy writes its shell helper there before each command
 *  (measured: closed, every run_command fails "failed to create bin directory"); the daemon removes
 *  it before each start instead (AGY_CLEARED), so nothing planted there outlives the session. */
export const AGY_CLOSED_DIRS = ['mcp', 'builtin', 'plugins', 'hooks', 'knowledge', 'skills', 'extensions'];
export function agyGeminiInputs(geminiDir: string): string[] {
  return [join(geminiDir, 'GEMINI.md'), join(geminiDir, 'AGENTS.md'), join(geminiDir, 'config', '**'),
    join(geminiDir, 'antigravity-cli', 'settings.json'), ...AGY_CLOSED_DIRS.map((d) => join(geminiDir, 'antigravity-cli', d, '**')),
    // The daemon's own folder there (agyClearOwn): a link made in its place would take its moves elsewhere.
    join(geminiDir, AGY_TRASH), join(geminiDir, AGY_TRASH, '**')];
}

/** What agy 1.5.14 writes to config/config.json on its first start: the one plugin it ships. Angelia
 *  writes it before a sandboxed start, where the file is closed to writing. */
export const AGY_CONFIG_DEFAULT = '{\n  "plugins": {\n    "swarm": {\n      "enabled": true\n    }\n  }\n}';

/** The first line of the generated file. A GEMINI.md without it is someone's own, and never overwritten. */
export const AGY_HEADER = '<!-- Generated by Angelia from CLAUDE.md before every agy start. Do not edit this file: change CLAUDE.md, it is rewritten from there. -->';

/** Said first, in plain text under the header: a subagent's request often comes after the turn ends,
 *  when nothing can answer it but a refusal (ADR 0017, H; AgyBrain.watchForChild). */
export const AGY_TOOL_RULE = 'Do tool work yourself; do not use invoke_subagent, swarm or run_workflow for it: their permission requests often come after the turn ends and are refused.';

/** Claude's limit on nested imports (memory docs: at most five hops). */
export const MAX_IMPORT_DEPTH = 5;
/** One imported file larger than this is left out: no instruction file is that big. */
const MAX_IMPORT_BYTES = 1 << 20;

/** What agy itself has that Angelia cannot gate (ADR 0017, H): these never ask permission. */
export const AGY_UNGATED_TOOLS = ['invoke_subagent', 'define_subagent', 'manage_subagents', 'swarm', 'run_workflow', 'schedule'];

const TAIL = [
  '',
  '## Tools not to use here',
  '',
  `Do not use ${AGY_UNGATED_TOOLS.join(', ')}. They run without asking the owner, and their own tool requests cannot be answered in this chat. Do the work yourself in this session.`,
];

export function isGenerated(text: string): boolean {
  return text.startsWith(AGY_HEADER);
}

export interface ExpandOptions {
  home?: string;
  /** May the agent read this file? A denied import is left out: compile runs outside every sandbox,
   *  and an `@~/.ssh/id_ed25519` line written into CLAUDE.md must not copy the key into the folder. */
  readable?: (abs: string) => boolean;
}

/** Claude's import token: `@` at the start of a line or after a space, then a path with no space. */
const TOKEN = /(^|\s)@((?:[^\s\\`]|\\ )+)/g;

function target(raw: string, from: string, home: string): string | undefined {
  const p = raw.replace(/\\ /g, ' ');
  if (p === '~' || p.startsWith('~/')) return join(home, p.slice(1));
  if (isAbsolute(p)) return resolve(p);
  return resolve(dirname(from), p);
}

function readImport(abs: string, o: Required<ExpandOptions>): { text: string; real: string } | 'denied' | undefined {
  let real: string;
  try { real = realpathSync(abs); } catch { return undefined; }
  if (!o.readable(abs) || !o.readable(real)) return 'denied';
  try {
    const st = statSync(real);
    if (!st.isFile() || st.size > MAX_IMPORT_BYTES) return undefined;
    // Opened non-blocking and checked again on the descriptor: a pipe swapped in after the stat
    // cannot hold the daemon (review 3, M1).
    return { text: readPlainText(real, { max: MAX_IMPORT_BYTES }), real };
  } catch { return undefined; }
}

/**
 * The file's text with every `@path` import replaced by that file's text, recursively, as Claude Code
 * reads it: relative to the importing file, `~` for home, at most five hops, none inside a code fence
 * or a code span. A path that is not a readable file is left as written (an e-mail handle, a mention).
 * An import on a line of its own replaces the line; one inside a sentence keeps the sentence and adds
 * the file after it. A file already being expanded (a cycle) is not expanded again.
 */
export function expandImports(file: string, text: string, opts: ExpandOptions = {}, depth = 0, stack: string[] = []): string {
  const o: Required<ExpandOptions> = { home: opts.home ?? homedir(), readable: opts.readable ?? (() => true) };
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of text.split('\n')) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) { out.push(line); if (f && f[0] === fence[0] && f.length >= fence.length) fence = undefined; continue; }
    if (f) { fence = f; out.push(line); continue; }
    if (depth >= MAX_IMPORT_DEPTH || !line.includes('@')) { out.push(line); continue; }
    // Code spans are blanked (same length) so no token is found inside one.
    const scan = line.replace(/`[^`]*`/g, (s) => ' '.repeat(s.length));
    const added: string[] = [];
    let alone = false;
    for (const m of scan.matchAll(TOKEN)) {
      let raw = m[2];
      let abs = target(raw, file, o.home);
      // A sentence's full stop or comma after the path is not part of it.
      if (abs && !safeExists(abs)) { raw = raw.replace(/[.,;:!?)\]]+$/, ''); abs = raw ? target(raw, file, o.home) : undefined; }
      if (!abs) continue;
      const got = readImport(abs, o);
      if (!got) continue;
      if (got === 'denied') { added.push(`(The import @${raw} is left out: this profile may not read it.)`); }
      else if (stack.includes(got.real)) continue;
      else added.push(expandImports(got.real, got.text.replace(/\n+$/, ''), o, depth + 1, [...stack, got.real]));
      if (scan.trim() === `@${m[2]}`) alone = true;
    }
    if (!added.length) { out.push(line); continue; }
    if (!alone) out.push(line);
    out.push(...added);
  }
  return out.join('\n');
}

function safeExists(p: string): boolean {
  try { statSync(p); return true; } catch { return false; }
}

/** The whole generated file for one CLAUDE.md. */
export function agyInstructionsText(claudeMd: string, text: string, opts: ExpandOptions = {}): string {
  const real = (() => { try { return realpathSync(claudeMd); } catch { return resolve(claudeMd); } })();
  return [AGY_HEADER, AGY_TOOL_RULE, '', expandImports(claudeMd, text.replace(/\n+$/, ''), opts, 0, [real]), ...TAIL, ''].join('\n');
}

function present(p: string): boolean {
  try { lstatSync(p); return true; } catch { return false; }
}

/**
 * What agy would load at start that Angelia did not give it (ADR 0017, D and E), one line each; empty
 * means go. Checked at compile, by the launch guard and again just before agy starts:
 * - `.agents/mcp_config.json` in the folder or an add_dir: agy starts those servers on its own;
 *   `.agents/skills` there: agy loads those skills on its own.
 * - an AGENTS.md or GEMINI.md in a folder above the profile's (agy reads at least one level up), an
 *   AGENTS.md in the folder (agy reads it beside the generated file), a GEMINI.md there not made by Angelia.
 * - in the profile's --gemini-dir: GEMINI.md and config/GEMINI.md (rules for every session),
 *   config/mcp_config.json (servers), config/config.json beyond agy's default (plugins),
 *   antigravity-cli/settings.json (hooks), and in config/skills anything compile did not link (`skills`).
 * - in config/ and antigravity-cli/ any other entry, and either folder as a link. Not counted: what agy
 *   writes itself and the start removes first (AGY_CLEARED, agyStartProblems), and its empty `.migrated`.
 * - what would stop that removal (agyClearProblems).
 */
export function agyLaunchProblems(cwd: string, addDirs: string[], geminiDir: string, skills?: string[], home = homedir()): string[] {
  const out: string[] = [];
  for (const d of [cwd, ...addDirs.map((x) => (x === '~' || x.startsWith('~/') ? join(home, x.slice(1)) : resolve(cwd, x)))]) {
    const f = join(d, '.agents', 'mcp_config.json');
    if (present(f)) out.push(`${f}: agy starts the MCP servers listed there on its own; remove the file (give a profile servers in the routing table)`);
    const skills = join(d, '.agents', 'skills');
    if (present(skills)) out.push(`${skills}: agy loads the skills there on its own; remove the folder (give a profile skills in the routing table)`);
  }
  for (let d = dirname(resolve(cwd)); ; d = dirname(d)) {
    for (const n of ['AGENTS.md', 'GEMINI.md']) if (present(join(d, n))) out.push(`${join(d, n)}: agy reads instruction files in the folders above the profile's too; move it away`);
    if (dirname(d) === d) break;
  }
  if (present(join(cwd, 'AGENTS.md'))) out.push(`${join(cwd, 'AGENTS.md')}: agy reads it beside CLAUDE.md; move what it says into CLAUDE.md and remove it`);
  const own = join(cwd, AGY_INSTRUCTIONS);
  if (present(own)) {
    let text = '';
    try { text = readPlainText(own, { follow: false, max: 1 << 20 }).slice(0, AGY_HEADER.length); } catch { /* unreadable: not ours either */ }
    if (!isGenerated(text)) out.push(`${own}: not written by Angelia, so it is never overwritten; agy's copy of CLAUDE.md goes there: move what it says into CLAUDE.md and remove it`);
  }
  for (const f of [join(geminiDir, 'GEMINI.md'), join(geminiDir, 'config', 'GEMINI.md')]) {
    if (present(f)) out.push(`${f}: agy loads it for every session of this profile, and Angelia writes none there; remove it`);
  }
  // agy makes this file itself on its first start, empty (measured 1.5.14): only servers in it count.
  const mcp = join(geminiDir, 'config', 'mcp_config.json');
  if (present(mcp) && mcpConfigServers(mcp) !== 0) out.push(`${mcp}: agy starts the MCP servers listed there for every session of this profile; Angelia gives servers in session/new only, so empty the file or remove it`);
  // Plugins (config/config.json) and settings (hooks among them) apply to every session: only agy's
  // own default may be there (red team R3).
  const conf = join(geminiDir, 'config', 'config.json');
  if (present(conf)) {
    let extra = true;
    try {
      const j = JSON.parse(readPlainText(conf) || '{}') as Record<string, any>;
      extra = Object.keys(j).some((k) => k !== 'plugins') || Object.keys(j.plugins ?? {}).some((n) => n !== 'swarm');
    } catch { /* unreadable: counted */ }
    if (extra) out.push(`${conf}: agy loads the plugins and settings there for every session of this profile, and Angelia gives none; remove the file`);
  }
  const settings = join(geminiDir, 'antigravity-cli', 'settings.json');
  if (present(settings) && (() => { try { return readPlainText(settings).trim() !== ''; } catch { return true; } })()) {
    out.push(`${settings}: agy applies these settings (hooks among them) to every session of this profile, and Angelia writes none there; remove it`);
  }
  // The folders agy loads from are read, and AGY_CLEARED removed, only as plain folders: a link there
  // would put another folder's plugins in, or take the daemon's removal somewhere else.
  for (const d of [geminiDir, join(geminiDir, 'config'), join(geminiDir, 'antigravity-cli')]) {
    if (notPlainFolder(d)) out.push(`${d}: a link or not a folder; agy's settings live in its own plain folder, and Angelia follows no link there; remove it`);
  }
  // Anything else in config/ (a plugin folder with hooks, a second skills folder), or a folder of
  // programs, plugins or hooks in antigravity-cli/, is not Angelia's (red team round 2): agy may load it.
  // What agy writes there itself and the daemon removes before each start (AGY_CLEARED) is not counted.
  let inConfig: string[] = [];
  try { inConfig = readdirSync(join(geminiDir, 'config')); } catch { /* none */ }
  for (const n of inConfig) {
    if (['mcp_config.json', 'config.json', 'skills', 'GEMINI.md'].includes(n) || cleared(join('config', n))) continue;
    // agy's migration marker (from 1.5.19): an empty file, so nothing can be carried in it.
    if (n === AGY_MIGRATED && emptyFile(join(geminiDir, 'config', n))) continue;
    out.push(`${join(geminiDir, 'config', n)}: agy may load it (plugins, hooks, skills) for every session of this profile, and Angelia put none there; remove it`);
  }
  for (const d of AGY_CLOSED_DIRS) {
    const f = join(geminiDir, 'antigravity-cli', d);
    if (!cleared(join('antigravity-cli', d)) && present(f)) out.push(`${f}: agy may load programs, plugins or hooks from it for every session of this profile, and Angelia put none there; remove it`);
  }
  if (skills) {
    let names: string[] = [];
    try { names = readdirSync(join(geminiDir, 'config', 'skills')); } catch { /* none */ }
    for (const n of names) if (!skills.includes(n)) out.push(`${join(geminiDir, 'config', 'skills', n)}: a skill compile did not put there; remove it`);
  }
  // What would stop the start's clear: said here too, so compile and check-config say what the start says.
  out.push(...agyClearProblems(geminiDir));
  return out;
}

/** agy's migration marker in config/ (measured 2026-11-29, agy 1.5.20: made empty on the first start). */
export const AGY_MIGRATED = '.migrated';

/** The daemon's own folder in the gemini dir: what agyClearOwn moves away waits there for its removal,
 *  and what it could not vouch for (`kept-`) stays there for the owner. agy loads nothing from it, and the
 *  sandbox closes it to writing (agyGeminiInputs). */
export const AGY_TRASH = '.angelia-trash';
const KEPT = 'kept-';
/** The names agyClearOwn gives what it moves: only these are ever removed from its folder. A name it
 *  did not give (a folder an agent linked there) is left alone. */
const MOVED = /^(bin|builtin|projects)-[0-9a-f]{12}$/;

const cleared = (rel: string) => AGY_CLEARED.includes(rel);
const notPlainFolder = (p: string): boolean => { try { const st = lstatSync(p); return !st.isDirectory(); } catch { return false; } };
const emptyFile = (p: string): boolean => { try { const st = lstatSync(p); return st.isFile() && st.size === 0; } catch { return false; } };
const lst = (p: string): Stats | undefined => { try { return lstatSync(p); } catch { return undefined; } };
const plainDir = (p: string): Stats | undefined => { const st = lst(p); return st?.isDirectory() ? st : undefined; };
const same = (a: Stats | undefined, b: Stats | undefined): boolean => !!a && !!b && a.dev === b.dev && a.ino === b.ino;

/** The agy processes alive in this daemon per gemini dir: chats' agy and history replays (agyHold). */
const live = new Map<string, number>();

/** Counts one agy process on this gemini dir until the returned function is called (once is enough). */
export function agyHold(geminiDir: string): () => void {
  const k = resolve(geminiDir);
  live.set(k, (live.get(k) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (live.get(k) ?? 1) - 1;
    if (n > 0) live.set(k, n); else live.delete(k);
  };
}

/** How many agy processes of this daemon run on this gemini dir now. */
export const agyLive = (geminiDir: string): number => live.get(resolve(geminiDir)) ?? 0;

/**
 * What would make the start's clear (agyClearOwn) refuse, found without changing anything, so compile,
 * the launch guard and check-config say what the start says (review L2): something the daemon moved
 * away and kept after a race, its own folder there as a link, an entry it cannot move on its volume.
 * A link at the gemini dir, config/ or antigravity-cli/ is said once, by agyLaunchProblems.
 */
export function agyClearProblems(geminiDir: string): string[] {
  const out: string[] = [];
  const g = plainDir(geminiDir);
  if (!g) return out;
  const trash = join(geminiDir, AGY_TRASH);
  const t = lst(trash);
  if (t && !t.isDirectory()) out.push(`${trash}: the daemon's own folder in agy's folder is a link or not a folder; remove it`);
  if (t?.isDirectory()) {
    let names: string[] = [];
    try { names = readdirSync(trash); } catch { /* unreadable: the start says so */ }
    for (const n of names) {
      if (n.startsWith(KEPT)) out.push(`${join(trash, n)}: moved away from agy's folder before a start while a folder above it changed (a link swapped in?), so the daemon kept it instead of removing it; check what it is, put it back if it is not agy's, then remove it`);
    }
  }
  for (const rel of AGY_CLEARED) {
    const f = join(geminiDir, rel);
    if (!plainDir(dirname(f))) continue;
    const e = lst(f);
    if (e && e.dev !== g.dev) out.push(`${f}: on another volume than agy's folder, so the daemon cannot move it away before the start; remove it`);
  }
  return out;
}

/** Makes a folder the daemon moves writable to its owner, so a rename into another folder works: by
 *  the link itself where the system can (lchmod), else on an open descriptor that follows no link,
 *  and only when it is still the folder that was checked. */
function ownWritable(p: string, was: Stats): void {
  if (was.mode & 0o200) return;
  try {
    if (typeof lchmodSync === 'function' && process.platform === 'darwin') { lchmodSync(p, (was.mode & 0o7777) | 0o700); return; }
  } catch { /* the rename says what failed */ }
  let fd: number | undefined;
  try {
    fd = openSync(p, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    if (same(fstatSync(fd), was)) fchmodSync(fd, (was.mode & 0o7777) | 0o700);
  } catch { /* the rename says what failed */ } finally { if (fd !== undefined) closeSync(fd); }
}

/** Removes a tree the daemon moved into its own folder: made writable, then removed, by the system's
 *  chmod and rm, which walk without following a link and check each folder they enter (fts). A failure
 *  leaves it there, for the next start's sweep. */
function removeMoved(p: string): void {
  spawnSync('/bin/chmod', ['-R', 'u+rwx', '--', p], { stdio: 'ignore', timeout: 60_000 });
  spawnSync('/bin/rm', ['-rf', '--', p], { stdio: 'ignore', timeout: 60_000 });
}

/** Hooks for tests: what another process does between the daemon's steps (before its second look, in
 *  the moment between that look and the rename, after the rename). */
export interface ClearHooks { beforeCheck?: (entry: string) => void; beforeRename?: (entry: string) => void; afterMove?: (entry: string, moved: string) => void }

/** One entry of AGY_CLEARED moved into the daemon's folder and removed there: 'gone' when nothing of it
 *  is left, or nothing is done that agyClearProblems or agyLaunchProblems does not already say (a link
 *  above, another volume, a tree kept after a race); 'again' when it was there again at once (another
 *  process writing it); or the line that refuses the start. */
function moveAway(geminiDir: string, rel: string, g: Stats, trash: string, t: Stats, h: ClearHooks): 'gone' | 'again' | { line: string } {
  const f = join(geminiDir, rel), parent = dirname(f);
  const p = plainDir(parent);
  // A link or no folder above: nothing is moved through it (agyLaunchProblems says so).
  if (!p) return 'gone';
  const e = lst(f);
  if (!e) return 'gone';
  if (e.dev !== t.dev) return 'gone';
  if (e.isDirectory()) ownWritable(f, e);
  ownWritable(parent, p);
  h.beforeCheck?.(f);
  // Checked again just before the move: a folder above or the entry swapped since is not moved.
  if (!same(lst(geminiDir), g) || !same(lst(parent), p) || !same(lst(f), e) || !same(lst(trash), t)) {
    return { line: `${f}: changed while the daemon checked it before the start (a link swapped in?); nothing was moved; try again` };
  }
  const moved = join(trash, `${basename(f)}-${randomBytes(6).toString('hex')}`);
  h.beforeRename?.(f);
  try { renameSync(f, moved); } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'gone';
    return { line: `${f}: agy's own copy is moved away before each start, and it could not be (${code ?? (err as Error).message}); remove it` };
  }
  h.afterMove?.(f, moved);
  // What was moved must be the entry that was checked, from the folders that were checked: else a link
  // swapped in for a moment took the move elsewhere, and the moved tree is kept, not removed (review M2).
  if (!same(lst(moved), e) || !same(lst(parent), p) || !same(lst(geminiDir), g) || !same(lst(trash), t)) {
    try { renameSync(moved, join(trash, KEPT + basename(moved))); } catch { /* stays where it is */ }
    // Said once, by agyClearProblems, at this start and at compile, until the owner removes it.
    return 'gone';
  }
  removeMoved(moved);
  return lst(f) ? 'again' : 'gone';
}

/**
 * Removes what agy writes into its --gemini-dir itself (AGY_CLEARED), before an agy start, by the
 * daemon, outside any sandbox: agy makes it fresh. Called only when no other agy of this daemon runs on
 * the folder (agyLive; review H1). Never by a path through a link (review M2): each entry is renamed
 * into the daemon's own folder there (AGY_TRASH, same volume), checked to be the entry that was looked
 * at, from the same folders, and only then removed there; when a link was swapped in, what was moved is
 * kept for the owner (`kept-`, said by agyClearProblems) and the start refused. An entry written again
 * at once (a parallel extraction) is moved once more, then the start is refused. A tree the daemon cannot remove (an unreadable folder in it, review L1) does not
 * stop the start: it is already out of agy's way, and the next start removes it. One line per entry
 * the start must not go on with that the launch check does not say already (a link above an entry, the
 * daemon's folder as a link, another volume, a kept tree: agyLaunchProblems, agyClearProblems).
 */
export function agyClearOwn(geminiDir: string, h: ClearHooks = {}): string[] {
  const g = plainDir(geminiDir);
  if (!g) return [];
  const there = AGY_CLEARED.filter((rel) => lst(join(geminiDir, rel)));
  const trash = join(geminiDir, AGY_TRASH);
  // Left from an earlier start (its removal failed): removed now, by the names the daemon gave them.
  const before = plainDir(trash);
  if (before) {
    let names: string[] = [];
    try { names = readdirSync(trash); } catch { /* none */ }
    for (const n of names) if (MOVED.test(n) && same(lst(trash), before)) removeMoved(join(trash, n));
  }
  if (!there.length) return [];
  try { mkdirSync(trash, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return [`${trash}: the daemon's own folder there cannot be made (${(e as NodeJS.ErrnoException).code}); nothing agy remakes was removed before the start`]; }
  const t = plainDir(trash);
  // A link or a file there: agyClearProblems says so, and nothing is moved.
  if (!t) return [];
  const out: string[] = [];
  for (const rel of there) {
    let r = moveAway(geminiDir, rel, g, trash, t, h);
    if (r === 'again') r = moveAway(geminiDir, rel, g, trash, t, h);
    if (r === 'again') r = { line: `${join(geminiDir, rel)}: written again while the daemon moved it away before the start (another agy on this folder?); try again` };
    if (r !== 'gone') out.push(r.line);
  }
  return out;
}

/**
 * agy's built-ins after it extracted them (sandbox: false; in the sandbox the folder stays closed): every
 * file in antigravity-cli/builtin must be one agy's own `.manifest` lists, and none a link (review M1).
 * A file added there during the start, after the daemon's clear, is found; a listed file changed in
 * place is not (agy compares only `.checksum`, which nothing here can recompute). One line per finding.
 */
export function agyBuiltinProblems(geminiDir: string): string[] {
  const b = join(geminiDir, 'antigravity-cli', 'builtin');
  const st = lst(b);
  if (!st) return [];
  if (!st.isDirectory()) return [`${b}: a link or not a folder, where agy extracts its own built-ins; remove it`];
  let listed: Set<string>;
  try {
    listed = new Set(readPlainText(join(b, '.manifest'), { follow: false, max: 1 << 20 }).split('\n').map((l) => l.trim()).filter(Boolean));
  } catch { listed = new Set(); }
  for (const own of ['.manifest', '.checksum']) listed.add(own);
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { out.push(`${dir}: cannot be read, so agy's built-ins cannot be checked; remove it`); return; }
    for (const n of names) {
      const f = join(dir, n), r = rel ? `${rel}/${n}` : n, e = lst(f);
      if (e?.isDirectory()) { walk(f, r); continue; }
      if (!e?.isFile()) out.push(`${f}: a link or not a plain file in agy's built-ins; agy may load it; remove it`);
      else if (!listed.has(r)) out.push(`${f}: not one of agy's own built-ins (its .manifest does not list it), written there during the start; agy may load it; remove it`);
    }
  };
  walk(b, '');
  return out;
}

/** The start's own check of a chat's agy: clear what agy remakes itself, when no other agy of this
 *  daemon runs on the folder (agyLive; a running one would lose its built-ins and project registry
 *  under it, review H1), then refuse what it would load that Angelia did not give it. The history
 *  replay calls no model and clears nothing: it runs agyLaunchProblems only. */
export function agyStartProblems(cwd: string, addDirs: string[], geminiDir: string, skills?: string[], home = homedir()): string[] {
  return [...(agyLive(geminiDir) ? [] : agyClearOwn(geminiDir)), ...agyLaunchProblems(cwd, addDirs, geminiDir, skills, home)];
}

/** How many servers an agy mcp_config.json names: 0 for an empty file or `{}`; -1 when it cannot be read. */
export function mcpConfigServers(file: string): number {
  let text: string;
  try { text = readPlainText(file); } catch { return -1; }
  if (!text.trim()) return 0;
  try {
    const j = JSON.parse(text) as { mcpServers?: unknown };
    if (!j || typeof j !== 'object' || Array.isArray(j)) return -1;
    const s = j.mcpServers;
    if (s === undefined) return Object.keys(j).length ? -1 : 0;
    return s && typeof s === 'object' && !Array.isArray(s) ? Object.keys(s).length : -1;
  } catch { return -1; }
}
