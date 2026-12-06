/**
 * Stop-hook language check: no model call, only letter counts. After long tool-call chains with
 * English input, a model can answer a Hebrew message in English. When that happens, this check
 * asks Claude Code once to write the same answer in Hebrew. The daemon sees the `Stop hook feedback:`
 * row carrying `RETRY_MARK` and drops the first English answer so only the retry reaches the chat.
 */

export const RETRY_MARK = 'Angelia language check';
export const RETRY_REASON = `${RETRY_MARK}: the user wrote in Hebrew and your answer is in English. Send the same answer again, in Hebrew. If the user asked for English, send it again unchanged.`;

/** Hebrew and Latin letters in text, ignoring code blocks, inline code, links, paths, and handles. */
export function letters(text) {
  const s = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\S*[/\\@]\S*/g, ' ');
  return {
    he: (s.match(/[\u0590-\u05FF]/g) ?? []).length,
    lat: (s.match(/[A-Za-z]/g) ?? []).length,
  };
}

const share = ({ he, lat }) => (he + lat ? he / (he + lat) : 0);

/** Angelia's envelope line: `[<platform> group|dm <chat>[ thread <t>] · <sender>]` or `[desk app · …]`.
 *  Matched by its whole shape (the chat id, the ` · ` and the closing `]` at the end of the line), not
 *  by its prefix, so a user line such as `[x dm notes` is not taken for one; a sender name may hold `]`. */
const ENVELOPE = /^\s*\[(?:[a-z0-9_-]+ (?:group|dm) \S+(?: thread \S+)? · |desk app · ).*\]\s*$/;

/** The user's own words: what follows the last envelope line (a preface, a brief of the earlier
 *  conversation or lines other chats sent come before it, often in English), without Angelia
 *  metadata lines and pasted-content wrapper tags. */
export function userWords(text) {
  let lines = String(text ?? '').split('\n');
  let at = -1;
  lines.forEach((l, i) => { if (ENVELOPE.test(l)) at = i; });
  if (at >= 0) lines = lines.slice(at + 1);
  return lines.join('\n')
    .replace(/<\/?pasted_content\b[^>]*>/g, '')
    .split('\n')
    .filter((l) => !/^\s*\[[^\]\n]*\]\s*$/.test(l))
    .join('\n');
}

/** True when the user wrote Hebrew and the answer came out in English. */
export function wrongLanguage(user, answer, config = {}) {
  const minUser = typeof config.min_user_letters === 'number' && config.min_user_letters >= 1
    ? config.min_user_letters
    : 5;
  const minAnswer = typeof config.min_answer_letters === 'number' && config.min_answer_letters >= 1
    ? config.min_answer_letters
    : 40;
  const u = letters(userWords(user));
  if (u.he < minUser || share(u) <= 0.6) return false;
  const a = letters(answer);
  return a.lat >= minAnswer && share(a) < 0.2;
}

/** Synthetic user rows written by Claude Code that nobody typed. */
const NOT_TYPED = /^\s*(?:Another Claude session sent a message:\s*)?<(task-notification|teammate-message|agent-message|cross-session-message|local-command|command-name|command-message|system-reminder)\b/;

/** Extract the last human-typed user message from a Claude Code JSONL transcript. */
export function lastUserText(raw) {
  let last = '';
  for (const line of String(raw ?? '').split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.type !== 'user' || row.isMeta) continue;
    const c = row.message?.content;
    const text = typeof c === 'string'
      ? c
      : Array.isArray(c)
        ? c.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n')
        : '';
    if (text.trim() && !NOT_TYPED.test(text)) last = text;
  }
  return last;
}

/** Stop-hook check entrypoint invoked by `scripts/tui-stop-hook.mjs`. */
export function check({ text, rawTranscript, config } = {}) {
  if (!text || !rawTranscript) return { block: false };
  const user = lastUserText(rawTranscript);
  if (!wrongLanguage(user, text, config)) return { block: false };
  const reason = typeof config?.reason === 'string' && config.reason.trim()
    ? (config.reason.includes(RETRY_MARK) ? config.reason : `${RETRY_MARK}: ${config.reason}`)
    : RETRY_REASON;
  return { block: true, reason };
}
