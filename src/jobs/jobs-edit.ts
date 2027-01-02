import { execFile } from 'node:child_process';
import { closeSync, constants as fsc, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync, type Stats } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isMap, parseDocument, stringify } from 'yaml';
import type { Config } from '../instance/config/schema.js';
import { parseSessionKey, sessionKey } from '../core/types.js';
import { handoffDefault } from '../core/handoff.js';
import { agentDenyRules } from '../capabilities/compile.js';
import { extractMediaTags, resolveMedia } from '../core/deliver/media.js';
import { secretFindings } from '../instance/secrets.js';
import { commitFlags } from '../instance/instance.js';
import { NO_TASK_COUNT, personTurn, type TurnOrigin } from '../core/turn-origin.js';
import { agentJobProblem, atDate, CHAT_TOKEN_OWNER, jobGrants, needsNewSession, turnCaps, jobLimits, mayAsk, profileJobSandboxed, runScript } from './job-rules.js';
import { Job, JOB_NAME_RULE, jobChat, jobNameOk, jobLabel, jobScripts, jobWhat, jobWhen, pinOfJob, jobPin, readJobs, tokenNoChat, unpinnedToken, JOBS_FILE } from './jobs.js';
import { NO_TIMERS, type JobTimers } from './timers.js';
import { chatLines, LINES, type JobBack, type LineTable } from '../core/lines.js';

/**
 * `angelia jobs add|edit|rm`: a profile's agent changes its own profile's jobs, through the daemon
 * (ADR 0016). The job file stays closed to the agent's file tools (LAUNCH_FILES): the daemon, the
 * owner's process, reads the request, holds it to the profile's limits (job-rules.ts), writes the file,
 * installs that one job's timer, tells the owner's chat and the profile's chat, and commits the file.
 *
 * The daemon does the writing and the launchd or systemd call, never the agent's process: an agent may
 * be sandboxed (no launchd, no systemd user bus), and one that is not must still not hold a way to
 * write a timer of its own choosing. The timer is built from the very file the daemon just checked.
 * An agent's change is taken only when everyone in the turn that asked for it may ask (ADR 0021).
 */

/** A change that cannot be made; `status` for the API. The message is for the agent that asked. */
export class JobEditError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

/** Who asks: the owner's token (any profile, no limits), or a chat's own token (its profile only). */
export type JobCaller = { kind: 'owner' } | { kind: 'chat'; key: string };

/** The fields a request may set. On edit, a schedule given (schedule, every or at) replaces the other
 *  two, and one action given replaces the other two. */
export interface JobPatch {
  schedule?: string; every?: string; at?: string; chat?: string;
  turn?: string; send?: string; run?: string;
  timeout_seconds?: number; enabled?: boolean;
  /** A turn's tools (replaces the list; [] clears it), and its session: `new`, or `chat` (the default). */
  tools?: string[]; session?: 'new' | 'chat';
  /** A run: gets its chat's token (the owner's request only); false takes the field out. */
  chat_token?: boolean;
}

export interface JobEditRequest {
  action: 'add' | 'edit' | 'rm';
  name: string;
  /** The owner names the profile; a chat's token may only name its own. */
  profile?: string;
  job?: JobPatch;
}

export interface JobEditResult {
  action: JobEditRequest['action'];
  profile: string;
  job: string;
  /** The job as it is now (not for rm): when, where to, what. */
  when?: string; chat?: string; what?: string;
  /** What happened to its timer. */
  timer: string;
  /** The chats that were told, by key. */
  told: string[];
  /** What happened in git. */
  commit: string;
  /** What failed after a change that was made and stands: a chat not told, no commit. */
  warnings: string[];
  /** What the owner should know of a chat_token in a change where nothing failed. */
  notes: string[];
}

export interface JobEditWiring {
  /** The table the daemon runs on (the accepted one). */
  cfg: Config;
  stateDir: string;
  /** The table the timers name (ANGELIA_CONFIG). */
  table: string;
  /** Undefined: this machine has no timers (the file is written; a cron line runs angelia jobs run). */
  timers?: JobTimers;
  /** The turn running now in a chat (orchestrator.turnOrigin): who asked for an agent's change.
   *  Absent: no agent's change is taken. */
  turnOrigin?(key: string): TurnOrigin;
  /** Background tasks the chat's CLI reports open (orchestrator.openTasks); undefined: it cannot tell. */
  openTasks?(key: string): number | undefined;
  /** The profile a chat's key reaches; undefined for one no route takes. */
  profileOf(key: string): string | undefined;
  /** Post a line of Angelia's own into a chat. Rejects when it could not be posted. */
  /** `own`: the line holds only what this chat's own agent wrote (OriginItem.own_lines). */
  notify(key: string, text: string, own?: boolean): Promise<void>;
  /** Commit the job file; a line on what happened. Default: commitJobFile. */
  commit?(file: string, message: string): Promise<string>;
  log?(line: string): void;
  /** How long the owner's line may take (tests). Default OWNER_LINE_MS. */
  ownerLineMs?: number;
  /** Runs between the rename and the check of the file in place (tests: an agent's move in that gap). */
  afterRename?(file: string): void;
}

