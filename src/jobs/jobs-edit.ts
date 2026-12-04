import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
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
import { agentJobProblem, atDate, jobLimits, runScript } from './job-rules.js';
import { installedJobs, Job, JOB_NAME_RULE, jobChat, jobNameOk, jobLabel, jobPlistPath, jobScripts, jobWhat, jobWhen, loadJob, readJobs, unloadJob, JOBS_FILE } from './jobs.js';

/**
 * `angelia jobs add|edit|rm`: a profile's agent changes its own profile's jobs, through the daemon
 * (ADR 0016). The job file stays closed to the agent's file tools (LAUNCH_FILES): the daemon, the
 * owner's process, reads the request, holds it to the profile's limits (job-rules.ts), writes the file,
 * installs that one job's timer, tells the owner's chat and the profile's chat, and commits the file.
 *
 * The daemon does the writing and the launchd call, never the agent's process: an agent may be
 * sandboxed (no launchd, no ~/Library/LaunchAgents), and one that is not must still not hold a way to
 * write a timer of its own choosing. The timer is built from the very file the daemon just checked.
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
  /** What went wrong after the change was made (a chat not told, no commit): the change stands. */
  warnings: string[];
}

/** One job's timer in launchd, for this instance. A test hands in its own. */
export interface JobTimers {
  /** The plist installed for this label, if any. */
  installed(label: string): string | undefined;
  /** Write the plist and load it (replacing one loaded under the label). */
  put(label: string, plist: string): void;
  /** Unload it and delete its plist. */
  drop(label: string): void;
}

/** This instance's timers in launchd, as `angelia jobs install` writes them; undefined off macOS. */
export function launchdTimers(stateDir: string, home = homedir()): JobTimers | undefined {
  if (process.platform !== 'darwin') return undefined;
  return {
    installed: (label) => installedJobs(stateDir, home).get(label),
    put: (label, plist) => {
      mkdirSync(dirname(jobPlistPath(label, home)), { recursive: true });
      writeFileSync(jobPlistPath(label, home), plist, { mode: 0o644 });
      loadJob(label, home);
    },
    drop: (label) => unloadJob(label, home),
  };
}

