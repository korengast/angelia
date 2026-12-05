import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { findTranscripts, projectFolder, projectsDir } from './transcripts.js';

/** Where a tool call stands. `running`: no result yet. `background`: it left a shell command or a
 *  subagent running on its own, not ended yet. `done` and `failed`: its result (or, for a background
 *  one, its end) came, with or without an error. `stopped`: a background one was killed, or a call got
 *  no result and the conversation went on without it. */
export type ToolCallState = 'running' | 'background' | 'done' | 'failed' | 'stopped';

/** One tool call of an assistant message: what it ran, never what it read, wrote or gave back. */
export interface ToolCall {
  /** The CLI's tool_use id. */
  id: string;
  tool: string;
  /** One line, at most TOOL_WHAT_MAX characters: a shell command's description (else the command), a
   *  file's path, a search's pattern, a subagent's description, a URL. Empty when the input has none. */
  what: string;
  state: ToolCallState;
}

/** Calls kept per message; `tools` still names every tool. */
export const TOOL_CALLS_MAX = 200;
export const TOOL_WHAT_MAX = 200;
/** How many chunks (each the page's maxBytes) an older page reads past itself to settle its calls. */
const LATER_CHUNKS = 16;
/** What reading on past a page may cost in all, and per chunk: a call that never ended stays open. */
const LATER_MAX_BYTES = 64 * 1024 * 1024, LATER_CHUNK = 4 * 1024 * 1024;
/** commandLine() looks at no more than this much of a command. */
const COMMAND_SCAN = 2000;

/** One message a person would see in the conversation. */
export interface HistoryItem {
  role: 'user' | 'assistant';
  /** Plain text of the message: its text blocks joined with a blank line. */
  text: string;
  /** ISO timestamp of the (first) line the message came from. */
  at?: string;
  /** Names of the tools the assistant used in this message, each once, in order of first use. */
  tools?: string[];
  /** Each tool call of the message, in order (Claude Code only), at most TOOL_CALLS_MAX. */
  calls?: ToolCall[];
}

export interface HistoryPage {
  items: HistoryItem[];
  /** Older visible messages exist before the first item. */
  more: boolean;
  /** With `more`: pass it as `before` to read the page of older messages. Opaque to a client. */
  cursor?: string;
}

const DEFAULT_LIMIT = 200;
/** A transcript larger than this is read from its end only: the read blocks the daemon, and a file
 *  past V8's string limit could not be read at all. The page then says older messages exist. */
export const HISTORY_MAX_BYTES = 32 * 1024 * 1024;

/** The file up to byte `end` (all of it when absent), or its last `max` bytes of that from a line
 *  start; `base` is where the buffer starts in the file, `cut` says the start was left out. */
function readTail(path: string, max: number, end?: number): { buf: Buffer; base: number; cut: boolean } {
  const size = Math.min(statSync(path).size, end ?? Infinity);
  if (size <= max) {
    const buf = end === undefined ? readFileSync(path) : readRange(path, 0, size);
    return { buf, base: 0, cut: false };
  }
  // One byte more than kept: when it is a newline, the kept part starts on a whole line.
  const buf = readRange(path, size - max - 1, max + 1);
  const skip = buf.indexOf(10) + 1;
  return { buf: buf.subarray(skip), base: size - max - 1 + skip, cut: true };
}

/** Where the next newline at or after `from` is, looking no further than `stop`; -1 when none. */
function nextNewline(path: string, from: number, stop: number): number {
  const fd = openSync(path, 'r'), buf = Buffer.alloc(64 * 1024);
  try {
    for (let pos = from; pos < stop;) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, stop - pos), pos);
      if (n <= 0) return -1;
      const i = buf.subarray(0, n).indexOf(0x0a);
      if (i !== -1) return pos + i;
      pos += n;
    }
    return -1;
  } finally { closeSync(fd); }
}

