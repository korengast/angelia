# ADR 0029 — Approving a permission request from another client, by its digest

Status: accepted 2026-12-29.

## Context

A client other than the chat (a phone app, a page a plugin serves) can show a permission request and answer it.
Two things were missing. The client had only a preview, cut at 600 characters, and an answer named only an id, so
nothing tied the yes to what the person read. And a request waits about ten minutes: a yes given later had no request
left to go to.

## Decision

1. **A digest names the request.** SHA-256, in hex, of `{"input":…,"tool":…}` as canonical JSON: keys sorted by UTF-16
   code unit, no spaces, strings as `JSON.stringify` writes them. It is over the tool's name as the request shows it and
   the WHOLE input. It is on `GET /permissions`, on the `permission` event and in `runtime.permission`. It is computed only
   for a request that is asked, or that a grant may be for.
2. **No whole input, no digest.** A digest over a part would stand for more than one request. Each brain says what the
   whole input is; the reading the permission rules use is not it (agy's leaves out what a write writes). An input with a
   number that JSON does not carry over exactly (`1e400`, an integer past 2^53, `-0`) has none either: two requests would
   share one digest. A fraction with more digits than a double holds cannot be told once it is read.

   | CLI | Whole input | No digest |
   |---|---|---|
   | Claude Code, print and tmux | the tool's input, from the control request or the permission hook | a dialog read off the screen |
   | Codex | all params of the approval without its ids, its times and the model's `reason` (command, folder, access on top); the folder from the command's item when the params have none; for a file change, its item's diffs. An item is this thread's only, as Codex last told it | a request for more access, which is shown as a description; terminal input; no command or no folder named; a file change whose item was not seen, is empty or has no diff; another thread's or turn's request; the older protocol's requests |
   | agy | `rawInput` of `run_command`, `write_file`, `edit_file` and `call_mcp_tool`, without `toolSummary` (the model's words about it), and of `mcp_*`, whole (its fields are the tool's own arguments), when the fields that say what runs are there (ADR 0017 B) | any other tool; an empty `rawInput` |
   | grok | `rawInput` of a shell command | any other tool: its `rawInput` can be the same for two files |
   | pi | the tool's input | an input that does not parse |

   The table is assumed, not measured for this decision: it is read from the stand-ins in `tests/`, whose shapes were copied from
   codex-cli 0.157.0, agy 1.5.14, grok 1.0.30 and pi 0.86.1, and (tmux mode) Claude Code 2.1.332. The folder in Codex's params or
   item, and which of its fields differ each time, were not in those copies.
3. **The input object goes to a plugin in the process, on request.** `runtime.permission(key, id)` gives a copy of it. Over 256 KB
   (as canonical JSON) it is not kept: `inputTooLarge: true`, and the digest stays. No event and no API answer has the object, but
   this keeps nothing secret: `preview` and `detail` are a text rendering of the request, which may be cut, and they stay in
   events and in `GET /permissions`, because a person approves by them. A plugin's `onBrainEvent` gets `request`, the rules' reading
   (for Claude Code the whole input), as before, but in a copy, one for all hooks. In print mode an allow runs a copy taken when the
   request came, so nothing a plugin holds can change what runs after the digest was made. **This is a change for plugins:** one that
   rewrote `event.request.input` in `onBrainEvent`, or the row in `onStreamRow`, to change what the levels read or what an allow
   runs, now has no effect, and gets no error.
4. **An answer can be bound to the digest.** With `digest`, `POST /permission` and the orchestrator take only a whole id whose
   open request has that digest; else `409`, and nothing is answered. The brains take whole ids only, so a request the CLI let go of
   never passes the yes to one whose longer id begins the same. Without a digest an answer may still name a request by the start of
   its id: the orchestrator finds the one the chat was asked, and gives the brain that id. For a plugin
   (`runtime.answerPermission`) it is required, which only guards against answering another request: the plugin can read the
   digest itself. So its answer is recorded as the plugin's (`plugin <id>` in `/log`, in the chat's line and in the turn's origin;
   in the event `by: app`, a value every client knows, with the plugin's id in `plugin`), never as the owner's. An allow counts
   against the daily cap, and is no yes toward an "always" rule. The cap does not stop such an answer. Requests of one turn are
   joined to one question when the rules read them the same, as before, and only if both have a digest and the two are equal: one yes
   never reaches a request that differs where the rules do not look. So some that were joined before are now asked one by one: the
   same Codex command with another folder or access, or with no folder named, an agy command with another `WaitMsBeforeAsync`, two
   agy writes to one file. The model's words (`reason`, `toolSummary` but in `mcp_*`) do not part them. A whole id
   now names its own request also when another open id begins with it (`call_1`, `call_10`), for every caller, with a digest or without; before, that was ambiguous and
   answered nothing.
5. **A late yes is a one-use grant on a new turn.** `runtime.turn(key, text, { grant: { digest, tool } })`. The first request
   of that turn with that digest and tool is allowed with no line in the chat, and the decision log names the plugin.
   - **Only for a request this chat had.** The core keeps, per chat, the digests of requests that nobody answered: denied by our own
     timeout, or waiting as a print-mode CLI died. One that a tmux pane still asks as its turn ends is not kept, nor one the CLI let
     go of: its own dialog may be answered later, or was. The grant is refused, and no turn starts, unless its digest is there with
     the same tool, less than 24 hours old, with the chat's profile, folder, permission levels, `late_yes` and session as they were.
     Any answer to the same request, a use, a change of the chat's session (`/new`, `/resume`), of its role or of the rules ends it,
     also there and back, and also between the giving and the use. At most 20 a chat, in memory: after a restart a late yes finds
     nothing, and the chat is asked.
   - **In tmux mode the session itself must show the timeout's no.** The pane's dialog is open until the hook hands that no over, a
     quarter of a second or so, and an answer there in that time ends the hook without a trace. So as the turn starts the transcript is read:
     the last call of exactly this request must have ended with the words of the timeout's no. A no through a plugin has other
     words, which name the plugin. Else the grant is not used and the chat is asked.
     A subagent's call is in a file of its own, so it never has one.
   - **Only on Claude Code**, print and tmux: only it tells what background work is open (`grantBlock`). Elsewhere it is refused.
   - **Only for the tools the profile names in `late_yes`** (exact names, none by default; the owner accepts a change to it, as to
     every permission key). A digest does not say what the call works on by then: the folder the session's shell is in, the page a
     browser is on, what an MCP server did meanwhile. Only the owner can say that a tool does the same later. Tools that run
     commands are refused also when named, and `check-config` says so: `rm -rf build` asked in one folder and allowed after a `cd`
     would run in another. So are the file tools with a path that is not absolute. A late yes to any of these is a message to the
     agent, which asks again.
   - It is kept in the options of that one turn and nowhere else, so another turn has nothing to find. It is gone when used,
     when the turn ends, when the turn is tried again (an API error, a relaunch, a fresh session, a role change), on `/stop` and
     `/new`, and at a restart (a turn the next daemon takes back has none).
   - A turn with a grant is never typed into a running turn, also with `midturn: true`: that turn is somebody else's. A message typed into its
     own turn voids it. It is refused with `fromAgent` or `fromKey`: such a turn is not the owner's.
   - It takes the place of the owner's yes only, so it counts only where the levels ask. A refusal stays one. The daily cap
     and the cap in one turn count it, and past them the chat is asked.
   - The first match uses it up, whatever is then decided.
   - When background work is open in the session as the turn starts, or as the request comes, the grant is not used and the chat is
     asked: a subagent of that work can ask in the middle of this turn, and the CLIs do not say whose request it is. At the start a
     task counts however old it is, not only for the 12 hours that keep a session from being reaped; in tmux mode the whole transcript
     is read for that, once, in parts, and only for a turn with a grant.
   - The plugin's name comes from the registry, never from what the plugin passes, and it must be on for the chat when the grant is
     given and when it is used. A chat that moved to another profile meanwhile is asked.
6. **`permission`, `answerPermission` and `grant` work only where the plugin is on**, as its turn hooks do.
7. **An answer says how many it is for.** Identical requests of one turn are joined to one question, up to four in all, and one
   answer goes to all of them. The chat was told how many; a client was not, so its card showed one. Now `count` (1 or more) is in
   `runtime.permission`, on `GET /permissions` and on the `permission` event, and the event `permission-count` tells a change: one
   more was joined, or a joined one ended by its own clock or, in a turn, in its own dialog. One that the CLI lets go of without a
   word, or that its dialog answers between turns, sends no event; the count is right all the same whenever it is read. A yes by
   digest can carry the count its client showed. When it covers more by now, nothing is answered: a plugin gets
   `{ ok: false, reason: 'count', count }`, a client of the API a `409` with `count`. When it covers fewer, it is taken: no more
   runs than was shown. **A no is for all of them, however many**, and a count given with it is not looked at: nothing runs by a no,
   and an agent that asks again must not be able to hold it back. The count is read in the same step that answers the
   request and those joined to it, so none can join in between; a copy that comes after it is a request of its own.
   **An older caller that gives no count works as before:** its answer goes to all of them, however many, and `answerPermission`
   gives it true or false. The feature is `permission-count`. A late yes (5) is for one: the grant is used by the first copy, and
   the next one is asked.
8. **The chat hears of an answer from a client between turns too**, when the request's line had gone to the chat.

A client checks for `permission-digest` first, in `features` of `/healthz` or of the plugin API. An older daemon ignores
the `digest` field and would answer by the id alone.

## Consequences

- The input includes what the model wrote about the call (a `WebFetch` prompt, a `description`), but not Codex's `reason` or agy's
  `toolSummary`. When the agent words it another way in the new turn, the digest differs and the chat is asked. The text of the turn
  should give the agent the exact input.
- A chat with a background task always open (a dev server) gets no use of grants. In tmux mode the same holds for a task whose end
  the transcript never got, until `/new`; in print mode for one open for more than 12 hours, until the CLI is started again.
- A symbolic link in a file's path can still change between the request and the later yes, and so can whatever an MCP tool named in
  `late_yes` works on.
- The core trusts the plugin that the owner said yes. A plugin is the owner's own code in the daemon and holds the owner's token.

## Not proven yet

Tests use stand-ins for every CLI. That the transcript has the words of a hook's no as the call's result was seen for print mode's
own no (Claude Code 2.1.329), not for the hook's; were it otherwise, a grant in tmux mode would never be used. Not checked: whether a real agent repeats a request exactly when it is given the input.
Whether agy or Codex add new fields that differ each time is not known; such a field would only make a digest differ.
