import type { LedgerRow } from '../../core/notices.js';
import { apiRequest, apiSocket, failed, post, textArg } from './client.js';

/** `angelia notify <whatsapp:target>[,…] [--name <name>[,…]] <text | - | @file>`, from a chat's agent: the
 *  daemon posts a preview and sends after the requester's yes (POST /notify). `--list`: the ledger,
 *  for the owner (GET /notify). */
export async function notifyCall(argv: string[], socket = apiSocket()): Promise<void> {
  const usage = 'usage: angelia notify <whatsapp:target>[,<whatsapp:target>...] [--name <name>[,<name>...]] <text | - | @file>\n       angelia notify --list';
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
  const [targets, ...rest] = argv;
  let names: string[] | undefined;
  if (rest[0] === '--name') { if (!rest[1]) throw new Error(usage); names = rest.splice(0, 2)[1].split(','); }
  if (!targets || targets.startsWith('--') || !rest.length) throw new Error(usage);
  let text: string;
  try { text = textArg(rest); } catch (e) { throw failed('not asked', e); }
  let r: Record<string, unknown>;
  try { r = await post('/notify', { key, token: tok, targets: targets.split(','), ...(names ? { names } : {}), text }, socket); } catch (e) { throw failed('not asked', e); }
  console.log(`waiting for yes id=${String(r.id)}`);
}
