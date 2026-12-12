import { apiSocket, daemonDown, DOWN_WAIT_MS, ownerToken, post, socketAnswers, textArg, token as apiToken, waitForDaemon } from '../daemon/api/client.js';
import { SCHEDULE_USAGE } from '../cli/cli-args.js';

const USAGE = SCHEDULE_USAGE;

export type AddRequest = { at?: string; cron?: string; tools: string[]; prompt: string };

/** `add`'s words: flags first; the first word that is not a flag, or everything after `--`, is the
 *  prompt, verbatim (read with textArg: `-` is stdin, `@file` a file). */
export function parseAdd(argv: string[]): AddRequest {
  const flags: Record<string, string> = {};
  let n = 0;
  for (; n < argv.length; n++) {
    const a = argv[n];
    if (a === '--') { n++; break; }
    if (!['--at', '--cron', '--tools'].includes(a)) {
      if (/^--[A-Za-z]/.test(a)) throw new Error(`unknown flag ${a}\n${USAGE}`);
      break;
    }
    if (n + 1 >= argv.length) throw new Error(`${a} needs a value\n${USAGE}`);
    flags[a.slice(2)] = argv[++n];
  }
  if (flags.tools === undefined) throw new Error(`--tools is required (empty for none)\n${USAGE}`);
  const rest = argv.slice(n);
  if (!rest.length) throw new Error(`a prompt is required\n${USAGE}`);
  return {
    ...(flags.at !== undefined ? { at: flags.at } : {}), ...(flags.cron !== undefined ? { cron: flags.cron } : {}),
    tools: flags.tools.split(',').map((x) => x.trim()).filter(Boolean), prompt: textArg(rest),
  };
}

type Opts = { socket?: string; token?: () => string; waitMs?: number; print?: (line: string) => void };

/** `angelia schedule …`. An agent's own token works for its own chat (ANGELIA_SESSION_KEY); the owner's
 *  lists and cancels in every chat. Only the daemon writes the task file: each command is one API call. */
export async function scheduleCommand(argv: string[], o: Opts = {}): Promise<void> {
  const [sub, ...rest] = argv;
  const socket = o.socket ?? apiSocket(), print = o.print ?? console.log;
  // The chat an agent runs in; none from a terminal, with the owner's token.
  const key = process.env.ANGELIA_API_TOKEN ? process.env.ANGELIA_SESSION_KEY : undefined;
  const call = (path: string, body: Record<string, unknown>, tok = o.token ?? apiToken) => post(path, { token: tok(), ...(key ? { key } : {}), ...body }, socket);
  switch (sub) {
    case 'add': {
      const r = await call('/schedule/add', parseAdd(rest));
      return print(r.state === 'active' ? `task ${r.id} set for ${r.when}` : `task ${r.id} waits for an owner's /task yes ${r.id} (${r.when})`);
    }
    case 'list': {
      if (rest.some((a) => a !== '--done')) throw new Error(USAGE);
      const r = await call('/schedule/list', { done: rest.includes('--done') });
      const tasks = r.tasks as Record<string, unknown>[];
      if (!tasks.length) return print(rest.length ? 'no finished tasks' : 'no pending tasks');
      for (const t of tasks) {
        print(rest.length
          ? `${t.id}  ${t.at}  ${t.key}  ${t.result}`
          : `${t.id}  ${t.at ? `${t.at}` : `cron ${t.cron}`} (${t.tz})  ${t.state}  ${t.key}  ${String(t.prompt).split('\n')[0].slice(0, 80)}`);
      }
      return;
    }
    case 'cancel': {
      if (rest.length !== 1) throw new Error(USAGE);
      await call('/schedule/cancel', { id: rest[0] });
      return print(`task ${rest[0]} cancelled`);
    }
    case 'run': {
      if (rest.length !== 1) throw new Error(USAGE);
      // A timer fires during a restart: wait for the daemon, which runs the task.
      // A daemon that is stopping refuses the run (503) the same way: the next one runs it.
      let line: string | undefined, down: unknown = new Error(`the daemon is not running (no answer on ${socket})`);
      const ran = await waitForDaemon(o.waitMs ?? DOWN_WAIT_MS, 1000, async () => {
        if (!(await socketAnswers(socket))) return false;
        try { line = String((await post('/schedule/run', { token: (o.token ?? ownerToken)(), id: rest[0] }, socket)).line); return true; } catch (e) {
          if (!daemonDown(e)) throw e;
          down = e; return false;
        }
      });
      if (!ran) throw down;
      return print(line!);
    }
    default: throw new Error(USAGE);
  }
}
