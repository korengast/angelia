import { z } from 'zod';
import { normalizePrivatePath } from '../../core/paths.js';
import { parseRule, type PermissionPolicy } from '../../core/permission-rules.js';

/** The languages of the daemon's chat lines (core/lines.ts): notify and relay, jobs, permission requests and their answers (and the "only an owner" refusal), /stop /new /resume, the stall warning and stop, scheduled-turn errors. Other lines stay English. */
export const Language = z.enum(['en', 'he']);
export const PermissionMode = z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan']);
export const Effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

/** An environment variable's name, never its value: secrets stay in ~/.angelia/env, outside git. */
const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'an environment variable name, not a value (secrets stay in ~/.angelia/env)');

// Every object that holds settings is strict. Unknown keys used to be dropped without a word, so a
// misspelt `sanbox` or `denny` loaded as the default, and for sandbox, isolated and deny the default
// is the less safe one. A misspelt deny name is already fatal; a misspelt key should be too.

/**
 * A tool, skill, MCP server, folder or Claude app connector a profile may use, compiled into the profile's own files by
 * `angelia compile`. The daemon never reads these; see src/capabilities/.
 */
export const Capability = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('command'), run: z.string().min(1), when: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('skill'), path: z.string().min(1), when: z.string().optional(), secrets: z.array(z.string()).default([]) }).strict(),
  z.object({
    kind: z.literal('mcp'),
    command: z.string().optional(),
    args: z.array(z.string()).default([]),
    url: z.string().url().optional(),
    env: z.array(EnvName).default([]),
    when: z.string().optional(),
    secrets: z.array(z.string()).default([]),
  }).strict().refine((c) => !!c.command !== !!c.url, 'an mcp capability has either command or url'),
  z.object({ kind: z.literal('directory'), path: z.string().min(1), when: z.string().optional() }).strict(),
  /** A Claude app connector (claude.ai Gmail, Calendar, Drive...), matched by the address it serves
   *  from, as Claude Code's allowedMcpServers matches it (`*` is a wildcard). Claude Code only; checked
   *  in load.ts (connectorUrlProblem). */
  z.object({ kind: z.literal('connector'), url: z.string().min(1), when: z.string().optional() }).strict(),
]);

/** One permission rule, in Claude Code's own syntax (`Bash(git push *)`, `Read(~/.ssh/**)`, `mcp__gh`):
 *  a fixed pattern Angelia matches in code (core/permission-rules.ts). One it cannot check fails the load. */
const PermissionRule = z.string().superRefine((s, ctx) => {
  const r = parseRule(s);
  if (typeof r === 'string') ctx.addIssue({ code: 'custom', message: r });
});
const PermissionRules = z.array(PermissionRule).default([]);
export const PermissionLevel = z.enum(['refuse', 'ask', 'approve']);
/** What Angelia does with a request the CLI asks about (docs/reference.md, Permission levels). A word
 *  alone is the default with no rules. Rules beat the default; refuse is checked first, then ask, then
 *  approve. Named levels: refuse all = refuse; refuse some = ask + refuse rules; ask all = ask; ask
 *  some = ask + approve rules; approve all = approve. */
export const Permissions = z.union([
  PermissionLevel,
  z.object({ default: PermissionLevel.default('ask'), refuse: PermissionRules, ask: PermissionRules, approve: PermissionRules }).strict(),
]);

/** The profile's permission levels, from `permissions` or the older `permission_prompts` (chat is
 *  ask, deny is refuse). The load refuses a profile whose two disagree (Profile's check). */
export function permissionPolicy(p: { permissions?: z.infer<typeof Permissions>; permission_prompts?: 'chat' | 'deny' }): PermissionPolicy {
  const v = p.permissions;
  if (typeof v === 'string') return { default: v, refuse: [], ask: [], approve: [] };
  if (v) return { default: v.default, refuse: v.refuse, ask: v.ask, approve: v.approve };
  return { default: p.permission_prompts === 'deny' ? 'refuse' : 'ask', refuse: [], ask: [], approve: [] };
}

/** Which Claude app connectors a Claude Code profile loads (Profile.connectors, defaults.connectors). */
export const ConnectorMode = z.enum(['granted', 'all']);

export const BACKENDS = ['claude-code', 'grok', 'pi', 'codex', 'agy'] as const;
// One word that cannot pass for a flag: it goes on the CLI's command line, and needs no confirm (accepted.ts).
const Model = z.string().regex(/^[^\s-]\S*$/, 'a model name: one word, not starting with -');
export const RouterSetting = z.preprocess((v) => {
  if (typeof v === 'string') {
    const lower = v.trim().toLowerCase();
    if (lower === 'on') return true;
    if (lower === 'off' || lower === 'none') return false;
  }
  return v;
}, z.union([z.boolean(), Model]));

