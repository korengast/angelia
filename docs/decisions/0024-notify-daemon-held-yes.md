# ADR 0024 — Notify: the daemon holds the yes

Status: accepted 2026-12-21. Since 2026-12-24 one send needs no yes: the agent's answer in the turn of the asker's own swipe-reply to a relayed reply ([ADR 0025](0025-notify-relay-code-only.md), point 6).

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
   `notify.max_recipients` (default 20) for one request, a target given twice counted once. A chat a
   route takes, of this profile or another, by number or by lid, is never a target: its agent would read the text as a
   person's. `check-config` names each profile with it on.
2. **One requester, from the daemon's facts.** The request is taken only in a turn of the chat whose
   every message is from one person in that chat, not pending, with no background task open: the rules
   an agent's job change has (ADR 0021), with any member, not only owners, allowed to ask. A new session's brief in
   that turn is passed over, as there: it asks for nothing, and the yes is still the requester's. A job, a watch,
   another profile, `angelia turn`, the app and the owner's token cannot ask: no person is behind them
   to own the yes, and neither can a Telegram anonymous admin or channel post (many people, one id).
   Neither `angelia notify` nor `POST /notify` gives the chat's agent the id (the API answers
   `{ ok: true }`), so the agent cannot write the answer.
3. **Only the requester answers, and only to the preview.** Owner or not; an owner's answer to someone
   else's request does nothing. On WhatsApp the requester by lid or by phone is one person. Nothing
   answers a request before its preview is posted. In a DM: a reply to the preview, `yes <id>`, or a
   bare `yes` or `no`. A word that replies to or quotes another message is not bare (since 2026-12-23;
   notify's own follow-up lines about the request aside). A bare word is held to the rules of a permission request's (BARE_ANSWER_MIN_MS,
   BARE_AFTER_CLOSE_MS): its platform time must be at least 3 seconds after the preview's, it must have
   a time, and no request of the chat may have ended unanswered in the last three minutes. So a "yes"
   typed to the agent's own question before the preview, or sent offline and delivered after a
   reconnect, does not send; the chat is told to read and answer again, and what a bare word was
   taken for is said back. Once any other line goes to the chat after the request is made (the agent's
   answer or question, a progress line, a file, whatever its text starts with), a bare word is no longer taken for the request: it may be meant for that line, so
   it goes to the agent and the chat is told to reply to the preview or write `yes <id>`. After a
   request of the chat ended unanswered, the line says the same, rather than "read and answer again". In a group: a reply to the preview or `yes <id>` only, so a "yes" said to a
   colleague does not send. A reply to the preview that names another id is no answer. The answer is a
   new branch beside the permission answer, with its own ids, and is never passed to the agent. The
   expiry is checked against the time when an answer comes, not only by the timer.
4. **Waiting requests live in memory only.** One for each chat. No answer in `approve_minutes` cancels
   it with one line; a restart drops it with none.
5. **Limits for the number, not the profile.** `defaults.notify.daily_cap` (30 a local day) and
   `gap_seconds` (20 between two sends), across every profile and request, one send at a time. A failed
   send counts toward the cap: it touched WhatsApp too. Each profile has its own `notify.daily_cap`
   (default 20) on top, so one profile cannot use up the number's day. A request not answered yet
   holds its targets against its profile's cap only, never the instance's, and a chat has at most one
   waiting, so unanswered requests cannot block other profiles. `no <id>` from the requester or
   an owner, or `/stop`, skips the targets not reached yet.
6. **The preview is what is sent.** No envelope, no prefix, no tags, and the preview goes the same
   raw way (no phone turned into a lid or a tag). Bidi, zero-width and control characters are taken
   out of the text and the names; other spaces become plain ones and a run is cut to four, so no line
   can be pushed out of the marked block. A name holds only letters of any script, spaces, hyphens and
   apostrophes, at most 30 characters, so it cannot read as a number or a sentence. Every default-
   ignorable character goes too, and spaces with only combining marks between them count as one run. The preview puts the
   recipients, the answer and the expiry first and the text last, every line of it marked, so the text
   cannot end the block or pass for a line of Angelia's; it must fit one message of the chat.
7. **WhatsApp is asked after the yes.** Checking each target before the preview (as first built) made
   every request a free lookup of which numbers are on WhatsApp, with no yes, cap or gap, and its
   refusal told the agent the answer. Now nothing is looked up at request time but the format. After
   the yes, each target in turn, inside the gap: a number goes to the id `onWhatsApp` gives it, or is
   `unreachable (not on WhatsApp)`; a group is read from the group cache, or is `unreachable (not a
   member)`; a rate limit or another error is `failed` with that reason. An unreachable target does
   not count toward the cap. Each send waits for WhatsApp's ack.
8. **A ledger, never the text.** `~/.angelia/notify.jsonl`, mode 600: one row when the sends start, one
   for each target, one for a request answered no or expired, and one marked `failed` for a request
   whose preview could not be posted, with the text's SHA-256 and length. Past 1 MB it moves to
   `notify.jsonl.1` (the one before is dropped), so every read is bounded. The daily counts and the last
   send are read from it at start. A start row whose targets are not all on the ledger is a dispatch a
   restart cut: the next start tells its chat how far it got, once, and writes an `interrupted` row. No
   request is opened while the ledger cannot be written. An `open` row is written for each request;
   one with nothing after it was dropped by a restart before an answer, and the next start says so in
   its chat, once (`dropped`). A fault inside the sends gives the hold back and is said in the chat. The daemon log names numbers and senders by
   their first digits only. `angelia notify --list` shows the ledger to the owner.
9. **No replies.** A recipient's chat stays unrouted: its messages are dropped as unmatched, or held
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
