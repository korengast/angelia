# ADR 0017 — agy again, over ACP, held by Angelia's gate and a macOS sandbox

Status: accepted 2026-11-21. Supersedes the agy half of ADR 0007. Sections A-J are the T0 measurements; "Built" at the end records what the build changed after them.

ADR 0007 removed agy because headless `agy -p` could not deny a single tool and its MCP servers were
machine-wide. `agy acp` (the Agent Client Protocol server agy ships for Zed and JetBrains) changes
both. Everything below was measured on this Mac on 2026-11-21 against **agy 1.5.14** (the initialize
reply: `"agentInfo":{"name":"Antigravity ACP Server","version":"1.5.14"}`; the brief said 1.5.11, agy
updated itself during the day), with the owner's Google login (tier `g1-pro-tier`, Google AI Pro).

Method: a scratch ACP client (`tools/probes/agy/acp.py`), a stdio MCP echo server
(`tools/probes/agy/mcp_echo.py`) and one runner (`tools/probes/agy/probe_t0.py <test>`: modes, settings,
instr, sessions, model, after, image, perf, tools2, sub). Every agy ran as
`/usr/bin/sandbox-exec -p <profile> agy acp --gemini-dir <scratch>/gdir --log-file <scratch>/<tag>-agy.log`,
with the profile from `sandboxProfile()` (`tools/probes/agy/profile.ts --pty`). the owner's `~/.gemini` was never
written. Every log is a JSON line per ACP message.

## A. Sandbox: agy runs under sandbox-exec, and the kernel holds

Profile: `sandboxProfile(['Read(<ws>/secret.txt)'], home, { writable: [ws, gdir, cache], noLaunch: true,
open: [/dev/ptmx literal rw, /dev/ttys prefix rw] })`, plus pi's temp folders (`/private/tmp`, `$TMPDIR`).

- initialize, session/new and a prompt work inside it: "Reply with the single word: pong" -> `pong`.
  The Google login (Keychain), the network and agy's helper processes need nothing opened.
- **One thing had to be opened: the PTY.** Without it every `run_command` fails with
  `Command failed to run: failed to create PTY: operation not permitted.` Opening `/dev/ptmx` (literal)
  and `/dev/ttys*` (prefix) for read+write fixes it (`profile.ts --pty`). Nothing else was needed.
- Denied file via the file tool: `read_file` -> status failed, `failed to access file: stat <ws>/secret.txt:
  operation not permitted`. agy did not ask first (reads inside the workspace never ask), so only the
  kernel stopped it.
- Denied file via the shell (permission approved, so the command really ran): `cat secret.txt; echo rc=$?`
  -> `cat: secret.txt: Operation not permitted` / `rc=1`. `cat notes.txt` in the same session -> `hello`.
- Write outside writable: `write_file ~/.agy-spike-outside.txt` (approved) -> `open ...: operation
  not permitted`; shell `echo hi > ~/.agy-spike-outside2.txt` (approved) -> `zsh:1: operation not
  permitted`, `rc=1`. Neither file exists afterwards. Writes inside ws (`write_file`, then `edit_file`) work.
- agy's own conversation store, `brain/` artifacts and its bundled MCP launcher all live under
  `--gemini-dir`, so that folder must be writable.

So the owner's decision 1 (ship without a sandbox) is not needed: read rules inside the folder can be enforced.

## B. Tool inventory

The agent's own list (asked without tools; MCP servers given): `read_file` (Path, StartLine, EndLine,
ByteOffset), `run_command` (CommandLine, IsDaemon, WaitMsBeforeAsync, toolSummary; in auto mode also
BypassSandbox), `write_file` (Path, Content, Overwrite, Append, ArtifactMetadata), `edit_file` (Path, Target,
Replacement, ArtifactMetadata), `search_web` (query, domain), `manage_task`, `send_message`, `schedule`
(CronExpression, DurationSeconds, Prompt, ...), `invoke_subagent` (Prompt, Model, Role, TypeName, Workspace),
`define_subagent`, `manage_subagents`, `run_workflow` (Script, ScriptPath, Args, Cwd), `swarm`,
`ask_question`, `call_mcp_tool` (ServerName, ToolName, Arguments), `list_resources`, `read_resource`, and one
`mcp_<server>_<tool>` per eagerly loaded MCP tool. **No browser tool and no URL reader** in ACP with this
config (asked to fetch `https://example.com` without the shell, the agent answered `NOTOOL`).

