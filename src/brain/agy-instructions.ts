import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants, opendirSync, type Dir, fchmodSync, fstatSync, lchmodSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeSync, type Stats } from 'node:fs';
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
 * What agy writes into its --gemini-dir itself and Angelia cannot vet file by file, moved away and
 * removed by the daemon before an agy start when no other agy of this daemon runs on the folder
 * (agyClearOwn); agy makes it fresh. With `sandbox: true` the agent cannot write builtin/ or
 * config/projects (AGY_CLOSED_DIRS, config/); bin/ stays writable to it. With `sandbox: false` the clear stops only a
 * file left behind: an agent that runs commands as the owner can write builtin/, its .manifest and
 * config/projects again while agy starts, after the clear, and agy keeps what it finds. That is
 * persistence across sessions, not a right the agent did not have (recheck M-1). The start logs the
 * files in builtin/ that agy's own list does not name (agyBuiltinExtras): a tripwire, never a refusal.
 * While any agy of the profile runs nothing is cleared, so a plant lives as long as one does (L-3).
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
 *  it before a start instead (AGY_CLEARED), so what is planted there is gone at the first start after
 *  every agy of the profile has stopped (not before: a running agy keeps its folders, recheck L-3). */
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
 * - in config/ any other entry; in antigravity-cli/ anything not on the allowlist of what agy writes
 *   there as it works (AGY_CLI_DATA, review L4); either folder as a link. Not counted: what agy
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
  // Names the agent may have planted are shown escaped and capped (review M1 of agy-carry): a name with a
  // line break, a terminal escape or a long text would land raw in "agy not started" and check-config.
  const unknown: string[] = [];
  const config = join(geminiDir, 'config');
  for (const n of list(config)) {
    if (['mcp_config.json', 'config.json', 'skills', 'GEMINI.md'].some((k) => reaches(config, n, k)) || clearedName(geminiDir, 'config', n)) continue;
    // agy's migration marker (from 1.5.19): an empty file, so nothing can be carried in it.
    if (reaches(config, n, AGY_MIGRATED) && emptyFile(join(config, n))) continue;
    // agy writes config.json by a temp file and a rename too: a kill leaves one (recheck of agy-carry, 1).
    if (plainTemp(config, n, ['mcp_config.json', 'config.json', AGY_MIGRATED])) continue;
    unknown.push(`${shown(config, n)}: agy may load it (plugins, hooks, skills) for every session of this profile, and Angelia put none there; remove it`);
  }
  // antigravity-cli/ by an allowlist (review L4): what agy writes there as it works, and nothing else. A
  // folder a later agy loads from is refused until it is measured and named here.
  const cli = join(geminiDir, 'antigravity-cli');
  for (const n of list(cli)) {
    if (clearedName(geminiDir, 'antigravity-cli', n) || agyCliData(cli, n)) continue;
    if (AGY_CLOSED_DIRS.some((k) => reaches(cli, n, k))) unknown.push(`${shown(cli, n)}: agy may load programs, plugins or hooks from it for every session of this profile, and Angelia put none there; remove it`);
    else unknown.push(`${shown(cli, n)}: not one of the files agy ${AGY_MEASURED} writes there as it works, so agy may load it (a plugin, hooks, settings) for every session of this profile; remove it (a newer agy that writes it itself needs a newer Angelia)`);
  }
  if (skills) {
    const sk = join(config, 'skills');
    for (const n of list(sk)) if (!skills.includes(n)) unknown.push(`${shown(sk, n)}: a skill compile did not put there; remove it`);
  }
  out.push(...unknown.slice(0, AGY_SHOWN_MAX));
  if (unknown.length > AGY_SHOWN_MAX) out.push(`${geminiDir}: ${unknown.length - AGY_SHOWN_MAX} more entries agy may load, not listed here; remove what Angelia did not put there`);
  // What would stop the start's clear: said here too, so compile and check-config say what the start says.
  out.push(...agyClearProblems(geminiDir));
  return out;
}

/** At most this many unknown entries are listed one by one (review M1 of agy-carry). */
export const AGY_SHOWN_MAX = 10;

/** A path whose last part may be a name the agent chose: plain names as they are, any other (a line break,
 *  a terminal escape, a non-ASCII letter, quotes) JSON-quoted with only printable ASCII, cut at 80 chars. */
export function shown(dir: string, n: string): string {
  const q = quoted(n);
  return q === n ? join(dir, n) : `${dir}/${q}`;
}

/** A text the agent may have chosen (a name, a path, a note's line), as it is when plain (letters, digits,
 *  `._ -`, and `/` when `path`), else JSON-quoted with only printable ASCII; cut at `max` chars. */
