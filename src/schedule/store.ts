import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeTable } from '../instance/init.js';

export const TASKS_FILE = 'tasks.json', HISTORY_FILE = 'tasks.jsonl', MAX_PENDING = 20;

const TaskSchema = z.object({
  id: z.string(), profile: z.string(), key: z.string(), creator: z.string(), group: z.boolean(),
  at: z.string().optional(), cron: z.string().optional(), tz: z.string(), prompt: z.string(),
  tools: z.array(z.string()), state: z.enum(['waiting-owner', 'active']), created: z.string(),
  /** Who approved the tools as grants: an owner's /task yes, a creator who was an owner (checked again at
   *  each fire), or none. Missing (an older file): none. */
  approval: z.enum(['none', 'creator', 'owner']).default('none'),
});
export type Task = z.infer<typeof TaskSchema>;
export type Done = { id: string; profile: string; key: string; creator: string; at: string; result: string };

/** Throws when the file is unreadable or invalid: tasks are never dropped without a sign. */
export function loadTasks(stateDir: string): Task[] {
  const path = join(stateDir, TASKS_FILE);
  if (!existsSync(path)) return [];
  try { return z.array(TaskSchema).parse(JSON.parse(readFileSync(path, 'utf8'))); }
  catch (e) { throw new Error(`${TASKS_FILE} is not valid: ${(e as Error).message}`); }
}

/** Atomic and flushed (writeTable), mode 0600 for a new file. */
export function saveTasks(stateDir: string, tasks: Task[]): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeTable(join(stateDir, TASKS_FILE), JSON.stringify(tasks, null, 2));
}

/** One short line appended with O_APPEND, so two writers cannot lose each other's line (as recordOnce). */
export function recordDone(stateDir: string, d: Done): void {
  appendFileSync(join(stateDir, HISTORY_FILE), `${JSON.stringify(d)}\n`, { mode: 0o600 });
}

/** Newest first; torn lines are skipped. */
export function lastDone(stateDir: string, key: string | undefined, n = 20): Done[] {
  const path = join(stateDir, HISTORY_FILE);
  if (!existsSync(path)) return [];
  const out: Done[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n').reverse()) {
    try {
      const v = JSON.parse(line) as Done;
      if (v && typeof v.key === 'string' && (key === undefined || v.key === key)) out.push(v);
    } catch { /* a torn line */ }
    if (out.length >= n) break;
  }
  return out;
}

export const newId = (): string => randomBytes(4).toString('hex');
/** What newId makes; nothing else names a task (an id goes into a timer's file name). */
export const TASK_ID = /^[0-9a-f]{8}$/;
