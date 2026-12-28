import type { TestContext } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { loadConfig } from '../src/instance/config/load.js';
import type { Config } from '../src/instance/config/schema.js';
import { writeAccepted } from '../src/instance/accepted.js';
import { applyReload, planReload } from '../src/instance/live-table.js';
import { compileHeld, planProfile } from '../src/capabilities/compile.js';
import { makeLaunchGuard } from '../src/daemon/launch-guard.js';
import { Orchestrator, type OrchestratorOptions, type SendOptions } from '../src/core/orchestrator.js';
import { sessionToken } from '../src/daemon/api/server.js';
import type { Brain } from '../src/brain/index.js';
import type { Inbound } from '../src/core/types.js';
import { tmp } from './tmp.js';

/** A whole instance on disk, the real orchestrator on it, and fake platforms: what /reload does is what the daemon does. */
type T = Record<string, any>;
const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');
export const OWNER = '1', GUEST = '7', OWNER_TOKEN = 'the-owner-token';
/** The owner's own chat (profile home), a group of the owner and a guest (shop), and a DM with a guest (desk). */
export const HOME = 'telegram:1', SHOP = 'telegram:-100', DESK = 'telegram:7';

export function rig(t: TestContext, change: (x: T) => void = () => {}, opts: OrchestratorOptions = {}) {
  const dir = tmp(t, 'angelia-reload-'), table = join(dir, 'routing.yaml'), state = join(dir, 'st'), home = join(dir, 'home');
  for (const d of ['home', 'p-home', 'p-shop', 'p-desk', 'p-new']) mkdirSync(join(dir, d));
  const raw: T = {
    telegram: {}, defaults: { max_out_per_min: 1000, burst_ms: 0 }, onboard: { owners: [OWNER] },
    capabilities: { more: { kind: 'directory', path: join(dir, 'p-new') } },
    profiles: { home: { cwd: join(dir, 'p-home'), shell: true }, shop: { cwd: join(dir, 'p-shop') }, desk: { cwd: join(dir, 'p-desk') } },
    routes: [
      { platform: 'telegram', chat: OWNER, profile: 'home' },
      { platform: 'telegram', chat: '-100', profile: 'shop', owners: [OWNER], allow_from: [GUEST], mention: 'any' },
      { platform: 'telegram', chat: GUEST, profile: 'desk', dm_owner: false, allow_from: [GUEST], owners: [OWNER] },
    ],
  };
  change(raw);
  const edit = (f: (x: T) => void) => { f(raw); writeFileSync(table, stringify(raw)); };
  edit(() => {});
  const cfg = loadConfig(table), logs: string[] = [], sent: { chat: string; text: string; id: string }[] = [];
  writeAccepted(cfg, state);
  for (const p of Object.keys(cfg.profiles)) planProfile(cfg, p, { stateDir: state, home }).apply();
  let n = 0;
  const people: Record<string, string[]> = { '-100': [OWNER, GUEST] };
  const sender = { send: async (chat: string, text: string, _t?: string, _o?: SendOptions) => { const id = `m${++n}`; sent.push({ chat, text, id }); return { id }; }, people: async (chat: string) => people[chat] };
  // As the daemon wires it (daemon.ts): a busy profile waits, and is compiled when its last old session ends.
  const wire = (cfg: Config) => {
    const ro = { table, cfg, instance: state, home };
    return { plan: () => planReload(ro), apply: (f: string, busy?: (p: string) => boolean) => applyReload({ ...ro, busy }, f), compileHeld: (p: string, idle: () => boolean) => compileHeld(cfg, p, { stateDir: state, home }, idle) };
  };
  const reload = wire(cfg);
  const make = (c = cfg, rl = reload) => new Orchestrator(c, { telegram: sender }, {
    stateDir: state, bins: { 'claude-code': FAKE }, log: (l) => logs.push(l), bareAnswerMinMs: 0, bareAfterCloseMs: 0, reloadSettleMs: 5000, heldRetryMs: 200,
    launchGuard: makeLaunchGuard(c, state, (l) => logs.push(l), home), sessionToken: (k, epoch) => sessionToken(OWNER_TOKEN, k, epoch),
    reload: rl, ...opts,
  });
  let o = make();
  t.after(() => o.shutdown());
  /** The daemon stops and starts again on the same folders, with the table read from disk, and tries its held profiles (daemon.ts). */
  const restart = async () => { await o.shutdown(); const c = loadConfig(table); o = make(c, wire(c)); await o.compileAllHeld(); return o; };
  let at = Date.now() - 1000;
  const say = (key: string, text: string, who = key === SHOP ? OWNER : key.split(':')[1]!, extra: Partial<Inbound> = {}) => o.handle({ platform: 'telegram', chat: key.split(':')[1]!, sender: who, text, isGroup: key === SHOP, mentioned: true, media: [], at: at = Math.max(at + 1, Date.now()), ...extra });
  const to = (key: string) => sent.filter((s) => `telegram:${s.chat}` === key).map((s) => s.text);
  const heard = (key: string, re: RegExp, from = 0) => until(() => to(key).slice(from).find((x) => re.test(x)), () => `${re} in ${key}, not in: ${to(key).slice(from).join(" | ")}`);
  const brain = (key: string) => (o as unknown as { brains: Map<string, Brain & { argv?: string[] }> }).brains.get(key);
  /** The id of the request a list was posted under. */
  const listed = async (key: string, from = 0) => /request (\w{8})/.exec(await heard(key, /Routing table request/, from))![1]!;
  /** /reload in the owner's chat and the yes to its list; the line that says it is live. */
  const take = async (f: (x: T) => void) => { const from = to(HOME).length; edit(f); await say(HOME, '/reload'); await say(HOME, `yes ${await listed(HOME, from)}`); return heard(HOME, /is live/, from); };
  return { dir, table, state, home, cfg, o, edit, logs, sent, say, to, heard, brain, listed, people, take, reload, restart };
}

export async function until<V>(f: () => V | undefined | false, what: string | (() => string), ms = 6000): Promise<V> {
  for (const end = Date.now() + ms; ;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${typeof what === 'string' ? what : what()}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
export const pause = (ms = 120) => new Promise((r) => setTimeout(r, ms));
