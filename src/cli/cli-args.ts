/**
 * What each subcommand accepts, checked before the command runs. `--help` prints the command's usage
 * and exits 0; a flag the command does not know prints the usage and exits 2. Without this, a
 * subcommand that ignores what it does not read runs for real: `workspace sync --help` saved and pushed.
 */

/** One usage line of `angelia --help`; several commands can share one. */
interface Spec {
  line: string;
  /** The full usage, when one line cannot hold it. */
  usage?: string;
  /** Flag name → true when it takes a value (the next word). */
  flags?: Record<string, boolean>;
  /** Free text after the first word: only a leading --help is read, the rest is the message. */
  text?: boolean;
}

const L = {
  init: '  init                                   set up an instance: token, CLI, first profile, first chat',
  daemon: '  daemon | status | restart [--force]    run, inspect, restart the daemon',
  service: '  service <install [table]|uninstall [--force]|status>   the daemon as a LaunchAgent (macOS) or a systemd user unit (Linux)',
  config: '  check-config | profiles [--json]       validate the table; list profiles and their chats',
  profile: '  profile add <platform:chat> [name]     a new profile and route, as onboarding makes them\n  profile new <name> [--purpose <text>]   a new profile with its own WhatsApp group, after the owner\'s yes (agents; angelia guide onboard)\n  profile connect <profile> <platform|platform:chat> [--hours N]   a set-up profile takes a new chat, with no onboarding',
  compile: '  compile [profile...] [--write|--check] [--config <routing.yaml>]   capabilities into the profile folder',
  accept: '  accept [--check] [--config <routing.yaml>]   take the routing table as the accepted one (or list its changes)',
  reload: '  reload                                 take the changed table with no restart, after the owner\'s yes in a chat',
  jobs: '  jobs [install|remove|run] [profile] [job] [--config <routing.yaml>]   scheduled jobs, as launchd (macOS) or systemd user (Linux) timers (angelia guide jobs)\n  jobs add|edit|rm <job> [--every|--schedule|--at] [--turn|--send|--run] [--chat] [--tool] [--session] [--profile]   change one job (an agent: only when its profile allows it)',
  workspace: '  workspace sync [--quiet]               commit and push what the profiles changed (run it from a job)\n  workspace commit -m <message> [path...] [--no-push]   one change, after the gates (angelia guide commit)',
  send: '  send <platform:chat> [--source <label>] <text>   post into a routed chat; its agent reads it at its next turn',
  media: '  send-media <platform:chat> <path> [caption]   attach a file (--name FILE, --caption TEXT, --no-voice, --source LABEL)',
  turn: '  turn <platform:chat> <text|-|@file>    run a prompt in that chat\'s session',
  ask: '  ask <platform:chat> <text|-|@file>     ask that chat\'s agent; a read-only copy answers, here',
  handoff: '  handoff [N | platform:chat] [--where] [--session <id>]   move a terminal Claude Code session to its chat (/angelia-handoff)',
  memory: '  memory dream <profile>                 run that profile\'s memory dream now, in the daemon',
  notify: '  notify <whatsapp:target>[,...] [--name <name>]... <text|-|@file> | --list   a WhatsApp text sent after the requester\'s yes (agents; angelia guide notify)',
  worktree: '  worktree add <branch> [--from <ref>] [--repo <folder>] | list | remove <branch>   a git worktree, made by the daemon (sandboxed agents)',
  call: '  call <METHOD> <path> [--data <json|-|@file>] [--key <platform:chat>] [--raw]   call a daemon/plugin API route over api.sock',
  api: '  api spec [--plugins] [--config <routing.yaml>]   the local API as an OpenAPI 3.1 document',
  plugin: '  plugin install|list|enable|disable|rm   manage in-process plugins (~/.angelia/plugins)',
  export: '  export <platform:chat> [--all | --session <id>] [--tools] [--relay]   the chat\'s turns as JSONL',
  pair: '  pair | unpair                          link or unlink WhatsApp',
  transcribe: '  transcribe <audio> [--language xx] [--model name]   the bundled transcriber (run by agents)',
  speak: '  speak <text> [--voice name] [--rate n] [--out path]   the bundled voice (run by agents)',
  update: '  update [--check] [--from <git URL|folder>] [--head] [--force]   install the newest signed release',
  health: '  health [--days N] [--json] [--alert]   trouble counted from the daemon log, per profile and day',
  canary: '  canary [--if-new-build] [--json]       try tmux mode on the installed Claude Code, in a throwaway pane',
  watchdog: '  watchdog                               one look at the daemon; tells you when it is down (the service runs it)',
  guide: '  guide [topic]                          the manual agents read before changing the setup',
  version: '  version | --version                    the installed version and the commit it was built from',
};

