import { asker } from './asker.js';
import { PluginRegistry } from '../src/plugin/registry.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator, type Sent } from '../src/core/orchestrator.js';
import type { Inbound } from '../src/core/types.js';
import { pluginRuntimeOf } from '../src/daemon/plugin-runtime.js';
import type { DaemonRuntime, ReplyContext, ReplyHandler } from '../src/plugin/types.js';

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
  /** Hands each plugin its runtime, made by the daemon's own builder. */
  const start = (o: Orchestrator) => reg.startAll(pluginRuntimeOf(o, { cfg: (o as any).cfg, log: (l: string) => log.push(l) } as never));
  return { reg, calls, rt, log, start };
}

/** The asking brain (asker.ts) with the profile a turn reads from a live brain once plugins are loaded. */
export function brainIn(o: Orchestrator, key: string): ReturnType<typeof asker> {
  return Object.assign(asker(o, key), { profile: { backend: 'claude-code' } });
}

export const A = 'telegram:-1', B = 'telegram:-2';
/** Two Telegram groups on one profile, with an asking brain in each, and plugins that can send to them. Owner: 7; also let in: 9. */
export async function setup(t: { after(fn: () => unknown): void }, ids = ['one'], runs: Record<string, ReplyHandler | null> = {}, o2: { timeouts?: object; stateDir?: string; defaults?: object; send?: (chat: string, text: string, n: number) => Promise<Sent | void> } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-reply-'));
  const cfg = Config.parse({
    plugins: Object.fromEntries(ids.map((id) => [id, true])),
    profiles: { a: { cwd } },
    routes: [-1, -2].map((chat) => ({ platform: 'telegram', chat, profile: 'a', mention: 'required', owners: ['7'], allow_from: ['7', '9'] })),
    defaults: { max_out_per_min: 1000, burst_ms: 0, ...o2.defaults },
  });
  const p = plugins(ids, runs, o2.timeouts);
  const sent: { chat: string; text: string }[] = [], logs: string[] = [];
  let n = 500;
  const send = async (chat: string, text: string) => { sent.push({ chat, text }); const id = ++n; return o2.send ? o2.send(chat, text, id) : { id: String(id) }; };
  const o = new Orchestrator(cfg, { telegram: { send } }, { stateDir: o2.stateDir ?? mkdtempSync(join(tmpdir(), 'angelia-reply-orch-')), plugins: p.reg, bareAnswerMinMs: 0, sendRetryMs: [], chunkGapMs: [0, 0], log: (l) => logs.push(l) });
  // The daemon's sockets keep its process up; the plugin time limit's timer does not. Without this, Node 22
  // ends a test that waits for that limit alone.
  const up = setInterval(() => {}, 1000);
  t.after(() => { clearInterval(up); return o.shutdown(); });
  await p.start(o);
  const fa = brainIn(o, A), fb = brainIn(o, B);
  const reply = (key: string, text: string, id: string | undefined, extra: Partial<Inbound> = {}): Promise<void> =>
    o.handle({ platform: 'telegram', chat: key.slice(9), sender: '7', text, isGroup: true, mentioned: true, media: [], at: Date.now(), reply: { ...(id ? { id } : {}), ours: true }, ...extra });
  return { ...p, o, cfg, sent, logs, fa, fb, reply, texts: () => sent.map((s) => s.text) };
}
