export { shortId } from '../lines.js';

export const FAILURE_LINE = 'Something broke on my side. Try again, or /new.';

/** The failure line with the reason the daemon logged, so the chat can tell a lost login from a
 *  dead pane without a terminal. The home folder is written as `~`: the reason often names the
 *  profile's cwd, and a group has members who are not the owner. For the same members, a group
 *  never sees the last line of the agent's error output ("exit: …"), which can quote anything. */
export function failureLine(reason?: string, home?: string, group = false): string {
  let r = (reason ?? '').trim().replace(/\s+/g, ' ');
  if (group && r.startsWith('exit:')) r = 'exit';
  if (!r || r === 'exception') return FAILURE_LINE;
  const said = r === 'exit' ? 'the agent exited without answering' : r;
  const tidy = home ? said.split(home).join('~') : said;
  return `Something broke on my side (${tidy.slice(0, 300)}). Try again, or /new.`;
}
/** tmux mode: the message was not typed into a session that is alive (busy with work of its own, or a
 *  dialog open). The session and its background work go on; the chat sends the message again. `reason`:
 *  the turn's, `not delivered: <why>` (brain/tui.ts, NOT_TYPED). */
export function notDeliveredLine(reason?: string): string {
  const why = (reason ?? '').replace(/^not delivered:\s*/, '').trim();
  return `Your message did not reach the agent${why ? `: ${why}` : ''}. Nothing was stopped, and its background work goes on. Send the message again in a few minutes. /stop ends the session, and its background work with it.`;
}
/** tmux mode: the turn's reader gave up on a tmux server that did not answer (brain/tui.ts,
 *  TMUX_STALLS calls in a row timed out). The reason the turn ends with, and the chat's line for it. */
export const TMUX_STALLED = 'tmux did not answer';
/** tmux mode: the messages typed into the last turn that it did not take never ran (no row gave them to
 *  the model; brain/tui.ts, followAbsorbed). The orchestrator types them again as turns of their own. */
export const NOT_RUN = 'typed into the last turn, never run';
export const TMUX_STALLED_LINE = 'tmux on this Mac did not answer for over a minute, so Angelia stopped watching this turn. The agent got your message and the session goes on: its answer reaches the chat when it comes. /stop ends it.';
/** tmux mode: the session was handed to another reader (a handoff) while this message waited for the
 *  prompt, so it was never typed. No ids in it. */
export const RELEASED_LINE = 'Your message did not reach the agent: the session changed while the message waited. Send the message again.';
/** A turn that still found the CLI logged out after its retries (orchestrator, defaults.api_retry_minutes). */
export const LOGIN_LOST_LINE = 'Claude Code on this Mac lost its login. Open Terminal, run claude, type /login, then send your message again.';
/** An adopted turn ended empty, but its model wrote after the restart cut it (tmux, HELD_LOST_REASON). */
export const RESTART_LOST_LINE = 'An answer from before the restart may not have reached you. If it did not, send your message again.';
/** A live turn the chat's message joined was held: other work of the agent ran in it (HELD_JOINED_REASON). */
export const JOINED_OTHER_LINE = 'Your message joined other work of the agent, so its answer is not shown here. Send it again.';
export const NO_ANSWER_LINE = 'The agent ended its turn without an answer. Send your message again, or /new for a fresh session.';
/** tmux mode: the agent's answers to turns it started by itself (the end of a background task), past
 *  the hourly cap for one chat. Said at most once an hour; the answers past the cap are held and sent
 *  later (heldLine). Held in memory only: a daemon restart loses them, and /new drops them. */
export function selfCapLine(max: number): string {
  return `The agent keeps reporting by itself, as its background work ends: ${max} such messages reached this chat in the last hour, so more are held back. They come later, as one message. They are kept until Angelia restarts, or until /new.`;
}
/** tmux mode (ADR 0018): a turn the agent started by itself (the end of background work a turn of the
 *  chat started) ended with an answer, and the agent did not post it here with `angelia send`. The
 *  answer itself is never sent: this line carries none of its words. */
/** A line of Angelia's for a session that is not in the Claude app (a customer profile's): only the pane is named. */
export const withoutApp = (line: string): string =>
  line.replace(/the Claude app,? or (?:in )?(its|the) pane/g, '$1 pane').replace(/ \(the Claude app\)/g, '').replace(/the Claude app/g, 'its pane');
export const WOKEN_LINE = 'Background work ended; the agent\'s answer is in the session (the Claude app), not posted here.';
/** The one message that carries the answers held back by that cap: a first line, then each one. */
export function heldLine(answers: string[], dropped: number): string {
  const lost = dropped ? ` ${dropped} older one${dropped === 1 ? ' was' : 's were'} dropped to keep within the limit.` : '';
  return [`Held back by the hourly limit, sent now (${answers.length}).${lost}`, ...answers].join('\n\n———\n\n');
}
export const UNMATCHED_LINE = '[Angelia] This chat is not routed to a profile.';
/** What the agent hears when a `permission_prompts: deny` profile refuses a request without asking.
 *  A chat "no", the app and a timeout keep the CLI's plain "Denied from chat", and a plugin's no has
 *  words of its own (pluginDenyMessage): after those the owner may well say "run it again", and a tool result that says "do not retry" would stand in the way. */
export const AUTO_DENY_MESSAGE = 'Not permitted. Do not retry it; tell the user it is not permitted.';

