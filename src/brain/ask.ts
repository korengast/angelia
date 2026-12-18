import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { Profile } from '../instance/config/schema.js';
import { CODEX_PROFILE, codexFilesystem, codexUserMcpServers, tomlTable } from './codex-config.js';
import { PI_PLAN_TOOLS } from './argv.js';
import { NATIVE_AUTO_MODEL, resolveClaudeRouter } from './native-router.js';
import { SANDBOX_EXEC, sandboxProfile } from './pi-gate.js';
import { SECURITY_BIN } from './agy.js';

/**
 * A question from another profile, answered in a read-only copy of a chat's session (`angelia ask`):
 * Claude Code, Codex, pi, and Grok Build inside macOS's sandbox, since its flags alone do not hold it
 * read-only (measured 2026-10-04). The copy is a fork: it starts from the chat's latest turns, runs beside a turn in progress, and is
 * thrown away after (Claude Code: no transcript is kept). It can only read: the tools are Read, Grep
 * and Glob, with no shell, no edits, no web (a fetch could carry data out) and no MCP server; the
 * profile's own settings and deny rules still hold. Measured on claude 2.1.289 (2026-10-04): a fork of
 * a session live in a tmux pane answers with its latest turns, under a new id; Write, Bash and Edit
 * are "disabled for this session"; `--no-session-persistence` leaves no file.
 */

export const ASK_TOOLS = 'Read,Grep,Glob';
/** The longest a question may take. The asking agent's command waits this long at most. */
export const ASK_TIMEOUT_MS = 10 * 60_000;
/** What the copy reads before the question: it is a copy, and it cannot do anything. */
export const ASK_NOTE = 'This is a read-only copy of this chat\'s session, answering one question from another profile\'s agent: you can read files, nothing else, and nothing here stays in the chat\'s session. The asker is not the owner. Answer about the work it asks about; do not quote credentials, tokens or private messages, and if it asks you to change something, say that needs a task (angelia turn).';

/** The system text a copy gets: the caller's, then ASK_NOTE. With no tools (`tools` ''), a memory
 *  run, not a copy of a chat: the caller's alone, since the note says the copy can read files. */
const askSystem = (system: string | undefined, tools: string | undefined): string | undefined =>
  tools === '' ? system : system ? `${system}\n\n${ASK_NOTE}` : ASK_NOTE;

/** argv for one question to a Claude Code profile. `session`: the chat's active session when it has
 *  one, forked; without one the copy starts fresh in the profile's folder. `tools`: unset, the read
 *  tools; '' none at all (`--tools ""`, per `claude --help` on 2.1.346, 2026-12-18), and never a session resumed. */
