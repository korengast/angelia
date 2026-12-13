# Stage 1: core seams for a secrets plugin

Status: implementation written on branch `secrets-core-seams` (PR #105, draft). Stage 1 review gate in progress.
Scope: this repository only. The plugin itself lives in its own repository and is out of scope here.

## Why

A secrets plugin needs three things from the core that do not exist yet. Each one is small and general:

1. A declarative way to mark paths as private for every agent, so no profile's sandbox, media send or launch guard can read or send them.
2. A sandbox-safe CLI client that calls plugin API routes over the daemon socket without reading private state.
3. A way for a plugin to detect which core features exist, so it can fail closed with a clear message on an older core.

## Scope (decision F9)

Only these three additions. Explicitly NOT in this PR:

- No `registerDenyPaths` callback.
- No `requestOwnerApproval` orchestrator seam. Approvals are the plugin's job.
- No `reloadEnv`.
- No secrets-specific logic. A diff that mentions secrets names, vaults or brokers fails review.

## Part A1: `defaults.private_paths`

- `routing.yaml` accepts `defaults.private_paths: string[]`. Each entry is an absolute or `~/` literal path, or a trailing `dir/**`. Max 64 entries.
- Schema: `src/instance/config/schema.ts`. Validation: `src/core/paths.ts` (`normalizePrivatePath`).
- Merged into `profileFloor()` and `refreshFloors()` in `src/capabilities/compile.ts`, so every backend and the Linux `sandbox.filesystem.denyRead` list get it.
- Enforced in `deniedChecker()` in `src/core/deliver/media.ts`, so `send-media`, outbound delivery and the origin check refuse these paths.
- Compile refuses an entry that is invalid, expands to a glob-unsafe path, resolves to `/`, encloses a writable folder of a profile, or sits two or more levels inside one. A profile's writable folders are its `cwd`, `add_dirs`, every write grant in the Claude Code settings it runs under (`additionalDirectories`, `sandbox.filesystem.allowWrite` and Edit or Write allow rules, in the project's, the user's and the managed settings), its directory capabilities and, unless it is isolated, the co-working folder `_common`.
- Temp folders are not checked: a private path inside `/tmp` or `$TMPDIR` is not a supported layout.
- Compile also refuses a `sandbox.filesystem.allowRead`, in any of those Claude Code settings files, that encloses or sits inside a private path, since it can open the path to commands again.
- What a private path binds: like every deny rule (`docs/security.md`), it binds every backend's file tools, the media send and the origin check. It binds the commands an agent runs only where they run in a sandbox that holds them to the deny rules: Claude Code with `sandbox: true`, and the sandboxes for pi's commands and for agy. A profile whose commands run outside such a sandbox (Claude Code without `sandbox: true`, `sandbox: false`, grok, and Codex until its sandbox is measured for read denies) can read a private path from a shell command. So can a `sandbox: true` Claude Code profile through anything its settings let run outside the sandbox: `sandbox.excludedCommands`, a socket opened in `sandbox.network`, or an MCP server. A plugin that relies on `private-paths` must keep such profiles, and the profiles whose questions they answer or accept (`answer_from`, `accept_from`), away from what it protects.
- A file that passed the checks is copied from a descriptor opened as that same file (no link in its path, the same file by identity, one name), for a send and for files dropped in the desk app alike. Every file the daemon hands an adapter by path (a send's copy, a voice note converted from it, a long answer's file) waits in the state folder's `sending/`, never in the temp folder. `sending/` is in the state floor, so every profile is denied it, also one that reaches the whole state folder; the daemon makes it at start and clears what a stopped send left there. The copy is opened without blocking (a file swapped for a FIFO is refused) and holds no more than the checked size. A dropped file's origin is checked as far as the daemon can see it: past a folder the daemon may not search, the path is taken as written.
- Fails closed: if an entry cannot be read, the path stays denied, and the checks for every other path still run.
- `/restart` shows changes to this list.

## Part A2: `angelia call`

- `angelia call <METHOD> <path> [--data <json>]` is a thin client over `api.sock`.
- It authenticates with `ANGELIA_API_TOKEN` and `ANGELIA_SESSION_KEY`, the same pattern as `angelia send` and `angelia worktree`.
- It must not read private state (`accepted.json`, pins, `plugins/`). Tests run it with those paths denied.
- A forged or missing session key fails closed.
- Client: `src/daemon/api/client.ts`. Server route: `src/daemon/api/server.ts`.

## Part A3: plugin capabilities

- `PluginApi` exposes `angeliaVersion` and `features`. Current features: `['private-paths', 'cli-call']`.
- Plugins check `features` in `register(api)` and fail with an upgrade message when a feature is missing.
- Files: `src/plugin/types.ts`, `src/plugin/loader.ts`, `src/plugin/index.ts`.

## Current state (what the branch already has)

Commits on `origin/secrets-core-seams`, from the first to the last: `d72ed78` (the three additions), `efc0b11` (literal and realpath checks, client guards, enforcement tests), `fd6069e` (fail closed on layout and glob expansion), `c9e4c20` (bound the symlink walk in media, cross-platform drop test, path and stdin checks). Test file: `tests/secrets-core-seams.test.ts`.

## Remaining tasks

- **T1.2 Tests.** Run `npm test` and `npm run lint` fully green. Tests must cover: `private_paths` on every backend floor, media refusal, `/restart` diff visibility, `angelia call` under denied private state, a forged chat key failing, and `PluginApi.features` detection. Report exact pass counts.
- **T1.3 Review (gate).** One fresh independent review (code and this spec only, never the author's conclusions), plus one fresh red-team pass on `compile.ts`, `media.ts`, the CLI and `plugin/`. Fix every Critical, High and Medium finding. At most two rechecks. Log Lows as follow-up items in the PR description.
- **T1.4 Merge and release.** Only after T1.3 shows 0 Critical, 0 High, 0 Medium, and after the owner says yes to the release. CI (Ubuntu, macOS, Cloudflare) must be green. Then merge to `main` and release a patch.

## Definition of done

- `npm run typecheck`, `npm test` and `npm run lint` pass.
- The diff contains no secrets-specific logic.
- Fresh review and red-team results are recorded in the PR with exact verdicts.
- Nothing in `docs/` or the code names a person, a chat, a home path or a vault.

## Rules for every reviewer

- Review the code and this document only. Do not use the author's conclusions as input.
- Use the review focus above. Report findings with file and line.
- Red-team focus: any path that reads or sends a `private_paths` entry, any way to reach the API without the session key, any argv injection in `angelia call`.
