# Angelia

**Your coding agent. Your personal assistant.** The coding agent CLI you already trust becomes the brain of your personal assistant. You reach it from WhatsApp or Telegram; it runs on your own Mac.

<p align="center">
  <a href="https://useangelia.com/#demo"><img src="https://useangelia.com/angelia-demo.gif" alt="A message from a phone reaches Claude Code on the Mac; the answer comes back to the chat, and a commit waits for the owner's yes" width="100%"></a>
</p>

```bash
curl -fsSL https://useangelia.com/install | sh
```

<p align="center">
  <a href="https://useangelia.com">Website</a> | <a href="docs/reference.md">Docs</a> | <a href="https://github.com/korengast/angelia/releases">Releases</a>
</p>
<p align="center">
  <a href="https://useangelia.com"><img src="https://img.shields.io/badge/Website-useangelia.com-D06B6B?style=for-the-badge" alt="Website"></a>
  <a href="https://github.com/korengast/angelia/releases/latest"><img src="https://img.shields.io/github/v/release/korengast/angelia?style=for-the-badge&label=Release%20(signed)&color=1A120D" alt="Latest release, signed"></a>
  <a href="#backends"><img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux-A8474B?style=for-the-badge&logo=apple&logoColor=white" alt="macOS and Linux"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=for-the-badge" alt="License: MIT"></a>
</p>

It works with your files, your tools and the subscription you already pay for. Give each part of your life its own chat and its own folder, and each one gets its own instructions and memory.

Angelia runs no model of its own. It carries messages, files and approvals between your chats and your agent. Around that it sets up scheduled jobs, can keep notes in a profile's memory folder (off by default), and loads the plugins you accept. Bring the CLI you use, keep its skills and MCP servers, and switch any time: see [Backends](#backends).

> In Greek myth Hermes carried the words of the gods. His daughter **Angelia** (Ἀγγελία, *message, tidings*) inherited only the message itself: not the wisdom in it, not the decision behind it, just the promise that what was said in one place would arrive whole in another. That is the entire ambition of this project.

<table>
<tr><td><b>Lives in your chats</b></td><td>WhatsApp and Telegram, groups included, from one small daemon. It answers only when mentioned, and only the people you allow.</td></tr>
<tr><td><b>One chat, one folder</b></td><td>Each topic gets its own folder and memory, each chat its own session: the house, money, a side project. Instruction files, settings, MCP servers and hooks work exactly as in your terminal.</td></tr>
<tr><td><b>You approve risky steps</b></td><td>Before a command the profile does not allow on its own, the chat shows it and waits for your <code>yes</code>. No answer means no.</td></tr>
<tr><td><b>Voice, photos and files</b></td><td>Send a voice note, a photo or a PDF; get files and voice notes back. Speech is turned into text and back on your machine.</td></tr>
<tr><td><b>New chat, new assistant</b></td><td>Mention the bot in a new group (or just write there, with <code>onboard.mention: any</code>) and it sets up its own folder, then asks what the group is for.</td></tr>
<tr><td><b>Scheduled check-ins</b></td><td>A morning summary, a weekly report. Your operating system runs the timer; the answer lands in the chat.</td></tr>
<tr><td><b>Safe by default</b></td><td>Every profile is compiled with deny rules for your credentials and the other profiles' folders, and one whose rules were loosened is not started. Releases are signed, and the installer checks them.</td></tr>
<tr><td><b>Nothing lost when a platform is down</b></td><td>An answer that cannot go out while WhatsApp or Telegram is down is kept, also through a restart, and sent when the platform is back. With <code>hold_unmatched_minutes</code> on, a message from a chat with no route yet is held and replayed once you route it.</td></tr>
<tr><td><b>Plugins, if you want them</b></td><td>Experimental. Small in-process extensions that run only after you accept them, such as a reply-language guard. Off unless you turn one on. A plugin is daemon code. It can read every chat, secret and file the daemon can.</td></tr>
<tr><td><b>No new bill</b></td><td>No second model, no Angelia server, no telemetry. API keys are kept out of the agent's environment, so no chat can move you to per-token billing.</td></tr>
</table>

---

## Quick start

### macOS

```bash
curl -fsSL https://useangelia.com/install | sh
```

