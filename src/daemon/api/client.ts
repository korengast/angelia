import { join, resolve } from 'node:path';
import { request } from 'node:http';
import { readFileSync, readSync, statSync } from 'node:fs';
import { STATE_DIR } from '../daemon.js';
import { API_SOCKET, BODY_MAX, readApiToken } from './server.js';

/** The daemon's API socket, in the instance folder. */
export function apiSocket(stateDir = STATE_DIR): string {
  return join(stateDir, API_SOCKET);
}

/** An agent's own token (its environment) first, else the owner's file. The agent's works only
 *  for its own chat. */
function token(): string {
  const t = process.env.ANGELIA_API_TOKEN || readApiToken(join(STATE_DIR, 'api.token'));
  if (!t) throw new Error('no api token: is the daemon running?');
  return t;
}

/** The owner's token alone, never an agent's: for what only the owner may do (a handoff). */
export function ownerToken(): string {
  const t = readApiToken(join(STATE_DIR, 'api.token'));
  if (!t) throw new Error('no api token: is the daemon running?');
  return t;
}

/** One POST to the running daemon over its socket. Throws with the daemon's own error text. */
export function post(path: string, body: Record<string, unknown>, socket = apiSocket()): Promise<Record<string, unknown>> {
  return new Promise((resolvePost, reject) => {
    const req = request({ socketPath: socket, path, method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        let out: Record<string, unknown> = {};
        try { out = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        if ((res.statusCode ?? 500) >= 400) reject(new Error(String(out.error ?? `http ${res.statusCode}`)));
        else resolvePost(out);
      });
    });
    req.on('error', (e: NodeJS.ErrnoException) => reject(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? new Error(`the daemon is not running (no answer on ${socket})`) : e));
    req.end(JSON.stringify(body));
  });
}

/** The text of send, turn and ask: `-` reads standard input, and `@file` reads that file, but only
 *  when it is the whole text, one word, and names a file that exists. Anything else is the text as
 *  written, so a message that starts with a WhatsApp tag (`@15551234567 hello`) is sent as it is. */
export function textArg(rest: string[]): string {
  const text = rest.join(' ');
  if (text === '-') return readFileSync(0, 'utf8');
  if (rest.length === 1 && /^@\S+$/.test(text)) {
    const path = text.slice(1);
    let file = false;
    try { file = statSync(path).isFile(); } catch {}
    if (file) return readFileSync(path, 'utf8');
  }
  return text;
}

/** A failure as one short first line: what did not happen and why, never the whole message. */
export function failed(what: string, e: unknown): Error {
  const why = String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200);
  return new Error(`${what}: ${why}`);
}

/** `angelia send <platform:chat> <text>` and `angelia turn <platform:chat> <text | - | @file>`: talk to the running daemon. */
export async function localCall(kind: 'send' | 'turn', argv: string[]): Promise<void> {
  const [key, ...rest] = argv;
  const usage = `usage: angelia ${kind} <platform:chat> ${kind === 'send' ? '[--source <label>] ' : ''}<text | - | @file> (@file: the whole text is @ and a path to an existing file)`;
  // `--source` (send only) goes right after the chat or at the very end, so a text may hold the words.
  let source: string | undefined;
  if (kind === 'send' && rest[0] === '--source') source = rest.splice(0, 2)[1] ?? '';
  else if (kind === 'send' && rest.length >= 2 && rest[rest.length - 2] === '--source') source = rest.splice(-2)[1];
  else if (kind === 'send' && rest.at(-1) === '--source') throw new Error(`--source needs a label\n${usage}`);
  if (!key || !rest.length || source === '') throw new Error(usage);
  const what = kind === 'send' ? 'not sent' : 'not queued';
  let text: string;
  try { text = textArg(rest); } catch (e) { throw failed(what, e); }
  let r: Record<string, unknown>;
  try { r = await apiCall(kind, key, text, source); } catch (e) { throw failed(what, e); }
  console.log(kind === 'send' ? sentLine(r) : 'queued');
  if (kind === 'send' && unconfirmed(r)) process.exitCode = 1;
}

