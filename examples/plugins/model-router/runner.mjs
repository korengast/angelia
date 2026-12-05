import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS } from './schema.mjs';

export const STRIP_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'XAI_API_KEY',
  'GROK_CODE_XAI_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
];

const DEFAULT_BINS = {
  'claude-code': 'claude',
  agy: 'agy',
  codex: 'codex',
  grok: 'grok',
  pi: 'pi',
};

const AGY_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const MAX_CAPTURE_BYTES = 256 * 1024;
const AGY_TOKEN = join('antigravity-cli', 'antigravity-oauth-token');
const SECURITY_BIN = '/usr/bin/security';

export function formatAgyModel(model, effort) {
  if (!effort) return model;
  const level = effort === 'max' ? 'xhigh' : effort;
  const parts = model.split('-');
  const base = AGY_EFFORTS.has(parts[parts.length - 1]) ? parts.slice(0, -1).join('-') : model;
  return `${base}-${level}`;
}

export function resolveAgyModelId(desired, available) {
  if (!available.length || available.includes(desired)) return desired;
  for (const level of ['high', 'medium']) {
    if (available.includes(`${desired}-${level}`)) return `${desired}-${level}`;
  }
  return available.find((id) => id.startsWith(`${desired}-`) && AGY_EFFORTS.has(id.slice(desired.length + 1))) ?? desired;
}

const GROK_ALL_DISALLOWED = [
  'read_file',
  'list_dir',
  'grep',
  'run_terminal_cmd',
  'run_terminal_command',
  'search_replace',
  'write_file',
  'todo_write',
  'web_search',
  'web_fetch',
  'x_search',
  'image_gen',
  'image_edit',
  'image_to_video',
  'Agent',
].join(',');

function tomlTable(entries) {
  const del = String.fromCharCode(0x7f);
  const q = (x) => JSON.stringify(x).split(del).join('\\u007F');
  return `{${Object.entries(entries).map(([k, v]) => `${q(k)}=${q(v)}`).join(',')}}`;
}

function codexUserMcpServers(home, env = process.env) {
  const text = readPlainNoFollow(join(env.CODEX_HOME || join(home, '.codex'), 'config.toml')) ?? '';
  const names = new Set();
  for (const m of text.matchAll(/^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*[\].]/gm)) {
    names.add(m[1] ?? m[2] ?? m[3]);
  }
  const table = /^\s*\[\s*mcp_servers\s*\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(text);
  if (table) {
    for (const m of table[1].matchAll(/^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=/gm)) {
      names.add(m[1] ?? m[2] ?? m[3]);
    }
  }
  const sorted = [...names].sort();
  for (const n of sorted) {
    if (!/^[A-Za-z0-9_-]+$/.test(n)) {
      throw new Error(`Codex MCP server "${n}" cannot be switched off safely from model-router`);
    }
  }
  return sorted;
}