/** Changes an agent may make to its profile's jobs in an hour. */
export const JOB_CHANGES_PER_HOUR = 12;
/** How long the owner's line may take before the change is undone. */
const OWNER_LINE_MS = 20_000;

/** The owner's own chat, where every change an agent makes to its jobs is told: `defaults.handoff` when
 *  it is a chat, or the one chat of the profile it names. Undefined when the table names none. */
export function ownerChat(cfg: Config): string | undefined {
  let d;
  try { d = handoffDefault(cfg); } catch { return undefined; }
  if (d.chat) return d.chat;
  if (!d.profile) return undefined;
  const mine = cfg.routes.filter((r) => r.profile === d.profile);
  return mine.length === 1 ? sessionKey(mine[0]) : undefined;
}
const lstatOrNone = (f: string): Stats | undefined => { try { return lstatSync(f); } catch { return undefined; } };
const real = (f: string): string => { try { return realpathSync.native(f); } catch { return resolve(f); } };

/** Where the daemon writes a job file before it renames it into the profile folder. */
export const jobTempDir = (stateDir: string): string => join(stateDir, 'kept', 'jobs-tmp');

function sweepJobTemps(stateDir: string, log?: (l: string) => void): void {
  const dir = jobTempDir(stateDir);
  let names: string[];
  try { if (!lstatSync(dir).isDirectory()) return; names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    try { rmSync(join(dir, n), { force: true }); } catch (e) { log?.(`jobs: could not remove the left temp file ${n}: ${(e as Error).message}`); }
  }
}

/** check-config: a profile folder on another volume than the state folder refuses every job change
 *  (the daemon renames the job file in from kept/jobs-tmp, and a rename cannot cross volumes). */
export function jobVolumeWarnings(cfg: Config, stateDir: string): string[] {
  let dev: bigint;
  const kept = join(stateDir, 'kept');
  try { dev = statSync(kept, { bigint: true }).dev; } catch { try { dev = statSync(stateDir, { bigint: true }).dev; } catch { return []; } }
  const out: string[] = [];
  for (const [name, p] of Object.entries(cfg.profiles)) {
    let d: bigint;
    try { d = statSync(p.cwd, { bigint: true }).dev; } catch { continue; }
    if (d !== dev) out.push(`profile ${name}: its folder ${p.cwd} is on another volume than ${kept}, so angelia jobs add|edit|rm refuses every change to its jobs (the job file is renamed in whole); move the folder to the state folder's volume`);
  }
  return out;
}

