/**
 * A dead MCP server or claude.ai connector inside a long-lived Claude Code session (B062). Claude Code
 * does not reconnect a server that dropped: every later call of its tools fails until the CLI starts
 * again (seen on a customer's server, a claude.ai Facebook connector, until a manual /restart).
 *
 * What the transcript shows, measured on Claude Code 2.1.345 with a fake server (stdio that exits on a
 * call, http that resets the socket then is gone, http that answers 401):
 *   assistant row: tool_use { id, name: "mcp__<server>__<tool>" }
 *   user row:      tool_result { tool_use_id, is_error: true, content: "Connection closed" }
 *                  ("ECONNRESET: The socket connection was closed unexpectedly…", "ECONNREFUSED: Unable
 *                  to connect…", "MCP server \"<server>\" session expired")
 * The print-mode stream adds `tool_result_meta[].mcp_error_source: "downstream_unreachable"`; the
 * transcript file does not carry it, so the words decide, and only for a call of an mcp__ tool. A tool's
 * own error (a 404 from the Graph API, a bad argument) is no dead connection and does not match.
 *
 * A stdio server whose process died gets no call at all: on the next prompt Claude Code has marked it
 * failed and removed its tools, and the model only says the server "failed to connect". Measured on
 * 2.1.345 (stdio server `ping` killed after a call that worked), the next turn has the row
 *   attachment { type: "deferred_tools_delta", addedNames: [], removedNames: ["mcp__ping__ping"],
 *                failedMcpServers: [{ name: "never", errorCode: "ENOENT", error: "ENOENT: …" }, { name: "ping" }] }
 * The list is the whole set of failed servers, also those that failed from the start ("never", which
 * had no tools in the first turn's delta). So a server in it counts as dead only when its tools were
 * listed (addedNames) or one of its calls worked earlier in this session; the others failed at the
 * start, which a relaunch does not mend: the owner is told (startFailures). An http server that stops
 * stays listed with no row; its next call fails with "ECONNREFUSED: …" (above).
 */

/** The error texts of a server Claude Code can no longer reach, or whose sign-in ran out: only the
 *  texts measured on Claude Code 2.1.345, each matched from the start of the result (after an optional
 *  `<tool_use_error>` and `Error: `), so a tool's own error that only mentions a refused connection, a
 *  401 or "not connected" (a database, a fetch of a dead URL, "Order 401 not found") does not match
 *  (review fix H3). Others ("401", "needs authentication", "ENOTFOUND") are left out until measured. */
const DEAD_TEXTS = [
  /^Connection closed\s*$/,
  /^ECONNRESET: The socket connection was closed unexpectedly/,
  /^ECONNREFUSED: Unable to connect\. Is the computer able/,
  /^MCP server "[^"\n]+" session expired/,
];
/** Claude Code's answer to a call of a tool the session no longer has (the server dropped out of the
 *  list). The model can name a tool that never was, so it counts only for a server that worked in this
 *  session before (DeadMcpTracker, review fix M4). */
const NO_TOOL = /^No such tool available: mcp__/;

function bare(text: string): string {
  return text.trim().replace(/^<tool_use_error>/, '').replace(/<\/tool_use_error>$/, '').trim().replace(/^Error: /, '');
}

/** True for a dead-connection text (DEAD_TEXTS). */
export function isDeadMcpText(text: string): boolean {
  const t = bare(text);
  return DEAD_TEXTS.some((r) => r.test(t));
}

/** True for "No such tool available: mcp__…". */
export function isNoToolText(text: string): boolean {
  return NO_TOOL.test(bare(text));
}

/** The server's name in a tool's name: mcp__<server>__<tool>; claude.ai connectors are
 *  "claude_ai_<Name>". Undefined for a tool that is not an MCP server's, or whose server name is not a
 *  plain one (letters, digits, `_ . -`, at most 64): that name reaches the owner's notice and the log
 *  (review fix M4). */
export function mcpServerOf(tool: string): string | undefined {
  const m = /^mcp__([A-Za-z0-9][A-Za-z0-9_.-]{0,63}?)__[A-Za-z0-9]/.exec(tool);
  return m ? mcpNameOf(m[1]) : undefined;
}