export function resolveBin(backend, bins, env = process.env, cfg = undefined) {
  if (bins && typeof bins[backend] === 'string' && bins[backend].trim()) return bins[backend].trim();
  const envKey = `ANGELIA_MODEL_ROUTER_BIN_${backend.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const envVal = env?.[envKey];
  if (typeof envVal === 'string' && envVal.trim()) return envVal.trim();
  for (const p of Object.values(cfg?.profiles ?? {})) {
    if (p?.backend === backend && typeof p?.bin === 'string' && p.bin.trim()) return p.bin.trim();
  }
  return DEFAULT_BINS[backend] ?? backend;
}

export function sanitizedEnv(base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (!STRIP_ENV.includes(k) && v !== undefined) env[k] = v;
  }
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';

  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10);
  const count = Number.isInteger(n) && n >= 0 ? n : 0;
  let last;
  for (let i = 0; i < count; i++) {
    if (env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === 'safe.barerepository') {
      last = env[`GIT_CONFIG_VALUE_${i}`];
    }
  }
  if (last?.toLowerCase() !== 'explicit') {
    env[`GIT_CONFIG_KEY_${count}`] = 'safe.bareRepository';
    env[`GIT_CONFIG_VALUE_${count}`] = 'explicit';
    env.GIT_CONFIG_COUNT = String(count + 1);
  }
  return env;
}

function readPlainNoFollow(path, maxBytes = 1 << 20) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const buf = readFileSync(fd);
    if (buf.length > maxBytes) return undefined;
    return buf.toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

function refreshTokenOf(text) {
  try { return JSON.parse(text ?? '')?.token?.refresh_token; } catch { return undefined; }
}

function readOwnerAgyLogin(home = homedir(), keychainTimeoutMs = 3000) {
  if (process.platform === 'darwin') {
    const r = spawnSync(SECURITY_BIN, ['find-generic-password', '-s', 'gemini', '-w'], {
      encoding: 'utf8',
      timeout: Math.max(500, Math.min(3000, keychainTimeoutMs)),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const raw = r.status === 0 ? String(r.stdout ?? '').trim() : '';
    const decoded = raw.startsWith('go-keyring-base64:')
      ? Buffer.from(raw.slice(18), 'base64').toString('utf8')
      : raw;
    if (refreshTokenOf(decoded)) return decoded;
  }
  const fileText = readPlainNoFollow(join(home, '.gemini', AGY_TOKEN));
  return fileText?.trim() || undefined;
}

function seedScratchAgyLogin(geminiDir, home = homedir(), keychainTimeoutMs = 3000) {
  mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
  const login = readOwnerAgyLogin(home, keychainTimeoutMs);
  if (!login) return;
  const sub = join(geminiDir, dirname(AGY_TOKEN));
  mkdirSync(sub, { recursive: true, mode: 0o700 });
  const subSt = lstatSync(sub);
  if (subSt.isSymbolicLink() || !subSt.isDirectory()) return;
  const dest = join(sub, basename(AGY_TOKEN));
  let fd;
  try {
    fd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeSync(fd, login);
  } catch {
    /* ignore */
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

function sendGroupSignal(child, sig) {
  const pid = child?.pid;
  try {
    if (process.platform !== 'win32' && pid && pid > 0) process.kill(-pid, sig);
    else child.kill(sig);
  } catch {
    try { child.kill(sig); } catch { /* gone */ }
  }
}

function stopChildAndWait(child, graceMs = 300) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let sigkillTimer;
    let finalTimer;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(sigkillTimer);
      clearTimeout(finalTimer);
      child.off('close', finish);
      resolve();
    };
    child.once('close', finish);
    sendGroupSignal(child, 'SIGTERM');
    sigkillTimer = setTimeout(() => {
      sendGroupSignal(child, 'SIGKILL');
      finalTimer = setTimeout(finish, graceMs);
      finalTimer.unref?.();
    }, graceMs);
    sigkillTimer.unref?.();
  });
}

function appendBounded(current, chunk) {
  const remaining = MAX_CAPTURE_BYTES - Buffer.byteLength(current);
  if (remaining <= 0) return current;
  return current + chunk.toString('utf8', 0, Math.min(chunk.length, remaining));
}

function runSpawnedText({ bin, args, cwd, env, stdinText, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = async (err, out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      await stopChildAndWait(child);
      if (err) reject(err);
      else resolve(out);
    };

    const timer = setTimeout(() => {
      void finish(new Error(`${basename(bin)} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => { stdout = appendBounded(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = appendBounded(stderr, chunk); });
    child.on('error', (err) => { void finish(err); });
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code === 0) {
        void finish(null, stdout);
      } else {
        const tail = stderr.trim().split('\n').slice(-3).join(' | ');
        void finish(new Error(`${basename(bin)} exited ${code ?? signal}${tail ? `: ${tail}` : ''}`));
      }
    });

    child.stdin.on('error', () => {});
    if (stdinText !== undefined) child.stdin.write(stdinText);
    child.stdin.end();
  });
}