export function quoted(text: string, o: { path?: boolean; max?: number } = {}): string {
  const max = o.max ?? 80;
  if (text.length <= max && (o.path ? /^[A-Za-z0-9._ /-]+$/ : /^[A-Za-z0-9._ -]+$/).test(text)) return text;
  const cut = text.length > max ? `${text.slice(0, max)}...` : text;
  return JSON.stringify(cut).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** At most AGY_SHOWN_MAX of `items`, then one note of how many more (review recheck of agy-carry, 2). */
export function capped(items: string[], more: (n: number) => string, max = AGY_SHOWN_MAX): string[] {
  return items.length > max ? [...items.slice(0, max), more(items.length - max)] : items;
}

/** Whether the entry `n` read from `dir` is the one the name `name` reaches: the same name, or, on a file
 *  system that ignores case (APFS by default), the same entry under another case (review L7 of agy-carry).
 *  The clear and agy go by the name, so the check must agree with them. */
function reaches(dir: string, n: string, name: string): boolean {
  if (n === name) return true;
  if (n.toLowerCase() !== name.toLowerCase()) return false;
  return same(lst(join(dir, n)), lst(join(dir, name)));
}
const clearedName = (geminiDir: string, sub: string, n: string): boolean =>
  AGY_CLEARED.some((rel) => dirname(rel) === sub && reaches(join(geminiDir, sub), n, basename(rel)));

/** The agy version the allowlist of antigravity-cli/ (AGY_CLI_DATA) was measured on. */
export const AGY_MEASURED = '1.5.20';

/**
 * What agy writes into antigravity-cli/ as it works, data it does not load code or settings from (review
 * L4). Measured 2026-12-01 on agy 1.5.20: a fresh gemini dir after initialize and session/new (no
 * sign-in) holds brain/, builtin/, conversation_summaries.db, conversations/, crashes/, implicit/,
 * installation_id, jetski_state.pbtxt and log/; the owner's own agy folder, after months of signed-in use,
 * adds annotations/, cache/, cli.log (a link into log/), history.jsonl, jetbox_summaries_proto.pb,
 * last_check.timestamp, plugin_data/, presence/, remote-control-serve-telemetry.json, scratch/ and
 * updater/, and SQLite's -shm, -wal and -journal files beside the database. Also: the sign-in copy the
 * daemon writes (AGY_TOKEN), settings.json (checked on its own: empty only), Finder's .DS_Store.
 * Not here: AGY_CLEARED (removed before a start) and AGY_CLOSED_DIRS (refused by name).
 */
export const AGY_CLI_DATA = ['annotations', 'antigravity-oauth-token', 'brain', 'cache', 'cli.log', 'conversations', 'crashes', 'history.jsonl', 'implicit',
  'installation_id', 'jetbox_summaries_proto.pb', 'jetski_state.pbtxt', 'last_check.timestamp', 'log', 'plugin_data', 'presence',
  'remote-control-serve-telemetry.json', 'scratch', 'settings.json', 'updater', '.DS_Store'];
const SQLITE = /^conversation_summaries\.db(-shm|-wal|-journal)?$/;
/** A temp file beside an allowed one: agy 1.5.20 writes its state by a sibling temp file and a rename
 *  (`jetski_state.pbtxt.<uuid>.tmp`, `jetbox_summaries_proto.pb.<uuid>.tmp`; review H1 of agy-carry), and so
 *  does the daemon's sign-in copy (`antigravity-oauth-token.<16 hex>.tmp`). A crash leaves one behind. */
const TEMP = /^(.+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16})\.tmp$/i;
function agyCliData(cli: string, n: string): boolean {
  if (AGY_CLI_DATA.some((k) => reaches(cli, n, k)) || SQLITE.test(n)) return true;
  return plainTemp(cli, n, AGY_CLI_DATA) || (TEMP.test(n) && SQLITE.test(TEMP.exec(n)![1]) && !!lst(join(cli, n))?.isFile());
}
/** `<one of names>.<uuid or 16 hex>.tmp` in `dir`, only as a plain file: a folder or a link by that name
 *  could hold or lead to anything. */
function plainTemp(dir: string, n: string, names: string[]): boolean {
  const m = TEMP.exec(n);
  return !!m && names.includes(m[1]) && !!lst(join(dir, n))?.isFile();
}

/** agy's migration marker in config/ (measured 2026-11-29, agy 1.5.20: made empty on the first start). */
export const AGY_MIGRATED = '.migrated';

/** The daemon's own folder in the gemini dir: what agyClearOwn moves away waits there for its removal,
 *  and what it could not vouch for (`kept-`, `pending-`) stays there for the owner. agy loads nothing
 *  from it, and the sandbox closes it to writing (agyGeminiInputs). */
export const AGY_TRASH = '.angelia-trash';
const KEPT = 'kept-';
/** What agyClearOwn moves in has this name until its check passed (recheck L-1). No sweep removes it, so
 *  a crash or a failed rename between the move and the check leaves a tree the owner is told about
 *  (agyClearProblems), never one the next start removes. */
const PENDING = 'pending-';
/** The note the daemon writes next to a pending or kept tree: the path it was moved from (recheck L-5). */
const NOTE = '.from';
/** The names a checked tree gets: only these are ever removed from the daemon's folder. A name it did
 *  not give (a folder an agent linked there) is left alone. */
const MOVED = /^(bin|builtin|projects)-[0-9a-f]{12}$/;
/**
 * Trees left in the daemon's folder that its removal could not take (recheck M-2), above which agy does
 * not start. Each start moves at most three trees (AGY_CLEARED), and a removal that works ends within
 * seconds, so 30 is ten starts in a row whose removal failed: no passing state, but something there the
 * daemon cannot unlock. Below it the start goes on (the trees are out of agy's way) and a line says so;
 * above it the start is refused, which caps the folder at 33 trees per profile and puts the owner in
 * front of it.
 */