/** `angelia ask <platform:chat> <text | - | @file>`: a question another chat's agent answers in a
 *  read-only copy of its session. Returns the answer; waits up to ten minutes. */
export async function askCall(argv: string[]): Promise<string> {
  const [key, ...rest] = argv;
  if (!key || !rest.length) throw new Error('usage: angelia ask <platform:chat> <question | - | @file>');
  let text: string;
  try { text = textArg(rest); } catch (e) { throw failed('not asked', e); }
  const from = process.env.ANGELIA_API_TOKEN ? process.env.ANGELIA_SESSION_KEY : undefined;
  const r = await post('/ask', { token: token(), key, text, ...(from && from !== key ? { from } : {}) });
  return String(r.answer ?? '');
}

/** One send or turn through the running daemon's API. An agent says which chat it is (its session
 *  key), so its token also works toward another profile's chat when the daemon allows that.
 *  `source` (send only): who posted (`job <name>` from a job). */
export async function apiCall(kind: 'send' | 'turn', key: string, text: string, source?: string): Promise<Record<string, unknown>> {
  const from = process.env.ANGELIA_API_TOKEN ? process.env.ANGELIA_SESSION_KEY : undefined;
  return post(`/${kind}`, { token: token(), key, text, ...(from && from !== key ? { from } : {}), ...(source ? { source } : {}) });
}

/** `angelia jobs add|edit|rm`: one change to a job, through the daemon (POST /job). An agent's token
 *  goes with its own chat, so the job is its own profile's; the owner's token names the profile. */
export async function jobCall(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const key = process.env.ANGELIA_API_TOKEN ? process.env.ANGELIA_SESSION_KEY : undefined;
  if (process.env.ANGELIA_API_TOKEN && !key) throw new Error('ANGELIA_API_TOKEN is set without ANGELIA_SESSION_KEY: run this as a chat\'s own agent, or from a terminal without either');
  return post('/job', { token: token(), ...body, ...(key ? { key } : {}) });
}

/** `angelia memory dream <profile>`: that profile's dream now, through the running daemon (POST /memory/dream). */
export async function memoryCall(argv: string[]): Promise<void> {
  const [sub, profile] = argv;
  if (sub !== 'dream' || !profile) throw new Error('usage: angelia memory dream <profile>');
  const r = await post('/memory/dream', { token: token(), profile });
  console.log(`dream ${profile}: ${r.result}`);
  if (r.result === 'failed') process.exitCode = 1;
}

/** `angelia send-media <platform:chat> <absolute path> [caption]`, with `--name` and `--no-voice`. */
export async function sendMediaCall(argv: string[]): Promise<void> {
  const flags: Record<string, string | boolean> = {};
  const words: string[] = [];
  for (let n = 0; n < argv.length; n++) {
    const a = argv[n];
    if (a === '--no-voice') flags.voice = false;
    else if (a === '--name') flags.file_name = argv[++n] ?? '';
    else if (a === '--caption') flags.caption = argv[++n] ?? '';
    else if (a === '--source') flags.source = argv[++n] ?? '';
    else words.push(a);
  }
  const [key, path, ...rest] = words;
  if (!key || !path) throw new Error('usage: angelia send-media <platform:chat> <absolute path> [caption] [--name FILE] [--no-voice] [--source LABEL]');
  if (rest.length && flags.caption === undefined) flags.caption = rest.join(' ');
  const r = await post('/send-media', { token: token(), key, path: resolve(path), ...flags });
  console.log(sentLine(r));
  if (unconfirmed(r)) process.exitCode = 1;
}

/** `angelia worktree add <branch> [--from <ref>] [--repo <dir>] | list | remove <name>`, from a chat's
 *  agent: the daemon runs git outside the sandbox (core/worktree.ts). */
