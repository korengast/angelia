import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config, anyTui, effectiveProfile, hasBackend, profileBackends } from '../src/instance/config/schema.js';
import { configNotes, configWarnings, loadConfig, loadConfigText } from '../src/instance/config/load.js';
import { beyond, pendingRefusal, tableChanges, writeAccepted } from '../src/instance/accepted.js';
import { cliWarnings } from '../src/brain/locate.js';
import { tmuxWarnings, tuiHookWarnings } from '../src/brain/tui-launch.js';
import { planProfile, launchCheck, readGuard, readRecord } from '../src/capabilities/compile.js';
import { makeLaunchGuard } from '../src/daemon/launch-guard.js';
import { prepareAgyStart } from '../src/brain/agy-config.js';
import { AGY_INSTRUCTIONS } from '../src/brain/agy-instructions.js';
import { AgyBrain, agySandboxProfile, agySeedLogin } from '../src/brain/agy.js';
import { agyGeminiDir, agyGeminiPath } from '../src/brain/cache.js';
import { SELF_END, SELF_START } from '../src/daemon/self.js';
import { switchBackend } from '../src/instance/switch-backend.js';
import { SessionMap } from '../src/core/session/map.js';
import { resumeListText } from '../src/core/commands.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { profilesJson, profilesText } from '../src/instance/profiles.js';
import { exportChat } from '../src/instance/export.js';
import { jobSandboxed, profileJobSandboxed, readJobs, runJob, JOBS_FILE } from '../src/jobs/jobs.js';
import { installTimers, jobsState } from '../src/jobs/jobs-cli.js';
import { launchdTimers, type Launchctl } from '../src/jobs/timers.js';
import type { SessionMapFile } from '../src/core/types.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_AGY = join(here, 'fake-agy.mjs');
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), 'angelia-route-backend-')));

function makeFakeCli(dir: string, name: string): string {
  const bin = join(dir, name);
  writeFileSync(bin, '#!/usr/bin/env sh\necho "1.6.0"\n', { mode: 0o755 });
  return bin;
}

