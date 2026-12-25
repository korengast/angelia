# ADR 0028 — A changed routing table with no daemon restart

Status: accepted 2026-12-25.

## Context

The daemon read `routing.yaml` only at its start, so an edit of one profile restarted every chat. The daemon's
own writers (`/backend`, `/always`, `/role`, onboarding, connect, plugin settings) already change the config in
memory, each for its own field. This does it for the owner's own edits.

## Decision

1. **An allow-list decides what may go in live** (`classifyTable`, src/instance/live-table.ts). A field is on it when
   the code reads it from the daemon's config at the moment of use. A field not on it, one a later version adds
   included, needs a restart. A test names every key of the schema, so a new one fails until somebody decides.

   | Live | Restart |
   |---|---|
   | `profiles.*`: a new or removed profile, and every field but the ones beside | `role` (the session map and the files of a customer; `/role customer` is the live way), `cwd` (the folder of sessions, jobs and memory) |
   | `routes.*`: a new, removed or changed route, all fields | |
   | `capabilities.*` | one that brings in or takes out the name of a secret (`env:`): those names are kept from every agent and from the tmux server at the start, and the values are read then |
   | `plugins` on a profile or route, for a plugin that is loaded and stays on somewhere | a plugin turned on for the first time, or off everywhere: its code is loaded at the start |
   | `onboard` | `owners`, `turn_origin`, `whatsapp`, `telegram`, `plugins` |
   | `defaults`: the ones read at use (`unmatched`, the limits, the idle, stall and retry times, `memory`, `language`, `handoff`, `capabilities`, `deny`, `connectors`, the CLI defaults) | `defaults`: `role`, `private_paths`, `notify`, `session_brief`, `hold_unmatched_minutes`, `max_out_per_min`, `permission_timeout_minutes`, `platform_down_alert_minutes`, `daemon_down_alert_minutes` (copied at the start) |

   `turn_origin.owners` is read at use too, but a session counts as clean by who was an owner when each message
   came, so taking one out live would leave a session clean that is not. It stays with the restart.
2. **The whole table or nothing.** With one change that needs a restart in it, nothing is taken, and the chat gets
   that change and its field. Taking the live half would leave a table that is neither the accepted nor the running one, and
   every writer that builds on the accepted table would have to know about the third.
3. **The yes is a daemon-held one** (ADR 0024). The list waits in the notify book as a request of its own kind, as
   a new profile does (ADR 0027): the same person rule, answers, expiry and ledger. How to answer comes first, and the
   changes last, each line marked, since a value may be an agent's text. Characters that do not show are written out.
   The request holds a fingerprint of the running, the accepted and the new table, whole. An edit in between, of a
   free field too, or another yes that came first, refuses it, and the list is shown again. `/reload` is for the
   owners `/restart` is for, and who answers must still be one.
4. **An agent asks, and never answers.** `angelia reload` goes to `POST /reload` with the agent's own token. Changes
   that grant nothing (accepted.ts, the free fields), or that the owner accepted on the host, go in at once. For
   others the list is posted where only owners of the instance read: the asking chat if it is an owner's DM, or a
   group of owners in a turn of one of them; else an owner's DM. The agent hears whether it was asked, and for a
   restart the fields with no name and no value. At most 6 lists an hour, and none for an hour for a table the
   owner refused. A customer or isolated profile may not ask. A terminal has no more say than an agent: its way to accept is `angelia accept`.
   The list is not kept among the lines posted into the chat, so no agent reads it at its next turn.
5. **All or nothing on disk.** Under the table's lock: compare, compile the touched profiles, add the new profiles'
   folders to every other profile's deny rules, write the accepted copy, then fill the same config objects in memory. A
   failure before that last step puts every file back byte for byte. There is no wait inside, so no message is
   handled between two steps.
6. **A session is opened again only where the CLI holds the change**, at the end of its turn, with the same
   conversation. A turn is never cut. Fields the daemon reads itself (`permissions`, `shell`, `allow_from`, limits,
   ...) need no new session, but for a customer profile's `permissions`, which choose its tools at launch.
7. **What is taken away binds at once in the daemon.** Routing, owners, `allow_from`, `/sh`, `answer_from`: at the
   next message. Permission levels: at the next request of a running turn, and a request that waits and is refused now is
   answered no. A waiting message is looked at again when its turn starts: its sender may not be heard any more. In a chat
   that lost its route or went to another profile, every request of the old agent's running turn is refused, and
   its API token opens nothing until that session is gone, since the token names the chat, not the profile.
8. **Background work goes with a session that may have lost a right**, and the chat is told. ADR 0018 keeps a pane
   with open tasks; kept here, it would hold removed rights for hours. A change that only gives (a capability or folder
   added, a deny taken off), or is no right (`model`, `effort`, `router`), keeps the session until that work ends. Which
   ones only give is an allow-list too. A tmux session at work with no turn of the chat's (the agent woke, the owner
   types in the Claude app) is not cut: it is looked at each minute, and a message for the chat waits up to
   10 minutes for it, then is given back. `/stop` ends it. The reply and `/status` say which sessions are still on the old settings.
9. **A daemon stop does not lose it.** Panes outlive the daemon, so the ones with removed rights are in
   `kept/old-sessions.json`, and the next daemon ends them.
10. **No file watcher.** Taking a table is somebody's act.

## Consequences

- `/restart` is as it was, and takes every kind of change. It is still the only way for a new version of the code.
- Compiling is part of the yes: `/restart confirm` still leaves it to `angelia compile --write`.
- A session of a job (`session: new`), a question (`angelia ask`) and a turn in the background (a handoff) end by
  themselves; until then they hold what they were launched with. Their requests are held to the new levels, but for a question, which has none.
- A removed profile's job timers stay until `angelia jobs remove`; each run fails, as after a restart. A removed profile's name
  stays in the others' deny rules until their next compile.
- A pane that never comes back to its prompt (a dialog nobody answers) keeps its old settings until `/stop`.

## Not proven yet

Tests run the real orchestrator, the compile, the API, a daemon with no platform and a real tmux server, with scripts in place of Claude Code
and a fake platform. Not checked: a real Claude Code pane on a live instance, and codex, grok, pi and agy sessions
(they end and resume by the same calls `/model` uses).
