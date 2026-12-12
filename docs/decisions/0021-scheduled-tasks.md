# ADR 0021 — Tasks an agent schedules from its chat, run by OS timers

Status: proposed 2026-12-13.

## Context

People ask an assistant for work at a later time: "remind the group at 9", "check the site in five
minutes and tell us", "every weekday at 9:30, list today's tasks". Jobs (ADR 0016) are the owner's
file, edited by the agent only where the owner turned that on, and `angelia jobs install` is macOS
only. Claude Code's own scheduling tools (`CronCreate`, `ScheduleWakeup`, `RemoteTrigger`) run
outside Angelia's routes, rules and sandbox. On Linux a sandboxed agent cannot make a timer at all
(the systemd user bus is denied), so deployments wrote their own timers around Angelia.

## Decision

- **The OS times, the daemon does not.** A task is one launchd LaunchAgent (macOS) or one systemd
  user timer (Linux, `OnCalendar` with the task's zone, `Persistent=true`) that runs
  `angelia schedule run <id>` with the owner token. The daemon keeps no clock of its own: it writes
  the task file and the timer, and runs the task when the timer calls. Only the daemon writes either;
  the agent asks through `POST /schedule/add` with its own chat token.
- **Who may ask.** Every message of the creating turn is from an owner of the route or a sender in
  the profile's `schedulers`. A typed-in message from anyone else voids it.
- **A judge, outside the daemon.** Before a task is stored, `claude -p` (no tools, no MCP, no hooks,
  no session kept, `defaults.schedule_judge.model`, 60 s) reads the creator's own messages and the
  task, and answers one JSON verdict. Anything but a clear yes is a no. It is a short child process,
  as `angelia ask` is, not a model in the daemon: the daemon holds no model state and makes no choice
  from a model's text beyond yes or no. It reads the creator's messages of the last 30 minutes
  (at most 10) and the text a reply quotes, never another sender's or the agent's, because an agent
  asks before it adds and the add runs in the turn of the yes.
- **Tools are declared, and granted only by an owner.** A task names the rules it may use. A rule
  the profile refuses fails the add; on Claude Code the profile's own `.claude/settings*.json` deny
  and allow lists count first, since the CLI applies them before Angelia's gate sees a request. A
  rule at `ask` makes the task wait for an owner's `/task yes <id>`. At fire time the rules are
  grants only when an owner made or approved the task; otherwise an `ask` is refused.
- **Checked again at each fire.** The chat still routes to the profile, the creator may still
  schedule, the profile still allows every tool; if not, the task is removed and the chat told.
- **Limits.** 20 pending per chat; cron at most hourly, not a day of the month and a weekday
  together; at most 90 days ahead; a one-time task more than 12 h late is missed, not run.
- **Built-in scheduling off.** Claude Code's scheduling tools are disallowed at launch, so a task
  always goes through these checks. On Linux the deny floor adds the systemd user bus.

## Consequences

- Linux gets agent-set reminders and repeating work with no timer of the deployment's own.
- A judge call costs one small model run per add. A judge that is down refuses every add.
- `angelia jobs install` stays macOS only; tasks and jobs share the cron reader, not the timer code.
- Platform patches from plugins (`customizeBrain`, `runBeforeLaunch`) do not reach a task's session.

## Measured

Ubuntu 26.04, systemd 259, Claude Code 2.1.330: a sandboxed `permissions: refuse` profile with an
allow list added a one-time task from a WhatsApp group (an owner's request, the agent's question,
the owner's yes as a reply); the timer and service were written under `~/.config/systemd/user/` and
enabled. The timer fired at the set minute (systemd started the service 3 s after it), the task ran in
a new session with the profile's connector, posted its answer to the group, was recorded `done`, and
its one-time timer and service were removed. A cron task (`30 9 * * 0-4`) was then added the same way.