/** Installed plugin identifier (`~/.angelia/plugins/<id>`). */
export const PluginId = z.string().regex(
  /^[a-z0-9][a-z0-9_-]{0,63}$/,
  'plugin id: lowercase letters, digits, - and _, starting with a letter or digit (max 64)',
);

/** Instance-wide plugin configuration entry in `plugins:`. `false` acts as a kill-switch even if enabled per profile. */
export const InstancePluginEntry = z.union([
  z.boolean(),
  z.object({
    enabled: z.boolean().default(true),
    config: z.record(z.string(), z.unknown()).default({}),
  }).strict(),
]);

/** Per-profile plugin entry in `profiles.<name>.plugins:`: `true`, `false`, or plugin-specific config object. */
export const ProfilePluginEntry = z.union([
  z.boolean(),
  z.record(z.string(), z.unknown()),
]);

const SavedBackend = z.object({ model: Model.optional(), effort: Effort.optional(), router: RouterSetting.optional(), bin: z.string().optional(), tui: z.boolean().optional() }).strict();

const SessionPrefix = z.string().regex(/^angelia(-[A-Za-z0-9]+)*$/, 'session_prefix: angelia, or angelia- and letters, digits and dashes (angelia-vps): Angelia finds its own panes by that start')
  .refine((s) => !/^angelia-canary(-|$)/i.test(s), 'session_prefix: angelia-canary is the self-test\'s own');

/** Memory settings (core/memory/settings.ts): each key optional, so a profile replaces only the keys it names. */
const MemoryPartial = z.object({
  session_notes: z.boolean().optional(),
  dream: z.boolean().optional(),
  dream_at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'memory.dream_at: HH:MM, like 03:30').optional(),
  model: z.string().optional(),
  dream_prompt: z.string().optional(),
  max_bytes: z.number().int().min(1000).max(10_000_000).optional(),
  shared_lessons: z.string().optional(),
}).strict();

/** What a profile is for (roles.ts, docs/plans/roles.md): admin keeps the instance, owner is an everyday
 *  profile of the owner's, customer faces other people. Each sets the fields the profile leaves out. */
export const Role = z.enum(['admin', 'owner', 'customer']);

