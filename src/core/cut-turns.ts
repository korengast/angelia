import { lstatSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readPlainText } from './paths.js';
import { writeKept } from './session/kept-file.js';
import { sessionKey, type Inbound } from './types.js';

/**
 * The chats whose turn was running when the daemon stopped. An orderly shutdown (SIGTERM, /restart,
 * WhatsApp dead) stops the adapters before the orchestrator (daemon.ts), so nothing can be said to those
 * chats then: the keys are written here first, and the daemon that starts next says one line in each.
 * Only an orderly shutdown writes the file: a crash, a SIGKILL or the exit timer firing before this ran
 * leaves the old silence. The messages are not replayed. WhatsApp delivers what was sent while the link
 * was down when it opens again (offline notifications, which the adapter takes as any message, with
 * repeats dropped by id); Telegram holds the updates nobody fetched for the next getUpdates. The message
 * whose turn was cut had been fetched and confirmed before the stop, as were the ones waiting behind it,
 * so only their senders can send them again.
 */
export const CUT_TURNS = 'cut-turns.json';
export const CUT_LINE = 'Angelia restarted while working on your message. Send it again.';
/** Older than this, the file is from a daemon nobody started again for a day; the chat has moved on. A
 *  reboot or a long update still gets the line, and a day is Telegram's own window for held updates. */
const CUT_TTL_MS = 24 * 3600_000;

export function writeCutTurns(stateDir: string, keys: string[]): void {
  if (!keys.length) return;
  writeFileSync(join(stateDir, CUT_TURNS), JSON.stringify({ keys, at: new Date().toISOString() }));
}

/** The keys the last shutdown wrote, and the file is gone; none when there is no file or it is stale. */
export function takeCutTurns(stateDir: string, now = Date.now()): string[] {
  const path = join(stateDir, CUT_TURNS);
  let note: { keys?: unknown; at?: string };
  try { note = JSON.parse(readFileSync(path, 'utf8')); } catch { return []; }
  try { unlinkSync(path); } catch {}
  if (!Array.isArray(note.keys) || !note.at || now - Date.parse(note.at) > CUT_TTL_MS) return [];
  return note.keys.filter((k): k is string => typeof k === 'string');
}

/**
 * The turns the last shutdown left running in a tmux pane, which runs on through a restart: the next
 * daemon reads each again for its chat (Orchestrator.restoreTurns), so the agent's answer and its
 * permission requests reach the chat as if nothing had happened. Their chats are not in CUT_TURNS.
 * `inbound`: the message the turn answers, so the answer goes where it came from. Mode 600: it holds the
 * message's words. Older than CUT_TTL_MS it is dropped, as the cut list is.
 */
export const ADOPT_TURNS = 'adopt-turns.json';
/** A message that waited behind the adopted turn: it runs after it, as it would have. */
export interface AdoptWaiting { inbound: Inbound; bare: boolean }
/** `joined`: the chat messages typed into the turn, with the id of each one's `turn` event; `absorbed`:
 *  the brain's own record of them (TuiBrain.midturnState). The next daemon types nothing more into an
 *  adopted turn (its reader is a follow, which takes no messages): what the chat sends meanwhile runs as
 *  turns of their own, after it. `typedKey`: the key of what the turn typed (TuiBrain.turnKey), so its
 *  permission requests are still held to it. `typedKeys`: every key, for a turn Claude Code ran for
 *  several messages, and the key of a slash command's row (TuiBrain.turnKeys). `typedForm`: the message
 *  typed, in promptForm (TuiBrain.turnForm), for the net of keptOnMiss. */
/** `work`: the chat's own background tasks and teammates (TuiBrain.ownWork), so a task's end that joins
 *  the adopted turn is still proven the chat's (ADR 0018). `recoveries`: the stops this turn was carried through close together (RECOVERY_WINDOW_MS), this
 *  one included (MAX_RECOVERIES); `cutAt`: when this stop cut it. `waitingOnly`: no turn to adopt, only
 *  the messages that waited behind one that is not followed (the recovery cap): they run. */
