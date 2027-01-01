import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../instance/config/schema.js';
import { jobChat, jobLabel, onceRan, onceState, readJobs } from './jobs.js';
import { timerKnown } from './timers.js';

/** One job as a client shows it: when, what, where to, and how its last runs went. */
export interface JobView {
  name: string;
  when: string;
  kind: 'turn' | 'send' | 'run';
  /** The prompt, the message or the command, at most WHAT_MAX characters. */
  what: string;
  chat: string | null;
  enabled: boolean;
  /** Its timer is on this machine for this instance, and on Linux enabled: launchd on macOS, systemd on Linux (`angelia jobs`
   *  says whether it is up to date). Absent when that cannot be known: then `timerUnknown` is true. */
  installed?: boolean;
  timerUnknown?: true;
  /** Newest first, at most RUNS_MAX, from jobs.log. */
  runs: { at: string; result: string }[];
  /** A one-time (`at`) job after its moment: `done` when it ran since, `passed` when it did not. */
  state?: 'done' | 'passed';
  /** A run: that gets its chat's own token (`chat_token: true`); absent when it is off. */
  chat_token?: true;
}

export interface JobsView { file: string; jobs: JobView[]; error?: string }

const WHAT_MAX = 2000;
const RUNS_MAX = 5;
/** The end of jobs.log that is read for last runs; older ones are not listed. */
const LOG_TAIL_BYTES = 512 * 1024;

/** The last runs of every job, by `profile/job`, newest first, from the end of jobs.log. */
export function lastRuns(stateDir: string, max = RUNS_MAX): Map<string, { at: string; result: string }[]> {
  const out = new Map<string, { at: string; result: string }[]>();
  let text = '';
  try {
    const fd = openSync(join(stateDir, 'jobs.log'), 'r');
    try {
      const size = fstatSync(fd).size;
      const from = Math.max(0, size - LOG_TAIL_BYTES);
      const buf = Buffer.alloc(size - from);
      readSync(fd, buf, 0, buf.length, from);
      text = buf.toString('utf8');
      if (from > 0) text = text.slice(text.indexOf('\n') + 1);
    } finally {
      closeSync(fd);
    }
  } catch {
    return out;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    // A profile name may be anything without a space (Hebrew, dots); a job name is the file's.
    const m = /^(\S+) (\S+?\/[A-Za-z0-9_-]+) (.*)$/.exec(lines[i] ?? '');
    if (!m) continue;
    const key = m[2] ?? '';
    const list = out.get(key) ?? [];
    if (list.length >= max) continue;
    list.push({ at: m[1] ?? '', result: (m[3] ?? '').slice(0, 300) });
    out.set(key, list);
  }
  return out;
}

/** A profile's jobs for a client. A jobs file that does not load is reported, not thrown. */
export function jobsView(cfg: Config, profile: string, stateDir: string, home = homedir(), now = new Date(), timer = timerKnown(stateDir, home)): JobsView {
  let read;
  try {
    read = readJobs(cfg, profile);
  } catch (e) {
    return { file: join(cfg.profiles[profile]?.cwd ?? '', 'angelia-jobs.yaml'), jobs: [], error: (e as Error).message };
  }
  const runs = lastRuns(stateDir);
  const ran = onceRan(stateDir);
  const jobs = Object.entries(read.jobs).map(([name, j]): JobView => {
    let chat: string | null = null;
    try { chat = jobChat(cfg, profile, name, j); } catch { /* readJobs checked it already */ }
    const kind = j.turn ? 'turn' : j.send ? 'send' : 'run';
    const mine = runs.get(`${profile}/${name}`) ?? [];
    const installed = timer(jobLabel(profile, name));
    const state = onceState(j, mine, now, ran[`${profile}/${name}`]);
    return {
      name,
      when: j.every ? `every ${j.every}` : j.at ? `at ${j.at}` : `cron ${j.schedule ?? ''}`,
      kind,
      what: (j.turn ?? j.send ?? j.run ?? '').slice(0, WHAT_MAX),
      chat,
      enabled: j.enabled,
      ...(installed === undefined ? { timerUnknown: true as const } : { installed }),
      runs: mine,
      ...(state ? { state } : {}),
      ...(j.chat_token ? { chat_token: true as const } : {}),
    };
  });
  return { file: read.file, jobs };
}