/** A server's config name as Claude Code puts it in a tool's name (mcp__<name>__): each character
 *  other than a letter, a digit, `_` or `-` becomes `_` ("claude.ai Facebook" -> "claude_ai_Facebook",
 *  "my.server" -> "my_server"). failedMcpServers[].name carries the config name; addedNames and the
 *  calls carry this form, so both sides are compared in it (review fix H1). Claude Code 2.1.345 ships
 *  compiled, so the rule could not be read from it: it is the rule its tool names follow. Undefined for
 *  a name that is empty or longer than 64 after the change. */
export function mcpNameOf(config: string): string | undefined {
  const n = config.trim().replace(/[^A-Za-z0-9_-]/g, '_');
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(n) ? n : undefined;
}

/** The name the owner knows: "claude_ai_Facebook" is the "Facebook" connector in Claude settings. */
export function connectorLabel(server: string): string {
  return server.replace(/^claude_ai_/, '').replace(/_/g, ' ').trim() || server;
}

function resultText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b: { type?: string; text?: unknown }) => (b?.type === 'text' ? String(b.text ?? '') : '')).join('\n');
  return '';
}

/**
 * Reads transcript rows one at a time and keeps the MCP servers whose call failed with a dead
 * connection. `calls` remembers which tool_use id belongs to which server until its result comes.
 */
export class DeadMcpTracker {
  private calls = new Map<string, string>();
  private dead = new Set<string>();
  /** Servers with a call that worked in this turn (a cooldown ends: liveServers). */
  private worked = new Set<string>();
  /** Servers with a call that worked since this tracker began (the session): "No such tool" counts for these only. */
  private known = new Set<string>();

  /** Servers whose tools Claude Code listed in this session (deferred_tools_delta addedNames). */
  private listed = new Set<string>();
  /** Servers in this turn's failedMcpServers that never had tools or a call that worked. */
  private startFailed = new Set<string>();
  /** Servers dead in this turn through a failed call (the others only through failedMcpServers). */
  private callDead = new Set<string>();
  /** Servers whose tools were listed again in this turn: back, as a call that worked (review fix M2). */
  private relisted = new Set<string>();
  private primed = false;

  /** `history` gives the session's transcript so far: read once, at the first failedMcpServers row
   *  that names a server this tracker never saw, so a daemon restart or a new brain still knows which
   *  servers had tools (review fix M1). */
  constructor(private history?: () => string | undefined) {}

  /** Forget the last turn's servers (a new turn starts). Open calls stay: their result may come. */
  reset(): void { this.dead.clear(); this.worked.clear(); this.startFailed.clear(); this.callDead.clear(); this.relisted.clear(); }

