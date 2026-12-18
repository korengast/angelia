import { join } from 'node:path';
import { KEPT_DIR, readKept, writeKept } from '../session/kept-file.js';

/** A session that ended and waits for its note (kept/memory-queue.json, 0600). */
export interface NoteJob { profile: string; key: string; session: string; ended_at: string; tries: number; next_at: string }

const FILE = 'memory-queue.json';
const MAX_BYTES = 4 * 1024 * 1024;
const RETRY_MS = 15 * 60_000;
/** Past this many tries a job is left for the dream. */
export const MAX_TRIES = 3;
/** Past this many tries in all (ticks and dreams) a job is removed: it never makes a note. */
export const DROP_TRIES = MAX_TRIES + 2;

type Data = { jobs: NoteJob[] };
type Job = Pick<NoteJob, 'session' | 'ended_at'>;
const same = (x: Job, y: Job) => x.session === y.session && x.ended_at === y.ended_at;
const valid = (x: unknown) => Array.isArray((x as { jobs?: unknown } | null)?.jobs);

/** The note jobs, on disk after each change so a restart loses none. Never throws. */
export class MemoryQueue {
  private readonly path: string;
  private data: Data;

  constructor(stateDir: string, private readonly log: (l: string) => void) {
    this.path = join(stateDir, KEPT_DIR, FILE);
    this.data = (readKept(this.path, MAX_BYTES, valid, log) as Data | undefined) ?? { jobs: [] };
  }

  /** A session left again (/resume, then /new) replaces its earlier job. */
  add(j: Omit<NoteJob, 'tries' | 'next_at'>): void {
    this.data.jobs = [...this.data.jobs.filter((x) => x.session !== j.session), { ...j, tries: 0, next_at: j.ended_at }];
    this.save();
  }

  due(now: number): NoteJob[] {
    return this.data.jobs.filter((j) => j.tries < MAX_TRIES && Date.parse(j.next_at) <= now);
  }

  ofProfile(p: string): NoteJob[] { return this.data.jobs.filter((j) => j.profile === p); }

  /** Still queued: the same session and the same end. A session left again is a new job. */
  has(j: Job): boolean { return this.data.jobs.some((x) => same(x, j)); }

  done(j: Job): void {
    this.data.jobs = this.data.jobs.filter((x) => !same(x, j));
    this.save();
  }

  /** One more failed try. True when the job reached DROP_TRIES and was removed. */
  failed(job: Job, now: number): boolean {
    const j = this.data.jobs.find((x) => same(x, job));
    if (!j) return false;
    j.tries += 1;
    j.next_at = new Date(now + RETRY_MS).toISOString();
    if (j.tries >= DROP_TRIES) this.data.jobs = this.data.jobs.filter((x) => x !== j);
    this.save();
    return j.tries >= DROP_TRIES;
  }

  /** The jobs past their tick tries (left for a dream). */
  stale(): NoteJob[] { return this.data.jobs.filter((j) => j.tries >= MAX_TRIES); }

  /** Remove every job of the session (it is in use again). */
  dropSession(session: string): boolean {
    const n = this.data.jobs.length;
    this.data.jobs = this.data.jobs.filter((x) => x.session !== session);
    if (this.data.jobs.length === n) return false;
    this.save();
    return true;
  }

  private save(): void {
    try { writeKept(this.path, this.data); } catch (e) { this.log(`${FILE} not written: ${(e as Error).message}`); }
  }
}
