# ADR 0020: Experimental in-process plugin loader

Date: 2026-12-04

## Context

Angelia keeps core deliberately small: routing WhatsApp and Telegram chats to local coding CLIs, enforcing permissions, and running scheduled jobs. Optional or personal extensions — such as Claude Stop-hook language checks (`language-guard`), future per-turn model routers, or private virtual platforms and clients — need clean extension seams without adding third-party product assumptions, unvetted remote endpoints, or app-specific concepts into public `main`.

## Decision

1. **In-process ESM contract (`angelia-gateway/plugin`, `apiVersion: 1`, experimental).** `package.json` exports `./plugin` with compiled TypeScript declarations (`dist/plugin/index.d.ts`). Installed plugins export `default definePlugin({ apiVersion: 1, name?, register(api) })` (or named `apiVersion` + `register`) and declare `"angelia": { "apiVersion": 1 }` in their own `package.json`. At load time, a Node `registerHooks` resolver maps `angelia-gateway/plugin` to the running Angelia runtime so external plugin folders need no `node_modules/angelia-gateway` symlink.
2. **Copy-on-install storage and `angelia plugin` CLI.** Installed plugins live under `~/.angelia/plugins/<id>` (mode `0700`) via `angelia plugin install <source> [--name <id>] [--ref <git-ref>] [--force] [--no-install]`. Installs copy rather than symlink live dev checkouts, reject escaping symlinks or archive traversal (`..` or leading `/`), and validate `apiVersion: 1` and entrypoint realpath containment before staging takes effect. `angelia plugin list`, `enable`, `disable`, and `rm` manage configuration and removal.
3. **Two-level `routing.yaml` configuration.**
   - Instance level (`plugins:`): loads a plugin once at daemon startup with optional `{ enabled, config }`. Setting `plugins.<id>: false` (or `{ enabled: false }`) acts as an instance-wide kill-switch.
   - Profile level (`profiles.<name>.plugins:`): enables or configures a plugin per profile (`true`, `false`, or `{ ... }` overriding instance `config`). A plugin enabled on at least one profile loads automatically unless top-level `plugins.<id>` disables it.
4. **Security boundary: `accepted` guard and deny floor.**
   - Both `plugins:` and `profiles.*.plugins:` are covered by `accepted.ts`. Neither `angelia plugin enable|disable` (unless invoked on a host terminal with `--accept` when no unrelated edits are pending) nor loaded plugins mark table edits accepted: `angelia-gateway/plugin` exposes `withTableLock`, `writeTable`, `planProfile`, `refreshFloors`, `buildSkeleton`, `commitProfile`, and `arm`, and intentionally omits any helper to write the accepted snapshot. Every table change a plugin or CLI makes stays pending until the owner accepts it (`angelia accept` or `/restart confirm`).
   - `plugins` is part of `STATE_PRIVATE.dirs`, placing `~/.angelia/plugins/**` in the generated deny floor across all backends and refusing media sends from there so no agent can overwrite loaded plugin code.
5. **Generic extension seams with zero core coupling.** `PluginApi` exposes:
   - Virtual platforms (`registerPlatform`: `sender`, `resolveRoute`, `launchGuard`, `customizeBrain`, `onNotify`)
   - HTTP/SSE API routes (`registerApiRoute`, merged into `GET /openapi.json` and `angelia api spec --plugins`), health feature flags (`registerHealthFeature`), custom token verifiers (`registerTokenVerifier` including `/events` SSE filtering), and custom event listeners/emitters (`onEvent`, `emitEvent`)
   - CLI commands and profile subcommands (`registerCliCommand`, `registerProfileSubcommand`), checked without shadowing core commands
   - Daemon lifecycle and observability (`onStart`, `onStop`, `registerStatusProvider`, `registerConfigChecker`)
   - Turn, brain, and Claude Stop-hook seams (`registerTurnHook` including per-turn `model`/`effort` overrides, `registerBrainHook`, and `registerStopCheck` integrated with `scripts/tui-stop-hook.mjs` and transcript/stream retraction)
   Core code carries zero names of specific plugins or private stacks.
6. **Always-on fault isolation.** Missing directories, unsupported `apiVersion`, registration collisions, or exceptions thrown during load, lifecycle, hooks, or plugin HTTP handlers disable only the offending plugin, log once (redacted), surface in `angelia status` and `angelia check-config`, and send at most one owner alert without disturbing WhatsApp, Telegram, or core sessions.
7. **First live proof (`examples/plugins/language-guard/`).** Hebrew/Latin Stop-hook retry checking ships as a self-contained reference plugin in this repository using `registerStopCheck` (`retractMarker` + fail-open script execution inside `tui-stop-hook.mjs`), installed via `angelia plugin install` rather than wired directly into core.

## Consequences

- Existing `routing.yaml` tables without `plugins:` or `profiles.*.plugins:` behave identically with zero overhead (`scripts/tui-stop-hook.mjs` skips external checks completely when no Stop check is active for a profile).
- Because `apiVersion: 1` is marked experimental, private or third-party plugins track contract releases against compiled `dist/plugin/index.d.ts` while `public/main` stays general and MIT-licensed.