/** The editor the daemon's API calls. Changes to one profile's jobs run one at a time. */
export function jobEditor(w: JobEditWiring): (req: JobEditRequest, by: JobCaller) => Promise<JobEditResult> {
  const busy = new Map<string, Promise<unknown>>();
  // The changes each profile's agent made in the last hour: a loop of add and rm would otherwise post
  // two lines a time into the owner's chat, without end.
  // Kept on disk under kept/, so a restart (which an agent may ask for) does not reset the count.
  const recentFile = join(w.stateDir, 'kept', 'job-changes.json');
  const readRecent = (): Record<string, number[]> => { try { const v = JSON.parse(readFileSync(recentFile, 'utf8')); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
  const saveRecent = (profile: string, list: number[]) => {
    const tmp = `${recentFile}.tmp-${randomBytes(8).toString('hex')}`;
    try {
      mkdirSync(dirname(recentFile), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify({ ...readRecent(), [profile]: list }), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, recentFile);
    }
    catch (e) {
      rmSync(tmp, { force: true });
      w.log?.(`jobs: could not keep the change count: ${(e as Error).message}`);
    }
  };
  // Temp files a crash left between the open and the rename (the daemon starts the editor once).
  sweepJobTemps(w.stateDir, w.log);
  return (req, by) => {
    const profile = profileFor(w, req, by);
    const run = (busy.get(profile) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const now = Date.now();
      const kept = readRecent()[profile];
      const done = (Array.isArray(kept) ? kept : []).filter((t) => typeof t === 'number' && t > now - 3600_000 && t <= now + 60_000).sort((a, b) => a - b);
      if (by.kind === 'chat' && done.length >= JOB_CHANGES_PER_HOUR) {
        const wait = Math.ceil((done[0] + 3600_000 - now) / 60_000);
        throw new JobEditError(`${JOB_CHANGES_PER_HOUR} job changes in profile ${profile} in the last hour; try again in ${wait} minute${wait === 1 ? '' : 's'}`, 429);
      }
      // Every try that reached the owner's chat counts, made or not: a failed one posts lines too.
      let reached = false;
      try { return await editJob(w, profile, req, by, () => { reached = true; }); }
      finally { if (by.kind === 'chat' && reached) saveRecent(profile, [...done, Date.now()]); }
    });
    busy.set(profile, run);
    return run;
  };
}

function profileFor(w: JobEditWiring, req: JobEditRequest, by: JobCaller): string {
  if (by.kind === 'owner') {
    if (!req.profile) throw new JobEditError('name the profile: --profile <name> (the owner\'s token reaches every profile)');
    if (!Object.hasOwn(w.cfg.profiles, req.profile)) throw new JobEditError(`no profile ${req.profile}`, 404);
    return req.profile;
  }
  const mine = w.profileOf(by.key);
  if (!mine) throw new JobEditError('not a routed chat', 404);
  if (req.profile && req.profile !== mine) throw new JobEditError(`your token reaches profile ${mine}'s jobs only, not ${req.profile}'s`, 403);
  return mine;
}

async function editJob(w: JobEditWiring, profile: string, req: JobEditRequest, by: JobCaller, reached: () => void = () => {}): Promise<JobEditResult> {
  const { cfg } = w;
  const p = cfg.profiles[profile];
  const agent = by.kind === 'chat';
  const owner = ownerChat(cfg);
  if (agent) {
    // The profile that keeps the instance runs the jobs every other profile depends on (the workspace
    // sync, the watches): its file is the owner's alone.
    if (p.shared_write) throw new JobEditError(`profile ${profile} keeps the instance (shared_write), so its jobs are the owner's to change; ask the owner`, 403);
    if (!jobLimits(p).agentEdit) throw new JobEditError(`profile ${profile}'s agent may not change its jobs: the owner turns this on with profiles.${profile}.jobs.agent_edit: true (off by default); ask the owner`, 403);
    if (!owner) throw new JobEditError('the routing table names no owner\'s chat (defaults.handoff, a chat or a profile with one chat), and every change an agent makes to its jobs is told there; ask the owner', 409);
    if (req.job?.chat_token) throw new JobEditError(CHAT_TOKEN_OWNER, 403);
  }
  const asked = by.kind === 'chat' ? askers(w, profile, by.key) : undefined;
  if (!jobNameOk(req.name)) throw new JobEditError(JOB_NAME_RULE);
  const file = join(p.cwd, JOBS_FILE);
  // A link or a second name would have the daemon read some other file, and quote it in an error.
  const st = lstatOrNone(file);
  if (st && (!st.isFile() || st.nlink > 1)) throw new JobEditError(`${JOBS_FILE} is not a plain file (a link, or a file with a second name); the owner fixes it first`, 409);
  const before = st ? readFileSync(file, 'utf8') : undefined;
  let current;
  try { current = readJobs(cfg, profile); } catch (e) { throw new JobEditError(`the job file does not load now (${(e as Error).message}); the owner fixes it first`, 409); }
  const old = current.jobs[req.name];
  if (req.action === 'add' && old) throw new JobEditError(`profile ${profile} already has a job ${req.name}; change it with edit, or pick another name`, 409);
  if (req.action !== 'add' && !old) throw new JobEditError(`profile ${profile} has no job ${req.name}`, 404);
  // Its removal too: an rm and an add would take the job over under its own name.
  if (agent && old?.chat_token) throw new JobEditError(`job ${req.name} has chat_token: true: ${CHAT_TOKEN_OWNER}`, 403);

  // chat_token in the file that no timer carries: written by hand, or the owner's on a job whose timer is
  // gone (disabled, fired, removed) or older than the file. Nothing tells which, so the owner says it.
  // Where there are no timers (cron) the file alone is in force, so there it counts as it stands.
  const had = w.timers?.installed().get(jobLabel(profile, req.name));
  const planted = !!old?.chat_token && (old.by === 'agent' || (!!w.timers && !pinOfJob(had && w.timers.pin(had), old)));
  if (planted && req.action === 'edit' && req.job?.chat_token === undefined && req.job?.enabled !== false) {
    throw new JobEditError(`job ${req.name} has chat_token: true in the file, and it is not known if the owner set it (no timer carries this very job); say --chat-token to keep it or --no-chat-token to take it out`, 409);
  }
  const warnings: string[] = [], notes: string[] = [];

  const doc = parseDocument(before ?? 'jobs:\n');
  if (doc.errors.length) throw new JobEditError(`the job file does not load now (${doc.errors[0].message}); the owner fixes it first`, 409);
  let now: Job | undefined;
  // The tools of an agent's job that wait for the owner's yes: the job is written off until then.
  let waiting: string[] = [];
  if (req.action === 'rm') {
    doc.deleteIn(['jobs', req.name]);
  } else {
    const raw = merged(req.action === 'edit' ? toPlain(doc.getIn(['jobs', req.name])) : {}, req.job ?? {}, asked);
    // The one chat of the profile, written in: the pin then holds whose token the command gets.
    if (raw.chat_token === true && raw.run && !raw.chat) {
      const mine = cfg.routes.filter((r) => r.profile === profile);
      if (mine.length === 1) raw.chat = sessionKey(mine[0]);
    }
    const parsed = Job.safeParse(raw);
    if (!parsed.success) throw new JobEditError(parsed.error.issues.map((i) => `${i.path.join('.') || 'job'}: ${i.message}`).join('; '));
    now = parsed.data;
    const noChat = tokenNoChat(now);
    if (noChat) throw new JobEditError(noChat);
    const g = jobGrants(cfg, profile, now);
    if (g.problem) throw new JobEditError(g.problem);
    // Checked for a job that ends on: one left or turned off never fires, so a legacy job that breaks
    // them (tools without session: new, a 2-day turn: timeout) can always be disabled; turning it on
    // again checks them (L1).
    const cap = now.enabled ? turnCaps(now) ?? needsNewSession(now, req.name, profile) : undefined;
    if (cap) throw new JobEditError(cap);
    if (g.waiting.length) {
      if (req.job?.enabled === true) throw new JobEditError(`its tools ${g.waiting.join(', ')} wait for the owner's yes, so only the owner turns it on (angelia jobs edit ${req.name} --profile ${profile} --enable)`, 403);
      waiting = g.waiting;
      raw.enabled = false;
      now = { ...now, enabled: false };
    }
    try { jobChat(cfg, profile, req.name, now); } catch (e) { throw new JobEditError((e as Error).message); }
    if (now.run && !p.shell) throw new JobEditError(`profile ${profile} does not have shell: true, so it has no run: jobs`);
    // A one-time job whose moment is gone would never fire: `angelia jobs install` skips it. Refused for
    // the owner too, and on an edit that keeps an old at: (give a new one, or remove the job).
    if (now.at && atDate(now.at) <= new Date()) {
      throw new JobEditError(`at: ${now.at} has passed; give a date and time still to come${req.action === 'edit' && !req.job?.at ? ' (--at), or remove the job with angelia jobs rm' : ''}`);
    }
    // Nothing to change: the same definition, and its timer already the one it would get (a script
    // rewritten since gives another pin, so editing the job again takes the new script).
    const label = jobLabel(profile, req.name);
    if (old && sameDefinition(old, now) && (!w.timers || !now.enabled || w.timers.installed().get(label) === w.timers.text(cfg, w.table, profile, req.name, now))) {
      throw new JobEditError(`job ${req.name} is already so, and its timer too; nothing to change`);
    }
    if (planted && old.by === 'agent' && now.run && !now.chat_token && req.job?.chat_token === undefined) notes.push(`chat_token: true was in the file on a job marked by: agent, which never runs so; this change took it out with the mark`);
    // Its timer carries the job, but not its script as it is now: this change installs the new one.
    if (had && old?.chat_token && !planted && now.chat_token && now.enabled && now.run === old.run && w.timers!.pin(had) !== jobPin(old, p)) notes.push(`a script of job ${req.name} changed since its timer was installed, and it runs with the token of ${now.chat}; if that change was not yours, read the script now`);
    const loose = unpinnedToken(now, p, req.name);
    if (loose) notes.push(loose);
    if (agent) checkAgentJob(w, profile, req.name, now, current.jobs);
    if (!isMap(doc.get('jobs'))) doc.set('jobs', doc.createNode({}));
    doc.setIn(['jobs', req.name], doc.createNode(raw));
  }
  const after = doc.toString();
  // The same scan a commit gets, over the job being written only (a value the owner keeps in another
  // job does not block this one), before anything is written: a key pasted into a prompt never lands.
  if (req.action !== 'rm') {
    const written = stringify({ jobs: { [req.name]: toPlain(doc.getIn(['jobs', req.name])) } });
    const leaks = secretFindings(`+++ b/${JOBS_FILE}\n@@ -0,0 +1 @@\n${written.split('\n').map((l) => `+${l}`).join('\n')}\n`);
    if (leaks.length) throw new JobEditError(`job ${req.name} may not hold a secret-shaped value (${leaks.join('; ')}); keep secrets in the profile's environment`);
  }

  // Written aside and renamed into place, so a timer that runs now reads the old file or the new, whole.
  // The temp file is made in a folder of the daemon's own under the state folder (closed to every agent),
  // never in the profile folder: there the agent could open it before the rename and write the job file
  // through that handle. The rename must stay on one volume (EXDEV: refused, no copy). The handle is kept
  // over the rename, and the file in place must be that very file (device and inode), plain, one name.
  const tmpDir = jobTempDir(w.stateDir);
  const mode = st ? st.mode & 0o777 : 0o644;
  const put = (text: string | undefined, restoring = false): void => {
    if (text === undefined) { rmSync(file, { force: true }); return; }
    let fd: number | undefined;
    let tmp: string | undefined;
    try {
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      const td = lstatSync(tmpDir);
      if (!td.isDirectory()) throw new Error(`${tmpDir} is not a folder`);
      tmp = join(tmpDir, `${encodeURIComponent(profile)}-${randomBytes(8).toString('hex')}`);
      fd = openSync(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, mode);
      // The mode as it was, not as the umask leaves it; the text whole and on disk before the rename.
      fchmodSync(fd, mode);
      const buf = Buffer.from(text, 'utf8');
      for (let off = 0; off < buf.length;) off += writeSync(fd, buf, off, buf.length - off);
      fsyncSync(fd);
      try { renameSync(tmp, file); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EXDEV') throw new Error(`the state folder and ${dirname(file)} are on different volumes, so the file cannot be swapped in whole`);
        throw e;
      }
      tmp = undefined;
    } catch (e) {
      if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
      if (tmp) rmSync(tmp, { force: true });
      throw new JobEditError(`the job file could not be written (${(e as Error).message}); nothing changed`, 500);
    }
    let other: boolean;
    try {
      w.afterRename?.(file);
      const mine = fstatSync(fd!, { bigint: true });
      const there = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      const ours = !!there && there.dev === mine.dev && there.ino === mine.ino;
      if (ours && there!.isFile() && there!.nlink === 1n && mine.nlink === 1n) return;
      // A plain file that is not the daemon's (an editor of the owner's saved in the gap) stays.
      other = !!there && !ours && there.isFile();
    } finally { closeSync(fd!); }
    // A restore that fails this check too leaves the reporting to the call that began it.
    if (restoring) {
      if (!other) rmSync(file, { force: true });
      throw new JobEditError(other ? 'another file is in its place' : `${JOBS_FILE} was not a plain file after the write`, 500);
    }
    let back: JobBack;
    if (other) back = { kind: 'other' };
    else {
      // The daemon's file with a second name, or a link put in its place: off it goes, and the old text
      // is put back.
      rmSync(file, { force: true });
      try { put(before, true); back = { kind: before === undefined ? 'removed' : 'restored' }; }
      catch (e) { back = { kind: 'lost', why: (e as Error).message }; }
    }
    reached();
    if (owner) { const L = chatLines(cfg, owner); w.notify(owner, L.jobNotPlain(req.name, profile, JOBS_FILE, L.jobBack(back))).catch(() => {}); }
    w.log?.(`jobs: ${JOBS_FILE} of ${profile} not plain after the write; ${LINES.en.jobBack(back)}`);
    throw new JobEditError(`${JOBS_FILE} is not a plain file after the write, so the change was not made; the owner checks the profile folder`, 500);
  };
  put(after);
  try { readJobs(cfg, profile); } catch (e) { put(before); throw new JobEditError(`the change would leave a job file that does not load (${(e as Error).message}); nothing changed`, 500); }

  const label = jobLabel(profile, req.name);
  // Undo the file only when it is still what this change wrote: the owner may have edited it since.
  // Never throws: the timer and the owner's line come after it either way. Undefined when the file is
  // as it was (or the owner's), else why it is not.
  const undoFile = (): string | undefined => {
    try {
      let cur: string | undefined;
      try { const st3 = lstatSync(file); cur = st3.isFile() ? readFileSync(file, 'utf8') : undefined; } catch { cur = undefined; }
      if (cur !== after) { w.log?.(`jobs: ${JOBS_FILE} of ${profile} changed since; not put back`); return undefined; }
      put(before);
      return undefined;
    } catch (e) {
      w.log?.(`jobs: could not put ${JOBS_FILE} of ${profile} back: ${(e as Error).message}`);
      return (e as Error).message;
    }
  };

  const chat = now ? jobChat(cfg, profile, req.name, now) : jobChat(cfg, profile, req.name, old!);
  const oldChat = old ? jobChat(cfg, profile, req.name, old) : undefined;
  // A planted chat_token this change asks for was in no timer before: the line must show the difference.
  const was = old && planted && req.job?.chat_token ? { ...old, chat_token: undefined } : old;
  // Each chat is told in its own language (lines.ts).
  const said = (key: string): string => {
    const L = chatLines(cfg, key);
    return line(L, profile, req, by, now, was, chat, oldChat) + (waiting.length ? L.jobWaiting(quote(L, waiting.join(', '), profile, req.name), req.name, profile) : '');
  };
  // The chat whose agent adds a job reads its own text back. An edit or a removal quotes the old job,
  // whose text may be another's (the file does not say who wrote which field), so it is never its own.
  const ownIn = (key: string): boolean => by.kind === 'chat' && key === by.key && !old;
  const told: string[] = [];
  // The owner is told before the timer is installed, so a job that is due at once never runs unseen.
  if (owner) {
    reached();
    // A platform that is down is tried again for minutes (outbound.ts); the caller is not kept that long.
    const ms = w.ownerLineMs ?? OWNER_LINE_MS;
    const sending = w.notify(owner, said(owner), ownIn(owner));
    let clock: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, no) => { clock = setTimeout(() => no(new Error(`no answer in ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}`)), ms); });
    try { await Promise.race([sending, late]); told.push(owner); }
    catch (e) {
      // The owner hears of every change an agent makes, or the change is not made.
      if (agent) {
        const failed = undoFile();
        // The line may still go out later: then a second one says the change was not made.
        sending.then(() => w.notify(owner, chatLines(cfg, owner).jobTooLate(req.name, profile, failed))).catch(() => {});
        throw new JobEditError(`the owner's chat could not be told (${(e as Error).message}), so ${failed ? `the change was not made, but the job file could not be put back (${failed})` : 'nothing changed'}; try again later`, 502);
      }
      sending.catch(() => {});
      warnings.push(`the owner's chat ${owner} was not told: ${(e as Error).message}`);
    } finally { clearTimeout(clock); }
  }

  let timer: string;
  try {
    if (!w.timers) timer = `none: ${NO_TIMERS}`;
    else if (now?.enabled) { w.timers.put(label, w.timers.text(cfg, w.table, profile, req.name, now)); timer = 'installed'; }
    else if (had) { w.timers.drop(label); timer = 'removed'; }
    else timer = now ? 'none (disabled)' : 'none';
  } catch (e) {
    const failed = undoFile();
    try { if (had) w.timers?.put(label, had); else w.timers?.drop(label); } catch (e2) { w.log?.(`jobs: could not put timer ${label} back: ${(e2 as Error).message}`); }
    if (told.includes(owner!)) w.notify(owner!, chatLines(cfg, owner!).jobTimerFailed(req.name, profile, failed)).catch(() => {});
    throw new JobEditError(`the timer could not be installed (${(e as Error).message}); ${failed ? `the job file could not be put back (${failed})` : 'nothing changed'}`, 500);
  }

  // The profile's chats: the one that asked, and the job's own when that is another (or the owner asked).
  const quiet = cfg.profiles[profile]?.jobs?.tell_chat === false && told.includes(owner!);
  const chats = quiet ? [] : [...new Set([...(agent ? [by.key] : []), chat, ...(oldChat ? [oldChat] : [])])].filter((k) => k !== owner);
  for (const here of chats) {
    try { await w.notify(here, said(here), ownIn(here)); told.push(here); }
    catch (e) { warnings.push(`chat ${here} was not told: ${(e as Error).message}`); }
  }
  const message = `Job ${req.name} ${req.action === 'add' ? 'added' : req.action === 'rm' ? 'removed' : 'changed'} in ${profile} by ${agent ? 'its agent' : 'the owner'}`;
  let commit: string;
  try { commit = await (w.commit ?? ((f, m) => commitJobFile(f, m, w.stateDir)))(file, message); }
  catch (e) { commit = `not committed: ${(e as Error).message}`; }
  if (commit.startsWith('not committed')) warnings.push(commit);
  w.log?.(`jobs: ${req.action} profile=${profile} job=${req.name} by=${agent ? `chat ${by.key}` : 'owner'} timer=${timer} told=${told.length} commit=${commit}`);
  return {
    action: req.action, profile, job: req.name,
    ...(now ? { when: jobWhen(now), chat, what: jobWhat(now, profileJobSandboxed(cfg, profile)) } : {}),
    timer, told, commit, warnings, notes,
  };
}

