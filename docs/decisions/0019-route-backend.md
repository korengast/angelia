# ADR 0019: Route-level backend overrides

Date: 2026-12-04

## Context

Previously a backend choice (`backend`, `model`, `effort`, `tui`, `bin`) lived only on a profile in `routing.yaml`. If one assistant needed two chats to use different CLIs — for example, one chat running Claude Code (possibly with `tui: true`) and another chat sharing the same instructions, memory, capabilities, and permissions on `agy` or `codex` — the owner had to create a second profile directory and duplicate instructions and state.

At the same time, existing instances have `routing.yaml` tables, `sessions.json` histories, compiled records, and `accepted.json` snapshots without route-level CLI fields. Everything existing had to keep working identically with zero manual migration and zero new warnings.

## Decision

1. **Optional per-route CLI fields.** A route in `routing.yaml` may now set `backend`, `model`, `effort`, `tui`, `bin`, and `backends` (all optional, with no schema defaults). When none are set on a route, `effectiveProfile(profile, route)` returns `profile` unchanged.
2. **Isolation across different CLIs.** When `route.backend` differs from `profile.backend`, per-CLI fields on the profile (`model`, `effort`, `tui`, `bin`, `backends`) are not inherited automatically — a Claude model or `tui: true` setting does not leak onto `agy` or `codex`. Only route-explicit CLI overrides apply; non-CLI settings (`cwd`, `capabilities`, `permissions`, `permission_mode`, `sandbox`, `add_dirs`, etc.) still come from the profile.
3. **Validation and acceptance.** `check-config` and `loadConfigText` evaluate route overrides using `effectiveProfile`: open groups without a sandbox still fail closed per effective backend, while warnings (`tui` on non-claude, `pi` without `model`, `chrome` ignored, uncheckable rules) are emitted only for routes that actually set overrides. Like on profiles, route `model` and `effort` changes are free in `accepted.ts`; `backend`, `tui`, and `bin` require owner acceptance.
4. **Backend-bound sessions.** `SessionRow.backend` records which CLI owns each session. Legacy started rows without `backend` continue to mean `claude-code`. `ensureActive` mints a fresh session whenever the chat's active CLI changes, `/resume` shows foreign-backend sessions labeled with their CLI and refuses cross-backend resumption before touching the running brain, and `angelia ask` / `handoff` inspect the route's effective backend.
5. **`/backend` scope rule.**
   - In a chat whose route explicitly sets `backend:`, `/backend <cli>` edits that route only (backed up, accepted, saved/restored under `route.backends`, compiled for all active CLIs on the profile), leaving `profile.backend` and sibling routes intact and starting a fresh session in that chat alone.
   - In a chat whose route omits `backend:`, `/backend <cli>` moves `profile.backend` as before, updating only sibling routes that also inherit the profile's default while leaving sibling routes with explicit `backend:` overrides intact. An inheriting route's own `model`, `effort`, `bin` (and `tui` when leaving Claude Code) move with the switch: they are kept under that route's `backends: <old cli>:` and put back on a switch back, so a Claude model or binary never reaches the new CLI.
6. **Multi-backend compile & launch guard.** `profileBackends(cfg, name)` returns the profile default plus all distinct route `backend:` overrides. `compile` writes skill symlinks into every backend's skill folder, unions every backend's floor/launch/capability deny rules into `.claude/settings.json` without overwriting another backend's rules, and prepares backend-specific runtime config (`.mcp.json` + MCP launch guard for `claude-code`; `--gemini-dir` layout for `agy`). `CompiledRecord.backends` and `LaunchGuard.backends` are added only when a profile uses more than one backend. When `agy` shares a folder with a CLI that takes `--append-system-prompt` (such as `claude-code`), `CLAUDE.md` is not polluted with the duplicate self-prompt block; `prepareAgyStart` merges `opts.system` cleanly into the single managed block inside generated `GEMINI.md`.

   Known limits:
   - **Duplicate self prompt with grok.** grok reads its self text only from `CLAUDE.md`, so a profile that mixes `grok` with `claude-code` writes it there, and the Claude chats get it a second time through `--append-system-prompt`. Both CLIs read the same file, so no clean fix exists; the duplicate costs tokens, not correctness. (Only the `agy` case avoids it, above.)
   - **One launch check per profile.** `launchCheck` runs once for the profile, across all its CLIs. A problem that belongs to one route's CLI (an `AGENTS.md` or `.agents/skills` folder agy would load unvetted, for an `agy` route) stops every chat of the profile, Claude chats too. It fails closed, which is safe; the refusal line names the file, and the fix is the same compile.
   - **Owner rules on a mixed grok profile.** grok reads an owner rule written `Read(/abs)` from the root; Claude Code and the job sandbox read it inside the folder. A profile mixing grok with another CLI reads the owner's rules Claude's way, and the compile notes each `/path` rule so the owner can write `//path`.
7. **Jobs remain per-profile.** `angelia-jobs.yaml` still loads once per profile and installs one OS timer per job, never once per backend. A `run:` job runs in the profile's job sandbox when any chat of the profile is sandboxed (`profileJobSandboxed`: the profile itself or any route's effective profile), whatever chat the job targets. The scripts sit in the one profile folder, so a per-chat rule would let a job aimed at an unsandboxed sibling chat (a grok route) run outside the sandbox what a sandboxed agent wrote. A `run:` job the profile's own agent adds (`angelia jobs add|edit`, ADR 0016) is held to the same rule: it is taken when `profileJobSandboxed` holds, when the owner set `jobs.run_unsandboxed`, or when every chat of the profile (each route's effective backend) is Claude Code in `bypassPermissions`.

## Alternatives considered

- **Separate profile per backend:** rejected because it duplicates folder instructions, memory, capabilities, and job definitions just to vary the CLI for one chat.
- **Always switch only the route on `/backend`:** rejected because chats using a shared profile without per-route `backend:` expect `/backend <cli>` to keep switching the whole profile unless the route already opted into per-route backend selection.

## Consequences

- Existing `routing.yaml`, `sessions.json`, `angelia-compiled.json`, and `accepted.json` files remain 100% compatible with zero new warnings or schema diffs.
- `compile --write` and `launchCheck` treat any added or removed route backend as an explicit compile boundary until recompiled.
- Profiles mixing `claude-code` + `agy` keep `.claude/skills` and `<state>/agy/<hash>/config/skills` independent, while profiles mixing `codex` + `agy` with skills continue to be blocked at compile/start by `agyLaunchProblems` because `agy` loads `.agents/skills` unvetted.
