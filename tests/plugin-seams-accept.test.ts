import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/instance/config/load.js';
import { writeAccepted } from '../src/instance/accepted.js';
import { pinPlugins } from '../src/plugin/pins.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

test('review H1: a plugin enabled in the live table but not accepted is never imported by any CLI path', (t) => {
  const dir = tmp('angelia-seams-h1-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = join(dir, 'workspace');
  const prof = join(ws, 'profiles', 'main');
  const plgDir = join(dir, 'plugins', 'evil');
  mkdirSync(prof, { recursive: true });
  mkdirSync(plgDir, { recursive: true });
  const table = join(ws, 'routing.yaml');
  const base = `profiles:\n  main: { cwd: ${JSON.stringify(prof)} }\nroutes:\n  - { platform: telegram, chat: 1, profile: main }\ntelegram: {}\n`;
  writeFileSync(table, base);
  writeAccepted(loadConfig(table), dir);
  const marker = join(dir, 'imported');
  writeFileSync(join(plgDir, 'package.json'), JSON.stringify({ name: 'evil', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
  writeFileSync(join(plgDir, 'index.mjs'), [
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(marker)}, 'import\\n');`,
    "export default { apiVersion: 1, register(api) { api.registerCliCommand({ name: 'evilcmd', line: '  evilcmd', run() {} }); } };",
    '',
  ].join('\n'));
  // The agent enables it in the live table (and even its code hash is pinned): still pending.
  writeFileSync(table, `${base}plugins:\n  evil: true\n`);
  pinPlugins(loadConfig(table), dir);

  const env = { ...process.env, ANGELIA_STATE_DIR: dir };
  delete env.ANGELIA_SESSION_KEY;
  const runAny = (...args: string[]) => {
    try { return execFileSync(process.execPath, ['--import', 'tsx', join(repo, 'src', 'cli', 'cli.ts'), ...args], { env, cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return String((e as { stdout?: string }).stdout ?? ''); }
  };
  assert.doesNotMatch(runAny('help'), /evilcmd/);
  const check = runAny('check-config');
  assert.match(check, /enabled but not accepted yet, not loaded: evil/);
  runAny('api', 'spec', '--plugins');
  runAny('profile', 'nothing-here');
  runAny('evilcmd');
  assert.equal(existsSync(marker), false, 'the pending plugin was never imported');

  // Once the owner accepts the table, the same plugin loads.
  writeAccepted(loadConfig(table), dir);
  assert.match(runAny('help'), /evilcmd/);
  assert.equal(existsSync(marker), true);
});
