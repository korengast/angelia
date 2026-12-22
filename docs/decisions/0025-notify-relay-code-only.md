# ADR 0025 — Notify: the reply relay is code only

Status: accepted 2026-12-21, changed after review 2026-12-22 (off by default; an answer needs a yes; export shows lengths).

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
  and turns the requester's answer into a notify request. No turn, no model.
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
6. **Answers need a yes.** Nothing goes to a recipient without the asker's yes (0024), an answer included.
   A swipe-reply to a relayed line, from the person whose request opened or last renewed the window (by phone
   or lid), makes an ordinary request for that one recipient (`openNotice`, the agent's own path): preview, yes
   rules, expiry, caps, gap, `/stop`, ledger. It needs no turn, since the person is a platform fact of the
   message itself. There is no second send path. A sent answer renews the window as every send does. Anyone
   else's reply, one that tags the bot, a `/command` and an answer that names an open request are normal
   messages with the quote removed. As first built, any member's swipe-reply was sent at once: a reply meant
   for a colleague or for the agent could reach an outside person. Media from the recipient is one line; its
   caption is not passed on.
7. **Ledger.** An answer has the rows of every request. Its `open` row also has the id of the reply (`msg`),
   so a message delivered twice makes one request, over a restart too.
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