function readRange(path: string, from: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try { readSync(fd, buf, 0, length, from); } finally { closeSync(fd); }
  return buf;
}

type Block = { type?: unknown; text?: unknown; name?: unknown; id?: unknown; input?: unknown; tool_use_id?: unknown; is_error?: unknown };
type Line = {
  type?: unknown;
  operation?: unknown;
  content?: unknown;
  toolUseResult?: unknown;
  timestamp?: unknown;
  isMeta?: unknown;
  isSidechain?: unknown;
  isCompactSummary?: unknown;
  isVisibleInTranscriptOnly?: unknown;
  origin?: unknown;
  promptSource?: unknown;
  message?: { id?: unknown; content?: unknown };
};

const WRAPPERS = new Set(['system-reminder', 'local-command-caveat', 'local-command-stdout', 'local-command-stderr', 'task-notification', 'cross-session-message']);

/** A whole message that is nothing but wrappers Claude Code adds around the conversation, never typed
 *  by anyone. A scan, not a regex: the regex this replaces backtracked exponentially on a run of
 *  wrapper blocks with text after them (1 KB took 8 s, a little more took hours, on the daemon's
 *  thread, at every history read of that session). */
export function wrapperOnly(text: string): boolean {
  let rest = text.trimStart();
  if (!rest) return false;
  while (rest) {
    const open = /^<([a-z-]+)>/.exec(rest);
    if (!open || !WRAPPERS.has(open[1])) return false;
    const close = `</${open[1]}>`;
    const end = rest.indexOf(close, open[0].length);
    if (end === -1) return false;
    rest = rest.slice(end + close.length).trimStart();
  }
  return true;
}

function line(v: unknown, max: number): string {
  // By code point: a cut never splits a surrogate pair.
  // Cut in code units first (2 per code point at most): a huge field never becomes a huge array.
  const s = Array.from(String(v ?? '').slice(0, 2 * max + 2).replace(/\s+/g, ' ').trim());
  return s.length > max ? `${s.slice(0, max - 1).join('')}…` : s.join('');
}

/** A user line Claude Code wrote itself (a task's end handed to the model), not one somebody typed. */
const notTyped = (o: Line): boolean =>
  o.isMeta === true || o.promptSource === 'system' || (typeof o.origin === 'object' && o.origin !== null && (o.origin as { kind?: unknown }).kind === 'task-notification');

