import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Outbound } from '../src/core/deliver/outbound.js';
import { planProfile } from '../src/capabilities/compile.js';
import { agyGeminiPath } from '../src/brain/cache.js';
import { agyBuiltinExtras } from '../src/brain/agy-instructions.js';
import { AGY_TOKEN, agySeedLogin } from '../src/brain/agy.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { KeyedQueue } from '../src/core/session/queue.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const scratch = (prefix = 'angelia-bc-') => mkdtempSync(join(tmpdir(), prefix));

test('fix 1: kept answers preserve MEDIA: tags on full and partial send failures, and flush sends the media', async (t) => {
  const dir = scratch('angelia-bc-media-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'profile');
  const stateDir = join(dir, 'state');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const img = join(cwd, 'pic.png');
  writeFileSync(img, 'PNG');

  const cfg = Config.parse({
    profiles: { a: { cwd, media_tags: true } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'a' }],
    defaults: { max_out_per_min: 1000 },
  });

  const sentText: string[] = [];
  const sentMedia: string[] = [];
  let failAt: number | null = 0; // fail immediately on part 0
  let sendCount = 0;

  const sender = {
    send: async (_chat: string, text: string) => {
      if (failAt !== null && sendCount >= failAt) {
        sendCount++;
        throw new Error('network down');
      }
      sendCount++;
      sentText.push(text);
    },
    sendMedia: async (_chat: string, media: { path: string }) => {
      sentMedia.push(media.path);
    },
  };

  const inbound: Inbound = { platform: 'telegram', chat: '1', sender: 'u1', text: 'hi', isGroup: false, mentioned: false, media: [] };
  const outbound = new Outbound({
    cfg,
    senders: { telegram: sender },
    stateDir,
    now: () => Date.now(),
    opts: { stateDir, sendRetryMs: [5], chunkGapMs: [0, 0] },
    routeOf: () => ({ profile: 'a', profileCfg: cfg.profiles.a, route: cfg.routes[0] }),
    profileName: () => 'a',
    profileFor: () => cfg.profiles.a,
    chatOf: () => inbound,
    emit: () => {},
    keepSent: () => {},
    log: () => {},
  });

  // Case A: fail on part 0 -> err.unsent restores full text including MEDIA: tag, and flushOwed delivers media.
  const msgA = `Here is the file.\nMEDIA:${img}`;
  await assert.rejects(
    () => outbound.replyFromAgent(inbound, msgA, cfg.profiles.a),
    (err: { unsent?: string }) => {
      assert.equal(err.unsent, msgA);
      outbound.keepOwed('telegram:1', err.unsent);
      return true;
    },
  );
  failAt = null;
  const flushed = await outbound.flushOwed(inbound);
  assert.equal(flushed.sent, 1);
  assert.ok(sentText.some((t) => t.includes('Here is the file.')));
  assert.equal(sentMedia.length, 1);

  // Case B: partial multi-chunk failure (part 0 succeeds, part 1 fails) -> err.unsent keeps remaining text + MEDIA: tag.
  sendCount = 0;
  failAt = 1;
  const longPart1 = 'A'.repeat(3900);
  const longPart2 = 'B'.repeat(500);
  const msgB = `${longPart1}\n\n${longPart2}\nMEDIA:${img}`;
  await assert.rejects(
    () => outbound.replyFromAgent(inbound, msgB, cfg.profiles.a),
    (err: { unsent?: string; sentParts?: number }) => {
      assert.equal(err.sentParts, 1);
      assert.ok(err.unsent?.includes(longPart2));
      assert.ok(err.unsent?.includes(`MEDIA:${img}`));
      return true;
    },
  );
});

test('fix 2: compile apply() refuses symlinked agy config/ and config/skills/ even when planted after planProfile()', (t) => {
  const dir = scratch('angelia-bc-compile-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'profile');
  const stateDir = join(dir, 'state');
  const home = join(dir, 'home');
  const target = join(dir, 'evil-target');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(target, { recursive: true });

  const cfg = Config.parse({
    profiles: { a: { cwd, backend: 'agy' } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'a' }],
  });

  // Case 1: symlink at <gdir>/config planted after planProfile() (TOCTOU)
  const gdir = agyGeminiPath(stateDir, 'a');
  const plan1 = planProfile(cfg, 'a', { stateDir, home });
  assert.equal(plan1.conflicts.length, 0);
  mkdirSync(gdir, { recursive: true });
  symlinkSync(target, join(gdir, 'config'));
  assert.throws(() => plan1.apply(), /link or not a folder/);
  assert.equal(existsSync(join(target, 'config.json')), false);
  assert.equal(existsSync(join(target, 'mcp_config.json')), false);

  // Case 2: symlink at <gdir>/config/skills planted after planProfile()
  rmSync(gdir, { recursive: true, force: true });
  const plan2 = planProfile(cfg, 'a', { stateDir, home });
  assert.equal(plan2.conflicts.length, 0);
  mkdirSync(join(gdir, 'config'), { recursive: true });
  symlinkSync(target, join(gdir, 'config', 'skills'));
  assert.throws(() => plan2.apply(), /link or not a folder/);
});