function runAcpOneShot({ backend, bin, args, cwd, env, model, effort, prompt, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let settled = false;
    let buf = '';
    let stderr = '';
    let nextId = 1;
    let promptText = '';
    let sessionId = '';
    const pending = new Map();

    const cleanup = async (err, text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const p of pending.values()) p.reject(err ?? new Error('closed'));
      pending.clear();
      await stopChildAndWait(child);
      if (err) reject(err);
      else resolve(text);
    };

    const timer = setTimeout(() => {
      void cleanup(new Error(`${backend} ACP timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();

    const write = (obj) => {
      if (settled || child.killed || child.exitCode !== null) return;
      try { child.stdin.write(`${JSON.stringify(obj)}\n`); } catch { /* closing */ }
    };

    const call = (method, params) => {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej });
        write({ jsonrpc: '2.0', id, method, params });
      });
    };

    const handleLine = (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }

      if (msg.id !== undefined && msg.method === undefined) {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(String(msg.error.message ?? JSON.stringify(msg.error))));
        else p.resolve(msg.result ?? {});
        return;
      }

      if (msg.method === 'session/request_permission') {
        const opts = Array.isArray(msg.params?.options) ? msg.params.options : [];
        const deny = opts.find((o) => o.kind === 'reject_once') ?? opts.find((o) => o.kind === 'reject_always');
        const outcome = deny?.optionId
          ? { outcome: 'selected', optionId: deny.optionId }
          : { outcome: 'cancelled' };
        write({ jsonrpc: '2.0', id: msg.id, result: { outcome } });
        return;
      }

      if (msg.method === 'session/update') {
        const u = msg.params?.update;
        if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
          promptText += String(u.content.text ?? '');
        }
        return;
      }

      if (msg.id !== undefined && msg.method) {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unsupported in zero-tool mode: ${msg.method}` } });
      }
    };

    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => { stderr = appendBounded(stderr, chunk); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      // Split strictly on \n so U+2028/U+2029 inside JSON string payloads never split frames.
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        handleLine(line);
      }
    });

    child.on('error', (err) => { void cleanup(err); });
    child.on('close', (code, signal) => {
      if (settled) return;
      const tail = stderr.trim().split('\n').slice(-3).join(' | ');
      void cleanup(new Error(`${backend} exited ${code ?? signal} unexpectedly${tail ? `: ${tail}` : ''}`));
    });

    (async () => {
      await call('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      const sess = await call('session/new', { cwd, mcpServers: [] });
      sessionId = String(sess?.sessionId ?? '');
      if (!sessionId) throw new Error(`${backend} session/new returned no sessionId`);

      if (backend === 'agy') {
        const avail = Array.isArray(sess?.models?.availableModels)
          ? sess.models.availableModels.map((m) => String(m.modelId))
          : [];
        const desired = formatAgyModel(model, effort);
        const modelId = resolveAgyModelId(desired, avail);
        await call('session/set_model', { sessionId, modelId });
        await call('session/set_mode', { sessionId, modeId: 'plan' });
      }

      const res = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] });
      if (String(res?.stopReason ?? '') === 'refusal' && !promptText.trim()) {
        throw new Error(`${backend} refused classification prompt`);
      }
      await cleanup(null, promptText.trim());
    })().catch((err) => { void cleanup(err); });
  });
}

/**
 * Run a one-shot zero-tool prompt in a throwaway scratch folder on any supported CLI backend.
 * Waits for child exit, clears OAuth token scratch copy, and removes temp dirs safely.
 */