export const COMMANDS: Record<string, Spec> = {
  init: { line: L.init },
  daemon: { line: L.daemon },
  status: { line: L.daemon },
  // --from-daemon: the daemon restarting itself; not for people.
  restart: { line: L.daemon, flags: { '--force': false, '--from-daemon': false } },
  service: { line: L.service, flags: { '--force': false } },
  'check-config': { line: L.config },
  profiles: { line: L.config, flags: { '--json': false } },
  profile: { line: L.profile, usage: 'usage: angelia profile add <platform:chat> [name]\n       angelia profile new <name> [--purpose <text | - | @file>]   from a chat\'s agent: a new profile with a WhatsApp group of its own, after the owner\'s yes\n       angelia profile connect <profile> whatsapp|telegram [--hours N] [--allow <id,...>] [--owners <id,...>] [--mention required|any]   the next new chat there goes to <profile>\n       angelia profile connect <profile> <platform:chat>   route that chat to <profile> now\n       angelia profile connect --cancel whatsapp|telegram\n       angelia profile connect   what is armed', flags: { '--hours': true, '--purpose': true, '--cancel': true, '--allow': true, '--owners': true, '--mention': true } },
  compile: { line: L.compile, flags: { '--write': false, '--check': false, '--config': true } },
  // --hash: what a timer passes, so a changed job refuses to run from an old timer; --once, a one-time
  // job's date, so its timer knows it is one whatever the file says by then.
  accept: { line: L.accept, flags: { '--check': false, '--expect': true, '--config': true } },
  reload: { line: L.reload },
  jobs: { line: L.jobs, usage: [
    'usage: angelia jobs [profile...]            list jobs and whether their timers match',
    '       angelia jobs install [profile...]    write and load the timers',
    '       angelia jobs remove <profile> [job]  unload and delete timers',
    '       angelia jobs run <profile> <job>     run one job now',
    '       angelia jobs add <job> (--every <30m|2h|1d> | --schedule "<cron>" | --at "YYYY-MM-DD HH:MM") (--turn <text> | --send <text> | --run "<command>")',
    '                        [--chat <platform:chat>] [--timeout <seconds>] [--disable] [--profile <p>]',
    '                        [--tool <rule>]... [--no-tools] [--session new|chat]   (a turn: its tools, its own session)',
    '                        [--chat-token | --no-chat-token]   (a run, the owner only: the chat\'s own token for the command)',
    '       angelia jobs edit <job> [any of the flags above] [--enable | --disable]',
    '       angelia jobs rm <job> [--profile <p>]',
    '         add, edit and rm: the owner names --profile; a chat\'s agent changes its own profile\'s jobs only where jobs.agent_edit is on.',
  ].join('\n'), flags: { '--config': true, '--hash': true, '--once': true, '--profile': true, '--every': true, '--schedule': true, '--at': true, '--turn': true, '--send': true, '--run': true, '--chat': true, '--timeout': true, '--enable': false, '--disable': false, '--tool': true, '--no-tools': false, '--session': true, '--chat-token': false, '--no-chat-token': false } },
  workspace: { line: L.workspace, usage: 'usage: angelia workspace sync [--quiet]\n       angelia workspace commit -m <message> [path...] [--no-push]', flags: { '--quiet': false, '-m': true, '--message': true, '--no-push': false } },
  send: { line: L.send, text: true },
  'send-media': { line: L.media, flags: { '--name': true, '--caption': true, '--no-voice': false, '--source': true } },
  turn: { line: L.turn, text: true },
  ask: { line: L.ask, text: true },
  handoff: { line: L.handoff, flags: { '--where': false, '--session': true, '--cwd': true } },
  memory: { line: L.memory, usage: 'usage: angelia memory dream <profile>' },
  // Free text: notifyCall reads --name and --list itself (listed here for the table), and the message may hold any word.
  notify: { line: L.notify, usage: 'usage: angelia notify <whatsapp:target>[,<whatsapp:target>...] [--name <name>]... <text | - | @file>\n       (one --name for each target, in order, or none)\n       angelia notify --list', text: true, flags: { '--name': true, '--list': false } },
  worktree: { line: L.worktree, usage: 'usage: angelia worktree add <branch> [--from <ref>] [--repo <folder>] | list | remove <branch>', flags: { '--from': true, '--repo': true } },
  call: { line: L.call, usage: 'usage: angelia call <GET|POST|PUT|DELETE> <path> [--data <json|-|@file>] [--key <platform:chat>] [--raw]', flags: { '--data': true, '--key': true, '--raw': false } },
  api: { line: L.api, flags: { '--plugins': false, '--config': true } },
  plugin: {
    line: L.plugin,
    usage: [
      'usage: angelia plugin install <name|source> [--name <id>] [--ref <git-ref>] [--force] [--no-install]',
      '       angelia plugin list [--json] [--config <routing.yaml>]',
      '       angelia plugin enable <id> [--profile <name> | --route <platform:chat[#thread]>] [--accept] [--config <routing.yaml>]',
      '       angelia plugin disable <id> [--profile <name> | --route <platform:chat[#thread]>] [--accept] [--config <routing.yaml>]',
      '       angelia plugin rm <id> [--force] [--config <routing.yaml>]',
    ].join('\n'),
    flags: { '--name': true, '--ref': true, '--force': false, '--no-install': false, '--json': false, '--profile': true, '--route': true, '--accept': false, '--config': true },
  },
  export: { line: L.export, flags: { '--all': false, '--tools': false, '--session': true, '--relay': false } },
  pair: { line: L.pair },
  unpair: { line: L.pair },
  transcribe: { line: L.transcribe, flags: { '--language': true, '--lang': true, '--model': true } },
  speak: { line: L.speak, flags: { '--voice': true, '--out': true, '--rate': true } },
  update: { line: L.update, flags: { '--check': false, '--from': true, '--head': false, '--force': false } },
  health: { line: L.health, usage: [
    'usage: angelia health [--days N] [--json] [--alert] [--config <routing.yaml>]',
    '  Counts trouble in the daemon log per profile and day: turns with no answer, failed, stalled,',
    '  tmux turns ended by the quiet pane, daemon starts, WhatsApp drops. --days: 1 (the last 24 h) to 30.',
    '  --alert: for a scheduled job. Prints nothing within the limits, else one line for a chat.',
  ].join('\n'), flags: { '--days': true, '--json': false, '--alert': false, '--config': true } },
  canary: { line: L.canary, usage: [
    'usage: angelia canary [--if-new-build] [--json]',
    '  Starts Claude Code in a tmux pane of its own, in a temp folder of its own, and checks that tmux mode',
    '  still reads it: the start, a one-word turn, a 20 s shell command, the idle screen, a slash command.',
    '  The pane runs in permission mode default with no MCP server; the canary allows its one command only.',
    '  Each run costs a few model calls on your Claude plan (two short turns on the cheapest model).',
    '  --if-new-build: for a daily job. Runs only when claude --version is not the build that last',
    '  passed, and prints one line for a chat; silent otherwise.',
    '  Exit 0: passed (or nothing ran). 1: a check failed. 2: it could not run (no tmux, no CLI, not logged in,',
    '  a state folder it cannot write) or could not judge the build (the plan\'s limit or a lost login).',
  ].join('\n'), flags: { '--if-new-build': false, '--json': false } },
  watchdog: { line: L.watchdog },
  guide: { line: L.guide },
  version: { line: L.version },
};