`session/request_permission` carries `toolCall.name`, `title`, `kind`, `rawInput` (the args above) and
`options` that were always exactly `allow_once` / `reject_once` in every run: **`allow_always` never appeared,
and no tool call was ever asked twice** (counted over all logs).

| tool | kind | asks in default mode |
|---|---|---|
| read_file inside the workspace (and inside `--gemini-dir`) | read | never |
| read_file outside (`/etc/hosts`) | read | yes |
| write_file, edit_file (inside or outside) | edit | yes |
| run_command | execute | yes, every command |
| `mcp_<server>_<tool>` | other | yes |
| call_mcp_tool | execute | yes |
| search_web | search | never |
| invoke_subagent | other | never (the subagent's own tools: see H) |

## C. Modes

session/new lists `default`, `accept-edits`, `auto`, `plan`; `session/set_mode {sessionId, modeId}` returns `{}`.
- `plan`: asked to write plan.txt, the agent wrote `implementation_plan.md` under `<gdir>/antigravity-cli/brain/<sid>/`
  (no ask) and asked for approval in text; the workspace was not touched. This is the model obeying the mode, not
  a block Angelia can rely on.
- `accept-edits`: `write_file` inside the workspace ran with no ask; the write outside still asked; `ls` still asked.
- `auto`: `ls` and `rm -f inside.txt` both ran **with no ask** — first in agy's own terminal sandbox, then again
  with `BypassSandbox: true` after its reviewer approved. Angelia must never select auto.
- `default`: every write and command asks.
- `agy acp --mode plan` and `agy acp --settings {}` both exit 1: `flags provided but not defined`.
- settings.json in `<gdir>/antigravity-cli/settings.json` with `allow: command(ls)`, `deny: command(cat)`,
  `read_file(<ws>/notes.txt)`: `ls` still asked, `cat notes.txt` asked and ran when approved, read_file read
  notes.txt. **ACP honours no allow/deny rule.** The gate is Angelia's.

## D. MCP

- `session/new` `mcpServers: [{name, command, args, env: []}]` (ACP stdio shape) works: the server is started
  (`server/discover`, `initialize`, `tools/list`), its tool appears as `mcp_<name>_<tool>` and asks permission.
- **Other sources also load, and must be kept empty by Angelia:**
  - `<gdir>/config/mcp_config.json` (`{"mcpServers":{name:{command,args}}}`): loaded lazily, reached through
    `call_mcp_tool` after the agent reads `<gdir>/antigravity-cli/mcp/<name>/<tool>.json`; asks permission.
  - `<cwd>/.agents/mcp_config.json`: the server process **was started** in every session in that workspace
    (3 starts in mcp.log), though the agent did not list it. A profile folder with this file runs its command.
- the owner's own servers in `~/.gemini/config/mcp_config.json` (notebooks, visualization, context, data-agent-kit)
  did **not** load with `--gemini-dir` (not in any tool list; no process).
- Plugins: `<gdir>/config/config.json` gets `{"plugins":{"swarm":{"enabled":true}}}` on first start; built-in
  skills/plugins are copied to `<gdir>/antigravity-cli/builtin/`. `--include-default-customizations` (default
  true) is the flag that controls them. `~/.agents` does not exist on this Mac; not tested.

## E. Instructions and skills

Measured by markers (a no-tool turn asked to quote every line with MARKER):
- Read: `<gdir>/GEMINI.md` and `<gdir>/config/GEMINI.md` (as `user_global` rules), `<cwd>/AGENTS.md`,
  `<cwd>/GEMINI.md`, **and `AGENTS.md` in the parent folder** of cwd.
- Imports: `@[inc](inc.md)` (Markdown-link form) is expanded; bare `@inc2.md` is **not**; bare `@big.md`
  (240 KB) in GEMINI.md was not either. Size limit not measured (moot: Angelia expands imports itself).
- Skills: `<cwd>/.agents/skills/<name>/SKILL.md` and `<gdir>/config/skills/<name>/SKILL.md` both load, next to
  built-ins (agy-customizations, antigravity-guide, run-workflow, swarm_monitor). Frontmatter `name` +
  `description` as in Claude's SKILL.md; without `name` the folder name is used (changelog 1.5.10).

## F. Sessions

- initialize advertises `loadSession` and `sessionCapabilities: resume, close, load, list, additionalDirectories`.
- session id = a UUID agy mints in session/new; conversations are `<gdir>/antigravity-cli/conversations/<id>.db`,
  so `--gemini-dir` keeps them per profile.
- New process, `session/resume {sessionId, cwd, mcpServers}`: 2.2 s, 2 updates (commands, title), **no replay**;
  the next turn remembered KIWI. `session/load` (same args): 3.8 s, replays the old user/agent chunks (7 updates);
  also remembered.
- `session/close {sessionId}` -> `{}`; a prompt afterwards -> `-32602 Session not found`.
- `session/list {cwd}` lists sessions with id, cwd, title, updatedAt.

## G. Model and effort

- session/new returns `models.availableModels` (ids such as `gemini-4-hydrogen-high`, `-xhigh`, `-medium`,
  `-low`; neon, argon, 3.8 flash, Claude Opus/Sonnet 5.5, gpt-oss) and `currentModelId: gemini-4-neon-high`.
  A `model` field in session/new is ignored.
- `session/set_model {sessionId, modelId: 'gemini-4-hydrogen-high'}` -> `{}` (log: `Switching model ... to:
  Gemini 4 Hydrogen (High)`). An unknown id -> `-32602 Unknown model ID: gemini-9-nope`.
- Effort is also `configOptions` `thought_level` (low/medium/high/xhigh):
  `session/set_config_option {sessionId, configId: 'thought_level', value: 'low'}` switched the model to Hydrogen
  (Low). So the id suffix and thought_level are the same setting; set_model with the suffixed id is enough.

## H. After-turn updates

A turn that started `sleep 25; echo BGDONE` in the background ended with `started`. With no prompt open, 25 s
later the client got the `tool_call_update` (completed) and a new agent message: "The background command
finished (exit code 0) with output: BGDONE". So agy wakes itself; Angelia must deliver such updates (and answer
permission requests) between turns. A subagent started with `invoke_subagent` is killed by closing the session
(the tools2 run closed before it wrote).

