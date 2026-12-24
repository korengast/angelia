# ADR 0021 — Jobs on Linux, who may ask for them, their tools, and a session of their own

Status: accepted 2026-12-13. Amends [ADR 0016](0016-agent-jobs.md). Credit: Yoav (@yoavtpr) proposed
scheduled tasks set from a chat in PR #106, with systemd timers, an allow list of who may ask, tools
an owner grants, a session of their own and the Claude Code scheduling tools turned off. This ADR
keeps those parts and lands them inside `angelia jobs`, not beside it.

## Context

Jobs (ADR 0016) were macOS only: `angelia jobs install` wrote LaunchAgents, and on Linux a deployment
wrote its own timers around Angelia. Claude Code's own scheduling tools (`CronCreate`,
`ScheduleWakeup`, `RemoteTrigger`) run outside Angelia's routes, rules and limits. An agent's job
change was taken from any turn of its chat, also one a member, a job or another profile started.
A job's turn could only run in the chat's own session, asking the chat for every request its levels
ask about, also at night with nobody to answer.

PR #106 added a second scheduler for this (`angelia schedule`, its own store, routes, `/task yes`, a
model that judged each request, limits of its own). Two schedulers would mean two sets of limits, two
approval paths and two timer writers, and a model call in the daemon, which Angelia does not make.

## Decision

- **One scheduler: jobs.** No second store, route, chat command or limit set. ADR 0016's limits hold
  as they are. No model is asked anything.
- **Linux timers.** `angelia jobs install|remove|list` and the daemon's editor go through one timer
  interface (`jobs/timers.ts`): launchd on macOS, the systemd user manager on Linux when
  `systemctl --user` answers, none elsewhere (the file is still written; cron can call
  `angelia jobs run`). A job's systemd timer has a service (`Type=oneshot`, the same
  `angelia jobs run <profile> <job> --hash <pin> [--once <at>]`) and a timer: `OnCalendar` for `at:`
  (Persistent, so a time missed while the machine was off fires at the next start and the run's
  12-hour rule decides) and for a cron schedule (not Persistent, as launchd does not make up a run
  missed while off; a day of the month and a weekday together become two values, since cron runs on
  either and systemd only on both); `OnActiveSec`/`OnUnitActiveSec` for `every:`. The zone is the
  machine's, as `at:` is read, named in `OnCalendar` and given to the run as `TZ`, so the timer and
  the run agree; it is checked with a strict pattern before it goes into unit text, and any value
  with a line break is refused. A one-time job's run drops its own timer (disable, delete, reload),
  as on macOS. There is no time zone per profile: launchd cannot honour one.
- **The user bus is closed to agents.** The deny floor of every Linux profile denies
  `Read(//run/user/<uid>/bus)` and `/run/user/<uid>/systemd/**`: with `allowAllUnixSockets` a
  sandboxed command reached the user manager and started commands outside the sandbox. It also
  denies `Bash(systemd-run:*)` and the `systemctl --user` verbs that start, change or add units (`start`, `enable`, `link`, `edit`, `set-property`, `daemon-reload` and the like); read-only verbs (`status`, `is-active`, `list-timers`) stay open for ops health checks. Only the daemon writes timers; its
  own `systemctl` and `systemd-run` calls are not agent Bash, so the rules do not touch them.
  What this covers, plainly:
  - Sandboxed profile: the path denies keep the sandbox from the bus socket and the manager's
    private socket, and the Bash rules stop the two direct commands. A user bus on an abstract
    socket (`unix:abstract=...`) is not a path, so a path deny cannot hide it; it is closed only
    if the sandbox's network rules refuse abstract sockets.
  - Unsandboxed profile: a Read deny holds only Claude's file tools, not a shell command, so the
    sockets stay open to Bash. Only the two Bash rules hold, and only as prefixes: another client
    (`busctl --user`, `dbus-send`, a script, `systemctl` with its options in another order) still
    reaches the manager. An unsandboxed profile is trusted with the owner's account; this is a
    speed bump, not a wall.
  - macOS: the floor has no `launchctl` deny. An unsandboxed agent can load a LaunchAgent itself.
    That gap predates this ADR and is left for its own change.
- **The CLI's own scheduling is off.** `--disallowed-tools` holds `CronCreate`, `CronDelete`,
  `CronList`, `ScheduleWakeup` and `RemoteTrigger` beside `AskUserQuestion`, on both launch paths.
  The self prompt says to schedule only through `angelia jobs`.
