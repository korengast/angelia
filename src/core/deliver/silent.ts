/** What an agent, or a command job, says when there is nothing to tell the chat. */
export const SILENT = '[SILENT]';

/**
 * Whether an answer posts nothing: its last line that is not blank is exactly `[SILENT]`. An agent
 * often writes why before the mark ("No change since yesterday.", a blank line, `[SILENT]`): that is
 * for nobody either. The mark inside a line, quoted, in a code fence or before other words is only a word.
 */
export function isSilent(text: string | undefined): boolean {
  return text?.trimEnd().split(/\r?\n/).pop()?.trim() === SILENT;
}

/** For the log: how much was written before the mark and not posted. A count, never the words. */
export function silentNote(text: string | undefined): string {
  const n = (text ?? '').trim().slice(0, -SILENT.length).trim().length;
  return n ? ` (${n} chars before it not posted)` : '';
}
