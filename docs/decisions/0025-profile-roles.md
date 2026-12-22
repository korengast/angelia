# ADR 0025: profile roles, expanded before the schema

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
   Angelia version that changes what a role means shows the same way: the owner confirms it.
4. **`role` stays on the profile** for three things that are no field: every capability by itself (admin,
   owner), the other profiles' folders (admin), the locked instructions (customer).
5. **A customer's agent cannot write its own instructions.** acceptEdits covers the whole folder, CLAUDE.md
   included, so one customer could change what the agent tells the next. The files the CLI loads as
   instructions or settings, at any depth, and those CLAUDE.md imports are denied. Checked at every start: an import added since the last
   compile stops the start.
6. **A customer needs a sandbox that starts.** Claude Code warns and goes on without one when it cannot
   start; `sandbox.failIfUnavailable` makes it exit.
7. **Customer is Claude Code only.** grok has no sandbox here. Codex runs commands inside its sandbox
   without asking, so "no shell" would not be true.
8. **A customer's DM has no owner in it.** A DM's own user counts as an owner everywhere else. The new route field
   `dm_owner: false`, set by the role, takes that away: no /new, /backend or /restart, and the hourly limit counts.
9. **Opening a chat is a command the owner types.** `/role customer`, not a request of the agent with a yes:
   there is nothing to forge, replay or answer by accident. It only takes rights from the agent.

Measured on Claude Code 2.1.329, Ubuntu, compiled customer profile in acceptEdits: writes to CLAUDE.md, an
imported file and a new sub/CLAUDE.md were refused for the file tools and for a shell command; a new
leads.md was written. With `socat`, which the sandbox needs, off PATH the CLI
exited with "sandbox required but unavailable", in print and in stream-json mode.

## Consequences

- owner and admin run unsandboxed with a shell. The deny rules stop their file tools, not a program they
  run, so the line between owner and admin prevents mistakes. It is no wall.
- An older Angelia refuses `role`, `owners` and the new `defaults` keys, in the table and in the accepted copy.
  Going back means taking them out and accepting the table again.
- All chats of one customer profile share its folder: what one person has it write, it can read to another.
- On a file system that ignores case, that `claude.md` is matched by the rule for `CLAUDE.md` rests on
  Claude Code, and was not measured.
