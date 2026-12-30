import { permissionPolicy, type Profile } from '../instance/config/schema.js';
import type { BrainSession } from './brain.js';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mcpLaunch, readRecord, type McpLaunch } from '../capabilities/compile.js';
import { isAgyOrchestrator, NATIVE_AUTO_MODEL, resolveAgyRouterModel, resolveClaudeRouter } from './native-router.js';

/** Variables that switch a CLI from the user's subscription to per-token API billing, or send it
 *  to another endpoint. None of them reaches any agent, whatever its backend: a grok profile's shell
 *  could run `claude`, and a key in the daemon's environment was never meant for the agents.
 *  The Gemini and grok names were read out of their binaries (Gemini's agy 1.2.7, grok 1.0.40, 2026-09-21): an agent may call either CLI as a tool. */
export const STRIP_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI',
  'XAI_API_KEY', 'GROK_CODE_XAI_API_KEY',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY',
];
export const MIN_CLAUDE_VERSION = '2.1.270';

/** Tools a chat's agent never gets. AskUserQuestion waits for a click on a screen the chat does not
 *  have: it is offered in Angelia's launch shape (measured 2026-09-21, claude 2.1.278: listed with
 *  --permission-prompt-tool stdio, gone with this flag); the first onboarded profile called it and
 *  waited forever. Without it the agent asks in its reply, which reaches the chat. The CLI's own
 *  scheduling (CronCreate, CronDelete, CronList, ScheduleWakeup, RemoteTrigger) runs outside Angelia's
 *  routes, rules and limits: later work goes through `angelia jobs` (ADR 0021). The `=` form keeps the
 *  variadic flag from eating the next argument. */
export const DISALLOWED_TOOLS = '--disallowed-tools=AskUserQuestion,CronCreate,CronDelete,CronList,ScheduleWakeup,RemoteTrigger';

/** The built-in tools a customer profile's agent starts with, besides those its table approves by name: no
 *  shell, and none that reaches past the chat (messages to other sessions, worktrees, workflows). */
const CUSTOMER_TOOLS = ['Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep', 'Skill', 'Task', 'TaskStop', 'TodoWrite', 'WebFetch', 'WebSearch', 'ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool'];
/** A customer profile's launch: those tools, and not the owner's own Claude settings and instructions
 *  (~/.claude: allow rules, hooks, CLAUDE.md), which every other profile loads. Measured on 2.1.329. */
