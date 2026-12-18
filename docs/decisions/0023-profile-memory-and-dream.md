# ADR 0023 — Profile memory: session notes, a daily dream, and a memory that does not collapse

Status: accepted 2026-12-18.

## Context

Two memory designs met in PR #115.

**The PR (core TypeScript).** Per-profile `memory:` settings over `defaults` (`session_notes`, `dream`,
`dream_at`, `model`, `dream_prompt`, `max_bytes`). A session that ends is queued (kept on disk, 3 tries)
and a one-shot run with no tools writes `memory/sessions/<date>-<id8>.md`. Once a day, in the daemon, a
one-shot run reads `memory/*.md`, `inbox.md`, the notes and the last 24 hours of chat, and returns whole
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
   `kept/memory-shared-candidates.json`). One chat cannot write a rule into every profile.
7. **Lint, zero LLM.** After each dream (log lines) and in `check-config`: a `.md` file the index does not
   name, and an index link to a file that is not there.

Left out of core: job and watch proposals and retirement, git commits, weekly cadences, near-duplicate
scoring. An instance can still run its own scripts for those.

## Consequences

- A profile with `memory/index.md`, `lessons.md` and `active.md` can turn `dream: true` on without
  renaming anything.
- A bad dream can make a file worse, but never loses text: the old text is in `archive/`.
- Open: over `max_bytes` the dream still stops until a person shrinks `memory/` (the PR's choice; a
  graceful batching mode is possible later). The dream's output is not checked for truncation beyond the
  block checks; a cut-off file is caught only when it shrinks below half.