Subagents are not gated: `invoke_subagent` itself never asks. In the `sub` run, the subagent called `write_file`
(agy log 18:49:37, `Monitor agy_tool_safety ... unsupported_tool: write_file`). Then for 86 s nothing reached the
client: no `request_permission`, no update, no file. **A subagent's permission request is never surfaced over
ACP, and the subagent hangs.** This fails closed (nothing ungated ran, and the outer sandbox covers subagents
because they run in the same process tree), but the work is lost and a wake-up may never come.

## I. Images, refused turns

- An image block `{type:'image', mimeType:'image/png', data:<base64>}` after the text: a 16x16 red PNG -> `Red`.
- A turn whose only tool was rejected (`ls -la`, reject_once) ends `end_turn` with **empty text**; the same after a
  rejected write in accept-edits. Angelia adds the fallback line.

## J. Latency, memory, exit

- init + session/new: 1.6 s. Five one-word turns: 3.4, 7.6, 3.6, 2.3, 4.9 s. Tool turns 5-25 s.
- RSS: agy 194 MB plus one MCP child 10 MB (205 MB total).
- stderr: 0 lines (logs go to `--log-file`).
- stdin close: exits 0 in 0.3-3 s; no agy process was left.

## Consequences for the build

- **argv:** `/usr/bin/sandbox-exec -p <profile> agy acp --gemini-dir <state>/agy/<profile>` plus `--add-dir <d>`
  per add_dir (agyArgv). No `--log-file`: the probes used one, the build does not, and agy writes nothing to stderr. Never `--dangerously-skip-permissions`; never `--mode`/`--settings` (not
  defined for acp).