export interface AdoptTurn { key: string; session: string; since: number; inbound: Inbound; waiting?: AdoptWaiting[]; joined?: { i: Inbound; turn: string }[]; absorbed?: unknown[]; typedKey?: string; typedKeys?: string[]; typedForm?: string; recoveries?: number; cutAt?: number; deliveredAt?: number; sent?: boolean; waitingOnly?: boolean; work?: { ids: string[]; teammates: { name: string; id: string; team?: string }[] } }

/** The restarts one turn is taken back after. A turn cut by one more is ended, and its chat told
 *  (RECOVERY_CAP_LINE): a turn that restarts the daemon again and again may be the cause. */
export const MAX_RECOVERIES = 3;
/** A stop further than this from the one before starts the count again: restarts an hour apart (an
 *  update, a /restart) are not a loop. */
export const RECOVERY_WINDOW_MS = 30 * 60_000;
/** `typed`: the messages typed into that work: named, as they may go unanswered with it. */
export function recoveryCapLine(n: number, typed: string[] = []): string {
  const cut = (t: string) => { const c = Array.from(t.replace(/\s+/g, ' ').trim()); return c.length > 40 ? `${c.slice(0, 39).join('')}…` : c.join(''); };
  const named = typed.length ? ` The same goes for ${typed.length === 1 ? 'the message' : `${typed.length} messages`} you sent into that work: ${typed.slice(0, 3).map((t) => `"${cut(t)}"`).join(', ')}${typed.length > 3 ? ` and ${typed.length - 3} more` : ''}.` : '';
  return `Angelia restarted ${n} times in a short time while working on one message, so it stopped following that work: the work itself may be what keeps restarting it. Its answer may still come later, or not at all.${named} Send again what you still need, or /new for a fresh session.`;
}

/** The most a turns-to-adopt file may hold: the messages of a few chats, never more. A larger one is
 *  not the daemon's: it is not read. */
const ADOPT_MAX_BYTES = 8 * 1024 * 1024;
/** A key as promptKey makes it: what the next daemon holds an adopted turn's answer to. */
const isKey = (k: unknown): k is string => typeof k === 'string' && /^[0-9a-f]{32}$/.test(k);
/** The longest typed message kept (TuiBrain.turnForm). */
const FORM_MAX = 64 * 1024;

/** Whatever is at `path` that is not a plain file (a folder, a link, a pipe) goes, so the next write
 *  can rename into place: never followed, a link itself is removed, not what it points at. */
function clearOdd(path: string): void {
  let st;
  try { st = lstatSync(path); } catch { return; }
  if (st.isFile()) return;
  try { if (st.isDirectory()) rmSync(path, { recursive: true, force: true }); else unlinkSync(path); } catch { /* left: the read refuses it again */ }
}

/** The most ids and teammates of the chat's own work carried (TuiBrain keeps 500 of each). */
const WORK_MAX = 500;
function workOf(v: unknown): AdoptTurn['work'] {
  if (!v || typeof v !== 'object') return undefined;
  const w = v as { ids?: unknown; teammates?: unknown };
  const ids = Array.isArray(w.ids) ? w.ids.filter((x): x is string => typeof x === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(x)).slice(-WORK_MAX) : [];
  // A teammate goes with the id of its spawn (the Agent call): the next daemon takes it back only for
  // that very spawn, never for a name alone.
  const teammates = Array.isArray(w.teammates) ? w.teammates.filter((t): t is { name: string; id: string; team?: string } => !!t && typeof t === 'object' && typeof (t as { name?: unknown }).name === 'string'
    && /^[A-Za-z0-9_.-]{1,64}$/.test((t as { name: string }).name) && typeof (t as { id?: unknown }).id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test((t as { id: string }).id)
    && ((t as { team?: unknown }).team === undefined || (typeof (t as { team?: unknown }).team === 'string' && (t as { team: string }).team.length <= 128)))
    .map((t) => ({ name: t.name, id: t.id, ...(t.team !== undefined ? { team: t.team } : {}) })).slice(-WORK_MAX) : [];
  return ids.length || teammates.length ? { ids, teammates } : undefined;
}

