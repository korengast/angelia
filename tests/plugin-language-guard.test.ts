import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeArgv } from '../src/brain/argv.js';
import { ClaudeBrain } from '../src/brain/claude.js';
import { transcriptEvents } from '../src/brain/tui.js';
import { hookSettings } from '../src/brain/tui-launch.js';
import type { BrainEvent } from '../src/core/types.js';
import { writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { pluginCommand } from '../src/plugin/cli.js';
import { loadPlugins } from '../src/plugin/loader.js';
import { check as guardCheck, lastUserText, RETRY_MARK, wrongLanguage } from '../examples/plugins/language-guard/guard.mjs';
import { envelope } from '../src/core/envelope.js';
import { spawnSync } from 'node:child_process';
import { Config } from '../src/instance/config/schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const repo = join(here, '..');
const EXAMPLE_PLUGIN = join(repo, 'examples', 'plugins', 'language-guard');
const STOP_HOOK = join(repo, 'scripts', 'tui-stop-hook.mjs');
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

test('language-guard unit checks: Hebrew prompt + English reply blocks, code/URLs ignored, and synthetic rows skipped', () => {
  const hebrewPrompt = '[telegram user]\nמה מזג האוויר בתל אביב היום בבוקר?';
  const englishReply = 'The weather in Tel Aviv today is sunny with light coastal winds and pleasant temperatures throughout the afternoon.';
  const hebrewReply = 'מזג האוויר בתל אביב היום נעים ושמשי, עם רוח קלה מהים לאורך כל שעות הבוקר.';

  assert.equal(wrongLanguage(hebrewPrompt, englishReply), true);
  assert.equal(wrongLanguage(hebrewPrompt, hebrewReply), false);
  assert.equal(wrongLanguage('What is the weather in Tel Aviv today?', englishReply), false);

  // Code blocks, URLs, paths, and inline code are excluded before letter counting.
  const codeAndUrls = [
    'בבקשה:',
    '```typescript\nexport function longEnglishFunctionNameWithManyLetters() { return "definitely not prose"; }\n```',
    'https://example.com/very/long/english/url/path/that/should/be/ignored',
    '`inlineLongIdentifierInCode`',
    '/very/long/filesystem/path/should/also/not/count',
  ].join('\n');
  assert.equal(wrongLanguage(hebrewPrompt, codeAndUrls), false);

  // Synthetic user rows are skipped by lastUserText so the real Hebrew prompt still wins.
  const transcript = [
    JSON.stringify({ type: 'user', message: { content: hebrewPrompt } }),
    JSON.stringify({ type: 'user', message: { content: '<task-notification>background task completed successfully in English</task-notification>' } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: englishReply }] } }),
  ].join('\n');
  assert.equal(lastUserText(transcript), hebrewPrompt);

  const blocked = guardCheck({ text: englishReply, rawTranscript: transcript });
  assert.equal(blocked.block, true);
  assert.ok(blocked.reason?.includes(RETRY_MARK));

  // Optional config thresholds and custom reason work cleanly.
  const custom = guardCheck({
    text: 'Short English answer here',
    rawTranscript: JSON.stringify({ type: 'user', message: { content: 'שלום' } }),
    config: { min_user_letters: 4, min_answer_letters: 10, reason: 'Please reply in Hebrew' },
  });
  assert.equal(custom.block, true);
  assert.equal(custom.reason, `${RETRY_MARK}: Please reply in Hebrew`);
});

