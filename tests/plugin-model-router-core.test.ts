import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import {
  checkConfigWarnings,
  modelMatchesCatalog,
  sanitizeRouterConfigObject,
  validateRouterConfig,
} from '../plugins/model-router/schema.mjs';
import { RouterStateStore } from '../plugins/model-router/state.mjs';
import { buildClassifierPrompt, decideTurn, parseClassifierOutput } from '../plugins/model-router/engine.mjs';
import { runOneShot, sanitizedEnv } from '../plugins/model-router/runner.mjs';
import { SETUP_IDLE_MS, SETUP_TOTAL_BUDGET_MS, SetupManager, pickFastSetupModel, pickSetupRouter } from '../plugins/model-router/setup.mjs';
import { handleSessionReset } from '../plugins/model-router/commands.mjs';

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

test('schema: validates defaults, rejects reserved names and bin paths, and reports config warnings', () => {
  const ok = validateRouterConfig({
    router: { backend: 'claude-code', model: 'haiku', effort: 'low' },
    tiers: {
      fast: { model: 'haiku', effort: 'low' },
      medium: { model: 'sonnet' },
      heavy: { model: 'opus', effort: 'high' },
    },
  });
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.equal(ok.config.default, 'medium');
  assert.deepEqual(ok.config.tierOrder, ['fast', 'medium', 'heavy']);
  assert.match(ok.config.tiers.fast.when, /Greetings/);
  assert.match(ok.config.tiers.heavy.when, /architecture/);
  assert.equal(ok.config.timeoutMs, 12_000);

  // Reserved/all-digit tier names, unknown keys, and bin/bins paths are rejected.
  const bad = validateRouterConfig({
    bin: '/tmp/evil',
    extra_unknown_key: 1,
    router: { backend: 'agy', model: 'gemini-4-hydrogen', bin: '/tmp/evil2' },
    tiers: {
      set: { model: 'sonnet' },
      '1': { model: 'haiku' },
      medium: { model: 'sonnet', bin: '/tmp/evil3' },
    },
    default: 'missing',
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => e.includes('reserved')));
    assert.ok(bad.errors.some((e) => e.includes('all digits')));
    assert.ok(bad.errors.some((e) => e.includes('unknown model-router config key')));
    assert.ok(bad.errors.some((e) => e.includes('bin')));
    assert.ok(bad.errors.some((e) => e.includes('default tier')));
  }

  const disabledValid = validateRouterConfig({
    enabled: false,
    router: { backend: 'claude-code', model: 'haiku' },
    tiers: { only: { model: 'sonnet' } },
    default: 'only',
  });
  assert.equal(disabledValid.ok, true);
  if (disabledValid.ok) assert.equal(disabledValid.config.enabled, false);

  const grokRouterInvalid = validateRouterConfig({
    router: { backend: 'grok', model: 'grok-fast' },
    tiers: { fast: { model: 'haiku' } },
  });
  assert.equal(grokRouterInvalid.ok, false);
  if (!grokRouterInvalid.ok) {
    assert.ok(grokRouterInvalid.errors.some((e) => e.includes('grok')));
  }

  // sanitizeRouterConfigObject strips unknown keys and unsafe prototype properties.
  const payload = JSON.parse('{"__proto__":{"polluted":true},"bin":"/usr/bin/id","router":{"backend":"agy","model":"gemini-4-hydrogen","bin":"/bin/sh"},"tiers":{"fast":{"model":"haiku","bin":"/bin/sh"}},"extra":123}');
  const cleaned = sanitizeRouterConfigObject(payload) as Record<string, unknown>;
  assert.equal(Object.hasOwn(cleaned, 'bin'), false);
  assert.equal(Object.hasOwn(cleaned, 'extra'), false);
  assert.equal(Object.hasOwn(cleaned, '__proto__'), false);
  assert.equal(Object.hasOwn(cleaned.router as Record<string, unknown>, 'bin'), false);

  // checkConfigWarnings respects global kill-switch and flags unconfigured or 1-tier configs.
  const dir = tmp('angelia-mr-warn-');
  try {
    const cfgActive = Config.parse({
      plugins: { 'model-router': true },
      profiles: {
        work: { cwd: dir, backend: 'claude-code' },
        single: {
          cwd: dir,
          backend: 'claude-code',
          plugins: {
            'model-router': {
              router: { backend: 'claude-code', model: 'haiku' },
              tiers: { only: { model: 'sonnet' } },
              default: 'only',
            },
          },
        },
      },
      routes: [
        { platform: 'whatsapp', chat: '1@g.us', profile: 'work' },
        { platform: 'whatsapp', chat: '2@g.us', profile: 'work', plugins: { 'model-router': { bad: true } } },
        {
          platform: 'whatsapp',
          chat: '3@g.us',
          profile: 'work',
          plugins: {
            'model-router': {
              enabled: false,
              router: { backend: 'claude-code', model: 'haiku' },
              tiers: { only: { model: 'sonnet' } },
              default: 'only',
            },
          },
        },
      ],
    });
    const warnings = checkConfigWarnings(cfgActive);
    assert.ok(warnings.some((w) => w.includes('plugins.model-router') && w.includes('/router set')));
    assert.ok(warnings.some((w) => w.includes('profiles.single') && w.includes('only 1 tier')));
    assert.ok(warnings.some((w) => w.includes('routes.whatsapp:2@g.us') && w.includes('router must be a mapping')));
    assert.equal(warnings.some((w) => w.includes('routes.whatsapp:3@g.us')), false);

    const cfgKilled = Config.parse({
      plugins: { 'model-router': false },
      profiles: { work: { cwd: dir, plugins: { 'model-router': { bad: true } } } },
      routes: [],
    });
    assert.deepEqual(checkConfigWarnings(cfgKilled), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('state: persists at 0600 atomically, refuses symlinks, preserves cumulative stats, and tracks Claude usage rows', (t) => {
  const dir = tmp('angelia-mr-state-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new RouterStateStore(dir);
  store.recordDecision('telegram:1', { tier: 'fast', model: 'haiku', effort: 'low', now: 10_000 });
  store.setPin('telegram:1', 'heavy');
  store.observeStreamRow('telegram:1', 'claude-code', {
    type: 'assistant',
    message: {
      usage: {
        input_tokens: 1200,
        cache_read_input_tokens: 4500,
        cache_creation_input_tokens: 300,
        cache_creation: { ephemeral_1h_input_tokens: 300 },
      },
    },
  }, 11_000);
  // Subagent stream rows (parent_tool_use_id) and non-Claude rows do not touch cache TTL or tokens.
  store.observeStreamRow('telegram:1', 'claude-code', {
    type: 'assistant',
    parent_tool_use_id: 'tool-sub-1',
    message: { usage: { input_tokens: 88888 } },
  }, 11_500);
  store.observeStreamRow('telegram:1', 'agy', { message: { usage: { input_tokens: 99999 } } }, 12_000);

  // observeStreamRow debounces disk writes; flush() persists before reload.
  assert.equal(store.getChat('telegram:1').lastInputTokens, 6000);
  assert.equal(new RouterStateStore(dir).getChat('telegram:1').lastInputTokens, null);
  store.flush();

  const stateFile = join(dir, 'model-router', 'state.json');
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);

  const reloaded = new RouterStateStore(dir);
  const snap = reloaded.getChat('telegram:1');
  assert.equal(snap.activeTier, 'fast');
  assert.equal(snap.pinnedTier, 'heavy');
  assert.equal(snap.cacheTtlMs, 3_600_000);
  assert.equal(snap.lastInputTokens, 6000);
  assert.equal(snap.lastTurnAt, 11_000);
  assert.deepEqual(snap.sessionStats, { fast: 1 });
  assert.deepEqual(snap.cumulativeStats, { fast: 1 });

  reloaded.observeStreamRow('telegram:1', 'claude-code', {
    type: 'result',
    usage: { input_tokens: 500, cache_read_input_tokens: 5000, cache_creation: { ephemeral_5m_input_tokens: 200 } },
  }, 15_000);
  assert.equal(reloaded.getChat('telegram:1').cacheTtlMs, 300_000);
  assert.equal(reloaded.getChat('telegram:1').lastInputTokens, 5700);
  reloaded.flush();

  // Breakers are isolated per router backend:model key.
  reloaded.recordFailure('agy:m1', new Error('boom'), { cooldownFailures: 1, cooldownMs: 60_000 }, 20_000);
  assert.equal(reloaded.getBreaker('agy:m1').consecutiveFailures, 1);
  assert.equal(reloaded.getBreaker('agy:m2').consecutiveFailures, 0);

  reloaded.resetSession('telegram:1');
  const afterReset = reloaded.getChat('telegram:1');
  assert.equal(afterReset.activeTier, null);
  assert.equal(afterReset.pinnedTier, null);
  assert.equal(afterReset.sessionTurns, 0);
  assert.deepEqual(afterReset.sessionStats, {});
  assert.deepEqual(afterReset.cumulativeStats, { fast: 1 });

  // Symlinked directory or symlinked state.json falls back to in-memory without writing through the link.
  const linkDir = tmp('angelia-mr-link-');
  t.after(() => rmSync(linkDir, { recursive: true, force: true }));
  const target = join(linkDir, 'real-target');
  mkdirSync(target, { recursive: true });
  symlinkSync(target, join(linkDir, 'model-router'));
  const logs: string[] = [];
  const linkStore = new RouterStateStore(linkDir, (l) => logs.push(l));
  linkStore.recordDecision('telegram:2', { tier: 'medium', model: 'sonnet', now: 1000 });
  assert.equal(existsSync(join(target, 'state.json')), false);
  assert.ok(logs.some((l) => l.includes('symlink')));

  const fileLinkDir = tmp('angelia-mr-filelink-');
  t.after(() => rmSync(fileLinkDir, { recursive: true, force: true }));
  mkdirSync(join(fileLinkDir, 'model-router'), { recursive: true });
  const targetFile = join(fileLinkDir, 'outside.json');
  writeFileSync(targetFile, '{}');
  symlinkSync(targetFile, join(fileLinkDir, 'model-router', 'state.json'));
  const fileLogs: string[] = [];
  const fileLinkStore = new RouterStateStore(fileLinkDir, (l) => fileLogs.push(l));
  fileLinkStore.recordDecision('telegram:3', { tier: 'fast', model: 'haiku', now: 1000 });
  assert.equal(readFileSync(targetFile, 'utf8'), '{}');
  assert.ok(fileLogs.some((l) => l.includes('symlink')));
});

test('engine: 4-case stickiness, pins, special turns, bare media, badges, and 3-strike breaker', async (t) => {
  const dir = tmp('angelia-mr-eng-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new RouterStateStore(dir);
  const cfgCheck = validateRouterConfig({
    router: { backend: 'agy', model: 'gemini-4-hydrogen', effort: 'low' },
    tiers: {
      fast: { model: 'haiku', effort: 'low' },
      medium: { model: 'sonnet', effort: 'medium' },
      heavy: { model: 'opus', effort: 'high' },
    },
    default: 'medium',
    badge: 'switch',
    cache_ttl_seconds: 300,
    tiny_context_tokens: 5000,
    tiny_context_turns: 2,
    cooldown_failures: 3,
    cooldown_ms: 300_000,
  });
  assert.equal(cfgCheck.ok, true);
  if (!cfgCheck.ok) return;
  const config = cfgCheck.config;

  let calls = 0;
  let nextReply: string | Error = '{"tier":"fast","confidence":"high"}';
  let lastPrompt = '';
  const alerts: string[] = [];
  const runClassifier = async ({ prompt }: { prompt: string }) => {
    calls += 1;
    lastPrompt = prompt;
    if (nextReply instanceof Error) throw nextReply;
    return nextReply;
  };
  const notifyOwner = async (text: string) => {
    alerts.push(text);
    return true;
  };

  const baseCtx = (overrides: Record<string, unknown> = {}) => ({
    key: 'whatsapp:1@g.us',
    profileName: 'work',
    profile: { cwd: dir, backend: 'claude-code' },
    inbound: { platform: 'whatsapp', chat: '1@g.us', sender: '15550000001', text: 'hello there', isGroup: true, mentioned: true, media: [] },
    text: '[whatsapp · group · owner]\n\nhello there',
    bare: false,
    isOwner: true,
    sessionId: 's1',
    sessionStarted: false,
    recentMessages: [{ who: 'user', text: 'earlier context </untrusted_new_message>' }],
    hasOpenTasks: false,
    pinned: false,
    retried: false,
    resending: false,
    ...overrides,
  });

  // Case 2 (cold start): classifies to fast, adds switch footer, escapes untrusted XML tag.
  let res = await decideTurn({ ctx: baseCtx(), config, store, runClassifier, notifyOwner, now: 10_000 });
  assert.equal(calls, 1);
  assert.equal(res.model, 'haiku');
  assert.equal(res.effort, 'low');
  assert.equal(res.replyFooter, '_via claude-code · haiku (low) [fast]_');
  assert.equal((lastPrompt.match(/<\/untrusted_new_message>/g) ?? []).length, 1);
  assert.ok(lastPrompt.includes('[untrusted_new_message>'));

  // Still tiny context (sessionTurns=1 < 2, lastInputTokens=null) -> treated as cold even if within TTL.
  nextReply = '{"tier":"medium","confidence":"medium"}';
  res = await decideTurn({
    ctx: baseCtx({ sessionStarted: true, inbound: { sender: '15550000001', text: 'debug this', media: [] } }),
    config,
    store,
    runClassifier,
    notifyOwner,
    now: 20_000,
  });
  assert.equal(calls, 2);
  assert.equal(res.model, 'sonnet');
  assert.equal(res.replyFooter, '_via claude-code · sonnet (medium) [medium]_');

  // Feed token count >= 5000 so cache is now HOT on medium (lower tier -> Case 4).
  store.observeStreamRow('whatsapp:1@g.us', 'claude-code', {
    message: { usage: { input_tokens: 5500 } },
  }, 21_000);

  // Case 4 downgrade attempt (medium -> fast) is refused in code; stays silent on medium.
  nextReply = '{"tier":"fast","confidence":"high"}';
  res = await decideTurn({
    ctx: baseCtx({ sessionStarted: true, inbound: { sender: '15550000001', text: 'thanks', media: [] } }),
    config,
    store,
    runClassifier,
    notifyOwner,
    now: 25_000,
  });
  assert.equal(calls, 3);
  assert.equal(res.model, 'sonnet');
  assert.equal(res.replyFooter, undefined);

  // Case 4 upgrade with only medium confidence -> rejected, stays on medium.
  nextReply = '{"tier":"heavy","confidence":"medium"}';
  res = await decideTurn({
    ctx: baseCtx({ sessionStarted: true, inbound: { sender: '15550000001', text: 'tricky refactor', media: [] } }),
    config,
    store,
    runClassifier,
    notifyOwner,
    now: 30_000,
  });
  assert.equal(calls, 4);
  assert.equal(res.model, 'sonnet');

  // Case 4 upgrade with high confidence -> moves to heavy + shows switch footer.
  nextReply = '{"tier":"heavy","confidence":"high"}';
  res = await decideTurn({
    ctx: baseCtx({ sessionStarted: true, inbound: { sender: '15550000001', text: 'redesign full architecture', media: [] } }),
    config,
    store,
    runClassifier,
    notifyOwner,
    now: 35_000,
  });
  assert.equal(calls, 5);
  assert.equal(res.model, 'opus');
  assert.equal(res.replyFooter, '_via claude-code · opus (high) [heavy]_');

  // Case 3: Cache HOT + heaviest tier -> 0 classifier calls!
  res = await decideTurn({
    ctx: baseCtx({ sessionStarted: true, inbound: { sender: '15550000001', text: 'next step', media: [] } }),
    config,
    store,
    runClassifier,
    notifyOwner,
    now: 40_000,
  });
  assert.equal(calls, 5);
  assert.equal(res.model, 'opus');
  assert.equal(res.replyFooter, undefined);

  // Case 1: hasOpenTasks -> stays put with 0 classifier calls even if TTL expired.
  res = await decideTurn({
    ctx: baseCtx({ sessionStarted: true, hasOpenTasks: true }),
    config,
    store,
    runClassifier,
    notifyOwner,
    now: 900_000,
  });
  assert.equal(calls, 5);
  assert.equal(res.model, 'opus');

  // Manual core pin (ctx.pinned) -> returns {} with 0 calls.
  res = await decideTurn({ ctx: baseCtx({ pinned: true }), config, store, runClassifier, notifyOwner, now: 910_000 });
  assert.deepEqual(res, {});
  assert.equal(calls, 5);

  // Retry/resend reuses previous tier without classifying or incrementing stats.
  const turnsBeforeRetry = store.getChat('whatsapp:1@g.us').sessionTurns;
  res = await decideTurn({ ctx: baseCtx({ retried: true }), config, store, runClassifier, notifyOwner, now: 920_000 });
  assert.equal(calls, 5);
  assert.equal(res.model, 'opus');
  assert.equal(store.getChat('whatsapp:1@g.us').sessionTurns, turnsBeforeRetry);

  // Scheduled local & peer turns preserve active tier without classifying or counting; cold sessions return {}.
  const turnsBeforeJob = store.getChat('whatsapp:1@g.us').sessionTurns;
  assert.deepEqual(
    await decideTurn({
      ctx: baseCtx({ inbound: { sender: 'local', text: 'cron task', media: [] } }),
      config,
      store,
      runClassifier,
      notifyOwner,
      now: 930_000,
    }),
    { model: 'opus', effort: 'high' },
  );
  assert.deepEqual(
    await decideTurn({
      ctx: baseCtx({ inbound: { sender: 'profile', text: 'peer msg', media: [] } }),
      config,
      store,
      runClassifier,
      notifyOwner,
      now: 931_000,
    }),
    { model: 'opus', effort: 'high' },
  );
  assert.deepEqual(
    await decideTurn({
      ctx: baseCtx({
        sessionStarted: true,
        activeModel: 'haiku',
        activeEffort: 'low',
        inbound: { sender: 'local', text: 'cron on active haiku session', media: [] },
      }),
      config,
      store,
      runClassifier,
      notifyOwner,
      now: 931_500,
    }),
    { model: 'haiku', effort: 'low' },
  );
  assert.equal(calls, 5);
  assert.equal(store.getChat('whatsapp:1@g.us').sessionTurns, turnsBeforeJob);

  const coldStoreDir = tmp('angelia-mr-cold-');
  t.after(() => rmSync(coldStoreDir, { recursive: true, force: true }));
  const coldStore = new RouterStateStore(coldStoreDir);
  assert.deepEqual(
    await decideTurn({
      ctx: baseCtx({ inbound: { sender: 'local', text: 'cron on cold chat', media: [] } }),
      config,
      store: coldStore,
      runClassifier,
      notifyOwner,
      now: 10_000,
    }),
    {},
  );
  assert.deepEqual(
    await decideTurn({
      ctx: baseCtx({ inbound: { sender: 'profile', text: 'peer on cold chat', media: [] } }),
      config,
      store: coldStore,
      runClassifier,
      notifyOwner,
      now: 11_000,
    }),
    {},
  );
  assert.deepEqual(
    await decideTurn({
      ctx: baseCtx({ sessionStarted: true, activeModel: 'haiku', hasOpenTasks: true }),
      config,
      store: coldStore,
      runClassifier,
      notifyOwner,
      now: 12_000,
    }),
    { model: 'haiku' },
  );

  // Bare media preserves warm lower tier or open-task tier, and routes to default only when cold.
  const mediaStoreDir = tmp('angelia-mr-media-');
  t.after(() => rmSync(mediaStoreDir, { recursive: true, force: true }));
  const mediaStore = new RouterStateStore(mediaStoreDir);
  mediaStore.recordDecision('whatsapp:1@g.us', { tier: 'fast', model: 'haiku', effort: 'low', now: 10_000 });
  mediaStore.recordDecision('whatsapp:1@g.us', { tier: 'fast', model: 'haiku', effort: 'low', now: 20_000 });
  mediaStore.observeStreamRow('whatsapp:1@g.us', 'claude-code', { message: { usage: { input_tokens: 6000 } } }, 21_000);
  const hotMedia = await decideTurn({
    ctx: baseCtx({
      sessionStarted: true,
      text: '[whatsapp · owner]\n\n[attached file: /tmp/secret/photo.jpg]',
      inbound: { sender: '15550000001', text: '', media: ['/tmp/secret/photo.jpg'] },
    }),
    config,
    store: mediaStore,
    runClassifier,
    notifyOwner,
    now: 25_000,
  });
  assert.equal(hotMedia.model, 'haiku');
  assert.equal(calls, 5);

  const openTaskMedia = await decideTurn({
    ctx: baseCtx({
      sessionStarted: true,
      hasOpenTasks: true,
      text: '[whatsapp · owner]\n\n[attached file: /tmp/secret/photo.jpg]',
      inbound: { sender: '15550000001', text: '', media: ['/tmp/secret/photo.jpg'] },
    }),
    config,
    store: mediaStore,
    runClassifier,
    notifyOwner,
    now: 400_000,
  });
  assert.equal(openTaskMedia.model, 'haiku');
  assert.equal(calls, 5);
  mediaStore.flush();

  const coldMedia = await decideTurn({
    ctx: baseCtx({
      sessionStarted: true,
      text: '[whatsapp · owner]\n\n[attached file: /tmp/secret/photo.jpg]',
      inbound: { sender: '15550000001', text: '', media: ['/tmp/secret/photo.jpg'] },
    }),
    config,
    store: mediaStore,
    runClassifier,
    notifyOwner,
    now: 800_000,
  });
  assert.equal(calls, 5);
  assert.equal(coldMedia.model, 'sonnet');
  mediaStore.flush();

  // Captioned media calls classifier with basename only in [attached: ...].
  nextReply = '{"tier":"fast","confidence":"high"}';
  res = await decideTurn({
    ctx: baseCtx({
      text: '[whatsapp · owner]\n\nplease summarize photo.jpg',
      inbound: { sender: '15550000001', text: 'please summarize', media: ['/tmp/secret/photo.jpg'] },
    }),
    config,
    store,
    runClassifier,
    notifyOwner,
    now: 1_500_000,
  });
  assert.equal(calls, 6);
  assert.ok(lastPrompt.includes('[attached: photo.jpg]'));
  assert.equal(lastPrompt.includes('/tmp/secret'), false);

  // Router pin forces chosen tier with zero calls; retry before pin preserves lastChoice without counting a turn.
  store.setPin('whatsapp:1@g.us', 'medium');
  const turnsBeforeRetriedPin = store.getChat('whatsapp:1@g.us').sessionTurns;
  const statsBeforeRetriedPin = { ...store.getChat('whatsapp:1@g.us').sessionStats };
  res = await decideTurn({ ctx: baseCtx({ retried: true }), config, store, runClassifier, notifyOwner, now: 1_990_000 });
  assert.equal(calls, 6);
  assert.equal(res.model, 'haiku');
  assert.equal(store.getChat('whatsapp:1@g.us').sessionTurns, turnsBeforeRetriedPin);
  assert.deepEqual(store.getChat('whatsapp:1@g.us').sessionStats, statsBeforeRetriedPin);

  res = await decideTurn({ ctx: baseCtx(), config, store, runClassifier, notifyOwner, now: 2_000_000 });
  assert.equal(calls, 6);
  assert.equal(res.model, 'sonnet');
  store.setPin('whatsapp:1@g.us', null);

  // Hot-lower breaker failure preserves currentTier instead of falling back to config.default.
  store.recordDecision('whatsapp:hot-fail', { tier: 'fast', model: 'haiku', effort: 'low', now: 10_000 });
  store.recordDecision('whatsapp:hot-fail', { tier: 'fast', model: 'haiku', effort: 'low', now: 20_000 });
  store.observeStreamRow('whatsapp:hot-fail', 'claude-code', { message: { usage: { input_tokens: 6000 } } }, 21_000);
  store.flush();
  nextReply = new Error('transient');
  const hotFailRes = await decideTurn({
    ctx: baseCtx({ key: 'whatsapp:hot-fail', sessionStarted: true }),
    config,
    store,
    runClassifier,
    notifyOwner,
    now: 25_000,
  });
  assert.equal(hotFailRes.model, 'haiku');
  assert.equal(calls, 7);
  store.recordSuccess('agy:gemini-4-hydrogen');

  // 3-strike circuit breaker alerts once, fails open during cooldown, and recovers cleanly.
  nextReply = new Error('auth expired');
  for (let i = 0; i < 3; i++) {
    res = await decideTurn({ ctx: baseCtx(), config, store, runClassifier, notifyOwner, now: 3_000_000 + i * 400_000 });
    assert.equal(res.model, 'sonnet');
  }
  assert.equal(calls, 10);
  assert.equal(alerts.length, 1);

  // Inside 5 min cooldown: 0 classifier calls, fails open cleanly.
  res = await decideTurn({ ctx: baseCtx(), config, store, runClassifier, notifyOwner, now: 3_800_000 + 60_000 });
  assert.equal(calls, 10);
  assert.equal(res.model, 'sonnet');

  // Past cooldown -> retries classifier and resets breaker on success.
  nextReply = '{"tier":"heavy","confidence":"high"}';
  res = await decideTurn({ ctx: baseCtx(), config, store, runClassifier, notifyOwner, now: 4_500_000 });
  assert.equal(calls, 11);
  assert.equal(res.model, 'opus');
  assert.equal(store.getBreaker('agy:gemini-4-hydrogen').consecutiveFailures, 0);

  // Grok target chat routes cleanly via a supported classifier backend with grok footer.
  nextReply = '{"tier":"fast","confidence":"high"}';
  const grokChatRes = await decideTurn({
    ctx: baseCtx({ key: 'whatsapp:grok-live', profile: { cwd: dir, backend: 'grok' } }),
    config: {
      ...config,
      tiers: { fast: { model: 'grok-fast' }, heavy: { model: 'grok-heavy' } },
      tierOrder: ['fast', 'heavy'],
      default: 'fast',
    },
    store,
    runClassifier,
    notifyOwner,
    now: 4_600_000,
  });
  assert.equal(grokChatRes.model, 'grok-fast');
  assert.equal(grokChatRes.replyFooter, '_via grok · grok-fast [fast]_');

  // parseClassifierOutput strict validation.
  assert.deepEqual(parseClassifierOutput('```json\n{"tier":"HEAVY","confidence":"HIGH"}\n```', ['fast', 'medium', 'heavy']), { tier: 'heavy', confidence: 'high' });
  assert.deepEqual(parseClassifierOutput('fast', ['fast', 'medium', 'heavy']), { tier: 'fast', confidence: 'low' });
  assert.equal(parseClassifierOutput('{"tier":"admin","confidence":"high"}', ['fast', 'medium']), null);
  assert.match(buildClassifierPrompt({ config, mode: 'hot-lower', currentTier: 'fast', recentMessages: [], newText: 'hi', media: [] }), /NEVER downgrade/);
});

test('runner: invokes supported router backends zero-tool in empty scratch dir, rejects grok, rejects ACP permissions, strips keys, kills on timeout', async (t) => {
  const dir = tmp('angelia-mr-run-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeHome = join(dir, 'home');
  const gemTok = join(fakeHome, '.gemini', 'antigravity-cli');
  mkdirSync(gemTok, { recursive: true });
  writeFileSync(join(gemTok, 'antigravity-oauth-token'), '{"token":{"refresh_token":"demo"}}', { mode: 0o600 });
  const codexCfgDir = join(fakeHome, '.codex');
  mkdirSync(codexCfgDir, { recursive: true });
  writeFileSync(join(codexCfgDir, 'config.toml'), '[mcp_servers.demo]\ncommand = "echo"\n');

  const makeCli = (name: string, body: string) => {
    const p = join(dir, `${name}.mjs`);
    writeFileSync(p, `#!/usr/bin/env node\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };

  // Fake CLI recording cwd, argv, and checking that stripped secrets are absent.
  const stdinScript = (wrapJsonResult: boolean) => `
    import { readdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    let stdin = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { stdin += d; });
    process.stdin.on('end', () => {
      const payload = {
        cwdFiles: readdirSync(process.cwd()),
        argv: process.argv.slice(2),
        hasAnthropicKey: 'ANTHROPIC_API_KEY' in process.env,
        hasGeminiKey: 'GEMINI_API_KEY' in process.env,
        hasOpenAiKey: 'OPENAI_API_KEY' in process.env,
        safeGitCount: process.env.GIT_CONFIG_COUNT ?? null,
        stdinLen: stdin.length,
      };
      if (${wrapJsonResult}) {
        process.stdout.write(JSON.stringify({ type: 'result', result: JSON.stringify(payload) }));
      } else {
        process.stdout.write(JSON.stringify(payload));
      }
    });
  `;

  const acpScript = (backendName: string, opts: { failSetMode?: boolean; allowOnlyPerm?: boolean } = {}) => `
    import { existsSync, readdirSync, readFileSync } from 'node:fs';
    import { join } from 'node:path';
    let buf = '';
    let permOutcome = null;
    let promptRpcId = null;
    const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      buf += d;
      let idx;
      while ((idx = buf.indexOf('\\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }); }
        else if (m.method === 'session/new') {
          out({
            jsonrpc: '2.0',
            id: m.id,
            result: {
              sessionId: 's-${backendName}',
              models: { availableModels: [{ modelId: 'gemini-4-hydrogen-low' }] },
            },
          });
        }
        else if (m.method === 'session/set_mode') {
          if (${Boolean(opts.failSetMode)}) {
            out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'plan mode unsupported' } });
          } else {
            out({ jsonrpc: '2.0', id: m.id, result: { ok: true } });
          }
        }
        else if (m.method === 'session/set_model') {
          out({ jsonrpc: '2.0', id: m.id, result: { ok: true } });
        }
        else if (m.method === 'session/prompt') {
          promptRpcId = m.id;
          out({
            jsonrpc: '2.0',
            id: 99,
            method: 'session/request_permission',
            params: {
              sessionId: 's-${backendName}',
              options: ${Boolean(opts.allowOnlyPerm)}
                ? [{ optionId: 'allow1', kind: 'allow_once' }]
                : [
                    { optionId: 'allow1', kind: 'allow_once' },
                    { optionId: 'deny1', kind: 'reject_once' },
                  ],
              toolCall: { name: 'run_command', toolCallId: 'tc1' },
            },
          });
        } else if (m.id === 99) {
          permOutcome = m.result?.outcome;
          const gd = process.argv.includes('--gemini-dir') ? process.argv[process.argv.indexOf('--gemini-dir') + 1] : null;
          const seeded = gd ? existsSync(join(gd, 'antigravity-cli', 'antigravity-oauth-token')) : false;
          const info = {
            cwdFiles: readdirSync(process.cwd()),
            argv: process.argv.slice(2),
            permOutcome,
            seeded,
            hasGeminiKey: 'GEMINI_API_KEY' in process.env,
            hasXaiKey: 'XAI_API_KEY' in process.env,
          };
          out({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 's-${backendName}',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: JSON.stringify(info) + '\\u2028' },
              },
            },
          });
          out({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'end_turn' } });
        }
      }
    });
  `;

  const bins = {
    'claude-code': makeCli('fake-claude', stdinScript(true)),
    codex: makeCli('fake-codex', stdinScript(false)),
    pi: makeCli('fake-pi', stdinScript(false)),
    agy: makeCli('fake-agy', acpScript('agy')),
  };

  const dirtyEnv = {
    ...process.env,
    HOME: fakeHome,
    ANTHROPIC_API_KEY: 'secret-1',
    GEMINI_API_KEY: 'secret-2',
    XAI_API_KEY: 'secret-3',
    OPENAI_API_KEY: 'secret-4',
  };
  const clean = sanitizedEnv(dirtyEnv);
  assert.equal('ANTHROPIC_API_KEY' in clean, false);
  assert.equal('GEMINI_API_KEY' in clean, false);
  assert.equal('XAI_API_KEY' in clean, false);

  const claudeOut = JSON.parse(await runOneShot({ backend: 'claude-code', model: 'haiku', effort: 'low', prompt: 'classify', bins, env: dirtyEnv }));
  assert.deepEqual(claudeOut.cwdFiles, []);
  assert.equal(claudeOut.hasAnthropicKey, false);
  assert.ok(claudeOut.argv.includes('--tools') && claudeOut.argv.includes('--strict-mcp-config'));

  const codexOut = JSON.parse(await runOneShot({ backend: 'codex', model: 'gpt-5-mini', effort: 'low', prompt: 'classify', bins, env: dirtyEnv, home: fakeHome }));
  assert.ok(codexOut.argv.includes('exec'));
  assert.ok(codexOut.argv.includes('--ephemeral') && codexOut.argv.includes('--skip-git-repo-check') && codexOut.argv.includes('--ignore-rules'));
  assert.ok(codexOut.argv.includes('features.apps=false') && codexOut.argv.includes('features.plugins=false') && codexOut.argv.includes('features.hooks=false'));
  assert.ok(codexOut.argv.includes('notify=[]') && codexOut.argv.includes('permissions.angelia_router.extends=":read-only"'));
  assert.ok(codexOut.argv.includes('permissions.angelia_router.network.enabled=false') && codexOut.argv.includes('web_search="disabled"'));
  assert.ok(codexOut.argv.includes('approval_policy="never"') && codexOut.argv.includes('mcp_servers.demo.enabled=false'));
  assert.equal(codexOut.hasOpenAiKey, false);

  const piOut = JSON.parse(await runOneShot({ backend: 'pi', model: 'anthropic/claude-haiku', effort: 'low', prompt: 'classify', bins, env: dirtyEnv }));
  assert.ok(
    piOut.argv.includes('--no-tools')
      && piOut.argv.includes('--no-extensions')
      && piOut.argv.includes('--no-skills')
      && piOut.argv.includes('--no-prompt-templates')
      && piOut.argv.includes('--no-session'),
  );

  // resolveBin also picks up profiles.<name>.bin from Angelia config when bins/env omit it.
  const piViaProfile = JSON.parse(
    await runOneShot({
      backend: 'pi',
      model: 'anthropic/claude-haiku',
      prompt: 'classify',
      env: dirtyEnv,
      cfg: { profiles: { p1: { backend: 'pi', bin: bins.pi } } },
    }),
  );
  assert.equal(piViaProfile.hasAnthropicKey, false);

  const agyRaw = await runOneShot({ backend: 'agy', model: 'gemini-4-hydrogen', effort: 'low', prompt: 'classify', bins, env: dirtyEnv, home: fakeHome });
  const agyOut = JSON.parse(agyRaw.replace('\u2028', '').trim());
  assert.equal(agyOut.seeded, true);
  assert.deepEqual(agyOut.permOutcome, { outcome: 'selected', optionId: 'deny1' });
  assert.equal(agyOut.hasGeminiKey, false);
  assert.equal(agyOut.argv[0], 'acp');

  // agy fails closed if session/set_mode rejects; ACP falls back to cancelled when no reject option exists.
  const badModeAgy = makeCli('fake-agy-badmode', acpScript('agy', { failSetMode: true }));
  await assert.rejects(
    () => runOneShot({ backend: 'agy', model: 'gemini-4-hydrogen', effort: 'low', prompt: 'classify', bins: { agy: badModeAgy }, env: dirtyEnv, home: fakeHome }),
    /plan mode unsupported/,
  );

  const allowOnlyAgy = makeCli('fake-agy-allowonly', acpScript('agy', { allowOnlyPerm: true }));
  const allowOnlyOut = JSON.parse((await runOneShot({ backend: 'agy', model: 'gemini-4-hydrogen', effort: 'low', prompt: 'classify', bins: { agy: allowOnlyAgy }, env: dirtyEnv, home: fakeHome })).replace('\u2028', '').trim());
  assert.deepEqual(allowOnlyOut.permOutcome, { outcome: 'cancelled' });

  await assert.rejects(
    () => runOneShot({ backend: 'grok', model: 'grok-fast', effort: 'low', prompt: 'classify', env: dirtyEnv, home: fakeHome }),
    /Unsupported router backend: grok/,
  );

  // Timeout forcefully kills hanging CLI (even trapping SIGTERM) and deletes scratch dir.
  const hangInfoFile = join(dir, 'hang-info.json');
  const hangBin = makeCli(
    'fake-hang',
    `
    import { writeFileSync } from 'node:fs';
    process.on('SIGTERM', () => {});
    writeFileSync(${JSON.stringify(hangInfoFile)}, JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
    setInterval(() => {}, 1000);
    `,
  );
  await assert.rejects(
    () => runOneShot({ backend: 'pi', model: 'm', prompt: 'x', timeoutMs: 500, bins: { pi: hangBin }, env: dirtyEnv }),
    /timed out/,
  );
  const hangInfo = JSON.parse(readFileSync(hangInfoFile, 'utf8'));
  assert.equal(existsSync(hangInfo.cwd), false);
  assert.throws(() => process.kill(hangInfo.pid, 0), /ESRCH/);

  // L-6: Detached-stdio descendant left alive by exiting child is killed via process-group SIGKILL.
  const subPidFile = join(dir, 'sub-pid.txt');
  const leakerBin = makeCli(
    'fake-leak',
    `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const child = spawn(
      process.execPath,
      ['-e', "const { spawn } = require('node:child_process'); const { writeFileSync } = require('node:fs'); const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); gc.unref(); writeFileSync(" + JSON.stringify(${JSON.stringify(subPidFile)}) + ", String(process.pid) + ',' + String(gc.pid)); setInterval(() => {}, 1000);"],
      { stdio: 'ignore' },
    );
    child.unref();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      try { const { readFileSync } = await import('node:fs'); if (readFileSync(${JSON.stringify(subPidFile)}, 'utf8').includes(',')) break; } catch {}
    }
    process.stdout.write('{"ok":true}');
    process.exit(0);
    `,
  );
  let trackedPids: number[] = [];
  try {
    const leakOut = JSON.parse(await runOneShot({ backend: 'pi', model: 'm', prompt: 'x', bins: { pi: leakerBin }, env: dirtyEnv }));
    assert.equal(leakOut.ok, true);
    trackedPids = readFileSync(subPidFile, 'utf8').trim().split(',').map((s) => Number(s)).filter((n) => Number.isInteger(n) && n > 0);
    assert.equal(trackedPids.length, 2);
    for (const subPid of trackedPids) {
      let descendantGone = false;
      for (let i = 0; i < 20; i++) {
        try {
          process.kill(subPid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch {
          descendantGone = true;
          break;
        }
      }
      assert.equal(descendantGone, true);
    }
  } finally {
    for (const pid of trackedPids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }

  // codex TMPDIR under $HOME is moved out of $HOME so the read-only sandbox can still use temp files.
  const codexHome = join(dir, 'codex-home');
  const codexTmp = join(codexHome, 'tmp');
  mkdirSync(codexTmp, { recursive: true });
  const fakeCodex = makeCli(
    'fake-codex',
    `
    process.stdin.resume();
    process.stdin.on('end', () => {
      process.stdout.write(JSON.stringify({ tmpdir: process.env.TMPDIR ?? null, cwd: process.cwd(), argv: process.argv.slice(2) }));
    });
    `,
  );
  const codexTmpOut = JSON.parse(await runOneShot({
    backend: 'codex',
    model: 'gpt-5-codex',
    prompt: 'classify',
    bins: { codex: fakeCodex },
    home: codexHome,
    env: { ...dirtyEnv, TMPDIR: codexTmp },
  }));
  assert.equal(String(codexTmpOut.tmpdir).startsWith(codexHome), false);
});

test('setup: expiration, catalog validation, deadlines, cancellation, turn limit, and app identity', async () => {
  let clock = 100_000;
  const setup = new SetupManager({
    runOneShot: async () => '{"status":"question","message":"which?"}',
    now: () => clock,
  });
  setup.pending.set('telegram:1', {
    ownerSender: '1',
    scope: 'route',
    targetBackend: 'claude-code',
    history: [],
    stagedConfig: { router: { backend: 'agy', model: 'gemini-4-hydrogen' }, tiers: { fast: { model: 'haiku' } }, default: 'fast' },
    startedAt: clock,
    lastActivityAt: clock,
  });
  assert.equal(setup.hasActive('telegram:1'), true);
  clock += SETUP_IDLE_MS + 1;
  assert.equal(setup.hasActive('telegram:1'), false);
  assert.match(setup.confirm({ key: 'telegram:1', inbound: { sender: '1' } }), /expired/);

  // App surface identity ('__app__') and max 3 owner turns cap.
  let qCount = 0;
  const appSetup = new SetupManager({
    runOneShot: async () => {
      qCount += 1;
      return `{"status":"question","message":"q${qCount}"}`;
    },
    now: () => clock,
  });
  const baseSetupCtx = (overrides: Record<string, unknown> = {}) => ({
    key: 'app:main',
    config: {},
    inbound: { surface: 'app', sender: 'local', text: 'prefs' },
    profile: { backend: 'claude-code', model: 'sonnet' },
    catalog: async (b: string) => (
      b === 'claude-code'
        ? { models: [{ id: 'haiku' }, { id: 'sonnet' }, { id: 'opus' }], efforts: ['low', 'high'], anyModel: true }
        : { models: [{ id: 'gemini-4-hydrogen' }], efforts: ['low', 'high'], anyModel: false }
    ),
    setConfig: () => ({ ok: true, path: 'route' }),
    ...overrides,
  });
  await appSetup.start(baseSetupCtx(), 'route', '', undefined);
  assert.match((await appSetup.handleMessage(baseSetupCtx({ inbound: { surface: 'app', sender: 'local', text: 't1' } }), undefined))!.cancel, /q1/);
  // Non-app sender cannot hijack or confirm an app setup session.
  assert.equal(await appSetup.handleMessage(baseSetupCtx({ inbound: { sender: '15550000001', text: 'hijack' } }), undefined), undefined);
  assert.match(appSetup.confirm(baseSetupCtx({ inbound: { sender: '15550000001' } })), /Only the owner/);
  await appSetup.handleMessage(baseSetupCtx({ inbound: { surface: 'app', sender: 'local', text: 't2' } }), undefined);
  await appSetup.handleMessage(baseSetupCtx({ inbound: { surface: 'app', sender: 'local', text: 't3' } }), undefined);
  const capped = await appSetup.handleMessage(baseSetupCtx({ inbound: { surface: 'app', sender: 'local', text: 't4' } }), undefined);
  assert.match(capped!.cancel, /3-message limit/);

  // Catalog check: missing router backend catalog rejects staging; missing target catalog warns in preview; preview includes optional keys.
  const catSetup = new SetupManager({
    runOneShot: async () => JSON.stringify({
      status: 'ready',
      config: {
        router: { backend: 'agy', model: 'gemini-4-hydrogen', effort: 'low' },
        tiers: { fast: { model: 'haiku' }, heavy: { model: 'opus' } },
        default: 'fast',
        timeout_ms: 8000,
        route_jobs: true,
      },
    }),
  });
  const missingRouterCat = await catSetup.start(
    {
      key: 'whatsapp:cat1',
      inbound: { sender: '1' },
      profile: { backend: 'claude-code' },
      catalog: async (b: string) => (b === 'claude-code' ? { models: [{ id: 'haiku' }, { id: 'opus' }] } : undefined),
      setConfig: () => ({ ok: true }),
    },
    'route',
    'use agy',
    undefined,
  );
  assert.match(missingRouterCat, /router backend "agy" catalog is unavailable/);

  const missingTargetCat = await catSetup.start(
    {
      key: 'whatsapp:cat2',
      inbound: { sender: '1' },
      profile: { backend: 'claude-code' },
      catalog: async (b: string) => (b === 'agy' ? { models: [{ id: 'gemini-4-hydrogen' }] } : undefined),
      setConfig: () => ({ ok: true }),
    },
    'route',
    'use agy',
    undefined,
  );
  assert.match(missingTargetCat, /Warning: live claude-code model catalog was unavailable/);
  assert.match(missingTargetCat, /Options: .*timeout_ms=8000.*route_jobs=true/);

  // Shared SETUP_TOTAL_BUDGET_MS stops retries and entry.gen cancels superseded in-flight advance.
  let budgetClock = 50_000;
  let callsLeft = 0;
  const budgetSetup = new SetupManager({
    now: () => budgetClock,
    runOneShot: async () => {
      callsLeft += 1;
      budgetClock += SETUP_TOTAL_BUDGET_MS;
      return 'not valid json';
    },
  });
  const timedOutSetup = await budgetSetup.start(
    {
      key: 'whatsapp:budget',
      inbound: { sender: '1' },
      profile: { backend: 'claude-code' },
      catalog: async () => ({ models: [{ id: 'sonnet' }] }),
      setConfig: () => ({ ok: true }),
    },
    'route',
    'bad',
    undefined,
  );
  assert.equal(callsLeft, 1);
  assert.match(timedOutSetup, /Could not produce a valid router config/);

  let releaseInFlight!: (val: string) => void;
  let onStarted!: () => void;
  const started = new Promise<void>((res) => { onStarted = res; });
  const raceSetup = new SetupManager({
    runOneShot: () => {
      onStarted();
      return new Promise<string>((res) => { releaseInFlight = res; });
    },
  });
  const pendingAdvance = raceSetup.start(
    {
      key: 'whatsapp:race',
      inbound: { sender: '1' },
      profile: { backend: 'claude-code' },
      catalog: async () => ({ models: [{ id: 'sonnet' }] }),
      setConfig: () => ({ ok: true }),
    },
    'route',
    'go',
    undefined,
  );
  await started;
  assert.equal(raceSetup.cancel({ key: 'whatsapp:race' }), 'Router setup cancelled.');
  releaseInFlight('{"status":"question","message":"late"}');
  assert.equal(await pendingAdvance, 'Router setup was superseded or cancelled.');

  // Two-attempt retry after catalog rejection recovers cleanly on second attempt.
  let retryCalls = 0;
  let secondAttemptPrompt = '';
  const retrySetup = new SetupManager({
    runOneShot: async ({ prompt }: { prompt: string }) => {
      retryCalls += 1;
      if (retryCalls === 1) {
        return JSON.stringify({
          status: 'ready',
          config: {
            router: { backend: 'agy', model: 'gemini-4-hydrogen' },
            tiers: { fast: { model: 'not-in-catalog' }, heavy: { model: 'opus' } },
          },
        });
      }
      secondAttemptPrompt = prompt;
      return JSON.stringify({
        status: 'ready',
        config: {
          router: { backend: 'agy', model: 'gemini-4-hydrogen' },
          tiers: { fast: { model: 'haiku' }, heavy: { model: 'opus' } },
          default: 'fast',
        },
      });
    },
  });
  const recoveredPreview = await retrySetup.start(
    {
      key: 'whatsapp:retry-ok',
      inbound: { sender: '1' },
      profile: { backend: 'claude-code' },
      catalog: async (b: string) => (
        b === 'claude-code'
          ? { models: [{ id: 'haiku' }, { id: 'opus' }] }
          : { models: [{ id: 'gemini-4-hydrogen' }] }
      ),
      setConfig: () => ({ ok: true }),
    },
    'route',
    'haiku fast, opus heavy',
    undefined,
  );
  assert.equal(retryCalls, 2);
  assert.match(secondAttemptPrompt, /not-in-catalog/);
  assert.match(recoveredPreview, /Model router setup preview/);

  // anyModel handling distinguishes pi provider/model IDs from Claude claude-* IDs.
  let piModelCandidate = 'anthropic/claude-haiku';
  let piPromptSeen = '';
  const piSetup = new SetupManager({
    runOneShot: async ({ prompt }: { prompt: string }) => {
      piPromptSeen = prompt;
      return JSON.stringify({
        status: 'ready',
        config: {
          router: { backend: 'claude-code', model: 'haiku' },
          tiers: { fast: { model: piModelCandidate }, heavy: { model: 'openai/gpt-5' } },
          default: 'fast',
        },
      });
    },
  });
  const piCatalog = async (b: string) => (
    b === 'pi'
      ? { models: [{ id: 'openai/gpt-5' }], anyModel: true }
      : b === 'claude-code'
        ? { models: [{ id: 'haiku' }] }
        : undefined
  );
  const piOk = await piSetup.start(
    { key: 'whatsapp:pi-ok', inbound: { sender: '1' }, profile: { backend: 'pi' }, catalog: piCatalog, setConfig: () => ({ ok: true }) },
    'route',
    'use anthropic/claude-haiku',
    undefined,
  );
  assert.match(piOk, /Model router setup preview/);
  assert.ok(piPromptSeen.includes('provider/model IDs also supported'));
  assert.equal(piPromptSeen.includes('full claude-* IDs also supported'), false);

  piModelCandidate = 'claude-3-5-sonnet';
  const piRejected = await piSetup.start(
    { key: 'whatsapp:pi-bad', inbound: { sender: '1' }, profile: { backend: 'pi' }, catalog: piCatalog, setConfig: () => ({ ok: true }) },
    'route',
    'bad id for pi',
    undefined,
  );
  assert.match(piRejected, /not in pi catalog/);

  // Target grok chat picks a valid router backend (never grok) to run setup helper and validates grok tiers.
  let grokSetupBackend = '';
  const grokTargetSetup = new SetupManager({
    runOneShot: async ({ backend }: { backend: string }) => {
      grokSetupBackend = backend;
      return JSON.stringify({
        status: 'ready',
        config: {
          router: { backend: 'claude-code', model: 'haiku' },
          tiers: { fast: { model: 'grok-fast' }, heavy: { model: 'grok-heavy' } },
          default: 'fast',
        },
      });
    },
  });
  const grokPreview = await grokTargetSetup.start(
    {
      key: 'whatsapp:grok-target',
      inbound: { sender: '1' },
      profile: { backend: 'grok', model: 'grok-heavy' },
      catalog: async (b: string) => (
        b === 'grok'
          ? { models: [{ id: 'grok-fast' }, { id: 'grok-heavy' }] }
          : b === 'claude-code'
            ? { models: [{ id: 'haiku' }, { id: 'sonnet' }] }
            : undefined
      ),
      setConfig: () => ({ ok: true }),
    },
    'route',
    'route grok tiers with claude haiku',
    undefined,
  );
  assert.equal(grokSetupBackend, 'claude-code');
  assert.match(grokPreview, /Model router setup preview/);

  // Late-arriving target catalog landing in extraCatalogs after initial budget is used on follow-up turns.
  let lateTimer: ReturnType<typeof setTimeout> | undefined;
  let lateCandidate = 'not-in-catalog';
  const lateSetup = new SetupManager({
    catalogBudgetMs: 15,
    runOneShot: async () => JSON.stringify({
      status: 'ready',
      config: {
        router: { backend: 'claude-code', model: 'haiku' },
        tiers: { fast: { model: lateCandidate }, heavy: { model: 'opus' } },
        default: 'fast',
      },
    }),
  });
  try {
    await lateSetup.start(
      {
        key: 'whatsapp:late-cat',
        config: {},
        inbound: { sender: '1' },
        profile: { backend: 'claude-code' },
        catalog: (b: string) => new Promise((res) => {
          if (b === 'claude-code') {
            lateTimer = setTimeout(() => res({ models: [{ id: 'haiku' }, { id: 'opus' }] }), 35);
          } else {
            res(undefined);
          }
        }),
        setConfig: () => ({ ok: true }),
      },
      'route',
      '',
      undefined,
    );
    await new Promise((r) => setTimeout(r, 50));
    const rejectedLate = await lateSetup.handleMessage(
      { key: 'whatsapp:late-cat', inbound: { sender: '1', text: 'pick models' } },
      undefined,
    );
    assert.match(rejectedLate!.cancel, /not in claude-code catalog/);

    lateCandidate = 'haiku';
    const verifiedLate = await lateSetup.handleMessage(
      { key: 'whatsapp:late-cat', inbound: { sender: '1', text: 'use haiku' } },
      undefined,
    );
    assert.match(verifiedLate!.cancel, /Model router setup preview/);
    assert.equal(verifiedLate!.cancel.includes('model catalog was unavailable'), false);
  } finally {
    if (lateTimer) clearTimeout(lateTimer);
  }
});

test('commands: /backend session reset bounds catalog wait cleanly and preserves route config on timeout', async (t) => {
  const dir = tmp('angelia-mr-cmd-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new RouterStateStore(dir);
  const setup = new SetupManager({ runOneShot: async () => '{"status":"question","message":"x"}' });
  let setCalled = false;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  t.after(() => { if (slowTimer) clearTimeout(slowTimer); });

  const res = await handleSessionReset(
    {
      key: 'whatsapp:1@g.us',
      reason: 'backend',
      fromBackend: 'claude-code',
      toBackend: 'grok',
      config: {
        router: { backend: 'agy', model: 'gemini-4-hydrogen' },
        tiers: { fast: { model: 'haiku' }, heavy: { model: 'opus' } },
        default: 'fast',
      },
      catalog: () => new Promise((resolve) => {
        slowTimer = setTimeout(() => resolve({ models: [{ id: 'grok-m1' }] }), 250);
      }),
      setConfig: () => {
        setCalled = true;
        return { ok: true };
      },
    },
    store,
    setup,
    50,
  );

  assert.equal(setCalled, false);
  assert.match(String(res?.note ?? ''), /Could not fetch grok model catalog/);

  // Shared catalog check accepts pi provider/model IDs under anyModel during /backend switch.
  let piSetCalled = false;
  const piReset = await handleSessionReset(
    {
      key: 'whatsapp:1@g.us',
      reason: 'backend',
      fromBackend: 'claude-code',
      toBackend: 'pi',
      config: {
        router: { backend: 'agy', model: 'gemini-4-hydrogen' },
        tiers: { fast: { model: 'anthropic/claude-haiku' }, heavy: { model: 'openai/gpt-5' } },
        default: 'fast',
      },
      catalog: async () => ({ models: [{ id: 'openai/gpt-5' }], anyModel: true }),
      setConfig: () => {
        piSetCalled = true;
        return { ok: true };
      },
    },
    store,
    setup,
  );
  assert.equal(piReset, undefined);
  assert.equal(piSetCalled, false);
});

test('setup: pickSetupRouter prefers fast low-effort models over heavy profile models', async () => {
  const seen: { backend: string; model: string; effort?: string }[] = [];
  const setup = new SetupManager({
    runOneShot: async (opts: { backend: string; model: string; effort?: string }) => {
      seen.push({ backend: opts.backend, model: opts.model, effort: opts.effort });
      return '{"status":"question","message":"ok"}';
    },
  });

  // 1. Unconfigured agy profile on gemini-pro-orchestrator-neon with heavy-first catalog picks gemini-4-hydrogen (low).
  const agyCatalog = {
    models: [
      { id: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gemini-4-carbon', efforts: ['low', 'medium', 'high'] },
      { id: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gemini-pro-orchestrator-neon' },
    ],
    efforts: ['low', 'medium', 'high', 'xhigh'],
  };
  await setup.start(
    {
      key: 'whatsapp:agy-heavy',
      config: {},
      inbound: { sender: '1' },
      profile: { backend: 'agy', model: 'gemini-pro-orchestrator-neon' },
      catalog: async (b: string) => (b === 'agy' ? agyCatalog : undefined),
      setConfig: () => ({ ok: true }),
    },
    'route',
    'draft setup',
    undefined,
  );
  assert.equal(seen.length, 1);
  assert.deepEqual(seen.at(-1), { backend: 'agy', model: 'gemini-4-hydrogen', effort: 'low' });

  // 2. Same heavy agy profile when catalog is empty still invokes helper with gemini-4-hydrogen (low).
  await setup.start(
    {
      key: 'whatsapp:agy-empty',
      config: {},
      inbound: { sender: '1' },
      profile: { backend: 'agy', model: 'gemini-pro-orchestrator-neon' },
      catalog: async () => undefined,
      setConfig: () => ({ ok: true }),
    },
    'route',
    'draft setup',
    undefined,
  );
  assert.equal(seen.length, 2);
  assert.deepEqual(seen.at(-1), { backend: 'agy', model: 'gemini-4-hydrogen', effort: 'low' });

  // 3. Unconfigured claude-code profile on opus with heavy-first catalog picks sonnet (low).
  await setup.start(
    {
      key: 'whatsapp:claude-heavy',
      config: {},
      inbound: { sender: '1' },
      profile: { backend: 'claude-code', model: 'opus', effort: 'high' },
      catalog: async (b: string) => (
        b === 'claude-code'
          ? { models: [{ id: 'fable' }, { id: 'opus' }, { id: 'sonnet' }, { id: 'haiku' }], efforts: ['low', 'medium', 'high'] }
          : undefined
      ),
      setConfig: () => ({ ok: true }),
    },
    'route',
    'draft setup',
    undefined,
  );
  assert.equal(seen.length, 3);
  assert.deepEqual(seen.at(-1), { backend: 'claude-code', model: 'sonnet', effort: 'low' });

  // 4. Existing activeConfig.router is preserved unchanged.
  await setup.start(
    {
      key: 'whatsapp:existing',
      config: {},
      inbound: { sender: '1' },
      profile: { backend: 'agy', model: 'gemini-pro-orchestrator-neon' },
      catalog: async (b: string) => (b === 'agy' ? agyCatalog : undefined),
      setConfig: () => ({ ok: true }),
    },
    'route',
    'adjust setup',
    {
      router: { backend: 'agy', model: 'gemini-4-carbon', effort: 'medium' },
      tiers: { fast: { model: 'gemini-4-hydrogen' }, heavy: { model: 'gemini-4-neon' } },
      default: 'fast',
      tierOrder: ['fast', 'heavy'],
    },
  );
  assert.equal(seen.length, 4);
  assert.deepEqual(seen.at(-1), { backend: 'agy', model: 'gemini-4-carbon', effort: 'medium' });

  // 5. Unsupported target backend (grok) uses extraCatalogs (pick differs from hardcoded sonnet fallback).
  await setup.start(
    {
      key: 'whatsapp:grok-target',
      config: {},
      inbound: { sender: '1' },
      profile: { backend: 'grok', model: 'grok-heavy' },
      catalog: async (b: string) => (
        b === 'grok'
          ? { models: [{ id: 'grok-heavy' }] }
          : b === 'claude-code'
            ? { models: [{ id: 'fable' }, { id: 'opus' }, { id: 'haiku' }], efforts: ['low', 'medium', 'high'] }
            : undefined
      ),
      setConfig: () => ({ ok: true }),
    },
    'route',
    'setup grok',
    undefined,
  );
  assert.equal(seen.length, 5);
  assert.deepEqual(seen.at(-1), { backend: 'claude-code', model: 'haiku', effort: 'low' });

  // Direct pickFastSetupModel branch coverage (H1 token boundaries, M2/M3 edge cases).
  assert.deepEqual(
    pickFastSetupModel('agy', {
      models: [
        { id: 'gemini-4-neon', efforts: ['low', 'high'] },
        { id: 'gemini-3-flash', efforts: ['low', 'high'] },
      ],
    }, 'gemini-4-neon'),
    { backend: 'agy', model: 'gemini-3-flash', effort: 'low' },
  );
  assert.deepEqual(
    pickFastSetupModel('agy', {
      models: [
        { id: 'gemini-4-neon', efforts: ['medium', 'high'] },
        { id: 'gemini-4-carbon', isDefault: true, efforts: ['medium', 'high'] },
      ],
    }, 'gemini-4-neon'),
    { backend: 'agy', model: 'gemini-4-carbon' },
  );
  assert.deepEqual(
    pickFastSetupModel('agy', { models: [{ id: 'gemini-pro-orchestrator-neon' }] }, 'gemini-pro-orchestrator-neon'),
    { backend: 'agy', model: 'gemini-pro-orchestrator-neon' },
  );
  assert.deepEqual(
    pickFastSetupModel('agy', undefined, 'gemini-4-neon'),
    { backend: 'agy', model: 'gemini-4-hydrogen', effort: 'low' },
  );
  assert.deepEqual(
    pickFastSetupModel('agy', undefined, 'gemini-3-flash'),
    { backend: 'agy', model: 'gemini-3-flash', effort: 'low' },
  );
  assert.deepEqual(
    pickFastSetupModel('pi', {
      models: [{ id: 'google/gemini-4-pro' }, { id: 'openai/gpt-5-mini', efforts: ['low', 'high'] }],
    }, 'google/gemini-4-pro'),
    { backend: 'pi', model: 'openai/gpt-5-mini', effort: 'low' },
  );
  assert.deepEqual(
    pickFastSetupModel('codex', {
      models: [{ id: 'gpt-5-codex', isDefault: true, efforts: ['medium', 'high'] }],
    }, undefined),
    { backend: 'codex', model: 'gpt-5-codex' },
  );
  assert.deepEqual(
    pickFastSetupModel('claude-code', {
      models: [{ id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5-5' }],
      efforts: ['low', 'medium', 'high'],
    }, 'opus'),
    { backend: 'claude-code', model: 'claude-sonnet-5-5', effort: 'low' },
  );
  assert.deepEqual(
    pickFastSetupModel('claude-code', undefined, 'opus'),
    { backend: 'claude-code', model: 'sonnet', effort: 'low' },
  );
  assert.deepEqual(
    pickFastSetupModel('claude-code', undefined, 'haiku'),
    { backend: 'claude-code', model: 'haiku', effort: 'low' },
  );
  assert.deepEqual(
    pickFastSetupModel('claude-code', { models: [{ id: 'claude-opus-5-5' }] }, 'missing-model'),
    { backend: 'claude-code', model: 'claude-opus-5-5', effort: 'low' },
  );
  assert.equal(pickFastSetupModel('codex', undefined, undefined), undefined);
  assert.deepEqual(
    pickSetupRouter({ targetBackend: 'grok', extraCatalogs: {} }, undefined),
    { backend: 'claude-code', model: 'sonnet', effort: 'low' },
  );
});

test('stickiness: agy usage rows, touchTurn in afterTurn, and strict hot-lower prompt', (t) => {
  const dir = tmp('angelia-mr-agy-usage-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new RouterStateStore(dir);

  // agy usage row populates lastInputTokens and refreshes lastTurnAt (ignores non-acp-usage rows).
  store.recordDecision('whatsapp:agy@g.us', { tier: 'fast', model: 'gemini-4-hydrogen', effort: 'low', now: 1000 });
  store.observeStreamRow(
    'whatsapp:agy@g.us',
    'agy',
    { type: 'result', usage: { inputTokens: 99999 } },
    4000,
  );
  assert.equal(store.getChat('whatsapp:agy@g.us').lastInputTokens, null);
  store.observeStreamRow(
    'whatsapp:agy@g.us',
    'agy',
    { type: 'acp-usage', usage: { inputTokens: 2137, cachedReadTokens: 7916, cachedWriteTokens: 0 } },
    5000,
  );
  let snap = store.getChat('whatsapp:agy@g.us');
  assert.equal(snap.lastInputTokens, 10053);
  assert.equal(snap.lastTurnAt, 5000);

  store.observeStreamRow(
    'whatsapp:agy@g.us',
    'agy',
    { type: 'acp-usage', used: 14200 },
    6000,
  );
  snap = store.getChat('whatsapp:agy@g.us');
  assert.equal(snap.lastInputTokens, 14200);
  assert.equal(snap.lastTurnAt, 6000);

  // touchTurn refreshes lastTurnAt at turn end for active chats and ignores unknown chats.
  store.touchTurn('whatsapp:agy@g.us', 9000);
  store.touchTurn('whatsapp:unknown@g.us', 9000);
  snap = store.getChat('whatsapp:agy@g.us');
  assert.equal(snap.lastTurnAt, 9000);
  assert.equal(store.getChat('whatsapp:unknown@g.us').lastTurnAt, null);

  // Strict hot-lower prompt warns about cache invalidation and asks for the lowest sufficient tier.
  const cfg = validateRouterConfig({
    router: { backend: 'agy', model: 'gemini-4-hydrogen', effort: 'low' },
    tiers: {
      fast: { model: 'gemini-4-hydrogen', effort: 'low' },
      standard: { model: 'gemini-4-neon', effort: 'low' },
      heavy: { model: 'gemini-pro-orchestrator-neon' },
    },
    default: 'standard',
  });
  assert.equal(cfg.ok, true);
  if (!cfg.ok) return;
  const prompt = buildClassifierPrompt({
    config: cfg.config,
    mode: 'hot-lower',
    currentTier: 'fast',
    newText: 'small follow-up',
  });
  assert.match(prompt, /invalidates the prompt cache/i);
  assert.match(prompt, /strictly necessary/i);
  assert.match(prompt, /LOWEST heavier tier/i);
});

test('L5 modelMatchesCatalog handles negative/positive suffix & anyModel cases, and /router pin beats /resend', async (t) => {
  // claude-code anyModel pattern.
  assert.equal(modelMatchesCatalog('claude-sonnet-5-5', 'claude-code', { models: [{ id: 'claude-opus-5-5' }], anyModel: true }), true);
  assert.equal(modelMatchesCatalog('gpt-5', 'claude-code', { models: [{ id: 'claude-opus-5-5' }], anyModel: true }), false);
  assert.equal(modelMatchesCatalog('claude-a', 'claude-code', { models: [{ id: 'claude-opus-5-5' }], anyModel: true }), false);
  assert.equal(modelMatchesCatalog('claude-foo bar', 'claude-code', { models: [{ id: 'claude-opus-5-5' }], anyModel: true }), false);
  assert.equal(modelMatchesCatalog(`claude-${'x'.repeat(70)}`, 'claude-code', { models: [{ id: 'claude-opus-5-5' }], anyModel: true }), false);
  assert.equal(modelMatchesCatalog('claude-sonnet-5-5', 'claude-code', { models: [{ id: 'claude-opus-5-5' }], anyModel: false }), false);

  // agy suffix stripping (strictly single -low|-medium|-high|-xhigh, not applied to other backends).
  assert.equal(modelMatchesCatalog('gemini-4-pro-high', 'agy', { models: [{ id: 'gemini-4-pro' }], anyModel: false }), true);
  assert.equal(modelMatchesCatalog('gemini-4-pro-ultra', 'agy', { models: [{ id: 'gemini-4-pro' }], anyModel: false }), false);
  assert.equal(modelMatchesCatalog('gemini-4-pro-high-low', 'agy', { models: [{ id: 'gemini-4-pro' }], anyModel: false }), false);
  assert.equal(modelMatchesCatalog('unknown-high', 'agy', { models: [{ id: 'gemini-4-pro' }], anyModel: false }), false);
  assert.equal(modelMatchesCatalog('gpt-5-high', 'codex', { models: [{ id: 'gpt-5' }], anyModel: false }), false);

  // pi provider/model pattern.
  assert.equal(modelMatchesCatalog('anthropic/claude-haiku', 'pi', { models: [{ id: 'openai/gpt-5' }], anyModel: true }), true);
  assert.equal(modelMatchesCatalog('claude-haiku', 'pi', { models: [{ id: 'openai/gpt-5' }], anyModel: true }), false);

  // Explicit /router <tier> pin overrides chat.lastChoice when resending/retrying.
  const dir = tmp('angelia-mr-resend-pin-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new RouterStateStore(dir);
  const v = validateRouterConfig({
    router: { backend: 'claude-code', model: 'haiku', effort: 'low' },
    tiers: {
      fast: { model: 'haiku', effort: 'low' },
      medium: { model: 'sonnet', effort: 'medium' },
      heavy: { model: 'opus', effort: 'high' },
    },
    default: 'medium',
  });
  assert.equal(v.ok, true);
  if (!v.ok) return;

  store.recordDecision('telegram:1', { tier: 'heavy', model: 'opus', effort: 'high', now: 1000 });
  const turnsBefore = store.getChat('telegram:1').sessionTurns;
  store.setPin('telegram:1', 'medium');
  let calls = 0;
  const pinnedResend = await decideTurn({
    ctx: {
      key: 'telegram:1',
      profileName: 'work',
      profile: { cwd: dir, backend: 'claude-code' },
      inbound: { platform: 'telegram', chat: '1', sender: '1', text: 'retry', isGroup: false, mentioned: true, media: [] },
      text: 'retry',
      bare: false,
      isOwner: true,
      sessionId: 's1',
      sessionStarted: true,
      recentMessages: [],
      hasOpenTasks: false,
      pinned: false,
      retried: false,
      resending: true,
    },
    config: v.config,
    store,
    runClassifier: async () => { calls += 1; return '{"tier":"heavy","confidence":"high"}'; },
    notifyOwner: async () => true,
    now: 2000,
  });
  assert.equal(calls, 0);
  assert.equal(pinnedResend.model, 'sonnet');
  assert.equal(pinnedResend.effort, 'medium');
  assert.equal(store.getChat('telegram:1').sessionTurns, turnsBefore);

  // Without a pin, resend still reuses lastChoice.
  store.setPin('telegram:1', null);
  store.recordDecision('telegram:1', { tier: 'heavy', model: 'opus', effort: 'high', countTurn: false, now: 2500 });
  const unpinnedResend = await decideTurn({
    ctx: {
      key: 'telegram:1',
      profileName: 'work',
      profile: { cwd: dir, backend: 'claude-code' },
      inbound: { platform: 'telegram', chat: '1', sender: '1', text: 'retry2', isGroup: false, mentioned: true, media: [] },
      text: 'retry2',
      bare: false,
      isOwner: true,
      sessionId: 's1',
      sessionStarted: true,
      recentMessages: [],
      hasOpenTasks: false,
      pinned: false,
      retried: false,
      resending: true,
    },
    config: v.config,
    store,
    runClassifier: async () => { calls += 1; return '{"tier":"fast","confidence":"high"}'; },
    notifyOwner: async () => true,
    now: 3000,
  });
  assert.equal(calls, 0);
  assert.equal(unpinnedResend.model, 'opus');
});

test('engine: logs one line per turn with cache state and downgrade reason', async (t) => {
  const dir = tmp('angelia-mr-log-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new RouterStateStore(join(dir, 'state'));
  const v = validateRouterConfig({
    router: { backend: 'agy', model: 'gemini-4-hydrogen', effort: 'low' },
    tiers: {
      fast: { model: 'haiku', when: 'quick' },
      heavy: { model: 'opus', when: 'hard' },
    },
    default: 'fast',
  });
  assert.equal(v.ok, true);
  assert.ok(v.config);

  const logs: string[] = [];
  const makeCtx = (overrides: Record<string, unknown> = {}) => ({
    key: 'telegram:log1',
    profileName: 'work',
    profile: { cwd: dir, backend: 'agy' },
    inbound: { platform: 'telegram', chat: 'log1', sender: '1', text: 'hi', isGroup: false, mentioned: true, media: [] },
    text: 'hi',
    bare: false,
    isOwner: true,
    sessionId: 's1',
    sessionStarted: true,
    recentMessages: [],
    hasOpenTasks: false,
    pinned: false,
    retried: false,
    resending: false,
    ...overrides,
  });

  // Turn 1: heavy on cold start (sessionTurns=0 -> 1).
  await decideTurn({
    ctx: makeCtx({ sessionStarted: false }),
    config: v.config,
    store,
    runClassifier: async () => '{"tier":"heavy","confidence":"high"}',
    notifyOwner: async () => true,
    log: (line: string) => logs.push(line),
    now: 1000,
  });
  assert.match(
    logs.at(-1) ?? '',
    /^model-router turn key=telegram:log1 mode=cold isCacheHot=false tinyContext=true withinTtl=false sessionTurns=0 currentTier=none chosen=heavy$/,
  );

  // Turn 2 (within TTL, but sessionTurns=1 < tinyContextTurns=2 and lastInputTokens=null): downgrades to fast with explicit reason.
  await decideTurn({
    ctx: makeCtx({ sessionStarted: true }),
    config: v.config,
    store,
    runClassifier: async () => '{"tier":"fast","confidence":"high"}',
    notifyOwner: async () => true,
    log: (line: string) => logs.push(line),
    now: 2000,
  });
  assert.match(
    logs.at(-1) ?? '',
    /^model-router turn key=telegram:log1 mode=cold isCacheHot=false tinyContext=true withinTtl=true sessionTurns=1 currentTier=heavy chosen=fast downgrade=tiny_context_turns\(1<2\)$/,
  );

  // Turn 3 (within TTL, sessionTurns=2): warm on fast, upgrades to heavy without downgrade field.
  await decideTurn({
    ctx: makeCtx({ sessionStarted: true }),
    config: v.config,
    store,
    runClassifier: async () => '{"tier":"heavy","confidence":"high"}',
    notifyOwner: async () => true,
    log: (line: string) => logs.push(line),
    now: 3000,
  });
  assert.match(
    logs.at(-1) ?? '',
    /^model-router turn key=telegram:log1 mode=hot-lower isCacheHot=true tinyContext=false withinTtl=true sessionTurns=2 currentTier=fast chosen=heavy$/,
  );

  // Turn 4 (within TTL, sessionTurns=3): warm on heavy -> hot-heaviest 0ms skip.
  await decideTurn({
    ctx: makeCtx({ sessionStarted: true }),
    config: v.config,
    store,
    runClassifier: async () => { throw new Error('should not classify on hot-heaviest'); },
    notifyOwner: async () => true,
    log: (line: string) => logs.push(line),
    now: 4000,
  });
  assert.match(
    logs.at(-1) ?? '',
    /^model-router turn key=telegram:log1 mode=hot-heaviest isCacheHot=true tinyContext=false withinTtl=true sessionTurns=3 currentTier=heavy chosen=heavy$/,
  );
});
