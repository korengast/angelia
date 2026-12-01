# Changelog

## 0.4.17

Owner control, from the Brigade review.

- **Usage limits say when they reset.** The reset time is read from the CLI's limit line (or print-mode Claude Code's `rate_limit_event`) and shown in this computer's time zone. Under a chat's own message the owner is offered `/resend`, which sends the message again once, a minute after the reset (`/resend off`, `/stop`, `/new` cancel; a restart loses it). `defaults.limit_resend: false` keeps only the reset time. `/status` shows the plan's usage per window where the CLI reports it (print-mode Claude Code, Codex).
- **Decision log and `/log`.** Every permission decision goes to `~/.angelia/kept/decisions/` (mode 600, requests cut short and credential shapes masked, cut at 256 KB). `/log [N]` shows the chat's last decisions (owners only).
- **Daily cap on auto-approved actions.** `max_auto_approvals_per_day` (defaults, default 200; per profile; 0: none). Past it each request is asked, with one line a day saying why. The count survives a restart.
- **Approvals through a restart.** Open requests are kept in `~/.angelia/kept/asks.json`. A tmux pane that offers one again after a restart is joined to its first line: a reply to it, or a bare word, answers it. Kept ones older than the hook's 11-minute wait are dropped.
- **The same request twice is asked once.** A request that asks exactly what an open one asks gets no line; the open one's answer answers both.
- **A no with a reason.** `no <id> <reason>`, or a reply `no, <reason>` to the request's line, gives the agent the owner's words with the denial.
- **A new session gets a brief.** A Claude Code session whose transcript is gone, and every chat after `/backend`, starts with the chat's last messages (up to 16, cut short, quoted as data). Codex and pi carry it with the next message. Kept only for this in `~/.angelia/kept/recent.json`; `defaults.session_brief: false` keeps nothing.
- **"Always allow", offered from evidence.** After `defaults.always_offer_after` (default 30) owner yeses to one MCP tool, web domain or web search, with almost no no, the owner's private chat is offered that one approve rule. `/always <code>` writes it to the table the way `/backend` does. Never for shell or file edits, never in a group.