https://github.com/user-attachments/assets/2532dfea-d4f9-4d07-830d-d1fa084e0690

The installer checks Node, fetches the newest release, **verifies its signature** (release keys `SHA256:74hZgwt/ABiUQz6C9A1r7hpHZtCRq1KfC1KvvCR1ys0` and, for releases the release workflow signs, `SHA256:+9Y9DX+JEDqt5Kxkfr83lQ/cKdo1E2pPgQT10ssc5Lw`), installs it and starts the setup wizard. The wizard asks for a bot token and which CLI to use, makes your first profile, and pairs the chat when you send the bot a message.

Or with npm, the same package the installer builds:

```bash
npm install -g --ignore-scripts angelia-gateway
angelia init
```

npm only warns (EBADENGINE) about a Node without the fix and installs anyway, so check `node --version` against the versions below first. npm does not check the release signature the way the installer does; from 0.3.21 on, each release on npm is published by the release workflow with npm provenance (`npm audit signatures` checks it).

You need:

- **Node 22.23.4+, 24.22.1+ or 26.12.1+** and **git** (it comes with the Xcode command line tools).
- **A supported coding agent CLI**, installed and signed in to your own account. See [Backends](#backends).
- **A Telegram bot.** Open [@BotFather](https://t.me/BotFather), send `/newbot` and keep the token ready. It is stored on your disk, never in a chat.
- **On Linux:** Node 22.23.4+ from nodejs.org or nvm (distro Node is usually older), and `git`. `tmux` from your package manager is fine, but below 3.7 Angelia prints a warning; the `brew` advice here is for macOS.
- **For Claude Code, tmux:** `brew install tmux` (3.2 or newer; 3.7 or newer recommended). A new Claude Code profile runs in it (`tui: true`), so the chat also shows up in the Claude app (a customer profile's does not) and goes on through a restart. Setup offers to install it; without it, or with one older than 3.2, the profile runs in print mode (`tui: false`). A profile you already have keeps its mode. In tmux mode the chat gets only the answers to its own messages; when background work ends, the agent posts the result itself with `angelia send` ([ADR 0018](docs/decisions/0018-woken-turns-agent-posts.md)).
- Optional: `brew install openai-whisper ffmpeg` for voice notes.

After installation:

```bash
angelia service install   # keep it running: starts at login, comes back after a crash
```

Then send *"what is in this folder?"* to your bot. The agent answers from the profile's folder.

> **Linux is experimental:** `angelia service install` writes a systemd user unit. On Ubuntu 26.04 with systemd 259 the service, a reboot with linger and `/restart` were measured; `angelia update`, a `$` in the config path and the `.inbox` link are not yet (the [runbook checks](docs/runbook.md#linux-server-over-tailscale)). `angelia init` offers the service on macOS only, so on Linux run `angelia service install` yourself. Sandboxed profiles work on Linux only with the extra bwrap step in the server guide, and not in `bypassPermissions`. `angelia jobs` works on Linux with systemd user timers, but a `run:` job of a sandboxed profile is refused there. Still macOS only until their sub-projects land: voice replies and the pi and agy backends. [Angelia on a Linux server](docs/linux-server.md) walks a VPS from empty to running. **Windows:** not yet.

---

## Getting started

```bash
angelia init                         # setup wizard: Telegram and/or WhatsApp, CLI, first profile, pair the chat
angelia status                       # what is running, and which chats are warm
angelia check-config                 # validate routing.yaml and warn about risky combinations
angelia profiles                     # every profile and the chats routed to it
angelia profile add <platform:chat>  # a new profile and route for a chat, by hand
angelia compile <profile> --write    # write a profile's tools and deny rules into its CLI settings
angelia accept [--check]             # take your edits to routing.yaml (or list them first)
angelia reload                       # make accepted edits live with no restart
angelia pair                         # link WhatsApp by QR
angelia jobs install                 # turn each profile's angelia-jobs.yaml into timers
angelia jobs add <job> --every 8h --turn <text> --profile <p>   # one job, checked and installed (a profile's agent too, with jobs.agent_edit: true)
angelia plugin install <name>        # a first-party plugin by short name (language-guard)
angelia worktree add <branch>        # a git worktree for a sandboxed agent, made by the daemon outside the sandbox
angelia send <chat> <text>           # post into a chat from any script
angelia turn <chat> <text>           # ask that chat's agent; the answer lands in the chat
angelia update                       # install the newest signed release; your profiles are not touched
angelia guide                        # the manual your agent reads before it changes the setup
```

📖 **[Full reference →](docs/reference.md)**

---

## How it works

Four words, and one file that ties them together.

- **Profile.** A folder where your agent works: its instruction file, its memory, its settings. The agent opens there exactly as in your terminal.
- **Route.** One line that sends one chat to one profile.
- **Session.** Every chat keeps its own conversation with the agent, across restarts.
- **Owner.** Who may approve what the agent wants to run and use the chat's commands. In a direct chat, that is you.

```yaml
profiles:
  coding: { cwd: ~/.angelia/workspace/profiles/coding, permission_mode: acceptEdits, add_dirs: [~/code] }
  house:  { cwd: ~/.angelia/workspace/profiles/house,  permission_mode: acceptEdits }

routes:
  - { platform: telegram, chat: 111111111,      profile: coding }
  - { platform: telegram, chat: -1001234567890, profile: house, owners: [111111111], allow_from: [111111111, 333333333] }

telegram: { token_env: TELEGRAM_BOT_TOKEN }
```

Shorter still: give a profile a `role`. `owner` is an everyday profile of yours with full access, `customer` faces other people and is sandboxed and locked down, `admin` keeps the instance. Anything you write on the profile wins over its role ([Roles](docs/reference.md#roles)).

A route can also set its own `backend`, `model`, `effort`, `bin` or `tui`, so one profile folder and its memory can answer one chat on Claude Code and another on Codex ([ADR 0019](docs/decisions/0019-route-backend.md)).

The wizard writes this file for you, in `~/.angelia/workspace/routing.yaml`. With onboarding on, a new chat adds its own profile and route the first time you mention the bot there; with `onboard.mention: any`, your first message there is enough.

---

## Chat commands

Answered by Angelia itself, without spending a token. Registered in Telegram's command menu.

| Command | What it does |
| --- | --- |
| `/new` | Start a fresh session; the old one stays in history. Messages still waiting are dropped |
| `/resume` | List past sessions and switch back to one |
| `/stop` | End the current turn and drop the messages waiting behind it (the answer says how many) |
| `/status` | The active session, its turns and last use. In a Claude Code chat, an owner also gets the line that opens the same session in a terminal |
| `/model`, `/effort` (also `/thinking`, `/reasoning`) | Alone: the one in use and the choices the CLI offers. With a value: set it for this session only |
| `/router` | Alone: native router status and options for this CLI (Claude Code Advisor, Antigravity Orchestrator). With `on`, `off`, `<choice>`, or `default`: set for this session only |
| `/backend` | Alone: the CLI in use and the ones installed. `/backend codex`: move this profile to another CLI, with a fresh session |
| `/sh <command>` | Run a shell command in the profile folder, no agent (opt-in per profile) |
| `/log [N]` | The last permission decisions in this chat (15, at most 50): approved or refused by the profile's rules, allowed or denied by you, timed out, asked past the daily cap |
| `/always [code]` | In your private chat: the approve rules you have earned (30 yeses to one MCP tool, web domain or web search, with almost no no). `/always <code>` adds one to the profile's `permissions` |
| `/role` | Alone: this profile's role. `/role customer`: open this chat to everyone in it, with the agent locked down and in a new session |
| `/resend` | After a usage limit that named its reset time: send the message again once, a minute after the reset. `/resend off` cancels |
| `/reload` | List your edits of the routing table, and make them live on your yes, with no restart |
| `/restart` | Check the routing table, then restart Angelia; it says "back up" when it is |
| `/help` | The list |

Owners only, except `/help` and `/status`. A plugin can add owner-only commands of its own. Any other slash command goes to your CLI, so its own commands (`/compact`, a custom one) work from the chat too.

### From the terminal to the chat

Working in Claude Code at your desk and want to go on from your phone? Type `/angelia-handoff` in that terminal session. `angelia compile --write` installs the command for every terminal session on the machine. Where it goes depends on the folder:

- **A profile's own folder:** the session itself moves. It becomes that chat's active session, the chat gets a one-line summary, and you go on where you left off. Type `/exit` in the terminal, so the two don't split.
- **A folder inside a profile's `add_dirs`, or any other folder:** the session stays in the terminal. The chat of that profile, or of `defaults.handoff` for folders no profile reaches (a profile, or one chat such as `whatsapp:<id>` when that profile has several), starts a fresh session from a written brief and the project's path.

If that chat is in the middle of a turn, the turn goes on in the background. `/status` shows it, a permission it asks for is told to the chat and waits for you, and `/resume` takes it back.

### From the chat to the terminal

Back at your desk? In a Claude Code chat, `/status` ends with a line such as `cd ~/work/bot && CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 claude --permission-mode acceptEdits --resume <id>`. Paste it in a terminal and the same session opens there, in the profile's folder, with its permissions, model, extra folders and MCP servers. If `/status` says *warm*, send `/stop` in the chat first, and type `/exit` in the terminal before you write in the chat again, so the two don't split. The chat's own keys (capability tokens, its Angelia API token) stay with the chat. Only owners get the line: it names folders on your machine, and `/status` is open to everyone in a group.

---

## WhatsApp

`angelia init` offers WhatsApp beside Telegram: it opens a local page with a QR code; on the phone that owns the number, choose *Linked devices > Link a device* and scan it. Then you send the number a message from the chat it should answer, and confirm. On an existing setup, add `whatsapp: { auth_dir: ~/.angelia/wa }` to the table, run `angelia accept`, then `angelia pair`, then `/restart`. Then send the number a message from the chat it should answer, take that chat's id from `~/.angelia/daemon.log`, add a `platform: whatsapp` route for it, and `/restart` again (then `/restart confirm` if it lists new rights).

> **Use a second, established number, not your personal one.** Angelia ignores what its own account sends, so on your personal number it would not hear you, and it would answer as you. Its link can also read every chat on that account. And WhatsApp bans newly created numbers that start acting like robots, often within hours.

---

## Security in one minute

An assistant that can read your files can be talked into reading them aloud. Read the [security model](docs/security.md) before you give the bot to anyone but yourself.

- Only chats in the table reach the agent. In a group, only the owners are heard unless you name others.
- Only owners approve commands, change the session or restart. A group member's "yes" approves nothing. In a group where every member is an owner, a bare `yes` answers as in a direct chat.
- A Claude Code profile may read its own large tool outputs (`tool-results`), never a transcript or another profile's folder.
- A helper outside the agent can ask the daemon whether the running turn came only from owners before it does an admin action ([turn origin](docs/reference.md#features-in-detail)).
- What the agent may do is its CLI's own permission mode. For a profile other people talk to, keep a cautious mode or set `sandbox: true`.
- Prompt injection is not solved: a web page or a forwarded message can still talk the agent into anything its permission mode allows.

Found a hole? Report it privately: [SECURITY.md](SECURITY.md).

---

## Backends

| CLI | `backend:` | Status | Needs |
| --- | --- | --- | --- |
| Claude Code | `claude-code` (default) | supported | 2.1.270 or newer, signed in to claude.ai |
| Grok Build | `grok` | supported | 1.0.13 or newer, `grok login` |
| Codex | `codex` | supported | 0.157 or newer, `codex login` |
| pi | `pi` | supported | 0.80.4 or newer (tested on 0.86 and 0.87), macOS, a login or key for a provider |
| Antigravity CLI | `agy` | supported | 1.5.14 or newer (Gemini models), macOS, a Google sign-in (run `agy` once) |
| OpenCode | | coming soon | |

Each chat keeps one warm process, so a message never waits for a CLI to start. Permission prompts reach the chat on all five. Codex runs inside its own sandbox, which the operating system enforces: Angelia hands it the profile's rules, so it writes only in its folders and cannot read your credentials or the other profiles, shell commands included. pi has no sandbox of its own, so Angelia puts every pi shell command and every file read and write inside macOS's sandbox, made from the same rules. agy runs whole inside macOS's sandbox the same way, and Angelia's gate answers each of its permission requests from the rules; tmux mode and `chrome: true` stay Claude Code only, and subagents are partial on agy ([what works on each backend](docs/reference.md#what-works-on-each-backend)). agy reads a `GEMINI.md` that Angelia writes from `CLAUDE.md` before each start, and a model change can apply in place, in the same session. A sandboxed agent (pi, agy) gets a git worktree from `angelia worktree add <branch>`: the daemon runs git outside the sandbox, and `.git` stays closed inside it. A route can override its profile's backend. Every CLI plugs into the same small interface in `src/brain/`. The rest of Angelia works through that interface, and asks which CLI is running only where the CLIs differ, such as their settings files, model lists and tmux mode.

---

## Documentation

| Page | What's covered |
| --- | --- |
| [Features in detail](docs/reference.md#features-in-detail) | Sessions, gating, onboarding, the permission relay, files, voice, delivery, jobs, export |
| [Your CLI brings the capabilities](docs/reference.md#your-cli-brings-the-capabilities) | Skills, MCP servers and folders per profile, compiled into each CLI's settings |
| [Setting things up by hand](docs/reference.md#setting-things-up-by-hand) | Profiles, Telegram, the table, WhatsApp, Chrome, `/sh`, the service, updates |
| [The instance](docs/reference.md#the-instance) | `~/.angelia`: the workspace in git, and the state that never is |
| [Files](docs/reference.md#files) | Every file Angelia keeps, and what is in it |
| [Plugins](docs/reference.md#features-in-detail) | Installing, accepting and configuring plugins per instance, profile or chat; [language-guard](plugins/language-guard/README.md) |
| [Local API](docs/api.md) | Scripts and agents talk to the daemon: tokens, routes, events, the OpenAPI document, tested example clients |
| [Security model](docs/security.md) | Who can reach and command the agent, secrets, the sandbox, logs, what leaves your machine |
| [Runbook](docs/runbook.md) | Day-to-day commands, known failures and their fixes, cutting a release, uninstalling |
| [Decisions](docs/decisions/) | Why it is built this way, with the CLI versions each finding was measured on |

---

## FAQ

**What does it cost?** Angelia is free and MIT-licensed. You pay only for your CLI's own subscription. Telegram bots and linked WhatsApp devices are free.

**Does anything go through an Angelia server?** No. There is no Angelia server, account, telemetry or update check. Each turn goes to your CLI's model provider under that CLI's terms. Telegram keeps bot messages on its servers; WhatsApp messages are end-to-end encrypted to the linked device.

**Why not Remote Control or Claude Code channels?** They are good at different things. See [four ways to reach Claude Code from your phone, compared](https://useangelia.com/guides/claude-code-whatsapp-telegram/), including when not to use Angelia.

**Does my computer have to stay on?** Yes, the agent runs on it. A Mac mini or an always-on laptop is the usual home.

**Can other people in a group use it?** Yes, if you list them in `allow_from`. They can talk to the agent; they cannot approve its commands.

**How do I update?** `angelia update` installs the newest signed release and never touches your profiles. Then send `/restart`.

**How do I remove it?** Six commands, in the [runbook](docs/runbook.md#uninstall).

---

## Non-goals

Angelia is not an agent and will not become one. No second model, no skills system, no memory database, no job scheduler in the daemon, no plugin marketplace. Knowledge belongs in plain files in the profile's folder. If you turn [memory](docs/reference.md#features-in-detail) on, the daemon has your own CLI write session notes there and merge them once a day. Scheduled jobs belong to the operating system; `angelia jobs` only sets them up. No payments: the agent sends you a checkout link and you pay on your phone.

**Next:** an OpenCode backend. `/profile` to switch which assistant answers a chat.

---

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: it is short.

```bash
git clone https://github.com/korengast/angelia && cd angelia
npm ci --ignore-scripts && npm run build
npm test                                          # macOS with tmux: types, the suite, then a real pack and install
ANGELIA_STATE_DIR=$(mktemp -d) npm run dev -- init  # a scratch instance that never touches yours
```

- 🐛 [Issues](https://github.com/korengast/angelia/issues)
- 🔐 [Security reports](SECURITY.md), privately, never in an issue
- ✉️ [info@useangelia.com](mailto:info@useangelia.com) for anything that is not a bug report

---

## License

MIT — see [LICENSE](LICENSE).

If Angelia is useful to you, a star helps other people find it.