function taskNotifications(content: unknown): { id: string; status: string; summary?: string }[] {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((b: Record<string, unknown>) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : '';
  const out: { id: string; status: string; summary?: string }[] = [];
  for (const m of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const tag = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(m[1])?.[1]?.trim();
    const id = tag('tool-use-id');
    if (id) out.push({ id, status: tag('status') ?? '', ...(tag('summary') ? { summary: tag('summary') } : {}) });
  }
  return out;
}

/** The input fields that say what a tool did, by tool, first one present wins. */
const WHAT_KEYS: Record<string, string[]> = {
  Bash: ['description', 'command'],
  Read: ['file_path'], Edit: ['file_path'], MultiEdit: ['file_path'], Write: ['file_path'], NotebookEdit: ['notebook_path'],
  Grep: ['pattern'], Glob: ['pattern'],
  Agent: ['description', 'subagent_type'], Task: ['description', 'subagent_type'],
  WebFetch: ['url'], WebSearch: ['query'],
};
/** Any other tool: only these fields, in this order. A field not named here (a plan, a script, code,
 *  a token) is never shown, whatever order the input has. */
const OTHER_KEYS = ['description', 'file_path', 'path', 'url', 'query', 'pattern', 'name'];

/** A shell command as one safe line: its first line only, nothing from a heredoc on (a file's body),
 *  and the usual secret forms masked (a bearer token, token=, password=, a KEY=value assignment). */
export function commandLine(cmd: string): string {
  // Cut first: the masks below then run on a bounded line, whatever the agent sent.
  let s = cmd.slice(0, COMMAND_SCAN).split('\n', 1)[0];
  const here = s.indexOf('<<');
  if (here !== -1) s = s.slice(0, here);
  const quoted = String.raw`"(?:\\.|[^"\\])*"?|'[^']*'?`;
  return s
    .replace(/\b(Bearer|Basic|Token)\s+[^\s'"]+/gi, '$1 ***')
    // A URL's user:password@ (https://u:ghp_x@host, postgres://u:pw@h/db).
    .replace(/([a-z][\w+.-]*:\/\/)[^\s/@:'"]*:[^\s/@'"]*@/gi, '$1***@')
    // -u user:pass (curl), -p pass (sshpass, mysql).
    .replace(/(^|\s)(-u\s*['"]?[^\s:'"]+:)[^\s'"]+/g, '$1$2***')
    .replace(/(\bsshpass\s+-p\s*)("(?:\\.|[^"\\])*"?|'[^']*'?|[^\s'"]+)/g, '$1***')
    // --password hunter2, --token x, --secret x, --key x, --api-key x.
    .replace(new RegExp(String.raw`(--[\w-]*(?:password|passwd|token|secret|key)\s+)(${quoted}|[^\s'"&;|]+)`, 'gi'), '$1***')
    // No leading [\w.-]*: from every start that would rescan the run (quadratic).
    .replace(new RegExp(String.raw`((?:token|password|passwd|secret|api[_-]?key|auth)[\w.-]*\s*[=:]\s*)(${quoted}|[^\s'"&;|]+)`, 'gi'), '$1***')
    .replace(new RegExp(String.raw`\b([A-Z][A-Z0-9_]*)=(${quoted}|[^\s;&|]+)`, 'g'), '$1=***')
    .trim();
}

/** One line on what a tool call ran, from its input only. Never a file's contents. */
export function toolWhat(tool: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  for (const k of WHAT_KEYS[tool] ?? OTHER_KEYS) {
    const v = o[k];
    if (typeof v !== 'string' || !v.trim()) continue;
    const s = tool === 'Bash' && k === 'command' ? commandLine(v) : v;
    if (s.trim()) return line(s, TOOL_WHAT_MAX);
  }
  return '';
}

/** A tool result object that says the call left a task running on its own. */
function launched(tool: string, res: unknown): boolean {
  if (!res || typeof res !== 'object') return false;
  const r = res as Record<string, unknown>;
  return (tool === 'Bash' && !!r.backgroundTaskId) || r.status === 'async_launched' || r.status === 'teammate_spawned';
}

/** The tool results and task ends in one transcript line, applied to the calls they name. */
function settle(o: Line, calls: Map<string, ToolCall>): void {
  const content = o.type === 'queue-operation' ? (o.operation === 'enqueue' ? o.content : undefined) : o.message?.content;
  if (o.type === 'user' && Array.isArray(content)) {
    const results = (content as Block[]).filter((b) => b && typeof b === 'object' && b.type === 'tool_result' && typeof b.tool_use_id === 'string');
    for (const b of results) {
      const c = calls.get(b.tool_use_id as string);
      if (!c || c.state !== 'running') continue;
      // The result object belongs to the line's one call; a line of several is not guessed at.
      c.state = b.is_error === true ? 'failed' : results.length === 1 && launched(c.tool, o.toolUseResult) ? 'background' : 'done';
    }
  }
  // A task's end comes queued, or handed to the model as a user line Claude Code wrote: never from
  // text somebody typed.
  if (o.type !== 'queue-operation' && !(o.type === 'user' && notTyped(o))) return;
  for (const n of taskNotifications(content)) {
    const c = calls.get(n.id);
    if (c?.state !== 'background') continue;
    c.state = n.status === 'failed' ? 'failed' : n.status === 'killed' || n.status === 'stopped' ? 'stopped' : 'done';
  }
}

/** Each line of `buf` with where it starts in the file; a line that is not JSON, or cannot be one of
 *  the lines read here, is skipped. */
function eachLine(buf: Buffer, base: number, fn: (o: Line, at: number) => void): void {
  let start = 0;
  while (start < buf.length) {
    let end = buf.indexOf(10, start);
    if (end === -1) end = buf.length;
    const lineAt = base + start;
    const s = buf.toString('utf8', start, end);
    start = end + 1;
    // Cheap guard before parsing: most lines are bookkeeping of other types.
    if (!s.includes('"user"') && !s.includes('"assistant"') && !s.includes('task-notification')) continue;
    let o: Line;
    try { o = JSON.parse(s) as Line; } catch { continue; }
    if (o && typeof o === 'object' && o.isSidechain !== true) fn(o, lineAt);
  }
}

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const COMMAND_NAME = /<command-name>([\s\S]*?)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;

/** The text a user line shows, or undefined when the line is not a prompt anyone typed. */
function userText(content: unknown): string | undefined {
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    let images = 0;
    for (const b of content as Block[]) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'image') images++;
      // tool_result blocks are the tools talking back, not the person.
    }
    if (!parts.length && !images) return undefined;
    text = parts.join('\n\n');
    if (!text.trim() && images) return '[image]';
  } else {
    return undefined;
  }
  if (wrapperOnly(text)) return undefined;
  // A slash command is written as <command-name>/x</command-name><command-message>…<command-args>…
  const cmd = COMMAND_NAME.exec(text);
  if (cmd && text.trimStart().startsWith('<command-')) {
    const args = COMMAND_ARGS.exec(text)?.[1]?.trim();
    return args ? `${cmd[1].trim()} ${args}` : cmd[1].trim();
  }
  text = text.replace(SYSTEM_REMINDER, '').trim();
  return text || undefined;
}