export const Profile = z.object({
  /** Expanded before this schema reads the table (roles.ts); kept here for what is no field: which
   *  capabilities come by themselves, whose folders open, which files are locked. */
  role: Role.optional(),
  /** Omitted in the table: profiles/<name> next to it (roles.ts). */
  cwd: z.string(),
  /** Capabilities this profile gets on top of defaults.capabilities; they also lift a default deny. */
  capabilities: z.array(z.string()).default([]),
  /** Default capabilities this profile does not get. With `connectors: all`, a connector named here
   *  is dropped from the account's connectors for this profile, as one under `deny` is. */
  except: z.array(z.string()).default([]),
  /** Claude Code only: which Claude app connectors of the account load. granted: only the `connector`
   *  capabilities the profile is given (deny by default). all: every connector of the account, ones
   *  added later in the Claude app included, but those it drops with except or deny (or defaults.deny).
   *  Unset: defaults.connectors. */
  connectors: ConnectorMode.optional(),
  /** Denied on top of defaults.deny. A profile's own deny beats everything. */
  deny: z.array(z.string()).default([]),
  permission_mode: PermissionMode.default('acceptEdits'),
  /** The older form of `permissions`. chat: ask the owners in the chat (yes or no), as `permissions: ask`.
   *  deny: refuse it at once without asking, as `permissions: refuse`; the agent hears "not permitted". */
  permission_prompts: z.enum(['chat', 'deny']).optional(),
  /** Per request the CLI asks about: refuse it, ask the chat, or approve it, by rules and a default. */
  permissions: Permissions.optional(),
  /** Claude Code only: the tools whose request, timed out in the chat, a plugin may still let through once in a turn of its
   *  own when the owner's yes comes later (ADR 0029). Exact names (`Write`, `mcp__mail__send`), no wildcards. None by
   *  default: name only a tool that does the same whenever it runs. Never one that runs commands, and a file only by its absolute path. */
  late_yes: z.array(z.string().regex(/^(?!mcp__)[A-Za-z0-9_-]+$|^mcp__[A-Za-z0-9_-]+?__[A-Za-z0-9_-]+$/, 'late_yes: the exact name of one tool, like Write or mcp__server__tool, with no wildcard')).default([]),
  /** Replaces defaults.max_in_per_hour for this profile. */
  max_in_per_hour: z.number().int().nonnegative().optional(),
  /** Replaces defaults.max_auto_approvals_per_day for this profile. */
  max_auto_approvals_per_day: z.number().int().nonnegative().optional(),
  model: Model.optional(),
  effort: Effort.optional(),
  router: RouterSetting.optional(),
  add_dirs: z.array(z.string()).default([]),
  unsafe_ok: z.boolean().default(false),
  shell: z.boolean().default(false),
  shell_timeout_seconds: z.number().positive().max(2_000_000).default(60),
  /** Launch the agent with Claude in Chrome (--chrome): browser tools inside the user's everyday Chrome. */
  chrome: z.boolean().default(false),
  /** The start of this profile's tmux pane and Remote Control name: <prefix>-<folder>-<id>. Unset:
   *  defaults.session_prefix, else angelia. Tells several instances apart in the Claude app. */
  session_prefix: SessionPrefix.optional(),
  /** Which local CLI answers this profile. claude-code: Claude Code. grok: Grok Build. pi: pi. codex: Codex.
   *  agy: Antigravity CLI over ACP (brain/agy.ts: Angelia's gate answers its requests, and it runs in macOS's sandbox). */
  backend: z.enum(BACKENDS).default('claude-code'),
  /** The backend's executable, when it is not `claude` / `grok` / `pi` / `codex` / `agy` on PATH or in the usual
   *  install folders. A full path; `~` is allowed. */
  bin: z.string().optional(),
  /** Claude Code only: run the agent as a real interactive session in tmux instead of print mode.
   *  Remote Control then reaches the Claude app, the session survives a daemon restart, MCP servers
   *  stay warm and slash commands behave as they do in a terminal. Unset is
   *  print mode, so an old table keeps its mode; what makes a new profile writes true (new-tmux.ts, ADR 0008). */
  tui: z.boolean().default(false),
  /** tmux mode only: a chat message that comes while a turn runs is typed into that turn, as a person
   *  types into a busy Claude Code, and the agent reads it at its next tool call; the turn's one answer
   *  answers both. Default on (unset is on). `false`: it waits for the turn to end and runs as a turn of
   *  its own, as before. Not read in print mode. */
  midturn: z.boolean().optional(),
  /** Written by `/backend`: the `model`, `effort`, `bin` (and `tui`) a CLI had before the profile moved
   *  off it, so a switch back puts them on again (instance/switch-backend.ts). Also read by
   *  `effectiveProfile`: a route whose `backend:` names that CLI takes them from here. */
  backends: z.partialRecord(z.enum(BACKENDS), SavedBackend).optional(),
  /** Read `MEDIA:<absolute path>` lines in the agent's own replies and attach that file, instead of
   *  letting the line through as text. Off by default: a model that quotes such a line in prose would
   *  otherwise send a file nobody asked for. Turn it on for a chat whose instructions use the convention. */
  media_tags: z.boolean().default(false),
  /** agy: how many answers to turns the agent started by itself (a background command's end) reach a
   *  chat in an hour; past it they are held and sent later as one message. Unset: 6. Teammates'
   *  messages have their own cap of 30. tmux mode sends no such answer since 0.4.17 (ADR 0018). */
  self_per_hour: z.number().int().min(1).max(60).optional(),
  /** tmux mode (ADR 0018): when a turn the agent started by itself (the end of background work a turn of
   *  the chat started) ends with an answer it did not post with `angelia send`, the chat hears one short
   *  line with no content, at most once in 30 minutes. `false` turns that line off. Unset: on. */
  woken_line: z.boolean().optional(),
  /** New session after this many hours of idle; its first turn gets the chat's last messages as a brief (0: off). Route over profile over defaults. */
  idle_new_hours: z.number().min(0).max(8_760).optional(),
  /** Memory: session notes and a daily dream, per profile over defaults (core/memory). */
  memory: MemoryPartial.optional(),
  /** The language of the daemon's chat lines in this profile's chats: notify and relay, jobs, permission requests and their answers (and the "only an owner" refusal), /stop /new /resume, the stall warning and stop, scheduled-turn errors; every other line stays English (core/lines.ts). Unset: defaults.language. */
  language: Language.optional(),
  /** `angelia notify`: the agent may ask to send send-only WhatsApp messages to other numbers (and, with
   *  `groups`, WhatsApp groups); each is sent only after the requester's yes. Off unless `enabled`.
   *  `max_recipients`: most targets in one request. `daily_cap`: messages this profile sends in a local
   *  day, on top of the instance's defaults.notify.daily_cap. The other limits are in defaults.notify. */
  notify: z.object({
    enabled: z.boolean(),
    groups: z.boolean().default(false),
    max_recipients: z.number().int().min(1).max(100).default(20),
    daily_cap: z.number().int().min(1).max(1000).default(20),
  }).strict().optional(),
  /** `angelia profile new`: an owner may ask this profile's agent for a new profile with a WhatsApp group
   *  of its own; each is made only after that owner's yes (core/new-profile.ts). Off unless `enabled`.
   *  Never for a customer or an isolated profile. The limit is in defaults.new_profiles. */
  new_profiles: z.object({ enabled: z.boolean() }).strict().optional(),
  /** The text the agent writes between tool calls goes to the chat as progress lines. `false`: only the
   *  turn's answer goes (a model that narrates its work in English still answers in the chat's language). Unset: on. */
  progress_lines: z.boolean().optional(),
  /** CLI slash commands every member of a group may send as commands, such as `compact`. Owners may
   *  send any; from anyone else, a message that starts with a slash is text in the envelope. */
  agent_commands: z.array(z.string().regex(/^[a-z0-9:_-]+$/i).transform((s) => s.toLowerCase())).default([]),
  /** Claude Code only: compile the CLI's own sandbox on (`sandbox.enabled`, no unsandboxed escape). The
   *  OS then holds every command the agent runs to the deny rules and to its own folder for writes, so
   *  the deny floor stops a program, not only the file tools. Network from the shell is blocked except
   *  what `sandbox.network.allowedDomains` lists in the profile's settings.local.json.
   *  Codex: its own sandbox is on unless this is `false` (then full access); see codex-config.ts.
   *  pi: every shell command runs in a macOS sandbox made from the deny rules unless this is `false`
   *  (then the rules hold only pi's file tools); see pi-gate.ts. */
  sandbox: z.boolean().optional(),
  /** Cut off from the other profiles: it cannot message them and they cannot message it, and it does
   *  not get the shared co-working folder (workspace/_common). For a profile other people talk to. */
  isolated: z.boolean().default(false),
  /** Profiles whose agents may ask this one a question (`angelia ask`), answered in a read-only copy
   *  of its session; "*" for every profile. Default none: an answer goes back to the asker, so a
   *  profile that was talked into it could otherwise pull this one's history and files out quietly.
   *  The owner may always ask, from a terminal. */
  answer_from: z.array(z.string()).default([]),
  /** Profiles whose agents may give this one a task (`angelia turn`): a turn in its own session, which
   *  can act. "*" for every profile; default none. The owner, jobs and this chat's own agent are not
   *  limited. A line (`angelia send`) needs no listing to reach the chat, labelled; its agent reads it at
   *  the next turn only when the sender is listed here. */
  accept_from: z.array(z.string()).default([]),
  /** May edit the workspace's _shared/ (doctrine every profile imports, the self prompt) and
   *  _capabilities/ (the skills and tools every profile runs). Default no: an agent that could edit
   *  them would reach every other profile. Give it to the one profile that keeps the instance. */
  shared_write: z.boolean().default(false),
  /** What the profile's own agent may schedule with `angelia jobs add|edit|rm` (jobs/job-rules.ts,
   *  ADR 0016). Each limit counts one job's starts in a day. A profile with shared_write (the one that
   *  keeps the instance) never edits its jobs this way; its job file stays the owner's. */
  jobs: z.object({
    /** May the agent change the profile's jobs at all. Default no: the owner turns it on per profile. */
    agent_edit: z.boolean().optional(),
    /** The line about a job change goes to the owner's chat and to the profile's chats it concerns.
     *  `false`: the owner's chat only (a chat that asked is told when no owner's chat was). Default on. */
    tell_chat: z.boolean().optional(),
    /** Each limit counts the starts in a day of all the jobs the agent wrote of that kind, together.
     *  Default 3 (one job every 8 hours, or three daily ones): each start is a model turn. */
    turn_runs_per_day: z.number().int().min(0).max(1440).optional(),
    /** Default 24 (hourly): a fixed line in a chat. */
    send_runs_per_day: z.number().int().min(0).max(1440).optional(),
    /** Default 288 (every 5 minutes): a script in the profile's scripts/. */
    run_runs_per_day: z.number().int().min(0).max(1440).optional(),
    /** A run: job for an agent that is neither sandboxed nor in bypassPermissions: its script would run
     *  unasked on a timer, where the agent asks before every command. Default no. */
    run_unsandboxed: z.boolean().optional(),
    /** Most jobs the agent wrote, enabled or not. Default 10. */
    agent_jobs_max: z.number().int().min(0).max(1000).optional(),
    /** Senders (platform:id, as turn_origin.owners) besides the chat's owners whose messages may lead the
     *  agent to change its jobs. Every message of the turn that asks must be from one of them or an owner
     *  (ADR 0021); checked again at every run of a job the agent wrote. Default none. */
    ask_from: z.array(z.string().regex(/^(whatsapp|telegram):[^\s:]+$/, 'jobs.ask_from: platform:id, like telegram:123456')).optional(),
  }).strict().optional(),
  /** Optional per-profile plugins (`<id>: true | false | { ... }`). Covered by the accepted table guard. */
  plugins: z.record(PluginId, ProfilePluginEntry).default({}),
}).strict().superRefine((p, ctx) => {
  if (!p.permission_prompts || !p.permissions) return;
  const said = p.permission_prompts === 'deny' ? 'refuse' : 'ask';
  if (permissionPolicy({ permissions: p.permissions }).default !== said) {
    ctx.addIssue({ code: 'custom', path: ['permissions'], message: `permission_prompts: ${p.permission_prompts} means a default of ${said}, and permissions says ${permissionPolicy({ permissions: p.permissions }).default}. Keep one: permissions replaces permission_prompts` });
  }
});