export const AGY_TRASH_BOUND = 30;

const notPlainFolder = (p: string): boolean => { try { const st = lstatSync(p); return !st.isDirectory(); } catch { return false; } };
const emptyFile = (p: string): boolean => { try { const st = lstatSync(p); return st.isFile() && st.size === 0; } catch { return false; } };
const lst = (p: string): Stats | undefined => { try { return lstatSync(p); } catch { return undefined; } };
const plainDir = (p: string): Stats | undefined => { const st = lst(p); return st?.isDirectory() ? st : undefined; };
const same = (a: Stats | undefined, b: Stats | undefined): boolean => !!a && !!b && a.dev === b.dev && a.ino === b.ino;
const list = (d: string): string[] => { try { return readdirSync(d); } catch { return []; } };

/**
 * The agy processes alive in this daemon per gemini dir: chats' agy and history replays (agyHold).
 * The count is this process's only (recheck L-4; documented, ADR 0017): `angelia export` replays
 * history in the CLI's own process, and an agy that outlived a killed daemon is counted by nobody, so a
 * chat start in the daemon may clear under either. Neither is a way in: the replay of that export may
 * fail and be run again, and the orphan agy has no chat to answer; the clear moves only agy's own
 * copies, which agy makes again.
 */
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

/** The trees in the daemon's folder a removal of this process works on now. */
const removing = new Set<string>();
const running = new Map<Promise<void>, ReturnType<typeof spawn>>();

/** How long a checked tree in the daemon's folder counts as being removed still (recheck 2, L-6): a
 *  removal that works ends within seconds, and the removal that works on it may be another process's
 *  (a compile in the CLI, seconds after the daemon's start, does not see the daemon's). The age is
 *  from the tree's ctime, which the move into the folder sets. Settable for tests. */
export const agyTrashTiming = { settleMs: 60_000 };

/** The checked trees left in the daemon's folder that no removal of this process works on, and that
 *  have been there longer than a removal takes (agyTrashTiming). */
function leftovers(trash: string, names: string[]): number {
  const now = Date.now();
  return names.filter((n) => {
    if (!MOVED.test(n) || removing.has(resolve(trash, n))) return false;
    const st = lst(join(trash, n));
    // 0 (tests): at once, though the file system's clock may run a moment ahead of Date.now().
    return !!st && (agyTrashTiming.settleMs <= 0 || now - st.ctimeMs >= agyTrashTiming.settleMs);
  }).length;
}

/** The line that refuses a start for trees left past AGY_TRASH_BOUND, and the note below it. */
const remedy = 'remove them (chflags -R nouchg,nouappnd, chmod -R -N, then rm -rf)';
const boundLine = (trash: string, n: number) => `${trash}: ${n} trees the daemon moved out of agy's way could not be removed (more than ${AGY_TRASH_BOUND}; something there it cannot unlock, a flag on a file with a second name outside them?); agy does not start until they are gone: ${remedy}`;
const isBoundLine = (trash: string, l: string) => l.startsWith(`${trash}: `) && / trees the daemon moved out of agy's way could not be removed \(more than /.test(l);
const noteLine = (trash: string, n: number) => `${trash}: ${n} tree${n === 1 ? '' : 's'} the daemon moved out of agy's way could not be removed (a flag on a file with a second name outside them?); agy starts all the same, out of their way, and stops at more than ${AGY_TRASH_BOUND}: ${remedy}`;

/** Where the daemon's note says a pending or kept tree came from. */
function origin(trash: string, n: string): string {
  try {
    // The note sits in a folder the agent cannot write, but the path in it may hold a name the agent chose.
    const lines = readPlainText(join(trash, n + NOTE), { follow: false, max: 4096 }).split('\n').filter(Boolean);
    if (lines.length) return lines.slice(0, 3).map((l) => quoted(l, { path: true, max: 300 })).join('; ');
  } catch { /* no note */ }
  return 'agy\'s folder (no note of the path)';
}

/**
 * What would make the start's clear (agyClearOwn) refuse or leave agy's copies in place, found without
 * changing anything, so compile, the launch guard and check-config say what the start says (review L2):
 * a tree the daemon moved away and kept after a race, or moved and could not check or mark (recheck
 * L-1), each with the path it came from (L-5); more trees left than AGY_TRASH_BOUND (M-2); its own
 * folder there as a link, or one it cannot make (L-6); an entry on another volume than its folder (L-6).
 * A link at the gemini dir, config/ or antigravity-cli/ is said once, by agyLaunchProblems.
 */