test('backward compatibility: old table without route CLI fields behaves identically', () => {
  const dir = scratch();
  const cwd = join(dir, 'work');
  const home = join(dir, 'home');
  const state = join(dir, 'state');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  const yaml = `
profiles:
  alpha:
    cwd: ${cwd}
    backend: claude-code
    model: opus
    effort: high
    tui: true
    permissions:
      default: ask
      approve: ["Bash(git status)"]
routes:
  - platform: telegram
    chat: "1001"
    profile: alpha
  - platform: whatsapp
    chat: "120363000000000001@g.us"
    profile: alpha
    owners: ["15550000001"]
telegram: {}
whatsapp: { auth_dir: ${join(dir, 'wa')} }
`;
  const cfg = loadConfigText(yaml, join(dir, 'routing.yaml'));
  assert.equal('backend' in cfg.routes[0], false);
  assert.equal('model' in cfg.routes[0], false);
  assert.equal('tui' in cfg.routes[0], false);
  assert.deepEqual(profileBackends(cfg, 'alpha'), ['claude-code']);
  assert.equal(hasBackend(cfg, 'alpha', 'claude-code'), true);
  assert.equal(hasBackend(cfg, 'alpha', 'agy'), false);
  assert.equal(anyTui(cfg), true);
  assert.strictEqual(effectiveProfile(cfg.profiles.alpha, cfg.routes[0]), cfg.profiles.alpha);

  // Zero new warnings from configWarnings, cliWarnings, tuiHookWarnings, tmuxWarnings
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  makeFakeCli(binDir, 'claude');
  assert.deepEqual(configWarnings(cfg, dir).filter((w) => w.includes('routes[')), []);
  assert.deepEqual(cliWarnings(cfg, { PATH: binDir }, home), []);
  assert.deepEqual(tuiHookWarnings(cfg.profiles, home, cfg.routes), tuiHookWarnings(cfg.profiles, home));
  assert.deepEqual(tmuxWarnings(cfg.profiles, '3.2a', 'darwin', cfg.routes), tmuxWarnings(cfg.profiles, '3.2a', 'darwin'));

  // Compile omits `backends` when only one backend is active
  const plan = planProfile(cfg, 'alpha', { home, stateDir: state, env: {} });
  plan.apply();
  const rec = readRecord(cwd)!;
  const guard = readGuard(state, 'alpha')!;
  assert.equal(rec.backends, undefined);
  assert.equal(guard.backends, undefined);
  assert.deepEqual(launchCheck(cfg, 'alpha', state, home, {}), []);

  // Review L3: a guard seeded with no backend (seedGuards) was Claude Code's; a grok route added since
  // needs a compile, as a changed profile backend does.
  const gpath = join(state, 'compiled', 'alpha.json');
  const seeded = JSON.parse(readFileSync(gpath, 'utf8'));
  delete seeded.backend; delete seeded.backends;
  writeFileSync(gpath, JSON.stringify(seeded));
  assert.deepEqual(launchCheck(cfg, 'alpha', state, home, {}), [], 'one CLI: a seeded guard still passes');
  const withGrok = loadConfigText(yaml.replace('    owners: ["15550000001"]', '    owners: ["15550000001"]\n    backend: grok'), join(dir, 'routing.yaml'));
  assert.match(launchCheck(withGrok, 'alpha', state, home, {}).join('\n'), /compiled for claude-code, not claude-code, grok/);

  // profilesText and profilesJson produce exact baseline shape (no route override fields)
  const text = profilesText(cfg);
  assert.doesNotMatch(text, /\[/);
  const json = profilesJson(cfg, { version: 1, chats: {} });
  assert.equal('backend' in json.profiles[0].chats[0], false);

  // Legacy SessionRow (started: true, backend omitted) keeps resuming on claude-code, mints fresh on agy
  const sf = join(state, 'sessions.json');
  const legacy: SessionMapFile = {
    version: 1,
    chats: {
      'telegram:1001': {
        active: '11111111-1111-4111-8111-111111111111',
        history: [{ id: '11111111-1111-4111-8111-111111111111', created_at: '2026-01-01T00:00:00Z', last_used_at: '2026-01-01T00:00:00Z', turns: 2, started: true, label: 'old' }],
      },
    },
  };
  mkdirSync(dirname(sf), { recursive: true });
  writeFileSync(sf, JSON.stringify(legacy));
  const map = new SessionMap(sf);
  assert.equal(map.ensureActive('telegram:1001', '', 'claude-code').id, '11111111-1111-4111-8111-111111111111');
  const minted = map.ensureActive('telegram:1001', '', 'agy');
  assert.notEqual(minted.id, '11111111-1111-4111-8111-111111111111');
  assert.equal(minted.backend, 'agy');
});

test('schema, effectiveProfile, configWarnings, accepted, cliWarnings and tui warnings handle route overrides', () => {
  const dir = scratch();
  const cwd = join(dir, 'work');
  const home = join(dir, 'home');
  const binDir = join(dir, 'bin');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{}] } }));
  const customAgy = makeFakeCli(binDir, 'custom-agy');

  // Unknown route backend rejected
  assert.throws(() => loadConfigText(`profiles:\n  p: {cwd: ${cwd}}\nroutes:\n  - {platform: telegram, chat: "1", profile: p, backend: unknown-cli}\ntelegram: {}\n`, 'r.yaml'), /backend/);

  // Open group without sandbox on route-level agy rejected
  assert.throws(() => loadConfigText(`profiles:\n  p: {cwd: ${cwd}, sandbox: false}\nroutes:\n  - {platform: whatsapp, chat: "120363000000000001@g.us", profile: p, backend: agy, allow_from: ["*"]}\nwhatsapp: { auth_dir: ${join(dir, 'wa')} }\n`, 'r.yaml'), /without a sandbox/);

  const yaml = `
profiles:
  p:
    cwd: ${cwd}
    backend: claude-code
    model: opus
    effort: high
    tui: true
    chrome: true
    permissions:
      default: ask
      approve: ["WebFetch(domain:example.com)"]
routes:
  - platform: telegram
    chat: "1"
    profile: p
  - platform: whatsapp
    chat: "120363000000000001@g.us"
    profile: p
    backend: agy
    bin: ${customAgy}
    tui: true
    owners: ["15550000001"]
  - platform: telegram
    chat: "2"
    profile: p
    backend: pi
  - platform: telegram
    chat: "3"
    profile: p
    model: sonnet
    effort: low
telegram: {}
whatsapp: { auth_dir: ${join(dir, 'wa')} }
`;
  const cfg = loadConfigText(yaml, join(dir, 'routing.yaml'));
  const agyEff = effectiveProfile(cfg.profiles.p, cfg.routes[1]);
  assert.equal(agyEff.backend, 'agy');
  assert.equal(agyEff.model, undefined, 'does not inherit claude model');
  assert.equal(agyEff.effort, undefined, 'does not inherit claude effort');
  assert.equal(agyEff.tui, true, 'explicit route tui applies to effectiveProfile');
  assert.equal(agyEff.bin, customAgy);

  const sameCliEff = effectiveProfile(cfg.profiles.p, cfg.routes[3]);
  assert.equal(sameCliEff.backend, 'claude-code');
  assert.equal(sameCliEff.model, 'sonnet');
  assert.equal(sameCliEff.effort, 'low');
  assert.equal(sameCliEff.tui, true, 'inherits tui on same CLI');

  assert.deepEqual(profileBackends(cfg, 'p'), ['claude-code', 'agy', 'pi']);
  assert.equal(configNotes(cfg).some((n) => n.includes('connectors: all')), false);

  const w = configWarnings(cfg, dir);
  assert.ok(w.some((x) => x.includes('routes[1]') && x.includes('tui: true is Claude Code only')), w.join('\n'));
  assert.ok(w.some((x) => x.includes('routes[1]') && x.includes('chrome: true')), w.join('\n'));
  assert.ok(w.some((x) => x.includes('routes[1]') && x.includes('WebFetch(domain:example.com)')), w.join('\n'));
  assert.ok(w.some((x) => x.includes('routes[2]') && x.includes('backend pi with no model')), w.join('\n'));

  // Older version agy check via cliWarnings on route override
  const cw = cliWarnings(cfg, { PATH: '' }, home, () => '1.4.0');
  assert.ok(cw.some((x) => x.includes('routes[1]') && x.includes('older than')), cw.join('\n'));

  // TUI hook/tmux warnings on a non-tui profile when a route sets tui: true
  const nonTuiCfg = Config.parse({
    profiles: { q: { cwd, backend: 'claude-code', tui: false } },
    routes: [{ platform: 'telegram', chat: '9', profile: 'q', tui: true }],
  });
  assert.equal(anyTui(nonTuiCfg), true);
  assert.ok(tuiHookWarnings(nonTuiCfg.profiles, home, nonTuiCfg.routes).some((x) => x.includes('routes[0]')));
  assert.ok(tmuxWarnings(nonTuiCfg.profiles, null, 'darwin', nonTuiCfg.routes).some((x) => x.includes('routes[0]')));

  // accepted.ts: route model/effort are free; route backend/tui/bin require acceptance
  const updated = structuredClone(cfg);
  updated.routes[0].model = 'haiku';
  updated.routes[0].effort = 'low';
  assert.deepEqual(tableChanges(cfg, updated), []);
  updated.routes[0].backend = 'codex';
  const ch = tableChanges(cfg, updated);
  assert.equal(ch.length, 1);
  assert.match(ch[0], /^routes\.telegram:1\.backend:/);
});

