import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { effectiveProfile, type Config } from './config/schema.js';
import type { SessionMapFile } from '../core/types.js';
import { parseSessionKey, rowBackend } from '../core/types.js';
import { matchRoute } from '../core/router/match.js';
import { ChatNotes, type RelayShow, type SentNote } from '../core/session/notes.js';
import { transcriptPath } from '../brain/tui.js';
import { agyReplay } from '../brain/agy-history.js';

/**
 * `angelia export <platform:chat>`: a chat's turns as JSONL, one shape whatever the backend, so a
 * tool that reads conversations (memory, review, self-improvement) reads every profile the same way.
 *
 * Read from the files each CLI already writes; Angelia keeps no transcript of its own:
 * - Claude Code: ~/.claude/projects/<cwd with every non-alphanumeric as ->/<session>.jsonl (transcriptPath)
 * - grok:        ~/.grok/sessions/<cwd, URL-encoded>/<session>/chat_history.jsonl (grok 1.0.40),
 *                with each prompt's time from rewind_points.jsonl in the same folder.
 * - pi:          ~/.pi/agent/sessions/--<cwd, / as ->--/<time>_<session>.jsonl (pi 0.86.1)
 * - Codex:       $CODEX_HOME/sessions/<yyyy>/<mm>/<dd>/rollout-<time>-<thread>.jsonl (codex-cli 0.157.0)
 * Text only by default: what was said, and the names of the tools used. Tool output (file contents,
 * command output, search results) is left out unless asked for, since it is large and may hold
 * whatever the tools read.
 * The lines posted into the chat past its agent are in no CLI's file: they come from the posted lines
 * (core/session/notes.ts), as the agent's rows with a `source`, each in its place by time.
 */

export interface Row {
  ts: string | null;
  chat: string;
  profile: string;
  backend: string;
  session: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  tools?: string[];
  /** A line posted into the chat past the agent, as its own: who posted it (`agent send`: the agent's
   *  own `angelia send` / `send-media`). */
  source?: string;
  /** An agent send: the platform's message ids, and how far delivery got (sent, acked, delivered, read, failed). */
  ids?: string[];
  status?: string;
}

/** `agy`: each agy session's rows, replayed beforehand (agyExportRows): agy's own store is protobuf in SQLite. */
/** `stateDir`: the instance folder, for the posted lines; without it they are left out. */
/** `relay`: a notify recipient's relayed lines too, as a length or in full (session/notes.ts sentOf); only the `angelia export` CLI asks. */
export interface ExportOpts { all?: boolean; session?: string; tools?: boolean; home?: string; agy?: Map<string, Row[]>; stateDir?: string; relay?: RelayShow }

/** The same rule the tui host reads live sessions with: a cwd behind a symlink is resolved first. */
export const claudeTranscript = (cwd: string, id: string, home = homedir()): string => transcriptPath(cwd, id, home);

export const grokSessionDir = (cwd: string, id: string, home = homedir()): string =>
  join(home, '.grok', 'sessions', encodeURIComponent(cwd), id);