export function agyClearProblems(geminiDir: string): string[] {
  const out: string[] = [];
  const g = plainDir(geminiDir);
  if (!g) return out;
  const trash = join(geminiDir, AGY_TRASH);
  const t = lst(trash);
  if (t && !t.isDirectory()) out.push(`${trash}: the daemon's own folder in agy's folder is a link or not a folder; remove it`);
  const names = t?.isDirectory() ? list(trash) : [];
  const held: string[] = [];
  for (const n of names) {
    if (n.endsWith(NOTE)) continue;
    if (n.startsWith(KEPT)) held.push(`${shown(trash, n)}: moved away from ${origin(trash, n)} before a start while a folder above it changed (a link swapped in?), so the daemon kept it instead of removing it; check what it is, put it back if it is not agy's, then remove it`);
    else if (n.startsWith(PENDING)) held.push(`${shown(trash, n)}: moved away from ${origin(trash, n)} before a start, and the daemon could not check it or mark it (it stopped in between, or a rename failed), so it is kept; check what it is, put it back if it is not agy's, then remove it`);
  }
  out.push(...capped(held, (m) => `${trash}: ${m} more trees the daemon kept, not listed here; check each, then remove it`));
  const left = leftovers(trash, names);
  if (left > AGY_TRASH_BOUND) out.push(boundLine(trash, left));
  // The Stats are kept from the look (recheck 2, L-5): an entry gone a moment later is not read again.
  const there = AGY_CLEARED.map((rel) => join(geminiDir, rel)).flatMap((f) => { const st = plainDir(dirname(f)) && lst(f); return st ? [{ f, st }] : []; });
  out.push(...agyFlagProblems(there.map((x) => x.f)));
  if (there.length && !t) {
    let writable = true;
    try { accessSync(geminiDir, constants.W_OK | constants.X_OK); } catch { writable = false; }
    if (!writable) out.push(`${trash}: the daemon's own folder cannot be made there (${geminiDir} is not writable), so agy's own copies cannot be moved away before the start; make the folder writable to you (chmod u+rwx)`);
  }
  const dev = t?.isDirectory() ? t.dev : g.dev;
  for (const { f, st } of there) {
    if (st.dev !== dev) out.push(`${f}: on another volume than the daemon's folder in agy's folder, so it cannot be moved away before the start; remove it`);
  }
  return out;
}

/** The flags (chflags) that stop a rename and that the start's unlock (unlockEntry) cannot take off:
 *  a system flag (immutable, append-only, restricted, no-unlink; only root sets or clears them), or a
 *  user flag on an entry the daemon's user does not own. A user flag or an ACL on its own entry is
 *  taken off by the start, so it is not said (recheck 2, M-1). Undefined when the move can go on. */
export function agyFlagBlock(flags: number, uid: number, own: number): string | undefined {
  if (flags & 0x001e0000) return 'a system flag (schg, sappnd, restricted or sunlnk), which only root takes off';
  if ((flags & 0x6) && uid !== own) return `a user flag (uchg or uappnd) on an entry owned by user ${uid}, which the daemon cannot take off`;
  return undefined;
}

/** What agyFlagBlock finds on the entries the start moves and the folders above them, so compile and
 *  check-config say what the start says (recheck 2, M-1). macOS only (chflags). */