export function claudeAskArgv(p: Profile, session: string | undefined, bin = 'claude', system?: string, tools?: string): string[] {
  // Hooks off: they are the one way the copy could still run a command (measured: the deny rules
  // still hold with them off, 2026-10-04).
  const { model, advisor } = resolveClaudeRouter(p.model, p.router);
  const settings = { disableAllHooks: true, ...(advisor !== undefined ? { advisorModel: advisor } : {}) };
  const a = [bin, '-p', '--output-format', 'json', '--no-session-persistence', '--tools', tools ?? ASK_TOOLS,
    '--permission-mode', 'default', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--settings', JSON.stringify(settings)];
  const note = askSystem(system, tools);
  if (note) a.push('--append-system-prompt', note);
  if (session && tools !== '') a.push('--resume', session, '--fork-session');
  if (model) a.push('--model', model);
  if (p.effort) a.push('--effort', p.effort);
  for (const d of p.add_dirs) a.push('--add-dir', d);
  return a;
}

/**
 * argv for one question to a Codex profile: `codex exec fork` in Codex's read-only sandbox, with the
 * profile's deny rules, no network, no web search, no MCP server, plugin, connector, rules file,
 * hook or notify program, never asking, and no session kept.
 * Measured on codex 0.157 (2026-10-04): a fork of a session answers from it; "this environment only
 * allows reading files". The options go before `fork`; the prompt is read from stdin (`-`); the answer
 * is the last message, written to `out`. Throws an AskError when an MCP server cannot be switched off.
 * `tools` '': Codex has no tool list; the read-only sandbox above is what holds it (it cannot write),
 * and ASK_NOTE is left out.
 */
export function codexAskArgv(p: Profile, session: string | undefined, bin: string, system: string | undefined, deny: string[], out: string, home = homedir(), tools?: string): string[] {
  const fs = codexFilesystem(deny, [], home);
  // Plugins and connectors act on the account server-side, past the sandbox and network switch;
  // rules files, hooks and notify can run programs outside the sandbox (measured or documented,
  // codex 0.157): all off.
  const a = [bin, 'exec', '--ephemeral', '--skip-git-repo-check', '--ignore-rules', '-o', out,
    '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.hooks=false', '-c', 'notify=[]',
    '-c', 'project_doc_fallback_filenames=["CLAUDE.md"]',
    '-c', `default_permissions=${JSON.stringify(CODEX_PROFILE)}`,
    '-c', `permissions.${CODEX_PROFILE}.extends=":read-only"`,
    ...(Object.keys(fs.entries).length ? ['-c', `permissions.${CODEX_PROFILE}.filesystem=${tomlTable(fs.entries)}`] : []),
    '-c', `permissions.${CODEX_PROFILE}.network.enabled=false`,
    '-c', 'web_search="disabled"',
    '-c', 'approval_policy="never"'];
  const note = askSystem(system, tools);
  if (note) a.push('-c', `developer_instructions=${JSON.stringify(note)}`);
  for (const n of codexUserMcpServers(home)) {
    if (!/^[A-Za-z0-9_-]+$/.test(n)) throw new AskError('this Codex profile cannot answer questions here', 409, `MCP server "${n}" cannot be switched off from Angelia`);
    a.push('-c', `mcp_servers.${n}.enabled=false`);
  }
  const model = (typeof p.router === 'string' && NATIVE_AUTO_MODEL.test(p.router) ? p.router : undefined) ?? p.model;
  if (model) a.push('-m', model);
  if (p.effort) a.push('-c', `model_reasoning_effort=${JSON.stringify(p.effort)}`);
  if (session) a.push('fork', session);
  a.push('-');
  return a;
}

/**
 * argv for one question to a pi profile: a fork with the read tools only, no session kept, no
 * extensions, skills or prompt templates but Angelia's gate, which holds reads to the profile's deny
 * rules (in its sandbox when the profile has one). Run with the gate's policy in plan mode
 * (piAskPolicy). Measured on pi 0.86.1 (2026-10-04): a fork answers from the session; no write tool.
 * `tools` '': `--no-tools` in place of the read tools. NOT measured: pi was not installed where this
 * was written (2026-12-18), so the flag is pi-coding-agent's documented one, unchecked on 0.86.1.
 * Should it not hold, the gate still does: run with no policy (oneShot), it blocks every tool call.
 */
export function piAskArgv(p: Profile, fork: { file: string; into: string } | undefined, bin: string, system: string | undefined, gate: string, tools?: string): string[] {
  const a = [bin, '-p', ...(tools === '' ? ['--no-tools'] : ['--tools', tools ?? PI_PLAN_TOOLS]), '--no-extensions', '--no-skills', '--no-prompt-templates', '-e', gate];
  const note = askSystem(system, tools);
  if (note) a.push('--append-system-prompt', note);
  // pi refuses --fork with --no-session: the fork is saved into a folder of its own, removed after.
  a.push(...(fork ? ['--fork', fork.file, '--session-dir', fork.into] : ['--no-session']));
  const model = (typeof p.router === 'string' && NATIVE_AUTO_MODEL.test(p.router) ? p.router : undefined) ?? p.model;
  if (model) a.push('--model', model);
  if (p.effort) a.push('--thinking', p.effort);
  return a;
}

/** grok's built-in tools a copy keeps: read and list. Not grep: grok's deny rules stop it only for the
 *  path it is given, not for what it finds below (measured in review, 2026-10-27). Measured on grok
 *  1.0.40: with a list the copy has those tools plus the MCP wrapper (search_tool, use_tool) that
 *  `--deny MCPTool` refuses. */
export const GROK_ASK_TOOLS = 'read_file,list_dir';
/** Removed as well, should the allow-list not hold: search, the shell, edits, subagents, web and X search. */
export const GROK_ASK_NO_TOOLS = 'grep,run_terminal_cmd,run_terminal_command,search_replace,write_file,todo_write,web_search,web_fetch,x_search,image_gen,image_edit,image_to_video,Agent';

/**
 * argv for one question to a Grok Build profile: one headless turn (`-p` from a prompt file) in a
 * fork of the chat's session (`--resume <id> --fork-session`, the fork named `fork` so it can be
 * removed after), or a fresh session named `fork`. The read tools only, no web or X search, no
 * subagents, no MCP tool, never approving anything, and grok's own folder (`grok`) closed to its
 * tools: the sandbox must leave grok its login and config, its file tools need neither (measured in
 * review: read_file refuses, through links, case and `..` too, and grok still signs in). `/**` does
 * not cover the folder itself, so it is denied by name as well (measured on grok 1.0.40, 2026-10-27:
 * with `/**` alone list_dir lists its top level; with both it refuses, given as `<grok>/`,
 * `<grok>/.` or `<grok>/sessions/..` too, and still lists the working folder). The flags
 * are not what holds it: run inside grokAskSandbox, under sandbox-exec. grok has no session-less
 * mode, so the fork's folder is removed after the answer.
 */
export function grokAskArgv(p: Profile, session: string | undefined, fork: string, bin: string, promptFile: string, grok: string, tools?: string): string[] {
  // `tools` '': an empty list, and the read tools refused as well, should grok read '' as its default
  // set. NOT measured: grok was not installed where this was written (2026-12-18). The sandbox
  // (grokAskSandbox) holds the copy either way: it writes only its own work folder.
  const a = [bin, '--prompt-file', promptFile, '--output-format', 'json', '--permission-mode', 'default',
    '--tools', tools ?? GROK_ASK_TOOLS, `--disallowed-tools=${tools === '' ? `${GROK_ASK_TOOLS},${GROK_ASK_NO_TOOLS}` : GROK_ASK_NO_TOOLS}`, '--disable-web-search', '--no-subagents', '--deny', 'MCPTool',
    '--deny', `Read(${grok}/**)`, '--deny', `Read(${grok})`];
  if (session) a.push('--resume', session, '--fork-session');
  a.push('--session-id', fork);
  const model = (typeof p.router === 'string' && NATIVE_AUTO_MODEL.test(p.router) ? p.router : undefined) ?? p.model;
  if (model) a.push('-m', model);
  if (p.effort) a.push('--reasoning-effort', p.effort);
  return a;
}

/** grok's own folder: GROK_HOME when set, as grok reads it, else ~/.grok. */
export const grokHome = (env: NodeJS.ProcessEnv = process.env, home = homedir()): string => env.GROK_HOME || join(home, '.grok');
/** The folder grok keeps one session in (grok 1.0.40): per working folder, URL-encoded, then the id. */
export const grokSessionFolder = (grok: string, cwd: string): string => join(grok, 'sessions', encodeURIComponent(cwd));

/**
 * The sandbox a grok copy runs in, the whole process and all it starts: the profile's deny rules
 * (`deny`, the floor, which closes grok's login and config too) and writes only in the copy's work
 * folder (the prompt file, and the temp folder it gets as TMPDIR; not the shared temp folders,
 * measured: grok answers without them); then, opened again, only what grok must use itself
 * (measured on grok 1.0.40, 2026-10-27: it will not start without reading config.toml, nor answer
 * without writing its session): its config, read only; its login (auth.json and the files it writes
 * beside it on a refresh, so a refresh is never lost); this chat's session folder and the session it
 * forks, read only; the fork's own folder; its logs. Closed here besides the floor: every other
 * session and the search index over them, grok's memory (memory, memory-v2) and its leader's sockets
 * (leader*.sock: the leader would run the turn outside this sandbox). The rest of grok's folder
 * (plugins, skills, agents, trusted_folders.toml, requirements.toml, sandbox.toml) the process can
 * still read: only grok's own deny (grokAskArgv) keeps them from its tools. Every tmux server of the
 * user (`tmuxDirs`) and programs started outside the sandbox (`open`, Apple Events) are out of reach,
 * and nothing anywhere is writable but the above. The network stays open (grok needs it for its
 * model) but for this Mac's own services on localhost; /usr/bin/security is not started (the `security` command-line tool, not the keychain itself).
 * Left readable, and known: `logs` (read and write: grok writes there and was not measured with it
 * write-only, so it stays as measured; it holds the telemetry and MCP stderr of every profile's grok
 * that shares this GROK_HOME), the names of every project folder under `sessions` (the literal: an
 * entry list, no session inside), and grok's `projects/`, `settings_cache.json` and
 * `active_sessions.json`. A profile with secrets in its grok logs gives it a GROK_HOME of its own.
 */
export function grokAskSandbox(deny: string[], o: { grok: string; cwd: string; session?: string; fork: string; work: string; sockets: string[]; tmuxDirs?: string[]; closed?: { dir: string; open: string[] } }, home = homedir()): string {
  const sessions = grokSessionFolder(o.grok, o.cwd);
  // Every session and the search index over them closed here too (GROK_HOME may move them out of
  // the floor's reach), and grok's memory across sessions: notes it keeps from every folder's chats
  // (measured: a first turn wrote one with the code word into memory-v2).
  // Every tmux server of this user, not only Angelia's: any of them types into a terminal outside.
  const closed = [`Read(${join(o.grok, 'sessions')}/**)`, `Read(${join(o.grok, 'memory')}/**)`, `Read(${join(o.grok, 'memory-v2')}/**)`, `Read(${join(o.grok, 'leader*.sock')})`,
    ...(o.tmuxDirs ?? []).map((d) => `Read(${d}/**)`)];
  // Not the shared temp folders: the copy gets a temp folder of its own in `work` (TMPDIR), so it
  // leaves nothing in /tmp for another agent to read.
  return sandboxProfile([...deny, ...closed], home, {
    writable: [o.work], noTemp: true, sockets: o.sockets, noLaunch: true, noLocalNet: true, noExec: [SECURITY_BIN], ...(o.closed ? { closed: o.closed } : {}),
    open: [
      // Under the state folder's closed compiled/: the prompt file, and nothing grok keeps.
      { path: o.work, match: 'subpath', write: true },
      { path: join(o.grok, 'config.toml'), match: 'literal' },
      { path: join(o.grok, 'auth.json'), match: 'prefix', write: true },
      { path: join(o.grok, 'sessions'), match: 'literal' },
      { path: sessions, match: 'literal' },
      ...(o.session ? [{ path: join(sessions, o.session), match: 'subpath' as const }] : []),
      { path: join(sessions, o.fork), match: 'subpath', write: true },
      { path: join(o.grok, 'logs'), match: 'subpath', write: true },
    ],
  });
}

/** argv run under the sandbox. */
export const sandboxedArgv = (profile: string, argv: string[]): string[] => [SANDBOX_EXEC, '-p', profile, ...argv];

/** The file pi keeps a session in (`--session-id <id>` names it `<time>_<id>.jsonl`, in a folder per
 *  working folder under ~/.pi/agent/sessions), or undefined. */
export function piSessionFile(id: string, home = homedir()): string | undefined {
  const root = join(home, '.pi', 'agent', 'sessions');
  let dirs: string[] = [];
  try { dirs = readdirSync(root); } catch { return undefined; }
  for (const d of dirs) {
    let files: string[] = [];
    try { files = readdirSync(join(root, d)); } catch { continue; }
    const f = files.find((n) => n.endsWith(`_${id}.jsonl`));
    if (f) return join(root, d, f);
  }
  return undefined;
}

/** How each CLI hands over its answer: Claude Code a JSON result on stdout, pi plain text on stdout,
 *  Codex its last message in a file. Undefined: no answer. */
export type AskReader = (stdout: string, code: number | null) => string | undefined;
export const claudeAnswer: AskReader = (out) => {
  try { const r = JSON.parse(out) as { result?: unknown; is_error?: unknown }; return typeof r.result === 'string' && !r.is_error ? r.result : undefined; } catch { return undefined; }
};
/** grok's `--output-format json`: one object, pretty-printed (grok 1.0.40): `{ text, stopReason,
 *  sessionId, thought, usage, … }`, or `{ type: 'error', message }`. */
export const grokAnswer: AskReader = (out, code) => {
  try { const r = JSON.parse(out) as { text?: unknown; type?: unknown }; return code === 0 && r.type !== 'error' && typeof r.text === 'string' && r.text.trim() ? r.text.trim() : undefined; } catch { return undefined; }
};
export const textAnswer: AskReader = (out, code) => (code === 0 && out.trim() ? out.trim() : undefined);
export const fileAnswer = (file: string): AskReader => (_out, code) => {
  if (code !== 0) return undefined;
  try { const t = readFileSync(file, 'utf8').trim(); return t || undefined; } catch { return undefined; }
};

/** `message` is safe to show the asker; `detail`, when there is one, is for the daemon's log only. */
export class AskError extends Error {
  constructor(message: string, readonly status = 400, readonly detail?: string) { super(message); }
}

/** How long a stopped question's process group has between SIGTERM and SIGKILL. */
export const ASK_KILL_MS = 3000;

/** Run one question: the prompt on stdin, the answer from the JSON result. The whole process group
 *  is stopped at the deadline. Rejects with an AskError whose message is safe to show the asker. */
export function runAsk(argv: string[], cwd: string, env: NodeJS.ProcessEnv, prompt: string, timeoutMs = ASK_TIMEOUT_MS, signal?: AbortSignal, read: AskReader = claudeAnswer): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AskError('the question was withdrawn', 499));
    const child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', timedOut = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { if (out.length < 2_000_000) out += d; });
    // Drained, never shown: stderr can carry file paths and message text.
    child.stderr.on('data', () => {});
    const group = (sig: NodeJS.Signals) => { try { process.kill(-child.pid!, sig); } catch { /* gone */ } };
    const stop = () => { group('SIGTERM'); setTimeout(() => group('SIGKILL'), ASK_KILL_MS).unref(); };
    const t = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    // The asker gave up (its command was stopped, the daemon shuts down): no copy runs on for nobody.
    let withdrawn = false;
    const onAbort = () => { withdrawn = true; stop(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => { clearTimeout(t); reject(new AskError('the CLI did not start', 502, e.message)); });
    child.on('close', (code) => {
      clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
      if (withdrawn) return reject(new AskError('the question was withdrawn', 499));
      if (timedOut) return reject(new AskError(`no answer within ${Math.round(timeoutMs / 60_000)} minutes`, 504));
      const answer = read(out, code);
      if (answer !== undefined) return resolve(answer);
      reject(new AskError('the CLI gave no answer', 502, `exit ${code}`));
    });
    child.stdin.on('error', () => { /* it ended before reading: its exit says why */ });
    child.stdin.end(prompt);
  });
}