/**
 * Read a Claude Code transcript and return its last `limit` visible messages (default 200),
 * oldest first. `more` says older ones exist. A missing or unreadable file is an empty page;
 * a line that is not JSON is skipped.
 *
 * Visible means what the conversation shows a person: prompts and replies. Tool results, meta
 * lines, subagent (sidechain) lines, compaction summaries and Claude Code's own wrappers are
 * left out. Claude Code writes one assistant message as several lines (one per content block)
 * sharing a message id; those become one item.
 */
export function claudeHistory(path: string, opts: { limit?: number; maxBytes?: number; before?: string } = {}): HistoryPage {
  const limit = Math.max(0, Math.floor(opts.limit ?? DEFAULT_LIMIT));
  const before = opts.before !== undefined && /^\d{1,15}$/.test(opts.before) ? Number(opts.before) : undefined;
  let buf: Buffer, base: number, cut: boolean;
  try { ({ buf, base, cut } = readTail(path, opts.maxBytes ?? HISTORY_MAX_BYTES, before)); } catch { return { items: [], more: false }; }

  const items: HistoryItem[] = [];
  /** Where each item's first line starts in the file: the cursor for the page before it. */
  const offsets = new Map<HistoryItem, number>();
  const byId = new Map<string, { item: HistoryItem; index: number; texts: string[]; tools: Set<string> }>();

  /** Every call read, by tool_use id, to settle it when its result and its end come. */
  const calls = new Map<string, ToolCall>();
  /** The index in `items` of each message with calls, and of the last assistant message. */
  const callItems = new Map<ToolCall, number>();
  let lastAssistant = -1;

  eachLine(buf, base, (o, lineAt) => {
    settle(o, calls);
    const at = typeof o.timestamp === 'string' ? o.timestamp : undefined;
    const msg = o.message;
    if (!msg || typeof msg !== 'object') return;

    if (o.type === 'user') {
      if (o.isMeta === true || o.isCompactSummary === true || o.isVisibleInTranscriptOnly === true) return;
      const text = userText(msg.content);
      if (text === undefined) return;
      const item: HistoryItem = at ? { role: 'user', text, at } : { role: 'user', text };
      offsets.set(item, lineAt);
      items.push(item);
    } else if (o.type === 'assistant') {
      const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content;
      if (!Array.isArray(content)) return;
      const id = typeof msg.id === 'string' ? msg.id : undefined;
      let entry = id ? byId.get(id) : undefined;
      if (!entry) {
        const item: HistoryItem = at ? { role: 'assistant', text: '', at } : { role: 'assistant', text: '' };
        entry = { item, index: items.length, texts: [], tools: new Set() };
        if (id) byId.set(id, entry);
        offsets.set(item, lineAt);
        items.push(item);
      }
      const index = entry.index;
      lastAssistant = Math.max(lastAssistant, index);
      for (const b of content as Block[]) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) entry.texts.push(b.text);
        else if (b.type === 'tool_use' && typeof b.name === 'string') {
          entry.tools.add(b.name);
          const list = (entry.item.calls ??= []);
          if (typeof b.id === 'string' && !calls.has(b.id) && list.length < TOOL_CALLS_MAX) {
            const call: ToolCall = { id: b.id, tool: b.name, what: toolWhat(b.name, b.input), state: 'running' };
            list.push(call);
            calls.set(b.id, call);
            callItems.set(call, index);
          }
        }
        // thinking, redacted_thinking and anything newer: not shown.
      }
      entry.item.text = entry.texts.join('\n\n');
      if (entry.tools.size) entry.item.tools = [...entry.tools];
      if (!entry.item.calls?.length) delete entry.item.calls;
    }
  });

  // A page that ends before the file does: the results and ends of its open calls may come later.
  const open = () => [...calls.values()].filter((c) => c.state === 'running' || c.state === 'background');
  let later = false;
  if (before !== undefined && open().length) {
    try {
      // In whole lines, a chunk at a time, until the file ends or no call is open: a task's end far
      // past the page still settles it. Bounded, so an old page of a huge file stays cheap.
      const size = statSync(path).size, chunk = Math.min(opts.maxBytes ?? HISTORY_MAX_BYTES, LATER_CHUNK);
      const stop = Math.min(size, before + LATER_MAX_BYTES);
      let pos = before;
      for (let n = 0; pos < stop && open().length && n < LATER_CHUNKS; n++) {
        const buf = readRange(path, pos, Math.min(size - pos, chunk));
        let end = pos + buf.length >= size ? buf.length : buf.lastIndexOf(0x0a) + 1;
        // One line longer than a chunk: skip it to its end, do not stop there.
        if (end <= 0) { const nl = nextNewline(path, pos + buf.length, stop); if (nl < 0) break; pos = nl + 1; continue; }
        eachLine(buf.subarray(0, end), pos, (o) => { settle(o, calls); if (o.type === 'assistant') later = true; });
        pos += end;
      }
    } catch { /* the states read so far stand */ }
  }
  // A call with no result while the conversation went on past it did not run on: it was cut off.
  for (const c of open()) if (c.state === 'running' && (later || callItems.get(c)! < lastAssistant)) c.state = 'stopped';

  // An assistant message made only of thinking has nothing to show.
  const visible = items.filter((i) => i.role === 'user' || i.text !== '' || i.tools?.length);
  const from = Math.max(0, visible.length - limit);
  const page = visible.slice(from);
  const more = from > 0 || cut;
  const first = page[0] ? offsets.get(page[0]) : undefined;
  return more && first !== undefined && first > 0 ? { items: page, more, cursor: String(first) } : { items: page, more };
}