function agyFlagProblems(entries: string[]): string[] {
  if (!entries.length || process.platform !== 'darwin' || typeof process.getuid !== 'function') return [];
  const paths = [...new Set(entries.flatMap((f) => [dirname(f), f]))];
  const r = spawnSync('/usr/bin/stat', ['-f', '%Xf %u %N', '--', ...paths], { encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin' } });
  const out: string[] = [];
  for (const line of (r.stdout ?? '').split('\n')) {
    const m = /^([0-9a-fA-F]+) (\d+) (.*)$/.exec(line);
    if (!m || !paths.includes(m[3])) continue;
    const why = agyFlagBlock(parseInt(m[1], 16), Number(m[2]), process.getuid());
    if (why) out.push(`${m[3]}: has ${why}, so agy's own copies cannot be moved away before the start; look with ls -ldO ${m[3]}, take it off (sudo chflags noschg,nosappnd,nouchg,nouappnd), or remove what agy made there`);
  }
  return out;
}

/** The line for trees left in the daemon's folder, up to AGY_TRASH_BOUND (above it agyClearProblems
 *  refuses the start): a note at compile and check-config. The start logs the same line, counted
 *  before its clear (agyStartCheck). Undefined when none. */
export function agyTrashNote(geminiDir: string): string | undefined {
  const trash = join(geminiDir, AGY_TRASH);
  if (!plainDir(trash)) return undefined;
  const n = leftovers(trash, list(trash));
  return n && n <= AGY_TRASH_BOUND ? noteLine(trash, n) : undefined;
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

/** chmod -N on each name: macOS chmod takes every word after -N as a name (measured: `-R` and `--`
 *  too), so no `--` there. */
const NOACL = '-execdir /bin/chmod -h -N {}';

/**
 * The removal, by the system's own tools, run in the daemon's folder by its device and inode ($1, the
 * folder's as checked): a link put at the folder's path later does not take it elsewhere. Each change
 * runs in the folder that holds the name (-execdir, so a path longer than PATH_MAX does not stop it,
 * recheck 2, L-2) and on the name itself, never through a link (-h, L-3). In each tree, folders first,
 * top down (one by one, so a folder made unreadable is opened before it is entered): the user flags
 * that stop a removal (uchg, uappnd; recheck M-2) and an ACL are taken off, then the owner's rwx given;
 * only folders (recheck L-2): find without -L follows no link, and a moved entry that is not a folder
 * matches nothing. Then of the rest: links and files with no second name, and a file with more names
 * only when the tree holds all of them (counted by inode on the tree's volume, recheck 2, L-2). A file
 * with a name outside the tree (a hard link an agent made, from the profile folder too) keeps its flags
 * and its ACL, and the tree stays (agyTrashNote; past AGY_TRASH_BOUND the start is refused). Then rm -rf.
 */
const SWEEP_DARWIN = [
  '[ "$(/usr/bin/stat -f %d:%i .)" = "$1" ] || exit 1; shift',
  'for p in "$@"; do',
  String.raw`  /usr/bin/find "$p" -type d \( -flags +uchg,uappnd -execdir /usr/bin/chflags -h -- nouchg,nouappnd {} \; -o -true \) \( -acl ${NOACL} \; -o -true \) \( -perm -0700 -o -execdir /bin/chmod -h -- u+rwx {} \; \)`,
  String.raw`  /usr/bin/find "$p" -xdev ! -type d -links +1 \( -flags +uchg,uappnd -o -acl \) -execdir /usr/bin/stat -f '%i %l' -- {} + | /usr/bin/sort -u | while read -r ino n; do`,
  String.raw`    [ "$(/usr/bin/find "$p" -xdev -inum "$ino" -print0 | /usr/bin/tr -dc '\000' | /usr/bin/wc -c | /usr/bin/tr -d ' ')" = "$n" ] || continue`,
  String.raw`    /usr/bin/find "$p" -xdev -inum "$ino" ! -type d -execdir /usr/bin/chflags -h -- nouchg,nouappnd {} + ${NOACL} +`,
  '  done',
  String.raw`  /usr/bin/find "$p" ! -type d \( -type l -o -links 1 \) \( -flags +uchg,uappnd -execdir /usr/bin/chflags -h -- nouchg,nouappnd {} + -o -true \) \( -acl ${NOACL} + -o -true \)`,
  '  /bin/rm -rf -- "$p"',
  'done',
].join('\n');
const SWEEP_OTHER = [
  '[ "$(stat -c %d:%i .)" = "$1" ] || exit 1; shift',
  'for p in "$@"; do',
  '  find "$p" -type d ! -perm -0700 -exec chmod u+rwx {} \\;',
  '  rm -rf -- "$p"',
  'done',
].join('\n');

/** Removes checked trees from the daemon's folder in a child of their own, detached, never waited for
 *  (recheck M-2: the daemon's event loop is never held by a removal). A tree a removal works on is not
 *  given to a second one. A tree it could not take stays there, for the next start's sweep, and counts
 *  in agyTrashNote and, past AGY_TRASH_BOUND, in agyClearProblems. */
function removeMoved(trash: string, t: Stats, names: string[], h: ClearHooks = {}): void {
  const todo = names.filter((n) => !removing.has(resolve(trash, n)));
  if (!todo.length) return;
  h.beforeRemove?.(trash);
  // The folder as it was checked (recheck 2, L-3): another folder put at its path since is not entered.
  const id = `${t.dev}:${t.ino}`;
  const keys = todo.map((n) => resolve(trash, n));
  for (const k of keys) removing.add(k);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn('/bin/sh', ['-c', process.platform === 'darwin' ? SWEEP_DARWIN : SWEEP_OTHER, 'angelia-trash', id, ...todo], { cwd: trash, detached: true, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
  } catch { for (const k of keys) removing.delete(k); return; }
  const done = new Promise<void>((res) => {
    let over = false;
    const end = () => { if (over) return; over = true; for (const k of keys) removing.delete(k); running.delete(done); res(); };
    child.once('exit', end);
    child.once('error', end);
  });
  running.set(done, child);
  child.unref();
}

/** Resolves when every removal this process started has ended (for tests): they hold the process
 *  open while it waits. */
export async function agyRemovals(): Promise<void> {
  while (running.size) {
    for (const c of running.values()) c.ref();
    await Promise.all(running.keys());
  }
}

/** Takes the user flags (uchg, uappnd) and the ACL off an entry the start moves and off the folder above
 *  it, by a short child in that folder, only while both are the ones checked (device and inode). macOS
 *  only: false elsewhere, and when the child could not run. These are agy's own folders in its own
 *  gemini dir (config/, antigravity-cli/ and what agy remakes), which nobody else locks. */
const UNLOCK = [
  '[ "$(/usr/bin/stat -f %d:%i .)" = "$1" ] && [ "$(/usr/bin/stat -f %d:%i -- "$2")" = "$3" ] || exit 1',
  '/usr/bin/chflags -h -- nouchg,nouappnd . "$2"; /bin/chmod -h -N . "$2"',
].join('\n');
function unlockEntry(parent: string, p: Stats, f: string, e: Stats): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    const r = spawnSync('/bin/sh', ['-c', UNLOCK, 'angelia-unlock', `${p.dev}:${p.ino}`, basename(f), `${e.dev}:${e.ino}`], { cwd: parent, stdio: 'ignore', timeout: 5000, env: { PATH: '/usr/bin:/bin' } });
    return r.status !== null;
  } catch { return false; }
}

/** Writes the daemon's note next to a tree in its folder: a new file only, never through a link. */
function writeNote(file: string, text: string): void {
  let fd: number | undefined;
  try { fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); writeSync(fd, text); }
  catch { /* the line then says no path */ } finally { if (fd !== undefined) closeSync(fd); }
}
const unlinkQuiet = (f: string) => { try { unlinkSync(f); } catch { /* none */ } };

/** Hooks for tests: what another process does between the daemon's steps (before its second look, in
 *  the moment between that look and each rename, after the rename, before a removal starts). */
export interface ClearHooks { beforeCheck?: (entry: string) => void; beforeRename?: (entry: string) => void; afterMove?: (entry: string, moved: string) => void; beforeRemove?: (trash: string) => void }

/** One entry of AGY_CLEARED moved into the daemon's folder and given to the removal there: 'gone' when
 *  nothing of it is left in agy's way, or nothing is done that agyClearProblems or agyLaunchProblems
 *  does not already say (a link above, another volume, a tree kept or left pending after a race); 'again'
 *  when it was there again at once (another process writing it); or the line that refuses the start. */
function moveAway(geminiDir: string, rel: string, g: Stats, trash: string, t: Stats, h: ClearHooks): 'gone' | 'again' | { line: string } {
  const f = join(geminiDir, rel), parent = dirname(f);
  const p = plainDir(parent);
  // A link or no folder above: nothing is moved through it (agyLaunchProblems says so).
  if (!p) return 'gone';
  const e = lst(f);
  if (!e) return 'gone';
  // On another volume than the daemon's folder: agyClearProblems says so.
  if (e.dev !== t.dev) return 'gone';
  if (e.isDirectory()) ownWritable(f, e);
  ownWritable(parent, p);
  h.beforeCheck?.(f);
  // Checked again just before the move: a folder above or the entry swapped since is not moved.
  if (!same(lst(geminiDir), g) || !same(lst(parent), p) || !same(lst(f), e) || !same(lst(trash), t)) {
    return { line: `${f}: changed while the daemon checked it before the start (a link swapped in?); nothing was moved; try again` };
  }
  const name = `${basename(f)}-${randomBytes(6).toString('hex')}`;
  const pending = join(trash, PENDING + name);
  writeNote(pending + NOTE, `${f}\n`);
  for (let tries = 0; ; tries++) {
    h.beforeRename?.(f);
    try { renameSync(f, pending); break; } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // A user flag or an ACL on the entry or the folder above stops the move (a sandboxed agent can set
      // both on bin/, recheck 2, M-1): taken off those two, still the ones checked, then tried once more.
      if (!tries && (code === 'EPERM' || code === 'EACCES') && unlockEntry(parent, p, f, e)) {
        if (same(lst(geminiDir), g) && same(lst(parent), p) && same(lst(f), e) && same(lst(trash), t)) continue;
        unlinkQuiet(pending + NOTE);
        return { line: `${f}: changed while the daemon checked it before the start (a link swapped in?); nothing was moved; try again` };
      }
      unlinkQuiet(pending + NOTE);
      if (code === 'ENOENT') return 'gone';
      return { line: `${f}: agy's own copy is moved away before each start, and it could not be (${code ?? (err as Error).message}), with the user flags and ACL of it and ${parent} taken off too; look with ls -ldOe ${parent} ${f}, take off what holds it (chflags -R nouchg,nouappnd, chmod -R -N; a system flag needs sudo chflags noschg), then remove it` };
    }
  }
  h.afterMove?.(f, pending);
  // What was moved must be the entry that was checked, from the folders that were checked: else a link
  // swapped in for a moment took the move elsewhere, and the moved tree is kept, not removed (review M2).
  if (!same(lst(pending), e) || !same(lst(parent), p) || !same(lst(geminiDir), g) || !same(lst(trash), t)) {
    let via = '';
    try { via = `${parent} led to ${readlinkSync(parent)} after the move`; } catch { /* not a link now */ }
    const kept = join(trash, KEPT + name);
    // Not marked: it stays `pending-`, which no sweep removes and agyClearProblems refuses the start on.
    try { renameSync(pending, kept); } catch { return 'gone'; }
    writeNote(kept + NOTE, [f, via].filter(Boolean).join('\n') + '\n');
    unlinkQuiet(pending + NOTE);
    return 'gone';
  }
  // Checked: only now does it get the name a sweep removes. Not renamed, it stays `pending-` (refused).
  try { renameSync(pending, join(trash, name)); } catch { return 'gone'; }
  unlinkQuiet(pending + NOTE);
  removeMoved(trash, t, [name], h);
  return lst(f) ? 'again' : 'gone';
}

