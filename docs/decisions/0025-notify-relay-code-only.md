# ADR 0025 — Notify: the reply relay is code only

Status: accepted 2026-12-21.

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
  and sends a chat answer back. No turn, no model.
- **B. Route the recipient.** A route for the number gives the recipient the agent. It is the case
  0024 closed.
- **C. Pass the reply to the agent as a turn.** A prompt guards it. A recipient's text is then a prompt.

## Decision

1. **Code only.** A recipient's text goes to the chat as one `↩️` line. It is never a turn, never in the
   posted-lines block, never in a new session's brief, the session notes or the dream input.
2. **Config.** `defaults.notify.reply_hours` (48, 0 is off, at most 720) and `relay_per_hour` (30).
3. **WhatsApp only.** A window opens only for a WhatsApp DM recipient of a WhatsApp request chat. No
   Telegram request chat, no group target.
4. **One window for each recipient and chat.** A send opens or renews it. A second chat that notified
   the same number gets its own window, so one chat's reply does not go to the other. Routing: a reply
   that quotes a notification goes to its chat; else one open window gets it; else nothing (`relay=ambiguous`).
5. **Check first.** The relay check runs first in `take()`, before `connectable()` and `unmatched:
   onboard`. A number with an open window therefore does not onboard from its own DM until the window
   closes. `angelia profile connect` is the other way.
6. **Answers.** Anyone the route lets talk in the chat answers, by a swipe-reply to the relayed line.
   Text only, sent as written. It goes through the notify rate limiter, the gap and both daily caps,
   and it renews the window. Media from the recipient is one line; its caption is not passed on.
7. **Ledger.** An answer is a row with the text's hash and length, never the text.
8. **Language.** `language` (`en | he`, default `en`) on a profile and in `defaults` sets the language
   of the notify and jobs lines of a chat, taken from the route profile of that chat. `כן <id>` and
   `לא <id>` work as yes and no for every request.

Security-review choices:

- **One filter.** `ChatNotes.sentOf` and `mergeSent` drop sources that start with `relay ` unless
  `includeRelay` is set. Only `angelia export` sets it; export is the only reader of relayed text. Every reader goes through these two functions.
- **Own note budget.** A relayed line is a note of the chat, marked seen, with its own source. It does
  not use the budget of the daemon's other lines, so a flood of relays cannot push them out.
- **Quote removal (`↩️`).** A reply that quotes a relayed line has its quote cleared before any other
  path, in every chat, so the text cannot reach a turn as a quote.
- **Per-chat windows.** A reply is never sent to a chat that did not notify that recipient.
- **Posted as a plain line.** `outbound.post(..., notice=false)`. It does not use `told` or `noticeTold`.

## Consequences

- The agent does not know what a recipient said. The guide says so, and the agent must not claim it.
- The relayed line is a real WhatsApp message in the chat. A tool that reads the chat's history, and an
  API or plugin `out` listener, can see it. Code-only covers the daemon's paths, not those.
- A long conversation is more messages from the bot's number. Caps and the gap lower the ban risk; they
  do not remove it.
- The hourly relay count is in memory. A restart resets it.
- A number with an open window does not onboard from its own DM until the window closes.
- The Hebrew wording needs a person to review it. Verbs use neutral forms (`השיב/ה`).
