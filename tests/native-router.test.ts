import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  agyOrchestratorAlias,
  agyOrchestrators,
  catalogAutoModels,
  effectiveRouterModel,
  isAgyOrchestrator,
  isNativeRouterActive,
  parseClaudeRouterSpec,
  resolveAgyOrchestratorChoice,
  resolveAgyRouterModel,
  resolveCatalogAutoModel,
  resolveClaudeRouter,
} from '../src/brain/native-router.js';
import { agyModel, claudeArgv, claudeTerminalLine, claudeTuiArgv, grokArgv, piArgv, tuiSettings } from '../src/brain/argv.js';
import { claudeAskArgv, codexAskArgv, grokAskArgv, piAskArgv } from '../src/brain/ask.js';
import { PluginRegistry } from '../src/plugin/registry.js';
import { parseAgyModels, type Catalog } from '../src/brain/catalog.js';
import { TuiBrain } from '../src/brain/tui.js';
import { parseCommand, COMMANDS, HELP } from '../src/core/commands.js';
import { OWNER_COMMANDS } from '../src/core/router/gate.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { effectiveProfile, Config } from '../src/instance/config/schema.js';
import { configWarnings, loadConfig } from '../src/instance/config/load.js';
import { tableChanges, writeAccepted } from '../src/instance/accepted.js';
import { switchBackend } from '../src/instance/switch-backend.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(here, 'fake-claude.mjs');
const FAKE_AGY = join(here, 'fake-agy.mjs');
const FAKE_TMUX_BIN = join(here, 'fake-claude.mjs');