test('sessions bind to their backend and /resume refuses cross-backend switching', async (t) => {
  const dir = scratch();
  const cwd = join(dir, 'work');
  const state = join(dir, 'state');
  mkdirSync(cwd, { recursive: true });
  const cfg = Config.parse({
    profiles: {
      dev: { cwd, backend: 'claude-code' },
    },
    routes: [
      { platform: 'telegram', chat: '10', profile: 'dev' },
      { platform: 'whatsapp', chat: '120363000000000002@g.us', profile: 'dev', backend: 'agy', owners: ['15550000002'] },
    ],
    defaults: { max_out_per_min: 1000 },
  });
  const sf = join(state, 'sessions.json');
  const claudeSessId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const agySessId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  mkdirSync(dirname(sf), { recursive: true });
  writeFileSync(sf, JSON.stringify({
    version: 1,
    chats: {
      'whatsapp:120363000000000002@g.us': {
        active: agySessId,
        history: [
          { id: claudeSessId, created_at: '2026-01-01T00:00:00Z', last_used_at: '2026-01-01T00:00:00Z', turns: 3, started: true, label: 'claude work' },
          { id: agySessId, created_at: '2026-01-02T00:00:00Z', last_used_at: '2026-01-02T00:00:00Z', turns: 1, started: true, backend: 'agy', label: 'agy work' },
        ],
      },
    },
  }));
  const sent: string[] = [];
  const o = new Orchestrator(cfg, {
    telegram: { send: async () => {} },
    whatsapp: { send: async (_c, text) => { sent.push(text); } },
  }, { stateDir: state, bins: { 'claude-code': 'true', agy: FAKE_AGY } });
  t.after(() => o.shutdown());

  // List labels foreign session with claude-code
  const groupOwner = (text: string): Inbound => ({
    platform: 'whatsapp', chat: '120363000000000002@g.us', sender: '15550000002',
    text, isGroup: true, mentioned: true, media: [],
  });
  await o.handle(groupOwner('/resume'));
  assert.match(sent.at(-1)!, /claude-code/);

  // Attempting to resume the Claude session (2, older) under the agy route refuses without mutating active session
  await o.handle(groupOwner('/resume 2'));
  assert.match(sent.at(-1)!, /Claude Code.*not Antigravity/);
  assert.equal(o.map.getActive('whatsapp:120363000000000002@g.us')?.id, agySessId);

  // Resume own agy session (1, newer) succeeds
  await o.handle(groupOwner('/resume 1'));
  assert.match(sent.at(-1)!, /^Resumed bbbbbbbb/);

  // Cross-backend list formatting helper (newest first; same-backend row does not repeat its backend)
  assert.match(resumeListText(o.map, 'whatsapp:120363000000000002@g.us', 'agy'), /2\. aaaaaaaa · 3 turns · claude-code · claude work/);
  assert.match(resumeListText(o.map, 'whatsapp:120363000000000002@g.us', 'agy'), /^1\. bbbbbbbb \* · 1 turns · agy work$/m);
});