export async function worktreeCall(argv: string[], socket = apiSocket()): Promise<void> {
  const usage = 'usage: angelia worktree add <branch> [--from <ref>] [--repo <folder>] | list | remove <branch>';
  const key = process.env.ANGELIA_SESSION_KEY, tok = process.env.ANGELIA_API_TOKEN;
  if (!key || !tok) throw new Error('angelia worktree is for a chat\'s agent (run git worktree yourself in a terminal)');
  const [op, ...rest] = argv;
  const flag = (f: string) => { const i = rest.indexOf(f); if (i < 0) return undefined; const v = rest[i + 1]; if (!v) throw new Error(`${f} needs a value\n${usage}`); rest.splice(i, 2); return v; };
  if (op === 'list') {
    const r = await post('/worktree', { key, token: tok, op }, socket);
    const rows = (r.worktrees ?? []) as { path: string; branch: string }[];
    console.log(rows.length ? rows.map((w) => `${w.branch}  ${w.path}`).join('\n') : 'none');
    return;
  }
  if (op === 'add') {
    const from = flag('--from'), repo = resolve(flag('--repo') ?? process.cwd());
    if (rest.length !== 1) throw new Error(usage);
    const r = await post('/worktree', { key, token: tok, op, branch: rest[0], repo, ...(from ? { from } : {}) }, socket);
    console.log(String(r.path));
    if (r.next) console.log(`no files yet: check them out with  ${String(r.next)}`);
    return;
  }
  if (op === 'remove' && rest.length === 1) {
    const r = await post('/worktree', { key, token: tok, op, name: rest[0] }, socket);
    console.log(`removed ${String(r.path)}`);
    return;
  }
  throw new Error(usage);
}