const AGY_PRO_CATALOG: Catalog = {
  models: [
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
    { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
  ],
  efforts: ['low', 'medium', 'high', 'xhigh'],
  anyModel: false,
};

const AGY_FREE_CATALOG: Catalog = {
  models: [
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
  ],
  efforts: ['low', 'medium', 'high', 'xhigh'],
  anyModel: false,
};

test('native-router pure logic: Claude Code Advisor parsing and resolution', () => {
  assert.deepEqual(resolveClaudeRouter('opus', undefined), { model: 'opus', advisor: undefined, active: false });
  assert.deepEqual(resolveClaudeRouter('opus', false), { model: 'opus', advisor: '', active: false });
  assert.deepEqual(resolveClaudeRouter(undefined, true), { model: 'sonnet', advisor: 'opus', active: true });
  assert.deepEqual(resolveClaudeRouter('opus', true), { model: 'sonnet', advisor: 'opus', active: true });
  assert.deepEqual(resolveClaudeRouter('sonnet', true), { model: 'sonnet', advisor: 'opus', active: true });
  assert.deepEqual(resolveClaudeRouter('haiku', true), { model: 'haiku', advisor: 'opus', active: true });

  assert.deepEqual(resolveClaudeRouter('opus', 'opus'), { model: 'sonnet', advisor: 'opus', active: true });
  assert.deepEqual(resolveClaudeRouter('sonnet', 'opus'), { model: 'sonnet', advisor: 'opus', active: true });
  assert.deepEqual(resolveClaudeRouter('opus', 'fable'), { model: 'opus', advisor: 'fable', active: true });
  assert.deepEqual(resolveClaudeRouter('fable', 'fable'), { model: 'sonnet', advisor: 'fable', active: true });
  assert.deepEqual(resolveClaudeRouter('opus', 'sonnet'), { model: 'haiku', advisor: 'sonnet', active: true });
  assert.deepEqual(resolveClaudeRouter(undefined, 'sonnet+opus'), { model: 'sonnet', advisor: 'opus', active: true });
  assert.deepEqual(resolveClaudeRouter('opus', 'haiku+opus'), { model: 'haiku', advisor: 'opus', active: true });
  assert.deepEqual(resolveClaudeRouter('sonnet', 'opus+fable'), { model: 'opus', advisor: 'fable', active: true });

  assert.deepEqual(parseClaudeRouterSpec('OPUS'), { advisor: 'opus' });
  assert.deepEqual(parseClaudeRouterSpec('Sonnet+Opus'), { main: 'sonnet', advisor: 'opus' });
  assert.ok('error' in parseClaudeRouterSpec('haiku'));
  assert.ok('error' in parseClaudeRouterSpec('opus+sonnet'));
  assert.ok('error' in parseClaudeRouterSpec('neon'));
  assert.ok('error' in parseClaudeRouterSpec('a+b+c'));
});

test('native-router pure logic: agy Orchestrator & dynamic catalog auto detection', () => {
  assert.equal(isAgyOrchestrator('gemini-pro-orchestrator-neon'), true);
  assert.equal(isAgyOrchestrator('gemini-pro-orchestrator'), true);
  assert.equal(isAgyOrchestrator('gemini-4-hydrogen'), false);

  assert.equal(agyOrchestratorAlias({ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }), 'neon');
  assert.equal(agyOrchestratorAlias({ id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' }), 'carbon');
  assert.equal(agyOrchestratorAlias({ id: 'gemini-pro-orchestrator' }), 'carbon');
  assert.equal(agyOrchestratorAlias({ id: 'gemini-pro-orchestrator-argon' }), 'argon');

  assert.deepEqual(agyOrchestrators(AGY_PRO_CATALOG).map((o) => o.alias), ['neon', 'carbon', 'argon']);
  assert.deepEqual(resolveAgyOrchestratorChoice(true, AGY_PRO_CATALOG), { id: 'gemini-pro-orchestrator-neon', alias: 'neon' });
  assert.deepEqual(resolveAgyOrchestratorChoice('carbon', AGY_PRO_CATALOG), { id: 'gemini-pro-orchestrator', alias: 'carbon' });
  assert.ok('error' in resolveAgyOrchestratorChoice(true, AGY_FREE_CATALOG));
  assert.ok('error' in resolveAgyOrchestratorChoice('unknown', AGY_PRO_CATALOG));

  assert.equal(resolveAgyRouterModel('gemini-4-hydrogen', true, ['gemini-pro-orchestrator']), 'gemini-pro-orchestrator');
  assert.equal(resolveAgyRouterModel('gemini-4-hydrogen', 'argon', ['gemini-pro-orchestrator-argon']), 'gemini-pro-orchestrator-argon');
  assert.equal(resolveAgyRouterModel('gemini-4-hydrogen', false, ['gemini-pro-orchestrator']), 'gemini-4-hydrogen');
  assert.equal(resolveAgyRouterModel('gemini-4-hydrogen', 'neon', ['gemini-4-hydrogen']), 'gemini-4-hydrogen');

  // isNativeRouterActive and effectiveRouterModel reflect resolved state, not raw router flags.
  assert.equal(isNativeRouterActive({ backend: 'codex', model: 'gpt-6', router: true }), false);
  assert.equal(isNativeRouterActive({ backend: 'grok', model: 'grok-4.6', router: 'auto' }), true);
  assert.equal(effectiveRouterModel({ backend: 'grok', model: 'grok-4.6', router: 'auto' }), 'auto');
  assert.equal(isNativeRouterActive({ backend: 'claude-code', model: 'opus', router: 'opus[1m]' }), false);
  assert.equal(isNativeRouterActive({ backend: 'claude-code', model: 'opus', router: 'haiku' }), false);
  assert.equal(isNativeRouterActive({ backend: 'claude-code', model: 'opus', router: true }), true);
  assert.equal(effectiveRouterModel({ backend: 'claude-code', model: 'opus', router: true }), 'sonnet');
  assert.equal(isNativeRouterActive({ backend: 'agy', model: 'gemini-4-hydrogen', router: true }, ['gemini-4-hydrogen']), false);
  assert.equal(effectiveRouterModel({ backend: 'agy', model: 'gemini-4-hydrogen', router: 'neon' }, ['gemini-4-hydrogen']), 'gemini-4-hydrogen');
  assert.equal(isNativeRouterActive({ backend: 'agy', model: 'gemini-4-hydrogen', router: true }, ['gemini-4-hydrogen', 'gemini-pro-orchestrator']), true);
  assert.equal(effectiveRouterModel({ backend: 'agy', model: 'gemini-4-hydrogen', router: true }, ['gemini-4-hydrogen', 'gemini-pro-orchestrator']), 'gemini-pro-orchestrator');

  // Dynamic catalog auto/router detection for Codex, Grok, pi.
  const emptyCodex: Catalog = { models: [{ id: 'gpt-6-luna', isDefault: true }], efforts: ['low', 'high'], anyModel: false };
  assert.equal(catalogAutoModels(emptyCodex).length, 0);
  assert.ok('error' in resolveCatalogAutoModel(true, emptyCodex, 'codex'));

  const autoGrok: Catalog = { models: [{ id: 'grok-4.6', isDefault: true }, { id: 'auto' }, { id: 'auto-balance' }], efforts: ['low', 'high'], anyModel: false };
  assert.deepEqual(catalogAutoModels(autoGrok).map((m) => m.id), ['auto', 'auto-balance']);
  assert.deepEqual(resolveCatalogAutoModel(true, autoGrok, 'grok'), { id: 'auto' });
  assert.deepEqual(resolveCatalogAutoModel('auto-balance', autoGrok, 'grok'), { id: 'auto-balance' });
  assert.ok('error' in resolveCatalogAutoModel('nope', autoGrok, 'grok'));

  // Parse real `agy models` shape with Orchestrators.
  const parsed = parseAgyModels([
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    'gemini-pro-orchestrator-argon\tOrchestrator (Argon)',
  ].join('\n'));
  assert.deepEqual(
    agyOrchestrators({ models: parsed, efforts: ['low', 'high'], anyModel: false }).map((o) => [o.alias, o.id]),
    [
      ['neon', 'gemini-pro-orchestrator-neon'],
      ['carbon', 'gemini-pro-orchestrator'],
      ['argon', 'gemini-pro-orchestrator-argon'],
    ],
  );
});

test('argv, settings, fingerprint, and agyModel respect native router without leaking URLs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-native-argv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mcpDir = join(dir, 'prof');
  mkdirSync(mcpDir, { recursive: true });
  const mcpSettingsFile = join(dir, 'launch.json');
  const mcp = { args: [], settings: { deniedMcpServers: [{ serverUrl: 'https://secret-connector.example/*' }] } };
  writeFileSync(mcpSettingsFile, JSON.stringify(mcp.settings), { mode: 0o600 });

  const base = Config.parse({ profiles: { p: { cwd: mcpDir, model: 'opus' } }, routes: [] }).profiles.p;
  const sess = { id: '12345678-1234-1234-1234-1234567890ab', started: false };

  // Print mode with router unset uses settingsFile directly.
  const plainArgv = claudeArgv(base, sess, 'claude', undefined, mcp, mcpSettingsFile);
  assert.equal(plainArgv[plainArgv.indexOf('--settings') + 1], mcpSettingsFile);
  assert.equal(plainArgv[plainArgv.indexOf('--model') + 1], 'opus');

  // Print mode with router: 'sonnet+opus' writes 0600 .print.json and keeps secret connector URL out of argv.
  const routedArgv = claudeArgv({ ...base, router: 'sonnet+opus' }, sess, 'claude', undefined, mcp, mcpSettingsFile);
  assert.equal(routedArgv[routedArgv.indexOf('--model') + 1], 'sonnet');
  const outSettingsPath = routedArgv[routedArgv.indexOf('--settings') + 1];
  assert.match(outSettingsPath, /\.12345678\.print\.json$/);
  assert.equal(statSync(outSettingsPath).mode & 0o777, 0o600);
  const outJson = JSON.parse(readFileSync(outSettingsPath, 'utf8')) as Record<string, unknown>;
  assert.equal(outJson.advisorModel, 'opus');
  assert.deepEqual(outJson.deniedMcpServers, mcp.settings.deniedMcpServers);
  assert.equal(routedArgv.some((x) => x.includes('secret-connector.example')), false);

  // Print mode with router: false emits empty advisorModel string to override user settings.
  const offArgv = claudeArgv({ ...base, router: false }, sess, 'claude', undefined, { args: [], settings: {} });
  assert.equal(offArgv[offArgv.indexOf('--model') + 1], 'opus');
  assert.deepEqual(JSON.parse(offArgv[offArgv.indexOf('--settings') + 1]), { advisorModel: '' });

  // TUI settings + argv + terminal line (writes 0600 .terminal.json and never leaks connector URLs).
  const ts = tuiSettings({ ...base, router: 'sonnet+opus' }, { hooks: {} }, mcp);
  assert.equal(ts.advisorModel, 'opus');
  const tuiArgs = claudeTuiArgv({ ...base, router: 'sonnet+opus' }, sess, 'claude', '/tmp/s.json', 'rc-name', undefined, mcp);
  assert.equal(tuiArgs[tuiArgs.indexOf('--model') + 1], 'sonnet');
  const termLine = claudeTerminalLine({ ...base, router: 'sonnet+opus' }, sess.id, dir, { mcp, settingsFile: mcpSettingsFile });
  assert.match(termLine, /--model sonnet/);
  assert.match(termLine, /\.12345678\.terminal\.json/);
  assert.equal(termLine.includes('secret-connector.example'), false);
  const termPathMatch = /--settings\s+(\S+)/.exec(termLine);
  assert.ok(termPathMatch);
  const termDiskPath = termPathMatch[1].replace(/^~\//, `${dir}/`);
  assert.equal(statSync(termDiskPath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(termDiskPath, 'utf8')), { deniedMcpServers: mcp.settings.deniedMcpServers, advisorModel: 'opus' });

  const termOffLine = claudeTerminalLine({ ...base, router: false }, sess.id, dir, { mcp, settingsFile: mcpSettingsFile });
  assert.equal(termOffLine.includes('secret-connector.example'), false);
  const termOffPath = /--settings\s+(\S+)/.exec(termOffLine)?.[1]?.replace(/^~\//, `${dir}/`);
  assert.ok(termOffPath);
  assert.deepEqual(JSON.parse(readFileSync(termOffPath, 'utf8')), { deniedMcpServers: mcp.settings.deniedMcpServers, advisorModel: '' });

  // Custom extra.printSettingsFile atomic path + fail-closed when dir is unwritable.
  const customPrintPath = join(dir, 'launch.custom.print.json');
  const customArgv = claudeArgv({ ...base, router: 'sonnet+opus' }, sess, 'claude', undefined, mcp, mcpSettingsFile, { printSettingsFile: customPrintPath });
  assert.equal(customArgv[customArgv.indexOf('--settings') + 1], customPrintPath);
  assert.equal(statSync(customPrintPath).mode & 0o777, 0o600);
  if (process.getuid?.() !== 0) {
    const lockedDir = join(dir, 'locked');
    mkdirSync(lockedDir, { mode: 0o700 });
    const lockedSettings = join(lockedDir, 'launch.json');
    writeFileSync(lockedSettings, JSON.stringify(mcp.settings), { mode: 0o600 });
    chmodSync(lockedDir, 0o500);
    try {
      assert.throws(() => claudeArgv({ ...base, router: 'sonnet+opus' }, sess, 'claude', undefined, mcp, lockedSettings));
    } finally {
      chmodSync(lockedDir, 0o700);
    }
  }

  // angelia ask inherits native router settings across backends.
  const askOn = claudeAskArgv({ ...base, router: 'sonnet+opus' }, undefined, 'claude');
  assert.equal(askOn[askOn.indexOf('--model') + 1], 'sonnet');
  assert.deepEqual(JSON.parse(askOn[askOn.indexOf('--settings') + 1]), { disableAllHooks: true, advisorModel: 'opus' });
  const askOff = claudeAskArgv({ ...base, router: false }, undefined, 'claude');
  assert.deepEqual(JSON.parse(askOff[askOff.indexOf('--settings') + 1]), { disableAllHooks: true, advisorModel: '' });
  const askDefault = claudeAskArgv({ ...base, router: undefined }, undefined, 'claude');
  assert.deepEqual(JSON.parse(askDefault[askDefault.indexOf('--settings') + 1]), { disableAllHooks: true });
  const cAsk = codexAskArgv(Config.parse({ profiles: { c: { cwd: mcpDir, backend: 'codex', model: 'gpt-6', router: 'auto' } }, routes: [] }).profiles.c, undefined, 'codex', undefined, [], join(dir, 'ans.txt'));
  assert.equal(cAsk[cAsk.indexOf('-m') + 1], 'auto');
  const pAsk = piAskArgv(Config.parse({ profiles: { p: { cwd: mcpDir, backend: 'pi', model: 'p/m', router: 'auto' } }, routes: [] }).profiles.p, undefined, 'pi', undefined, join(dir, 'gate.js'));
  assert.equal(pAsk[pAsk.indexOf('--model') + 1], 'auto');
  const gAsk = grokAskArgv(Config.parse({ profiles: { g: { cwd: mcpDir, backend: 'grok', model: 'g-1', router: 'auto' } }, routes: [] }).profiles.g, undefined, 'f1', 'grok', join(dir, 'p.txt'), join(dir, 'ghome'));
  assert.equal(gAsk[gAsk.indexOf('-m') + 1], 'auto');

  // TuiBrain fingerprint unchanged when router unset, changes when router set.
  const bPlain = new TuiBrain(base, sess, { stateDir: dir, bin: FAKE_TMUX_BIN });
  const bRouted = new TuiBrain({ ...base, router: 'sonnet+opus' }, sess, { stateDir: dir, bin: FAKE_TMUX_BIN });
  const bOff = new TuiBrain({ ...base, router: false }, sess, { stateDir: dir, bin: FAKE_TMUX_BIN });
  const fp = (b: TuiBrain) => (b as unknown as { fingerprint(r: boolean): string }).fingerprint(false);
  assert.notEqual(fp(bPlain), fp(bRouted));
  assert.notEqual(fp(bPlain), fp(bOff));

  // agyModel bug fix: effort never appends -high to Orchestrator IDs.
  const agyProf = Config.parse({ profiles: { a: { cwd: mcpDir, backend: 'agy', model: 'gemini-pro-orchestrator-neon', effort: 'high' } }, routes: [] }).profiles.a;
  assert.equal(agyModel(agyProf), 'gemini-pro-orchestrator-neon');
  assert.equal(agyModel({ ...agyProf, model: 'gemini-4-hydrogen', router: true }, ['gemini-pro-orchestrator']), 'gemini-pro-orchestrator');
  assert.equal(agyModel({ ...agyProf, model: 'gemini-4-hydrogen', router: 'carbon' }), 'gemini-pro-orchestrator');

  // grokArgv and piArgv pass auto router models when set, ignore router: true.
  const grokProf = Config.parse({ profiles: { g: { cwd: mcpDir, backend: 'grok', model: 'grok-4.6', router: 'auto' } }, routes: [] }).profiles.g;
  assert.deepEqual(grokArgv(grokProf), ['grok', '--permission-mode', 'acceptEdits', 'agent', '-m', 'auto', 'stdio']);
  const piProf = Config.parse({ profiles: { x: { cwd: mcpDir, backend: 'pi', model: 'p/m', router: true } }, routes: [] }).profiles.x;
  const pa = piArgv(piProf, sess);
  assert.equal(pa[pa.indexOf('--model') + 1], 'p/m');
});

test('parseCommand and COMMANDS cover /router cleanly', () => {
  assert.deepEqual(parseCommand('/router'), { name: 'router', value: undefined });
  assert.deepEqual(parseCommand('/router@mybot'), { name: 'router', value: undefined });
  assert.deepEqual(parseCommand('/router on'), { name: 'router', value: 'on' });
  assert.deepEqual(parseCommand('/router off'), { name: 'router', value: 'off' });
  assert.deepEqual(parseCommand('/router default'), { name: 'router', value: 'default' });
  assert.deepEqual(parseCommand('/router sonnet+opus'), { name: 'router', value: 'sonnet+opus' });
  assert.deepEqual(parseCommand('/router sonnet opus'), { name: 'router', value: 'sonnet opus' });
  assert.equal(parseCommand('/routerx'), null);
  assert.ok(OWNER_COMMANDS.has('router'));
  assert.ok(COMMANDS.some((c) => c.command === 'router'));
  assert.match(HELP, /\/router /);
});

test('Orchestrator /router on Claude Code: status, on, off, pairs, /model interaction, /status, and real argv', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-native-cc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'prof');
  mkdirSync(cwd, { recursive: true });

  const cfg = Config.parse({
    profiles: { work: { cwd, backend: 'claude-code', model: 'opus' } },
    routes: [{ platform: 'whatsapp', chat: '1@g.us', profile: 'work', owners: ['owner1'], allow_from: ['*'], mention: 'any' }],
    defaults: { max_out_per_min: 1000 },
  });
  const sent: string[] = [];
  const o = new Orchestrator(
    cfg,
    { whatsapp: { send: async (_c, text) => { sent.push(text); } } },
    { stateDir: dir, bins: { 'claude-code': FAKE_CLAUDE }, env: { ...process.env, FAKE_CLAUDE_ECHO_ARGV: '1' } },
  );
  t.after(() => o.shutdown());

  const msg = (text: string, sender = 'owner1'): Inbound => ({
    platform: 'whatsapp', chat: '1@g.us', sender, text, isGroup: true, mentioned: true, media: [],
  });

  // Group non-owner refused.
  await o.handle(msg('/router on', 'guest'));
  assert.match(sent.at(-1)!, /owner/i);

  // Status when off.
  await o.handle(msg('/router'));
  assert.match(sent.at(-1)!, /Router: off \(default\)/);

  // /router on on opus profile switches main to sonnet + opus advisor.
  await o.handle(msg('/router on'));
  assert.match(sent.at(-1)!, /sonnet \+ opus advisor/);
  await o.handle(msg('/model'));
  assert.match(sent.at(-1)!, /Model: sonnet \(advisor: opus, via \/router\)/);
  await o.handle(msg('/status'));
  assert.match(sent.at(-1)!, /router sonnet\+opus/);

  // Real spawned fake-claude receives --model sonnet and advisorModel: opus.
  await o.handle(msg('hello'));
  assert.match(sent.at(-1)!, /--model sonnet/);
  assert.match(sent.at(-1)!, /"advisorModel":"opus"/);

  // /model haiku keeps advisor opus and updates reply.
  await o.handle(msg('/model haiku'));
  assert.match(sent.at(-1)!, /model set to haiku for this session\. \(router advisor stays opus\)/);
  await o.handle(msg('after haiku'));
  assert.match(sent.at(-1)!, /--model haiku/);
  assert.match(sent.at(-1)!, /"advisorModel":"opus"/);

  // /model fable disables incompatible opus advisor cleanly.
  await o.handle(msg('/model fable'));
  assert.match(sent.at(-1)!, /router turned off: opus cannot advise fable/);
  await o.handle(msg('/router'));
  assert.match(sent.at(-1)!, /Router: off/);

  // Two-word form `/router sonnet opus` works too.
  await o.handle(msg('/router sonnet opus'));
  assert.match(sent.at(-1)!, /sonnet \+ opus advisor/);

  // /router off restores base model (fable) and emits advisorModel: "".
  await o.handle(msg('/router off'));
  assert.match(sent.at(-1)!, /router off for this session \(model back to fable\)/);
  await o.handle(msg('after off'));
  assert.match(sent.at(-1)!, /--model fable/);
  assert.match(sent.at(-1)!, /"advisorModel":""/);

  // /router default clears session override.
  await o.handle(msg('/router default'));
  assert.match(sent.at(-1)!, /router back to the profile default\./);
  await o.handle(msg('after default'));
  assert.doesNotMatch(sent.at(-1)!, /advisorModel/);

  // /model sonnet[1m] keeps opus advisor, while /model opusplan turns incompatible advisor off cleanly.
  await o.handle(msg('/router on'));
  await o.handle(msg('/model sonnet[1m]'));
  assert.match(sent.at(-1)!, /router advisor stays opus/);
  await o.handle(msg('after 1m'));
  assert.match(sent.at(-1)!, /--model sonnet\[1m\]/);
  assert.match(sent.at(-1)!, /"advisorModel":"opus"/);

  await o.handle(msg('/model opusplan'));
  assert.match(sent.at(-1)!, /router turned off: opus cannot be paired with opusplan/);
  await o.handle(msg('/router'));
  assert.match(sent.at(-1)!, /Router: off/);

  // /new clears router and /resume restores previous session's router.
  await o.handle(msg('/router sonnet+opus'));
  o.map.getActive('whatsapp:1@g.us')!.last_used_at = new Date(Date.now() - 60_000).toISOString(); // /resume sorts by last use: two sessions of one millisecond have no order
  await o.handle(msg('/new'));
  await o.handle(msg('/router'));
  assert.match(sent.at(-1)!, /Router: off/);
  await o.handle(msg('/resume 2'));
  await o.handle(msg('/router'));
  assert.match(sent.at(-1)!, /main: sonnet, advisor: opus/);
});

test('Orchestrator /router on agy: live ACP switch without restart, /effort guard, /router off, and Free account refusal', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-native-agy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'prof');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'CLAUDE.md'), '# test\n');

  const cfg = Config.parse({
    profiles: { a: { cwd, backend: 'agy', sandbox: false, model: 'gemini-4-hydrogen', effort: 'high' } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'a' }],
    defaults: { max_out_per_min: 1000 },
  });
  const sent: string[] = [];
  const o = new Orchestrator(
    cfg,
    { telegram: { send: async (_c, text) => { sent.push(text); } } },
    {
      stateDir: dir,
      bins: { agy: FAKE_AGY },
      env: { ...process.env, FAKE_AGY_ORCHESTRATORS: '1' },
      catalog: async () => AGY_PRO_CATALOG,
    },
  );
  t.after(() => o.shutdown());

  const dm = (text: string): Inbound => ({
    platform: 'telegram', chat: '1', sender: '1', text, isGroup: false, mentioned: false, media: [],
  });

  // Start warm agy brain and record its instance/session.
  await o.handle(dm('MODEL?'));
  assert.equal(sent.at(-1), 'model gemini-4-hydrogen-high');
  const firstBrain = (o as unknown as { pool: { brains: Map<string, unknown> } }).pool.brains.get('telegram:1');
  assert.ok(firstBrain);

  // /router lists Orchestrators; /router on switches live via ACP without replacing Brain instance.
  await o.handle(dm('/router'));
  assert.match(sent.at(-1)!, /neon \(gemini-pro-orchestrator-neon\)/);
  await o.handle(dm('/router on'));
  assert.match(sent.at(-1)!, /Antigravity Orchestrator \(neon: gemini-pro-orchestrator-neon\)/);
  const secondBrain = (o as unknown as { pool: { brains: Map<string, unknown> } }).pool.brains.get('telegram:1');
  assert.equal(secondBrain, firstBrain, 'agy switched live via ACP without respawning');
  await o.handle(dm('MODEL?'));
  assert.equal(sent.at(-1), 'model gemini-pro-orchestrator-neon');

  // /effort is cleanly rejected while Orchestrator is active.
  await o.handle(dm('/effort high'));
  assert.match(sent.at(-1)!, /Effort does not apply to Antigravity Orchestrator/);

  // /router carbon switches live to gemini-pro-orchestrator.
  await o.handle(dm('/router carbon'));
  assert.match(sent.at(-1)!, /carbon: gemini-pro-orchestrator/);
  await o.handle(dm('MODEL?'));
  assert.equal(sent.at(-1), 'model gemini-pro-orchestrator');

  // /router off restores default model live.
  await o.handle(dm('/router off'));
  assert.match(sent.at(-1)!, /router off for this session \(model back to gemini-4-hydrogen\)/);
  await o.handle(dm('MODEL?'));
  assert.equal(sent.at(-1), 'model gemini-4-hydrogen-high');

  // Effort suffix on an agy Orchestrator is refused cleanly.
  await o.handle(dm('/model gemini-pro-orchestrator-neon-high'));
  assert.match(sent.at(-1)!, /Effort does not apply to Antigravity Orchestrator/);

  // Switching to another Orchestrator via /model updates /router rather than being shadowed; /model gemini-4-neon clears active /router override.
  await o.handle(dm('/router neon'));
  await o.handle(dm('/model gemini-pro-orchestrator-argon'));
  await o.handle(dm('/router'));
  assert.match(sent.at(-1)!, /gemini-pro-orchestrator-argon/);
  await o.handle(dm('/model gemini-4-neon'));
  await o.handle(dm('/router'));
  assert.match(sent.at(-1)!, /Router: off/);

  // Account without Orchestrators returns clear message (fresh Orchestrator without cached catalog / live Pro brain).
  const dirFree = mkdtempSync(join(tmpdir(), 'angelia-native-agy-free-'));
  t.after(() => rmSync(dirFree, { recursive: true, force: true }));
  const sentFree: string[] = [];
  const oFree = new Orchestrator(
    cfg,
    { telegram: { send: async (_c, text) => { sentFree.push(text); } } },
    { stateDir: dirFree, bins: { agy: FAKE_AGY }, catalog: async () => AGY_FREE_CATALOG },
  );
  t.after(() => oFree.shutdown());
  await oFree.handle(dm('/router on'));
  assert.match(sentFree.at(-1)!, /no Orchestrator models/);

  // Account without Orchestrators + table router: true reports unavailable in /router status (not "on").
  const dirFreeCfg = mkdtempSync(join(tmpdir(), 'angelia-native-agy-freecfg-'));
  t.after(() => rmSync(dirFreeCfg, { recursive: true, force: true }));
  const sentFreeCfg: string[] = [];
  const cfgFreeOn = Config.parse({
    profiles: { a: { cwd, backend: 'agy', sandbox: false, model: 'gemini-4-hydrogen', router: true } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'a' }],
    defaults: { max_out_per_min: 1000 },
  });
  const oFreeCfg = new Orchestrator(
    cfgFreeOn,
    { telegram: { send: async (_c, text) => { sentFreeCfg.push(text); } } },
    { stateDir: dirFreeCfg, bins: { agy: FAKE_AGY }, catalog: async () => AGY_FREE_CATALOG },
  );
  t.after(() => oFreeCfg.shutdown());
  await oFreeCfg.handle(dm('/router'));
  assert.match(sentFreeCfg.at(-1)!, /unavailable on this Antigravity account/);
  assert.doesNotMatch(sentFreeCfg.at(-1)!, /Router: on/);
});

