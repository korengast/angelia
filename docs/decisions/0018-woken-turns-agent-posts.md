# ADR 0018 — tmux mode: a woken turn's answer is posted by the agent, never read off the transcript

Status: accepted 2026-12-01 (0.4.17). Amends ADR 0008, "Answers nobody is waiting for": the `self`
answer of a turn Claude Code started by itself is no longer sent to the chat.

## Context

In tmux mode (`tui: true`) one Claude Code session, one transcript and one Stop marker serve every
turn the pane runs: the chat's turns Angelia types, and turns nobody typed for the chat. Those are
the end of a background task or a teammate's message (Claude Code wakes the agent), a prompt the
session scheduled, another session's message, and the owner's own turns in the Claude app or the
pane. Since 2026-11-20 the Stop hook wrote what started each turn (`scripts/turn-origin.mjs`) and the
daemon sent the answer of a woken turn when it could tie the task or teammate to a turn of the chat.

Every build from 98ac4c7 to 0.4.15 (and the frozen branch delivery-0414) that tried to attribute
such a turn to a chat from the transcript leaked an answer to the wrong place or dropped one: rows of
two turns interleave, a turn can be cut with no row that says so, a restart loses what the daemon
knew, and each new Claude Code build writes rows a little differently. 0.4.15 already failed closed
for a turn adopted after a restart. The owner decided on 2026-12-01: never deliver by guessing from the
shared transcript.

## Decision