export type ApiMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface ApiRequestOptions {
  method: ApiMethod;
  path: string;
  data?: Record<string, unknown>;
  key?: string;
  socket?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface ApiResponse {
  status: number;
  raw: string;
  json: unknown;
}

const DEFAULT_API_TIMEOUT_MS = 30_000;
const MAX_API_RESPONSE_BYTES = 16 * 1024 * 1024;
const FORBIDDEN_BODY_KEYS = new Set(['token', '__proto__', 'constructor', 'prototype']);

const CALL_FLAGS: Record<string, 'data' | 'key' | 'raw'> = {
  '--data': 'data',
  '--key': 'key',
  '--raw': 'raw',
};

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function parseApiUrl(rawPath: string): URL {
  if (!rawPath || !rawPath.startsWith('/') || rawPath.startsWith('//') || rawPath.includes('#') || /[\s\\]/.test(rawPath) || hasControlChar(rawPath)) {
    throw new Error(`invalid api path: ${rawPath}`);
  }
  let url: URL;
  try { url = new URL(rawPath, 'http://x'); } catch { throw new Error(`invalid api path: ${rawPath}`); }
  if (url.origin !== 'http://x' || url.username || url.password || url.hash !== '') {
    throw new Error(`invalid api path: ${rawPath}`);
  }
  for (const k of url.searchParams.keys()) {
    if (k.toLowerCase() === 'token') throw new Error('token cannot be passed in query string');
  }
  return url;
}

/** One HTTP call to the daemon socket (daemon routes or plugin routes), carrying the bearer token cleanly. */
export function apiRequest(opts: ApiRequestOptions): Promise<ApiResponse> {
  if (opts.method !== 'GET' && opts.method !== 'POST' && opts.method !== 'PUT' && opts.method !== 'DELETE') {
    return Promise.reject(new Error(`unsupported method: ${String(opts.method)}`));
  }
  if (opts.method === 'GET' && opts.data !== undefined) {
    return Promise.reject(new Error('--data is not allowed with GET'));
  }
  if (opts.data !== undefined) {
    if (typeof opts.data !== 'object' || opts.data === null || Array.isArray(opts.data)) {
      return Promise.reject(new Error('--data must be a JSON object'));
    }
    for (const k of Object.getOwnPropertyNames(opts.data)) {
      if (FORBIDDEN_BODY_KEYS.has(k)) {
        return Promise.reject(new Error(`${k === 'token' ? 'token' : `reserved key ${k}`} cannot be set in --data`));
      }
    }
  }
  if (opts.key !== undefined && !opts.key.trim()) {
    return Promise.reject(new Error('--key cannot be empty'));
  }
  let url: URL;
  try { url = parseApiUrl(opts.path); } catch (e) { return Promise.reject(e); }

  const env = opts.env ?? process.env;
  const hasEnvToken = env.ANGELIA_API_TOKEN !== undefined;
  const envToken = env.ANGELIA_API_TOKEN?.trim() ?? '';
  const hasEnvKey = env.ANGELIA_SESSION_KEY !== undefined;
  const envKey = env.ANGELIA_SESSION_KEY?.trim() ?? '';
  if (hasEnvToken && !envToken) {
    return Promise.reject(new Error('ANGELIA_API_TOKEN is empty'));
  }
  if (envToken && !envKey) {
    return Promise.reject(new Error('ANGELIA_API_TOKEN is set without ANGELIA_SESSION_KEY'));
  }
  if (hasEnvKey && !envToken) {
    return Promise.reject(new Error('ANGELIA_SESSION_KEY is set without ANGELIA_API_TOKEN'));
  }
  if (envKey && opts.data && Object.hasOwn(opts.data, 'key') && opts.data.key !== envKey) {
    return Promise.reject(new Error('--data must not override "key" when ANGELIA_SESSION_KEY is set'));
  }

  const stateDir = env.ANGELIA_STATE_DIR || STATE_DIR;
  const tok = envToken || readApiToken(join(stateDir, 'api.token'));
  if (!tok) return Promise.reject(new Error('no api token: is the daemon running?'));
  const sock = opts.socket ?? apiSocket(stateDir);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;

  let payload: string | undefined;
  const headers: Record<string, string> = { authorization: `Bearer ${tok}` };
  if (opts.method === 'GET' || (opts.method === 'DELETE' && opts.data === undefined)) {
    if (opts.key !== undefined) url.searchParams.set('key', opts.key);
    else if (envKey && !url.searchParams.has('key')) url.searchParams.set('key', envKey);
  } else {
    const bodyObj: Record<string, unknown> = opts.data ? { ...opts.data } : {};
    if (opts.key !== undefined) bodyObj.key = opts.key;
    else if (envKey && !Object.hasOwn(bodyObj, 'key') && !url.searchParams.has('key')) bodyObj.key = envKey;
    payload = JSON.stringify(bodyObj);
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(payload));
  }

  return new Promise((resolveReq, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => { if (timer) { clearTimeout(timer); timer = undefined; } };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clear();
      reject(err);
    };
    const req = request({ socketPath: sock, path: url.pathname + url.search, method: opts.method, headers }, (res) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('error', fail);
      res.on('aborted', () => fail(new Error('connection aborted before response completed')));
      res.on('data', (c: Buffer) => {
        bytes += c.length;
        if (bytes > MAX_API_RESPONSE_BYTES) {
          const err = new Error(`response exceeded ${MAX_API_RESPONSE_BYTES} bytes`);
          req.destroy(err);
          fail(err);
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        if (settled) return;
        const status = res.statusCode ?? 500;
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
        if (status >= 400) {
          const msg = parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
            ? (parsed as { error: string }).error
            : (raw.trim() ? `http ${status}: ${raw.trim().slice(0, 200)}` : `http ${status}`);
          fail(new Error(msg));
          return;
        }
        settled = true;
        clear();
        resolveReq({ status, raw, json: parsed });
      });
    });
    timer = setTimeout(() => {
      const err = new Error(`request timed out after ${timeoutMs}ms`);
      req.destroy(err);
      fail(err);
    }, timeoutMs);
    timer.unref?.();
    req.on('error', (e: NodeJS.ErrnoException) =>
      fail(e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
        ? new Error(`the daemon is not running (no answer on ${sock})`)
        : e));
    if (payload !== undefined) req.end(payload);
    else req.end();
  });
}

