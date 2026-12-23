import { asker } from './asker.js';
import { PluginRegistry } from '../src/plugin/registry.js';
import type { Orchestrator } from '../src/core/orchestrator.js';
import type { DaemonRuntime, ReplyContext, ReplyHandler, SharedRuntime } from '../src/plugin/types.js';

export const until = async (ok: () => boolean, what = 'condition', ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)); }
};
export const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A registry with one plugin per id, each with a reply handler that keeps its calls and answers what `runs` says (true). */
export function plugins(ids: string[], runs: Record<string, ReplyHandler | null> = {}, timeouts = {}) {
  const log: string[] = [];
  const reg = new PluginRegistry((l) => log.push(l), { timeouts });
  const calls: Record<string, ReplyContext[]> = {}, rt: Record<string, DaemonRuntime> = {};
  for (const id of ids) {
    calls[id] = [];
    reg.initPlugin({ id });
    const h = runs[id];
    if (h !== null) reg.addReplyHandler(id, { ...h, run: (ctx) => { calls[id].push(ctx); return h ? h.run(ctx) : true; } });
    reg.addStartHook(id, (r) => { rt[id] = r; });
  }
  /** Hands each plugin its runtime, wired to `o` as the daemon wires it (daemon.ts; a test there compares the line). */
  const start = (o: Orchestrator) => reg.startAll({ send: (key, text, opts, onSent) => o.notify(key, text, opts?.fromKey, { ...opts, onSent }) } as SharedRuntime);
  return { reg, calls, rt, log, start };
}

/** The asking brain (asker.ts) with the profile a turn reads from a live brain once plugins are loaded. */
export function brainIn(o: Orchestrator, key: string): ReturnType<typeof asker> {
  return Object.assign(asker(o, key), { profile: { backend: 'claude-code' } });
}
