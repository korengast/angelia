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
 */

/** The error texts of a server Claude Code can no longer reach, or whose sign-in ran out. */
export const DEAD_MCP = /\bconnection closed\b|\bnot connected\b|ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EHOSTUNREACH|socket connection was closed|unable to connect|session expired|needs? (?:re-?)?auth(?:entication|orization)|\bunauthori[sz]ed\b|\b401\b|invalid_token|no such tool available/i;

/** The server's name in a tool's name: mcp__<server>__<tool>; claude.ai connectors are
 *  "claude_ai_<Name>". Undefined for a tool that is not an MCP server's. */
export function mcpServerOf(tool: string): string | undefined {
  const m = /^mcp__(.+?)__/.exec(tool);
  return m ? m[1] : undefined;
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

  /** Forget the last turn's servers (a new turn starts). Open calls stay: their result may come. */
  reset(): void { this.dead.clear(); }

  /** One transcript row (a JSON line or a parsed row). */
  note(line: unknown): void {
    let row: { type?: string; message?: { content?: unknown } } | null;
    if (typeof line === 'string') {
      if (!line.includes('mcp__') && !line.includes('tool_result')) return;
      try { row = JSON.parse(line); } catch { return; }
    } else row = line as typeof row;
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
        if (b.is_error === true && DEAD_MCP.test(resultText(b.content))) this.dead.add(s);
        // A call of the same server that worked later in the turn: it is up again.
        else if (b.is_error !== true) this.dead.delete(s);
      }
    }
  }

  /** The servers seen dead in this turn, by their MCP name (mcp__<name>__). */
  servers(): string[] { return [...this.dead]; }
}

/** The dead servers in a chunk of transcript (JSON lines). */
export function deadMcpServers(chunk: string): string[] {
  const t = new DeadMcpTracker();
  for (const line of chunk.split('\n')) if (line.trim()) t.note(line);
  return t.servers();
}

/** Said to the owner when a relaunch did not bring the connector back. */
export function connectorDownLine(server: string): string {
  return `The ${connectorLabel(server)} connector is down; I restarted the session once and it is still down. Reconnect it in Claude settings (Settings > Connectors), then send the message again.`;
}

/** The line typed in front of the retried message. */
export const MCP_RETRY_PREFACE = '[Angelia: this message is typed again, because a connector (MCP server) was down and the session was restarted. Check what is already done (messages sent, files changed, commits made), then carry on from there. Do not do it twice.]';

/** Once per connector per day per owner: the last day each was told. */
export class ConnectorNotices {
  private told = new Map<string, string>();
  constructor(private now: () => Date = () => new Date()) {}
  /** True when this connector was not told today; marks it told. */
  take(server: string): boolean {
    const day = this.now().toISOString().slice(0, 10);
    if (this.told.get(server) === day) return false;
    this.told.set(server, day);
    return true;
  }
}
