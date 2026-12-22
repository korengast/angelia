# Spec: profile roles and routing shortcuts

Status: approved 2026-12-22, built as written here; updated the same day after a review (sessions, the shell, the folder's own settings). The reasons are in [ADR 0026](../decisions/0026-profile-roles.md).

## 1. Goal
A short routing.yaml. Most profiles are the owner's own (full access, auto-approve); some face customers (locked down,
opened one setting at a time). A table that uses none of the new keys parses to exactly the same Config as before.

## 2. New keys (all optional)
- `profiles.<name>.role: admin | owner | customer`, `defaults.role` (owner or customer only; admin is always named on the profile)
- top-level `owners: [platform:id]` (a bare id when the table sets up one platform only)
- `profiles.<name>.cwd` may be omitted: `<table's folder>/profiles/<name>`
- `defaults.backend | model | effort | router | tui`

## 3. Order of precedence
Written on the profile or route > role > `defaults.*` > built-in default.
So a customer ignores defaults.connectors, defaults.memory, defaults.capabilities and defaults.max_in_per_hour.
"Written" means the key is present in the YAML, even when its value equals the built-in default.
Nested blocks (`jobs`, `memory`) merge per key. `permissions` is replaced whole, except that a customer's rules with no
`default` keep `refuse`. A customer's `memory` names every key that points somewhere, so turning `dream` on for it takes no
prompt, model or shared lessons file from `defaults.memory`.

## 4. Role values
| field | admin | owner | customer |
|---|---|---|---|
| permission_mode | bypassPermissions | bypassPermissions | acceptEdits |
| permissions | - | - | refuse |
| unsafe_ok / shell | true / true | true / true | false / false |
| sandbox | false | false | true |
| isolated | false | false | true |
| shared_write | true | false | false |
| connectors | all | all | granted |
| capabilities | all but denied | all but denied | only those listed |
| answer_from / accept_from | ["*"] | ["*"] | [] |
| jobs.agent_edit | unset (shared_write guard) | true | false |
| chrome / media_tags / agent_commands | unchanged | unchanged | false / false / [] |
| a shell for the agent | yes | yes | none, unless an approve rule names a command (needs unsafe_ok) |
| the owner's own `~/.claude` settings and CLAUDE.md | loaded | loaded | not loaded |
| memory | defaults | defaults | session_notes, dream: false; no model, prompt or shared lessons |
| max_in_per_hour | defaults | defaults | 20 |
| other profiles' folders | read and edit | denied | denied |
| own instructions and settings | instructions yes | instructions yes | denied |
| route allow_from (omitted) | owners only | owners only | ["*"] |
| route mention (omitted, group) | any | any | required |
| the user of a DM route counts as an owner (`dm_owner`) | yes | yes | no |

- "All but denied": every declared capability, minus defaults.deny, `except`, `deny`. Listing one on the profile lifts
  defaults.deny as today. `except: ["*"]` turns the automatic grant off.
- Admin and other profiles: only otherProfileRules is lifted. State, credentials, private_paths, keys/ stay denied, and so
  do the other profiles' launch files (LAUNCH_FILES: settings, .mcp.json, angelia-jobs.yaml).
