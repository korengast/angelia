import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { effectiveProfile, type Profile, type Route } from '../instance/config/schema.js';
import { readPlainText } from '../core/paths.js';
import { MIN_CLAUDE_VERSION, versionAtLeast } from './argv.js';
import { locateBin } from './locate.js';
import { tmux, type TmuxResult } from './tmux.js';

export const HOOK = fileURLToPath(new URL('../../scripts/tui-stop-hook.mjs', import.meta.url));
export const PERMISSION_HOOK = fileURLToPath(new URL('../../scripts/tui-permission-hook.mjs', import.meta.url));
/** Claude's limit for the permission hook, in seconds: past the hook's own give-up, which is past the
 *  daemon's ten-minute deny. */
const PERMISSION_HOOK_TIMEOUT_S = 900;
export const PRETOOL_HOOK = fileURLToPath(new URL('../../scripts/tui-pretool-hook.mjs', import.meta.url));
/** Past the PreToolUse hook's own longest wait (15 s). */
const PRETOOL_HOOK_TIMEOUT_S = 30;

/** Settings files Claude Code merges with ours that carry a Stop hook of their own. */
export function otherStopHooks(cwd: string, home = homedir()): string[] {
  const files = [join(home, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')];
  return files.filter((f) => {
    try { const h = JSON.parse(readPlainText(f))?.hooks?.Stop; return Array.isArray(h) && h.length > 0; } catch { return false; }
  });
}

/** The settings files Claude Code merges with ours, in a pane started in `cwd`. */
function mergedSettingsFiles(cwd: string, home: string): string[] {
  return [join(home, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json'),
    '/Library/Application Support/ClaudeCode/managed-settings.json', '/etc/claude-code/managed-settings.json'];
}

const readJson = (f: string): Record<string, unknown> | null => {
  try { const v: unknown = JSON.parse(readPlainText(f)); return v && typeof v === 'object' ? v as Record<string, unknown> : null; } catch { return null; }
};
const hasHook = (hooks: unknown, event: string): boolean => {
  const h = hooks && typeof hooks === 'object' ? (hooks as Record<string, unknown>)[event] : undefined;
  return Array.isArray(h) && h.length > 0;
};

/**
 * Where a PreToolUse hook other than Angelia's would run in a pane started in `cwd`: the settings files
 * Claude Code merges with ours, and the hooks files of the plugins they enable (as installed_plugins.json
 * places them). Such a hook runs next to Angelia's and can still be at work after Angelia's has ended,
 * so the lock that keeps a dialog from opening under a typed-in Enter no longer holds (tui.ts, absorb).
 * A plugin that registers its hooks from code (`modules`) cannot be read here and is not named.
 */
export function otherPreToolUseHooks(cwd: string, home = homedir()): string[] {
  const out: string[] = [];
  const enabled = new Set<string>();
  for (const f of mergedSettingsFiles(cwd, home)) {
    const s = readJson(f);
    if (!s) continue;
    if (hasHook(s.hooks, 'PreToolUse')) out.push(f);
    const plugins = s.enabledPlugins;
    if (plugins && typeof plugins === 'object') for (const [name, on] of Object.entries(plugins)) { if (on === true) enabled.add(name); else enabled.delete(name); }
  }
  const installed = readJson(join(home, '.claude', 'plugins', 'installed_plugins.json'));
  const table = (installed?.plugins ?? installed ?? {}) as Record<string, unknown>;
  for (const name of enabled) {
    const rows = Array.isArray(table[name]) ? table[name] as { installPath?: unknown }[] : [];
    for (const r of rows) {
      if (typeof r?.installPath !== 'string') continue;
      const file = join(r.installPath, 'hooks', 'hooks.json');
      if (hasHook(readJson(file)?.hooks, 'PreToolUse')) out.push(`plugin ${name} (${file})`);
    }
  }
  return out;
}

function tuiTargets(profiles: Record<string, Profile>, routes: Route[] = []): { prefix: string; label: string; cwd: string }[] {
  const out: { prefix: string; label: string; cwd: string }[] = [];
  for (const [name, p] of Object.entries(profiles)) {
    if (p.tui && p.backend === 'claude-code') out.push({ prefix: `profiles.${name}`, label: name, cwd: p.cwd });
  }
  routes.forEach((r, i) => {
    if (r.tui === undefined && r.backend === undefined) return;
    const p = profiles[r.profile];
    if (!p) return;
    const eff = effectiveProfile(p, r);
    if (eff.tui && eff.backend === 'claude-code' && !(p.tui && p.backend === 'claude-code')) {
      const label = `routes[${i}] (${r.platform} ${r.chat})`;
      out.push({ prefix: label, label, cwd: eff.cwd });
    }
  });
  return out;
}

/** One warning per tui profile or route whose Stop hook would run beside Angelia's. */
export function tuiHookWarnings(profiles: Record<string, Profile>, home = homedir(), routes: Route[] = []): string[] {
  return tuiTargets(profiles, routes).flatMap(({ prefix, cwd }) => {
    const f = otherStopHooks(cwd, home);
    return f.length ? [`${prefix}: tui: true, and ${f.join(', ')} has a Stop hook of its own; it runs after every Angelia turn too, since --settings merges hooks instead of replacing them`] : [];
  });
}

/** The oldest tmux a pane can start in: `new-session -e` came in 3.2. */
export const TMUX_MIN = '3.2';
/** What tmux mode finds: tmux to start panes in, none, or one older than TMUX_MIN. A version with no number
 *  in it ("tmux master") is a new one. */
export type TmuxState = 'ok' | 'missing' | 'old';
export function tmuxStateOf(version: string | null): TmuxState {
  if (version === null) return 'missing';
  const m = /(\d+)\.(\d+)/.exec(version);
  return m && (Number(m[1]) < 3 || (Number(m[1]) === 3 && Number(m[2]) < 2)) ? 'old' : 'ok';
}
/** The tmux on PATH or in the usual install folders (locateBin), asked for its version. */
export function tmuxState(env: NodeJS.ProcessEnv = process.env): TmuxState {
  const bin = locateBin('tmux', env);
  return tmuxStateOf(bin ? tmuxVersion(bin) : null);
}

/** `tmux -V` as printed ("tmux 3.6a"), or null when tmux is not installed. */
export function tmuxVersion(bin = 'tmux'): string | null {
  try { return execFileSync(bin, ['-V'], { encoding: 'utf8', timeout: 5000 }).trim(); } catch { return null; }
}

/**
 * tmux sanitises a pasted buffer only from 3.7 on ("Pass paste buffer through vis(3)", CHANGES 3.6b
 * to 3.7). Before that, an escape sequence inside a message could end the paste early and type the
 * rest into the CLI. Angelia strips control characters from every message (cleanText), so this is a
 * warning and not a refusal; the upgrade closes whatever tmux itself might still let through.
 */
export function tmuxWarnings(profiles: Record<string, Profile>, version: string | null = tmuxVersion(), platform: NodeJS.Platform = process.platform, routes: Route[] = []): string[] {
  const tui = tuiTargets(profiles, routes).map((t) => t.label);
  if (!tui.length) return [];
  if (version === null) return [`tui: true in ${tui.join(', ')}, and tmux is not installed: those chats cannot start. brew install tmux`];
  if (tmuxStateOf(version) === 'old') return [`tui: true in ${tui.join(', ')}, and ${version} is older than ${TMUX_MIN}: those chats cannot start. Upgrade tmux, or set tui: false`];
  const m = /(\d+)\.(\d+)/.exec(version);
  if (!m || Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 7)) return [];
  return [`tui: true in ${tui.join(', ')}, and ${version} is older than 3.7, which is the first to clean pasted text. Angelia strips control characters from messages, but upgrade: ${platform === 'darwin' ? 'brew upgrade tmux' : 'upgrade tmux to 3.7+'}, then tmux -L angelia kill-server when the chats are quiet (every pane resumes on its next message)`];
}

/** What a pane was launched with, minus the one pair that differs between a first launch and a
 *  resume of the same session. A pane from before fingerprints existed has none, so it counts as stale.
 *  The Stop hook's script path counts too: Claude reads its settings once, at launch, so a pane
 *  started before the package moved would keep calling a script that is no longer there. */
export function launchFingerprint(argv: string[], hook = HOOK, extra: string[] = []): string {
  const a = [...argv];
  const i = a.findIndex((x) => x === '--resume' || x === '--session-id');
  if (i !== -1) a.splice(i, 2);
  return createHash('sha256').update([...a, `hook=${hook}`, ...extra].join('\0')).digest('hex');
}

const why = (r: TmuxResult): string => (r.timedOut ? 'tmux did not answer in time' : r.err.trim() || 'the tmux call failed');

/** Take names out of the global environment of Angelia's tmux server, when one is running. A server
 *  keeps the environment of whatever started it for as long as it lives, and hands it to every new
 *  pane: one started by a daemon that still held the bot token would give it to every agent after
 *  an upgrade. Returns the names that were there, never their values. Throws when tmux did not do it. */
export async function scrubTmuxServer(names: string[], env?: NodeJS.ProcessEnv): Promise<string[]> {
  const r = await tmux(['show-environment', '-g'], { env });
  if (r.code !== 0) {
    if (r.missing || /no server running|error connecting to/.test(r.err)) return []; // nothing to clean
    throw new Error(why(r));
  }
  const present = new Set(r.out.split('\n').map((l) => l.split('=')[0]));
  const found = [...new Set(names)].filter((n) => present.has(n)).sort();
  for (const n of found) {
    const done = await tmux(['set-environment', '-g', '-u', n], { env });
    if (done.code !== 0) throw new Error(why(done));
  }
  return found;
}

/** Settings files Claude Code reads for this folder, the managed one included. */
export function claudeSettingsFiles(cwd: string, home = homedir()): string[] {
  return [join(home, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json'),
    '/Library/Application Support/ClaudeCode/managed-settings.json'];
}

/**
 * What print mode learns from the CLI's first line (the billing source, the version) and refuses on,
 * checked before a pane is started, since a pane prints no such line. An apiKeyHelper in any settings
 * file the session reads switches it to per-token billing; the variables are unset already. A key
 * stored by /login is not visible from outside and is not checked. Returns the refusal, or null.
 */
export async function tuiLaunchProblem(bin: string, cwd: string, env: NodeJS.ProcessEnv, home = homedir()): Promise<string | null> {
  for (const f of claudeSettingsFiles(cwd, home)) {
    let s: { apiKeyHelper?: unknown } | undefined;
    try { s = JSON.parse(readPlainText(f)); } catch { continue; }
    if (s?.apiKeyHelper) return `billing: ${f} sets apiKeyHelper, so this session would bill an API key instead of the subscription`;
  }
  const out = await new Promise<string>((done) => execFile(bin, ['--version'], { env, timeout: 15_000 }, (_e, stdout) => done(String(stdout ?? ''))));
  const v = /(\d+\.\d+\.\d+)/.exec(out)?.[1];
  if (v && !versionAtLeast(v, MIN_CLAUDE_VERSION)) return `version: claude ${v} < ${MIN_CLAUDE_VERSION}`;
  return null;
}

/** Settings handed to the session: the Stop hook that reports the turn's answer, and the
 *  PermissionRequest hook that carries each request to the chat (tui-permissions.ts). `--settings` is
 *  merged with the user's and the project's settings, not a replacement for them (claude-code#11392):
 *  a Stop hook of their own also runs on every Angelia turn. `otherStopHooks` names those files. */
export function hookSettings(hook = HOOK, permission = PERMISSION_HOOK, pretool: string | null = null, checksFile?: string): unknown {
  const stopCmd = checksFile
    ? `node ${JSON.stringify(hook)} --checks ${JSON.stringify(checksFile)}`
    : `node ${JSON.stringify(hook)}`;
  return {
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: stopCmd, timeout: 150 }] }],
      PermissionRequest: [{ hooks: [{ type: 'command', command: `node ${JSON.stringify(permission)}`, timeout: PERMISSION_HOOK_TIMEOUT_S }] }],
      // The lock that keeps a permission dialog from opening under the Enter of a chat message typed into
      // a running turn (scripts/tui-pretool-hook.mjs). Only where that is on (`midturn`): it runs before
      // every tool call.
      ...(pretool ? { PreToolUse: [{ hooks: [{ type: 'command', command: `node ${JSON.stringify(pretool)}`, timeout: PRETOOL_HOOK_TIMEOUT_S }] }] } : {}),
    },
  };
}
