import { homedir } from 'node:os';
import { join } from 'node:path';
import { decide, parseRule, type Level, type ToolRequest } from '../core/permission-rules.js';
import { isOwner } from '../core/router/gate.js';
import { matchRoute } from '../core/router/match.js';
import { parseSessionKey, type Inbound } from '../core/types.js';
import { permissionPolicy, taskZone, type Config, type Profile, type Route } from '../instance/config/schema.js';
import { AT_GRACE_MS } from '../jobs/jobs.js';
import { placeRule, profilePermissions } from '../capabilities/compile.js';
import type { JudgeInput, Verdict } from './judge.js';
import { lastDone, loadTasks, MAX_PENDING, newId, recordDone, saveTasks, type Done, type Task } from './store.js';
import type { TaskTimers } from './timers.js';
import { checkWhen, zonedDate } from './when.js';

export type ScheduleDeps = {
  cfg: () => Config; stateDir: string; now: () => Date;
  turnSenders(key: string): Inbound[] | undefined;
  /** The chat's own messages of its recent turns, oldest first (the judge reads the creator's). */
  recent?(key: string): Inbound[];
  notify(key: string, text: string, source: string): Promise<void>;
  runTask(t: Task): Promise<string>;
  judge(i: JudgeInput, profile: string): Promise<Verdict>;
  timers: TaskTimers;
  /** The full detail of a failure; the chat gets a short line. Default: console.error. */
  log?: (line: string) => void;
};

/** A run refused because the daemon is stopping; `angelia schedule run` waits as for a daemon that is down. */
export const DAEMON_STOPPING = 'the daemon is stopping; the next one runs the task';

export class ScheduleError extends Error {
  constructor(msg: string, readonly status = 400) { super(msg); }
}

// ponytail: a rule's literal prefix stands for its requests; enough for refuse/ask/approve lists written as prefixes
// With `cwd`, a path is resolved as the rule anchors it (`//x` absolute, `~/x` home, `/x` and `x` under cwd),
// so a sample request matches the profile's rules the way decide() reads them.
export function ruleToRequest(rule: string, cwd?: string): ToolRequest {
  const m = /^([^()\s]+)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!m || m[2] === undefined) {
    const tool = m?.[1] ?? rule, parts = tool.split('__');
    // A whole server (`mcp__s`, `mcp__s__*`) stands for one of its tools, as a rule reads a request.
    return { tool: tool.startsWith('mcp__') && (parts.length === 2 || (parts.length === 3 && parts[2] === '*')) ? `mcp__${parts[1]}__tool` : tool };
  }
  const [, tool, spec] = m;
  const lit = spec.split('*')[0].trimEnd().replace(/(.)\/+$/, '$1');
  if (tool === 'Bash') return { tool, input: { command: lit } };
  if (tool === 'WebFetch') return { tool, input: { url: `https://${lit.replace(/^domain:/, '')}` } };
  if (cwd === undefined) return { tool, input: { file_path: lit } };
  const path = spec.startsWith('//') ? lit.slice(1) || '/' : lit === '~' || lit.startsWith('~/') ? homedir() + lit.slice(1) : join(cwd, lit);
  return { tool, input: { file_path: path.length > 1 ? path.replace(/\/+$/, '') : path } };
}

const PUBLIC_SENDER = 'a task needs a chat message from an approved person in this turn: an owner, or one of the profile\'s schedulers';
const short = (s: string): string => { const l = s.split('\n').map((x) => x.trim()).find(Boolean) ?? 'no reason given'; return l.length > 200 ? `${l.slice(0, 200)}…` : l; };
const whenOf = (t: { at?: string; cron?: string; tz: string }): string => (t.at ? `${t.at} (${t.tz})` : `cron ${t.cron} (${t.tz})`);
const SEVERITY: Record<Level, number> = { approve: 0, ask: 1, refuse: 2 };
/** A declared rule's level: its own sample request's, raised to the level of each refuse or ask rule of
 *  the profile that the declared rule would approve (`Bash(*)` covers `Bash(rm *)`). */