test('/backend scope: route with backend: switches only itself; route without backend: switches profile and spares override routes', async (t) => {
  const dir = scratch();
  const cwd = join(dir, 'work');
  const state = join(dir, 'state');
  const home = join(dir, 'home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, `profiles:
  shared:
    cwd: ${cwd}
    backend: claude-code
    model: opus
    tui: true
routes:
  - platform: telegram
    chat: "1"
    profile: shared
  - platform: telegram
    chat: "2"
    profile: shared
  - platform: whatsapp
    chat: "120363000000000003@g.us"
    profile: shared
    backend: agy
    model: gemini-4-neon
    effort: high
    owners: ["15550000003"]
telegram: {}
whatsapp: { auth_dir: ${join(dir, 'wa')} }
`);
  const cfg = loadConfig(table);
  writeAccepted(cfg, state);
  const sent: Record<string, string[]> = { t1: [], t2: [], w3: [] };
  const o = new Orchestrator(cfg, {
    telegram: { send: async (c, text) => { (c === '1' ? sent.t1 : sent.t2).push(text); } },
    whatsapp: { send: async (_c, text) => { sent.w3.push(text); } },
  }, {
    stateDir: state,
    bins: { 'claude-code': 'true', agy: FAKE_AGY, codex: 'true', pi: 'true', grok: 'true' },
    switchBackend: (profile, backend, route) => switchBackend({ table, cfg, profile, backend, ...(route ? { route } : {}), instance: state, home }),
  });
  t.after(() => o.shutdown());

  const s1 = o.map.ensureActive('telegram:1', 't1', 'claude-code').id;
  o.map.recordTurn('telegram:1', s1, 'hi', 'claude-code');
  const s3 = o.map.ensureActive('whatsapp:120363000000000003@g.us', 'w3', 'agy').id;
  o.map.recordTurn('whatsapp:120363000000000003@g.us', s3, 'hi', 'agy');

  const waOwner = (text: string): Inbound => ({
    platform: 'whatsapp', chat: '120363000000000003@g.us', sender: '15550000003',
    text, isGroup: true, mentioned: true, media: [],
  });
  const tgOwner = (chat: string, text: string): Inbound => ({
    platform: 'telegram', chat, sender: chat, text, isGroup: false, mentioned: false, media: [],
  });

  // Case A: non-owner cannot run /backend on route with override
  await o.handle({ ...waOwner('/backend codex'), sender: '15559999999' });
  assert.equal(cfg.routes[2].backend, 'agy');

  // Case B: route with `backend: agy` switches itself to `codex`, keeps profile on `claude-code`
  await o.handle(waOwner('/backend codex'));
  assert.match(sent.w3.at(-1)!, /This chat now runs on Codex \(profile shared stays on Claude Code\)/);
  assert.match(sent.w3.at(-1)!, /Taken off this chat's route, they belonged to Antigravity: model: gemini-4-neon, effort: high/);
  assert.equal(cfg.profiles.shared.backend, 'claude-code');
  assert.equal(cfg.routes[2].backend, 'codex');
  assert.deepEqual(cfg.routes[2].backends, { agy: { model: 'gemini-4-neon', effort: 'high' } });
  assert.equal(o.map.getActive('telegram:1')?.id, s1, 'sibling profile chat session untouched');
  assert.notEqual(o.map.getActive('whatsapp:120363000000000003@g.us')?.id, s3, 'route chat got a new session');
  assert.equal(pendingRefusal(loadConfig(table), state), undefined, 'accepted.json updated');

  // Switch back to agy: restores route's saved model and effort
  await o.handle(waOwner('/backend agy'));
  assert.match(sent.w3.at(-1)!, /Put back on this chat's route, as it was on Antigravity before: model: gemini-4-neon, effort: high/);
  assert.equal(cfg.routes[2].model, 'gemini-4-neon');
  assert.equal(cfg.routes[2].effort, 'high');
  assert.equal(cfg.routes[2].backends, undefined);
  assert.equal(beyond(state, loadConfig(table), []).length, 0);

  // Case C: route without `backend:` moves the profile while sparing routes[2] (`backend: agy`)
  const agyNow = o.map.getActive('whatsapp:120363000000000003@g.us')!.id;
  await o.handle(tgOwner('1', '/backend pi'));
  assert.match(sent.t1.at(-1)!, /Profile shared now runs on pi/);
  assert.match(sent.t1.at(-1)!, /1 other chat on this profile switches at their next message/, 'counts only non-override sibling');
  assert.equal(cfg.profiles.shared.backend, 'pi');
  assert.equal(cfg.routes[2].backend, 'agy', 'route with its own backend stayed agy');
  assert.equal(o.map.getActive('whatsapp:120363000000000003@g.us')?.id, agyNow, 'override route session untouched');
  assert.notEqual(o.map.getActive('telegram:1')?.id, s1, 'initiating chat got new session');
  assert.equal(o.map.ensureActive('telegram:2', 'next', 'pi').backend, 'pi', 'non-override sibling moves at next turn');
});

test('multi-backend compile writes both sets of files, preserves both deny floors, and handles CLAUDE.md/GEMINI.md', () => {
  const dir = scratch();
  const cwd = join(dir, 'prof');
  const home = join(dir, 'home');
  const state = join(dir, 'state');
  const skillDir = join(dir, 'skill-src');
  const secretFile = join(home, 'secret.txt');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: helper\ndescription: help\n---\n');
  writeFileSync(secretFile, 'top-secret-password\n');
  writeFileSync(join(cwd, 'CLAUDE.md'), `# Profile\n\n@~/secret.txt\n`);

  const cfg = Config.parse({
    profiles: {
      main: {
        cwd,
        backend: 'claude-code',
        capabilities: ['helper', 'local-mcp', 'mail'],
        deny: ['denied-mcp'],
      },
      other: { cwd: join(dir, 'other'), backend: 'agy' },
    },
    routes: [
      { platform: 'telegram', chat: '1', profile: 'main' },
      { platform: 'whatsapp', chat: '120363000000000001@g.us', profile: 'main', backend: 'agy', owners: ['15550000001'] },
    ],
    capabilities: {
      helper: { kind: 'skill', path: skillDir, secrets: [secretFile] },
      'local-mcp': { kind: 'mcp', command: 'echo', args: ['hi'], secrets: [] },
      'denied-mcp': { kind: 'mcp', command: 'echo', args: ['no'], secrets: [join(home, 'mcp-secret.txt')] },
      mail: { kind: 'connector', url: 'https://mail.example.com/*' },
    },
  });
  mkdirSync(cfg.profiles.other.cwd, { recursive: true });

  const selfPrompt = 'You are the profile "main" in an Angelia instance.';
  const plan = planProfile(cfg, 'main', { home, stateDir: state, env: {}, self: () => selfPrompt });
  assert.deepEqual(plan.conflicts, []);
  plan.apply();

  // Both skill trees linked
  const ccSkill = join(cwd, '.claude', 'skills', 'helper');
  const agySkill = join(agyGeminiPath(state, 'main'), 'config', 'skills', 'helper');
  assert.ok(lstatSync(ccSkill).isSymbolicLink() && realpathSync(readlinkSync(ccSkill)) === realpathSync(skillDir));
  assert.ok(lstatSync(agySkill).isSymbolicLink());

  // Both .mcp.json (Claude Code) and config/mcp_config.json (agy) present
  assert.equal(existsSync(join(cwd, '.mcp.json')), true);
  assert.equal(existsSync(join(agyGeminiPath(state, 'main'), 'config', 'mcp_config.json')), true);

  // Settings hold both Claude Code (~/...) and agy (/abs...) deny rules and agyLaunchRules
  const settings = JSON.parse(readFileSync(join(cwd, '.claude', 'settings.json'), 'utf8'));
  const deny: string[] = settings.permissions.deny;
  assert.ok(deny.includes('Read(~/mcp-secret.txt)'), 'claude-code rule kept');
  assert.ok(deny.includes(`Read(${join(home, 'mcp-secret.txt')})`), 'agy absolute rule kept');
  assert.ok(deny.includes(`Edit(${join(cwd, 'GEMINI.md')})`), 'agyLaunchRules kept in agy form');
  assert.ok(deny.includes(`Edit(/${join(cwd, 'GEMINI.md')})`), 'agyLaunchRules kept in claude-code form');
  assert.ok(deny.includes('mcp__denied-mcp'));

  // Guard & record list both backends and pass launchCheck
  const guard = readGuard(state, 'main')!;
  const rec = readRecord(cwd)!;
  assert.deepEqual(guard.backends, ['claude-code', 'agy']);
  assert.deepEqual(rec.backends, ['claude-code', 'agy']);
  assert.deepEqual(launchCheck(cfg, 'main', state, home, {}), []);

  // Removing a route backend stops launchCheck until recompiled
  const single = Config.parse({
    profiles: cfg.profiles,
    routes: [cfg.routes[0]],
    capabilities: cfg.capabilities,
  });
  assert.ok(launchCheck(single, 'main', state, home, {}).some((p) => p.includes('compiled for claude-code, agy, not claude-code')));

  // CLAUDE.md does NOT contain the duplicate self prompt on mixed claude-code + agy, only capabilities
  const claudeMd = readFileSync(join(cwd, 'CLAUDE.md'), 'utf8');
  assert.equal(claudeMd.includes(selfPrompt), false);
  assert.equal(claudeMd.includes(SELF_START), true);

  // prepareAgyStart merges opts.system cleanly into a single block inside GEMINI.md and strips denied @imports
  prepareAgyStart(effectiveProfile(cfg.profiles.main, cfg.routes[1]), {
    stateDir: state, name: 'main', geminiDir: agyGeminiPath(state, 'main'), home, system: selfPrompt,
  });
  const geminiMd = readFileSync(join(cwd, AGY_INSTRUCTIONS), 'utf8');
  assert.equal(geminiMd.split(SELF_START).length - 1, 1, 'exactly one self block in GEMINI.md');
  assert.equal(geminiMd.split(SELF_END).length - 1, 1);
  assert.equal(geminiMd.includes(selfPrompt), true);
  assert.equal(geminiMd.includes('Capabilities of this profile'), true);
});

test('jobs: angelia-jobs.yaml loads once per profile and sandboxes every run: job when any chat is sandboxed (M2)', async () => {
  const dir = scratch();
  const cwd = join(dir, 'work');
  const state = join(dir, 'state');
  const home = join(dir, 'home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(cwd, JOBS_FILE), `jobs:
  unboxed_ping:
    every: 1h
    chat: "telegram:1"
    run: "echo unboxed"
  agy_ping:
    every: 1h
    chat: "whatsapp:120363000000000001@g.us"
    run: "echo agy"
  turn_job:
    every: 1d
    chat: "whatsapp:120363000000000001@g.us"
    turn: "status check"
`);
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, `profiles:
  p:
    cwd: ${cwd}
    backend: claude-code
    shell: true
routes:
  - { platform: telegram, chat: "1", profile: p }
  - { platform: whatsapp, chat: "120363000000000001@g.us", profile: p, backend: agy, owners: ["15550000001"] }
telegram: {}
whatsapp: { auth_dir: ${join(dir, 'wa')} }
`);
  const cfg = loadConfig(table);

  // One readJobs call per profile (all 3 jobs, not duplicated per backend)
  const loaded = readJobs(cfg, 'p');
  assert.deepEqual(Object.keys(loaded.jobs), ['unboxed_ping', 'agy_ping', 'turn_job']);

  // installTimers creates one timer per job, and jobsState marks both run jobs (sandboxed): one sandboxed chat sandboxes them all
  const loadedSet = new Set<string>();
  const ctl: Launchctl = {
    load: (l) => { loadedSet.add(l); },
    unload: (l) => { loadedSet.delete(l); },
    loaded: (l) => loadedSet.has(l),
  };
  installTimers(cfg, table, ['p'], { stateDir: state, home }, launchdTimers(state, home, ctl));
  assert.equal(loadedSet.size, 3);
  const { lines } = jobsState(cfg, table, ['p'], { stateDir: state, home }, launchdTimers(state, home, ctl));
  const unboxedLine = lines.find((l) => l.includes('unboxed_ping'))!;
  const agyLine = lines.find((l) => l.includes('agy_ping'))!;
  assert.equal(unboxedLine.includes('(sandboxed)'), true);
  assert.equal(agyLine.includes('(sandboxed)'), true);
  assert.equal(jobSandboxed(effectiveProfile(cfg.profiles.p, cfg.routes[0])), false);
  assert.equal(jobSandboxed(effectiveProfile(cfg.profiles.p, cfg.routes[1])), true);
  assert.equal(profileJobSandboxed(cfg, 'p'), true);

  // A job aimed at the unsandboxed claude chat still runs in the profile's sandbox, never outside:
  // the profile is not compiled here, so the sandbox refuses and nothing runs.
  const sent: [string, string, string][] = [];
  await assert.rejects(runJob(cfg, 'p', 'unboxed_ping', async (k, ch, text) => { sent.push([k, ch, text]); }, { stateDir: state }), /run: jobs do not run/);
  assert.deepEqual(sent, []);

  // A profile with no sandboxed chat runs the job plainly.
  const qcwd = join(dir, 'q');
  mkdirSync(qcwd, { recursive: true });
  writeFileSync(join(qcwd, JOBS_FILE), 'jobs:\n  unboxed_ping:\n    every: 1h\n    chat: "telegram:1"\n    run: "echo unboxed"\n');
  const plain = loadConfigText(`profiles:\n  q: {cwd: ${qcwd}, backend: claude-code, shell: true}\nroutes:\n  - {platform: telegram, chat: "1", profile: q}\n  - {platform: telegram, chat: "2", profile: q, backend: grok}\ntelegram: {}\n`, 'q.yaml');
  assert.equal(profileJobSandboxed(plain, 'q'), false);
  const res = await runJob(plain, 'q', 'unboxed_ping', async (k, ch, text) => { sent.push([k, ch, text]); }, { stateDir: state });
  assert.equal(res, 'ran, sent 7 chars to telegram:1');
  assert.deepEqual(sent, [['send', 'telegram:1', 'unboxed']]);
});

test('route-level agy: agySeedLogin, agySandboxProfile and live Orchestrator + AgyBrain permission handling', async (t) => {
  const dir = scratch();
  const cwd = join(dir, 'work');
  const state = join(dir, 'state');
  const home = join(dir, 'home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(cwd, 'CLAUDE.md'), '# Shared instructions\n');

  // Sign-in seeding works into per-profile gemini dir for route-level agy
  const gdir = agyGeminiDir(state, 'mix');
  const fakeCred = JSON.stringify({ token: { refresh_token: 'fake-refresh-token' } });
  assert.equal(agySeedLogin(gdir, () => fakeCred), true);
  assert.equal(JSON.parse(readFileSync(join(gdir, 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')).token.refresh_token, 'fake-refresh-token');

  // Sandbox rules for route-level agy match profile-level agy rules
  const sb = agySandboxProfile({ mode: 'acceptEdits', cwd, dirs: [cwd], deny: [`Read(${join(home, 'secret')})`], sandbox: true }, gdir, home);
  assert.match(sb, new RegExp(gdir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(sb, /\/secret/);

  // Live Orchestrator + AgyBrain + fake-agy.mjs (sandbox: false so it runs inside outer sandboxes too)
  const prevReadLogin = AgyBrain.readLogin;
  AgyBrain.readLogin = () => undefined;
  t.after(() => { AgyBrain.readLogin = prevReadLogin; });

  const cfg = Config.parse({
    profiles: {
      mix: {
        cwd,
        backend: 'claude-code',
        sandbox: false,
        permissions: { default: 'ask', refuse: ['Bash(rm -rf *)'] },
      },
    },
    routes: [
      { platform: 'telegram', chat: '1', profile: 'mix' },
      { platform: 'whatsapp', chat: '120363000000000009@g.us', profile: 'mix', backend: 'agy', owners: ['15550000009'] },
    ],
    defaults: { max_out_per_min: 1000 },
  });
  const selfText = 'You are the profile "mix" in an Angelia instance.';
  planProfile(cfg, 'mix', { home, stateDir: state, env: {}, self: () => selfText }).apply();

  const sent: string[] = [];
  const o = new Orchestrator(cfg, {
    telegram: { send: async () => {} },
    whatsapp: { send: async (_c, text) => { sent.push(text); } },
  }, {
    stateDir: state,
    bins: { 'claude-code': 'true', agy: FAKE_AGY },
    selfPrompt: () => selfText,
    launchGuard: makeLaunchGuard(cfg, state, () => {}, home),
  });
  t.after(() => o.shutdown());

  const wa = (text: string): Inbound => ({
    platform: 'whatsapp', chat: '120363000000000009@g.us', sender: '15550000009',
    text, isGroup: true, mentioned: true, media: [],
  });
  await o.handle(wa('hello route'));
  assert.match(sent.at(-1)!, /^echo: /);
  assert.equal(o.map.getActive('whatsapp:120363000000000009@g.us')?.backend, 'agy');
  const gem = readFileSync(join(cwd, AGY_INSTRUCTIONS), 'utf8');
  assert.equal(gem.includes(selfText), true);

  // Refuse rule from profile holds on agy route without asking chat (PERM attempts rm -rf /tmp/x)
  const beforeAskCount = sent.length;
  await o.handle(wa('PERM'));
  assert.equal(sent.slice(beforeAskCount).some((s) => s.includes('Reply "yes" or "no"')), false, 'refuse rule blocked rm -rf automatically');
  assert.match(sent.at(-1)!, /refused action/);
  await o.shutdown();

  // Without refuse on rm -rf, PERM asks chat and accepts owner's "yes <id>"
  const askCfg = Config.parse({
    profiles: {
      mix: { cwd, backend: 'claude-code', sandbox: false, permissions: 'ask' },
    },
    routes: cfg.routes,
    defaults: cfg.defaults,
  });
  planProfile(askCfg, 'mix', { home, stateDir: state, env: {}, self: () => selfText }).apply();
  const askSent: string[] = [];
  const o2 = new Orchestrator(askCfg, {
    telegram: { send: async () => {} },
    whatsapp: { send: async (_c, text) => { askSent.push(text); } },
  }, {
    stateDir: state,
    bins: { 'claude-code': 'true', agy: FAKE_AGY },
    selfPrompt: () => selfText,
    launchGuard: makeLaunchGuard(askCfg, state, () => {}, home),
  });
  t.after(() => o2.shutdown());
  const permTurn = o2.handle(wa('PERM'));
  for (let n = 0; n < 100 && !askSent.some((s) => s.includes('Reply "yes" or "no"')); n++) await new Promise((r) => setTimeout(r, 20));
  const askLine = askSent.find((s) => s.includes('Reply "yes" or "no"'));
  assert.ok(askLine, `expected permission prompt, got: ${askSent.join(' | ')}`);
  const reqId = /\(request ([^)]+)\)/.exec(askLine!)?.[1];
  assert.ok(reqId);
  await o2.handle({ ...wa(`yes ${reqId}`), sender: '15550000009' });
  await permTurn;
  assert.equal(askSent.at(-1), 'tool allowed');

  // Test export sees agy replay on route-level agy
  const exported = exportChat(cfg, {
    version: 1,
    chats: { 'whatsapp:120363000000000009@g.us': { active: o.map.getActive('whatsapp:120363000000000009@g.us')!.id, history: o.map.list('whatsapp:120363000000000009@g.us', 10) } },
  }, 'whatsapp:120363000000000009@g.us', {
    agy: new Map([[o.map.getActive('whatsapp:120363000000000009@g.us')!.id, [{ chat: 'whatsapp:120363000000000009@g.us', profile: 'mix', backend: 'agy', session: o.map.getActive('whatsapp:120363000000000009@g.us')!.id, ts: null, role: 'user', text: 'hi' }]]]),
  });
  assert.equal(exported[0].backend, 'agy');
});

test('macOS sandbox-exec works end-to-end for a route-level agy on a claude-code profile', async (t) => {
  if (process.platform !== 'darwin') return t.skip('macOS sandbox-exec test');
  if (process.env.ANGELIA_SANDBOX) return t.skip('cannot nest sandbox-exec inside ANGELIA_SANDBOX');

  const dir = scratch();
  const cwd = join(dir, 'work');
  const state = join(dir, 'state');
  const home = join(dir, 'home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(cwd, 'CLAUDE.md'), '# Shared instructions\n');

  const prevReadLogin = AgyBrain.readLogin;
  AgyBrain.readLogin = () => undefined;
  t.after(() => { AgyBrain.readLogin = prevReadLogin; });

  const cfg = Config.parse({
    profiles: { mix: { cwd, backend: 'claude-code' } },
    routes: [
      { platform: 'telegram', chat: '1', profile: 'mix' },
      { platform: 'whatsapp', chat: '120363000000000008@g.us', profile: 'mix', backend: 'agy', owners: ['15550000008'] },
    ],
    defaults: { max_out_per_min: 1000 },
  });
  planProfile(cfg, 'mix', { home, stateDir: state, env: {}, self: () => 'self' }).apply();

  const sent: string[] = [];
  const o = new Orchestrator(cfg, {
    telegram: { send: async () => {} },
    whatsapp: { send: async (_c, text) => { sent.push(text); } },
  }, { stateDir: state, bins: { 'claude-code': 'true', agy: FAKE_AGY }, selfPrompt: () => 'self' });
  t.after(() => o.shutdown());

  await o.handle({
    platform: 'whatsapp', chat: '120363000000000008@g.us', sender: '15550000008',
    text: 'hello sandboxed route', isGroup: true, mentioned: true, media: [],
  });
  assert.match(sent.at(-1)!, /^echo: /);
});

test('a mixed grok profile notes an owner rule written /path (review L4)', () => {
  const dir = scratch();
  const cwd = join(dir, 'work');
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(/etc/secret)', 'Read(//etc/other)'] } }));
  const cfg = loadConfigText(`profiles:\n  p: {cwd: ${cwd}}\nroutes:\n  - {platform: telegram, chat: "1", profile: p}\n  - {platform: telegram, chat: "2", profile: p, backend: grok}\ntelegram: {}\n`, join(dir, 'routing.yaml'));
  const notes = planProfile(cfg, 'p', { home: join(dir, 'home'), stateDir: join(dir, 'state'), env: {} }).notes;
  const n = notes.find((x) => x.includes('mixes grok'));
  assert.ok(n, notes.join('\n'));
  assert.match(n, /Read\(\/etc\/secret\)/);
  assert.doesNotMatch(n, /other/);
});

test('the instruction view of a profile with a codex chat finds AGENTS.md (review L5)', async () => {
  const { readInstructions, instructionNames } = await import('../src/instance/profile-files.js');
  const dir = scratch();
  writeFileSync(join(dir, 'AGENTS.md'), '# codex\n');
  assert.deepEqual(instructionNames(['claude-code', 'codex']), ['CLAUDE.md', 'AGENTS.md']);
  assert.equal(readInstructions(dir, 'claude-code', () => false).found, false);
  const r = readInstructions(dir, ['claude-code', 'codex'], () => false);
  assert.equal(r.found, true);
  assert.equal(r.file, 'AGENTS.md');
});

test('handoffMode decides by the chat\'s own CLI (review L6)', async () => {
  const { handoffMode, handoffTarget } = await import('../src/core/handoff.js');
  const dir = scratch();
  const cwd = join(dir, 'work');
  mkdirSync(cwd, { recursive: true });
  const cfg = loadConfigText(`profiles:\n  p: {cwd: ${cwd}}\nroutes:\n  - {platform: telegram, chat: "1", profile: p}\n  - {platform: telegram, chat: "2", profile: p, backend: grok}\ntelegram: {}\n`, join(dir, 'routing.yaml'));
  const t = handoffTarget(cfg, cwd);
  assert.equal(handoffMode(cfg, t, 'telegram:1'), 'session');
  assert.equal(handoffMode(cfg, t, 'telegram:2'), 'brief');
});

test('a route that sets only model or effort is free to change and stays on the profile\'s CLI (review L7)', () => {
  const dir = scratch();
  const base = `profiles:\n  p: {cwd: ${dir}, model: opus}\nroutes:\n  - {platform: telegram, chat: "1", profile: p}\ntelegram: {}\n`;
  const cfg = loadConfigText(base, join(dir, 'r.yaml'));
  const tuned = loadConfigText(base.replace('profile: p}', 'profile: p, model: haiku, effort: low}'), join(dir, 'r.yaml'));
  assert.deepEqual(tableChanges(cfg, tuned), [], 'model and effort on a route need no acceptance');
  const e = effectiveProfile(tuned.profiles.p, tuned.routes[0]);
  assert.equal(e.backend, 'claude-code');
  assert.equal(e.model, 'haiku');
  assert.equal(e.effort, 'low');
  assert.deepEqual(profileBackends(tuned, 'p'), ['claude-code']);
});

test('a profile mixing claude-code and grok writes the self text into CLAUDE.md (review M3, known limit in ADR 0019)', () => {
  const dir = scratch();
  const cwd = join(dir, 'work');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'CLAUDE.md'), '# mine\n');
  const cfg = loadConfigText(`profiles:\n  p: {cwd: ${cwd}}\nroutes:\n  - {platform: telegram, chat: "1", profile: p}\n  - {platform: telegram, chat: "2", profile: p, backend: grok}\ntelegram: {}\n`, join(dir, 'routing.yaml'));
  planProfile(cfg, 'p', { home: join(dir, 'home'), stateDir: join(dir, 'state'), env: {}, self: () => 'SELF-TEXT-MARK' }).apply();
  assert.match(readFileSync(join(cwd, 'CLAUDE.md'), 'utf8'), /SELF-TEXT-MARK/, 'grok needs it there; Claude chats also get it on argv');
});

test('compile notes when a sandboxed route makes an unsandboxed profile\'s run: jobs sandboxed (review L-d)', () => {
  const dir = scratch();
  const cwd = join(dir, 'work');
  mkdirSync(cwd, { recursive: true });
  const cfg = loadConfigText(`profiles:\n  p: {cwd: ${cwd}}\nroutes:\n  - {platform: telegram, chat: "1", profile: p}\n  - {platform: telegram, chat: "2", profile: p, backend: pi}\ntelegram: {}\n`, join(dir, 'routing.yaml'));
  const notes = planProfile(cfg, 'p', { home: join(dir, 'home'), stateDir: join(dir, 'state'), env: {} }).notes;
  assert.ok(notes.some((n) => /runs a sandboxed agent \(pi\).*job sandbox, which is macOS only/.test(n)), notes.join('\n'));
  const plain = loadConfigText(`profiles:\n  p: {cwd: ${cwd}}\nroutes:\n  - {platform: telegram, chat: "1", profile: p}\ntelegram: {}\n`, join(dir, 'routing.yaml'));
  assert.ok(!planProfile(plain, 'p', { home: join(dir, 'home'), stateDir: join(dir, 'state'), env: {} }).notes.some((n) => n.includes('job sandbox')));
});
