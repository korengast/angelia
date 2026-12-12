import type { Orchestrator } from '../../core/orchestrator.js';
import { askRoot } from '../../core/questions.js';
import { judgeTask } from '../../schedule/judge.js';
import { DAEMON_STOPPING, ScheduleError, scheduleService, type ScheduleDeps } from '../../schedule/service.js';
import { taskTimers } from '../../schedule/timers.js';
import { profileBackends, type Config } from '../../instance/config/schema.js';
import { profilesDetail } from '../../instance/profiles.js';
import { jobsView } from '../../jobs/jobs-view.js';
import { homedir } from 'node:os';
import { agentDenyRules } from '../../capabilities/compile.js';
import { parseRules, withIdCache } from '../../brain/pi-gate.js';
import { deniedChecker } from '../../core/deliver/media.js';
import { listProfileFolder, readInstructions, readProfileFile, type Hidden } from '../../instance/profile-files.js';
import { capabilitiesView, memoryView, readSkill, skillsView } from '../../instance/profile-views.js';
import type { ApiDeps } from './server.js';
import { jobEditor, type JobEditWiring } from '../../jobs/jobs-edit.js';
import { matchRoute } from '../../core/router/match.js';
import { parseSessionKey } from '../../core/types.js';

/** What changing jobs from a chat needs besides the API's own deps (jobs/jobs-edit.ts): the daemon's
 *  timers, the plist a job gets, and how the file is committed (a test hands in its own). */
export type JobWiring = Pick<JobEditWiring, 'timers' | 'plist' | 'commit' | 'log' | 'ownerLineMs' | 'afterRename'>;
import { join } from 'node:path';
import { worktreeOp, WorktreeError } from '../../core/worktree.js';

/** What the API does, in the orchestrator's terms. One place, used by the daemon and its tests, so a
 *  test cannot pass on wiring of its own that the daemon does not have. */
/** Also sets the orchestrator's `/task yes|no` to the schedule service built here. `stopTasks`: for
 *  the daemon's stop, before the chat adapters stop. */
/** `jobs`: `angelia jobs add|edit|rm` through the API (with a state folder only).
 *  `over`: a test's judge and timers, in place of the model and the real launchd/systemd timers. */
