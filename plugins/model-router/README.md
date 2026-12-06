# Angelia `model-router` Plugin

Routes each incoming turn across tiers on your chat's backend using a separate one-shot zero-tool classifier (optionally on another CLI backend, such as `agy` or `claude-code`), while keeping warm prompt caches sticky.

## Install and Enable

```bash
angelia plugin install model-router
angelia plugin enable model-router
angelia accept
angelia restart
```

## Example Configuration (`routing.yaml`)

Define global defaults under `plugins:` and enable or customize per profile or per route (`routes[].plugins:`):

```yaml
plugins:
  model-router:
    enabled: true
    config:
      router:
        backend: agy
        model: gemini-4-hydrogen
        effort: low
      tiers:
        fast:
          model: haiku
          effort: low
        medium:
          model: sonnet
          effort: medium
        heavy:
          model: opus
          effort: high
      default: medium
      badge: switch

profiles:
  work:
    cwd: ~/.angelia/workspace/profiles/work
    backend: claude-code

routes:
  - platform: whatsapp
    chat: 1@g.us
    profile: work
    owners: ["15550000001"]
    allow_from: ["*"]
  - platform: whatsapp
    chat: 2@g.us
    profile: work
    owners: ["15550000001"]
    allow_from: ["*"]
    plugins:
      model-router: false
```

Standard tier names (`fast`, `medium`, `heavy`) include built-in `when:` descriptions automatically. Custom tier names may supply their own `when:` prompt hint.

## Cache-Aware Stickiness

Tiers are ordered cheapest to heaviest in `tiers:`:

1. **Open tasks or manual pin:** Skips classification and keeps the current or pinned model.
2. **Cold cache:** Session just started, idle past cache TTL (default 5 min, or 1 h / 5 m from Claude `usage.cache_creation`), or under the tiny-context threshold (`tiny_context_tokens: 5000`, `tiny_context_turns: 2`). Picks any tier freely.
3. **Hot cache on heaviest tier:** Skips classification completely with zero latency.
4. **Hot cache on a lower tier:** Never downgrades; upgrades only with high confidence.

## Chat Commands (Owners Only)

- `/router` — status, active tier, cache liveness, session and cumulative counters
- `/router on` / `/router off` — toggle routing on the current route atomically
- `/router <tier>` / `/router auto` — pin one tier for the current session or resume auto-routing
- `/router set [global] [preferences]` — isolated guided setup using Angelia's live model catalogs (never writes executable `bin` paths)
- `/router confirm` / `/router cancel` — apply or discard staged setup
- `/router help` — command summary

## Security Notes

- Every classifier call runs in a fresh throwaway scratch directory (cleaned up after waiting for process-group exit), with stripped API-key environment variables, `safe.bareRepository=explicit`, and all ACP permission requests rejected/cancelled.
- Per-backend tool isolation:
  - `claude-code` (`--tools ''`, `--strict-mcp-config`, `--no-session-persistence`, hooks off) and `pi` (`--no-tools`, `--no-extensions`, `--no-skills`, `--no-prompt-templates`, `--no-session`) run with strictly zero tools.
  - `codex` runs `exec --ephemeral --ignore-rules` with `:read-only` sandbox, home directory denied, network off, web search off, MCP servers/apps/plugins/hooks/notify disabled.
  - `grok` is supported as a target chat backend (routed by another classifier backend); `router.backend: grok` is rejected until zero-tool isolation is verified on a real `grok` CLI.
  - `agy` runs in `--gemini-dir <scratch>` with `mcpServers: []` and ACP permission rejection; it also requests ACP `plan` mode (advisory in `agy`) and fails closed if `session/set_mode` fails.
  - For strict zero-tool lockdown over untrusted group messages, prefer `router.backend: claude-code` or `pi`.
- Classifier executable lookup checks env override `ANGELIA_MODEL_ROUTER_BIN_<BACKEND>` (e.g. `ANGELIA_MODEL_ROUTER_BIN_CLAUDE_CODE`), then any matching `profiles.<name>.bin` in `routing.yaml`, then the default CLI name on `PATH` (never inline plugin config `bin`/`bins`).
- Per-chat routing state and counters live in `~/.angelia/model-router/state.json` (`0600`, atomic writes, symlink-refused).
- Classifier outages trip a per-router-config 3-failure / 5-minute cooldown circuit breaker and fail open cleanly.
- Using `router.backend: agy` requires an active host `agy` sign-in (macOS Keychain or `~/.gemini/antigravity-cli/antigravity-oauth-token`), matching core `agy` profiles.