/**
 * The transcript of `sessionId`: under the cwd's own project folder first (where `claude --resume`
 * looks first), else the largest copy anywhere under `root`. Undefined when there is none.
 */
export function claudeTranscriptFor(cwd: string, sessionId: string, root: string = projectsDir()): string | undefined {
  const here = join(root, projectFolder(cwd), `${sessionId}.jsonl`);
  try { const st = statSync(here); if (st.isFile() && st.size > 0) return here; } catch { /* not here */ }
  return findTranscripts(sessionId, root)[0];
}

type PiEntry = { type?: unknown; id?: unknown; parentId?: unknown; timestamp?: unknown; message?: { role?: unknown; content?: unknown } };
const PI_CURSOR = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Read a pi session file (format v3, docs/session-format.md in pi's package) and return its last
 * `limit` visible messages, oldest first, like claudeHistory. A pi session is a tree: entries link
 * by `parentId`, and the conversation is the path from the last entry back to the root, so branches
 * left with `/tree` are not shown. Compaction does not hide older messages (a person saw them).
 *
 * Visible: user messages and assistant messages with text or tool calls. System prompts, tool
 * results, extension messages and summaries are left out. The cursor is the id of the first entry
 * of the page; a file over `maxBytes` is read from its end, and its older part is not reachable.
 */
export function piHistory(path: string, opts: { limit?: number; maxBytes?: number; before?: string } = {}): HistoryPage {
  const limit = Math.max(0, Math.floor(opts.limit ?? DEFAULT_LIMIT));
  const before = opts.before !== undefined && PI_CURSOR.test(opts.before) ? opts.before : undefined;
  let buf: Buffer, cut: boolean;
  try { ({ buf, cut } = readTail(path, opts.maxBytes ?? HISTORY_MAX_BYTES)); } catch { return { items: [], more: false }; }

  const byId = new Map<string, PiEntry>();
  let leaf: string | undefined;
  let start = 0;
  while (start < buf.length) {
    let end = buf.indexOf(10, start);
    if (end === -1) end = buf.length;
    const s = buf.toString('utf8', start, end);
    start = end + 1;
    let o: PiEntry;
    try { o = JSON.parse(s) as PiEntry; } catch { continue; }
    if (!o || typeof o !== 'object' || o.type === 'session' || typeof o.id !== 'string') continue;
    byId.set(o.id, o);
    leaf = o.id;
  }

  // Walk from the leaf to the root. A parent missing from the read part means older entries exist.
  const path_: PiEntry[] = [];
  const seen = new Set<string>();
  let missing = false;
  for (let id: unknown = leaf; typeof id === 'string' && !seen.has(id); ) {
    seen.add(id);
    const e = byId.get(id);
    if (!e) { missing = true; break; }
    path_.push(e);
    id = e.parentId;
  }
  path_.reverse();

  const items: { id: string; item: HistoryItem }[] = [];
  for (const e of path_) {
    if (e.type !== 'message' || !e.message || typeof e.message !== 'object') continue;
    const at = typeof e.timestamp === 'string' ? e.timestamp : undefined;
    const { role, content } = e.message;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? (content as Block[]) : [];
    const texts: string[] = [];
    const tools: string[] = [];
    let images = 0;
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) texts.push(b.text);
      else if (b.type === 'image') images++;
      else if (b.type === 'toolCall' && typeof b.name === 'string' && !tools.includes(b.name)) tools.push(b.name);
    }
    let item: HistoryItem;
    if (role === 'user') {
      const text = texts.join('\n\n') || (images ? '[image]' : '');
      if (!text) continue;
      item = { role: 'user', text };
    } else if (role === 'assistant') {
      if (!texts.length && !tools.length) continue;
      item = { role: 'assistant', text: texts.join('\n\n') };
      if (tools.length) item.tools = tools;
    } else {
      continue;
    }
    if (at) item.at = at;
    items.push({ id: e.id as string, item });
  }

  let to = items.length;
  if (before !== undefined) {
    const i = items.findIndex((x) => x.id === before);
    to = i === -1 ? 0 : i;
  }
  const from = Math.max(0, to - limit);
  const page = items.slice(from, to);
  const more = from > 0 || ((cut || missing) && page.length > 0);
  return more && page[0] && from > 0 ? { items: page.map((x) => x.item), more, cursor: page[0].id } : { items: page.map((x) => x.item), more };
}