export function customerArgs(p: Profile): string[] {
  if (p.role !== 'customer') return [];
  const own = permissionPolicy(p).approve.map((r) => r.replace(/\(.*$/s, '')).filter((t) => /^[A-Za-z]+$/.test(t));
  return ['--setting-sources', 'project,local', '--tools', [...new Set([...CUSTOMER_TOOLS, ...own])].join(',')];
}

/** Is a tmux session of this profile in the owner's Claude app (Remote Control)? Not a customer's: what is
 *  typed there would become part of that customer's session. */
export const inClaudeApp = (p: Pick<Profile, 'role'>): boolean => p.role !== 'customer';
/** Keeps it out whatever else would connect it: Claude Code then refuses the flag, a start setting of the
 *  user's and /remote-control in the session (docs: settings reference; measured from --settings on 2.1.222,
 *  2.1.270 (MIN_CLAUDE_VERSION) and 2.1.358, so customer panes need no higher version). */
const noApp = (p: Profile): Record<string, unknown> => (inClaudeApp(p) ? {} : { disableRemoteControl: true });

export const STOP_HOOK = fileURLToPath(new URL('../../scripts/tui-stop-hook.mjs', import.meta.url));

export interface ClaudeExtraLaunch {
  deny?: string[];
  extraArgs?: string[];
  extraSettings?: Record<string, unknown>;
  stopChecksFile?: string;
  printSettingsFile?: string;
}

/** Write a private 0600 JSON file atomically without following an existing link. */
function writePrivateJson(out: string, obj: Record<string, unknown>): void {
  const tmp = `${out}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    renameSync(tmp, out);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** Print-mode settings with a Stop hook that runs plugin-registered checks (`--checks <file>`). */
export function printHookSettings(
  checksFile: string,
  extra: Record<string, unknown> = {},
  hook = STOP_HOOK,
): Record<string, unknown> {
  return {
    ...extra,
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: `node ${JSON.stringify(hook)} --print --checks ${JSON.stringify(checksFile)}`, timeout: 30 }] }],
    },
  };
}

/** Resolve effective Claude Code model and advisorModel from profile. */
function claudeEffective(p: Profile): { model: string | undefined; advisor: string | undefined } {
  const { model, advisor } = resolveClaudeRouter(p.model, p.router);
  return { model, advisor };
}

/** tmux mode's settings file: the hooks the pane runs (tui.ts), plugin extra settings, and the
 *  profile's MCP keys (mcpLaunch), in the one --settings the pane is started with. Of two --settings
 *  flags only the last counts (measured on claude 2.1.332: an allow list in the first was dropped). */
export function tuiSettings(
  p: Profile,
  hooks: unknown,
  mcp: McpLaunch = mcpLaunch(p.cwd),
  extraSettings?: Record<string, unknown>,
): Record<string, unknown> {
  const { advisor } = claudeEffective(p);
  // In a terminal Claude Code asks once per machine to accept this mode, with "No, exit" chosen, and a chat
  // cannot answer; print mode never asks. The owner chose the mode in the table. Measured on 2.1.358.
  const accepted = p.permission_mode === 'bypassPermissions' ? { skipDangerousModePermissionPrompt: true } : {};
  return { ...accepted, ...mcp.settings, ...(advisor !== undefined ? { advisorModel: advisor } : {}), ...extraSettings, ...(hooks as Record<string, unknown>), ...noApp(p) };
}

/** `mcp`: the MCP launch the daemon took from the profile's guard (guardMcpLaunch); unset, it is read
 *  from the record in the profile's folder (mcpLaunch). `settingsFile`: the compile's copy of its keys
 *  (BrainOptions.mcpSettingsFile), passed by path when it holds exactly them; else they go inline. */
export function claudeArgv(
  p: Profile,
  s: BrainSession,
  bin = 'claude',
  system?: string,
  mcp: McpLaunch = mcpLaunch(p.cwd),
  settingsFile?: string,
  extra?: ClaudeExtraLaunch,
): string[] {
  const a = [bin, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio'];
  if (p.permission_mode === 'bypassPermissions') a.push('--dangerously-skip-permissions');
  else a.push('--permission-mode', p.permission_mode);
  a.push(s.started ? '--resume' : '--session-id', s.id);
  const { model, advisor } = claudeEffective(p);
  if (model) a.push('--model', model);
  if (p.effort) a.push('--effort', p.effort);
  for (const d of p.add_dirs) a.push('--add-dir', d);
  if (p.chrome) a.push('--chrome');
  a.push(...customerArgs(p), DISALLOWED_TOOLS);
  for (const r of extra?.deny ?? []) a.push(`--disallowed-tools=${r}`);
  a.push(...mcp.args);
  if (extra?.extraArgs?.length) a.push(...extra.extraArgs);
  const advisorSettings = advisor !== undefined ? { advisorModel: advisor } : undefined;
  const baseSettings = { ...mcp.settings, ...advisorSettings, ...extra?.extraSettings };
  const settingsObj = extra?.stopChecksFile ? printHookSettings(extra.stopChecksFile, baseSettings) : baseSettings;
  if (Object.keys(settingsObj).length) {
    if (!extra?.stopChecksFile && !advisorSettings && !Object.keys(extra?.extraSettings ?? {}).length && settingsFile && sameKeys(settingsFile, mcp.settings)) {
      a.push('--settings', settingsFile);
    } else if (settingsFile && Object.keys(mcp.settings).length && sameKeys(settingsFile, mcp.settings)) {
      const out = extra?.printSettingsFile ?? `${settingsFile.replace(/\.json$/, '')}.${s.id.slice(0, 8)}.print.json`;
      writePrivateJson(out, settingsObj);
      a.push('--settings', out);
    } else {
      a.push('--settings', JSON.stringify(settingsObj));
    }
  }
  if (system) a.push('--append-system-prompt', system);
  return a;
}

/** The settings file holds these keys and no others (compared as JSON). */
function sameKeys(file: string, settings: Record<string, unknown>): boolean {
  try { return JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))) === JSON.stringify(settings); } catch { return false; }
}

/** A stable, readable name per profile and session: the tmux session and the Remote Control name.
 *  Only an interactive session joins Remote Control (measured 2026-09-19 against claude 2.1.278: in
 *  print mode the flag is accepted and ignored), so print mode never passes it; tui mode does,
 *  but for a customer profile (inClaudeApp). */
export function remoteControlName(p: Profile, s: BrainSession): string {
  const dir = p.cwd.replace(/\/+$/, '').split('/').pop() || 'angelia';
  return `${p.session_prefix ?? 'angelia'}-${dir}-${s.id.slice(0, 8)}`.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+/g, '-').slice(0, 60);
}

/** The same CLI as `claudeArgv`, hosted in a terminal instead of print mode. An interactive
 *  session is the only kind Remote Control registers, so this is what puts a chat in the Claude
 *  app; it also keeps MCP servers warm between turns and lets background tasks outlive a turn.
 *  The answer comes back through the Stop hook in `settings`, not through stdout. */
export function claudeTuiArgv(
  p: Profile,
  s: BrainSession,
  bin: string,
  settings: string,
  name: string,
  system?: string,
  mcp: McpLaunch = mcpLaunch(p.cwd),
  extra?: { deny?: string[]; extraArgs?: string[] },
): string[] {
  const a = [bin];
  if (p.permission_mode === 'bypassPermissions') a.push('--dangerously-skip-permissions');
  else a.push('--permission-mode', p.permission_mode);
  a.push('--settings', settings);
  a.push(s.started ? '--resume' : '--session-id', s.id);
  const { model } = claudeEffective(p);
  if (model) a.push('--model', model);
  if (p.effort) a.push('--effort', p.effort);
  for (const d of p.add_dirs) a.push('--add-dir', d);
  if (p.chrome) a.push('--chrome');
  a.push(...customerArgs(p), DISALLOWED_TOOLS);
  for (const r of extra?.deny ?? []) a.push(`--disallowed-tools=${r}`);
  if (inClaudeApp(p)) a.push('--remote-control', name);
  // The MCP keys are in the settings file (tuiSettings); the flags here.
  a.push(...mcp.args);
  if (extra?.extraArgs?.length) a.push(...extra.extraArgs);
  if (system) a.push('--append-system-prompt', system);
  return a;
}

/** A word the shell takes as it is: an argument with a space or a quote is quoted, and a path
 *  under home is written from `~/`, which keeps a line for the phone short. */
function shellWord(v: string, home: string): string {
  const q = (x: string) => (/^[\w@%+=:,./-]+$/.test(x) ? x : `'${x.replace(/'/g, `'\\''`)}'`);
  return v === home ? '~' : v.startsWith(`${home}/`) ? `~/${q(v.slice(home.length + 1))}` : q(v);
}