1. **Only a turn Angelia typed, proven by its own key, is delivered.** The 0.4.15 rule for an adopted
   turn now holds for every turn read for the chat: its progress lines, its quiet-path answer and
   its Stop marker reach the chat only while the last typed prompt row is one Angelia typed for this
   chat (`ownKeys`, or a message of the chat's that Claude Code runs by itself: `chatTyped`), every
   prompt typed into it is the chat's, and every row nobody typed that joined it is the chat's own
   work (the end of a task, or a message of a teammate, that a turn of the chat started). Anything
   else holds the turn (`tmux: turn held, not proven the chat's:`, or `tmux: adopted turn held` after
   a restart), and the chat hears the turn ended with no answer. The proof only ever moves toward
   held: a row nobody typed that starts or joins the turn (a scheduled prompt, a task's end that is not
   the chat's work, a teammate's or another session's message, a cut) marks it for good, and no later
   row of the chat's in the same turn clears that. Only a turn that starts with the chat's own prompt
   row, read by Angelia, is proven, and its Stop marker must say so too (`opened_by: prompt`): a woken
   turn the chat's message was queued into is not the chat's. A queued row that Claude Code marks as a
   task's end (`commandMode`) with no origin, and a system row of a kind not known here that carries an
   origin, are rows nobody typed. The row that ends a turn (`turn_duration`) closes it whatever the
   model's last row was. Before such a row is read, a Stop marker not keyed as the chat's is
   the end of a turn that began before Angelia's Enter: it is dropped, and the turn waits for its own.
   A background task or teammate started at a row where the turn is not proven is not the chat's work.
   Inside the turn, the end of the chat's own task and a message of the chat's own open teammate keep
   it going. A row nobody typed that begins a new turn after the chat's proven turn closed ends that
   turn as it stood: its text read before stays its answer (the quiet path delivers it), and nothing
   after is its. Text proven the chat's and read before a row that marks the turn stays a progress line
   even when the poll ends held. A slash command's row is the turn's own even under another name (a
   plugin's skill) when it is the turn's first command row, written from its Enter on.
   Proof is judged at each row: text
   read before the row that proves the turn (a turn that began before Angelia's Enter, read in the
   same poll) is dropped, and the chat's message queued into a turn whose own prompt row was not read
   (one that began before the Enter) proves nothing. The hook lists every distinct typed prompt and
   every distinct row nobody typed (`complete`, up to 500 each), so a turn that ends many of the
   chat's own tasks is not held for its length. For what goes to the chat, the end of work a peer's
   turn of this chat started counts as the chat's own; permission levels hold to the chat's alone. A new message of the model inside a turn a typed
   prompt opened goes on with that turn right after a note Claude Code wrote for the model (the output
   limit's continuation). The late answer of a turn closed on
   the quiet path, and the answer of a turn Claude Code ran for the chat's untaken messages, stay:
   both are proven by the key of what Angelia typed.
2. **A woken turn's words are never sent.** A turn Claude Code started by itself returns `waiting`
   (no text) from the reader between turns, whatever ties it. The agent posts its own result with
   `angelia send "$ANGELIA_SESSION_KEY" "<result>"`, but only when a chat message started that work:
   one whose first line is Angelia's envelope (`[whatsapp group …]`, `[telegram dm …]`). Work a prompt
   with no envelope started (typed in the Claude app or the pane), a desk-app turn (whose first line
   starts `[desk app · the owner (local) · session of …]`, never the chat envelope's shape), or a scheduled
   prompt the owner made is the owner's, and is never posted to the chat; when unsure, the agent does
   not post. Every tmux pane launches with that rule after the self prompt (`TUI_WOKEN_NOTE`,
   src/brain/tui.ts), and `angelia guide routing` says it too.
3. **One line with no content when the agent posted nothing.** When a woken turn that is tied to the
   chat's own work ends with an answer (not empty, not `[SILENT]`, not an error or a usage limit, not
   only a teammate's idle note), and the chat's own agent did not post to the chat since that turn
   began (`/send` or `/send-media` with the chat's token and no source label: `byChat`; a job's or a
   script's labelled post does not count), the chat hears `WOKEN_LINE`:
   "Background work ended; the agent's answer is in the session (the Claude app), not posted here."
   At most once in 30 minutes per chat, counted from a line that went out; `woken_line: false` on the
   profile turns it off. While a turn of the chat's starts or runs, the line waits for that turn's end;
   it is dropped when the woken turn began before that turn's Enter (that turn read it and answered),
   and goes otherwise unless the agent posted meanwhile. A woken turn's marker that ends a chat turn
   after it closed is judged like any other between turns, never just deleted. What a late or follower
   turn started becomes the chat's work only once that turn is proven (its prompts and what joined it).
   A late answer of a turn the chat was told gave no answer is dropped once a newer message of the chat
   is queued or running. The late and follower answers hold to every prompt the hook lists. The pane belongs to one chat (its
   `ANGELIA_SESSION_KEY` is pinned at launch), so the line goes to that chat; a turn not tied to the
   chat's work (the owner's task, a scheduled prompt, a turn the hook cannot place) gives no line.
4. **A local command proves nothing either way.** A slash command typed into a running turn that the
   CLI runs by itself (`/cost`: its own output row, no prompt made of it for the model) neither
   starts nor joins the turn, in the hook and in the reader. A skill (a prompt made of it) still
   holds the turn.
5. **The chat's own work goes through a restart.** Every release of a pane (a shutdown, the idle
   reap, a handoff) and every turn's end writes the chat's own task ids to `own-work.json` in the pane's state folder (0600,
   written aside and renamed, never through a link, at most 128 KB read back), and the next brain of
   that session reads it; `stop` removes it. An adopted turn is read for the chat from its first
   read, so a task it started in the restart gap is the chat's too. A teammate's name is not kept that way (anyone can spawn
   one of the same name while nobody reads the pane); an adopted turn carries the teammates too, in
   `adopt-turns.json` (`work`), each with the id of its spawn, taken back only while the transcript
   shows that very spawn open. The task ids are in place before an adopted turn's rows are read again,
   so the end of the chat's task in the restart gap is the chat's; an adopted turn's own spawns are the
   chat's work while it is proven. So the end of the
   chat's own task that joins a later turn, or wakes the agent, is still the chat's after a restart.
6. **No relaunch under running work.** A pane whose launch is out of date (an upgrade changed it, as
   this release's note does) is not launched again while a background task or teammate still runs in
   it, or while its transcript cannot be read to tell: a relaunch would end that work.

## Why

The transcript cannot tell whose a woken turn is in every case, and each guess that was wrong sent a
private answer to a group or lost the chat's. The agent knows which chat started its work, and
`angelia send` with the pane's own token can reach only that chat. Moving the choice to the agent
makes the daemon's rule simple: it forwards only what it typed and can prove, and says nothing else
of the session but one contentless line. The tie to the chat's work is still read, but only to
decide that line, the idle time of the pane and the permission levels between turns; a wrong tie
there costs a line or a question, never words.

## Costs

- The agent must follow the rule. One that answers a woken turn in plain text leaves the chat with
  the waiting line only; the answer is in the Claude app.
- The waiting line can be noise in a chat whose agent wakes often and answers [SILENT] rarely: it is
  rate-limited and can be turned off.
- A live turn the owner types into from the app, or that another session's message or the owner's
  task's end joins, now ends with no answer in the chat (it was delivered before).
- `TUI_WOKEN_NOTE` is part of the launch argv, so an idle pane launched before 0.4.17 is started again
  (with `--resume`) at its next message, as any change to the self prompt does; one with background
  work still running keeps its old launch (and the old note) until that work ends.
- A background turn restored after a restart and taken back with `/resume` has no key here, so its
  answer is held.
- A turn of a person's whose model goes on in a new message after a note Claude Code wrote is now read
  as that person's turn, not as one the hook cannot place: its permission requests go to Claude's own
  dialog instead of the chat; neither approves them at once.
- The hourly caps (`self_per_hour`, 30 for teammates) now apply to agy only (ADR 0017 H).

## Amendment, 0.4.18 (2026-12-02): local commands, and held turns

A slash command the CLI runs by itself (`/restart`, `/status`, `/model`, `/cost`, typed in the pane or
over Remote Control) proves nothing either way. Its output row ends it: the command is no starter, and
the turn stands as it stood before the command's row (none between turns; a turn that runs on, such as
the owner's turn the command was typed into between two rows of one model message, keeps its
starters). A meta row counts as that output only when the CLI's `<local-command-caveat>` row came just
before the command's row (of the newest command, when several wait), since a command's own prompt may
open with the same tag. Inside a running turn (a command typed into it) a meta output row settles
nothing, as 0.4.17 read it: the command stays in the turn (fail closed); a plain output row there
still shows the CLI ran it. With no output row at all, the next row 3 s or more after the command's row
(CMD_GAP_MS) ends it the same way, but only for a command the caveat came before: a skill (no caveat)
may write its prompt later, even after the chat's prompt, so its row stays in the turn until the model
writes. Sooner, the command stays in the turn (fail closed). The chat's next prompt then opens its own
turn, in the Stop hook and in the reader alike.

A command that also queries the model writes its prompt as a meta row right after its output. Only that
shape opens the turn with the command: the very next row after the output, a meta row that is no
output, within CMD_GAP_MS of the command's row. Accepted limits (rare, and never worse than 0.4.17,
checked by a fixed-seed fuzz of the hook in tests/turn-origin-fuzz.test.ts): a command's prompt written
after another row (the chat's prompt, another command) is not tied to the command. A prompt written
later than CMD_GAP_MS, right after the output with no turn open, is tied to no row: it opens a turn
nobody typed for the chat (held), and so does the model's text with no turn open and no row that
started one.

The "ended its turn without an answer" line is for a chat turn proven the chat's that ended with no
text and gave the chat nothing. A turn that ends held or adopted posts other lines or none:
- held, a live turn the daemon typed the chat's message into: "Your message joined other work of the
  agent, so its answer is not shown here. Send it again." (`held-joined`), once per message (kept in
  the state folder, so a restart never repeats it), never for a follow;
- adopted after a restart, ending empty, whose model wrote text that no daemon gave the chat (after
  the last words a reader gave it, `deliveredAt`, carried through each restart): "An answer from
  before the restart may not have reached you. If it did not, send your message again." (`held-lost`);
- adopted, proven the chat's, ending empty, with nothing given to the chat by any daemon (`sent`,
  carried through each restart): the no-answer line;
- any other held or adopted empty end: no line (`held`).