const Id = z.union([z.string(), z.number()]).transform(String);

export const Route = z.object({
  platform: z.enum(['whatsapp', 'telegram']),
  chat: Id,
  thread: Id.optional(),
  profile: z.string(),
  mention: z.enum(['required', 'any']).optional(),
  /** Who may talk to the agent besides the owners: sender ids, or "*" for everyone in the chat.
   *  Empty (the default): the owners only. */
  allow_from: z.array(Id).default([]),
  /** Sender ids that may use /sh and answer permission prompts. In a DM the chat's own user always may. */
  owners: z.array(Id).default([]),
  /** In a DM the chat's own user counts as an owner (commands, permission answers, no hourly limit).
   *  `false`: only those listed in `owners` do, for a DM with a customer. Unset: true; a customer
   *  profile's routes get false. */
  dm_owner: z.boolean().optional(),
  /** Optional per-route CLI overrides. When `backend` differs from the profile's, the profile's
   *  `model`, `effort`, `tui`, `bin` and `backends` belong to that other CLI and are not inherited;
   *  what the profile saved for this route's CLI under `backends.<cli>` is (effectiveProfile). */
  backend: z.enum(BACKENDS).optional(),
  model: Model.optional(),
  effort: Effort.optional(),
  router: RouterSetting.optional(),
  tui: z.boolean().optional(),
  bin: z.string().optional(),
  backends: z.partialRecord(z.enum(BACKENDS), SavedBackend).optional(),
  /** Optional per-route plugin overrides (`<id>: true | false | { ... }`). Covered by the accepted table guard. */
  plugins: z.record(PluginId, ProfilePluginEntry).optional(),
  /** New session after this many hours of idle; its first turn gets the chat's last messages as a brief (0: off). Route over profile over defaults. */
  idle_new_hours: z.number().min(0).max(8_760).optional(),
  /** Memory is set on the profile, never on a route. */
  memory: z.never().optional(),
}).strict();

