# ADR 0016 — A profile's agent changes its own jobs, through the daemon

Status: accepted 2026-11-07; amended by [ADR 0021](0021-jobs-linux-tools-askers.md) (Linux timers, who may ask, tools, a job's own session; a job's turn now goes with the owner's token and says whether its agent wrote it); amended 2027-01-01: `chat_token`, a field of a job that only the owner sets, edits and removes (below).

## Context

`angelia-jobs.yaml` is one of the files that decide what runs next (`LAUNCH_FILES` in
`capabilities/compile.ts`), so every agent's file tools are denied it, and an agent that wanted a
reminder or a daily report asked the profile that keeps the instance to add it. The owner wants each
profile to own its jobs. Lifting the deny is not the answer: a job runs later, with no message from
anyone; many Claude Code profiles are not sandboxed; and an agent talked into it by a message could
plant a command that runs every minute, unasked, for weeks.

## Decision

- **A checked path, like the watches.** `angelia jobs add|edit|rm <job>` posts to `POST /job` on the
  loopback API with the agent's own chat token and its chat (`ANGELIA_SESSION_KEY`). The job is
  that chat's profile's; its `chat:` must be one routed to that profile. The file stays in
  `LAUNCH_FILES`, denied to the file tools.
- **The daemon writes, not the agent.** The daemon (the owner's process) reads the request, checks
  it, writes the file (aside, then renamed; the owner's comments kept), installs or unloads that one
  job's timer, posts the lines, and commits the file. The agent's process gets no way to write a
  plist: a sandboxed agent cannot reach launchd or `~/Library/LaunchAgents` at all, and one that is
  not must not gain a route to a timer of its own choosing. The plist is built from the definition
  the daemon just checked, with the pin of the very file it wrote. Only the job that changed is
  installed, not the profile's whole file: a file changed behind the daemon's back (a shell write on
  an unsandboxed profile) is not installed along with it, and `angelia jobs` still shows it out of
  step. The launchd call blocks the daemon's loop for the few milliseconds `launchctl` takes.
- **Limits, in the table** (`profiles.<p>.jobs`, which needs the owner's accept like any table
  change). Starts a day, per profile: all the jobs the agent wrote (`by: agent`, enabled) of one
  kind together, the one being written included and its old form not, never the owner's own jobs.
  A cap per job would leave the profile unbounded (fifty jobs of three turns). `turn_runs_per_day` 3 (every turn is a model run the owner pays
  for; 3 means `every: 8h` or longer), `send_runs_per_day` 24 (a fixed line more than hourly is
  noise in a chat other people read), `run_runs_per_day` 288 (every 5 minutes; a script posts only
  what it prints). An interval counts as a day over it, rounded up; a cron schedule counts the
  minutes it fires on its busiest date of a 28-year calendar, a day-of-month and a weekday together
  counting as either; a one-time `at:` job of any kind counts once on its own date (the busiest
  date of them is checked beside the recurring jobs of its kind: ten one-time turns on one day are
  ten model runs, and a flood of one-time sends meets the send cap), and a one-time job that is done or passed counts neither toward
  a cap nor toward `agent_jobs_max`; an `at:` already past is refused on add and on an edit that
  keeps it. A `turn:` or `send:` text: 4000 characters, no control characters, a `turn:`
  never starting with `/`, a `MEDIA:` line in `send:` held to the profile's deny rules as the
  agent's own send would be. A `run:` line: `<python3 [-I -u -B]|node|bash|sh> scripts/<file>
  [plain arguments]`, or the same after `cd scripts && ` (the shape most jobs already have); every
  word plain (no quotes, `$`, globs, redirection, `;`, `&`, `|`, `~`, `..`, absolute paths); the
  script a file inside the profile's own `scripts/` after every link, the folder itself no link out
  of the profile; at most 3600 seconds; `shell: true` as for any `run:`. `agent_edit` (default: off,
  for every profile; the owner turns it on per profile) opens the path, and is checked again at every
  run: turned off (or the profile given `shared_write`), the jobs the agent wrote stop running. `agent_jobs_max` 10: the jobs the agent wrote,
  enabled or not. 12 changes an hour per profile, counted for an agent's token only, answered 429
  with the wait; an edit that would change neither the definition nor the timer is refused before
  anything else happens. A job name starts with a letter or `_` and is not `true`, `false` or `null`
  in any case, so YAML keeps it as text and the daemon finds it again; `every:` is above 0 (for
  every job).
- **No new power from a `run:`.** A `run:` the agent writes is taken only when the job can do
  nothing the agent cannot already do without a yes: the profile's jobs are sandboxed (any chat of
  the profile is, so every `run:` job runs in the sandbox, `profileJobSandboxed`, ADR 0019 point 7),
  or every chat of the profile is Claude Code in `bypassPermissions`, which already runs any command
  unasked (a route on another CLI, or one that asks first, takes that away). A Claude Code agent in `acceptEdits` writes a script without a prompt but asks
  before running it; a timer would run it unasked. `run_unsandboxed: true` is the owner's opt-in.
- **The pin covers the script.** It already did for every job (`jobPin`, a hash of the definition
  and of the scripts in the profile folder it names). For a job the agent writes, the daemon checks
  that the script its `run:` names is among the pinned ones (a file named from inside `scripts/`
  without an extension is not, and is refused), and a run takes only the full pin, never the
  definition-only hash a timer from before scripts were pinned may carry. A rewritten script stops
  the job until it is edited, and told, again.
- **Marked, and held at every run.** The daemon writes `by: agent` on such a job. At a run
  (`runJob`), a marked job is checked against the limits of the table as it is then (the owner may
  lower one later), the sum over the profile's marked jobs and the job count included, and its `send:` and `turn:` go with the chat's own token: `MEDIA:` lines held to
  the profile's rules, the prompt labelled as the chat's agent and never as the owner's scheduled
  prompt. A marked `run:` gets the chat's token in its environment too, sandboxed or not.
- **Told, or not done.** Every add, edit and remove posts one line in the owner's chat
  (`defaults.handoff`: a chat, or a profile with one chat), in the chat that asked, and in the job's
  chat (and the chat it left) when that is another chat of the profile, as Angelia's own line, which
  each agent reads at its next turn (ADR 0015). What the agent wrote is quoted on one line in «…»,
  white space folded and its quote marks replaced, marked "(the agent's words)", and only its first
  150 characters (`angelia jobs show <profile> <job>` shows all, and the line names it): agent text must not pass for more of Angelia's line or
  start a line of its own. The file is written, the owner's line goes next, and only then is the
  timer installed, so a job due at once never runs before the owner is told. When the line cannot be
  posted within 20 seconds (a platform that is down is otherwise tried again for minutes), the file
  is put back (unless the owner changed it meanwhile) and the request fails (502). A line that goes out after that is followed by one saying the
  change was not made. No owner's chat in the table: an agent's change is refused.
  A line to the profile's chat that fails, and a commit that fails, are returned as warnings: the
  change stands, and the CLI exits 1.
- **The owner's jobs in the profile's file are the profile's too.** The owner asked that each
  profile own its jobs, and sees each change: an agent may edit and remove any job in its own
  profile's file, the owner's included, except one with `chat_token: true` (added later: a `run:` whose
  command gets its chat's token because the owner said so; only the owner sets, edits or removes it,
  since a removal and an add would take the job over under its name). An edit of an owner's job marks it `by: agent`, and the
  result must pass the limits like any job the agent writes.
- **The keeper's file is the owner's.** The profile with `shared_write` runs the instance's own jobs
  (the workspace sync, the watches): an agent's token never changes it. No other notion of a master
  profile exists in the code, and none is added.
- **The owner's token.** The same route, with `profile`, for any profile, without the limits. An
  owner's edit drops the `by: agent` mark: the owner vouches for the whole job then, except for
  `chat_token`: where no timer carries this very job, the edit must say if the field stays, or it is refused
  (not when it disables the job).
- **`chat_token` is in the timer's pin, with the job's chat.** Written by hand it gives nothing until an
  install, which names it. Without a chat written, that one job is not installed and does not run. Only a timer checks a pin: a run from cron or by hand takes the file as it is.
- **Committed alone.** The job file is committed by path (`git commit -- <file>`), in whatever
  repository holds it, leaving anything else staged there as it was; pushed only when that
  repository is the instance's workspace and has a remote. A secret-shaped value in the job being
  written refuses the change before anything is written (the owner's other jobs are not scanned:
  a value the owner keeps there must not block every change the agent makes).
- **Whom the limits bind.** An agent that cannot read the owner's token file: a sandboxed one, or
  one without a shell. An agent with an unsandboxed shell can read `~/.angelia/api.token` and call
  the route as the owner, as it can already `angelia send` as the owner; for it the limits and the
  told lines stop a mistake or a plain request, not an agent set on getting around them.

## Consequences

- A profile schedules its own reminders and reports without a round trip through the owner or the
  keeper profile, and the owner sees each change in their own chat as it happens.
- A job file that does not load, is a link, or has a second name refuses every change until the
  owner fixes it: the daemon does not read some other file and quote it back.
- The pin still cannot cover what a script loads (a module next to it, a config file). On a
  profile that is not sandboxed and runs in `bypassPermissions`, the agent could already run that
  code itself; the timer adds persistence, which `crontab` would give it too. A profile with any
  sandboxed chat runs the job in the sandbox (ADR 0019 point 7).
- Between the daemon resolving a `run:` script's path (at the write, and the pin at the run) and
  the shell starting it, an agent could swap the file. The pin is checked first and the script run
  by name after, so a swap in that window runs the new file. Only an agent in `bypassPermissions`
  (or with `run_unsandboxed`) has a `run:` job outside a sandbox, and it can run that file itself
  already: no new power. An owner's job with `chat_token: true` is the exception: there a swap runs the
  agent's file with the chat's token, which is another chat's where the profile has several. A sandboxed profile's job runs in the sandbox either way.
- The daemon writes the new job file in a folder of its own under the state folder
  (`kept/jobs-tmp`, closed to every agent) and renames it into the profile folder, so the agent
  never sees a temp file it could open before the rename. Both must be on one volume: a profile
  folder on another volume refuses every change (EXDEV), and the owner moves it; `angelia
  check-config` warns of such a folder before the first refusal. After the rename the file in
  place must be the one the daemon wrote (device and inode of its open handle) with one name;
  else it is deleted, the old text written again, and the owner told. A plain file of another
  inode in its place (an owner's editor that saved in that gap) is left as it is, and the owner
  told. The temp file is written whole and synced before the rename, with the old file's mode;
  temp files a crash left are removed when the daemon starts.
- The one-name check after the rename is a tripwire, not a guarantee. An agent that makes a
  second name, opens it for writing and removes it again, all inside that gap, leaves one name and
  a handle that writes the job file. It needs a hard link in the profile folder to do so: the
  sandbox refuses that, and an agent with an unsandboxed shell can reach the owner's token anyway
  (see "Whom the limits bind").
- The commit runs git with `safe.bareRepository=explicit` and no hooks, from the profile folder.
  A planted bare repository there (`HEAD`, `objects`, `refs`) could still make git stop at it, and
  then the change stands with "not committed" in its answer. Not tested; accepted, since the
  change itself is told and in place. A later fix runs git with `--git-dir`/`--work-tree` found
  from above the profile folder.
- An agent can write a `.gitattributes` in its profile folder that routes the job file through a
  filter the owner has set up globally (git-lfs, for example); the commit then holds that filter's
  output, such as a pointer, not the text. The file on disk, which the timer reads, is not
  changed. Accepted for now; a later fix turns the owner's filters off for this one commit.
- On an edit, the new file is live before the job's timer is replaced: up to 20 s while the owner's
  line goes out. An old timer that fires in that window finds a pin that no longer matches and
  reports a failed run instead of running. Accepted: the owner's line must come before the new
  timer, and a missed run is safer than an unseen one.
- A daemon older than this answers the CLI's `POST /job` with 404 ("not found") until a restart.