export interface JobEditWiring {
  /** The table the daemon runs on (the accepted one). */
  cfg: Config;
  stateDir: string;
  /** Undefined: this machine has no launchd (the file is written; a cron line runs angelia jobs run). */
  timers?: JobTimers;
  /** The plist a job's timer gets (jobs-cli.ts, jobPlistFor). */
  plist(profile: string, name: string, j: Job): string;
  /** The profile a chat's key reaches; undefined for one no route takes. */
  profileOf(key: string): string | undefined;
  /** Post a line of Angelia's own into a chat. Rejects when it could not be posted. */
  notify(key: string, text: string): Promise<void>;
  /** Commit the job file; a line on what happened. Default: commitJobFile. */
  commit?(file: string, message: string): Promise<string>;
  log?(line: string): void;
  /** How long the owner's line may take (tests). Default OWNER_LINE_MS. */
  ownerLineMs?: number;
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

/** The editor the daemon's API calls. Changes to one profile's jobs run one at a time. */
export function jobEditor(w: JobEditWiring): (req: JobEditRequest, by: JobCaller) => Promise<JobEditResult> {
  const busy = new Map<string, Promise<unknown>>();
  // The changes each profile's agent made in the last hour: a loop of add and rm would otherwise post
  // two lines a time into the owner's chat, without end.
  const recent = new Map<string, number[]>();
  return (req, by) => {
    const profile = profileFor(w, req, by);
    const run = (busy.get(profile) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const now = Date.now();
      const done = (recent.get(profile) ?? []).filter((t) => t > now - 3600_000);
      recent.set(profile, done);
      if (by.kind === 'chat' && done.length >= JOB_CHANGES_PER_HOUR) {
        const wait = Math.ceil((done[0] + 3600_000 - now) / 60_000);
        throw new JobEditError(`${JOB_CHANGES_PER_HOUR} job changes in profile ${profile} in the last hour; try again in ${wait} minute${wait === 1 ? '' : 's'}`, 429);
      }
      const r = await editJob(w, profile, req, by);
      if (by.kind === 'chat') done.push(Date.now());
      return r;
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

async function editJob(w: JobEditWiring, profile: string, req: JobEditRequest, by: JobCaller): Promise<JobEditResult> {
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
  }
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

  const doc = parseDocument(before ?? 'jobs:\n');
  if (doc.errors.length) throw new JobEditError(`the job file does not load now (${doc.errors[0].message}); the owner fixes it first`, 409);
  let now: Job | undefined;
  if (req.action === 'rm') {
    doc.deleteIn(['jobs', req.name]);
  } else {
    const raw = merged(req.action === 'edit' ? toPlain(doc.getIn(['jobs', req.name])) : {}, req.job ?? {}, agent);
    const parsed = Job.safeParse(raw);
    if (!parsed.success) throw new JobEditError(parsed.error.issues.map((i) => `${i.path.join('.') || 'job'}: ${i.message}`).join('; '));
    now = parsed.data;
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
    if (old && sameDefinition(old, now) && (!w.timers || !now.enabled || w.timers.installed(label) === w.plist(profile, req.name, now))) {
      throw new JobEditError(`job ${req.name} is already so, and its timer too; nothing to change`);
    }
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
  const put = (text: string | undefined) => {
    if (text === undefined) { rmSync(file, { force: true }); return; }
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, text, { mode: before !== undefined ? statSync(file).mode & 0o777 : 0o644 });
    renameSync(tmp, file);
  };
  put(after);
  try { readJobs(cfg, profile); } catch (e) { put(before); throw new JobEditError(`the change would leave a job file that does not load (${(e as Error).message}); nothing changed`, 500); }

  const label = jobLabel(profile, req.name);
  const had = w.timers?.installed(label);
  const undo = () => {
    put(before);
    try { if (had) w.timers?.put(label, had); else w.timers?.drop(label); } catch (e) { w.log?.(`jobs: could not put timer ${label} back: ${(e as Error).message}`); }
  };
  let timer: string;
  try {
    if (!w.timers) timer = 'none: this machine has no launchd; call angelia jobs run from cron';
    else if (now?.enabled) { w.timers.put(label, w.plist(profile, req.name, now)); timer = 'installed'; }
    else if (had) { w.timers.drop(label); timer = 'removed'; }
    else timer = now ? 'none (disabled)' : 'none';
  } catch (e) {
    undo();
    throw new JobEditError(`the timer could not be installed (${(e as Error).message}); nothing changed`, 500);
  }

  const chat = now ? jobChat(cfg, profile, req.name, now) : jobChat(cfg, profile, req.name, old!);
  const oldChat = old ? jobChat(cfg, profile, req.name, old) : undefined;
  const said = line(profile, req, by, now, old, chat, oldChat);
  const warnings: string[] = [];
  const told: string[] = [];
  if (owner) {
    // A platform that is down is tried again for minutes (outbound.ts); the caller is not kept that long.
    const ms = w.ownerLineMs ?? OWNER_LINE_MS;
    const sending = w.notify(owner, said);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}`)), ms); });
    try { await Promise.race([sending, late]); told.push(owner); }
    catch (e) {
      // The owner hears of every change an agent makes, or the change is not made.
      if (agent) {
        undo();
        // The line may still go out later: then a second one says the change was not made.
        sending.then(() => w.notify(owner, `Job ${req.name} of ${profile}: the change in the line above was not made (that line came too late), and the job is as it was.`)).catch(() => {});
        throw new JobEditError(`the owner's chat could not be told (${(e as Error).message}), so nothing changed; try again later`, 502);
      }
      sending.catch(() => {});
      warnings.push(`the owner's chat ${owner} was not told: ${(e as Error).message}`);
    } finally { clearTimeout(timer); }
  }
  // The profile's chats: the one that asked, and the job's own when that is another (or the owner asked).
  const chats = [...new Set([...(agent ? [by.key] : []), chat, ...(oldChat ? [oldChat] : [])])].filter((k) => k !== owner);
  for (const here of chats) {
    try { await w.notify(here, said); told.push(here); }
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
    ...(now ? { when: jobWhen(now), chat, what: jobWhat(now) } : {}),
    timer, told, commit, warnings,
  };
}

