/** Per-profile memory settings (session notes and the daily dream). Profile key over defaults key over MEMORY_DEFAULTS. */
export interface MemorySettings {
  session_notes: boolean;
  dream: boolean;
  /** Local time of the daily dream, HH:MM. */
  dream_at: string;
  /** Model of the one-shot runs; "" is the profile's own. */
  model: string;
  /** Own dream prompt, a path inside the profile folder; "" is the shipped one. */
  dream_prompt: string;
  /** Warn when the profile's memory/ holds more than this many bytes of markdown. */
  max_bytes: number;
  /** A lessons file several profiles share (absolute, ~, or relative to the profile folder); "" is none.
   *  The dream reads it, and moves a lesson it marks `#shared` there. */
  shared_lessons: string;
}

export const MEMORY_DEFAULTS: MemorySettings = { session_notes: false, dream: false, dream_at: '03:30', model: '', dream_prompt: '', max_bytes: 200_000, shared_lessons: '' };

export function memoryFor(defaults: { memory?: Partial<MemorySettings> }, profile: { memory?: Partial<MemorySettings> }): MemorySettings {
  return { ...MEMORY_DEFAULTS, ...defaults.memory, ...profile.memory };
}

export function memoryOn(m: MemorySettings): boolean {
  return m.session_notes || m.dream;
}

/** The CLIs Memory runs on. A one-shot run must have no tools at all, and that was measured only for
 *  Claude Code (`--tools ""`). Codex keeps its shell in a read-only sandbox, and the pi and grok flags are
 *  not measured, so chat text could make such a run read a file into memory. agy has no one-shot run. */
export const MEMORY_BACKENDS: readonly string[] = ['claude-code'];
export const memoryRuns = (backend: string): boolean => MEMORY_BACKENDS.includes(backend);