/** The job as it is written: the old one's fields (on edit), the request's over them, the mark and
 *  who asked (an agent's change: `asked`). */
function merged(old: Record<string, unknown>, patch: JobPatch, asked: { chat: string; by: string[] } | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = { ...old };
  const given: Record<string, unknown> = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  if ('schedule' in given || 'every' in given || 'at' in given) { delete out.schedule; delete out.every; delete out.at; }
  // tools and session belong to a turn, chat_token to a run: another kind of job drops them.
  if ('turn' in given || 'send' in given || 'run' in given) { delete out.turn; delete out.send; delete out.run; if (!('run' in given)) delete out.chat_token; if (!('turn' in given)) { delete out.tools; delete out.session; } }
  if (Array.isArray(given.tools) && !given.tools.length) { delete given.tools; delete out.tools; }
  if (given.session === 'chat') { delete given.session; delete out.session; }
  // The mark goes below, and is what stops such a job: a field the owner did not ask for goes with it.
  if (out.by === 'agent') delete out.chat_token;
  if (given.chat_token === false) { delete given.chat_token; delete out.chat_token; }
  Object.assign(out, given);
  // The owner's edit vouches for the whole job, so its limits no longer apply; an agent's marks it,
  // with who asked for it in which chat (checked again at every run).
  delete out.by; delete out.asked_in; delete out.asked_by;
  if (asked) Object.assign(out, { by: 'agent', asked_in: asked.chat, asked_by: asked.by });
  return out;
}

