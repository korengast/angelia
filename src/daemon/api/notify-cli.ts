import type { LedgerRow } from '../../core/notices.js';
import { COMMANDS } from '../../cli/cli-args.js';
import { apiRequest, apiSocket, failed, post, textArg } from './client.js';

/** `angelia notify <whatsapp:target>[,…] [--name <name>]… <text | - | @file>`, from a chat's agent: the
 *  daemon posts a preview and sends after the requester's yes (POST /notify). `--answer <code> <whatsapp:number>`:
 *  to the recipient the person's swipe-reply answers, with no yes. `--list`: the ledger,
 *  for the owner (GET /notify). */
export async function notifyCall(argv: string[], socket = apiSocket()): Promise<void> {
  const usage = COMMANDS.notify.usage!;
  if (argv[0] === '--list' && argv.length === 1) {
    const r = await apiRequest({ method: 'GET', path: '/notify?limit=50', socket });
    const body = r.json as { rows?: LedgerRow[]; error?: string } | null;
    if (r.status >= 400) throw new Error(String(body?.error ?? `http ${r.status}`));
    const rows = body?.rows ?? [];
    console.log(rows.length ? rows.map((x) => [new Date(x.at).toISOString(), x.id, x.profile, x.chat, x.answer,
      x.target ? `${x.target} ${x.status}${x.error ? ` (${x.error})` : ''}` : (x.targets ?? []).join(','), `requester=${x.requester}`, `length=${x.length}`].join(' ')).join('\n') : 'none');
    return;
  }
  const key = process.env.ANGELIA_SESSION_KEY, tok = process.env.ANGELIA_API_TOKEN;
  if (!key || !tok) throw new Error('angelia notify is for a chat\'s agent: it runs in a turn of a person who then answers yes in that chat');
  const answer = argv[0] === '--answer' ? argv[1] ?? '' : undefined;
  const [targets, ...rest] = answer !== undefined ? argv.slice(2) : argv;
  // A flag in the wrong place would be text the recipient gets.
  if (answer === '' || rest[0] === '--answer' || (answer !== undefined && rest[0]?.startsWith('--'))) throw new Error(usage);
  // One --name flag a target: a name is never split, so a comma in it cannot shift the rest.
  let names: string[] | undefined;
  while (answer === undefined && rest[0] === '--name') { if (rest[1] === undefined) throw new Error(usage); (names ??= []).push(rest.splice(0, 2)[1]); }
  if (!targets || targets.startsWith('--') || !rest.length) throw new Error(usage);
  const list = targets.split(',');
  if (names && names.length !== list.length) throw new Error(`not asked: ${names.length} --name for ${list.length} targets; give one for each target, in order, or none`);
  let text: string;
  try { text = textArg(rest); } catch (e) { throw failed('not asked', e); }
  try { await post('/notify', { key, token: tok, targets: list, ...(names ? { names } : {}), text, ...(answer ? { answer } : {}) }, socket); } catch (e) { throw failed('not asked', e); }
  // Not the id: the agent has no use for it, and with it could write the answer itself.
  console.log(answer ? 'on its way: Angelia showed the chat the text and says if it fails, so add nothing about it' : 'waiting for yes');
}