export const Config = z.object({
  /** The people who own this instance, as platform:id. Fills `owners` of each route (its platform's),
   *  of onboard: and of turn_origin: where they leave it out (roles.ts). */
  owners: z.array(z.string().regex(/^(whatsapp|telegram):[^\s:]+$/, 'owners: platform:id, like whatsapp:15551234567')).optional(),
  capabilities: z.record(z.string(), Capability).default({}),
  profiles: z.record(z.string(), Profile),
  routes: z.array(Route),
  whatsapp: z
    .object({
      auth_dir: z.string().default('~/.angelia/wa'),
      pairing: z.enum(['code', 'qr']).default('qr'),
      phone: z.string().optional(),
    })
    .strict()
    .optional(),
  telegram: z.object({ token_env: z.string().default('TELEGRAM_BOT_TOKEN') }).strict().optional(),
  /**
   * `defaults.unmatched: onboard`: an owner writing in a chat no route knows gets a new profile for it.
   * Angelia makes the folder and the starter instruction file, adds the profile and the route to this
   * table, and hands that first message to its agent together with the onboarding prompt.
   */
  onboard: z.object({
    /** Who may start a new profile by writing in an unknown chat. Anyone else is dropped, quietly. Also the new route's owners. */
    owners: z.array(Id).min(1, 'onboard.owners: at least one sender id; without it anyone who adds the bot to a group gets a profile'),
    /** Who may talk to a new profile's agent. Default: the owners. */
    allow_from: z.array(Id).optional(),
    /** Where new profile folders are made. Default: the workspace's profiles/ folder. */
    folder: z.string().optional(),
    /** Fields every new profile starts with (backend, model, permission_mode, shell, capabilities...). */
    profile: z.record(z.string(), z.unknown()).default({}),
    /** The new route's mention setting. */
    mention: z.enum(['required', 'any']).optional(),
    /** The mention setting of a chat an armed profile is connected to (`angelia profile connect`), unless
     *  the arm says --mention. Default required: such a chat is often a busy group of people, where an
     *  agent that answers every message is noise, and many bot replies risk a WhatsApp ban. */
    connect_mention: z.enum(['required', 'any']).default('required'),
    /** Chats that are never onboarded, as platform:chat: ones another gateway still serves, or archived
     *  ones. An owner's message there is dropped as before. Take a key off when its chat moves here. */
    skip: z.array(z.string().regex(/^(whatsapp|telegram):\S+$/, 'onboard.skip: platform:chat, like whatsapp:120363000000000001@g.us')).default([]),
    /** Your own onboarding prompt. Default: prompts/onboarding.md, shipped with Angelia. */
    prompt: z.string().optional(),
  }).strict().optional(),
  /**
   * GET /turn-origin and its grants (docs/security.md, "Turn origin"). `owners`: the people whose
   * messages count as `owner`, as platform:id (`whatsapp:15551234567`, `telegram:123456789`). With no
   * list, no turn is an owner's and no grant is ever given. Route owners and a DM's own user are not
   * owners here unless listed. `socket`: a second unix socket that serves only GET /turn-origin and
   * POST /turn-origin/check, mode 660 with the given group, for a helper that runs as another user.
   */
  turn_origin: z.object({
    owners: z.array(z.string().regex(/^(whatsapp|telegram):[^\s:]+$/, 'turn_origin.owners: platform:id, like whatsapp:15551234567')).default([]),
    socket: z.object({
      path: z.string().regex(/^\//, 'turn_origin.socket.path: an absolute path'),
      group: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$|^\d+$/, 'turn_origin.socket.group: a group name or gid'),
    }).strict().optional(),
  }).strict().optional(),
  defaults: z
    .object({
      /** drop: say nothing. reply: one line an hour. onboard: an owner's message makes a new profile (needs onboard:). */
      unmatched: z.enum(['drop', 'reply', 'onboard']).default('drop'),
      /** Minutes a message dropped as unmatched (a DM, or a group message that mentions the bot) is kept,
       *  in the state folder's kept/held-unmatched.json (mode 0600), to be handed in again once a route for
       *  its chat exists. At most 5 per chat and 200 in all. 0: off, nothing kept. At most a week. */
      hold_unmatched_minutes: z.number().int().nonnegative().max(10_080).default(0),
      /** Messages out per minute, per platform. Progress lines always leave one free for the answer. */
      max_out_per_min: z.number().int().positive().default(10),
      /** Messages in per hour from each sender who is not an owner, for each profile. 0: no limit. */
      max_in_per_hour: z.number().int().nonnegative().default(50),
      /** A photo, video, document or voice note with no text or only a caption waits this long (ms) for
       *  more from the same sender in the same chat; back-to-back ones go as one turn (core/burst.ts).
       *  A text message or another sender ends the wait at once. 0: off, every file its own turn. */
      burst_ms: z.number().int().nonnegative().max(30_000).default(2500),
      idle_exit_minutes: z.number().positive().max(35_000).default(30),
      permission_timeout_minutes: z.number().positive().max(35_000).default(10),
      /** tmux mode: a pane no chat is reading, idle on screen this many hours, is ended; the next
       *  message resumes its session. A pane on an older Claude Code build than the one installed is
       *  ended as soon as it is idle. */
      pane_idle_hours: z.number().positive().max(8_760).default(12),
      /** New session after this many hours of idle; its first turn gets the chat's last messages as a brief (0: off). Route over profile over defaults. */
      idle_new_hours: z.number().min(0).max(8_760).optional(),
      /** Memory defaults for every profile; a profile key replaces the matching key. */
      memory: MemoryPartial.optional(),
      /** A turn in print mode with no output from its CLI this long is stuck: the chat is told at half
       *  of it, and at the full time the CLI is stopped and the chat told so. 0: never. tmux turns
       *  have their own hourly line and are not stopped. */
      turn_stall_minutes: z.number().nonnegative().max(35_000).default(60),
      /** Print mode, Claude Code: how long one tool call still open (a long build, a slow fetch) counts as
       *  work to the stall clock. Past it, a call that hangs is quiet like any other. */
      open_tool_hold_minutes: z.number().nonnegative().max(35_000).default(180),
      /** A platform (WhatsApp, Telegram) not connected this long: the owner is told once, in a direct
       *  chat on another platform that is connected, and again when it is back. 0: never. */
      platform_down_alert_minutes: z.number().nonnegative().max(35_000).default(10),
      /** A turn whose CLI failed an API call that a wait may answer (a 5xx, an overload, the network)
       *  runs again in the same session after each of these waits, in minutes; a lost login only after
       *  the first. The chat is told before the second wait. []: never tried again. At most 60 in all. */
      api_retry_minutes: z.array(z.number().positive().max(60)).max(5)
        .refine((w) => w.reduce((a, b) => a + b, 0) <= 60, 'api_retry_minutes: at most 60 minutes in all')
        .default([1, 5, 15]),
      /** Messages two profiles' chats may send each other back and forth (each one answering the other,
       *  through `angelia send`, `turn` or `ask`) with no person writing in either chat. Past it they are
       *  refused, and the chat whose agent sent is told once, until a person writes there or in the other
       *  chat, or an hour passes with none. Messages one way only (a job reporting) never count. 0: no limit. */
      peer_in_a_row: z.number().int().nonnegative().max(1000).default(5),
      /** The daemon not running this long (the service installed and loaded): the watchdog that
       *  `angelia service install` sets up tells the owner once, by Telegram when the table has a direct
       *  chat with an owner there, else on the Mac's screen, and again when it runs. 0: never, and the
       *  watchdog is not installed. */
      daemon_down_alert_minutes: z.number().nonnegative().max(35_000).default(10),
      /** Requests a profile's `permissions` approve by themselves, per profile and local day; past it each
       *  one is asked in the chat (the decision log keeps the count through a restart). 0: no cap. The
       *  default catches an agent in a loop, never a normal day's use. */
      max_auto_approvals_per_day: z.number().int().nonnegative().max(1_000_000).default(1000),
      /** A usage limit whose reset time the CLI gave: offer the owner /resend, which sends the message
       *  again once at that time. false: only the reset time is said. */
      limit_resend: z.boolean().default(true),
      /** A new session that lost the conversation (its transcript gone) or came from /backend gets the
       *  chat's last messages as a short brief in its first turn. Angelia keeps those messages for this
       *  (kept/recent.json, capped); false keeps none and sends no brief. */
      session_brief: z.boolean().default(true),
      /** After this many owner yeses to one kind of request (one MCP tool, one web domain, web search)
       *  with almost no no, the owner's private chat is offered an approve rule for it (/always). Never
       *  in a group, never for shell or file edits. 0: never offered. */
      always_offer_after: z.number().int().nonnegative().max(10_000).default(30),
      /** The role of a profile that names none. Never admin: that one is named on its profile. */
      role: z.enum(['owner', 'customer'], 'defaults.role: owner or customer (admin is given to one profile by name)').optional(),
      /** The CLI of a profile that names none, and that CLI's settings; a profile on another CLI takes
       *  none of them (roles.ts). */
      backend: z.enum(BACKENDS).optional(),
      model: Model.optional(),
      effort: Effort.optional(),
      router: RouterSetting.optional(),
      tui: z.boolean().optional(),
      /** Capabilities every profile gets, unless it lists them under except. */
      capabilities: z.array(z.string()).default([]),
      /** Denied to every profile, unless it lists them under its own capabilities. */
      deny: z.array(z.string()).default([]),
      /** Claude Code: which Claude app connectors a profile that sets no `connectors` of its own loads.
       *  granted (the default): only the connector capabilities it is given. all: every connector of
       *  the account, but those it drops with except or deny. */
      connectors: ConnectorMode.default('granted'),
      /** Where `/angelia-handoff` sends a terminal session from a folder no profile owns or reaches
       *  through add_dirs: a profile, or one chat (`whatsapp:<id>`), which then is also the pick when
       *  that profile has several chats. The chat gets a brief and the project's path. Unset: refused. */
      handoff: z.string().optional(),
      /** The start of every profile's tmux pane and Remote Control name, unless the profile sets its
       *  own: angelia-vps gives angelia-vps-<folder>-<id>. Default angelia. */
      session_prefix: SessionPrefix.optional(),
      /** The language of the daemon's chat lines (as `language` on a profile) in a chat whose profile sets none. Unset: en. */
      language: Language.optional(),
      /** `angelia notify` limits, instance-wide. `daily_cap`: messages sent in a local day, over all
       *  profiles. `gap_seconds`: least wait between two sends, across requests. `approve_minutes`: how
       *  long a request waits for the requester's answer. `reply_hours`, `relay_per_hour`,
       *  `relay_per_chat_hour`: the reply relay. */
      notify: z.object({
        daily_cap: z.number().int().min(1).max(1000).default(30),
        gap_seconds: z.number().int().min(0).max(3600).default(20),
        approve_minutes: z.number().int().min(1).max(1440).default(10),
        /** Hours a recipient's DM replies are relayed into the chat that asked, after each send. 0 (the default): no relay; the owner turns it on. */
        reply_hours: z.number().int().min(0).max(720).default(0),
        /** Most relayed lines from one recipient in an hour. */
        relay_per_hour: z.number().int().min(1).max(1000).default(30),
        /** Most relayed lines into one chat in an hour, from all recipients together. */
        relay_per_chat_hour: z.number().int().min(1).max(1000).default(100),
      }).strict().prefault({}),
      /** `angelia profile new`, instance-wide. `daily_cap`: WhatsApp groups asked for in a local day. */
      new_profiles: z.object({ daily_cap: z.number().int().min(1).max(50).default(3) }).strict().prefault({}),
      /** Extra private files or folders (absolute or ~/... literal path or trailing dir/**) denied to
       *  every profile's Read/Edit floor, Codex sandbox, Linux denyRead, and media sends. Covered by accepted.ts. */
      private_paths: z.array(
        z.string()
          .trim()
          .min(1, 'defaults.private_paths: path cannot be empty')
          .refine((s) => normalizePrivatePath(s) !== undefined, 'defaults.private_paths: must be an absolute or ~/ literal path or folder/** below / or ~/ (no .., //, \\, controls, or wildcards)'),
      ).max(64, 'defaults.private_paths: at most 64 paths allowed').default([]),
    })
    .strict()
    .prefault({}),
  /** Instance-level plugins (`<id>: true | false | { enabled?, config? }`), loaded once at daemon startup.
   *  Covered by the accepted table guard. */
  plugins: z.record(PluginId, InstancePluginEntry).default({}),
}).strict();

