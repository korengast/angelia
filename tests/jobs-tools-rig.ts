import { mkdirSync, mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { readFileSync } from 'node:fs';
import { API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { type OriginItem, type TurnOrigin } from '../src/core/turn-origin.js';
import type { PluginRegistry } from '../src/plugin/registry.js';
import { JOBS_FILE } from '../src/jobs/jobs.js';
import { fakeTimers } from './jobs-rig.js';

// The daemon, its API and one profile that may change its jobs (jobs-tools, own-lines).

export const here = dirname(fileURLToPath(import.meta.url));
export const FAKE = join(here, 'fake-claude.mjs');
export const GROUP = 'telegram:-100', DM = 'telegram:1', OWNER_CHAT = 'telegram:9';

/** Profile a: a group (owner 10, anyone may talk, 20 listed in jobs.ask_from) and a DM; its levels ask. */
export function table(cwd: string, o: { owners?: string[]; permissions?: unknown; askFrom?: string[]; profile?: Record<string, unknown> } = {}) {
  return Config.parse({
    profiles: {
      a: { cwd, permissions: o.permissions ?? 'ask', jobs: { agent_edit: true, turn_runs_per_day: 10, ask_from: o.askFrom ?? ['telegram:20'] }, ...o.profile },
      m: { cwd: join(cwd, '..', 'm') },
    },
    routes: [
      { platform: 'telegram', chat: -100, profile: 'a', owners: o.owners ?? ['10'], allow_from: ['*'] },
      { platform: 'telegram', chat: 1, profile: 'a' },
      { platform: 'telegram', chat: 9, profile: 'm' },
    ],
    telegram: {},
    defaults: { max_out_per_min: 1000, handoff: OWNER_CHAT },
  });
}

/** The turn running in `key`, as the daemon would show it: one message from each of `senders`. */
export const turnOf = (key: string, senders: string[], kind: OriginItem['kind'] = 'member'): TurnOrigin => ({
  running: true, turn: 't', started: '', backend: 'claude-code', pending: false, session_clean: true,
  items: senders.map((sender) => ({ kind, sender, chat: key, at: '' })),
});

export async function rig(t: { after(fn: () => unknown): void }, o: { owners?: string[]; permissions?: unknown; plugins?: PluginRegistry; env?: NodeJS.ProcessEnv; profile?: Record<string, unknown>; commit?: string } = {}) {
  const inst = mkdtempSync(join(tmpdir(), 'angelia-jobtools-'));
  const cwd = join(inst, 'a');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(inst, 'm'), { recursive: true });
  const cfg = table(cwd, o);
  const sent: [string, string][] = [];
  const orch = new Orchestrator(cfg, { telegram: { send: async (chat: string, text: string) => { sent.push([chat, text]); } } },
    { stateDir: inst, bins: { 'claude-code': FAKE }, sendRetryMs: [], sessionToken: (k) => sessionToken(token, k), ...(o.plugins ? { plugins: o.plugins } : {}), ...(o.env ? { env: o.env } : {}) });
  const token = loadOrMintToken(join(inst, 'api.token'));
  let origin: ((key: string) => TurnOrigin) | undefined;
  const openTasks: { n: number | undefined } = { n: 0 };
  const timers = new Map<string, string>();
  const api = new ApiServer(apiDeps(orch, cfg, () => ({}), inst, {
    timers: fakeTimers(timers), table: join(inst, 'routing.yaml'), commit: async () => o.commit ?? 'not committed: a test',
    turnOrigin: (key) => (origin ? origin(key) : orch.turnOrigin(key)),
    openTasks: () => openTasks.n,
  }), token);
  const socket = join(inst, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(async () => { await api.close(); await orch.shutdown(); });
  const call = (path: string, tok: string, body: Record<string, unknown>) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ socketPath: socket, path, method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  /** The agent of `key` changes a job, in a turn `who` typed (none: the daemon's own view, no turn). */
  const agent = (key: string, who: TurnOrigin | undefined, body: Record<string, unknown>) => {
    origin = who ? () => who : undefined;
    return call('/job', sessionToken(token, key), { key, ...body });
  };
  const owner = (body: Record<string, unknown>) => call('/job', token, { profile: 'a', ...body });
  const jobs = () => parse(readFileSync(join(cwd, JOBS_FILE), 'utf8'))?.jobs ?? {};
  return { inst, cwd, cfg, orch, sent, token, timers, call, agent, owner, jobs, openTasks };
}

export const until = async (ok: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); } };

