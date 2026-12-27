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
3. **The yes is a daemon-held one, and names the list** (ADR 0024). The list waits in the notify book as a request of
   its own kind, as a new profile does (ADR 0027), with its expiry and ledger. But a bare `yes` never answers it, whoever
   asked and however long it was there: an agent chooses when its list arrives, so a yes to any other question
   could land on it. Only a reply to the list, or `yes <id>`; a bare one goes to the agent, and the chat is told how. So
   an agent's request needs none of the turn conditions a notify request has: they guard the bare word, and the
   person who names the list has it before them.
   - *The list is one message.* A second one would start with a value, which an agent may have written. A longer list is
     refused, with `angelia accept --check` on the host as the way. A value over 120 characters keeps its start and
     the count of what is left out, and the head of the list then says that it is not whole.
   - *Nothing in it hides or poses.* Characters that do not show, the marks and signs of Angelia's own lines, runs
     of spaces, the odd letters of a word in two alphabets, and a word of another alphabet that reads as a name in the table
     are written out as codes. Any other name stays as it is, in any script.
   - *It is for three exact tables*: the SHA-256 of the running, the accepted and the new one, with the maps in one
     order. An edit in between, of a free field too, or another yes that came first, refuses it, and the list is shown again.
   - *One list at a time in a chat.* An agent's request never takes the place of one that waits. An owner's second
     `/reload` does, says which one is over, and the ledger has it as `superseded`.
   - `/reload` is for the owners `/restart` is for, and who answers must still be one. In a group that others read (or
     whose people the platform cannot tell), the list goes to that owner's own chat; with none, it is refused.
4. **An agent asks, and never answers.** `angelia reload` goes to `POST /reload` with the agent's own token.
   - With no yes: the free fields (accepted.ts) of its own profile and its own chat's route, and what an owner accepted
     on the host. Free fields of `defaults`, another profile or another route need a yes, since one of them can stop or
     redirect every other chat. An owner is told in their own chat when it was more than its own free fields.
   - Otherwise the list goes where only owners read: the asking chat if it is an owner's DM, or a group of owners in a
     turn of one of them; else an owner's DM. "Owner" is `instanceOwner`: `onboard.owners`, or an owner the chat's
     own route names, as for `/always` and `/role`. `/restart confirm` reaches as far.
   - The agent hears what came of it, and for a restart the fields with every name left out. That edits wait at all
     is not hidden from it. A customer or isolated profile may not ask.
   - For each asker 20 calls and 3 lists an hour, and none for an hour after an owner's no to a list it asked for,
     whatever a new list would say; kept through a restart. There is no limit over all askers, which one of them could use up.
     An owner's own `/reload` is never refused by these.
   - A terminal has no more say than an agent: its way to accept is `angelia accept`. The list is never given to a
     chat's agent at its next turn.
