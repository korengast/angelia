import { apiSocket, failed, post, textArg } from './client.js';

/** `angelia profile new <name> [--purpose <text | - | @file>]`, from a chat's agent: the daemon posts a preview,
 *  and makes the profile and its WhatsApp group after the owner's yes (POST /profile/new). */
export async function profileNewCall(argv: string[], socket = apiSocket()): Promise<void> {
  const at = argv.indexOf('--purpose'), words = at < 0 ? argv : argv.slice(0, at), given = at < 0 ? [] : argv.slice(at + 1);
  if (!words.length || words.some((w) => w.startsWith('--')) || (at >= 0 && !given.length)) throw new Error('usage: angelia profile new <name> [--purpose <text | - | @file>]');
  const key = process.env.ANGELIA_SESSION_KEY, tok = process.env.ANGELIA_API_TOKEN;
  if (!key || !tok) throw new Error('angelia profile new is for a chat\'s agent: it runs in a turn of an owner who then answers yes in that chat. From a terminal: angelia profile add <platform:chat> [name]');
  let purpose: string | undefined;
  try { purpose = given.length ? textArg(given) : undefined; } catch (e) { throw failed('not asked', e); }
  try { await post('/profile/new', { key, token: tok, name: words.join(' '), ...(purpose !== undefined ? { purpose } : {}) }, socket); } catch (e) { throw failed('not asked', e); }
  // Not the id, as for notify: the agent has no use for it.
  console.log('waiting for yes');
}