/** Who asks for an agent's change: everyone in the chat's running turn, each an owner of the chat or in
 *  the profile's jobs.ask_from (ADR 0021). A turn nobody typed (a job's, a watch's, another profile's,
 *  `angelia turn`, the app) or none at all is refused. */
function askers(w: JobEditWiring, profile: string, key: string): { chat: string; by: string[] } {
  const no = (why: string) => new JobEditError(`${why}; an agent changes its jobs only in a turn of this chat whose every message is from one of its owners or from a sender in profiles.${profile}.jobs.ask_from`, 403);
  // A CLI with no background work reads 0 (codex, pi, grok); only one that has some it cannot count
  // (agy) reads undefined, and stays refused: such a task may be what calls.
  const items = personTurn(w.turnOrigin?.(key), key, () => (w.openTasks ? w.openTasks(key) : undefined), `${NO_TASK_COUNT}; the owner changes this profile's jobs`);
  if (typeof items === 'string') throw no(items);
  const platform = parseSessionKey(key).platform;
  const who = [...new Set(items.map((x) => `${platform}:${x.sender}`))].sort();
  const bad = who.find((x) => !mayAsk(w.cfg, profile, key, x));
  if (bad) throw no(`${bad} may not ask for jobs here`);
  return { chat: key, by: who };
}

