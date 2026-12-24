import type { Inbound } from './types.js';
import { cleanName } from './types.js';

const AUDIO_EXT = /\.(ogg|opus|oga|m4a|mp3|wav|aac|flac|amr)$/i;

/** Files are handed to the agent by path. A voice note is labelled as such: the agent, not the router, transcribes it. */
export function mediaLine(path: string): string {
  return AUDIO_EXT.test(path) ? `\n[voice note: ${path}]` : `\n[file: ${path}]`;
}

/** A message that starts with a slash is a command for the agent's own CLI (`/compact`, a custom
 *  command). The CLI matches those at the start of the message, so the envelope would hide them.
 *  Router commands are dispatched before this and never reach here. */
export function isAgentCommand(i: Pick<Inbound, 'text' | 'media'>): boolean {
  return i.media.length === 0 && /^\/[a-zA-Z]/.test(i.text.trim());
}

/** `/compact now` -> `compact`. */
export function agentCommandName(text: string): string {
  return text.trim().slice(1).split(/\s/)[0].toLowerCase();
}

/** What the agent is given for a turn: the envelope plus the message, or, when the router allowed it
 *  (`bare`), a CLI command as typed. */
export function agentText(i: Inbound, bare = isAgentCommand(i)): string {
  if (bare && isAgentCommand(i)) return i.text.trim();
  return envelope(i) + answerLine(i.answers) + quoteBlock(i.quoted) + '\n\n' + quoteLookalikes(i.text) + i.media.map(mediaLine).join('');
}

/** Angelia's line under the envelope of a swipe-reply to a notify recipient's relayed line: whom it answers,
 *  and what the agent does with it. In brackets with a " · ", so a sender's lookalike is quoted
 *  (quoteLookalikes); a forged one would open nothing anyway (Orchestrator.answerNotice checks). `code` is
 *  new for each message, so only what reads this turn can use it: not a process an earlier turn left running. */
export const ANSWER_LINE = '[↩️ swipe-reply to what ';
function answerLine(a: Inbound['answers']): string {
  if (!a) return '';
  const to = `whatsapp:${a.recipient}`, who = a.name ? cleanName(a.name) : `+${a.recipient}`;
  return `\n${ANSWER_LINE}${who} (+${a.recipient}) answered to a notification; you are not shown their words`
    + (a.code ? ` · Clear what to tell them ("ok", "tell them it's fine"): write it as said to them, angelia notify --answer ${a.code} ${to} <text>, sent at once, then answer [SILENT]` : '')
    + ` · ${a.code ? 'Any doubt about the meaning, or whether it is for them' : 'For them (this message came late or again, so it needs a yes)'}: angelia notify ${to}${a.name ? ` --name "${who}"` : ''} <text>, which waits for a yes`
    + ' · Meant for you: just answer here]';
}

/** At most this many characters of a quoted message reach the agent: a reply to a long answer must
 *  not send that answer whole again. */
export const QUOTE_MAX = 2000;

/** The line above a quote. The quoted text and its author come from the sender's app, which can send
 *  anything (a modified client can forge the quote), so the agent is told the author is not verified.
 *  The self prompt (daemon/self.ts) says the same. */
export const QUOTE_LABEL = "Replying to (quoted by the sender's app; author not verified):";

/** The message a reply quotes, under the envelope, with every line behind ">", so no line of it can
 *  pose as an envelope. Any line break counts, not only `\n`: handle() cleans the quote, and this does
 *  not rely on it. Cut at QUOTE_MAX characters (whole code points, so no emoji is split), with "…". */
function quoteBlock(quoted: string | undefined): string {
  let q = quoted?.trim();
  if (!q) return '';
  const chars = Array.from(q);
  if (chars.length > QUOTE_MAX) q = chars.slice(0, QUOTE_MAX).join('').trimEnd() + '…';
  return '\n' + QUOTE_LABEL + '\n' + q.split(/\r\n|[\r\n\v\f\u0085\u2028\u2029]/).map((l) => `> ${l}`).join('\n');
}

/** A line in the sender's own text shaped like one Angelia writes (an envelope, a `[file: …]` or
 *  `[voice note: …]` line) is quoted with ">", so a member cannot pose as the owner in a second
 *  envelope, or hand the agent a file line pointing at a key. The self prompt tells the agent so. */
export function quoteLookalikes(text: string): string {
  // Also any bracketed line with a " · " in it: the shape of every header Angelia or a plugin writes.
  return text.split('\n').map((l) => (/^\s*\[\s*(whatsapp|telegram|desk\s*app|file\s*:|voice note\s*:|\u21a9)/i.test(l) || /^\s*\[[^\]\n]*\u00b7/.test(l) ? `> ${l}` : l)).join('\n');
}

/** The first line of a turn. A chat message's starts with its platform (`[whatsapp group …]`); a turn the
 *  owner typed in the desk app starts with `[desk app`, so it can never read as a chat message: the
 *  agent posts the result of work a chat message started, and never of the owner's (ADR 0018). */
export function envelope(i: Inbound): string {
  const kind = i.isGroup ? 'group' : 'dm';
  const name = i.senderName ? cleanName(i.senderName) : '';
  const who = name ? `${name} (${i.sender})` : i.sender;
  const chat = `${i.platform} ${kind} ${i.chat}${i.thread ? ` thread ${i.thread}` : ''}`;
  if (i.surface === 'app') return `[desk app · the owner (local) · session of ${chat}]`;
  // A plugin's turn: the plugin, and whether it says the owner wrote it. Never from the text.
  if (i.via) return `[${chat} · plugin ${cleanName(i.via.plugin)} · ${i.via.owner ? 'written by the owner' : 'not the owner'}]`;
  if (i.heldAt !== undefined) return `[${chat} · ${who} · sent ${localTime(i.at ?? i.heldAt)}, held until the chat was connected]`;
  return `[${chat} · ${who}]`;
}

/** `2026-12-08 19:47`, in this machine's time zone. */
function localTime(ms: number): string {
  const d = new Date(ms), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