export type Capability = z.infer<typeof Capability>;
export type Profile = z.infer<typeof Profile>;
export type Route = z.infer<typeof Route>;
export type Config = z.infer<typeof Config>;
export type InstancePluginEntry = z.infer<typeof InstancePluginEntry>;
export type ProfilePluginEntry = z.infer<typeof ProfilePluginEntry>;

/** Effective profile settings for a route, applying any route-level CLI overrides (`backend`,
 *  `model`, `effort`, `tui`, `bin`, `backends`). When `route.backend` differs from `profile.backend`,
 *  the profile's own `model`, `effort`, `tui`, `bin` and `backends` are not inherited; the route takes
 *  instead what `profile.backends.<route.backend>` saved for its CLI. */
export function effectiveProfile(
  profile: Profile,
  route?: Pick<Route, 'backend' | 'model' | 'effort' | 'router' | 'tui' | 'bin' | 'backends'>,
): Profile {
  if (!route || (route.backend === undefined && route.model === undefined && route.effort === undefined
    && route.router === undefined && route.tui === undefined && route.bin === undefined && route.backends === undefined)) {
    return profile;
  }
  const sameCli = route.backend === undefined || route.backend === profile.backend;
  // A route on another CLI than the profile's takes what that CLI had on the profile before a
  // profile-wide `/backend` moved it off (`profile.backends.<cli>`), so the switch does not strip a
  // route that names the old CLI itself of its model, bin or tmux mode (review M-new).
  const saved = sameCli ? undefined : profile.backends?.[route.backend!];
  return {
    ...profile,
    backend: route.backend ?? profile.backend,
    model: route.model !== undefined ? route.model : (sameCli ? profile.model : saved?.model),
    effort: route.effort !== undefined ? route.effort : (sameCli ? profile.effort : saved?.effort),
    router: route.router !== undefined ? route.router : (sameCli ? profile.router : saved?.router),
    tui: route.tui !== undefined ? route.tui : (sameCli ? profile.tui : saved?.tui ?? false),
    bin: route.bin !== undefined ? route.bin : (sameCli ? profile.bin : saved?.bin),
    backends: route.backends ?? (sameCli ? profile.backends : undefined),
  };
}

/** Distinct backends used by a profile across its own default and any route-level `backend:` overrides. */
export function profileBackends(cfg: Config, name: string): Profile['backend'][] {
  const p = cfg.profiles[name];
  if (!p) return [];
  const out: Profile['backend'][] = [p.backend];
  for (const r of cfg.routes) if (r.profile === name && r.backend && !out.includes(r.backend)) out.push(r.backend);
  return out;
}

/** Whether a profile uses `backend` itself or on any of its routes. */
export function hasBackend(cfg: Config, name: string, backend: Profile['backend']): boolean {
  return profileBackends(cfg, name).includes(backend);
}

/** Whether any profile or route runs Claude Code in tmux mode (`tui: true`). */
export function anyTui(cfg: Config): boolean {
  return Object.values(cfg.profiles).some((p) => p.tui && p.backend === 'claude-code')
    || cfg.routes.some((r) => {
      const p = cfg.profiles[r.profile];
      if (!p) return false;
      const eff = effectiveProfile(p, r);
      return eff.tui && eff.backend === 'claude-code';
    });
}