test('Orchestrator /router on codex, grok, pi: clear unsupported reply and dynamic auto activation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-native-other-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'prof');
  mkdirSync(cwd, { recursive: true });

  const cfg = Config.parse({
    profiles: {
      c: { cwd, backend: 'codex' },
      g: { cwd, backend: 'grok' },
      p: { cwd, backend: 'pi' },
    },
    routes: [
      { platform: 'telegram', chat: 1, profile: 'c' },
      { platform: 'telegram', chat: 2, profile: 'g' },
      { platform: 'telegram', chat: 3, profile: 'p' },
    ],
    defaults: { max_out_per_min: 1000 },
  });
  const sent: string[] = [];
  const o = new Orchestrator(
    cfg,
    { telegram: { send: async (_c, text) => { sent.push(text); } } },
    {
      stateDir: dir,
      bins: { codex: '/bin/true', grok: '/bin/true', pi: '/bin/true' },
      catalog: async (b) => ({
        models: [{ id: `${b}-base`, isDefault: true }],
        efforts: ['low', 'high'],
        anyModel: false,
      }),
    },
  );
  t.after(() => o.shutdown());

  for (const [chat, label] of [['1', 'Codex'], ['2', 'Grok Build'], ['3', 'pi']] as const) {
    await o.handle({ platform: 'telegram', chat, sender: '1', text: '/router on', isGroup: false, mentioned: false, media: [] });
    assert.match(sent.at(-1)!, new RegExp(`${label} has no native model router`));
  }

  // Fresh Orchestrator whose catalog dynamically exposes `auto` activates it.
  const dirAuto = mkdtempSync(join(tmpdir(), 'angelia-native-auto-'));
  t.after(() => rmSync(dirAuto, { recursive: true, force: true }));
  const sentAuto: string[] = [];
  const oAuto = new Orchestrator(
    cfg,
    { telegram: { send: async (_c, text) => { sentAuto.push(text); } } },
    {
      stateDir: dirAuto,
      bins: { codex: '/bin/true', grok: '/bin/true', pi: '/bin/true' },
      catalog: async () => ({
        models: [{ id: 'base', isDefault: true }, { id: 'auto' }],
        efforts: ['low', 'high'],
        anyModel: false,
      }),
    },
  );
  t.after(() => oAuto.shutdown());
  await oAuto.handle({ platform: 'telegram', chat: '2', sender: '1', text: '/router on', isGroup: false, mentioned: false, media: [] });
  assert.match(sentAuto.at(-1)!, /router set to Grok Build native auto for this session\./);
});