- **Who may ask.** An agent's `add`, `edit` or `rm` is taken only while a turn of its chat runs whose
  every message (`turnOrigin`, the record the daemon keeps of each turn) is a person's in that chat:
  an owner of the chat's route (in a DM, its person) or a sender in `profiles.<p>.jobs.ask_from`
  (`platform:id`, matched as `turn_origin.owners` is). A turn a job, a watch, another profile,
  `angelia turn` or the app started is refused, as is a turn still `pending` or one whose CLI
  reports a background task open (grantRefusal's conditions): a loop an earlier turn started must
  not make its change while an owner types. Unlike grantRefusal, a CLI that keeps no background work
  between turns (codex, pi, grok: one prompt in flight, nothing outlives it) reads 0 open tasks here.
  agy runs background commands and subagents it does not count, so it stays fail-closed: on agy only
  the owner changes jobs. A new session's brief (the chat's last messages, after a long idle, a lost
  conversation or `/backend`) is passed over: the same messages are in the session at its next turn,
  where they never barred a change, so refusing the first turn only failed the first request after a
  quiet spell. The brief can also hold text no session of this chat has read yet (a turn that failed, an
  answer moved here from another chat, what the CLI before `/backend` was told). That is accepted: any
  later turn of a person passes with it in the session, and who asks is still checked. It still bars an
  owner grant. Angelia's own lines posted into the chat since its last turn are passed over too, when the
  code that posts them vouches that they hold only fixed words and what this chat's own agent wrote: the
  receipt of a job it added (not of an edit or a removal: that quotes the old job, whose text may be
  another's), a notify preview and its report (not a swipe-reply's, nor a report with an error's own
  text), and fixed lines such as a restart, a stall or a permission that timed out. The mark is kept with
  the line, never read from its text. Without this, "Job x added" refused the next job. Any other
  posted line (a job's, a script's, another profile's, the owner's change) still bars the turn, and
  these still bar an owner grant. The daemon writes who asked into the job
  (`asked_in`, `asked_by`); every run checks them again against the table and routes as they are
  then. An owner's edit drops them with the `by: agent` mark. Agent jobs written before this have no
  `asked_in` and are not held to it.
- **Tools, granted only by an owner.** A `turn:` job may name `tools:`, permission rules its turn
  uses without being asked. A rule the profile refuses (its levels, a broader rule covering a
  refuse rule, or on Claude Code its own `.claude/settings*.json` deny) fails the change and every
  run. The tools are grants only when the owner vouched for the job (an owner's add or edit, ADR
  0016's rule), never from who asked: the chat token alone makes an agent's change, so a background
  loop or text planted in the session could make one while an owner types. An agent's job has no
  grants at all; one whose tools the profile does not already approve is written off (a rule is
  judged by one sample request, so `Bash(git commit:*)` under `ask: [Bash(*--force*)]` reads approve
  yet covers `--force`: without a grant that request is still decided by the levels), and the owner's line says how to turn it on:
  `angelia jobs edit <job> --profile <p> --enable`, also from the phone with `/sh`. That edit is the
  owner's yes: no new yes or no command. The agent cannot turn it on.
- **A session of its own.** `session: new` runs a `turn:` job in a new print-mode session of the
  profile, beside the chat's own, at most `timeout_seconds`. The brain is built as a chat's is
  (`makeBrain`), so plugin patches (`customizeBrain`, `runBeforeLaunch`) and launch guards apply.
  Its requests are decided with its grants and nobody to ask: an `ask` no grant covers is refused,
  and the chat gets one line per tool. Its environment names `job:<chat>`, which no route takes,
  so it reaches no chat through the API, and cannot change jobs in the chat's name while an owner
  types there; its answer is posted to the chat as the job's line (`[SILENT]` as its last line posts nothing). One
  run per job at a time. The daemon's stop ends it and tells the chat. Grants hold only here: in the
  chat's own session a job's turn has none (that session may hold a member's, a peer's or another
  job's text, and a grant would last the whole turn), and every `ask` is asked in the chat as before.
  So that it is never silent, a job with `tools:` and no `session: new` is refused on add and edit,
  the owner's and the agent's alike, with a message naming `--session new`. One already in a file
  from 0.4.35 still loads; `angelia jobs` and each run say "tools need session: new; running
  without grants". The caps a turn takes (50 tools, `timeout_seconds` at most 86400) are checked on
  add, edit and run of a `turn:` job, never when the file is read, so a `run:` job valid before
  keeps its longer timeout.
- **Linux commit gate.** On Linux the workspace commit gate checks only the timers Angelia
  installed: a job with none may be fired by a timer or cron line of the deployment's own, and the
  gate must not push the owner to install over it. A job added by hand with no timer therefore
  passes the gate; only `angelia jobs` shows it as `not installed`.
- **A job's turn goes with the owner's token.** `angelia jobs run` sends every `turn:` with the
  owner's token and a `job` field (its grants, `session`, `by_agent`, `timeout_seconds`), which
  `POST /turn` takes from the owner's token only. `by_agent` labels the prompt as the chat's agent's,
  as the chat's token did before (ADR 0016), so the label stays and a chat's token cannot claim
  grants.

## Consequences

- Linux runs the same jobs with the same limits and checks; nothing is set up by hand but
  `loginctl enable-linger` for timers while logged out.
- A restart deletes no job and no timer: one-time jobs live in the job file and the OS timer, as
  before, and the daemon sweeps neither.
- An agent with an unsandboxed shell can read the owner's token and send `job` grants itself, as it
  can act as the owner elsewhere (ADR 0016, "Whom the limits bind").
- `run:` jobs on a sandboxed profile still need the macOS sandbox; on Linux they are refused at run
  time, as before.
- The systemd units have been checked by unit text and stand-in `systemctl` only. PR #106 measured
  the same unit shape on Ubuntu 26.04 (systemd 259): a one-time user timer fired at its minute and
  removed itself.