5. **All or nothing on disk.** Under the table's and the compile's lock: compare, compile the touched profiles, add the
   new profiles' folders to every other profile's deny rules, write the accepted copy, then fill the same config objects in
   memory. A failure before that last step puts back every file, link and folder a compile of any CLI writes, still
   under the lock and through no link; if one cannot be, the chat hears that something is half done. There is no wait
   inside, so no message is handled between two steps.
   - *Files in the way hold up nothing but a pure gift.* An agent can put a file in the way of its own compile. When
     anything in the table may take something from anyone, the whole table is taken all the same. "May take" is every change but a
     new profile, route or capability, a list that only grew (`capabilities`, `add_dirs`, `owners`, `allow_from`,
     `answer_from`, `accept_from`, `agent_commands`), a `deny` or `except` that only shrank, `shell`, `chrome`,
     `unsafe_ok` or `shared_write` turned on, `connectors: all`, and the model, effort and router. So `/sh`, the permission levels, an owner, a chat
     that moves or a route that goes are never held up. A profile whose files could not be compiled is then closed: its session ends as any does,
     and its start guard refuses a new one until a compile works. That is so when a launch field of it changed, or its files are not what
     the table asks for. When neither is so, it goes on, and the log names the files. This keeps "the whole table or nothing": what lags is one
     profile's files, and nothing runs on them. A table that only gives is refused, with nothing taken.
   - *Another profile whose deny rules cannot be written* is named, and its own next start is refused without them.
   - *A profile with anything running is not compiled* (found live, 2026-12-27): on Linux, while a sandboxed command of
     Claude Code runs, its sandbox has an empty file in the profile's folder at each protected path that is not
     there (`.mcp.json`, `.claude/settings.local.json` among them), gone when the command ends. "Running" is the
     question an old session's end asks: a chat's or a job's turn, a turn in the background, a pane or CLI busy by
     itself, background work, an old session not ended yet (its mark with a pane is kept over a restart, soft or
     hard), a pane of the profile that no brain holds (as a restart leaves them) with its screen busy or a task open
     in its transcript, or one that cannot be read; each counts for the profile it was started for, not the chat's
     route now. A chat's turn that has not passed its launch guard runs nothing yet, so two chats that start together
     do not hold each other up. It is asked before the list and again under the compile lock, per profile, when the
     table is applied. This waiting is for Claude Code on Linux, where the empty files are: another CLI, and macOS,
     are compiled at once, as before. An empty file of those two names holds any profile. Only a plan that would work
     waits: one that fails is refused or closed as above, busy or not. Its guard is marked waiting, and closed too
     when its own change or plan takes something, by the same rule as for a profile not busy (only a deny that is gone
     takes nothing); else it starts on its old files, and its sessions keep their background work. The turn goes on,
     and the table goes live. It is compiled only when nothing of it runs and no such empty file is in its folder,
     asked again under the compile lock just before: at the end of each of its turns, jobs, background turns and old
     sessions, at a chat's own start, at the daemon's start once the old sessions are read, and at the minute sweep
     (each with one try again 5 s later); never from `angelia ask`, a memory one-shot or a `session: new` job, which
     are refused or run as the guard says. A failure puts every file back; the put-back never removes or makes an
     empty file of those two names. Once compiled, the profile's sessions started on its old files end when idle,
     as for a table that takes nothing, and open again on the new ones. A message refused while something of it runs
     hears at once to send it again in a moment; after a compile that was tried and failed, or with the empty file
     in the way and nothing running, it hears the fixed "not started, the owner can fix it" line. An owner hears it
     once per closing (a closing clears the mark), only when a compile was tried and failed for another reason, or
     when the empty file is still there and nothing of it runs: the line names the file and how to check that no
     process works in the folder first. The reply says it takes the new settings once nothing of it runs, or at its
     next start; "compile on the host" stays for a real failure. An empty file of those two names reads as none, in
     the compile, the launch check and `/role`; an empty `settings.json` or record is still an error. No compile
     writes into, renames over or removes one, whoever runs it: a plan that must write it has a conflict that says to
     remove it if no command of the profile runs. A strict profile whose `.mcp.json` is empty or missing does not
     start (the launch check: ".mcp.json is gone"; its compile then meets that conflict while the file is empty);
     where the launch flags are made all the same, from a record from before connectors too and on every platform,
     they stay strict, with no server.
   - *Who removes an empty file left behind* (measured 2026-12-28, Claude Code 2.1.329 on Linux, `claude -p --model
     haiku` in folders of our own, one foreground sandboxed command each). SIGTERM to the CLI or to its process
     group, and SIGHUP to its group (a tmux pane that is ended), let Claude Code remove every empty file within 5 s,
     and the command ended too. SIGKILL left all of them, with nothing running. The daemon ends a CLI with EOF, then
     SIGTERM, and SIGKILL only when that did not work; so files are left only after such a SIGKILL, a daemon or a
     machine that was killed, or a `claude` outside Angelia. The daemon removes none of them: it cannot tell in a
     few lines that a file is not the owner's own or a live sandbox's. The owner's line above is the way out.