/** The chat's Claude Code session, for the owner at a terminal: `/status` prints it, so the work goes
 *  on at the desk. What the chat runs comes along (its folder, permissions, model, effort, extra
 *  folders, MCP servers and connectors, no auto memory); what only a chat needs stays out (print mode, the self
 *  prompt, the Stop hook, Remote Control, the screen tools refused). */
/** `o.mcp`: the launch from the guard; `o.settingsFile`: the copy of its MCP keys in the state folder
 *  (launchSettingsFile), passed by path so the line names no address. Without a file that holds
 *  exactly them the keys go inline. */
export function claudeTerminalLine(p: Profile, id: string, home = homedir(), o: { mcp?: McpLaunch; settingsFile?: string } = {}): string {
  const w = (v: string) => shellWord(v, home);
  // Not prompt suggestions off: at a terminal a person reads them as Claude Code draws them.
  const a = [`cd ${w(p.cwd)}`, '&&', ...Object.entries(MEMORY_ENV).map(([k, v]) => `${k}=${v}`), w(p.bin ?? 'claude')];
  if (p.permission_mode === 'bypassPermissions') a.push('--dangerously-skip-permissions');
  else if (p.permission_mode !== 'default') a.push('--permission-mode', p.permission_mode);
  a.push('--resume', id);
  const { model, advisor } = claudeEffective(p);
  if (model) a.push('--model', w(model));
  if (p.effort) a.push('--effort', p.effort);
  for (const d of p.add_dirs) a.push('--add-dir', w(d));
  if (p.chrome) a.push('--chrome');
  a.push(...customerArgs(p).map(w));
  const mcp = o.mcp ?? mcpLaunch(p.cwd);
  a.push(...mcp.args.map(w));
  // The file only when it holds exactly these keys: one that is gone or another would start a session
  // with other MCP servers than the chat's.
  const hasMcpFile = !!(o.settingsFile && Object.keys(mcp.settings).length && sameKeys(o.settingsFile, mcp.settings));
  const own = { ...(advisor !== undefined ? { advisorModel: advisor } : {}), ...noApp(p) };
  const settingsObj = { ...mcp.settings, ...own };
  if (Object.keys(settingsObj).length) {
    if (hasMcpFile) {
      if (!Object.keys(own).length) {
        a.push('--settings', w(o.settingsFile!));
      } else {
        const out = `${o.settingsFile!.replace(/\.json$/, '')}.${id.slice(0, 8)}.terminal.json`;
        try { writePrivateJson(out, settingsObj); a.push('--settings', w(out)); }
        catch { a.push('--settings', w(o.settingsFile!)); }
      }
    } else {
      a.push('--settings', w(JSON.stringify(settingsObj)));
    }
  }
  return a.join(' ');
}