function level(p: Profile, rule: string): Level {
  const pol = permissionPolicy(p), ctx = { cwd: p.cwd }, sample = ruleToRequest(rule, p.cwd);
  // Claude Code reads the profile's own .claude/settings*.json first: what it denies never runs, and what
  // it allows runs without a prompt, so Angelia's gate never sees it.
  if (p.backend === 'claude-code') {
    const own = profilePermissions(p.cwd), placed = (rules: string[]) => rules.flatMap((r) => placeRule(r, p.cwd));
    const hit = (rules: string[]) => decide({ default: 'refuse', refuse: [], ask: [], approve: placed(rules) }, sample, ctx).level === 'approve';
    if (hit(own.deny)) return 'refuse';
    if (hit(own.allow)) return 'approve';
  }
  let l = decide(pol, sample, ctx).level;
  for (const lv of ['refuse', 'ask'] as const) {
    for (const r of pol[lv]) {
      if (SEVERITY[lv] > SEVERITY[l] && decide({ default: 'refuse', refuse: [], ask: [], approve: [rule] }, ruleToRequest(r, p.cwd), ctx).level === 'approve') l = lv;
    }
  }
  return l;
}

const owner = (id: string, isGroup: boolean, route: Route): boolean => isOwner({ sender: id.slice(id.indexOf(':') + 1), isGroup }, route);
/** May `id` (`platform:sender`) schedule in this chat: an owner, or one of the profile's schedulers. */
const approved = (id: string, isGroup: boolean, route: Route, p: Profile): boolean => owner(id, isGroup, route) || p.schedulers.includes(id);

