# ADR 0022 — Photo bursts are one turn; a full chat queue merges, not drops

Status: accepted 2026-12-16.

## Context

A member sent 10 photos and a video in about 40 seconds (Malki, 0.4.33). WhatsApp delivers each file
as its own message, so Angelia made 11 turns and the agent sent 11 replies. The chat's queue holds 10
turns (`QUEUE_MAX`), so the last file was dropped with `reason=queue-full` and the sender was told to
send it again.

## Decision

- **Bursts.** A message that carries a file (photo, video, document, voice note) and no text or only a
  caption, from a person, waits `defaults.burst_ms` (default 2500 ms, at most 30 000, 0 off) for more.
  Each new file from the same sender in the same chat restarts the wait. While the adapter still
  downloads a file from that sender, the wait does not end the burst (for at most 65 s), so a slow
  video stays with its photos. A file that could not be downloaded stays in the burst as its note. When the chat is quiet that
  long, the files go as one message: every `[file: …]` line in order, every caption on its own line,
  the first message's time, quote and reply (`core/burst.ts`).
- **What ends a burst at once.** Any other message to the chat: a text message, a command, or a file
  from another sender. The burst goes first, so the chat's order is kept. Plain text never waits.
  A burst also goes when one more file would pass 20 files, when a file's mention of the bot differs
  from the burst's (in a `mention: required` group each message passes the gate on its own; a file not
  addressed to the bot never rides along on one that is), and when the daemon stops (it is then carried like any message that
  came at the stop).
- **Not gathered.** A caption that starts with `/`, and every message made on this machine (the app,
  a job, a peer, a plugin turn, a replay of a held message). They go as they are.
- **A full queue merges.** When the chat already has 10 turns running and waiting, a message from the
  sender of the last *waiting* turn is added to that turn (its text on a new line, its files after
  that turn's) and the log says `merged key=… reason=queue-full`. A message from anyone else, or into a
  CLI command turn, is still dropped as before: the envelope names one sender, and an owner's turn must
  not carry another person's words. A message with a quote or a reply, one that would take the turn
  past 20 files or 8000 characters, or one that comes while the daemon stops, is not merged.

## Consequences

- The gates run once per burst: the sender's `max_in_per_hour` counts a burst as one message.
- A lone photo is answered up to 2.5 s later. `burst_ms: 0` restores the old behaviour.
- No model is asked anything; the daemon still has no agent logic.