/** pi's session file: the folder is the cwd without its leading slash, every / \\ : as -, between `--`. */
export function piSessionFile(cwd: string, id: string, home = homedir()): string | undefined {
  // pi names the folder after the cwd it runs in, which a symlinked profile folder resolves to.
  let realCwd = cwd;
  try { realCwd = realpathSync(cwd); } catch { /* a folder gone since: the name as configured */ }
  for (const c of new Set([realCwd, cwd])) {
    const dir = join(home, '.pi', 'agent', 'sessions', `--${c.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    const hit = names.filter((n) => n.endsWith(`_${id}.jsonl`)).sort().pop();
    if (hit) return join(dir, hit);
  }
  return undefined;
}

function lines(path: string): any[] {
  if (!existsSync(path)) return [];
  const out: any[] = [];
  for (const l of readFileSync(path, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* a line being written */ }
  }
  return out;
}

const blocks = (c: unknown): any[] => (Array.isArray(c) ? c : typeof c === 'string' ? [{ type: 'text', text: c }] : []);
const textOf = (c: unknown): string => blocks(c).filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n').trim();
const toolText = (c: unknown): string => (typeof c === 'string' ? c : blocks(c).map((b) => (b?.type === 'text' ? b.text : '')).join('\n')).trim();

type Base = Pick<Row, 'chat' | 'profile' | 'backend' | 'session'>;

export function claudeRows(path: string, base: Base, tools = false): Row[] {
  const out: Row[] = [];
  for (const d of lines(path)) {
    if (d.isSidechain || d.isMeta || (d.type !== 'user' && d.type !== 'assistant')) continue;
    const m = d.message ?? {};
    const ts = d.timestamp ?? null;
    if (d.type === 'user') {
      const results = blocks(m.content).filter((b) => b?.type === 'tool_result');
      if (results.length) { if (tools) for (const r of results) out.push({ ...base, ts, role: 'tool', text: toolText(r.content) }); continue; }
      const text = textOf(m.content);
      if (text) out.push({ ...base, ts, role: 'user', text });
      continue;
    }
    const text = textOf(m.content);
    const used = blocks(m.content).filter((b) => b?.type === 'tool_use').map((b) => String(b.name));
    if (!text && !used.length) continue; // thinking only
    out.push({ ...base, ts, role: 'assistant', text, ...(used.length ? { tools: used } : {}) });
  }
  return out;
}

export function grokRows(dir: string, base: Base, tools = false): Row[] {
  const times = new Map<number, string>();
  for (const r of lines(join(dir, 'rewind_points.jsonl'))) if (typeof r.prompt_index === 'number') times.set(r.prompt_index, r.created_at);
  const out: Row[] = [];
  let ts: string | null = null;
  for (const d of lines(join(dir, 'chat_history.jsonl'))) {
    if (d.type === 'user') {
      // Only real prompts carry a prompt_index; the rest are grok's own preamble and reminders.
      if (d.synthetic_reason || typeof d.prompt_index !== 'number') continue;
      ts = times.get(d.prompt_index) ?? ts;
      const text = textOf(d.content).replace(/^<user_query>\s*([\s\S]*?)\s*<\/user_query>$/, '$1');
      if (text) out.push({ ...base, ts, role: 'user', text });
    } else if (d.type === 'assistant') {
      const text = typeof d.content === 'string' ? d.content.trim() : textOf(d.content);
      const used = (Array.isArray(d.tool_calls) ? d.tool_calls : []).map((c: any) => String(c.name ?? c.function?.name ?? 'tool'));
      if (text || used.length) out.push({ ...base, ts, role: 'assistant', text, ...(used.length ? { tools: used } : {}) });
    } else if (d.type === 'tool_result' && tools) {
      out.push({ ...base, ts, role: 'tool', text: toolText(d.content) });
    }
  }
  return out;
}

/** Codex's rollout file for a thread: named after it, under a folder per day. */
export function codexSessionFile(id: string, home = homedir()): string | undefined {
  const root = join(process.env.CODEX_HOME ?? join(home, '.codex'), 'sessions');
  const walk = (dir: string, depth: number): string | undefined => {
    let names: string[];
    try { names = readdirSync(dir).sort().reverse(); } catch { return undefined; }
    for (const n of names) {
      if (depth === 3) { if (n.endsWith(`-${id}.jsonl`)) return join(dir, n); continue; }
      const hit = walk(join(dir, n), depth + 1);
      if (hit) return hit;
    }
    return undefined;
  };
  return walk(root, 0);
}

/** A Codex rollout: the user's and the agent's messages (the injected instructions and environment
 *  blocks are left out), with the tools each agent step used. */
export function codexRows(path: string | undefined, base: Base, tools = false): Row[] {
  const out: Row[] = [];
  if (!path) return out;
  let used: string[] = [];
  for (const d of lines(path)) {
    if (d.type !== 'response_item') continue;
    const p = d.payload ?? {};
    const ts = d.timestamp ?? null;
    if (p.type === 'message' && p.role === 'user') {
      const text = blocks(p.content).filter((b) => b?.type === 'input_text').map((b) => String(b.text ?? '')).filter((t) => !/^(# AGENTS\.md instructions|<environment_context>|<user_instructions>)/.test(t)).join('\n').trim();
      if (text) out.push({ ...base, ts, role: 'user', text });
    } else if (p.type === 'message' && p.role === 'assistant') {
      const text = blocks(p.content).filter((b) => b?.type === 'output_text').map((b) => String(b.text ?? '')).join('\n').trim();
      if (text || used.length) out.push({ ...base, ts, role: 'assistant', text, ...(used.length ? { tools: used } : {}) });
      used = [];
    } else if (/^(function_call|custom_tool_call|local_shell_call)$/.test(p.type)) used.push(String(p.name ?? p.type));
    else if (tools && String(p.type).endsWith('_output')) out.push({ ...base, ts, role: 'tool', text: typeof p.output === 'string' ? p.output : toolText(p.output) });
  }
  return out;
}

export function piRows(path: string | undefined, base: Base, tools = false): Row[] {
  const out: Row[] = [];
  if (!path) return out;
  for (const d of lines(path)) {
    if (d.type !== 'message') continue;
    const m = d.message ?? {};
    const ts = d.timestamp ?? null;
    if (m.role === 'user') { const text = textOf(m.content); if (text) out.push({ ...base, ts, role: 'user', text }); }
    else if (m.role === 'assistant') {
      const text = textOf(m.content);
      const used = blocks(m.content).filter((b) => b?.type === 'toolCall').map((b) => String(b.name));
      if (text || used.length) out.push({ ...base, ts, role: 'assistant', text, ...(used.length ? { tools: used } : {}) });
    } else if (m.role === 'toolResult' && tools) out.push({ ...base, ts, role: 'tool', text: toolText(m.content) });
  }
  return out;
}

/** The sessions an export takes: one named, every one the chat had, or its active one. */
function exportIds(sessions: SessionMapFile, chat: string, o: Pick<ExportOpts, 'all' | 'session'>): string[] {
  const c = sessions.chats[chat];
  if (o.session && !c?.history.some((h) => h.id === o.session)) throw new Error(`${chat} has no session ${o.session}`);
  return o.session ? [o.session] : o.all ? (c?.history ?? []).map((h) => h.id) : c?.active ? [c.active] : [];
}

/** The rows of a chat's agy sessions, each replayed by agy (agy-history.ts), for exportChat's `agy`.
 *  One session at a time; a session agy does not replay gives no rows, and says so on `warn`. */
export async function agyExportRows(cfg: Config, sessions: SessionMapFile, chat: string, o: Pick<ExportOpts, 'all' | 'session'> & { stateDir: string; bin?: string; replay?: typeof agyReplay; warn?: (line: string) => void }): Promise<Map<string, Row[]>> {
  const route = matchRoute(cfg, parseSessionKey(chat));
  const out = new Map<string, Row[]>();
  if (!route) return out;
  const baseP = cfg.profiles[route.profile];
  const p = effectiveProfile(baseP, route);
  const c = sessions.chats[chat];
  for (const id of exportIds(sessions, chat, o)) {
    const row = c?.history.find((h) => h.id === id);
    if (!row?.started || rowBackend(row, p.backend) !== 'agy') continue;
    let r: Awaited<ReturnType<typeof agyReplay>>;
    const bin = o.bin ?? (p.backend === 'agy' ? p.bin : route.backends?.agy?.bin ?? baseP.backends?.agy?.bin);
    try { r = await (o.replay ?? agyReplay)(p, id, { stateDir: o.stateDir, profileName: route.profile, bin }); }
    catch (e) { o.warn?.(`agy did not replay session ${id}: ${(e as Error).message}`); continue; }
    if (!r) { o.warn?.(`agy did not replay session ${id}`); continue; }
    const base = { chat, profile: route.profile, backend: 'agy', session: id, ts: null };
    out.set(id, r.items.map((i) => ({ ...base, role: i.role === 'user' ? 'user' as const : 'assistant' as const, text: i.text, ...(i.tools?.length ? { tools: i.tools } : {}) })));
  }
  return out;
}

/** `angelia export`'s relayed lines: their length, or with `--relay` the text, which a chat's agent may not ask for. */
export function relayShow(full: boolean, env: NodeJS.ProcessEnv = process.env): RelayShow {
  if (full && (env.ANGELIA_API_TOKEN !== undefined || env.ANGELIA_SESSION_KEY !== undefined)) throw new Error('angelia export --relay is for the owner on a host terminal only: a recipient\'s text is never for a chat\'s agent');
  return full ? 'text' : 'count';
}

/** The rows of one chat: its active session, one named session, or every session it has had. */
export function exportChat(cfg: Config, sessions: SessionMapFile, chat: string, o: ExportOpts = {}): Row[] {
  // The route that serves the chat, as for a message: a route with no thread serves each Telegram topic.
  const route = matchRoute(cfg, parseSessionKey(chat));
  if (!route) throw new Error(`no route for ${chat}; angelia profiles lists the chats`);
  const p = effectiveProfile(cfg.profiles[route.profile], route);
  const c = sessions.chats[chat];
  const ids = exportIds(sessions, chat, o);
  const out: Row[] = [];
  for (const id of ids) {
    const row = c?.history.find((h) => h.id === id);
    const backend = row ? rowBackend(row, p.backend) : p.backend;
    const base = { chat, profile: route.profile, backend, session: id };
    if (backend === 'grok') out.push(...grokRows(grokSessionDir(p.cwd, id, o.home), base, o.tools));
    else if (backend === 'codex') out.push(...codexRows(codexSessionFile(id, o.home), base, o.tools));
    else if (backend === 'pi') out.push(...piRows(piSessionFile(p.cwd, id, o.home), base, o.tools));
    else if (backend === 'claude-code') out.push(...claudeRows(claudeTranscript(p.cwd, id, o.home), base, o.tools));
    else if (backend === 'agy') out.push(...(o.agy?.get(id) ?? []));
    // A session from a backend Angelia does not run has no reader: skipped, not guessed at.
  }
  if (o.stateDir) mergeSent(out, new ChatNotes(join(o.stateDir, 'posted-lines.json')).sentOf(chat, o.relay), ids, c?.history ?? [], { chat, profile: route.profile, backend: p.backend }, !!o.session);
  return out;
}

/** The chat's posted lines into the rows, each before the first row after it (by ISO time; a row with
 *  no time is passed over). The sessions exported, and the lines of no session the chat knows (said
 *  before its first, or of one since forgotten), which have no other export; those stay out of a
 *  `--session` export, which asks for that session alone. */
function mergeSent(rows: Row[], notes: SentNote[], ids: string[], history: { id: string; backend?: string }[], base: { chat: string; profile: string; backend: string }, one: boolean): void {
  for (const n of notes) {
    const known = n.session !== null && history.some((h) => h.id === n.session);
    if (!(n.session !== null && ids.includes(n.session)) && (one || known)) continue;
    const row: Row = { ...base, backend: history.find((h) => h.id === n.session)?.backend ?? base.backend, session: n.session ?? '', ts: n.at, role: 'assistant', text: n.text, source: n.source, ...(n.ids ? { ids: n.ids } : {}), ...(n.status ? { status: n.status } : {}) };
    let at = rows.length;
    for (let i = 0; i < rows.length; i++) if (rows[i].ts !== null && rows[i].ts! > n.at) { at = i; break; }
    rows.splice(at, 0, row);
  }
}