test('fix 3: agyBuiltinExtras bounds traversal past 500 entries and stops cleanly', (t) => {
  const dir = scratch('angelia-bc-extras-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const b = join(dir, 'antigravity-cli', 'builtin');
  mkdirSync(b, { recursive: true });
  writeFileSync(join(b, '.manifest'), 'kept.txt\n');
  writeFileSync(join(b, 'kept.txt'), 'ok');
  for (let i = 0; i < 520; i++) {
    writeFileSync(join(b, `extra-${i}.txt`), 'x');
  }
  const extras = agyBuiltinExtras(dir);
  assert.equal(extras.at(-1), '… (too many entries to check)');
  assert.ok(extras.length <= 502);
});

test('fix 4: agySeedLogin retries once on ENOENT when a concurrent sweep unlinks its temp file', (t) => {
  const dir = scratch('angelia-bc-seed-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cliDir = join(dir, 'antigravity-cli');
  mkdirSync(cliDir, { recursive: true });
  const tokenBase = join(dir, AGY_TOKEN);
  const read = () => JSON.stringify({ token: { refresh_token: 'owner-tok' } });

  // Case A: first rename fails with ENOENT after concurrent unlink -> retry succeeds cleanly with zero leftover .tmp.
  let calls = 0;
  const ok = agySeedLogin(dir, read, (src, dst) => {
    calls++;
    if (calls === 1) {
      unlinkSync(src);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    renameSync(src, dst);
  });
  assert.equal(ok, true);
  assert.equal(calls, 2);
  assert.equal(JSON.parse(readFileSync(tokenBase, 'utf8')).token.refresh_token, 'owner-tok');
  assert.deepEqual(readdirSync(cliDir), ['antigravity-oauth-token']);

  // Case B: ENOENT twice -> returns false and leaves zero .tmp files.
  const dir2 = scratch('angelia-bc-seed2-');
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  let calls2 = 0;
  const fail = agySeedLogin(dir2, read, (src) => {
    calls2++;
    unlinkSync(src);
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  assert.equal(fail, false);
  assert.equal(calls2, 2);
  assert.deepEqual(readdirSync(join(dir2, 'antigravity-cli')), []);
});

test('fix 5: ownerChat prefers onboard.owners DM over earlier route-only owner DM', async (t) => {
  const dir = scratch('angelia-bc-owner-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'profile');
  mkdirSync(cwd, { recursive: true });

  const sender = { send: async () => {} };
  const cfgWithOnboard = Config.parse({
    onboard: { owners: ['222'] },
    profiles: { a: { cwd } },
    routes: [
      { platform: 'telegram', chat: '111', profile: 'a', owners: ['111'] },
      { platform: 'telegram', chat: '222', profile: 'a', owners: ['222'] },
    ],
  });
  const o1 = new Orchestrator(cfgWithOnboard, { telegram: sender }, { stateDir: join(dir, 's1'), bins: { 'claude-code': FAKE } });
  t.after(() => o1.shutdown());
  assert.equal(o1.ownerChat('telegram'), 'telegram:222');

  const cfgFallback = Config.parse({
    onboard: { owners: ['999'] },
    profiles: { a: { cwd } },
    routes: [
      { platform: 'telegram', chat: '111', profile: 'a', owners: ['111'] },
    ],
  });
  const o2 = new Orchestrator(cfgFallback, { telegram: sender }, { stateDir: join(dir, 's2'), bins: { 'claude-code': FAKE } });
  t.after(() => o2.shutdown());
  assert.equal(o2.ownerChat('telegram'), 'telegram:111');
});

test('fix 6: KeyedQueue.dropAll() clears all waiting/held jobs and Orchestrator.shutdown() drops queued turns', async (t) => {
  const q = new KeyedQueue();
  let ran = 0;
  let release1!: () => void;
  let release2!: () => void;
  const block1 = new Promise<void>((r) => { release1 = r; });
  const block2 = new Promise<void>((r) => { release2 = r; });

  const p1 = q.enqueue('k1', async () => { await block1; return 'first'; });
  const p2 = q.enqueue('k2', async () => { await block2; return 'second'; });
  // Yield microtasks so p1 and p2 start running before queueing waiting jobs behind them.
  await Promise.resolve();
  await Promise.resolve();

  const w1 = q.enqueue('k1', async () => { ran++; return 'w1'; });
  const w2 = q.enqueue('k2', async () => { ran++; return 'w2'; });
  const held = q.hold('k3', { tag: 'held' });

  const dropped = q.dropAll();
  assert.equal(dropped, 3, '2 waiting jobs + 1 held message');
  assert.equal(held.dropped, true);
  release1();
  release2();
  assert.equal(await p1, 'first');
  assert.equal(await p2, 'second');
  assert.equal(await w1, undefined);
  assert.equal(await w2, undefined);
  assert.equal(ran, 0);

  // Orchestrator.shutdown() drops non-adopted waiting turns via queue.dropAll().
  const dir = scratch('angelia-bc-shutdown-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'profile');
  mkdirSync(cwd, { recursive: true });
  const cfg = Config.parse({
    profiles: { a: { cwd } },
    routes: [{ platform: 'telegram', chat: '1', profile: 'a' }],
  });
  const sent: string[] = [];
  const sender = { send: async (_chat: string, text: string) => { sent.push(text); } };
  const o = new Orchestrator(cfg, { telegram: sender }, { stateDir: join(dir, 'state'), bins: { 'claude-code': FAKE } });
  const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', text, isGroup: false, mentioned: false, media: [] });

  const firstTurn = o.handle(dm('SLOW first'));
  // Wait briefly until first turn holds the queue chain, then enqueue a second waiting turn.
  await new Promise((r) => setTimeout(r, 50));
  const secondTurn = o.handle(dm('second waiting'));
  await o.shutdown();
  await Promise.allSettled([firstTurn, secondTurn]);
  assert.equal(sent.some((s) => s.includes('second waiting')), false, 'waiting turn must be dropped on shutdown');
});
