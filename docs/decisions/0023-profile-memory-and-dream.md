# ADR 0023 — Profile memory: session notes, a daily dream, and a memory that does not collapse

Status: accepted 2026-12-18.

## Context

Two memory designs met in PR #115.

**The PR (core TypeScript).** Per-profile `memory:` settings over `defaults` (`session_notes`, `dream`,
`dream_at`, `model`, `dream_prompt`, `max_bytes`). A session that ends is queued (kept on disk, 3 tries)
and a one-shot run with no tools writes `memory/sessions/<date>-<id8>.md`. Once a day, in the daemon, a
one-shot run reads `memory/*.md`, `inbox.md`, the notes and the recent chats, and returns whole
files (`=== file:` / `=== delete:`). Code checks names, sizes and secret shapes and writes each file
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
   lines) follow the index the profile uses; the prompt names it.
2. **`lessons.md`, a file of its own.** One dated line for each correction, newest first, calm wording,
   `(replaces the rule of <date>)` for a reversal. The dream cannot delete it. At most 5 lines dropped or
   rewritten a dream (`MAX_LESSON_CHANGES`); more, and only `lessons.md` stays as it was, the rest of the
   dream lands. Each line taken out goes to `memory/archive/lessons.md`.
3. **`active.md`**: short-term state, at most 100 lines; the dream prunes what is done.
4. **Non-lossy writes.** Before a block deletes a file or shrinks it below half, its old text goes to
   `memory/archive/<day>-<name>`. `archive/` is not read by the dream and not counted in `max_bytes`.
5. **No lost live edits.** A file that changed on disk during the run (a live session wrote it) keeps
   the session's text; that one block is left out and logged.
6. **Shared lessons, opt-in** (`memory.shared_lessons`: a file path). The dream gets it read only, so it
   does not repeat it. A lesson it ends with `#shared` stays in the profile and is a candidate; it is
   added to the shared file only when a second profile marks the same lesson (votes in
   `kept/memory-shared-candidates.json`). The dream reads the open candidates of other profiles, so it
   can mark the same line word for word; a vote no second profile confirms in 30 days is dropped; a
   vote counts only from a `lessons.md` block that was written. Lessons come from owner lines only (8),
   so a member cannot vote a rule through two profiles.
7. **Lint, zero LLM.** After each dream (log lines) and in `check-config`: a `.md` file the index does not
   name, and an index link to a file that is not there.
8. **Chat text is quoted and labelled** (review of 2026-12-18, H1). Each chat message reaches the dream
   and the note run as a header line `<chat> <who> <time>:` and every line of its text behind `> `, as
   the session brief does. `<who>` is `owner`, `member` or `agent`, taken from the envelope the daemon
   wrote (the route's `owners`, the person of a DM, `turn_origin.owners`, the desk app, a plugin that
   says the owner wrote it), never from the text. In the memory files, the inbox and the notes, a line
   that starts with `--- ` or `=== ` gets a `\`. The prompts take a correction or a rule only from an
   `owner` line. A `member` line can still add facts.
9. **Partial apply keeps the input** (H2). When any block is left out (lessons over the cap, a secret, a
   live edit, a file that was not read), the rest lands, but `inbox.md` and the notes stay and the
   chats are read again by the next dream. Nothing meant for the block left out is lost.
10. **One bad block, not the whole dream** (M5). A check of a block's text (a secret shape, an `@` path
    outside a code span, size, line limits) leaves out that block only. The answer's shape (headers,
    names, a block for the other index name, a missing `=== end` line) still fails the whole answer.
    Failed dreams are counted on disk (`kept/memory-dreams.json`): one try an hour, at most 3 a local
    day, across restarts.
11. **Guards on what is written** (M1, M2, M8, L4, L6). A block named after a file the dream did not
    read (a link, not a plain file) is left out. A block for the other index name (`MEMORY.md` in an
    `index.md` profile, or the reverse) fails the answer, so the index never switches. A line with `@`
    and a path outside a code span is refused: `CLAUDE.md` imports memory, and Claude Code follows
    imports. Each file is compared with what the dream read again right before its rename. An answer
    must end with `=== end`: a cut-off answer or a remark after the last block writes nothing.
12. **The chats since the last good dream** (M4), not a fixed 24 hours: the start of each good dream is
    kept, and the next reads from there, 7 days back at most. A partial or a `too large` dream does not
    move it.
13. **Claude Code only** (M7). A one-shot run must have no tools. That was measured for Claude Code
    (`--tools ""`). Codex keeps its shell in a read-only sandbox, and the pi and grok flags are not
    measured, so Memory skips those profiles (and `oneShot` refuses them) until each is measured.
14. **Queue hygiene** (L1, L2, L3, L5). A note job is removed after 5 failed tries in all, and at once
    past 3 when the profile has no dream. A session that becomes active again (an undone change,
    `/resume`) loses its queued note. The inbox is emptied by write-aside-and-rename. A chat row with no
    time takes its session's last use, and the count is logged.

Left out of core: job and watch proposals and retirement, git commits, weekly cadences, near-duplicate
scoring. An instance can still run its own scripts for those.

## Consequences

- A profile with `memory/index.md`, `lessons.md` and `active.md` can turn `dream: true` on without
  renaming anything.
- A bad dream can make a file worse, but never loses text: the old text is in `archive/`.
- Open: over `max_bytes` the dream still stops until a person shrinks `memory/` (the PR's choice; a
  graceful batching mode is possible later).
- Accepted: an append to `inbox.md` in the moment between the dream's last look and its rename can be
  lost; sessions write the inbox in whole-file edits, and rarely at the dream's minute. The same small
  window exists between the last compare and the rename of each memory file.
- Accepted: the owner label trusts the envelope's first line. A transcript row a CLI stored without the
  envelope (a bare `/command`) reads as `member`, which can only make the dream more careful.
