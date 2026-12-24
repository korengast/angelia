# ADR 0025 — Notify: the reply relay is code only

Status: accepted 2026-12-21, changed after review 2026-12-22 (off by default; an answer needs a yes; export shows lengths), and 2026-12-24 (the agent reads the asker's swipe-reply and may answer with no yes: point 6).

## Context

After [ADR 0024](0024-notify-daemon-held-yes.md), a recipient of a notification can not answer. Its chat
has no route, so the daemon drops its reply as unmatched. The managers who asked for the send need to
read the reply, and to answer it, in their own chat. The team also writes in Hebrew, and the daemon's
notify and jobs lines were English only.

A recipient is a person who never agreed to talk to the agent. If the agent read the reply, the
recipient could steer it, as any unknown number could. Text from a recipient must reach the managers,
not a model.

## Options

- **A. Relay by code only (taken).** The daemon shows the reply in the chat of the request as a line,
  with no turn and no model. (Since 2026-12-24 the requester's answer is a turn: point 6.)
- **B. Route the recipient.** A route for the number gives the recipient the agent. It is the case
  0024 closed.
- **C. Pass the reply to the agent as a turn.** A prompt guards it. A recipient's text is then a prompt.

## Decision

1. **Code only.** A recipient's text goes to the chat as one `↩️` line. It is never a turn, never in the
   posted-lines block, never in a new session's brief, the session notes or the dream input.
2. **Config, off by default.** `defaults.notify.reply_hours` (0, off; at most 720): turning notify on does
   not start showing other people's messages; the owner turns that on by itself. `relay_per_hour` (30) limits
   one recipient, `relay_per_chat_hour` (100) one chat.
3. **WhatsApp only.** A window opens only for a WhatsApp DM recipient of a WhatsApp request chat. No
   Telegram request chat, no group target.
4. **One window for each recipient and chat.** A send opens or renews it. A second chat that notified
   the same number gets its own window, so one chat's reply does not go to the other. Routing: a reply
   that quotes a notification goes to its chat and no other, so when that window is not open it is shown
   nowhere; a message that quotes nothing of ours goes to the one chat with an open window; else (two chats, or
   a quote the daemon does not know) no chat is guessed (`relay=ambiguous`): each gets one line, at most once an hour, without the text or another chat's name.
5. **Check first.** The relay check runs first in `take()`, before `connectable()` and `unmatched:
   onboard`. A number with an open window therefore does not onboard from its own DM until the window
   closes. `angelia profile connect` is the other way.
6. **The agent reads the asker's swipe-reply (2026-12-24).** A swipe-reply to a relayed line, from the person
   whose request opened or last renewed the window (by phone or lid), is a turn with a line of Angelia's: whom
   it answers, and that their words are not shown. When it is clear, the agent sends its wording of it with
   `angelia notify --answer`, with no yes: the person wrote what to say and picked the line, so a yes asks the
   same thing twice. In any doubt it asks with a preview, as 0024. A model is needed for "tell them it's ok",
   which is not text for the recipient. The daemon does not judge what is clear; it holds the agent to one text,
   to that recipient, in a turn that holds that swipe-reply and nobody else's message (posted lines wait for the
   next turn), once for each message id (from the ledger), with a code
   that only that turn's text holds. An old or repeated swipe-reply, or a turn with a new session's brief, needs a yes. The send is the one of every request (`dispatch`): caps, gap,
   `/stop`, `no <id>`, the checks at the send. The chat is shown the text
   before it goes; with no line there, nothing goes. Anyone else's reply, one that tags
   the bot, a `/command` and an answer that names an open request are normal messages with the quote removed.
   The recipient's words stay hidden from the agent: a stranger's text could steer it. An answer that leans on
   them is a doubt. Media from the recipient is one line; its caption is not passed on.
   *Before:* as first built, any member's swipe-reply was sent as written; from the review of 2026-12-22 to this
   change, the asker's own made a preview of its literal text, with no model.
7. **Ledger.** An answer has the rows of every request. Its `open` row also has the id of the reply (`msg`),
   so one message gives one send with no yes, over a restart too.
   The route, `notify.enabled` and (for an answer) the window are checked again at the send.
8. **Language.** `language` (`en | he`, default `en`) on a profile and in `defaults` sets the language
   of the notify and jobs lines of a chat, taken from the route profile of that chat. `כן <id>` and
   `לא <id>` work as yes and no for every request; the Hebrew lines name only these.

Security-review choices:

- **One filter.** `ChatNotes.sentOf` and `unseen` drop notes with the `relay` field, whatever their source label. Only `angelia export`
  asks for them, and gets `[relayed line, N characters]`; the text needs `--relay`, refused with a chat token
  or a session key in the environment. An agent with a shell and no sandbox can still get around that
  ([security](../security.md)).
- **Kept for a time.** Relayed lines go from `posted-lines.json` 7 days after their window closed, and all of
  them while `reply_hours` is 0.
- **One chain for each chat.** Relayed lines keep their order in a chat; a slow chat does not hold up another.
- **Own note budget.** A relayed line is a note of the chat, marked seen, with its own source. It does
  not use the budget of the daemon's other lines, so a flood of relays cannot push them out.
- **Quote removal (`↩️`).** A reply that quotes a relayed line has its quote cleared before any other
  path, in every chat, so the text cannot reach a turn as a quote. With no note of the line, a quote
  that starts with the arrow is cleared, whoever the platform says wrote it. Only a note that the line is the
  agent's own `angelia send` keeps it: a reply to an agent's answer that starts with `↩️` loses its quote,
  which is better than a recipient's text in a turn.
- **Per-chat windows.** A reply is never sent to a chat that did not notify that recipient.
- **Posted as a plain line.** `outbound.post(..., notice=false)`. It does not use `told` or `noticeTold`.

## Consequences

- The agent may misread a swipe-reply and send the wrong words, which cannot be recalled. The chat's `↪️` line shows
  what went to whom.
- The agent does not know what a recipient said. The guide says so, and the agent must not claim it.
- The relayed line is a real WhatsApp message in the chat. A tool that reads the chat's history, and an
  API or plugin `out` listener, can see it. Code-only covers the daemon's paths, not those.
- A long conversation is more messages from the bot's number. Caps and the gap lower the ban risk; they
  do not remove it.
- The hourly relay counts are in memory. A restart resets them.
- A number with an open window does not onboard from its own DM until the window closes.
- The Hebrew wording needs a person to review it. No verb is said of a recipient, so no line guesses a gender.

Note, 2026-12-22: `language` now covers more than the decision above says. It also sets the language of the permission
requests and their answers, the answers to `/stop`, `/new` and `/resume` (the list too), the "only an owner" refusal, the stall warning and stop, and the errors of
scheduled turns. Every other daemon line (failures, limits, `/help`, `/status`, the other commands, the CLI and the
logs) stays English. The decision itself, notify and relay lines from code, is unchanged.