/** Set for every Claude Code session Angelia starts, in print and tmux mode alike. Claude's auto
 *  memory keeps one folder per git repository (code.claude.com/docs/en/memory, 2.1.285), and every
 *  profile in the workspace shares its repository: each would load at start, and add to, what the
 *  others saved. A profile keeps its memory in its own folder instead.
 *
 *  Prompt suggestions off: Claude Code draws a reply it guesses in the empty box, dim, and a plain
 *  capture of the screen reads it as typed text (0.4.11; boxTyped reads it right where one is drawn). */
const MEMORY_ENV: Record<string, string> = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
export const CLAUDE_ENV: Record<string, string> = { ...MEMORY_ENV, CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0' };

export function childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!STRIP_ENV.includes(k)) env[k] = v;
  return safeGitEnv(env);
}

/** `safe.bareRepository=explicit` for every git a child starts outside a sandbox (an agent, a reviewer,
 *  a job): a folder a sandboxed agent made into a bare repo (HEAD, objects, refs, config) is then not
 *  read as one, so its config (diff.external, core.pager) runs nothing. Added through GIT_CONFIG_COUNT,
 *  after any entries already there; added unless the last such entry already says explicit. */
export function safeGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10);
  const count = Number.isInteger(n) && n >= 0 ? n : 0;
  // Git takes the last entry for a key: a later `all` beats an earlier `explicit` (recheck L3).
  let last: string | undefined;
  for (let i = 0; i < count; i++) if (env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === 'safe.barerepository') last = env[`GIT_CONFIG_VALUE_${i}`];
  if (last?.toLowerCase() === 'explicit') return env;
  return addGitConfig(env, 'safe.bareRepository', 'explicit');
}

/** One more GIT_CONFIG_* entry, after those already there. */
function addGitConfig(env: NodeJS.ProcessEnv, key: string, value: string): NodeJS.ProcessEnv {
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10);
  const count = Number.isInteger(n) && n >= 0 ? n : 0;
  env[`GIT_CONFIG_KEY_${count}`] = key;
  env[`GIT_CONFIG_VALUE_${count}`] = value;
  env.GIT_CONFIG_COUNT = String(count + 1);
  return env;
}

/** For an agent in Angelia's sandbox (pi, agy), where the repo's config is closed: no branch tracking
 *  set up on its own. `git switch <remote branch>` and `git checkout -b x origin/y` would print "set up
 *  to track" and write nothing; with this they track nothing and say nothing (review 3, L3). An explicit
 *  `git branch -u` still prints that line: the guide says so. */
export function sandboxGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return addGitConfig(env, 'branch.autoSetupMerge', 'false');
}