/**
 * Removes what agy writes into its --gemini-dir itself (AGY_CLEARED), before an agy start, by the
 * daemon, outside any sandbox: agy makes it fresh. Called only when no other agy of this daemon runs on
 * the folder (agyLive; review H1). Never by a path through a link (review M2): each entry is renamed
 * into the daemon's own folder there (AGY_TRASH, same volume) under a `pending-` name, checked to be the
 * entry that was looked at, from the same folders, and only then renamed to a name the removal takes
 * (recheck L-1); when a link was swapped in, what was moved is kept for the owner (`kept-`, with a note
 * of where it came from; said by agyClearProblems) and the start refused. An entry written again at once
 * (a parallel extraction) is moved once more, then the start is refused. The removal runs detached
 * (removeMoved) and does not stop the start when it fails: the tree is already out of agy's way.
 * One line per entry the start must not go on with that the launch check does not say already.
 */
export function agyClearOwn(geminiDir: string, h: ClearHooks = {}): string[] {
  const g = plainDir(geminiDir);
  if (!g) return [];
  const there = AGY_CLEARED.filter((rel) => lst(join(geminiDir, rel)));
  const trash = join(geminiDir, AGY_TRASH);
  // Left from an earlier start (its removal failed or has not ended): given to a removal again, by the
  // names the daemon gave them.
  const before = plainDir(trash);
  if (before) {
    const names = list(trash);
    removeMoved(trash, before, names.filter((n) => MOVED.test(n)), h);
    // A note whose tree is gone (a stop between the note and the move, recheck 2, L-7): nothing to say.
    for (const n of names) if (n.endsWith(NOTE) && (n.startsWith(PENDING) || n.startsWith(KEPT)) && !lst(join(trash, n.slice(0, -NOTE.length)))) unlinkQuiet(join(trash, n));
  }
  if (!there.length) return [];
  try { mkdirSync(trash, { mode: 0o700 }); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // Not writable: agyClearProblems says so, at compile too (recheck L-6).
    if (code !== 'EEXIST' && code !== 'EACCES' && code !== 'EPERM') return [`${trash}: the daemon's own folder there cannot be made (${code}); nothing agy remakes was removed before the start`];
  }
  const t = plainDir(trash);
  // A link or a file there, or none: agyClearProblems says so, and nothing is moved.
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
 * A tripwire, not a guard (recheck M-1, M-3): the files in antigravity-cli/builtin, after agy extracted
 * them, that agy's own `.manifest` does not list, and the links there (`<path> (a link)`), as paths
 * relative to builtin/. For the start's log only: a planter that writes builtin/ during the start can
 * write `.manifest` too, and a listed file changed in place passes, so an empty result proves nothing;
 * and another agy of the profile may be extracting right now, so a result proves nothing bad either.
 * Finder's `.DS_Store` is not counted. No `.manifest` (the sandbox kept agy from writing it, or another
 * agy is writing it): nothing to compare, so nothing.
 */
