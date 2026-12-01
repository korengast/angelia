# Changelog

Release notes from 0.4.16 on. Earlier releases are described on their GitHub release pages.

## 0.4.16

tmux mode (`tui: true`): an answer reaches the chat only when Angelia typed the turn and can prove it
([ADR 0018](docs/decisions/0018-woken-turns-agent-posts.md)).

- A turn the agent starts by itself (a background task, subagent or teammate ends or reports, or a
  prompt it scheduled fires) is no longer sent to the chat from the session. The agent posts its
  result itself with `angelia send "$ANGELIA_SESSION_KEY" "<result>"`; every tmux pane is told so at
  launch, and `angelia guide routing` says it too.
- When such a turn was the chat's own work and the agent posted nothing, the chat hears one line with
  no content, that an answer waits in the session: at most once in 30 minutes per chat.
  `woken_line: false` on a profile turns it off.
- Every chat turn is held to the key of what Angelia typed, as an adopted turn was since 0.4.15: a
  turn the owner typed into from the Claude app, or that another session's message, a scheduled
  prompt or the owner's task's end joined, ends with no answer in the chat. The late answer of a turn
  closed on the quiet path, and the answer of a turn Claude Code ran for the chat's untaken messages,
  are held to the same rule.
- A slash command the CLI runs by itself (`/cost`) typed into a running turn no longer holds the
  chat's answer, live or after a restart.
- A restart that adopts a running turn carries the chat's own background tasks and teammates, so the
  end of such a task that joins the adopted turn is still delivered.
- Upgrade note: an idle tmux pane started before 0.4.16 is started again (with `--resume`) at its
  next message, to get the new launch note. `self_per_hour` now applies to agy only.