  /** Learn the servers whose tools were listed from earlier rows (only addedNames and readdedNames). */
  private prime(): void {
    this.primed = true;
    let text: string | undefined;
    try { text = this.history?.(); } catch { return; }
    if (!text) return;
    for (const line of text.split('\n')) {
      if (!line.includes('deferred_tools_delta')) continue;
      let row: { isSidechain?: unknown; attachment?: { type?: unknown; addedNames?: unknown; readdedNames?: unknown } };
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.isSidechain === true || row?.attachment?.type !== 'deferred_tools_delta') continue;
      for (const list of [row.attachment.addedNames, row.attachment.readdedNames]) {
        if (!Array.isArray(list)) continue;
        for (const n of list) { const s = typeof n === 'string' ? mcpServerOf(n) : undefined; if (s && this.listed.size < 200) this.listed.add(s); }
      }
    }
  }

  private delta(a: { addedNames?: unknown; readdedNames?: unknown; failedMcpServers?: unknown }, own: boolean): void {
    for (const list of [a.addedNames, a.readdedNames]) {
      if (!Array.isArray(list)) continue;
      for (const n of list) {
        const s = typeof n === 'string' ? mcpServerOf(n) : undefined;
        if (!s) continue;
        // Tools listed again: the server is back.
        this.dead.delete(s); this.startFailed.delete(s); this.callDead.delete(s);
        if (own) this.relisted.add(s);
        if (this.listed.size < 200) this.listed.add(s);
      }
    }
    // Failures count only in a turn Angelia typed (review fix M3); the listing above is learned always.
    if (!own || !Array.isArray(a.failedMcpServers)) return;
    const names = (a.failedMcpServers as { name?: unknown }[]).map((f) => (typeof f?.name === 'string' ? mcpNameOf(f.name) : undefined)).filter((s): s is string => !!s);
    if (!this.primed && names.some((s) => !this.listed.has(s) && !this.known.has(s))) this.prime();
    for (const s of names) {
      if (this.listed.has(s) || this.known.has(s)) { this.dead.add(s); this.worked.delete(s); this.relisted.delete(s); }
      else this.startFailed.add(s);
    }
  }

  /** One transcript row (a JSON line or a parsed row). Rows of a subagent (isSidechain) are not the
   *  turn's own calls, as ranSince skips them (review fix L2). `own` false: a row outside a turn
   *  Angelia typed (a desk-app turn, a row read between turns): it only teaches which servers have
   *  tools or worked, and marks none dead (review fix M3). */
  note(line: unknown, own = true): void {
    let row: { type?: string; isSidechain?: unknown; message?: { content?: unknown } } | null;
    if (typeof line === 'string') {
      if (!line.includes('mcp__') && !line.includes('tool_result') && !line.includes('failedMcpServers')) return;
      try { row = JSON.parse(line); } catch { return; }
    } else row = line as typeof row;
    if (row?.isSidechain === true) return;
    const att = (row as { attachment?: { type?: unknown } } | null)?.attachment;
    if (att?.type === 'deferred_tools_delta') { this.delta(att as Parameters<DeadMcpTracker['delta']>[0], own); return; }
    const content = row?.message?.content;
    if (!Array.isArray(content)) return;
    for (const b of content as { type?: string; id?: unknown; name?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown }[]) {
      if (b?.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
        const s = mcpServerOf(b.name);
        if (s) { this.calls.set(b.id, s); if (this.calls.size > 500) this.calls.delete(this.calls.keys().next().value!); }
      } else if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        const s = this.calls.get(b.tool_use_id);
        if (!s) continue;
        this.calls.delete(b.tool_use_id);
        const text = resultText(b.content);
        if (!own) { if (b.is_error !== true && this.known.size < 200) this.known.add(s); continue; }
        if (b.is_error === true) {
          // A connection error proves the server was configured, so "No such tool" for it later counts
          // too, also after a daemon restart left `known` empty (recheck H-new-1).
          if (isDeadMcpText(text)) { this.dead.add(s); this.callDead.add(s); this.worked.delete(s); if (this.known.size < 200) this.known.add(s); }
          else if (isNoToolText(text) && this.known.has(s)) { this.dead.add(s); this.callDead.add(s); this.worked.delete(s); }
        } else {
          // A call of the same server that worked later in the turn: it is up again.
          this.dead.delete(s); this.callDead.delete(s);
          this.worked.add(s);
          if (this.known.size < 200) this.known.add(s);
        }
      }
    }
  }

  /** The servers seen dead in this turn, by their MCP name (mcp__<name>__). */
  servers(): string[] { return [...this.dead]; }

  /** The servers seen dead in this turn only through failedMcpServers, with no failed call: the
   *  delta names them on every turn, used or not (review fix M2). */
  deltaOnlyServers(): string[] { return [...this.dead].filter((s) => !this.callDead.has(s)); }

  /** The servers with a call that worked in this turn, or whose tools were listed again in it. */
  liveServers(): string[] { return [...new Set([...this.worked, ...this.relisted])].filter((s) => !this.dead.has(s)); }

  /** Servers this turn's rows named as failed that never worked in this session: failed at the start. */
  startFailures(): string[] { return [...this.startFailed]; }
}

/** The dead servers in a chunk of transcript (JSON lines). */
export function deadMcpServers(chunk: string): string[] {
  const t = new DeadMcpTracker();
  for (const line of chunk.split('\n')) if (line.trim()) t.note(line);
  return t.servers();
}