export async function runOneShot({
  backend,
  model,
  effort,
  prompt,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  bins,
  env = process.env,
  home,
  cfg,
}) {
  const startedAt = Date.now();
  const resolvedHome = home ?? (typeof env?.HOME === 'string' && env.HOME ? env.HOME : homedir());
  const clampedTimeout = Math.min(Math.max(Math.trunc(timeoutMs), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
  const bin = resolveBin(backend, bins, env, cfg);
  const childEnv = sanitizedEnv(env);
  const scratch = mkdtempSync(join(tmpdir(), 'angelia-mr-'));
  let seededTokenFile = '';

  const remainingTimeout = () => Math.max(500, clampedTimeout - (Date.now() - startedAt));

  try {
    if (backend === 'claude-code') {
      const args = [
        '-p',
        '--output-format',
        'json',
        '--no-session-persistence',
        '--tools',
        '',
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}',
        '--settings',
        '{"disableAllHooks":true}',
        '--model',
        model,
        ...(effort ? ['--effort', effort] : []),
      ];
      const out = await runSpawnedText({ bin, args, cwd: scratch, env: childEnv, stdinText: prompt, timeoutMs: remainingTimeout() });
      const trimmed = out.trim();
      if (!trimmed) throw new Error('claude returned empty output');
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch { parsed = undefined; }
      if (parsed && typeof parsed === 'object') {
        if (parsed.is_error) throw new Error(String(parsed.result ?? 'claude returned error'));
        if (typeof parsed.result === 'string') return parsed.result.trim();
      } else if (typeof parsed === 'string') {
        return parsed.trim();
      }
      return trimmed;
    }

    if (backend === 'agy') {
      const geminiDir = join(scratch, 'gemini');
      const keychainBudget = Math.min(3000, Math.max(500, Math.floor(clampedTimeout / 3)));
      seedScratchAgyLogin(geminiDir, resolvedHome, keychainBudget);
      seededTokenFile = join(geminiDir, AGY_TOKEN);
      return await runAcpOneShot({
        backend: 'agy',
        bin,
        args: ['acp', '--gemini-dir', geminiDir],
        cwd: scratch,
        env: childEnv,
        model,
        effort,
        prompt,
        timeoutMs: remainingTimeout(),
      });
    }

    if (backend === 'grok') {
      const grokHomeDir = env?.GROK_HOME || join(resolvedHome, '.grok');
      const args = [
        '--permission-mode',
        'default',
        `--disallowed-tools=${GROK_ALL_DISALLOWED}`,
        '--disable-web-search',
        '--no-subagents',
        '--deny',
        'MCPTool',
        '--deny',
        `Read(${grokHomeDir}/**)`,
        '--deny',
        `Read(${grokHomeDir})`,
        '--deny',
        `Read(${resolvedHome}/**)`,
        'agent',
        '-m',
        model,
        ...(effort ? ['--reasoning-effort', effort] : []),
        'stdio',
      ];
      return await runAcpOneShot({
        backend: 'grok',
        bin,
        args,
        cwd: scratch,
        env: childEnv,
        model,
        effort,
        prompt,
        timeoutMs: remainingTimeout(),
      });
    }

    if (backend === 'codex') {
      const mcpServers = codexUserMcpServers(resolvedHome, env);
      const args = [
        'exec',
        '--ephemeral',
        '--skip-git-repo-check',
        '--ignore-rules',
        '-c',
        'features.apps=false',
        '-c',
        'features.plugins=false',
        '-c',
        'features.hooks=false',
        '-c',
        'notify=[]',
        '-c',
        'default_permissions="angelia_router"',
        '-c',
        'permissions.angelia_router.extends=":read-only"',
        '-c',
        `permissions.angelia_router.filesystem=${tomlTable({ [resolvedHome]: 'deny' })}`,
        '-c',
        'permissions.angelia_router.network.enabled=false',
        '-c',
        'web_search="disabled"',
        '-c',
        'approval_policy="never"',
        ...mcpServers.flatMap((n) => ['-c', `mcp_servers.${n}.enabled=false`]),
        '-m',
        model,
        ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
        '-',
      ];
      const out = await runSpawnedText({ bin, args, cwd: scratch, env: childEnv, stdinText: prompt, timeoutMs: remainingTimeout() });
      return out.trim();
    }

    if (backend === 'pi') {
      const args = [
        '-p',
        '--no-tools',
        '--no-extensions',
        '--no-skills',
        '--no-prompt-templates',
        '--no-session',
        '--model',
        model,
        ...(effort ? ['--thinking', effort] : []),
      ];
      const out = await runSpawnedText({ bin, args, cwd: scratch, env: childEnv, stdinText: prompt, timeoutMs: remainingTimeout() });
      return out.trim();
    }

    throw new Error(`Unsupported router backend: ${backend}`);
  } finally {
    if (seededTokenFile) {
      try { unlinkSync(seededTokenFile); } catch { /* absent */ }
    }
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      const delayed = setTimeout(() => {
        try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort */ }
      }, 500);
      delayed.unref?.();
    }
  }
}