- **Sandbox options:** `sandboxProfile(policy.deny, home, { writable: [cwd, ...add_dirs, _common, gemini-dir, cache],
  noLaunch: true, sockets: policy.sockets, open: [{path:'/dev/ptmx', match:'literal', write:true},
  {path:'/dev/ttys', match:'prefix', write:true}] })`, temp folders included.
- **Gate map** (answer each `session/request_permission` from decide(); relay `ask`):
  `read_file` -> `Read(Path)`; `write_file`, `edit_file` -> `Edit(Path)`; `run_command` -> `Bash(CommandLine)`;
  `mcp_<server>_<tool>` -> `mcp__<server>__<tool>`; `call_mcp_tool` -> `mcp__<ServerName>__<ToolName>`; anything
  else (other kinds) -> ask. Answer with `allow_once` or `reject_once` only. Reads inside cwd and `search_web`
  never reach the gate: the sandbox carries Read rules.
- **Modes:** default -> `default`; acceptEdits -> `accept-edits`; plan -> `plan` and the gate rejects every edit
  and command (agy's plan mode is advice only); bypass -> `default` with the gate allowing all but denies. Never `auto`.
- **MCP:** pass the profile's servers in session/new and session/resume as `{name, command, args, env:[{name,value}]}`.
  Write no `<gdir>/config/mcp_config.json`; the launch guard must refuse a `.agents/mcp_config.json` in cwd or
  an add_dir.
- **Instructions:** write the expanded CLAUDE.md as `<cwd>/GEMINI.md` (built: GEMINI.md, because Codex and pi read AGENTS.md), no `@` left in it; keep
  `<gdir>/GEMINI.md` and `<gdir>/config/GEMINI.md` absent; check that no AGENTS.md/GEMINI.md sits in the parent
  folders of a profile (agy reads at least one level up).
- **Skills:** copy or link the profile's skills to `<gdir>/config/skills/<name>/SKILL.md`; consider
  `--include-default-customizations=false` to drop the built-ins (not measured).
- **Resume:** store agy's session id; on a new process `session/resume {sessionId, cwd, mcpServers}`.
- **Model/effort:** after new/resume, `session/set_model {sessionId, modelId: <model>-<effort>}`, default
  `gemini-4-hydrogen-high`; check the id against `availableModels` first.
- **Subagents:** `invoke_subagent`, `define_subagent`, `swarm`, `run_workflow` and `schedule` never ask, so the
  gate cannot stop them, and a subagent's tool requests hang (H). Tell the agent in the instructions not to use
  them; detect them in `tool_call` updates and log them. Check again on every agy update.
- **Between turns:** keep reading the stream after `end_turn`; deliver after-turn messages and gate their permission
  requests; close the session (`session/close`) to stop background work.
- **Empty turn:** after `end_turn` with no text, add the fixed refused-tool line.

## Built (after the measurements)

- **Subagents:** since da93beb Angelia finds a subagent's conversation (`<gdir>/antigravity-cli/conversations/<child>.db`
  names the parent session) and resumes it in the same process; its permission requests then reach the gate. During a
  turn they are asked in the chat; between turns an "ask" is refused. A subagent not found in 10 s gets one line in
  the chat. The generated GEMINI.md tells agy not to use the tools that never ask. Swarm, workflows and schedule stay ungated.