export function writeAdoptTurns(stateDir: string, turns: AdoptTurn[]): void {
  const path = join(stateDir, ADOPT_TURNS);
  clearOdd(path);
  if (!turns.length) { try { unlinkSync(path); } catch { /* none */ } return; }
  // Written aside (a link planted at the temporary name is never followed), flushed, renamed into
  // place, mode 0600: the next daemon never reads half a file.
  writeKept(path, { turns, at: new Date().toISOString() });
}

const isInbound = (v: unknown): v is Inbound => !!v && typeof v === 'object' && typeof (v as Inbound).chat === 'string' && typeof (v as Inbound).platform === 'string';

/** The turns the last shutdown wrote, and the file is gone (a broken one too); none when there is no
 *  file or it is stale. */
export function takeAdoptTurns(stateDir: string, now = Date.now()): AdoptTurn[] {
  const path = join(stateDir, ADOPT_TURNS);
  // Only a plain file of a sane size, never through a link: what it says decides where an answer goes.
  let st;
  try { st = lstatSync(path); } catch { return []; }
  if (!st.isFile()) { clearOdd(path); return []; }
  if (st.size > ADOPT_MAX_BYTES) { try { unlinkSync(path); } catch {} return []; }
  let raw: string;
  try { raw = readPlainText(path, { follow: false, max: ADOPT_MAX_BYTES + 1 }); } catch { try { unlinkSync(path); } catch {} return []; }
  try { unlinkSync(path); } catch {}
  if (Buffer.byteLength(raw, 'utf8') > ADOPT_MAX_BYTES) return [];
  let note: { turns?: unknown; at?: string };
  try { note = JSON.parse(raw); } catch { return []; }
  if (!note || !Array.isArray(note.turns) || !note.at || now - Date.parse(note.at) > CUT_TTL_MS) return [];
  return note.turns.filter((t): t is AdoptTurn => !!t && typeof t.key === 'string' && typeof t.session === 'string'
    && typeof t.since === 'number' && isInbound(t.inbound))
    .map((t) => ({
      ...t,
      waiting: Array.isArray(t.waiting) ? t.waiting.filter((w): w is AdoptWaiting => !!w && isInbound(w.inbound)).map((w) => ({ inbound: w.inbound, bare: w.bare === true })) : [],
      // Each one the turn's own chat's, under the id of its `turn` event: the file is data, never trusted blind.
      joined: Array.isArray(t.joined) ? t.joined.filter((j) => !!j && isInbound(j.i) && typeof j.turn === 'string' && sessionKey(j.i) === t.key).map((j) => ({ i: { ...j.i, turnId: j.turn }, turn: j.turn })) : [],
      // Each one's key a key as promptKey makes it: what an adopted turn's answer may be held to.
      absorbed: Array.isArray(t.absorbed) ? t.absorbed.filter((a) => !!a && typeof a === 'object' && isKey((a as { key?: unknown }).key)) : [],
      // The keys the adopted turn's answer is held to (TuiBrain.restoreTurnKey): a key, or none.
      typedKey: isKey(t.typedKey) ? t.typedKey : undefined,
      typedKeys: Array.isArray(t.typedKeys) ? t.typedKeys.filter(isKey).slice(0, 50) : undefined,
      typedForm: typeof t.typedForm === 'string' && t.typedForm.length <= FORM_MAX ? t.typedForm : undefined,
      recoveries: Number.isInteger(t.recoveries) && t.recoveries! >= 0 ? Math.min(t.recoveries!, 1000) : undefined,
      cutAt: typeof t.cutAt === 'number' && Number.isFinite(t.cutAt) ? t.cutAt : undefined,
      // When the reader last gave the chat words of the turn, and whether it gave any (TuiBrain.handoff).
      deliveredAt: typeof t.deliveredAt === 'number' && Number.isFinite(t.deliveredAt) ? t.deliveredAt : undefined,
      sent: t.sent === true ? true : undefined,
      waitingOnly: t.waitingOnly === true ? true : undefined,
      // The brain checks each entry again (restoreOwnWork); here only the shape and the count.
      work: workOf(t.work),
    }));
}
