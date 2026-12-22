# ADR 0026: profile roles, expanded before the schema

Date: 2026-12-22. Status: accepted. Spec: [docs/plans/roles.md](../plans/roles.md).

## Context

Most profiles in a real table are the owner's own and end up with the same dozen lines: bypass, a shell,
every capability, talk to each other. A profile that faces other people needs the opposite dozen, and
forgetting one of them (`isolated`, `sandbox`, a default capability) opens it without a word.

## Decision

1. **`role: admin | owner | customer`, and what is written wins.** A role fills the fields a profile leaves
   out. It is no lock: a profile can set any of them otherwise, and check-config lists those it does.
2. **Expanded on the parsed YAML, before the schema** (`src/instance/config/roles.ts`). After the schema a
   written `sandbox: false` and a default one look the same, so "what is written wins" can only be decided there.
   Nothing else reads the short form, and nothing writes the long one into the file.
3. **The accepted table keeps the expanded form.** A role change shows as every right it changes, and an
   Angelia version that changes a field a role sets shows the same way: the owner confirms it. What a role means in
   code (point 4) does not show by itself; a new capability's line names the profiles that get it by role.
4. **`role` stays on the profile** for three things that are no field: every capability by itself (admin,
   owner), the other profiles' folders (admin), the locked instructions (customer).
5. **A customer's agent cannot write its own instructions.** acceptEdits covers the whole folder, CLAUDE.md
   included, so one customer could change what the agent tells the next. The files the CLI loads as
   instructions or settings, at any depth, and those they import are denied. Looked up again at every start: an import added since the last
   compile is locked before the agent runs, and an instruction file that cannot be read stops the start.
6. **A customer needs a sandbox that starts.** Claude Code warns and goes on without one when it cannot
   start; `sandbox.failIfUnavailable` makes it exit.
7. **A customer has no shell, and Claude Code only.** acceptEdits runs `touch`, `mkdir` and `echo x > file` with no
   request, so refusing requests is not "no shell": the tool itself is denied, and left out of the tools the agent
   starts with. grok has no sandbox here, and Codex runs commands inside its sandbox without asking.
8. **A customer's DM has no owner in it.** A DM's own user counts as an owner everywhere else. The new route field
   `dm_owner: false`, set by the role, takes that away: no /new, /backend or /restart, and the hourly limit counts.
9. **Opening a chat is a command the owner types.** `/role customer`, not a request of the agent with a yes:
   there is nothing to forge, replay or answer by accident. It only takes rights from the agent.

10. **What the folder and the home say does not count.** An allowed tool raises no request, so nothing refuses it.
   The profile folder's Claude settings may hold only what is on a list, checked before every start, and the owner's own
   `~/.claude` settings and CLAUDE.md are not loaded (`--setting-sources project,local`). Nor may its skill, command and
   agent files bring rights: a `hooks:` block in an agent file ran a command outside the sandbox with `Bash` denied (measured).
11. **A session belongs to one side.** Each session row says whether it was made in a customer profile. One from the other
   side is never resumed, so a role changed by hand, or a daemon stopped halfway, leaks nothing either.

Measured on Claude Code 2.1.329, Ubuntu, compiled customer profile in acceptEdits: writes to CLAUDE.md, an
imported file and a new sub/CLAUDE.md were refused for the file tools and for a shell command; a new
leads.md was written. With `socat`, which the sandbox needs, off PATH the CLI
exited with "sandbox required but unavailable", in print and in stream-json mode; in a terminal (tmux mode) it
exited with code 1. With `Bash` denied and the tool list given, reads, searches and writes outside the folder were refused,
and `sub/claude.md` was refused by the rule for `CLAUDE.md`.

## Consequences

- owner and admin run unsandboxed with a shell. The deny rules stop their file tools, not a program they
  run, so the line between owner and admin prevents mistakes. It is no wall.
- An older Angelia refuses `role`, `owners` and the new `defaults` keys, in the table and in the accepted copy.
  Going back means taking them out and accepting the table again.
- All chats of one customer profile share its folder: what one person has it write, it can read to another.
- The rule for `CLAUDE.md` also holds `claude.md` for the file tools (measured on Linux). On macOS, whether it does for a
  sandboxed command was not measured; it matters only for a customer given a command.
- A customer's agent does not see what the owner keeps in `~/.claude/settings.json`, an `env` block with a login included. `/role customer`, compile and check-config name the keys that look like one.
- The instructions are looked up before each start, one folder listing each: under 100 ms for 3000 folders.
