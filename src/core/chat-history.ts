import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Config, Profile } from '../instance/config/schema.js';
import type { SessionRow } from './types.js';
import { rowBackend } from './types.js';
import { withOverrides, type SessionMap } from './session/map.js';
import { projectsDir } from '../brain/transcripts.js';
import { claudeHistory, claudeTranscriptFor, piHistory, type HistoryItem, type HistoryPage } from '../brain/history.js';
import { grokPage, grokReplay } from '../brain/grok-history.js';
import { agyReplay } from '../brain/agy-history.js';
import { codexCursorFor, codexHistory } from '../brain/codex-history.js';
import { piSessionFile } from '../brain/ask.js';
import type { ResolvedRoute } from '../plugin/types.js';
import type { ChildEnv } from './env.js';

/** How long a replayed grok conversation is served from memory when no turn of its chat ended. */
const GROK_HISTORY_TTL_MS = 10 * 60_000;
/** History readers that start a CLI, at once, in the whole daemon. */
const HISTORY_SLOTS = 2;

/** A history the CLI could not give (it did not answer, or does not know the session); `status` for the API. */
export class HistoryError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}
/** One page of a chat's history as the API sends it. `supported: false` for a CLI Angelia cannot read yet. */
export type ChatHistory = HistoryPage & { session: string | null; supported: boolean };

/** What the history reader needs of the orchestrator. */
export interface HistoryHost {
  cfg: Config;
  map: SessionMap;
  opts: { transcripts?: true | string; cliHome?: string; stateDir?: string };
  routeOf(key: string): ResolvedRoute | undefined;
  profileFor(key: string): Profile | undefined;
  binFor(profile: Profile): string | undefined;
  childEnv(profileName: string): ChildEnv;
  log(line: string): void;
}

/** A chat's conversation as the clients read it, from each CLI's own record (Orchestrator.historyOf). */
export class ChatHistories {
  constructor(private readonly h: HistoryHost) {}

  /** A chat's conversation, from the CLI's own transcript: `session` (the active one when absent), last
   *  `limit` messages. Undefined when the chat never had that session: an id from anywhere else is never
   *  turned into a path. `supported: false` for a CLI whose transcripts Angelia cannot read yet. */
  historyOf(key: string, session?: string, limit?: number, before?: string): ChatHistory | undefined | Promise<ChatHistory | undefined> {
    const p = this.h.profileFor(key);
    if (!p) return undefined;
    const id = session ?? this.h.map.getActive(key)?.id;
    if (!id) return { session: null, supported: true, items: [], more: false };
    const row = this.h.map.list(key, Number.MAX_SAFE_INTEGER).find((r) => r.id === id);
    if (!row) return undefined;
    const backend = rowBackend(row, p.backend);
    // agy replays its conversation over ACP as grok does (agy-history.ts); the same cache serves both.
    if (backend === 'grok' || backend === 'agy') {
      if (!row.started) return { session: id, supported: true, items: [], more: false };
      return this.grokHistory(key, row).then((r) => ({ session: id, supported: true, ...grokPage(r.items, { limit, before, cut: r.cut }) }));
    }
    if (backend === 'codex') {
      if (!row.started) return { session: id, supported: true, items: [], more: false };
      if (before !== undefined && !codexCursorFor(before, id)) return Promise.reject(new HistoryError('that cursor is not one for this session', 400));
      const route = this.h.routeOf(key)!;
      const base = this.h.cfg.profiles[route.profile];
      const profile = this.h.profileFor(key) ?? base;
      const histProfile = profile.backend === 'codex' ? profile : { ...base, backend: 'codex' as const, bin: route.backends?.codex?.bin ?? base.backends?.codex?.bin };
      return this.historySlot(() => codexHistory(withOverrides(histProfile, row), id, { limit, before, bin: this.h.binFor(histProfile), env: this.h.childEnv(route.profile).env }))
        .then((page) => {
          if (!page) throw new HistoryError('Codex did not give this session\'s history');
          return { session: id, supported: true, ...page };
        });
    }
    if (backend === 'pi') {
      const path = piSessionFile(id, this.h.opts.cliHome);
      return { session: id, supported: true, ...(path ? piHistory(path, { limit, before }) : { items: [], more: false }) };
    }
    if (backend !== 'claude-code') return { session: id, supported: false, items: [], more: false };
    const root = typeof this.h.opts.transcripts === 'string' ? this.h.opts.transcripts : projectsDir();
    const path = claudeTranscriptFor(p.cwd, id, root);
    return { session: id, supported: true, ...(path ? claudeHistory(path, { limit, before }) : { items: [], more: false }) };
  }

