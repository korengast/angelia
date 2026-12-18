# ADR 0023 — Profile memory: session notes, a daily dream, and a memory that does not collapse

Status: accepted 2026-12-18.

## Context

Two memory designs met in PR #115.

**The PR (core TypeScript).** Per-profile `memory:` settings over `defaults` (`session_notes`, `dream`,
`dream_at`, `model`, `dream_prompt`, `max_bytes`). A session that ends is queued (kept on disk, 3 tries)
and a one-shot run with no tools writes `memory/sessions/<date>-<id8>.md`. Once a day, in the daemon, a
one-shot run reads `memory/*.md`, `inbox.md`, the notes and the recent chats, and returns whole
files (`=== <marker> file:` / `=== <marker> delete:`). Code checks names, sizes and secret shapes and writes each file
atomically, never through a link. Lessons are a section of `MEMORY.md`.

**An existing instance's mechanism (Python scripts, one owner's setup).** A lazy `index.md` (one line a
topic file; a session opens only what it needs), topic files, `lessons.md` (one dated line for each
correction, read before acting), `active.md` (short-term state, loaded every turn). A nightly dream
returns operations (add, update, delete a lesson), not files; code applies them, refuses duplicates and
secrets, and logs every change. Weekly: at most 5 rewrites a file, removed lessons go to an archive,
size budgets, and a lesson that holds in two or more profiles moves to a shared file every profile
imports. Zero-LLM lint: index links exist, no orphan file, episodic files never shrink. It also
proposes and retires jobs and watches, and commits to git.

## What the field does (December 2026)