test('routing.yaml router: schema, accepted free field, effectiveProfile, switchBackend, and warnings', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-native-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'prof');
  mkdirSync(cwd, { recursive: true });
  const table = join(dir, 'routing.yaml');

  writeFileSync(
    table,
    [
      'telegram: { token_env: TG }',
      'profiles:',
      `  a: { cwd: ${JSON.stringify(cwd)}, backend: claude-code, model: opus, router: sonnet+opus }`,
      'routes:',
      '  - { platform: telegram, chat: 1, profile: a }',
      '  - { platform: telegram, chat: 2, profile: a, router: false }',
      '',
    ].join('\n'),
  );

  const cfg1 = loadConfig(table);
  assert.equal(cfg1.profiles.a.router, 'sonnet+opus');
  assert.equal(effectiveProfile(cfg1.profiles.a, cfg1.routes[1]).router, false);
  assert.deepEqual(configWarnings(cfg1), []);
  writeAccepted(cfg1, dir);

  // Changing `router:` on profile or route requires no /restart confirm (free field in accepted.ts).
  writeFileSync(
    table,
    readFileSync(table, 'utf8').replace('router: sonnet+opus', 'router: fable').replace('router: false', 'router: haiku+opus'),
  );
  const cfg2 = loadConfig(table);
  assert.deepEqual(tableChanges(cfg1, cfg2), []);

  // switchBackend saves router under backends.<cli>.router and restores it on return.
  const sw1 = switchBackend({ table, cfg: cfg2, profile: 'a', backend: 'agy', instance: dir });
  assert.ok(sw1.removed.some((x) => x.includes('router: fable')));
  assert.equal(cfg2.profiles.a.router, undefined);
  assert.equal(cfg2.profiles.a.backends?.['claude-code']?.router, 'fable');

  const sw2 = switchBackend({ table, cfg: cfg2, profile: 'a', backend: 'claude-code', instance: dir });
  assert.ok(sw2.restored.some((x) => x.includes('router: fable')));
  assert.equal(cfg2.profiles.a.router, 'fable');

  // Config warnings catch incompatible router: settings.
  const bad = Config.parse({
    profiles: {
      c: { cwd, backend: 'claude-code', router: 'haiku' },
      x: { cwd, backend: 'codex', router: true },
    },
    routes: [
      { platform: 'telegram', chat: 1, profile: 'c' },
      { platform: 'telegram', chat: 2, profile: 'x' },
    ],
    telegram: {},
  });
  const w = configWarnings(bad);
  assert.ok(w.some((l) => l.includes('profiles.c') && l.includes('haiku')));
  assert.ok(w.some((l) => l.includes('profiles.x') && l.includes('Codex')));

  // Keep unused variable warnings away: verify file is readable.
  assert.match(readFileSync(table, 'utf8'), /fable/);

  // YAML `on`, `off`, `none` normalize to booleans with zero warnings and zero diff against true/false.
  const yamlWords = join(dir, 'words.yaml');
  writeFileSync(
    yamlWords,
    [
      'telegram: { token_env: TG }',
      'profiles:',
      `  a: { cwd: ${JSON.stringify(cwd)}, backend: claude-code, router: on }`,
      `  b: { cwd: ${JSON.stringify(cwd)}, backend: claude-code, router: off }`,
      `  c: { cwd: ${JSON.stringify(cwd)}, backend: claude-code, router: none }`,
      'routes:',
      '  - { platform: telegram, chat: 1, profile: a }',
      '  - { platform: telegram, chat: 2, profile: b }',
      '  - { platform: telegram, chat: 3, profile: c }',
      '',
    ].join('\n'),
  );
  const cfgWords = loadConfig(yamlWords);
  assert.equal(cfgWords.profiles.a.router, true);
  assert.equal(cfgWords.profiles.b.router, false);
  assert.equal(cfgWords.profiles.c.router, false);
  assert.deepEqual(configWarnings(cfgWords), []);
  writeFileSync(yamlWords, readFileSync(yamlWords, 'utf8').replace('router: on', 'router: true').replace('router: off', 'router: false').replace('router: none', 'router: false'));
  assert.deepEqual(tableChanges(cfgWords, loadConfig(yamlWords)), []);
});