- **Keychain:** closed (the fresh review measured the earlier read-only opening: every command agy ran could list the
  Claude Code and gh items with `security`). agy's keyring library starts `/usr/bin/security`; when that cannot save,
  agy keeps the same JSON in `<gdir>/antigravity-cli/antigravity-oauth-token` and signs in from it. So the daemon,
  outside the sandbox, copies the owner's sign-in (keychain service `gemini`) into that file before each start (only
  when missing or another sign-in), and the sandbox leaves `~/Library/Keychains` closed and refuses to start
  `/usr/bin/security`. Measured 2026-11-21: agy signs in; `security`, a compiled Security.framework helper, python
  ctypes and osascript find no item. What is left: commands agy runs can read agy's own sign-in file.
- **Gemini dir inputs:** the folder is opened again last for agy, so its rules files, MCP config, skills and
  `antigravity-cli/settings.json` are closed to writing after that rule (the sandbox takes the last match), and so is
  `antigravity-cli/builtin/` (measured 2026-11-21, agy 1.5.14: agy makes no such folder in its own gemini dir, starts
  and answers with it closed, and a command cannot create it).
- **What agy remakes itself (agy 1.5.19, measured 2026-11-29 on 1.5.20 in a scratch gemini dir):** on the first
  session/new or session/resume, signed in or not, agy writes `config/.migrated` (an empty migration marker),
  `config/projects/` (its project registry; a project file can carry `settings`: auto_execution_policy,
  shell_setup_script, permission_grants, sandbox_mode, security_plugins) and `antigravity-cli/builtin/` (its
  plugins and skills from its binary, with `.manifest` and `.checksum`), all done before it answers. A file
  changed or added in `builtin/` afterwards is kept: agy compares only the checksum line. Removed, agy extracts
  it again. So the daemon removes `builtin/` and `projects/` (with `bin/`) before a chat's start, the check no
  longer counts them, and `.migrated` passes only as an empty plain file. In the sandbox all three stay closed:
  agy logs that it cannot make them and starts.
