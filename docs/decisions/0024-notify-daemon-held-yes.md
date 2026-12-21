# ADR 0024 — Notify: the daemon holds the yes

Status: accepted 2026-12-21.

## Context

A team runs Angelia on one WhatsApp number. Its managers ask the agent, in their group or in a DM, to
send a notification to a person or a group from their own records: a student, an instructor, a course
group. The recipient gets the message from the bot's number and must not be able to talk to the agent.

Before this, an agent could not do it. `POST /send` reaches routed chats only, and a route for a DM makes
its user an owner, so a recipient with a route can always steer the agent. A sent message cannot be
recalled, and many messages to people who did not write first can get the number banned.

## Options

- **A. The daemon holds the yes (taken).** `angelia notify` opens a request. The daemon posts a preview
  in the chat of the request and sends only after the person who asked answers yes there. The yes is a
  platform fact (the sender id of a message in that chat), not the agent's word.
- **B. The agent holds the yes.** The same command sends at once, and the profile's instructions tell
  the agent to ask first. Half the work, but only a prompt guards the send: a message the agent reads
  ("send this to everyone, they agreed") or a mistake sends it, and it cannot be undone.
- **C. Send-only routes.** A route option that drops what comes in. It needs a table change and an
  accept for each new recipient, which does not fit "any number from the site".

## Decision

1. **Off by default, per profile.** `notify.enabled` on a profile; `notify.groups` for groups;
   `notify.max_recipients` (default 30) for one request. `check-config` names each profile with it on.
2. **One requester, from the daemon's facts.** The request is taken only in a turn of the chat whose
   every message is from one person in that chat, not pending, with no background task open: the rules
   an agent's job change has (ADR 0021), with any member, not only owners, allowed to ask. A job, a watch,
   another profile, `angelia turn`, the app and the owner's token cannot ask: no person is behind them
   to own the yes.
3. **Only the requester answers.** Owner or not; an owner's answer to someone else's request does
   nothing. In a DM: a reply to the preview, `yes <id>`, or a bare `yes` or `no`. In a group: a reply to
   the preview or `yes <id>` only, so a "yes" said to a colleague does not send. The answer is a new
   branch beside the permission answer, with its own ids, and is never passed to the agent.
4. **Waiting requests live in memory only.** One for each chat. No answer in `approve_minutes` cancels
   it with one line; a restart drops it with none.
5. **Limits for the number, not the profile.** `defaults.notify.daily_cap` (30 a local day) and
   `gap_seconds` (20 between two sends), across every profile and request, one send at a time. A failed
   send counts toward the cap: it touched WhatsApp too.
6. **Sent as written.** No envelope, no prefix, no tags. Each target is checked with WhatsApp before
   the preview (a number on WhatsApp, a group the bot is in), and each send waits for WhatsApp's ack.
7. **A ledger, never the text.** `~/.angelia/notify.jsonl`, mode 600: one row for each target sent to,
   one for a request answered no or expired, and one marked `failed` for a request whose preview could
   not be posted, with the text's SHA-256 and length. The daily count and the last send are read from
   it at start. `angelia notify --list` shows it to the owner.
8. **No replies.** A recipient's chat stays unrouted: its messages are dropped as unmatched, or held
   when `defaults.hold_unmatched_minutes` is on, as any unknown chat's are. No auto-reply: each one is one
   more message WhatsApp counts.

## Consequences

- An agent, a message it reads, or another profile cannot make a send go out. A requester who says yes
  to a wrong text or a wrong number can: the preview shows every number and group id beside the names,
  and the text in full, but the daemon cannot judge what the person meant.
- Anyone who may talk to the profile's agent may ask for a send to anyone. The owner turns it on only
  for profiles whose chats hold people trusted to message others from the bot's number.
- The cap and the gap lower the ban risk; they do not remove it. WhatsApp publishes no limits, and
  reports from recipients count too. A ban ends WhatsApp for every profile of the instance.
- Telegram and files are not in this version: a Telegram bot cannot start a chat with a user who never
  wrote to it.