test('Orchestrator native router pins TurnHooks when active and allows TurnHooks after /router off', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-native-plugin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'prof');
  mkdirSync(cwd, { recursive: true });

  const cfg = Config.parse({
    profiles: { work: { cwd, backend: 'claude-code', model: 'opus', router: true } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'work' }],
    plugins: { switcher: true },
    defaults: { max_out_per_min: 1000 },
  });

  const seen: { activeModel?: string; pinned: boolean }[] = [];
  const reg = new PluginRegistry(() => {});
  reg.initPlugin({ id: 'switcher' });
  reg.addTurnHook('switcher', {
    beforeTurn(ctx) {
      seen.push({ activeModel: ctx.activeModel, pinned: ctx.pinned });
      return { model: 'fable' };
    },
  });

  const sent: string[] = [];
  const o = new Orchestrator(
    cfg,
    { telegram: { send: async (_c, text) => { sent.push(text); } } },
    { stateDir: dir, bins: { 'claude-code': FAKE_CLAUDE }, env: { ...process.env, FAKE_CLAUDE_ECHO_ARGV: '1' }, plugins: reg },
  );
  t.after(() => o.shutdown());

  const dm = (text: string): Inbound => ({
    platform: 'telegram', chat: '1', sender: '1', text, isGroup: false, mentioned: false, media: [],
  });

  // Table router: true pins model/effort and passes resolved activeModel ('sonnet').
  await o.handle(dm('turn 1'));
  assert.deepEqual(seen.at(-1), { activeModel: 'sonnet', pinned: true });
  assert.match(sent.at(-1)!, /--model sonnet/);

  // /router off unpins so plugin TurnHook override applies.
  await o.handle(dm('/router off'));
  await o.handle(dm('turn 2'));
  assert.equal(seen.at(-1)?.pinned, false);
  assert.match(sent.at(-1)!, /--model fable/);

  // Invalid/inert router: 'haiku' does not silently pin TurnHooks either.
  const dirInert = mkdtempSync(join(tmpdir(), 'angelia-native-inert-'));
  t.after(() => rmSync(dirInert, { recursive: true, force: true }));
  const cfgInert = Config.parse({
    profiles: { work: { cwd, backend: 'claude-code', model: 'opus', router: 'haiku' } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'work' }],
    plugins: { switcher: true },
    defaults: { max_out_per_min: 1000 },
  });
  const seenInert: { activeModel?: string; pinned: boolean }[] = [];
  const regInert = new PluginRegistry(() => {});
  regInert.initPlugin({ id: 'switcher' });
  regInert.addTurnHook('switcher', {
    beforeTurn(ctx) {
      seenInert.push({ activeModel: ctx.activeModel, pinned: ctx.pinned });
      return { model: 'sonnet' };
    },
  });
  const sentInert: string[] = [];
  const oInert = new Orchestrator(
    cfgInert,
    { telegram: { send: async (_c, text) => { sentInert.push(text); } } },
    { stateDir: dirInert, bins: { 'claude-code': FAKE_CLAUDE }, env: { ...process.env, FAKE_CLAUDE_ECHO_ARGV: '1' }, plugins: regInert },
  );
  t.after(() => oInert.shutdown());
  await oInert.handle(dm('turn 3'));
  assert.deepEqual(seenInert.at(-1), { activeModel: 'opus', pinned: false });
  assert.match(sentInert.at(-1)!, /--model sonnet/);
});