- **The removal (review of 0.4.12):** only when no other agy of this daemon runs on the gemini dir (a count per
  folder, from spawn to exit, of chats' agy and history replays); a running one keeps its folders. The history
  replay calls no model and removes nothing. Never by a path through a link: each entry is renamed into
  `.angelia-trash/` in the gemini dir (the daemon's own, closed in the sandbox) as `pending-<name>-<hex>`, with a
  note of the path it came from; the gemini dir, the folder above, the entry and that folder are compared by
  device and inode before and after, and only a move that matches is renamed to `<name>-<hex>`, the one name a
  removal takes. A move that does not match becomes `kept-*`, with its note (and where the folder above led); one
  that cannot be renamed stays `pending-*`, which no sweep removes. Compile, the launch guard and the start
  refuse the profile while a `kept-*` or `pending-*` tree is there, and the line names where it came from.
  An entry written again at once is moved once more, then the start is refused.
- **The removal itself (recheck of 0.4.12):** a detached child the daemon never waits for, run in
  `.angelia-trash/` by the device and inode the daemon checked (a folder or a link put at its path later takes it
  nowhere). Each change runs in the folder that holds the name (`find -execdir`, so a path longer than PATH_MAX
  does not stop it) and on the name itself (`-h`). Folders first: the user flags `uchg` and `uappnd` and an ACL
  off, then the owner's rwx, folders only (find without `-L`; a hard link in the tree to a file elsewhere keeps
  its mode). Then the flags and ACL of links, of files with no second name, and of files whose every name is in
  the tree (counted by inode), then `rm -rf`. A tree it cannot take stays, out of agy's way: a flagged file with
  a second name outside the tree, which a sandboxed agent can make too (a hard link in `bin/` to a file of the
  profile folder, then `chflags uchg`), so at most one such tree per start. The start logs them and check-config
  notes them, with the count, of trees there longer than a minute (a removal that works ends within seconds,
  and a compile in the CLI does not see the daemon's); the start counts them before its own clear hands them to
  a removal again. Above 30 such trees (ten starts in a row; each start moves at most three) the start is
  refused, which caps the folder. A gemini dir where the daemon cannot make its folder, or an entry on another
  volume than it, is said at compile too. A note left without its tree (a stop between the note and the move)
  is removed by the next start.
- **A locked entry (recheck 2 of 0.4.12, M-1):** a sandboxed agent can put `uchg` or an ACL (`deny delete`) on
  `bin/`, which stops the move. On EPERM or EACCES the daemon takes the user flags and the ACL off the entry and
  the folder above it (a short child in that folder, only while both are the device and inode it checked),
  then tries the move once more. If that fails too, the start is refused with a line that names the commands.
  What the daemon cannot take off (a system flag, or a user flag on an entry of another user) is said by
  compile and check-config too.
- **What the removal does not stop (`sandbox: false`):** the clear stops only a file left behind. An agent that
  runs commands as the owner can write `builtin/`, its `.manifest` and `config/projects/` again during agy's
  start-up, after the clear, and agy keeps what it finds. That gives the agent persistence across sessions, not a
  right it did not have. `sandbox: true` closes these folders (`bin/` stays writable and is cleared). After
  session/new or session/resume the daemon logs the files in `builtin/` that agy's own `.manifest` does not name
  (Finder's `.DS_Store` aside): a tripwire, never a refusal, since a planter can write the list too, a listed file
  changed in place passes, and another agy of the profile may be writing the folder right then. `config/projects/`
  is not checked. While any agy of the profile runs in the daemon nothing is cleared, so with sessions that overlap
  a plant lives as long as one of them does.
- **A builtin file changed in place (agy-carry after 0.4.12, M1 rest):** agy's `.checksum` cannot be recomputed, so the
  list check above misses a listed file changed in place. With `sandbox: true` this is moot: `builtin/` is closed,
  agy makes none. With `sandbox: false` a start that clears gets a fresh extraction, so the change lives only in the
  copy a start beside a running agy reuses. The daemon keeps a digest of `builtin/` (every path, its kind and
  content) after the fresh extraction of a start that cleared, and a start that cleared nothing logs a line when
  the copy no longer matches, once per change. A tripwire like the list check: never a refusal, and blind to a change
  made between agy's extraction and the digest, which an agent that runs commands as the owner can time. The digest
  is bounded (5000 entries, 64 MB, read entry by entry; past that it reads "too big", the start that cleared logs
  that once, and a change goes unseen), leaves `.DS_Store` out, and is not taken at all at a start with nothing to
  compare with.
- **antigravity-cli/ by an allowlist (agy-carry after 0.4.12, L4):** the launch check named only the folders agy loads
  from, so a folder a later agy loads from would have passed. Now only what agy writes there as it works passes
  (AGY_CLI_DATA in `src/brain/agy-instructions.ts`). Measured 2026-12-01 on agy 1.5.20: a fresh gemini dir after
  initialize and session/new (no sign-in) holds `brain/`, `builtin/`, `conversation_summaries.db`, `conversations/`,
  `crashes/`, `implicit/`, `installation_id`, `jetski_state.pbtxt` and `log/`; the owner's own agy folder after months
  of signed-in use adds `annotations/`, `cache/`, `cli.log` (a link into `log/`), `history.jsonl`,
  `jetbox_summaries_proto.pb`, `last_check.timestamp`, `plugin_data/`, `presence/`,
  `remote-control-serve-telemetry.json`, `scratch/`, `updater/` and SQLite's `-shm`, `-wal` and `-journal` files.
  Also on the list: the sign-in copy, `settings.json` (checked on its own) and `.DS_Store`, and a sibling temp file
  of any of these as a plain file: agy writes its state by temp file and rename (`jetski_state.pbtxt.<uuid>.tmp`,
  `jetbox_summaries_proto.pb.<uuid>.tmp`), the daemon its sign-in copy (`.<16 hex>.tmp`, removed on a failed copy and before each copy), and a crash leaves
  one. The same holds next to `config/config.json`, `mcp_config.json` and `.migrated`, which agy writes the same way. A
  name the clear or agy reaches under another case (APFS) counts as theirs. Any other name refuses the start; a
  newer agy that writes a new name there needs a newer Angelia. A cost: an agent that writes a new name there stops
  its own profile until the owner removes it. Names the agent may have chosen are shown JSON-quoted in printable
  ASCII, cut at 80 characters, at most ten, then a count, so a planted name cannot put lines into the refusal; so
  are the names of kept trees in `.angelia-trash/`, the path in their note, and builtin names in the start's log.
- **Writes before the check (agy-carry after 0.4.12, L3):** before a sandboxed start the daemon makes
  `config/mcp_config.json`, `config/config.json`, `config/.migrated` and the sign-in copy. Each folder is looked at
  first (lstat: a plain folder, not a link, the gemini dir too); a folder it cannot make (EACCES, ENOSPC) refuses
  the start with its cause. Each file is created never over a name that is there and never through a link at the
  file (O_EXCL, O_NOFOLLOW), and its folder is compared by device and inode just before and just after the open.
  This narrows, and does not close, a race on the folder: node has no openat, so the open goes by the path, and a
  link swapped in at `config/` between the compare and the open gets the file. The compare after the open then logs
  it, and the launch check refuses the start, since `config/` is a link. With a link at any of them before the start
  the daemon writes nothing and the start is refused. The sign-in copy goes the same way into `antigravity-cli/`:
  its temp file by createIn, the rename only while the folder is the one checked (review of agy-carry, L1, L2, L3).
- **The migration marker (agy-carry after 0.4.12, L5):** `config/.migrated` stops agy's one-time migration from
  `antigravity-cli/` into `config/` (migrate.go). Measured 2026-12-01 on agy 1.5.20 with `config/` read-only, as in the
  sandbox: without the marker it runs on every start and logs "failed to create .migrated file"; with an empty marker
  it does not run. agy's other migrations keep their status in `antigravity-cli/` and run once either way. So the
  daemon makes the empty marker before a sandboxed start, as above; the check accepts it only as an empty plain file.
- **One daemon (recheck of 0.4.12, L-4; documented, no lock file):** the count of running agy is the daemon's own.
  `angelia export` replays history in the CLI's process, and an agy that outlived a killed daemon is counted by
  nobody, so a chat start in the daemon may clear under either. Neither is a way in: that export's replay may
  fail and is run again, the orphan agy has no chat to answer, and the clear takes only agy's own copies, which agy
  makes again. A lock file would need the agy's pid and a check against pid reuse, which a stale file gets wrong
  in the unsafe direction for days (no clear at all).
- **~/.gemini:** the owner's whole `~/.gemini` is in an agy profile's floor (its agy has its own folder). A profile on
  another backend keeps it open, as before this backend, since it may run the owner's own agy as a tool. Every
  backend's floor closes `<state>/agy/**` (an agy profile: every other profile's folder there).
- **Bash rules:** pi's gate does not read `Bash(...)` deny rules; agy's gate matches them itself.
- **Model ids:** agy lists only ids with an effort suffix; a bare id gets `-high`.
- **Not supported on agy:** `angelia ask` (no conversation copy).
- **State folder:** closed by default for every backend (docs/security.md): all of `~/.angelia` but the open entries
  (STATE_OPEN: workspace, logs and status, the API socket, cache, agy, installed programs, `data`, `projects`) and what
  the profile is given. `data` and `projects` stay open because profiles read them today; per-profile data rules are a
  later change. A program opens its whole entry; any other named path opens only itself; the state folder named as a
  whole opens nothing (review 3).
- **Daemon reads:** every file the daemon reads from a place the agent can write (the sign-in copy, CLAUDE.md,
  GEMINI.md, the gemini dir config, settings files) is opened non-blocking and read only as a regular file, so a named
  pipe cannot hold the daemon; the agy sandbox also refuses to create one (review 3). A CLAUDE.md that leads to a
  file the profile may not read refuses the start. A link, pipe or empty folder at the sign-in copy is removed, then seeded.