export function scheduleService(d: ScheduleDeps) {
  const log = d.log ?? ((l: string) => console.error(l));
  const say = (key: string, text: string, id: string) => d.notify(key, text, `task ${id}`).catch((e) => log(`task note failed id=${id} ${(e as Error).message}`));
  const done = (t: Task, result: string) => recordDone(d.stateDir, { id: t.id, profile: t.profile, key: t.key, creator: t.creator, at: d.now().toISOString(), result });
  const drop = (id: string) => saveTasks(d.stateDir, loadTasks(d.stateDir).filter((x) => x.id !== id));
  const unTimer = (id: string) => { try { d.timers.remove(id); } catch (e) { log(`task timer remove failed id=${id} ${(e as Error).message}`); } };
  /** A one-time task more than AT_GRACE_MS past its time never runs. */
  const late = (t: Task): boolean => !!t.at && d.now().getTime() - zonedDate(t.at, t.tz).getTime() > AT_GRACE_MS;
  const missedLine = (t: Task): string => `Task ${t.id} was missed: it was due at ${whenOf(t)} and did not run within ${AT_GRACE_MS / 3600_000} h.`;
  const routeOf = (key: string): Route | undefined => matchRoute(d.cfg(), parseSessionKey(key));

  /** The chat's route and the turn's messages; every sender must be an owner or a scheduler. */
  function senders(key: string): { route: Route; p: Profile; turn: Inbound[] } {
    const route = routeOf(key), turn = d.turnSenders(key);
    const p = route && d.cfg().profiles[route.profile];
    if (!route || !p || !turn?.length) throw new ScheduleError(PUBLIC_SENDER, 403);
    if (!turn.every((i) => approved(`${i.platform}:${i.sender}`, i.isGroup, route, p))) throw new ScheduleError(PUBLIC_SENDER, 403);
    return { route, p, turn };
  }
  const full = (key: string) => {
    if (loadTasks(d.stateDir).filter((x) => x.key === key).length >= MAX_PENDING) throw new ScheduleError(`a chat may have at most ${MAX_PENDING} pending tasks; cancel one first`, 409);
  };
  function install(t: Task): void {
    try { d.timers.install(t); } catch (e) {
      drop(t.id);
      done(t, 'failed: the timer could not be set');
      throw new ScheduleError(`the timer could not be set: ${(e as Error).message}`, 500);
    }
  }
  /** The tools are grants only with an owner's yes, or when the creator was an owner and still is. */
  const grants = (t: Task): string[] => {
    const route = routeOf(t.key);
    return t.approval === 'owner' || (t.approval === 'creator' && route !== undefined && owner(t.creator, t.group, route)) ? t.tools : [];
  };
  /** Why a stored task may no longer run, from today's routes, schedulers, and rules. */
  function stale(t: Task): string | undefined {
    const route = routeOf(t.key), p = d.cfg().profiles[t.profile];
    if (!route || !p || route.profile !== t.profile) return `the chat is no longer routed to profile ${t.profile}`;
    if (!approved(t.creator, t.group, route, p)) return `${t.creator} may no longer schedule tasks here`;
    const refused = t.tools.find((r) => level(p, r) === 'refuse');
    return refused ? `the profile now refuses ${refused}` : undefined;
  }

  return {
    async add(key: string, r: { at?: string; cron?: string; tools: string[]; prompt: string }): Promise<{ id: string; state: Task['state']; when: string }> {
      const { route, p, turn } = senders(key);
      full(key);
      const tz = taskZone(d.cfg(), route.profile);
      let bad: string | undefined;
      try { bad = checkWhen(r, tz, d.now()); } catch (e) { bad = (e as Error).message; }
      if (bad) throw new ScheduleError(bad);
      const ask: string[] = [];
      for (const rule of r.tools) {
        const why = parseRule(rule);
        if (typeof why === 'string') throw new ScheduleError(why);
        const l = level(p, rule);
        if (l === 'refuse') throw new ScheduleError(`the profile refuses ${rule}`);
        if (l === 'ask') ask.push(rule);
      }
      const when = whenOf({ ...r, tz });
      const id = newId();
      // The creator's own messages only (the spec): another approved sender's text is not the creator's ask.
      // Earlier turns of the creator too: a yes in its own turn answers a request the turn before made.
      // A reply's quoted text is what the creator chose to answer. Never another sender's words.
      const mine = (i: Inbound) => i.platform === turn[0].platform && i.sender === turn[0].sender;
      const said = (i: Inbound) => (i.quoted ? `[replying to: ${i.quoted}]\n${i.text}` : i.text);
      const asked = [...(d.recent?.(key) ?? []).filter((i) => mine(i) && !turn.includes(i)), ...turn.filter(mine)].map(said);
      const v = await d.judge({ asked, prompt: r.prompt, when, tools: r.tools }, route.profile);
      if (!v.ok) {
        const why = `the task check refused it: ${v.reason}`;
        await say(key, `Task not set: ${why}`, id);
        throw new ScheduleError(why);
      }
      full(key); // the judge took time: count again
      const t: Task = {
        id, profile: route.profile, key, creator: `${turn[0].platform}:${turn[0].sender}`, group: turn[0].isGroup,
        ...(r.at ? { at: r.at } : { cron: r.cron }), tz, prompt: r.prompt, tools: r.tools,
        state: ask.length ? 'waiting-owner' : 'active', created: d.now().toISOString(),
        // Every message an owner's: a non-owner typed into an owner's turn could have changed the tools.
        approval: turn.every((i) => isOwner(i, route)) ? 'creator' : 'none',
      };
      saveTasks(d.stateDir, [...loadTasks(d.stateDir), t]);
      if (t.state === 'active') install(t);
      else await say(key, `Task ${t.id} needs an owner's yes for: ${ask.join(', ')}. All tools of this task: ${t.tools.join(', ')}. An owner sends /task yes ${t.id} or /task no ${t.id}.`, t.id);
      return { id: t.id, state: t.state, when };
    },

    /** `key` undefined: the owner token, every chat. */
    list(key: string | undefined, past: boolean): Task[] | Done[] {
      if (key !== undefined) senders(key);
      return past ? lastDone(d.stateDir, key) : loadTasks(d.stateDir).filter((x) => key === undefined || x.key === key);
    },

    /** by chat: every sender of the turn is the creator or an owner. by owner: the owner token. */
    cancel(key: string | undefined, id: string, by: 'chat' | 'owner'): void {
      let check: ((t: Task) => boolean) | undefined;
      if (by === 'chat') {
        if (key === undefined) throw new ScheduleError(PUBLIC_SENDER, 403);
        const { route, turn } = senders(key);
        check = (t) => turn.every((i) => isOwner(i, route) || `${i.platform}:${i.sender}` === t.creator);
      }
      const t = loadTasks(d.stateDir).find((x) => x.id === id && (key === undefined || x.key === key));
      if (!t) throw new ScheduleError(`no task ${id}`, 404);
      if (check && !check(t)) throw new ScheduleError('only the creator of the task or an owner may cancel it', 403);
      drop(id);
      unTimer(id);
      done(t, `cancelled by ${by}`);
    },

    /** `/task yes|no <id>` in the chat. The answer is a line for the chat. */
    async ownerAnswer(key: string, sender: Inbound, id: string, yes: boolean): Promise<string> {
      const route = routeOf(key);
      if (!route || !isOwner(sender, route)) return 'only an owner may answer a task';
      const t = loadTasks(d.stateDir).find((x) => x.id === id && x.key === key && x.state === 'waiting-owner');
      if (!t) return `no task ${id} waits for an owner's yes here`;
      if (!yes) { drop(id); done(t, 'refused by owner'); return `Task ${id} refused. It will not run.`; }
      if (t.at && zonedDate(t.at, t.tz).getTime() <= d.now().getTime()) { drop(id); done(t, 'missed: its time passed before an owner\'s yes'); return `Task ${id} not set: its time passed.`; }
      const a: Task = { ...t, state: 'active', approval: 'owner' };
      saveTasks(d.stateDir, loadTasks(d.stateDir).map((x) => (x.id === id ? a : x)));
      install(a);
      return `Task ${id} is set for ${whenOf(t)}.`;
    },

    /** At daemon start: a one-time task past its grace (its timer fired with no daemon, or nobody
     *  answered its owner's question) is removed as missed. `when` says the line once the chat can take it. */
    sweep(when: (key: string, say: () => void) => void = (_k, s) => s()): void {
      for (const t of loadTasks(d.stateDir).filter(late)) {
        drop(t.id); unTimer(t.id); done(t, 'missed');
        when(t.key, () => void say(t.key, missedLine(t), t.id));
      }
    },

    /** A timer fired. Returns a line for the CLI log. */
    async run(id: string): Promise<string> {
      const t = loadTasks(d.stateDir).find((x) => x.id === id);
      if (!t) { unTimer(id); return `no task ${id}; its timer is removed`; }
      if (t.state !== 'active') return `task ${id} waits for an owner's yes; not run`;
      // A one-time calendar on macOS has no year: remove its timer after each fire, whatever the outcome.
      // A cron task leaves a history line only when it fails (or stops, below).
      const end = (result: string) => {
        if (t.at) { drop(id); unTimer(id); }
        if (t.at || result !== 'done') done(t, result);
        return `task ${id} ${result}`;
      };
      // Cancelled while it ran: the cancel already removed and recorded it.
      const gone = () => !loadTasks(d.stateDir).some((x) => x.id === id);
      if (late(t)) {
        await say(t.key, missedLine(t), id);
        return end('missed');
      }
      const why = stale(t);
      if (why) {
        await say(t.key, `Task ${id} stopped: ${why}.`, id);
        drop(id); unTimer(id);
        done(t, `stopped: ${why}`);
        return `task ${id} stopped: ${why}`;
      }
      try {
        // Without grants an `ask` request is refused at fire time, whatever a declared rule covers (a `*`
        // mid-pattern overlap the add check cannot see). Task 6's runTask reads t.tools as the grants.
        const answer = (await d.runTask({ ...t, tools: grants(t) })).trim();
        if (gone()) { log(`task ${id} was cancelled while it ran; its answer is dropped`); return `task ${id} cancelled while it ran`; }
        if (answer && answer !== '[SILENT]') await say(t.key, answer, id);
        return end('done');
      } catch (e) {
        const raw = (e as Error).message;
        log(`task failed id=${id} ${raw}`);
        if (gone()) return `task ${id} cancelled while it ran`;
        await say(t.key, `Task ${id} failed: ${short(raw)}`, id);
        return end(`failed: ${short(raw)}`);
      }
    },
  };
}