/** Two definitions that do the same, run the same way, and carry the same mark. */
const sameDefinition = (a: Job, b: Job): boolean => {
  const norm = (j: Job) => JSON.stringify(Object.fromEntries(Object.entries(j).filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y))));
  return norm(a) === norm(b);
};

const toPlain = (node: unknown): Record<string, unknown> => {
  const v = node && typeof node === 'object' && 'toJSON' in node ? (node as { toJSON(): unknown }).toJSON() : node;
  return v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {};
};

/** What only an agent's job is held to, on top of what every job is (agentJobProblem): a file its
 *  send: names is one its profile may send now, and the pin covers the script its run: names. */
function checkAgentJob(w: JobEditWiring, profile: string, name: string, j: Job, all: Record<string, Job>): void {
  const problem = agentJobProblem(w.cfg, profile, j, name, all);
  if (problem) throw new JobEditError(problem);
  const p = w.cfg.profiles[profile];
  if (j.send) {
    const { text, media } = extractMediaTags(j.send);
    const platform = parseSessionKey(jobChat(w.cfg, profile, name, j)).platform;
    for (const m of media) {
      try { resolveMedia(m, platform, { stateDir: w.stateDir, deny: agentDenyRules(w.cfg, profile, w.stateDir), privatePaths: w.cfg.defaults.private_paths }); }
      catch (e) { throw new JobEditError(`send: ${(e as Error).message}`); }
    }
    if (!text && !media.length) throw new JobEditError('send: the text is empty');
  }
  // The timer's pin hashes the scripts jobScripts finds: the one this job runs must be among them, or
  // the agent could rewrite it later and the timer would run the new one (a file with no extension,
  // named from inside scripts/, is not found).
  if (j.run) {
    const script = runScript(j.run, p.cwd);
    if (!jobScripts(j, p).map(real).includes(script)) throw new JobEditError(`run: the timer's pin would not cover ${relative(real(p.cwd), script)}; name the script as scripts/<file>`);
  }
}