export function versionAtLeast(actual: string, min: string): boolean {
  const a = actual.split('.').map(Number);
  const m = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) > (m[i] ?? 0)) return true;
    if ((a[i] ?? 0) < (m[i] ?? 0)) return false;
  }
  return true;
}

/** grok (Grok Build) as an ACP agent over stdio. Sessions are created and resumed inside the
 *  protocol, so argv carries only model, effort and the permission stance. No self prompt here:
 *  measured 2026-09-21 on grok 1.0.40, `--rules` is accepted before `agent stdio` and ignored, so
 *  grok gets it from the profile's CLAUDE.md instead (self.ts). */
export function grokArgv(p: Profile, bin = 'grok'): string[] {
  const a = [bin];
  a.push('--permission-mode', p.permission_mode);
  a.push('agent');
  const model = (typeof p.router === 'string' && NATIVE_AUTO_MODEL.test(p.router) ? p.router : undefined) ?? p.model;
  if (model) a.push('-m', model);
  // Passed as is: measured 2026-09-21 on grok 1.0.40, every level from low to max answers a turn.
  if (p.effort) a.push('--reasoning-effort', p.effort);
  if (p.permission_mode === 'bypassPermissions') a.push('--always-approve');
  a.push('stdio');
  return a;
}

/** Read-only tools for plan mode: pi has no plan mode of its own. */
export const PI_PLAN_TOOLS = 'read,grep,find,ls';

/** pi in RPC mode. Measured 2026-09-25 on pi 0.86.1: `--session-id` creates the session under the
 *  given id or resumes it, and `--append-system-prompt` is honoured in RPC mode. The permission
 *  stance is not on argv: the gate extension reads it from the environment (pi-gate.ts). A compiled
 *  profile's skills are passed one by one; pi does not read Claude's skills folder. */
export function piArgv(p: Profile, s: BrainSession, bin = 'pi', system?: string, gate?: string): string[] {
  const a = [bin, '--mode', 'rpc', '--session-id', s.id];
  const model = (typeof p.router === 'string' && NATIVE_AUTO_MODEL.test(p.router) ? p.router : undefined) ?? p.model;
  if (model) a.push('--model', model);
  // Passed as is: pi's levels (off, minimal, low, medium, high, xhigh, max) include all of Angelia's.
  if (p.effort) a.push('--thinking', p.effort);
  if (p.permission_mode === 'plan') a.push('--tools', PI_PLAN_TOOLS);
  for (const path of Object.values(readRecord(p.cwd)?.links ?? {})) a.push('--skill', path);
  if (gate) a.push('-e', gate);
  if (system) a.push('--append-system-prompt', system);
  return a;
}

/** The model an agy profile runs when it names none (owner decision, 2026-11-21). */
export const AGY_DEFAULT_MODEL = 'gemini-4-hydrogen-high';
/** agy's effort levels: the last word of its model ids (session/new availableModels, agy 1.5.14). */
const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

/** The model id agy is set to: the profile's model, else the default. agy has no effort setting of its
 *  own: the level is the id's suffix, so an `effort` replaces the suffix the id has, or is added
 *  (max, which agy has not, becomes xhigh). */
export function agyModel(p: Profile, available: string[] = []): string {
  const model = resolveAgyRouterModel(p.model, p.router, available) ?? AGY_DEFAULT_MODEL;
  if (isAgyOrchestrator(model)) return model;
  if (!p.effort) return model;
  const level = p.effort === 'max' ? 'xhigh' : p.effort;
  const parts = model.split('-');
  const base = AGY_EFFORTS.includes(parts[parts.length - 1]) ? parts.slice(0, -1).join('-') : model;
  return `${base}-${level}`;
}

/** agy (Antigravity CLI) as an ACP agent over stdio. Sessions and the model are set inside the
 *  protocol (brain/agy.ts). `--gemini-dir` is the profile's own folder for agy's settings, MCP config
 *  and conversations, never the owner's ~/.gemini. Never `--dangerously-skip-permissions`: Angelia
 *  answers every permission request. */
export function agyArgv(p: Profile, geminiDir: string, bin = 'agy'): string[] {
  const a = [bin, 'acp', '--gemini-dir', geminiDir];
  for (const d of p.add_dirs) a.push('--add-dir', d);
  return a;
}