| Source | What it does well, for a chat gateway |
|---|---|
| Letta sleep-time compute ([arXiv 2504.13171](https://arxiv.org/abs/2504.13171), [blog](https://www.letta.com/blog/sleep-time-compute)) | Memory work off the hot path, while chats are idle; a cheaper model can do it. |
| Mem0 ([arXiv 2504.19413](https://arxiv.org/abs/2504.19413)) | Each new fact is checked against what is stored: add, update, delete or nothing. Handles contradictions; cheap. |
| Zep / Graphiti ([arXiv 2501.13956](https://arxiv.org/abs/2501.13956), [repo](https://github.com/getzep/graphiti)) | A fact that stops being true is invalidated with a time, not erased: non-lossy, answers "what was true then". |
| A-MEM ([arXiv 2502.12110](https://arxiv.org/abs/2502.12110)) | Atomic notes that link to each other and evolve: good retrieval without a vector store. |
| LangMem ([prompt optimization](https://langchain-ai.github.io/langmem/reference/prompt_optimization)) | Procedural memory is a prompt that learns: lessons are instructions, not facts. |
| Generative Agents ([arXiv 2304.03442](https://arxiv.org/abs/2304.03442)) | Periodic reflection over raw observations into higher-level memories. |
| ACE ([arXiv 2510.04618](https://arxiv.org/abs/2510.04618)) | A model that rewrites the whole context each time drifts to short, generic text ("context collapse"); small delta edits keep detail. |
| Anthropic memory tool ([docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)) and Claude Code auto memory | Plain files in a folder the app owns; an index loaded first, topic files on demand; a periodic consolidation with absolute dates. Community reports of one consolidation that removed 138 index lines show the collapse risk is real. |

Taken here: off the hot path (Letta); files and a lazy index (Anthropic, A-MEM); lessons as their own
procedural file (LangMem, the instance); delta limits and non-lossy writes (ACE, Zep).
Not taken: a vector store or a graph (a dependency, and the CLIs already search files well), and
per-fact JSON operations for every file (they break on prose topic files; see below).

## Second opinion (Gemini 4 Neon XHigh, through agy, 2026-12-18)

Asked for a critique of both designs and the first merge. It agreed with: the four-part layout (lazy
index, `active.md`, dated `lessons.md`, topic files), an archive, a per-dream cap on lesson changes,
zero-LLM lint, the PR's queue and settings, and leaving job and watch proposals and git commits out of
core. It found three real faults in the first merge, all fixed below: whole-file blocks could still
collapse or delete topic files with no copy kept; a refused `lessons.md` threw the whole dream away; and
`#shared` let one chat put a rule into every profile. It also flagged a live session editing a file
during the run. It proposed JSON operations for all files, no raw chat in the dream, rolling snapshots
and a code-built index; those were not taken: the block format is already checked whole before any
write, the chats are what the dream learns from (they are framed as data), and an index built by code
loses the one-line descriptions that make it useful.

## Decision

Keep the PR's core: per-profile settings, session-end notes with the queue, the daily dream in the
daemon, no-tool one-shot runs, whole-file blocks checked before writing. Add, all in `core/memory/`:

1. **Two index names.** `MEMORY.md`, or `index.md` when the profile already has one and no `MEMORY.md`
   (profiles that kept `memory/` by hand keep working). The checks (never empty, never deleted, 150
   lines) follow the index the profile uses; the prompt names it. The name comes from the folder
   listing: an exact name first, then one in another case (`memory.md`), which on a case-insensitive
   disk is the same file (third recheck H1).
   A profile with both files: `MEMORY.md` is the index, a block for `index.md` is left out alone, and
   `check-config` warns (recheck L4).
2. **`lessons.md`, a file of its own.** One dated line for each correction, newest first, calm wording,
   `(replaces the rule of <date>)` for a reversal. The dream cannot delete it. At most 5 lines dropped or
   rewritten a dream (`MAX_LESSON_CHANGES`); more, and only `lessons.md` stays as it was, the rest of the
   dream lands. Each line taken out goes to `memory/archive/lessons.md`.
3. **`active.md`**: short-term state, at most 100 lines; the dream prunes what is done.
4. **Non-lossy writes.** The old text of a file a block replaces goes to `memory/archive/<day>-<name>`:
   on its first change of the day always, and again that day when a block deletes it or shrinks it below
   half (recheck M4). Before a good dream empties `inbox.md` and removes the notes, their text goes to
   `archive/<day>-inbox.md` and `archive/<day>-sessions.md`; if that write fails, both stay (recheck H3).
   `archive/` is not read by the dream and not counted in `max_bytes`.
5. **No lost live edits.** A file that changed on disk during the run (a live session wrote it) keeps
   the session's text; that one block is left out and logged.
6. **Shared lessons, opt-in** (`memory.shared_lessons`: a file path). The dream gets it read only, so it
   does not repeat it. A lesson it ends with `#shared` stays in the profile and is a candidate; it is
   added to the shared file only when a second profile marks the same lesson (votes in
   `kept/memory-shared-candidates.json`). No dream sees the candidates of other profiles: votes match by
   `lessonKey` in code only (the text without its date, marks, case, punctuation and a
   `(replaces the rule of …)` tail: two dreams that write a rule in nearly the same words match; third
   recheck M5, which keeps the quorum text-based and normalises harder instead of asking the owner), so a line planted in one profile is
   never copied by another, and the second vote is independent (recheck M5). A vote no second profile
   confirms in 30 days is dropped; a vote counts only from a `lessons.md` block that was written.
   Lessons come from owner lines only (8), so a member cannot vote a rule through two profiles.
   The shared file is written before the votes are saved: should the append fail, the votes on disk stay
   and the next vote reaches the quorum again (fourth review L4). One dream adds at most 10 new
   `lessons.md` lines, and the file holds 200 lines at most; over either, `lessons.md` stays as it was
   (fourth review L5): it loads in every session, so it is where an injected rule would do most harm.
   Both caps count every line with text, headings too, since a session loads a `# Always do X` line
   like any lesson (fifth review L4). A hand-kept file already over 200 lines may still change, as long
   as it does not grow, and `check-config` warns about it (fifth review M3). The prompt says an `agent`
   line that agrees with a `member`, `quoted` or `injected` line is no lesson: only a mistake an
   `owner` line confirms is (fifth review M4; a prompt rule).
7. **Lint, zero LLM.** After each dream (log lines) and in `check-config`: a `.md` file the index does not
   name, and an index link to a file that is not there.
8. **Chat text is quoted and labelled** (review of 2026-12-18, H1). Each chat message reaches the dream
   and the note run as a header line `<chat> <who> <time>:` and every line of its text behind `> `, as
   the session brief does. `<who>` is `owner`, `member`, `quoted`, `injected` or `agent`, taken from the envelope the daemon
   wrote, never from the text, and `owner` only from a verified id (recheck H1, H2): the sender id is
   the last `(id)` of the envelope after the known held-message suffix, never a field of the display
   name (`cleanName` also takes ` · ` out of names). It is `owner` when that id is in the route's
   `owners`, `onboard.owners` or `turn_origin.owners`; also for the desk app and a
   plugin that says the owner wrote it. A turn Angelia injected (sender `profile` or `local`: another
   profile, a job, a scheduled or `angelia turn` prompt) is `injected`: no person of the chat wrote it,
   and it is not the agent's own words, so step 5 never reads it as "what you got wrong" (fourth review
   L6). `agent` is the agent's own answers only. A row is split at each unquoted envelope line and at
   the reply-quote label (`QUOTE_LABEL`): each part gets the label of its own envelope, and a reply
   quote (text and author from the sender's app) is `quoted`, never the owner's, so a member's rule
   quoted in an owner's reply cannot reach `lessons.md` (fourth review M2). A member's lookalike line
   is quoted with `> ` by `quoteLookalikes`, so it never starts a part.
   A DM's own user is not `owner` for that alone: a route can give a private chat to a guest (third
   recheck M3). A fact from a `member` line goes into memory with who said it, the chat and the date,
   and a person's private matters from a DM stay out unless the owner said them (prompt rule, third
   recheck M4: a prompt rule, not a code guard).
   In the memory files, the inbox and the notes, a line that starts with `--- ` or `=== `, after any
   `\`, gets one more `\`; the model keeps it in its blocks and the parser takes one off, so a stored
   line never becomes a block header and a stored `\=== ` keeps its own `\` (recheck L3, third recheck
   L6). Block headers and the end line also carry a random marker made for each run
   (`=== <marker> file: <name>`): a chat line the model copies unquoted is text, never a header (third
   recheck L1).
   **`@` mentions are broken in every input** (third recheck H2). Measured 2026-12-18 with
   `claude -p --tools ""` in a folder with `.env` and `notes.md`: a prompt line `@.env` or
   `see @notes.md` put that file's text into the run; `` `@notes.md` `` did not. So an `@` with no letter
   or digit before it and a non-space after it gets a zero-width space after it (`@\u200b.env`) in the
   chats, the inbox, the notes, the topic files and the shared lessons, before the dream and the note
   runs. An email (`a@b.com`) stays as it is. On the way out, code sets the zero-width space right in
   every block (`fixMentions`), whatever the model did with it: a path-like token (`/`, `.`, `~`, `\`)
   gets it, so no session imports that file; any other token (`@dana_k`, `@ada`) loses it, so a stored
   handle is the real one (fourth review M4). Measured again 2026-12-18 with the real CLI (opt-in test,
   `ANGELIA_REAL_CLI=1`): an unbroken `@notes.md` attaches the file, a broken one does not (fourth
   review L8). A profile's own `dream_prompt` is opened with no link on any part below the profile
   folder (`openNoFollow`), and its `@` mentions are broken too (fourth review L3). The prompts take a correction or a rule only from an `owner` line. A `member`
   line can still add facts.
9. **Partial apply keeps the input** (H2). When any block is left out (lessons over the cap, a secret, a
   live edit, a file that was not read), the rest lands, but `inbox.md` and the notes stay and the
   chats are read again by the next dream. Nothing meant for the block left out is lost. After 3
   partial dreams in a row, the inbox and the notes go to `archive/` and are cleared all the same, so a
   block that fails each night cannot grow them until the dream stops (recheck L1).
10. **One bad block, not the whole dream** (M5). A check of a block's text (a secret shape, an `@` path,
    size, line limits) leaves out that block only, and so does a block whose write throws (a folder at
    its temporary name, a full disk; third recheck L4). The answer's shape (headers, names, a missing end
    line) still fails the whole answer. An answer that would make `memory/` larger than `max_bytes`
    writes nothing (third recheck L3), so one answer cannot stop every later dream with `too large`.
    The inbox and the notes count in that measure only when they stay: a full apply, or the partial
    dream that reaches the limit of 3, clears them (fourth review M1). The `too large` stop before the
    run (and `check-config`) counts the topic files only, the same measure: the inbox and the notes
    are fit into the room the topics leave, whole notes oldest first, and a note that does not fit
    waits for the next dream; an inbox, or a single note, larger than all that room is cut in the prompt
    and archived whole. So a passing answer never stops the next dream with `too large` (fifth review
    M2). When a block turns out late or failed after the check, the size is measured again and logged
    (fifth review L2).
    Failed dreams are counted on disk (`kept/memory-dreams.json`): one try an hour, at most 3 a local
    day, across restarts. A dream the shutdown stops is no failed try (recheck L2).
11. **Guards on what is written** (M1, M2, M8, L4, L6). **Names are compared without case** (third
    recheck H1): on a case-insensitive disk (the macOS default) `LESSONS.md` opens `lessons.md`. Before
    any check, a block name is mapped to the file on disk that differs only in case, or to the reserved
    spelling (`lessons.md`, `active.md`, the index) when there is none; a name that matches two files
    (a case-sensitive disk) is left out. So `delete: LESSONS.md` fails like `delete: lessons.md`, the
    5-line cap and the archive hold for `LESSONS.md` and a hand-kept `Lessons.md`, `Inbox.md` is
    refused, and the change check and the archive look up the same name. A block named after a file the dream did not
    read (a link, a hard link, not a plain file) is left out (recheck L6). A block for the other index
    name (`MEMORY.md` in an `index.md` profile, or the reverse) is left out, so the index never
    switches. A line with an `@` token that holds `/`, `.`, `~` or `\` and no zero-width space is refused
    (after `fixMentions` this holds only for a token that has a second `@` in it), in a code span or not:
    `CLAUDE.md` imports memory, and Claude Code follows imports. A line check cannot read markdown's
    code spans safely (an escaped backtick at a span's end, a span over two lines), so there is no
    code-span exception (third recheck M2). A token broken with a zero-width space is not refused. Each
    file is compared with what the dream read again right before its rename. An answer must end with
    the run's end line: a cut-off answer or a remark after the last block writes nothing.
12. **The chats since the last good dream** (M4), not a fixed 24 hours: the time of the newest chat row
    a good dream read is kept, and the next reads after it, 7 days back at most. Over `max_bytes`, the
    dream takes the oldest rows and the rest waits for the next dream, so no row is skipped and none is
    read twice (recheck L7). The cut never falls inside a group of rows with one time, since the next
    dream reads after that time (third recheck L2). When even the first group does not fit, its rows are
    cut to fit and read: a row larger than `max_bytes` never stops the dream (third recheck M1). A partial or a `too large` dream does not move it. Every chat of the
    profile's routes is read, Telegram topics included: a route with no thread serves all topics, and
    the dream, the notes and `export` find the route as a message does (`matchRoute`) (recheck M1). A
    note run gets the newest messages up to `max_bytes`, so a long session still fits (recheck M3).
    A session counts as used at the later of its `last_used_at` and its Claude Code transcript's mtime:
    the owner can go on with a session in the Claude app or tmux, which moves no `last_used_at` (fourth
    review L1).
13. **Claude Code only** (M7). A one-shot run must have no tools. That was measured for Claude Code
    (`--tools ""`). Codex keeps its shell in a read-only sandbox, and the pi and grok flags are not
    measured, so Memory skips those profiles (and `oneShot` refuses them) until each is measured. The
    unmeasured no-tools argv for pi, grok and codex is removed; the run builder refuses a no-tools run on
    any CLI but Claude Code (fourth review L8).
14. **Queue hygiene** (L1, L2, L3, L5). A note job is removed after 5 failed tries in all, and at once
    past 3 when the profile has no dream. A session that becomes active again (an undone change,
    `/resume`) loses its queued note. The inbox is emptied by write-aside-and-rename. A chat row with no
    time takes its session's last use, and the count is logged. How many such rows of each session the
    dreams have read is kept (`untimed` in `kept/memory-dreams.json`), and the next dream skips them, so
    they are not read again after each new turn (fourth review L2). The count is by row, not by part
    (a row with a reply quote is one row), and runs to the last such row read, empty rows before it
    included (fifth review L1).
15. **Off means off** (third recheck L7). `angelia memory dream` on a profile with `dream: false` writes
    nothing and returns `failed` with a log line. `check-config` measures `memory/` as the dream does:
    plain files with a memory name only, no link and no hard link (third recheck L5). It opens a
    `dream_prompt` as the runtime does, so a linked folder on its path is warned about too (fifth
    review L6).
16. **Handles at the end of a sentence** (fifth review L3). `fixMentions` and the `@` path check take
    the punctuation at a token's end off before they look for `/`, `.`, `~` or `\`: `ask @dana.` is
    stored as a plain handle.

Left out of core: job and watch proposals and retirement, git commits, weekly cadences, near-duplicate
scoring. An instance can still run its own scripts for those.

## Consequences

- A profile with `memory/index.md`, `lessons.md` and `active.md` can turn `dream: true` on without
  renaming anything.
- A bad dream can make a file worse, but never loses text: the old text of each file before its first
  change of the day, every delete and large shrink, and every inbox and note text it clears are in
  `archive/`.
- Open: when the topic files alone pass `max_bytes`, the dream still stops until a person shrinks
  `memory/` (the PR's choice; a graceful batching mode is possible later).
- Accepted: an append to `inbox.md` in the moment between the dream's last look and its rename can be
  lost; sessions write the inbox in whole-file edits, and rarely at the dream's minute. The same small
  window exists between the last compare and the rename of each memory file.
- Accepted, with a warning (fourth review M3): memory is one store for each profile. What the owner says
  in a DM can reach the topic files, `lessons.md` and `active.md`, which every chat of that profile
  loads, an open group included. The dream prompt keeps private matters out, but that is a prompt
  rule. `check-config` warns when a memory profile serves more than one chat and in any of them people
  who are not owners talk (`allow_from: ["*"]`, an `allow_from` id not in `owners`, or a DM whose user
  is not an owner; fifth review L5); the fix is a profile for each, or memory off. A per-route `memory: false` or
  chat-tagged facts are possible later.
- `check-config` warns when a memory profile has no verifiable owner id (no route `owners`, no
  `onboard.owners`, no `turn_origin.owners`): every line then reads as `member` and the dream writes no
  lesson (fourth review L7).
- Accepted: the owner label trusts the envelope line. A transcript row a CLI stored without the
  envelope (a bare `/command`) reads as `member`, which can only make the dream more careful.