/** Said to the owner when a relaunch did not bring the connector back. */
/** "The Facebook connector" or, with the profile, "The Facebook connector of the sales agent" (review fix L2). */
function connector(server: string, profile?: string): string {
  const p = profile && /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/.test(profile) ? ` of the ${profile} agent` : '';
  return `The ${connectorLabel(server)} connector${p}`;
}

export function connectorDownLine(server: string, profile?: string): string {
  return `${connector(server, profile)} is down; I restarted the session once and it is still down. Reconnect it in Claude settings (Settings > Connectors), then send the message again.`;
}

/** Said to the owner when a connector failed to connect when the session started (no relaunch: a
 *  fresh launch is what failed). */
export function connectorStartLine(server: string, profile?: string): string {
  return `${connector(server, profile)} failed to connect when the session started, so its tools are not there. Check it (Claude settings > Connectors, or the MCP server's setup), then send /restart.`;
}

/** The line typed in front of the retried message. */
export const MCP_RETRY_PREFACE = '[Angelia: this message is typed again, because a connector (MCP server) was down and the session was restarted. Check what is already done (messages sent, files changed, commits made), then carry on from there. Do not do it twice.]';

/** Why a relaunch was refused, as one of three fixed reasons: the raw reason (tmux stderr, a launch
 *  problem with paths) stays in the log and never reaches a chat (recheck M-new-3). */
export type RefusedKind = 'tasks' | 'working' | 'failed';
export function refusedKind(why: string | null | undefined): RefusedKind {
  if (why && /background task/.test(why)) return 'tasks';
  if (why && /still working/.test(why)) return 'working';
  return 'failed';
}

/** Said to the owner when the session could not be launched again for a dead connector (review fix M1). Fixed text only. */
export function connectorRefusedLine(server: string, kind: RefusedKind, profile?: string): string {
  const c = `${connector(server, profile)} is down, and I could not restart the session`;
  if (kind === 'tasks') return `${c}: background tasks still run in it. Send /restart when that work can stop.`;
  if (kind === 'working') return `${c}: it was still working. Send /restart when that work can stop.`;
  return `${c}: the launch failed. Reconnect the connector in Claude settings (Settings > Connectors), then send /restart.`;
}

/** How long a connector a relaunch did not bring back gets no other relaunch (review fix H4). */
export const MCP_COOLDOWN_MS = 6 * 3600_000;
/** How long between two lines to the owner about one connector (review fix M3: a window, not a UTC day). */
export const MCP_NOTICE_MS = 24 * 3600_000;

/**
 * Marks that last a window: the owner's notice per connector (once in 24 hours), and a connector a
 * relaunch did not bring back (no other relaunch for 6 hours). With a file, they outlive a daemon
 * restart (review fix M3); a damaged or missing file is an empty store.
 */
export class TimedMarks {
  private at = new Map<string, number>();
  constructor(private windowMs: number, private file?: { read: () => unknown; write: (data: unknown) => void }, private now: () => number = Date.now) {
    const data = file?.read() as { at?: Record<string, unknown> } | undefined;
    for (const [k, v] of Object.entries(data?.at ?? {})) if (typeof v === 'number' && Number.isFinite(v)) this.at.set(k, v);
  }
  private save(): void {
    if (!this.file) return;
    const t = this.now();
    for (const [k, v] of this.at) if (t - v >= this.windowMs) this.at.delete(k);
    try { this.file.write({ at: Object.fromEntries(this.at) }); } catch { /* kept in memory */ }
  }
  /** True while a mark set less than the window ago holds. */
  has(k: string): boolean {
    const v = this.at.get(k);
    return v !== undefined && this.now() - v < this.windowMs;
  }
  set(k: string): void { this.at.set(k, this.now()); this.save(); }
  clear(k: string): void { if (this.at.delete(k)) this.save(); }
  /** True when no mark holds; sets it. */
  take(k: string): boolean {
    if (this.has(k)) return false;
    this.set(k);
    return true;
  }
}
