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
export const PERMISSION_TIMEOUT_LINE = 'No answer to the permission request in time, so it was denied.';
/** A turn that ended well with nothing new for the chat. Grok Build ends its turn this way after a denial
 *  (measured 2026-10-27), so the chat saw its own "no" and then nothing; Claude Code in print mode, Codex
 *  and pi can all end a turn with an empty final too. One line, so the chat knows the turn is over. */
export const DENIED_LINE = 'Denied; the agent stopped.';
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
export const WOKEN_LINE = 'Background work ended; the agent\'s answer is in the session (the Claude app), not posted here.';
/** The one message that carries the answers held back by that cap: a first line, then each one. */
export function heldLine(answers: string[], dropped: number): string {
  const lost = dropped ? ` ${dropped} older one${dropped === 1 ? ' was' : 's were'} dropped to keep within the limit.` : '';
  return [`Held back by the hourly limit, sent now (${answers.length}).${lost}`, ...answers].join('\n\n———\n\n');
}
export const UNMATCHED_LINE = '[Angelia] This chat is not routed to a profile.';
export const NOT_OWNER_LINE = 'Only an owner of this chat can do that.';
/** A chat answer to a request no hook waits for any more (it stepped aside when the chat stopped
 *  being read): Claude asks in its own dialog instead. */
export const LATE_ANSWER_LINE = 'Too late: that request is no longer waiting for the chat. If Claude still asks, answer it in the Claude app or in its pane.';
/** What the agent hears when a `permission_prompts: deny` profile refuses a request without asking.
 *  A chat "no", the app and a timeout keep the CLI's plain "Denied from chat": after those the owner
 *  may well say "run it again", and a tool result that says "do not retry" would stand in the way. */
export const AUTO_DENY_MESSAGE = 'Not permitted. Do not retry it; tell the user it is not permitted.';
/** permission_prompts: deny, past the cap in one turn: the agent kept asking, so the turn was stopped. */
export function autoDenyCapLine(max: number): string {
  return `The agent asked for ${max} things this profile does not permit, so Angelia stopped it.`;
}
/** The first request a chat is asked on a day the profile's levels have used their approvals
 *  (max_auto_approvals_per_day): why it is asked though a rule would pass it. */
export function dailyCapLine(max: number, profile: string): string {
  return `Profile ${profile} has had ${max} requests approved by its rules today, its daily limit, so the rest of today's are asked here. /log shows them.`;
}
/** permission_prompts: deny, but no hook waited for the refusal (tmux mode): Claude asks in its own dialog. */
export const AUTO_DENY_FAILED_LINE = 'Claude asked for a permission this profile refuses, but the refusal could not reach it. Answer it in the Claude app or in its pane.';

/** The request as the chat sees it. A bare "yes" or "no" answers it where that cannot land on another
 *  request (orchestrator.ts, bareAnswer); "yes <id>" names it outright and works in every case. */
export function permissionLine(id: string, tool: string, preview: string): string {
  return `🔐 ${tool}: ${preview}\nReply "yes" or "no". (request ${shortId(id)})`;
}

/** Above a request of a turn the agent started by itself between the chat's turns, tied to the chat's
 *  work (the end of its background task, its teammate's message): nobody in the chat asked for this turn. */
export const SELF_ASK_LINE = 'The agent woke up by itself (a background task ended, or a message came) and asks:';
/** Above a request between the chat's turns of a turn nothing ties to the chat's work (a scheduled
 *  prompt, another session's message, one the owner may have typed in the Claude app): asked, whatever
 *  the levels say. */
export const SELF_ASK_UNTIED_LINE = 'A turn Angelia did not type in this session asks (the agent woke by itself, or someone typed in the Claude app):';

/** A request's id as the chat is shown it. */
export function shortId(id: string): string { return id.slice(0, 8); }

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
/** Above a request that was open when Angelia restarted, offered again by the session: a reply to its
 *  first message still answers it. */
export const STILL_WAITING_LINE = 'Angelia restarted while this request waited. It still waits; a reply to its first message works too:';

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

/** A press on a request's button (Telegram) when the request is over: answered, timed out, or from before a restart. */
export const BUTTON_GONE_LINE = 'That request is no longer waiting.';
/** A bare answer, or a press, on a request posted a moment ago: it may have been meant for something
 *  else, with the request appearing under it. Also a bare answer whose platform gave it no time. */
export const READ_FIRST_LINE = 'That request only just arrived, so your answer was not taken for it. Read the request, then answer again.';

type Asked = { id: string; tool: string; preview: string };
const start = (preview: string, max = 60) => { const what = preview.replace(/\s+/g, ' ').trim(); return what.length > max ? `${what.slice(0, max)}…` : what; };

/** A bare answer with several requests open: which they are, and the two ways to say which one. */
export function whichOneLine(open: Asked[]): string {
  return `Which one? ${open.length} requests are waiting:\n${open.map((r) => `${shortId(r.id)} ${r.tool}: ${start(r.preview)}`).join('\n')}\nAnswer "yes <id>" or "no <id>", or reply to the request's own message.`;
}

/** What a bare answer was taken for, said back to the chat: the word named no request, so the chat is
 *  told which one it landed on. */
export function answeredLine(allow: boolean, ask: Asked): string {
  return `${pressedText(allow, ask)} (request ${shortId(ask.id)})`;
}

/** The same for a press on a button, in the press's own answer (Bot API: at most 200 characters). */
export function pressedText(allow: boolean, ask: Pick<Asked, 'tool' | 'preview'>): string {
  return `${allow ? 'Allowed' : 'Denied'}: ${ask.tool}: ${start(ask.preview)}`;
}

/**
 * A bare answer in a chat where a request ended a moment ago with no answer from the chat (it timed
 * out, was answered in the app or the pane, its turn ended): the word may have been typed for that one
 * and sent late, which no clock here can tell (a phone that was offline sends it when it is back, and
 * the platform stamps it then). So for a while a bare word answers nothing and is never passed to the
 * agent. `open`: a request waits now, and this is how to answer it; `buttons`: its line has them.
 */
export function afterCloseLine(open: boolean, buttons: boolean): string {
  if (!open) return 'Too late: that request is no longer waiting, and your word was not passed to the agent. If it was meant for the agent, say it in more words.';
  return `A request in this chat ended a moment ago, so "yes" or "no" alone is not taken for a few minutes. Reply to the open request's own message${buttons ? ', press its button,' : ''} or answer with its id ("yes <id>").`;
}

/** A bare answer to a request that was in the chat, or came into it, around the time another one ended
 *  with no answer from the chat: a word typed for that other one may arrive at any time while this
 *  one waits, so this one takes no bare word at all. How to answer it instead. */
export function followsCloseLine(buttons: boolean): string {
  return `Another request in this chat ended without an answer around the time this one was asked, so "yes" or "no" alone is not taken for it. Reply to the request's own message${buttons ? ', press its button,' : ''} or answer with its id ("yes <id>").`;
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