export function apiDeps(orch: Orchestrator, cfg: Config, status: () => unknown, stateDir?: string, jobs?: JobWiring, over: Partial<Pick<ScheduleDeps, 'judge' | 'timers'>> = {}): ApiDeps & { stopTasks(ms?: number): Promise<void> } {
  const stop = new AbortController();
  const running = new Set<Promise<unknown>>();
  const built = stateDir === undefined ? undefined : scheduleService({
    cfg: () => cfg, stateDir, now: () => new Date(),
    turnSenders: (k) => orch.turnSenders(k),
    recent: (k) => orch.recentOwnMessages(k),
    notify: (k, t, s) => orch.notify(k, t, undefined, { source: s }),
    runTask: (t) => orch.runTask(t, { signal: stop.signal }),
    // The judge is a Claude Code run: its CLI is found as the brains find theirs (the profile's own bin, PATH, the usual places).
    judge: over.judge ?? ((i, profile) => judgeTask(i, { model: cfg.defaults.schedule_judge.model, cwd: askRoot(stateDir), env: orch.childEnv().env, bin: orch.binFor(cfg.profiles[profile], 'claude-code'), log: orch.log })),
    timers: over.timers ?? taskTimers(),
    log: orch.log,
  });
  // Each run is tracked, so a stop waits for its failure note and its history line.
  // Once the stop began, a timer's run is refused as "down": its CLI waits and the next daemon runs it.
  const schedule = built && { ...built, run: (id: string) => {
    if (stop.signal.aborted) return Promise.reject(new ScheduleError(DAEMON_STOPPING, 503));
    const p = built.run(id); running.add(p); void p.finally(() => running.delete(p)).catch(() => {}); return p;
  } };
  /** Stop the running tasks and wait, at most `ms`, until each has told its chat and ended. */
  const stopTasks = async (ms = 15_000): Promise<void> => {
    stop.abort('stopped (Angelia restarted)');
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(running), new Promise<void>((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer);
  };
  if (schedule) orch.taskAnswer = (k, i, id, yes) => schedule.ownerAnswer(k, i, id, yes);
  return {
    stopTasks,
    schedule,
    log: orch.log,
    // `angelia send` is an agent's or a script's text: it may tag WhatsApp group members.
    send: (key, text, fromKey, source, byChat) => orch.postLine(key, text, fromKey, { mentions: true, source, byChat }),
    turn: (key, text, fromAgent, fromKey, surface, turnId, media, source) => orch.injectTurn(key, text, fromAgent, fromKey, 'scheduled', surface, turnId, media, false, source === 'owner', source),
    turnOrigin: (key) => orch.turnOrigin(key),
    turnGrant: (key, secret) => orch.turnGrant(key, secret),
    turnGrantCheck: (key, grant, secret) => orch.turnGrantCheck(key, grant, secret),
    attach: (key, paths) => orch.attach(key, paths),
    command: (key, name) => orch.appCommand(key, name),
    routed: (key) => orch.routed(key),
    queueFull: (key) => orch.queueFull(key),
    ask: (key, text, fromKey, signal) => orch.ask(key, text, fromKey, signal),
    handoff: (req) => orch.handoff(req),
    peerAllowed: (kind, from, to) => orch.peerAllowed(kind, from, to),
    reach: (from, to) => orch.reach(from, to),
    sendMedia: (key, m, byOwner, source, byChat) => orch.sendMediaTo(key, m, byOwner, source, byChat),
    events: (fn) => orch.onEvent(fn),
    answerPermission: (key, id, allow) => orch.answerPermission(key, id, allow),
    status,
    profiles: () => profilesDetail(cfg, { version: 1, chats: Object.fromEntries(orch.map.keys().map((k) => [k, { active: orch.map.getActive(k)?.id ?? null, history: orch.map.list(k, Number.MAX_SAFE_INTEGER) }])) }),
    sessions: (key) => orch.sessionsOf(key),
    history: (key, session, limit, before) => orch.historyOf(key, session, limit, before),
    permissions: () => orch.waitingPermissions(),
    jobs: (profile) => (stateDir && Object.hasOwn(cfg.profiles, profile) ? jobsView(cfg, profile, stateDir) : undefined),
    ...(stateDir && jobs ? { editJob: jobEditor({ ...jobs, cfg, stateDir, profileOf: (key) => matchRoute(cfg, parseSessionKey(key))?.profile, notify: (key, text) => orch.notify(key, text, undefined, { source: 'angelia' }) }) } : {}),
    // The profile views need the state folder (the profile's deny rules, the credential places):
    // without one, as in a bare test, they are absent rather than read from the real instance.
    instructions: (profile) => view(cfg, profile, stateDir, (sd) => readInstructions(cfg.profiles[profile].cwd, profileBackends(cfg, profile), hiddenFor(cfg, profile, sd))),
    files: (profile, path) => view(cfg, profile, stateDir, (sd) => listProfileFolder(cfg.profiles[profile].cwd, path, hiddenFor(cfg, profile, sd))),
    file: (profile, path) => view(cfg, profile, stateDir, (sd) => readProfileFile(cfg.profiles[profile].cwd, path, hiddenFor(cfg, profile, sd))),
    memory: (profile) => view(cfg, profile, stateDir, (sd) => memoryView(cfg.profiles[profile].cwd, profileBackends(cfg, profile), hiddenFor(cfg, profile, sd))),
    skills: (profile) => view(cfg, profile, stateDir, (sd) => skillsView(cfg, profile, hiddenFor(cfg, profile, sd), homedir(), rulesFor(cfg, profile, sd))),
    skill: (profile, name) => view(cfg, profile, stateDir, (sd) => readSkill(cfg, profile, name, hiddenFor(cfg, profile, sd), homedir(), rulesFor(cfg, profile, sd))),
    worktree: (key, req) => {
      const p = orch.profileFor(key);
      const name = Object.keys(cfg.profiles).find((n) => cfg.profiles[n] === p);
      if (!p || !name || !stateDir) throw new WorktreeError('no worktrees here');
      return worktreeOp({ ...req, op: req.op as 'add' | 'list' | 'remove', profile: name, roots: [p.cwd, ...p.add_dirs] }, join(stateDir, 'worktrees.json'));
    },
    capabilities: (profile) => (Object.hasOwn(cfg.profiles, profile) ? capabilitiesView(cfg, profile) : undefined),
  };
}

/** Only the profile's own `Read(...)` deny rules (for the skills folder of its CLI in the home). */
function rulesFor(cfg: Config, profile: string, stateDir: string, home = homedir()): Hidden {
  const rules = parseRules(agentDenyRules(cfg, profile, stateDir, home), home).filter((r) => r.tool === 'Read');
  return (path) => rules.some((r) => r.test(path));
}

/** What a client of the owner's API is never shown of a profile's folder: credential places, and what
 *  the profile's own `Read(...)` deny rules keep its agent out of. */
function hiddenFor(cfg: Config, profile: string, stateDir: string, home = homedir()): Hidden {
  const rules = parseRules(agentDenyRules(cfg, profile, stateDir, home), home).filter((r) => r.tool === 'Read');
  const credential = deniedChecker(home, stateDir);
  return (path) => credential(path) || rules.some((r) => r.test(path));
}

/** One view request: the file id caches on for its whole run (a listing checks every entry against
 *  the same places), and only for a profile that exists, with a state folder (else undefined). */
function view<T>(cfg: Config, profile: string, stateDir: string | undefined, fn: (stateDir: string) => T): T | undefined {
  if (!stateDir || !Object.hasOwn(cfg.profiles, profile)) return undefined;
  return withIdCache(() => fn(stateDir));
}