/** Every command's line once, in table order: the body of `angelia --help`. */
export function usageLines(): string[] {
  return [...new Set(Object.values(COMMANDS).map((s) => s.line))];
}

const isHelp = (a: string) => a === '--help' || a === '-h';
/** A word that looks like a flag. A lone `-` is stdin, and `-5` a number, so neither is one. */
const isFlag = (a: string) => a === '-h' || /^--[A-Za-z]/.test(a);

export type ArgCheck = { ok: true } | { help: true; text: string } | { error: string; text: string };

export function checkSpec(
  cmd: string,
  spec: Pick<Spec, 'line' | 'usage' | 'flags' | 'text'>,
  argv: string[],
): ArgCheck {
  const text = spec.usage ?? `usage: angelia ${spec.line.trim().replace(/\s{2,}.*$/, '')}`;
  if (spec.text) return argv.length && isHelp(argv[0]) ? { help: true, text } : { ok: true };
  const flags = spec.flags ?? {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (isHelp(a)) return { help: true, text };
    if (a in flags) { if (flags[a]) i++; continue; }
    if (!isFlag(a)) continue;
    return { error: `unknown flag ${a} for angelia ${cmd}`, text };
  }
  return { ok: true };
}

/** Read `argv` (the words after the command) against the command's spec. Unknown commands pass: the caller handles them. */
export function checkArgs(cmd: string, argv: string[]): ArgCheck {
  const spec = COMMANDS[cmd];
  if (!spec) return { ok: true };
  return checkSpec(cmd, spec, argv);
}
