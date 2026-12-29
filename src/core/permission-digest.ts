import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';

/** JSON with keys in order (by UTF-16 code unit, as `sort()` does), so two spellings of one input compare equal. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/** Largest input kept for DaemonRuntime.permission, as canonical JSON. A larger one keeps its digest only. */
export const INPUT_MAX = 256 * 1024;

/** What a client approves by: `digest`, the SHA-256 (hex) of `{"input":…,"tool":…}` as canonical JSON, over the
 *  WHOLE input, never the cut preview. */
export interface WholeRequest { digest?: string; input?: unknown; inputTooLarge?: true }

/** Does the parsed value still say what the JSON said? `1e400` reads as Infinity, an integer past 2^53 as its
 *  neighbour, -0 is written back as 0: two requests would then share one digest. */
function exact(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)) && !Object.is(v, -0);
  return !v || typeof v !== 'object' || Object.values(v).every(exact);
}

/** Nothing for a request whose brain has no whole input, or with a number JSON did not carry over exactly: a
 *  digest would then stand for more than one request. */
export function wholeRequest(e: { tool: string; input?: unknown }): WholeRequest {
  if (e.input === undefined || !exact(e.input)) return {};
  const input = canonicalJson(e.input);
  const digest = createHash('sha256').update(`{"input":${input},"tool":${JSON.stringify(e.tool)}}`).digest('hex');
  return Buffer.byteLength(input) > INPUT_MAX ? { digest, inputTooLarge: true } : { digest, input: e.input };
}

/** Claude Code's tools that run commands, or start an agent or a skill that can. */
const COMMAND_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor', 'REPL', 'Agent', 'Task', 'Skill', 'SlashCommand', 'Workflow', 'CronCreate', 'RemoteTrigger']);
export const runsCommands = (tool: string): boolean => COMMAND_TOOLS.has(tool);

/** The field that says where, for the tools that read or write files. */
const PATH_OF = new Map([['Read', 'file_path'], ['Write', 'file_path'], ['Edit', 'file_path'], ['NotebookEdit', 'notebook_path'], ['Glob', 'path'], ['Grep', 'path'], ['LS', 'path']]);

/** Why a Claude Code request can have no late yes (a grant); undefined when it can. `named`: the profile's late_yes. The
 *  digest does not say what the call works on: the folder the session's shell is in, the page a browser is on. So only
 *  the owner says which tools do the same later, and a command or a relative path never does. */
export function neverLate(tool: string, input: unknown, named: readonly string[]): string | undefined {
  if (runsCommands(tool)) return `${tool} runs commands, and what they do depends on the folder the session's shell is in now`;
  if (!named.includes(tool)) return `the profile's late_yes does not name ${tool}`;
  const field = PATH_OF.get(tool), path = field && (input as Record<string, unknown> | undefined)?.[field];
  return field && !(typeof path === 'string' && isAbsolute(path)) ? 'its path is not an absolute one, so it depends on the folder the session\'s shell is in now' : undefined;
}
