import type { Orchestrator } from '../../core/orchestrator.js';
import { profileBackends, type Config } from '../../instance/config/schema.js';
import { profilesDetail } from '../../instance/profiles.js';
import { jobsView } from '../../jobs/jobs-view.js';
import { timerReader } from '../../jobs/timers.js';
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
 *  timers and the table they name, and how the file is committed (a test hands in its own). */
export type JobWiring = Pick<JobEditWiring, 'timers' | 'table' | 'commit' | 'log' | 'ownerLineMs' | 'afterRename' | 'turnOrigin' | 'openTasks'>;
import { join } from 'node:path';
import { worktreeOp, WorktreeError } from '../../core/worktree.js';

/** What the API does, in the orchestrator's terms. One place, used by the daemon and its tests, so a
 *  test cannot pass on wiring of its own that the daemon does not have. */
/** `jobs`: `angelia jobs add|edit|rm` through the API (with a state folder only). */
export function apiDeps(orch: Orchestrator, cfg: Config, status: () => unknown, stateDir?: string, jobs?: JobWiring): ApiDeps {
  const timers = stateDir ? timerReader(stateDir) : undefined;
  return {
    // `angelia send` is an agent's or a script's text: it may tag WhatsApp group members.
    send: (key, text, fromKey, source, byChat) => orch.postLine(key, text, fromKey, { mentions: true, source, byChat }),
    turn: (key, text, fromAgent, fromKey, surface, turnId, media, source, job) => orch.injectTurn(key, text, fromAgent, fromKey, 'scheduled', surface, turnId, media, false, source === 'owner', source, job).then(() => {}),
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
    answerPermission: (key, id, allow, o) => orch.takeAnswer(key, id, allow, o),
    status,
    profiles: () => profilesDetail(cfg, { version: 1, chats: Object.fromEntries(orch.map.keys().map((k) => [k, { active: orch.map.getActive(k)?.id ?? null, history: orch.map.list(k, Number.MAX_SAFE_INTEGER) }])) }),
    sessions: (key) => orch.sessionsOf(key),
    history: (key, session, limit, before) => orch.historyOf(key, session, limit, before),
    permissions: () => orch.waitingPermissions(),
    dream: (profile) => orch.dreamMemory(profile),
    jobs: (profile) => (stateDir && Object.hasOwn(cfg.profiles, profile) ? jobsView(cfg, profile, stateDir, homedir(), new Date(), timers?.()) : undefined),
    ...(stateDir && jobs ? { editJob: jobEditor({ turnOrigin: (key) => orch.turnOrigin(key), openTasks: (key) => orch.openTasks(key), ...jobs, cfg, stateDir, profileOf: (key) => matchRoute(cfg, parseSessionKey(key))?.profile, notify: (key, text, own) => orch.notify(key, text, undefined, { source: 'angelia', ownLine: own }) }) } : {}),
    // The profile views need the state folder (the profile's deny rules, the credential places):
    // without one, as in a bare test, they are absent rather than read from the real instance.
    instructions: (profile) => view(cfg, profile, stateDir, (sd) => readInstructions(cfg.profiles[profile].cwd, profileBackends(cfg, profile), hiddenFor(cfg, profile, sd))),
    files: (profile, path) => view(cfg, profile, stateDir, (sd) => listProfileFolder(cfg.profiles[profile].cwd, path, hiddenFor(cfg, profile, sd))),
    file: (profile, path) => view(cfg, profile, stateDir, (sd) => readProfileFile(cfg.profiles[profile].cwd, path, hiddenFor(cfg, profile, sd))),
    memory: (profile) => view(cfg, profile, stateDir, (sd) => memoryView(cfg.profiles[profile].cwd, profileBackends(cfg, profile), hiddenFor(cfg, profile, sd))),
    skills: (profile) => view(cfg, profile, stateDir, (sd) => skillsView(cfg, profile, hiddenFor(cfg, profile, sd), homedir(), rulesFor(cfg, profile, sd))),
    skill: (profile, name) => view(cfg, profile, stateDir, (sd) => readSkill(cfg, profile, name, hiddenFor(cfg, profile, sd), homedir(), rulesFor(cfg, profile, sd))),
    requestNotice: (key, req) => orch.requestNotice(key, req),
    requestProfile: (key, req) => orch.requestProfile(key, req),
    requestReload: (key) => orch.requestReload(key),
    tokenEpoch: (key) => orch.tokenEpoch(key),
    notices: (limit) => orch.noticeRows(limit),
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
  const credential = deniedChecker(home, stateDir, cfg.defaults.private_paths);
  return (path) => credential(path) || rules.some((r) => r.test(path));
}

/** One view request: the file id caches on for its whole run (a listing checks every entry against
 *  the same places), and only for a profile that exists, with a state folder (else undefined). */
function view<T>(cfg: Config, profile: string, stateDir: string | undefined, fn: (stateDir: string) => T): T | undefined {
  if (!stateDir || !Object.hasOwn(cfg.profiles, profile)) return undefined;
  return withIdCache(() => fn(stateDir));
}
