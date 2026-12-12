import { join, resolve } from 'node:path';
import { request } from 'node:http';
import { connect } from 'node:net';
import { readFileSync, statSync } from 'node:fs';
import { STATE_DIR } from '../daemon.js';
import { API_SOCKET, readApiToken } from './server.js';

/** The daemon's API socket, in the instance folder. */
export function apiSocket(stateDir = STATE_DIR): string {
  return join(stateDir, API_SOCKET);
}

/** An agent's own token (its environment) first, else the owner's file. The agent's works only
 *  for its own chat. */
export function token(): string {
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

/** Is a daemon answering on the socket? */
export const socketAnswers = (socket: string) => new Promise<boolean>((resolve) => {
  const s = connect(socket);
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
});

/** How long a timer's run waits for a daemon that is down (a restart, an update). */
export const DOWN_WAIT_MS = 2 * 60_000;

/** An answer that means "try the next daemon": none on the socket, or one that is stopping. */
export const daemonDown = (e: unknown): boolean => /^the daemon is (not running|stopping)/.test(String((e as Error)?.message ?? e));

/** Try `up` now, then every `tryMs`, for at most `ms`: a daemon that is down for a moment (a restart,
 *  an update). True as soon as `up` is; false when the time runs out. `up` defaults to the socket. */
export async function waitForDaemon(ms: number, tryMs = 1000, up: () => Promise<boolean> = () => socketAnswers(apiSocket())): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (await up()) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, Math.min(tryMs, Math.max(1, until - Date.now()))));
  }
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
function failed(what: string, e: unknown): Error {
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