6. **A session is opened again only where the CLI holds the change**, at the end of its turn, with the same
   conversation. A turn is never cut. Fields the daemon reads itself (`permissions`, `shell`, `allow_from`, limits,
   ...) need no new session, but for a customer profile's `permissions`, which choose its tools at launch.
7. **What is taken away binds at once in the daemon.** Routing, owners, `allow_from`, `/sh`, `answer_from`: at the
   next message. Permission levels: at the next request of a running turn, and a request that waits and is refused now is
   answered no. A waiting message is looked at again when its turn starts: its sender may not be heard any more. In a chat
   that lost its route or went to another profile, every request of the old agent's running turn is refused, what it had
   queued there is dropped, and its API token is void. The token named the chat only, so it would have opened the
   chat for the new profile's name. It now has a counter for each chat (`kept/chat-epochs.json`) that rises when the
   chat moves or its route goes, by `/reload` or by a restart. The counter 0 gives the token of the versions before, so panes that
   outlive an update keep a working one. A damaged file, a missing one, or an older
   copy of it voids every token rather than bring one back: a mark beside the accepted table says that it was there and how
   far it was. With neither file nor mark (a version before this) every token stays. A job reads the counters once, as it starts, so one at work
   while its chat moves posts nothing there; one that starts later is refused by the table. Lines posted in the chat for the
   old profile are dropped, so the new agent does not read them.
8. **Background work goes with a session that may have lost a right**, and the chat is told. ADR 0018 keeps a pane
   with open tasks; kept here, it would hold removed rights for hours. A change that only gives (a capability or folder
   added, a deny taken off), or is no right (`model`, `effort`, `router`), keeps the session until that work ends. Which
   ones only give is an allow-list too. A tmux session at work with no turn of the chat's (the agent woke, the owner
   types in the Claude app), or a print-mode CLI in a turn of its own after a background task's end, is not cut: it is
   looked at each minute, and a message for the chat waits up to 10 minutes for it, then is given back. `/stop` ends
   it. The reply and `/status` say which sessions are still on the old settings.
   **The limit:** an agent decides when its turn ends, so one that never lets it end keeps the rights it was started
   with, however long. That is the price of never cutting a turn (the owner's decision, 2026-12-25). What there is instead: after
   10 minutes, and then each hour, an owner hears which session in which chat it is, and how to end it.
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
- An owner's `/reload` takes changes that grant nothing without asking, as `/restart` does, and the reply names each. Such a field can still
  hurt (`turn_stall_minutes: 0.01` stops every quiet turn). The schema gets no new minimums: they would refuse tables that load today.
- An agent can hold up a `/reload`, not a removal for good: by a live `<table>.lock` beside the table (the lock is every
  writer's, `angelia` commands included, so it is not moved for this), or by an edit that needs a restart left in the
  file. `/restart confirm` takes neither into account.
- A pane that never comes back to its prompt (a dialog nobody answers) keeps its old settings until `/stop`.

## Not covered

Files that Angelia writes while a sandboxed command of another chat of the same profile runs, and the floor refresh: they may still write where the sandbox has its empty files. A `claude` the owner runs in the folder outside Angelia is seen only by its empty files, and one Angelia ended with SIGKILL leaves them for the owner to remove. A print-mode CLI that outlived a killed daemon is not seen at all. Not measured: tmux mode, a command in the background.

## Not proven yet

Tests run the real orchestrator, the compile, the API, a daemon with no platform and a real tmux server, with scripts in place of Claude Code
and a fake platform. Not checked: a real Claude Code pane on a live instance, and codex, grok, pi and agy sessions
(they end and resume by the same calls `/model` uses).
That print-mode Claude Code starts a turn by itself on a background task's end is taken from what the code already
assumed (turn origin), not measured here; if it does not, a session waits a few seconds more, and nothing else.