test('installing and loading language-guard enables Stop checks ONLY on profiles that enable the plugin', async (t) => {
  const dir = tmp('angelia-langguard-load-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ws = join(dir, 'workspace');
  const hebCwd = join(ws, 'profiles', 'hebrew');
  const plainCwd = join(ws, 'profiles', 'plain');
  mkdirSync(hebCwd, { recursive: true });
  mkdirSync(plainCwd, { recursive: true });
  writeFileSync(join(hebCwd, 'CLAUDE.md'), '# hebrew\n');
  writeFileSync(join(plainCwd, 'CLAUDE.md'), '# plain\n');

  const table = join(ws, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  hebrew:`,
      `    cwd: ${JSON.stringify(hebCwd)}`,
      '    plugins:',
      '      language-guard:',
      '        min_answer_letters: 25',
      `  plain:`,
      `    cwd: ${JSON.stringify(plainCwd)}`,
      'routes:',
      '  - { platform: telegram, chat: 1, profile: hebrew }',
      '  - { platform: telegram, chat: 2, profile: plain }',
      'telegram: {}',
      '',
    ].join('\n'),
  );

  await pluginCommand(['install', EXAMPLE_PLUGIN], { stateDir: dir, configPath: table, env: {} });
  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);

  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'daemon', stateDir: dir, configPath: table });
  t.after(() => reg.stopAll());

  const hebChecks = reg.stopChecksForProfile('hebrew', cfg);
  assert.equal(hebChecks.length, 1);
  assert.equal(hebChecks[0].pluginId, 'language-guard');
  assert.equal(hebChecks[0].script, join(dir, 'plugins', 'language-guard', 'guard.mjs'));
  assert.deepEqual(hebChecks[0].config, { min_answer_letters: 25 });

  // Plain profile receives ZERO stop checks and ZERO --checks / Stop hook injection.
  const plainChecks = reg.stopChecksForProfile('plain', cfg);
  assert.deepEqual(plainChecks, []);
  const plainArgv = claudeArgv(cfg.profiles.plain, { id: 'sess-plain', started: false }, 'claude');
  assert.equal(plainArgv.includes('--settings'), false);
  const plainTuiHooks = hookSettings(undefined, undefined, undefined, undefined) as {
    hooks: Record<string, unknown>;
  };
  assert.equal(JSON.stringify(plainTuiHooks.hooks.Stop).includes('--checks'), false);

  // Enabled profile gets --checks in hook settings and print argv.
  const checksPath = join(dir, 'checks.json');
  writeFileSync(checksPath, JSON.stringify(hebChecks));
  const hebArgv = claudeArgv(cfg.profiles.hebrew, { id: 'sess-heb', started: false }, 'claude', undefined, undefined, undefined, {
    stopChecksFile: checksPath,
  });
  const settingsAt = hebArgv.indexOf('--settings');
  assert.ok(settingsAt >= 0);
  const printSettings = JSON.parse(hebArgv[settingsAt + 1]) as { hooks: { Stop: { hooks: { command: string }[] }[] } };
  assert.match(printSettings.hooks.Stop[0].hooks[0].command, /--print --checks /);

  const tuiHooks = hookSettings(undefined, undefined, undefined, checksPath) as {
    hooks: { Stop: { hooks: { command: string }[] }[] };
  };
  assert.match(tuiHooks.hooks.Stop[0].hooks[0].command, /--checks /);
});

test('scripts/tui-stop-hook.mjs enforces language-guard once in both --print and TUI marker modes', (t) => {
  const dir = tmp('angelia-langguard-hook-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const checksFile = join(dir, 'checks.json');
  const guardScript = join(EXAMPLE_PLUGIN, 'guard.mjs');
  writeFileSync(checksFile, JSON.stringify([{ script: guardScript, sha256: sha(guardScript), dir: EXAMPLE_PLUGIN, config: { min_answer_letters: 25 } }]));

  const transcript = join(dir, 'transcript.jsonl');
  const englishReply = 'This reply is completely in English even though the user asked in Hebrew right above it.';
  const hebrewReply = 'התשובה המתוקנת כתובה כעת בעברית מלאה לבקשת המשתמש.';
  writeFileSync(
    transcript,
    [
      JSON.stringify({ type: 'user', message: { content: 'שלום, אנא בדוק מה השעה עכשיו בתל אביב' } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: englishReply }] } }),
    ].join('\n') + '\n',
  );

  // 1) Print mode: first Stop blocks and prints decision JSON; second (stop_hook_active) passes cleanly.
  const firstPrint = execFileSync(process.execPath, [STOP_HOOK, '--print', '--checks', checksFile], {
    input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: transcript, last_assistant_message: englishReply, stop_hook_active: false }),
    encoding: 'utf8',
  });
  const firstPrintObj = JSON.parse(firstPrint) as { decision?: string; reason?: string };
  assert.equal(firstPrintObj.decision, 'block');
  assert.ok(firstPrintObj.reason?.includes(RETRY_MARK));

  const secondPrint = execFileSync(process.execPath, [STOP_HOOK, '--print', '--checks', checksFile], {
    input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: transcript, last_assistant_message: englishReply, stop_hook_active: true }),
    encoding: 'utf8',
  });
  assert.equal(secondPrint, '');

  // 2) TUI marker mode: blocked Stop writes NO marker file; retried Stop writes marker file.
  const marker = join(dir, 'stop-marker.json');
  const tuiBlocked = execFileSync(process.execPath, [STOP_HOOK, '--checks', checksFile], {
    env: { ...process.env, ANGELIA_TUI_MARKER: marker },
    input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: transcript, last_assistant_message: englishReply, stop_hook_active: false }),
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(tuiBlocked).decision, 'block');
  assert.equal(existsSync(marker), false);

  const tuiRetry = execFileSync(process.execPath, [STOP_HOOK, '--checks', checksFile], {
    env: { ...process.env, ANGELIA_TUI_MARKER: marker },
    input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: transcript, last_assistant_message: hebrewReply, stop_hook_active: true }),
    encoding: 'utf8',
  });
  assert.equal(tuiRetry, '');
  assert.equal(JSON.parse(readFileSync(marker, 'utf8')).text, hebrewReply);
});

test('TuiBrain transcriptEvents and ClaudeBrain retract pre-retry text when language-guard Stop hook feedback arrives', async (t) => {
  const dir = tmp('angelia-langguard-retract-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ws = join(dir, 'workspace');
  const cwd = join(ws, 'profiles', 'hebrew');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'CLAUDE.md'), '# hebrew\n');
  const table = join(ws, 'routing.yaml');
  writeFileSync(
    table,
    [
      'profiles:',
      `  hebrew:`,
      `    cwd: ${JSON.stringify(cwd)}`,
      '    plugins:',
      '      language-guard: true',
      'routes:',
      '  - { platform: telegram, chat: 1, profile: hebrew }',
      'telegram: {}',
      '',
    ].join('\n'),
  );
  await pluginCommand(['install', EXAMPLE_PLUGIN], { stateDir: dir, configPath: table, env: {} });
  const cfg = loadConfig(table);
  writeAccepted(cfg, dir);
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'daemon', stateDir: dir, configPath: table });
  t.after(() => reg.stopAll());

  const feedbackText = `Stop hook feedback:\n${RETRY_MARK}: please answer in Hebrew.`;
  const rowContext = { key: 'telegram:1', profileName: 'hebrew', backend: 'claude' };

  // 1) TuiBrain transcriptEvents yields retract between draft English text and Hebrew retry.
  const chunk = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'English draft that should be retracted' }] } }),
    JSON.stringify({ type: 'user', message: { content: feedbackText } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'התשובה המתוקנת בעברית' }] } }),
  ].join('\n');
  const events = transcriptEvents(chunk, (row) => reg.dispatchStreamRow(cfg, { ...rowContext, row }));
  assert.deepEqual(events, [
    { kind: 'text', text: 'English draft that should be retracted' },
    { kind: 'retract' },
    { kind: 'text', text: 'התשובה המתוקנת בעברית' },
  ]);

  // 2) ClaudeBrain drops pendingText across the retracted Stop hook feedback row so English draft is NOT yielded as progress.
  const fakeBin = join(dir, 'fake-retract-claude.mjs');
  writeFileSync(
    fakeBin,
    [
      '#!/usr/bin/env node',
      "import { createInterface } from 'node:readline';",
      'const hasSettings = process.argv.includes("--settings");',
      'const rl = createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  let msg; try { msg = JSON.parse(line); } catch { return; }',
      '  if (msg.type === "control_request") {',
      '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id } }) + "\\n");',
      '    return;',
      '  }',
      '  if (msg.type === "user") {',
      '    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-retract", claude_code_version: "2.1.270", apiKeySource: "none" }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: hasSettings ? "English draft retracted" : "unretracted draft" }] } }) + "\\n");',
      `    process.stdout.write(JSON.stringify({ type: "user", message: { content: ${JSON.stringify(feedbackText)} } }) + "\\n");`,
      '    process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "תשובה בעברית" }] } }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ type: "result", result: "תשובה בעברית", is_error: false }) + "\\n");',
      '  }',
      '});',
      '',
    ].join('\n'),
  );
  chmodSync(fakeBin, 0o755);

  const brain = new ClaudeBrain(cfg.profiles.hebrew, { id: 'sess-retract', started: false }, {
    bin: fakeBin,
    stateDir: dir,
    stopChecks: reg.stopChecksForProfile('hebrew', cfg),
    onStreamRow: (row) => reg.dispatchStreamRow(cfg, { ...rowContext, row }),
  });
  t.after(() => brain.stop());
  brain.start();
  const brainEvents: BrainEvent[] = [];
  for await (const ev of brain.turn('מה השעה?')) brainEvents.push(ev);
  assert.deepEqual(brainEvents, [{ kind: 'result', text: 'תשובה בעברית', isError: false }]);
});

test('review L10: a real Angelia envelope after an English brief still counts as a Hebrew message', () => {
  const env = envelope({ platform: 'whatsapp', chat: '120363000000000000@g.us', sender: '972500000000', senderName: 'Dana', text: '', isGroup: true, mentioned: true, media: [] } as Parameters<typeof envelope>[0]);
  const brief = [
    '[Angelia: the earlier conversation was not found on disk. The last messages of this chat follow, oldest first, so you can carry on.]',
    'Dana wrote: please look at the deployment logs and tell me what failed in the release pipeline yesterday evening.',
    'You answered: The release pipeline failed because the signing key was not available to the runner; I fixed the secret name.',
  ].join('\n');
  const user = `${brief}\n\n${env}\nמה המצב עם השחרור? תבדוק בבקשה`;
  const english = 'The release is out now, the tag is verified and the package is live on the registry.';
  assert.equal(wrongLanguage(user, english), true, 'the English brief before the envelope does not hide the Hebrew message');
  // Without an envelope the whole text counts, as before.
  assert.equal(wrongLanguage(`${brief}\nמה המצב`, english), false);
});

test('review L10: language-guard warns for profiles on another CLI, and a failing stop check says so on stderr', async (t) => {
  const dir = tmp('angelia-langguard-l10-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = join(dir, 'a'), b = join(dir, 'b');
  mkdirSync(a); mkdirSync(b);
  await pluginCommand(['install', EXAMPLE_PLUGIN], { stateDir: dir, env: {} });
  const cfg = Config.parse({
    profiles: {
      a: { cwd: a, plugins: { 'language-guard': true } },
      b: { cwd: b, backend: 'codex', plugins: { 'language-guard': true } },
    },
    routes: [],
  });
  const reg = await loadPlugins(cfg, { verifyPins: false, mode: 'check', stateDir: dir });
  const warnings = await reg.configWarnings(cfg, dir);
  assert.deepEqual(warnings, ['plugins.language-guard: profile b runs codex: the language check works with claude-code only, so it does nothing there']);

  const broken = join(dir, 'broken.mjs');
  writeFileSync(broken, 'export function check() { throw new Error("guard exploded"); }\n');
  const checksFile = join(dir, 'checks.json');
  writeFileSync(checksFile, JSON.stringify([{ script: broken, sha256: sha(broken), dir, config: {} }]));
  const r = spawnSync(process.execPath, [STOP_HOOK, '--print', '--checks', checksFile], {
    input: JSON.stringify({ hook_event_name: 'Stop', last_assistant_message: 'hello there', stop_hook_active: false }),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, 'fails open');
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /stop check .*broken\.mjs failed: guard exploded/);
});