const EXTRAS_MAX_ENTRIES = 500;
const EXTRAS_MAX_DEPTH = 8;

export function agyBuiltinExtras(geminiDir: string): string[] {
  const b = join(geminiDir, 'antigravity-cli', 'builtin');
  const st = lst(b);
  if (!st) return [];
  if (!st.isDirectory()) return ['. (a link or not a folder)'];
  let listed: Set<string>;
  try {
    listed = new Set(readPlainText(join(b, '.manifest'), { follow: false, max: 1 << 20 }).split('\n').map((l) => l.trim()).filter(Boolean));
  } catch { return []; }
  for (const own of ['.manifest', '.checksum']) listed.add(own);
  const out: string[] = [];
  let seen = 0;
  let truncated = false;
  const walk = (dir: string, rel: string, depth: number) => {
    if (truncated || depth > EXTRAS_MAX_DEPTH) { truncated = true; return; }
    let names: string[];
    try { names = readdirSync(dir); } catch { out.push(`${rel ? quoted(rel, { path: true }) : '.'} (cannot be read)`); return; }
    for (const n of names) {
      if (n === '.DS_Store') continue;
      if (++seen > EXTRAS_MAX_ENTRIES) { truncated = true; return; }
      const f = join(dir, n), r = rel ? `${rel}/${n}` : n, e = lst(f);
      if (e?.isDirectory()) { walk(f, r, depth + 1); continue; }
      // Names the agent may have chosen: quoted and cut (recheck of agy-carry, 2).
      if (!e?.isFile()) out.push(`${quoted(r, { path: true })} (a link)`);
      else if (!listed.has(r)) out.push(quoted(r, { path: true }));
    }
  };
  walk(b, '', 0);
  if (truncated) out.push('… (too many entries to check)');
  return out;
}

/** What builtin/ held right after the fresh extraction of the last start that cleared it, per gemini dir
 *  (review M1 rest): a start beside a running agy clears nothing and so reuses that copy. */
const extracted = new Map<string, string>();
/** The gemini dirs whose builtin/ was said to be too big to check. */
const tooBigSaid = new Set<string>();

/** Bounds of the builtin digest (review L5 of agy-carry): agy 1.5.20 extracts 46 files, 828 KB. A tree
 *  past either bound is not read on (the daemon's event loop waits on it) and gets one digest, "too big". */
export const agyDigestBounds = { entries: 5000, bytes: 64 << 20 };
export const AGY_DIGEST_TOO_BIG = 'too big';

/** A digest of every entry in antigravity-cli/builtin, by path, kind and content (each file read up to the
 *  size its lstat gave, without following a link or blocking on a pipe; a link or another kind counted by
 *  name only; Finder's .DS_Store left out). Undefined when there is no plain builtin/ (the sandbox kept agy
 *  from making it); AGY_DIGEST_TOO_BIG past agyDigestBounds. */