// Ids are not all hex: Grok Build's are `call-…`, and the chat is shown their first eight characters.
// A digit or a dash marks an id, so "yes please" stays a message. A comma, full stop or exclamation
// mark may follow the id ("yes d640cc6a."). Hebrew כן / לא answer as yes / no.
export const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no|כן|לא)\s+((?=[0-9a-z_-]*[0-9-])[0-9a-z_-]{5,40})[.,!]*\s*$/i;
/** An answer with no id: the word alone, a full stop or exclamation mark after it at most. */
export const BARE_ANSWER_RE = /^\s*(y|yes|n|no|כן|לא)[.!]*\s*$/i;

export function parsePermissionReply(text: string): { id: string; allow: boolean } | null {
  // A group passes on only messages that @mention the bot, so the answer often carries one
  // ("yes d640cc6a @972…"); WhatsApp and Telegram both keep it in the text. Only a mention that starts
  // a word goes: "no 12345@s.whatsapp.net" is not an answer to request 12345.
  const m = PERMISSION_REPLY_RE.exec(text.replace(/(^|\s)@\S+/g, ' '));
  if (!m) return null;
  return { id: m[2], allow: /^(y|כן)/i.test(m[1]) };
}

/** "no <id> <reason>" (or "לא <id> <reason>"): a refusal with words for the agent. `id` is absent for a bare "no, <reason>",
 *  which answers only as a reply to a request's own message (orchestrator.ts). */
const DENY_WITH_ID_RE = /^\s*(?:n|no|לא)\s+((?=[0-9a-z_-]*[0-9-])[0-9a-z_-]{5,40})[.,:;!-]*\s+(\S[\s\S]*)$/i;
// A comma or a colon after the bare word: "no, run the tests first". "No problem, go ahead" is no refusal.
const DENY_BARE_RE = /^\s*(?:no|לא)\s*[,:]\s*(\S[\s\S]*)$/i;
export const REASON_MAX = 400;
export function parseDenyReason(text: string): { id?: string; reason: string } | null {
  const t = text.replace(/(^|\s)@\S+/g, ' ');
  if (PERMISSION_REPLY_RE.test(t)) return null;
  const m = DENY_WITH_ID_RE.exec(t);
  if (m) return { id: m[1], reason: m[2].trim().slice(0, REASON_MAX) };
  const b = DENY_BARE_RE.exec(t);
  return b ? { reason: b[1].trim().slice(0, REASON_MAX) } : null;
}
/** What the agent hears with a refusal the owner gave a reason for. */
export function denyMessage(reason: string): string {
  return `Denied by the owner, who said: "${reason.replace(/\s+/g, ' ').trim()}"`;
}

/** What the agent hears when the owner's no came through a plugin (DaemonRuntime.answerPermission). `plugin`: its id, from the
 *  registry. Never the words of a timeout's no, "Denied from chat": a grant looks for those (LastCall, tui-permissions.ts). */
export function pluginDenyMessage(plugin: string): string {
  return `Denied by the owner through the plugin ${plugin}, not in the chat`;
}

/**
 * yes / no / y / n / כן / לא and nothing else: true to allow, false to deny, null for any other text.
 * Only the bot's own mention may stand beside the word (`botMentions`: the tokens the adapter read as
 * naming the bot, Inbound.botMentions). An answer with an id names its request, so any mention may ride
 * with it; a bare word names nothing, and "@someone yes" is said to someone. Whether the word answers
 * anything is the orchestrator's to say (bareAnswer).
 */
export function parseBareAnswer(text: string, botMentions: string[] = []): boolean | null {
  const own = new Set(botMentions.map((t) => t.toLowerCase()));
  const rest = text.split(/\s+/).filter((w) => !own.has(w.toLowerCase().replace(/[.,!]+$/, ''))).join(' ');
  const m = BARE_ANSWER_RE.exec(rest);
  if (!m) return null;
  return /^(y|כן)/i.test(m[1]);
}

/**
 * A CLI that ran out of its usage allowance answers with one short line ("You've reached your Fable
 * limit…"). Kept short on purpose: a long agent reply that merely talks about limits is not one.
 */
const LIMIT = /(reached|hit|exceeded) (your|the) [\w .-]{0,40}limit|usage limit|out of (usage|credits)|quota (exceeded|exhausted)|rate[ _-]?limit(ed)?\b|model_requires_usage_credits/i;

/** The API's own per-minute 429, which a wait answers (brain/api-error.ts retries it), unless its words
 *  say the plan's allowance is gone. */
const API_429 = /\bAPI Error:?\s*\(?\s*429\b|"status"\s*:\s*429\b|\brate_limit_error\b/i;
const SPENT = /usage limit|out of (usage|credits)|quota (exceeded|exhausted)|model_requires_usage_credits/i;

export function isLimitText(text: string): boolean {
  if (API_429.test(text) && !SPENT.test(text)) return false;
  // The CLI's limit line is English: letters of another script are the agent's own reply (one that quotes a site's 429).
  if (/(?!\p{Script=Latin})\p{L}/u.test(text)) return false;
  return text.length > 0 && text.length <= 400 && LIMIT.test(text);
}

/** What to add under a limit message: how to keep going on another model now. */
export function limitHint(backend: string): string {
  if (backend === 'claude-code') return 'To keep going now, switch model for this session: send /model opus (or /model sonnet). /model default goes back once the limit resets.';
  if (backend === 'pi') return 'To keep going now, switch model for this session: send /model to see the ones pi is signed in to, then /model provider/model. /model default goes back once the limit resets.';
  return 'To keep going now, switch model for this session: send /model <name>. /model default goes back once the limit resets.';
}