  /** Replayed grok conversations by session id, kept until a turn of that chat ends (a replay starts
   *  grok and takes seconds), or GROK_HISTORY_TTL_MS. One replay at a time per session; `grokGen` moves
   *  on at every turn end, and a replay that started before it is not kept. */
  private grokCache = new Map<string, { items: HistoryItem[]; cut: boolean; at: number }>();
  private grokLoads = new Map<string, Promise<{ items: HistoryItem[]; cut: boolean }>>();
  private grokGen = new Map<string, number>();

  private grokHistory(key: string, row: SessionRow): Promise<{ items: HistoryItem[]; cut: boolean }> {
    const id = row.id;
    const hit = this.grokCache.get(id);
    // A terminal resume can add to a session the daemon never sees: a cached copy goes stale after a while.
    if (hit && Date.now() - hit.at < GROK_HISTORY_TTL_MS) return Promise.resolve(hit);
    let load = this.grokLoads.get(id);
    if (!load) {
      const route = this.h.routeOf(key)!;
      const base = this.h.cfg.profiles[route.profile];
      const profile = this.h.profileFor(key) ?? base;
      const gen = this.grokGen.get(id) ?? 0;
      const cli = rowBackend(row, profile.backend) === 'agy' ? 'agy' : 'grok';
      const histProfile = cli === profile.backend ? profile : { ...base, backend: cli as Profile['backend'], bin: route.backends?.[cli]?.bin ?? base.backends?.[cli]?.bin };
      const opts = { bin: this.h.binFor(histProfile), env: this.h.childEnv(route.profile).env };
      const replay = cli === 'agy'
        ? () => agyReplay(withOverrides(histProfile, row), id, { ...opts, stateDir: this.h.opts.stateDir ?? join(homedir(), '.angelia'), profileName: route.profile })
        : () => grokReplay(withOverrides(histProfile, row), id, opts);
      const started = this.historySlot(replay)
        .then((r) => {
          if (!r) { this.h.log(`${cli} history: no replay key=${key} session=${id.slice(0, 8)}`); throw new HistoryError(`${cli} did not replay this session`); }
          if ((this.grokGen.get(id) ?? 0) === gen) this.grokCache.set(id, { ...r, at: Date.now() });
          return r;
        })
        .finally(() => { if (this.grokLoads.get(id) === started) this.grokLoads.delete(id); });
      this.grokLoads.set(id, load = started);
    }
    return load;
  }

  /** A turn of this chat ended: every grok session it has may have changed (the turn's own, after a
   *  rename or a /new during the turn, too). */
  dropGrokHistory(key: string): void {
    for (const r of this.h.map.list(key, Number.MAX_SAFE_INTEGER)) {
      if (!this.grokCache.has(r.id) && !this.grokLoads.has(r.id)) continue;
      this.grokGen.set(r.id, (this.grokGen.get(r.id) ?? 0) + 1);
      this.grokCache.delete(r.id);
      this.grokLoads.delete(r.id);
    }
  }

  /** History readers that start a CLI (grok, Codex) run HISTORY_SLOTS at a time in the whole daemon. */
  private historyRunning = 0;
  private historyWaiting: (() => void)[] = [];
  private async historySlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.historyRunning >= HISTORY_SLOTS) await new Promise<void>((r) => this.historyWaiting.push(r));
    this.historyRunning++;
    try { return await fn(); } finally { this.historyRunning--; this.historyWaiting.shift()?.(); }
  }
}
