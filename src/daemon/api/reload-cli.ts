import type { ReloadAnswer } from '../../core/table-reload.js';
import { apiSocket, failed, ownerToken, post } from './client.js';

/** `angelia reload`, from a chat's agent or a terminal (POST /reload): the daemon takes what needs no yes, and
 *  shows the rest to an owner in a chat. Exit 1 when the table needs a restart: nothing was taken. */
export async function reloadCall(argv: string[], socket = apiSocket()): Promise<void> {
  if (argv.length) throw new Error('usage: angelia reload');
  const key = process.env.ANGELIA_SESSION_KEY, tok = process.env.ANGELIA_API_TOKEN;
  let r: ReloadAnswer;
  try { r = await post('/reload', key && tok ? { key, token: tok } : { token: ownerToken() }, socket) as ReloadAnswer; } catch (e) { throw failed('not taken', e); }
  console.log(reloadLine(r));
  if (r.status === 'restart') process.exitCode = 1;
}

export function reloadLine(r: ReloadAnswer): string {
  switch (r.status) {
    case 'applied': return `live now, with no restart: ${r.changes} change(s)${r.waiting ? `; ${r.waiting} profile(s), take them only once nothing of theirs runs, this agent's own too if they reach it` : ''}`;
    case 'nothing': return 'nothing to take: the daemon runs on the table as it is';
    case 'asked': return r.where === 'here' ? 'waiting for the owner\'s yes in this chat: a reply to the list, not a bare yes' : 'waiting for the owner\'s yes in their own chat';
    case 'waiting': return 'the same changes already wait for the owner\'s yes';
    case 'restart': return `not taken: these fields need a restart (/restart by the owner): ${r.fields.join(', ')}`;
  }
}