- Customer locked files: Edit deny on CLAUDE.md, CLAUDE.local.md, AGENTS.md, GEMINI.md at any depth, every file one of them or a
  file in .claude/ imports (wherever it is, and by its real path too), .claude/**, .agents/**, .codex/**, .pi/**, and the launch
  files, in every folder the profile may write (`add_dirs`, directory capabilities), not only its own. In the sandbox they hold for
  commands too. An instruction file or an import that cannot be read stops the start, and so do more than 20,000 folders to look through.
- Skill, command and agent files in the CLI folders may not name `allowed-tools`, `tools`, `permissionMode`, `hooks` or `mcpServers`, and
  no plugin may sit there: refused at `/role customer` and before every start. A skill capability listed on the profile is the owner's choice.
- Customer tools: started with a fixed list of built-in tools (`--tools`), so none that reaches other sessions; `Bash` and
  `Monitor` are denied by rule as well. `.claude/settings.json` and `settings.local.json` may hold nothing that grants: checked
  against a list of what is allowed, at `/role customer` and before every start.
- Creating a missing locked file is denied as well, also in subfolders. A change needs the owner or an admin profile.

## 5. Load rules
1. admin on any route with `allow_from: "*"`: error, whatever the sandbox or unsafe_ok. Named non-owners: warning.
2. owner on an open group: today's rule stays (error when unsandboxed). Named non-owners: warning, since they get full access.
3. customer on a group with non-owners: `permissions.approve` loads without unsafe_ok when sandbox is on, default is refuse,
   permission_mode is anything but bypassPermissions, and every rule is narrow. Narrow = one exact MCP tool (`mcp__crm__lookup`)
   or `WebFetch(domain:host)`. Not narrow: a whole MCP server, a bare tool, any Bash, Read or Edit rule, Agent.
   Those still need unsafe_ok. check-config prints one note per route, naming the rules. approve-all: error even with unsafe_ok.
4. customer with bypassPermissions on an open group: error, with or without a sandbox (on Linux the sandbox does not
   hold in bypass; docs/linux-server.md).
5. customer on a backend other than claude-code: error in v1 (also through a route's `backend:` or /backend). grok has no
   sandbox here; Codex runs sandboxed commands without asking, which breaks "no shell".
6. customer whose sandbox cannot start on this host: Claude Code does not start (`sandbox.failIfUnavailable`, compiled in and
   checked before each start), and the chat gets the usual line for a failed start. `sandbox: false` on the profile is legal, with a warning.
   A customer profile that was not compiled as one does not start either, whatever its sandbox.
7. The rules for tables without roles do not change. A DM with `dm_owner: false` counts for them as a group others write in, with
   or without a role.

## 6. Shortcuts
- `owners` fills, when omitted: each route's owners (its platform only), onboard.owners (with the platform kept: an
  id there counts on its own platform only), turn_origin.owners. It never
  creates turn_origin.socket. An explicit list replaces it, an explicit [] means none.
- The CLI defaults apply when the profile's backend is the defaults' backend; another backend inherits none of them.
- A bare id with two platforms set up: error that shows the platform:id form.

## 7. Implementation shape
- One pure function `expandRoles(raw, base)` in src/instance/config/, called in loadConfigText after withoutRemoved and
  before Config.safeParse. It never writes YAML. Writers (onboard, switch-backend, approve-rule, connect) edit the raw document, so
  a short table stays short.
- `role` stays in the parsed Profile: resolveProfile, otherProfileRules, the instruction lock and the load rules read it.
- accepted.json holds the expanded table and is read back without expanding. So a role change, and a later Angelia
  version that changes a field a role sets, both show as changes the owner confirms. The list leads with the role line. What a role
  means beyond fields (all capabilities, admin's reach, the customer lock) is code: a new capability's line names the profiles that get
  it by role, and a change of the rest belongs in the release notes.
- Downgrade: an older Angelia refuses `role` as an unknown key, in the table and in accepted.json. State it in the release notes.
- `angelia profiles` (and --json) shows the role and which values were set over it. check-config prints the same.

## 8. New profiles
Applies only when defaults.role or onboard.profile.role is set. Otherwise onboarding is unchanged.
1. A new profile starts as owner, even when the role set there is customer. Only owners can talk to it: `onboard.allow_from` is not
   used, and check-config says so.
2. The agent's first question: is this chat for the owner, or for customers? The question is added after the onboarding prompt, the
   shipped one or an owner's own.
3. For customers: the agent finishes its instructions first, while it still can, then tells the owner to send `/role customer`.
4. `/role customer` is a chat command, so an agent cannot give it. Only an owner of the instance can (as for /always). The daemon first checks
   that it can be done, and a refusal cuts nothing. It then ends every agent of the profile (a forum group has one per topic), writes the role, takes off the profile every setting that could grant something (and lists them), compiles, records the
   accepted table and starts NEW sessions with no brief. A failure puts the table and the compiled rules back; what ran was ended.
5. It goes owner -> customer only, for a profile with exactly one route, on Claude Code, whose folder's Claude settings and skill, command and agent files grant nothing
   and whose scheduled jobs run no command and name no tools. The reply names what stays: other jobs, notes in memory/, plugins of the whole instance. Every other role change is a table edit plus /restart confirm.
6. A session never crosses between an owner's time and a customer's (`SessionRow.customer`), either way and however the role changed: by
   command, by hand, or by a daemon that died halfway. The old one is not resumed, by a message or by /resume, and its pane is ended. The messages kept for a brief go with it.

`angelia init` offers `role: owner` as a fourth permission mode; its default stays acceptEdits.

## 9. Known limits (docs/security.md)
- Owner profiles are unsandboxed with a shell. The deny rules stop their file tools, not a program they run. So owner vs admin
  is a guard against mistakes, not a wall. `sandbox: true` on an owner profile that reads mail or the web narrows it.
- An admin that reads customer-written files (leads.md) can meet injected text there.
- All chats of one customer profile share one folder: what one customer has it write, it can read for another.

## 10. Tests
- Snapshot: every example and fixture table without new keys parses to an identical Config, before and after.
- Each cell of the section 4 table; explicit value over role; role over defaults; nested merge.
- Each load rule, pass and fail; narrow and not narrow rules.
- Compile: customer's locked files (existing, missing, imported), admin's lifted rules, launch files still denied.
- accepted: role change pending; changed role meaning pending; free fields still free.
- Role switch: non-owner yes refused, agent cannot target another profile, rollback, new session.
- The /role flow through the real WhatsApp adapter with only the network faked. Live test on a server before release.