/** The line both chats get: who changed which job of which profile, and what it does now (or did).
 *  What the agent wrote is quoted on one line, its own quote marks replaced, so it cannot pass for
 *  more of Angelia's line or for a line of its own; past QUOTE_MAX only its start, and `angelia jobs`
 *  show has the rest. */
function line(L: LineTable, profile: string, req: JobEditRequest, by: JobCaller, now: Job | undefined, old: Job | undefined, chat: string, oldChat: string | undefined): string {
  const who = L.jobWho(profile, by.kind === 'chat');
  const desc = (j: Job, to: string) => {
    const [kind, text] = j.turn ? ['turn' as const, j.turn] : j.send ? ['send' as const, j.send] : ['run' as const, j.run!];
    return L.jobDesc({
      when: oneLine(jobWhen(j)), kind, to, text: quote(L, text, profile, req.name),
      ...(j.tools?.length ? { tools: quote(L, j.tools.join(', '), profile, req.name) } : {}), session: !!j.session, token: !!j.chat_token, agent: j.by === 'agent',
    });
  };
  const was = old ? desc(old, oldChat ?? chat) : '';
  if (req.action === 'rm') return L.jobRemoved(req.name, profile, who, was);
  if (req.action === 'add') return L.jobAdded(req.name, profile, who, desc(now!, chat), now!.enabled);
  return L.jobChanged(req.name, profile, who, desc(now!, chat), was, now!.enabled);
}

