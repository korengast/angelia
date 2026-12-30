import type { OriginTag } from './turn-origin.js';
export type Platform = 'whatsapp' | 'telegram';

/**
 * Chat text as plain text: line breaks become `\n`, tabs stay, every other control character goes
 * (C0, DEL, C1). A client can put any byte in a message, and in a tmux pane an escape sequence is
 * not text but keys: on tmux before 3.7 the bracketed-paste end marker (ESC [ 2 0 1 ~) inside a
 * message ends the paste early and types the rest into the CLI, Enter included (measured on 3.6a).
 * Applied once, where a message comes in, so logs and print mode get the same text.
 */
export function cleanText(s: string): string {
  // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
  return s.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}
/** A name someone else chose (a sender's display name, a group's subject), made safe to put in a
 *  line the agent reads as Angelia's: one line, no brackets, no braces, no ` · ` (the envelope's field
 *  separator: memory's rowWho reads the sender id from the envelope), bounded. */
export function cleanName(name: string, max = 40): string {
  return name.replace(/[[\]{}\r\n\u00b7]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export interface Inbound {
  platform: Platform;
  chat: string;
  thread?: string;
  /** The platform's id of this message, when it gives one (WhatsApp): a second delivery of it has the same. */
  id?: string;
  sender: string;
  /** WhatsApp: the sender's full id as the message gives it (a phone's when the lid map knows it), since
   *  `sender` does not say whether it is a phone or a lid. */
  senderJid?: string;
  senderName?: string;
  text: string;
  isGroup: boolean;
  mentioned: boolean;
  media: string[];
  /** The text of the message this one replies to (quotes), when the platform sends it. */
  quoted?: string;
  /** This message is a reply (a swipe-reply, a Telegram reply): the id of the message replied to, as
   *  the platform names it in that chat (absent when the platform gives none: a reply into another
   *  chat), and whether that message is one this bot sent. The adapter's facts, never the sender's text:
   *  a reply picks a permission request by this id (orchestrator.ts, bareAnswer), not by what it quotes. */
  /** `own`: the platform names the sender of this DM as the author of the message replied to (WhatsApp). */
  /** `unsure`: not `ours`, but the adapter cannot tell that the author is someone else (WhatsApp). */
  reply?: { id?: string; ours: boolean; own?: true; unsure?: true };
  /** The @tokens in `text` that name the bot itself, as written ("@Angelia_bot", "@15550000000").
   *  Another member's mention is never here: "@someone yes" is said to someone. */
  botMentions?: string[];
  /** When the platform says the message was sent, in ms (WhatsApp and Telegram give whole seconds).
   *  A message can reach the daemon long after it was typed (a reconnect, a download in front of it);
   *  a bare answer to a permission request is held to this time, not to when it arrived. */
  at?: number;
  /** 'app': the owner typed it in a client on this machine (the API's reply-to-caller turn). What
   *  the turn says goes to that client as events (core/events.ts) and never to the chat. */
  surface?: 'app';
  /** The id a client was given for this turn (the API's /turn); its events carry it. */
  turnId?: string;
  /** The kind a message made on this machine was given at birth (GET /turn-origin): a job, `angelia
   *  turn`, a peer, the app, or a message read back from a file. Never `owner` (core/turn-origin.ts):
   *  a value read from disk can only lower what the sender id says. */
  origin?: OriginTag;
  /** A file came with it and was not downloaded because no route matches the chat at all (adapters;
   *  a routed chat whose gate fails is never marked): the message may then have no text. Only the hold for unknown chats (held-unmatched.ts) uses it. */
  mediaNotFetched?: boolean;
  /** With mediaNotFetched: the kind of the file not fetched (a notify recipient's file is named by it: Orchestrator.relayIn). */
  mediaKind?: 'image' | 'document' | 'audio' | 'video';
  /** A file was sent but not downloaded (failed, too big, over the quota): the text carries a note. */
  mediaFailed?: boolean;
  /** Set only on a message replayed from the hold for unknown chats: when the daemon received it (ms).
   *  Such a message is plain text to the agent: never a command, a permission answer or a CLI command. */
  heldAt?: number;
  /** Set only on a plugin's turn (DaemonRuntime.turn), never from text: the plugin that asked for it, and
   *  whether that plugin says the owner wrote what it carries. The envelope says so in Angelia's line. */
  via?: { plugin: string; owner: boolean };
  /** Set only on a plugin's turn (DaemonRuntime.turn `answerTo`): the final answer of the turn this
   *  message runs as goes to that chat (BeforeTurnResult.answerTo has the rules). */
  answerTo?: { key: string; line?: string };
}

export interface SessionRow {
  id: string;
  created_at: string;
  last_used_at: string;
  turns: number;
  started: boolean;
  label: string;
  /** CLI that owns this session id; a session cannot move between CLIs. */
  backend?: string;
  /** /model, /effort and /router overrides for this session only; /new starts clean. */
  model?: string;
  effort?: string;
  router?: string | false;
  /** A handoff moved the chat on while this session's turn was running (ISO time the turn was typed in).
   *  Its pane keeps working with nobody reading it; cleared when the turn is over or /resume takes it back. */
  background_since?: string;
  /** Why this new session's first turn gets the chat's last messages as a brief (an idle reset); kept
   *  on disk so a restart before that turn is answered does not lose it. Cleared when it is answered. */
  brief?: string;
  /** Made while the chat's profile was a customer one (role: customer). A session never crosses that line,
   *  either way: what the owner said in it is not a customer's to ask for, nor a customer's text an
   *  owner's agent's to act on (SessionMap.getActive). */
  customer?: true;
}

/** The CLI a session row belongs to, read one way everywhere (ADR 0019): its own stamp; a started row
 *  with none is a legacy Claude Code row; an unstarted one with none belongs to the chat's CLI now. */
export function rowBackend(row: Pick<SessionRow, 'backend' | 'started'>, current: string): string {
  return row.backend ?? (row.started ? 'claude-code' : current);
}

export interface ChatSessions {
  active: string | null;
  history: SessionRow[];
}

export interface SessionMapFile {
  version: 1;
  chats: Record<string, ChatSessions>;
}

/** Between the chat's turns: a permission request of a turn nobody is known to have typed
 *  (TuiBrain.betweenTurns; in print mode ClaudeBrain.unread), emitted as `self-permission`. `turn`: the same number for the requests of
 *  one such turn. `work`: what ties that turn to the chat (SelfWork). */
export type SelfPermission = Extract<BrainEvent, { kind: 'permission' }> & { turn: number; work: SelfWork };

/** What ties a turn between the chat's turns to the chat. `chat`: the end of a task or a teammate's
 *  message, each started in a turn of the chat's whose sender is no peer, or the chat's own typed
 *  message (a turn closed on the quiet path, one typed into a turn). `peer`: the same, but some of that
 *  work was started in a turn another profile asked for. `none`: nothing does (a scheduled prompt,
 *  another session's message, a turn the hook could not place, a request with no origin): it may be a
 *  turn the owner typed in the Claude app. */
export type SelfWork = 'chat' | 'peer' | 'none';

export type BrainEvent =
  | { kind: 'progress'; text: string }
  /** A line from Angelia about the session itself, delivered to the chat as is (not agent text). */
  /** `dialog`: it says what a dialog on the pane's screen asks (tui.ts, screenOnlyLine). */
  | { kind: 'notice'; text: string; dialog?: true }
  | { kind: 'permission'; id: string; tool: string; preview: string; /** The whole request, when the preview had to cut it. */ detail?: string;
      /** The request in Claude Code's naming, for the profile's permission rules; none when the backend cannot name it. */ request?: { tool: string; input?: unknown };
      /** The tool's WHOLE input, for the digest (core/permission-digest.ts); none when the brain has only a part or a description of it. */ input?: unknown }
  /** A request given to the chat was answered outside Angelia: in the CLI's own dialog (its pane or app). */
  | { kind: 'permission-answered'; id: string; allow: boolean }
  /** An answer of the session that this turn did not ask for, found as the turn was typed: told to the
   *  chat before the turn's own answer (UnaskedAnswer). Between turns a brain emits it as `unasked`. */
  | ({ kind: 'unasked' } & UnaskedAnswer)
  /** `keep`: a failed turn whose session is alive and untouched (tmux mode: the message was never typed
   *  into a pane busy with work of its own). The session is not ended for it: background agents live in it. */
  | { kind: 'result'; text: string; isError: boolean; reason?: string; keep?: boolean };

/**
 * An answer of a session that no turn of Angelia's is waiting for.
 * `late` (tmux mode, brain/tui.ts): the answer of a turn Angelia typed and closed without it, come after
 * all; proven by the key of the prompt Angelia typed.
 * `midturn` (tmux mode): the answer of a turn the CLI ran by itself for a chat message Angelia typed into
 * the turn before it, which that turn did not take (brain/tui.ts, absorb); proven the same way.
 * `self` (agy, ADR 0017 H): what the agent said between turns, read off its own stream. tmux mode never
 * sends one: its session's transcript is shared with turns nobody typed for the chat (ADR 0018).
 * `waiting` (tmux mode, ADR 0018): a turn the CLI started by itself, woken by the end of work a turn of
 * the chat started, ended with an answer. The answer is not delivered (`text` is empty): the agent
 * posts its own result with `angelia send`. `since`: when that turn began (ms), so the orchestrator
 * can tell whether the agent posted to the chat during it; when it did not, the chat gets one short
 * line with no content (Orchestrator.wokenLine).
 */
/** `by`, of a `self` answer: `teammate` when only teammates' messages started the turn (no task's end).
 *  `idle`: every message that started it is a teammate's idle note. */
/** `afterNoAnswer`, of a `late` answer: the chat was told its turn ended with no answer. */
/** `beforeEnter`, of a `waiting` one found as a chat turn was typed or ran: the woken turn began before
 *  that turn's Enter, so that turn read it (its line would be noise). */
export interface UnaskedAnswer { answer: 'late' | 'self' | 'midturn' | 'waiting'; text: string; by?: 'teammate'; idle?: boolean; since?: number; afterNoAnswer?: boolean; beforeEnter?: boolean }

export function sessionKey(i: Pick<Inbound, 'platform' | 'chat' | 'thread'>): string {
  return i.thread ? `${i.platform}:${i.chat}:${i.thread}` : `${i.platform}:${i.chat}`;
}

/** The other way round: `telegram:-100…:5` is a chat and a topic, never a chat id with a colon in it. */
export function parseSessionKey(key: string): Pick<Inbound, 'platform' | 'chat' | 'thread'> {
  const [platform, chat = '', thread] = key.split(':');
  return { platform: platform as Inbound['platform'], chat, ...(thread ? { thread } : {}) };
}

/** A group chat, from its id alone: a WhatsApp group jid, or a negative Telegram chat id. */
export function isGroupChat(platform: string, chat: string): boolean {
  return platform === 'whatsapp' ? chat.endsWith('@g.us') : chat.startsWith('-');
}