export function agyBuiltinDigest(geminiDir: string): string | undefined {
  const b = join(geminiDir, 'antigravity-cli', 'builtin');
  if (!plainDir(b)) return undefined;
  const h = createHash('sha256');
  let entries = 0, bytes = 0;
  const buf = Buffer.alloc(1 << 16);
  const walk = (dir: string, rel: string): boolean => {
    // Read one by one up to the cap (recheck of agy-carry, 4): a folder of a million names is not listed
    // whole first. Sorted after, so the digest does not hang on the order the system gives.
    const names: string[] = [];
    let it: Dir | undefined;
    try {
      it = opendirSync(dir);
      for (let e; (e = it.readSync()); ) {
        if (e.name === '.DS_Store') continue;
        if (++entries > agyDigestBounds.entries) return false;
        names.push(e.name);
      }
    } catch { h.update(`unreadable ${rel}\n`); } finally { try { it?.closeSync(); } catch { /* closed */ } }
    for (const n of names.sort()) {
      const f = join(dir, n), r = rel ? `${rel}/${n}` : n, e = lst(f);
      if (e?.isDirectory()) { h.update(`d ${r}\n`); if (!walk(f, r)) return false; continue; }
      if (!e?.isFile()) { h.update(`o ${r}\n`); continue; }
      if ((bytes += e.size) > agyDigestBounds.bytes) return false;
      h.update(`f ${r} ${e.size}\n`);
      let fd: number | undefined;
      try {
        fd = openSync(f, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        if (!fstatSync(fd).isFile()) { h.update('not a file\n'); continue; }
        for (let at = 0, got; at < e.size && (got = readSync(fd, buf, 0, Math.min(buf.length, e.size - at), at)) > 0; at += got) h.update(buf.subarray(0, got));
      } catch { h.update('unreadable\n'); } finally { if (fd !== undefined) closeSync(fd); }
    }
    return true;
  };
  return walk(b, '') ? h.digest('hex') : AGY_DIGEST_TOO_BIG;
}

/** Forgets the kept digest when a start clears builtin/: a start beside it before its extraction is
 *  done has nothing to compare with, rather than an older copy's digest. */
export const agyBuiltinForget = (geminiDir: string): void => { extracted.delete(resolve(geminiDir)); };

/**
 * The tripwire for a builtin file changed in place (review M1 rest), after agy's session/new or
 * session/resume. A start that cleared builtin/ (no other agy of this daemon ran on the folder) gets a
 * fresh extraction: its digest is kept. A start beside a running agy cleared nothing and reuses that
 * copy: when it no longer matches, the line says so. In the sandbox builtin/ is closed (none is made),
 * so this only ever speaks with `sandbox: false`, where the agent can write the folder as the owner: a
 * log line, never a refusal, and blind to a change made between the extraction and the digest.
 */
export function agyBuiltinCheck(geminiDir: string, cleared: boolean): string | undefined {
  const k = resolve(geminiDir);
  // Nothing to compare with: not read at all (review L5 of agy-carry).
  if (!cleared && !extracted.has(k)) return undefined;
  const now = agyBuiltinDigest(geminiDir);
  if (cleared) {
    if (now) extracted.set(k, now); else extracted.delete(k);
    // Too big to compare: said, once per folder, so the silence is not read as "unchanged" (recheck 4).
    if (now === AGY_DIGEST_TOO_BIG && !tooBigSaid.has(k)) {
      tooBigSaid.add(k);
      return `builtin has more than ${agyDigestBounds.entries} entries or ${agyDigestBounds.bytes >> 20} MB, so a change in place there is not checked`;
    }
    return undefined;
  }
  const was = extracted.get(k);
  if (!now || was === now) return undefined;
  // Said once per change (review L6 of agy-carry): the next start beside it compares with this copy.
  extracted.set(k, now);
  return `builtin changed since agy extracted it at the start that last cleared it; another agy of this profile still runs, so it was not cleared and this agy loads it as it is now`;
}

/** The start's own check of a chat's agy: clear what agy remakes itself, when no other agy of this
 *  daemon runs on the folder (agyLive; a running one would lose its built-ins and project registry
 *  under it, review H1), then refuse what it would load that Angelia did not give it. The history
 *  replay calls no model and clears nothing: it runs agyLaunchProblems only. While any agy of the
 *  profile runs, nothing is cleared, so with sessions that overlap a plant lives as long as one of them
 *  does (recheck L-3). */
export function agyStartProblems(cwd: string, addDirs: string[], geminiDir: string, skills?: string[], home = homedir()): string[] {
  return agyStartCheck(cwd, addDirs, geminiDir, skills, home).problems;
}

/** agyStartProblems, and the line for the trees left in the daemon's folder (agyTrashNote's), for the
 *  start's log. Both count the trees before the clear gives them to a removal again (recheck 2, L-1):
 *  after it, every one of them is under removal, so none would count. */
export function agyStartCheck(cwd: string, addDirs: string[], geminiDir: string, skills?: string[], home = homedir()): { problems: string[]; note?: string } {
  const trash = join(geminiDir, AGY_TRASH);
  const left = plainDir(geminiDir) && plainDir(trash) ? leftovers(trash, list(trash)) : 0;
  const cleared = agyLive(geminiDir) ? [] : agyClearOwn(geminiDir);
  const launch = agyLaunchProblems(cwd, addDirs, geminiDir, skills, home).filter((l) => !isBoundLine(trash, l));
  const problems = [...cleared, ...(left > AGY_TRASH_BOUND ? [boundLine(trash, left)] : []), ...launch];
  return { problems, ...(left && left <= AGY_TRASH_BOUND ? { note: noteLine(trash, left) } : {}) };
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