/** The job as it is written: the old one's fields (on edit), the request's over them, the mark. */
function merged(old: Record<string, unknown>, patch: JobPatch, agent: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { ...old };
  const given = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  if ('schedule' in given || 'every' in given || 'at' in given) { delete out.schedule; delete out.every; delete out.at; }
  if ('turn' in given || 'send' in given || 'run' in given) { delete out.turn; delete out.send; delete out.run; }
  Object.assign(out, given);
  // The owner's edit vouches for the whole job, so its limits no longer apply; an agent's marks it.
  delete out.by;
  if (agent) out.by = 'agent';
  return out;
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
      try { resolveMedia(m, platform, { stateDir: w.stateDir, deny: agentDenyRules(w.cfg, profile, w.stateDir) }); }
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
 *  has the rest. */
function line(profile: string, req: JobEditRequest, by: JobCaller, now: Job | undefined, old: Job | undefined, chat: string, oldChat: string | undefined): string {
  const who = by.kind === 'chat' ? `profile ${profile}'s agent` : 'the owner';
  const desc = (j: Job, to: string) => {
    const [kind, text] = j.turn ? ['turn', j.turn] : j.send ? ['send', j.send] : ['run', j.run!];
    return `${oneLine(jobWhen(j))}, ${kind} in ${to}: ${quote(text)}${j.by === 'agent' ? ' (the agent\'s words)' : ''}`;
  };
  const was = old ? desc(old, oldChat ?? chat) : '';
  if (req.action === 'rm') return `Job ${req.name} of ${profile} removed by ${who}. It was: ${was}.`;
  const off = now!.enabled ? '' : ' It is disabled.';
  if (req.action === 'add') return `Job ${req.name} of ${profile} added by ${who}: ${desc(now!, chat)}.${off}`;
  return `Job ${req.name} of ${profile} changed by ${who}: now ${desc(now!, chat)}; was ${was}.${off}`;
}

/** How much of a job's text or command its announcement quotes. */
export const QUOTE_MAX = 150;
const oneLine = (t: string): string => t.replace(/[\s\p{Cf}]+/gu, ' ').trim();
function quote(text: string): string {
  const t = oneLine(text).replace(/["«»“”]/g, "'");
  return t.length > QUOTE_MAX ? `«${t.slice(0, QUOTE_MAX)}…» (the start; angelia jobs shows all)` : `«${t}»`;
}

const run = promisify(execFile);

/** Commit the job file alone, in whatever repository holds it: the change and nothing else that is
 *  staged there. Pushed when that repository is the instance's workspace and has a remote, as the
 *  workspace's own commits are. Off the daemon's event loop; git that does not answer is given up on. */
export async function commitJobFile(file: string, message: string, stateDir: string, git = async (args: string[], cwd: string) => (await run('git', args, { cwd, encoding: 'utf8', timeout: 20_000 })).stdout): Promise<string> {
  const dir = dirname(file);
  try {
    let top: string;
    try { top = (await git(['rev-parse', '--show-toplevel'], dir)).trim(); } catch { return `not committed: ${dir} is not in a git repository`; }
    await git(['add', '--', file], dir);
    if (!(await git(['status', '--porcelain', '--', file], dir)).trim()) return 'nothing to commit';
    await git([...commitFlags(dir), 'commit', '-q', '-m', message, '--', file], dir);
    const sha = (await git(['rev-parse', '--short', 'HEAD'], dir)).trim();
    if (real(top) !== real(join(stateDir, 'workspace')) || !(await git(['remote'], top)).trim()) return `committed ${sha}`;
    try { await git(['push', '-q', 'origin', 'HEAD'], top); return `committed ${sha} and pushed`; }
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