/** How much of a job's text or command its announcement quotes. */
export const QUOTE_MAX = 150;
const oneLine = (t: string): string => t.replace(/[\s\p{Cf}]+/gu, ' ').trim();
function quote(L: LineTable, text: string, profile: string, name: string): string {
  const t = oneLine(text).replace(/["«»“”]/g, "'");
  return t.length > QUOTE_MAX ? L.jobQuoteCut(t.slice(0, QUOTE_MAX), profile, name) : `«${t}»`;
}

const run = promisify(execFile);

/** Commit the job file alone, in whatever repository holds it: the change and nothing else that is
 *  staged there. Pushed when that repository is the instance's workspace and has a remote, as the
 *  workspace's own commits are. Off the daemon's event loop; git that does not answer is given up on. */
export async function commitJobFile(file: string, message: string, stateDir: string, git = async (args: string[], cwd: string) => (await run('git', args, { cwd, encoding: 'utf8', timeout: 20_000 })).stdout): Promise<string> {
  const dir = dirname(file);
  // The repository's own hooks and fsmonitor are not run as the owner, and a bare repository planted in
  // the profile folder (HEAD, objects, refs, config) is not taken as the repository. Clean filters the
  // repository's config names still run on add: that config is the owner's (the agent's .git is closed).
  const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit'];
  const g = (args: string[], cwd: string) => git([...safe, ...args], cwd);
  try {
    let top: string;
    try { top = (await g(['rev-parse', '--show-toplevel'], dir)).trim(); } catch { return `not committed: ${dir} is not in a git repository`; }
    await g(['add', '--', file], dir);
    if (!(await g(['status', '--porcelain', '--', file], dir)).trim()) return 'nothing to commit';
    await g([...commitFlags(dir), 'commit', '-q', '--no-verify', '-m', message, '--', file], dir);
    const sha = (await g(['rev-parse', '--short', 'HEAD'], dir)).trim();
    if (real(top) !== real(join(stateDir, 'workspace')) || !(await g(['remote'], top)).trim()) return `committed ${sha}`;
    try { await g(['push', '-q', 'origin', 'HEAD'], top); return `committed ${sha} and pushed`; }
    catch (e) { return `committed ${sha}, not pushed: ${firstLine(e)}`; }
  } catch (e) {
    return `not committed: ${firstLine(e)}`;
  }
}

function firstLine(e: unknown): string {
  const err = e as Error & { killed?: boolean; stderr?: string };
  if (err.killed) return 'git did not answer in 20 seconds';
  return (err.stderr?.trim() || err.message).split('\n')[0];
}