function readBoundedStdin(maxBytes: number): string {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(16 * 1024);
  for (;;) {
    let n = 0;
    try { n = readSync(0, buf, 0, buf.length, null); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EAGAIN') continue; throw e; }
    if (n === 0) break;
    total += n;
    if (total > maxBytes) throw new Error(`--data exceeds ${maxBytes} byte limit`);
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/** CLI helper for `angelia call <METHOD> <path> [--data <json|-|@file>] [--key <platform:chat>] [--raw]`. */
export async function callApi(
  argv: string[],
  socket?: string,
  env = process.env,
  write: (chunk: string) => void = (s) => { process.stdout.write(s); },
): Promise<void> {
  const usage = 'usage: angelia call <GET|POST|PUT|DELETE> <path> [--data <json|-|@file>] [--key <platform:chat>] [--raw]';
  let dataArg: string | undefined;
  let keyFlag: string | undefined;
  let raw = false;
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('-')) {
      if (!Object.hasOwn(CALL_FLAGS, a)) throw new Error(`unknown option: ${a}`);
      const flag = CALL_FLAGS[a]!;
      if (flag === 'raw') { raw = true; continue; }
      const val = argv[++i];
      if (val === undefined) throw new Error(`${a} requires a value`);
      if (flag === 'data') {
        if (dataArg !== undefined) throw new Error('duplicate --data');
        dataArg = val;
      } else {
        if (keyFlag !== undefined) throw new Error('duplicate --key');
        if (!val.trim()) throw new Error('--key cannot be empty');
        keyFlag = val;
      }
      continue;
    }
    pos.push(a);
  }
  if (pos.length !== 2) throw new Error(usage);
  const methodRaw = pos[0]!.toUpperCase();
  if (methodRaw !== 'GET' && methodRaw !== 'POST' && methodRaw !== 'PUT' && methodRaw !== 'DELETE') {
    throw new Error(`unsupported method ${pos[0]!}; expected GET, POST, PUT, or DELETE`);
  }
  const pathArg = pos[1]!;
  let data: Record<string, unknown> | undefined;
  if (dataArg !== undefined) {
    if (methodRaw === 'GET') throw new Error('--data is not allowed with GET');
    let text: string;
    if (dataArg === '-') {
      text = readBoundedStdin(BODY_MAX);
    } else if (dataArg.startsWith('@')) {
      const file = dataArg.slice(1);
      if (!file) throw new Error('--data @file requires a file path');
      let rawBuf: Buffer;
      try {
        const st = statSync(file);
        if (!st.isFile()) throw new Error('not a file');
        if (st.size > BODY_MAX) throw new Error('oversized');
        rawBuf = readFileSync(file);
      } catch (e) {
        if ((e as Error).message === 'oversized') throw new Error(`--data file exceeds ${BODY_MAX} byte limit`);
        throw new Error('cannot read --data file');
      }
      if (rawBuf.length > BODY_MAX) throw new Error(`--data file exceeds ${BODY_MAX} byte limit`);
      text = rawBuf.toString('utf8');
    } else {
      if (Buffer.byteLength(dataArg) > BODY_MAX) throw new Error(`--data exceeds ${BODY_MAX} byte limit`);
      text = dataArg;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new Error('invalid JSON for --data'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('--data must be a JSON object');
    }
    data = parsed as Record<string, unknown>;
  }
  const res = await apiRequest({ method: methodRaw, path: pathArg, data, key: keyFlag, socket, env });
  if (raw) {
    write(res.raw);
  } else if (res.json !== undefined) {
    write(JSON.stringify(res.json, null, 2) + '\n');
  } else if (res.raw) {
    write(res.raw.endsWith('\n') ? res.raw : res.raw + '\n');
  }
}

/** What `angelia send` and `send-media` print: `sent`, then the message ids and how far they got when
 *  the daemon names them. `acked`: the platform's server took it. `sent` alone: handed over, no ack yet. */
export function sentLine(r: Record<string, unknown>): string {
  const ids = Array.isArray(r.ids) ? r.ids.map(String) : [];
  const st = typeof r.status === 'string' ? r.status : undefined;
  if (!ids.length && !st) return 'sent';
  const tail = `${ids.length ? ` id=${ids.join(',')}` : ''}${st ? ` status=${st}` : ''}`;
  // No ack: the platform may never have taken it. Not "sent" (B051). A late ack is possible, so a
  // second send could show it twice: the line says to check first.
  return st === 'sent' ? `not confirmed${tail} (no ack from the platform; it may be lost. Do not send it again before \`angelia export\` shows its status)` : `sent${tail}`;
}

/** The send got no ack from the platform: the CLI exits non-zero. */
export const unconfirmed = (r: Record<string, unknown>): boolean => r.status === 'sent';
