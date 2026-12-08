import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { BANNED_KEYS, isRecord } from './schema.mjs';

const STATE_VERSION = 1;
const FIVE_MIN_MS = 300_000;
const ONE_HOUR_MS = 3_600_000;
const MAX_CHATS = 500;
const FLUSH_DEBOUNCE_MS = 1_000;

function emptyStats() {
  return Object.create(null);
}

function emptyChatState() {
  return {
    activeTier: null,
    activeModel: null,
    activeEffort: null,
    pinnedTier: null,
    lastTurnAt: null,
    cacheTtlMs: null,
    lastInputTokens: null,
    sessionTurns: 0,
    lastChoice: null,
    sessionStats: emptyStats(),
    cumulativeStats: emptyStats(),
  };
}

function emptyBreaker() {
  return {
    consecutiveFailures: 0,
    cooldownUntil: 0,
    alertedForOutage: false,
    lastError: null,
  };
}

function copyStats(raw) {
  const out = emptyStats();
  if (!isRecord(raw)) return out;
  for (const k of Object.keys(raw)) {
    if (BANNED_KEYS.has(k)) continue;
    const n = raw[k];
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) out[k] = Math.trunc(n);
  }
  return out;
}

function cloneStatsPlain(stats) {
  const out = {};
  for (const k of Object.keys(stats)) out[k] = stats[k];
  return out;
}

function sanitizeChoice(raw) {
  if (!isRecord(raw) || typeof raw.tier !== 'string' || typeof raw.model !== 'string') return null;
  return {
    tier: raw.tier,
    model: raw.model,
    effort: typeof raw.effort === 'string' ? raw.effort : null,
  };
}

function loadChatEntry(raw) {
  const base = emptyChatState();
  if (!isRecord(raw)) return base;
  base.activeTier = typeof raw.activeTier === 'string' ? raw.activeTier : null;
  base.activeModel = typeof raw.activeModel === 'string' ? raw.activeModel : null;
  base.activeEffort = typeof raw.activeEffort === 'string' ? raw.activeEffort : null;
  base.pinnedTier = typeof raw.pinnedTier === 'string' ? raw.pinnedTier : null;
  base.lastTurnAt = typeof raw.lastTurnAt === 'number' && Number.isFinite(raw.lastTurnAt) ? raw.lastTurnAt : null;
  base.cacheTtlMs = typeof raw.cacheTtlMs === 'number' && Number.isFinite(raw.cacheTtlMs) && raw.cacheTtlMs > 0 ? raw.cacheTtlMs : null;
  base.lastInputTokens = typeof raw.lastInputTokens === 'number' && Number.isFinite(raw.lastInputTokens) && raw.lastInputTokens >= 0 ? raw.lastInputTokens : null;
  base.sessionTurns = typeof raw.sessionTurns === 'number' && Number.isFinite(raw.sessionTurns) && raw.sessionTurns >= 0 ? Math.trunc(raw.sessionTurns) : 0;
  base.lastChoice = sanitizeChoice(raw.lastChoice);
  base.sessionStats = copyStats(raw.sessionStats);
  base.cumulativeStats = copyStats(raw.cumulativeStats);
  return base;
}

function lstatSafe(path) {
  try { return lstatSync(path); }
  catch (e) { if (e && e.code === 'ENOENT') return undefined; throw e; }
}

/**
 * Persistent `0600` atomic store for per-chat routing state, pins, counters, and circuit breaker.
 * Refuses symlinked directories/files and degrades to in-memory state with a warning if detected.
 */
export class RouterStateStore {
  constructor(stateDir, log = () => {}) {
    this.stateDir = stateDir;
    this.dirPath = join(stateDir, 'model-router');
    this.filePath = join(this.dirPath, 'state.json');
    this.log = log;
    this.diskDisabled = false;
    this.seq = 0;
    this.flushTimer = undefined;
    this.chats = Object.create(null);
    this.breakers = Object.create(null);
    this.load();
  }

