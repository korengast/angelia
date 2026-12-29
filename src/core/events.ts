/**
 * What happens in each chat, for a client on this machine that shows it live (a desktop app).
 * The orchestrator emits these as it goes; the API streams them to the owner only (api/server.ts).
 * Nothing is stored: a client that was not listening reads the history from the CLI's transcript.
 */
export type ChatEvent = { key: string; at: string } & (
  /** A turn began: the message as the agent got it, before the envelope. `surface: 'app'` when the
   *  owner typed it in a client; its answer then goes back to the client only, never to the chat. */
  /** `into`: tmux mode, the message was typed into the running turn of that id (`midturn`); it has no
   *  answer of its own, and its `turn-end` comes with that turn's. One that turn did not take is then
   *  answered by the turn Claude Code runs for it, which comes as a `turn` of the same id. */
  | { type: 'turn'; turn: string; text: string; sender: string; surface: 'chat' | 'app'; queued: number; into?: string }
  /** A line the agent said along the way, at once, not held back by the chat's rate limit. Commentary:
   *  the lines a chat was sent come again as `out`, and an answer often repeats the last progress line,
   *  so a client shows progress as the turn's working state and `out` as the messages. */
  | { type: 'progress'; text: string }
  /** A line the chat got (or, for an app turn, would have got): answers, notices, command replies. */
  | { type: 'out'; text: string }
  /** `digest`: over the tool and its whole input (core/permission-digest.ts). `preview` and `detail` are text
   *  renderings of that input, which may be cut; the input object itself is in no event. `count`: how many identical
   *  requests one answer covers; 1 as it is asked. */
  | { type: 'permission'; id: string; tool: string; preview: string; detail?: string; digest?: string; count: number }
  /** The open request `id` stands for another number now: the agent asked exactly the same again in this turn and the new one
   *  waits with it, or one of those ended by its own clock or was answered in its own dialog. One answer goes to all of them. */
  | { type: 'permission-count'; id: string; count: number }
  /** `timeout`: nobody answered in time, so it was denied. `terminal`: answered in the CLI's own
   *  dialog (a tmux pane, or the CLI's app attached to it). `plugin`: with `app`, the plugin that gave the answer. */
  | { type: 'permission-answered'; id: string; allow: boolean; by: 'chat' | 'app' | 'timeout' | 'terminal'; plugin?: string }
  /** `answerMoved`: the turn's answer went to another chat (a plugin's answerTo, `movedTo`), not this one.
   *  For a message typed into a turn, its answer is that turn's. `answerNotMoved`: asked to move, and why not. */
  | { type: 'turn-end'; turn: string; ok: boolean; reason?: string; queued: number; answerMoved?: boolean; movedTo?: string; answerNotMoved?: 'send-failed' | 'refused' | 'shared' | 'limit' | 'no-answer' | 'not-sent' }
);

/** A `ChatEvent` without the fields every event carries, as the orchestrator builds it. */
export type ChatEventBody = ChatEvent extends infer E ? E extends ChatEvent ? Omit<E, 'key' | 'at'> : never : never;

export type ChatListener = (e: ChatEvent) => void;
