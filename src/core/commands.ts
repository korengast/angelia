import type { SessionMap } from './session/map.js';
import { rowBackend } from './types.js';
import { LINES, type LineTable } from './lines.js';

export type Command =
  | { name: 'new' } | { name: 'stop' } | { name: 'status' } | { name: 'help' } | { name: 'restart'; value?: string } | { name: 'reload' }
  | { name: 'resume'; selector?: string }
  | { name: 'model'; value?: string } | { name: 'effort'; value?: string } | { name: 'router'; value?: string } | { name: 'backend'; value?: string }
  | { name: 'resend'; value?: string } | { name: 'log'; value?: string } | { name: 'always'; value?: string } | { name: 'role'; value?: string }
  | { name: 'sh'; script: string };

/** The router commands the desk app has buttons for. */
export const APP_COMMANDS = ['new', 'stop', 'status'] as const;
export type AppCommand = typeof APP_COMMANDS[number];

/** Router-handled commands (0 Claude tokens). Anything else starting with "/" is passed to Claude as text. */
export function parseCommand(text: string): Command | null {
  const trimmed = text.trim();
  const sh = /^\/sh(?:@\w+)?(?:\s+|\n)([\s\S]+)$/i.exec(trimmed);
  if (sh) return { name: 'sh', script: sh[1].trim() };
  const rt = /^\/router(?:@\w+)?(?:\s+([\s\S]+?))?\s*$/i.exec(trimmed);
  if (rt) return { name: 'router', value: rt[1] };
  const m = /^\/(new|stop|status|help|resume|model|effort|thinking|reasoning|backend|restart|reload|resend|log|always|role)(?:@\w+)?(?:\s+(\S+))?\s*$/i.exec(trimmed);
  if (!m) return null;
  const word = m[1].toLowerCase();
  // /thinking and /reasoning are aliases of /effort: same parse, same handler, same answers.
  const name = (word === 'thinking' || word === 'reasoning' ? 'effort' : word) as Exclude<Command['name'], 'sh'>;
  // An id copied from the Hebrew /resume list can bring the marks that hold it left to right.
  if (name === 'resume') return { name, selector: m[2]?.replace(/[\u2066-\u2069]/g, '') || undefined };
  if (name === 'model' || name === 'effort' || name === 'backend') return { name, value: m[2] };
  if (name === 'resend' || name === 'log' || name === 'always' || name === 'role') return m[2] ? { name, value: m[2] } : { name };
  if (name === 'restart') return m[2] ? { name, value: m[2] } : { name };
  return { name };
}

/** One list feeds /help and Telegram's command menu (setMyCommands). */
export const COMMANDS: { command: string; args?: string; description: string }[] = [
  { command: 'new', description: 'start a fresh session (the old one stays in history)' },
  { command: 'stop', description: 'end the current turn and drop the messages waiting behind it' },
  { command: 'status', description: 'active session, turns, last use' },
  { command: 'resume', args: '[N | id prefix]', description: 'list recent sessions, or switch to one' },
  { command: 'model', args: '[name | default]', description: 'the model now and the ones to choose from; set it for this session only' },
  { command: 'effort', args: '[level | default]', description: 'the effort now and the levels to choose from; set it for this session only (also /thinking, /reasoning)' },
  { command: 'router', args: '[on | off | choice | default]', description: 'native model router for this CLI (Claude Code Advisor, agy Orchestrator); set for this session only' },
  { command: 'backend', args: '[claude-code | grok | codex | pi | agy]', description: 'the CLI now and the ones installed; switch this profile or route (owner only)' },
  { command: 'sh', args: '<command>', description: 'run a shell command in the profile directory, no agent involved' },
  { command: 'resend', args: '[off]', description: 'after a usage limit: send the message again once the limit resets (owner only)' },
  { command: 'log', args: '[N]', description: 'the last permission decisions in this chat: approved, refused, asked, answered (owner only)' },
  { command: 'always', args: '[code]', description: 'in your private chat: the approve rules you said yes to often enough, and add one (owner only)' },
  { command: 'role', args: '[customer]', description: 'this profile\'s role; customer opens this chat to everyone in it, with the agent locked down (owner only)' },
  { command: 'reload', description: 'take the changed routing table with no restart: lists the changes, and your yes makes them live (owner only)' },
  { command: 'restart', args: '[confirm]', description: 'check the routing table, then restart Angelia; confirm accepts new rights it lists (owner only)' },
  { command: 'help', description: 'this list' },
];

export const HELP = COMMANDS.map((c) => `/${c.command}${c.args ? ' ' + c.args : ''} — ${c.description}`).join('\n');

/** What /status says before the line that takes a Claude Code chat's session to a terminal. */
export const TERMINAL_LEAD = 'To go on in a terminal (/stop here first if warm; /exit there before you write here again):';

/** `terminal`: the command that resumes the session at a terminal, given to an owner only. */
export function statusText(map: SessionMap, key: string, profile: string, alive: boolean, queued: number, terminal?: string): string {
  const a = map.getActive(key);
  if (!a) return `angelia · profile ${profile} · no active session yet`;
  return [
    `angelia · profile ${profile} · session ${a.id.slice(0, 8)} · ${a.turns} turns${a.backend && a.backend !== 'claude-code' ? ` · ${a.backend}` : ''}${a.model ? ` · model ${a.model}` : ''}${a.effort ? ` · effort ${a.effort}` : ''}${a.router !== undefined ? ` · router ${a.router === false ? 'off' : a.router}` : ''}`,
    `last used ${a.last_used_at.slice(0, 16).replace('T', ' ')} · ${alive ? 'warm' : 'cold'} · ${queued} queued`,
    `${map.list(key, 100).length} sessions in history`,
    ...map.background().filter((b) => b.key === key).map((b) => `session ${b.row.id.slice(0, 8)} is still working in the background: /resume ${map.position(key, b.row.id) || b.row.id.slice(0, 8)}`),
    ...(terminal ? [TERMINAL_LEAD, terminal] : []),
  ].join('\n');
}

export function resumeListText(map: SessionMap, key: string, currentBackend?: string, L: LineTable = LINES.en): string {
  const rows = map.list(key);
  if (!rows.length) return L.resumeNone();
  const active = map.getActive(key)?.id;
  return rows
    .map((r, i) => {
      const rb = currentBackend ? rowBackend(r, currentBackend) : r.backend;
      const diff = currentBackend && rb && rb !== currentBackend ? ` · ${rb}` : '';
      return L.resumeRow(i + 1, r.id.slice(0, 8), r.id === active, r.turns, diff, r.label);
    })
    .join('\n');
}