  checkLinks() {
    if (this.diskDisabled) return false;
    try {
      const dirSt = lstatSafe(this.dirPath);
      if (dirSt) {
        if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
          this.log(`model-router state disabled: ${this.dirPath} is a symlink or not a directory`);
          this.diskDisabled = true;
          return false;
        }
      }
      const fileSt = lstatSafe(this.filePath);
      if (fileSt) {
        if (fileSt.isSymbolicLink() || !fileSt.isFile()) {
          this.log(`model-router state disabled: ${this.filePath} is a symlink or not a file`);
          this.diskDisabled = true;
          return false;
        }
      }
      return true;
    } catch (e) {
      this.log(`model-router state check failed: ${e instanceof Error ? e.message : String(e)}`);
      this.diskDisabled = true;
      return false;
    }
  }

  load() {
    if (!this.checkLinks()) return;
    let rawText;
    let fd;
    try {
      fd = openSync(this.filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      rawText = readFileSync(fd, 'utf8');
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ELOOP')) {
        if (e.code === 'ELOOP') {
          this.log(`model-router state disabled: ${this.filePath} is a symlink`);
          this.diskDisabled = true;
        }
        return;
      }
      this.log(`model-router state read failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }

    let parsed;
    try { parsed = JSON.parse(rawText); }
    catch {
      this.log(`model-router state JSON malformed; starting fresh`);
      return;
    }
    if (!isRecord(parsed)) return;
    if (isRecord(parsed.breakers)) {
      for (const rk of Object.keys(parsed.breakers)) {
        if (BANNED_KEYS.has(rk) || !isRecord(parsed.breakers[rk])) continue;
        const rb = parsed.breakers[rk];
        this.breakers[rk] = {
          consecutiveFailures: typeof rb.consecutiveFailures === 'number' && rb.consecutiveFailures >= 0 ? Math.trunc(rb.consecutiveFailures) : 0,
          cooldownUntil: typeof rb.cooldownUntil === 'number' && Number.isFinite(rb.cooldownUntil) ? rb.cooldownUntil : 0,
          alertedForOutage: Boolean(rb.alertedForOutage),
          lastError: typeof rb.lastError === 'string' ? rb.lastError : null,
        };
      }
    } else if (isRecord(parsed.breaker)) {
      this.breakers.default = {
        consecutiveFailures: typeof parsed.breaker.consecutiveFailures === 'number' && parsed.breaker.consecutiveFailures >= 0 ? Math.trunc(parsed.breaker.consecutiveFailures) : 0,
        cooldownUntil: typeof parsed.breaker.cooldownUntil === 'number' && Number.isFinite(parsed.breaker.cooldownUntil) ? parsed.breaker.cooldownUntil : 0,
        alertedForOutage: Boolean(parsed.breaker.alertedForOutage),
        lastError: typeof parsed.breaker.lastError === 'string' ? parsed.breaker.lastError : null,
      };
    }
    if (isRecord(parsed.chats)) {
      for (const key of Object.keys(parsed.chats)) {
        if (BANNED_KEYS.has(key)) continue;
        this.chats[key] = loadChatEntry(parsed.chats[key]);
      }
      this.pruneChats();
    }
  }

  scheduleFlush() {
    if (this.flushTimer || this.diskDisabled) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, FLUSH_DEBOUNCE_MS);
    this.flushTimer.unref?.();
  }

  pruneChats() {
    const keys = Object.keys(this.chats);
    if (keys.length <= MAX_CHATS) return;
    keys.sort((a, b) => (this.chats[a]?.lastTurnAt ?? 0) - (this.chats[b]?.lastTurnAt ?? 0));
    const removeCount = keys.length - MAX_CHATS;
    for (let i = 0; i < removeCount; i++) delete this.chats[keys[i]];
  }

  flush() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.checkLinks()) return;
    let tmp = '';
    let fd;
    try {
      mkdirSync(this.dirPath, { recursive: true, mode: 0o700 });
      if (!this.checkLinks()) return;
      this.pruneChats();
      const serialized = JSON.stringify({ version: STATE_VERSION, breakers: this.breakers, chats: this.chats }, null, 2);
      tmp = join(this.dirPath, `state.json.tmp-${process.pid}-${++this.seq}`);
      try { unlinkSync(tmp); } catch { /* absent */ }
      fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      writeSync(fd, serialized);
      fchmodSync(fd, 0o600);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      if (!this.checkLinks()) {
        try { unlinkSync(tmp); } catch { /* ignore */ }
        return;
      }
      renameSync(tmp, this.filePath);
    } catch (e) {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
      if (tmp) { try { unlinkSync(tmp); } catch { /* ignore */ } }
      this.log(`model-router state write failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  ensureMutableChat(key) {
    if (BANNED_KEYS.has(key)) throw new Error('invalid chat key');
    if (!Object.hasOwn(this.chats, key)) this.chats[key] = emptyChatState();
    return this.chats[key];
  }

  /** Safe read snapshot for one chat key. */
  getChat(key) {
    const c = Object.hasOwn(this.chats, key) ? this.chats[key] : emptyChatState();
    return {
      activeTier: c.activeTier,
      activeModel: c.activeModel,
      activeEffort: c.activeEffort,
      pinnedTier: c.pinnedTier,
      lastTurnAt: c.lastTurnAt,
      cacheTtlMs: c.cacheTtlMs,
      lastInputTokens: c.lastInputTokens,
      sessionTurns: c.sessionTurns,
      lastChoice: c.lastChoice ? { ...c.lastChoice } : null,
      sessionStats: cloneStatsPlain(c.sessionStats),
      cumulativeStats: cloneStatsPlain(c.cumulativeStats),
    };
  }

  recordDecision(key, { tier, model, effort = null, countTurn = true, now = Date.now() }) {
    const c = this.ensureMutableChat(key);
    c.activeTier = tier;
    c.activeModel = model;
    c.activeEffort = effort;
    c.lastTurnAt = now;
    c.lastChoice = { tier, model, effort };
    if (countTurn && !BANNED_KEYS.has(tier)) {
      c.sessionTurns += 1;
      c.sessionStats[tier] = (Object.hasOwn(c.sessionStats, tier) ? c.sessionStats[tier] : 0) + 1;
      c.cumulativeStats[tier] = (Object.hasOwn(c.cumulativeStats, tier) ? c.cumulativeStats[tier] : 0) + 1;
    }
    this.flush();
  }

  touchTurn(key, now = Date.now()) {
    if (BANNED_KEYS.has(key) || !Object.hasOwn(this.chats, key)) return;
    const c = this.chats[key];
    if (!c.activeTier) return;
    c.lastTurnAt = now;
    this.scheduleFlush();
  }

  setPin(key, tier) {
    const c = this.ensureMutableChat(key);
    c.pinnedTier = tier ?? null;
    this.flush();
  }

  resetSession(key) {
    const prev = Object.hasOwn(this.chats, key) ? this.chats[key] : undefined;
    const fresh = emptyChatState();
    if (prev) fresh.cumulativeStats = prev.cumulativeStats;
    if (!BANNED_KEYS.has(key)) this.chats[key] = fresh;
    this.flush();
  }

  /** Observe Claude Code `message.usage`/`result.usage` or agy `acp-usage` rows for cache TTL & prompt size. */
  observeStreamRow(key, backend, row, now = Date.now()) {
    if ((backend !== 'claude-code' && backend !== 'agy') || !isRecord(row) || BANNED_KEYS.has(key)) return;
    if (row.parent_tool_use_id) return;
    if (backend === 'agy') {
      if (row.type !== 'acp-usage') return;
      // Prefer ACP `usage_update.used` (exact current context tokens); fall back to `session/prompt` usage sum.
      const used = Number(row.used ?? 0);
      const total = Number.isFinite(used) && used > 0
        ? used
        : (() => {
            if (!isRecord(row.usage)) return 0;
            const input = Number(row.usage.inputTokens ?? 0);
            const cacheRead = Number(row.usage.cachedReadTokens ?? 0);
            const cacheWrite = Number(row.usage.cachedWriteTokens ?? 0);
            return (Number.isFinite(input) && input > 0 ? input : 0)
              + (Number.isFinite(cacheRead) && cacheRead > 0 ? cacheRead : 0)
              + (Number.isFinite(cacheWrite) && cacheWrite > 0 ? cacheWrite : 0);
          })();
      if (total > 0) {
        const c = this.ensureMutableChat(key);
        c.lastInputTokens = total;
        c.lastTurnAt = now;
        this.scheduleFlush();
      }
      return;
    }

    const usage = isRecord(row.message) && isRecord(row.message.usage)
      ? row.message.usage
      : isRecord(row.usage)
        ? row.usage
        : undefined;
    if (!usage) return;

    const cc = isRecord(usage.cache_creation) ? usage.cache_creation : undefined;
    const eph1h = Number(cc?.ephemeral_1h_input_tokens ?? 0);
    const eph5m = Number(cc?.ephemeral_5m_input_tokens ?? 0);

    const c = this.ensureMutableChat(key);
    let updated = false;
    if (Number.isFinite(eph1h) && eph1h > 0) {
      c.cacheTtlMs = ONE_HOUR_MS;
      updated = true;
    } else if (Number.isFinite(eph5m) && eph5m > 0) {
      c.cacheTtlMs = FIVE_MIN_MS;
      updated = true;
    }

    const input = Number(usage.input_tokens ?? 0);
    const cacheRead = Number(usage.cache_read_input_tokens ?? 0);
    const cacheCreateRaw = Number(usage.cache_creation_input_tokens ?? 0);
    const cacheCreate = Number.isFinite(cacheCreateRaw) && cacheCreateRaw > 0
      ? cacheCreateRaw
      : (Number.isFinite(eph1h) ? eph1h : 0) + (Number.isFinite(eph5m) ? eph5m : 0);
    const total = (Number.isFinite(input) ? input : 0)
      + (Number.isFinite(cacheRead) ? cacheRead : 0)
      + (Number.isFinite(cacheCreate) ? cacheCreate : 0);

    if (total > 0) {
      c.lastInputTokens = total;
      c.lastTurnAt = now;
      updated = true;
    }
    if (updated) this.scheduleFlush();
  }

  ensureBreaker(routerKey = 'default') {
    const key = typeof routerKey === 'string' && routerKey && !BANNED_KEYS.has(routerKey) ? routerKey : 'default';
    if (!Object.hasOwn(this.breakers, key)) this.breakers[key] = emptyBreaker();
    return this.breakers[key];
  }

  getBreaker(routerKey = 'default') {
    const key = typeof routerKey === 'string' && routerKey && !BANNED_KEYS.has(routerKey) ? routerKey : 'default';
    return Object.hasOwn(this.breakers, key) ? { ...this.breakers[key] } : emptyBreaker();
  }

  recordFailure(routerKey, err, cfg, now = Date.now()) {
    let key = routerKey;
    let errObj = err;
    let conf = cfg;
    let ts = now;
    if (typeof key !== 'string') {
      ts = typeof cfg === 'number' ? cfg : Date.now();
      conf = err;
      errObj = routerKey;
      key = 'default';
    }
    const b = this.ensureBreaker(key);
    const threshold = conf?.cooldownFailures ?? 3;
    const cooldownMs = conf?.cooldownMs ?? FIVE_MIN_MS;
    b.consecutiveFailures += 1;
    b.lastError = errObj instanceof Error ? errObj.message : String(errObj);
    let shouldAlert = false;
    if (b.consecutiveFailures >= threshold) {
      b.cooldownUntil = ts + cooldownMs;
      if (!b.alertedForOutage) {
        b.alertedForOutage = true;
        shouldAlert = true;
      }
    }
    this.flush();
    return { shouldAlert, breaker: { ...b } };
  }

  recordSuccess(routerKey = 'default') {
    const key = typeof routerKey === 'string' && routerKey && !BANNED_KEYS.has(routerKey) ? routerKey : 'default';
    if (!Object.hasOwn(this.breakers, key)) return;
    const b = this.breakers[key];
    if (
      b.consecutiveFailures === 0
      && b.cooldownUntil === 0
      && !b.alertedForOutage
      && b.lastError === null
    ) {
      return;
    }
    delete this.breakers[key];
    this.flush();
  }
}
