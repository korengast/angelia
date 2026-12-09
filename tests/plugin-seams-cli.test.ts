import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/instance/config/load.js';
import { pinPlugins } from '../src/plugin/pins.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

test('CLI plugin dispatch: top-level command, profile subcommand, check-config warnings, and api spec --plugins', (t) => {
  const dir = tmp('angelia-seams-cli-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ws = join(dir, 'workspace');
    const prof = join(ws, 'profiles', 'main');
    const plgDir = join(dir, 'plugins', 'cliplg');
    mkdirSync(prof, { recursive: true });
    mkdirSync(plgDir, { recursive: true });
    writeFileSync(join(prof, 'CLAUDE.md'), '# main\n');

    writeFileSync(
      join(ws, 'routing.yaml'),
      `profiles:\n  main: { cwd: ${JSON.stringify(prof)} }\nroutes:\n  - { platform: telegram, chat: 1, profile: main }\ntelegram: {}\nplugins:\n  cliplg: true\n`,
    );
    writeFileSync(join(plgDir, 'package.json'), JSON.stringify({ name: 'cliplg', version: '1.0.0', type: 'module', angelia: { apiVersion: 1 } }));
    writeFileSync(
      join(plgDir, 'index.mjs'),
      [
        "import { definePlugin } from 'angelia-gateway/plugin';",
        'export default definePlugin({',
        '  apiVersion: 1,',
        '  register(api) {',
        '    api.registerCliCommand({',
        "      name: 'greet',",
        "      line: '  greet [--loud] <who>                   say hello',",
        "      flags: { '--loud': false },",
        '      run(argv, ctx) { ctx.stdout((argv.includes("--loud") ? "HELLO " : "hi ") + argv.filter((a) => a !== "--loud").join(" ")); },',
        '    });',
        '    api.registerProfileSubcommand({',
        "      name: 'tag',",
        "      line: '  profile tag <name>                     plugin profile helper',",
        '      run(argv, ctx) { ctx.stdout("tagged:" + argv.slice(1).join(",")); },',
        '    });',
        "    api.registerConfigChecker(() => ['plugin config notice']);",
        "    api.registerApiRoute({ method: 'GET', path: '/custom/ping', summary: 'ping', token: 'none', handler() { return { ok: true }; } });",
        '  },',
        '});',
        '',
      ].join('\n'),
    );

    pinPlugins(loadConfig(join(ws, 'routing.yaml')), dir);
    const env = { ...process.env, ANGELIA_STATE_DIR: dir };
    const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', join(repo, 'src', 'cli', 'cli.ts'), ...args], { env, cwd: repo, encoding: 'utf8' });

    const help = run('--help');
    assert.match(help, /greet \[--loud\] <who>/);
    assert.equal(run('greet', 'world').trim(), 'hi world');
    assert.equal(run('greet', '--loud', 'world').trim(), 'HELLO world');
    assert.equal(run('profile', 'tag', 'alpha').trim(), 'tagged:alpha');

    // Unknown flag on plugin command returns exit 2 cleanly via checkSpec.
    const bad = spawn(process.execPath, ['--import', 'tsx', join(repo, 'src', 'cli', 'cli.ts'), 'greet', '--unknown'], { env, cwd: repo });
    let stderr = '';
    bad.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    return new Promise<void>((resolve, reject) => {
      bad.on('exit', (code) => {
        try {
          assert.equal(code, 2);
          assert.match(stderr, /unknown flag --unknown/);

          const checkOut = run('check-config');
          assert.match(checkOut, /warning: plugins\.cliplg: plugin config notice/);

          const coreSpec = JSON.parse(run('api', 'spec')) as { paths: Record<string, unknown> };
          assert.equal('/custom/ping' in coreSpec.paths, false);
          const pluginSpec = JSON.parse(run('api', 'spec', '--plugins')) as { paths: Record<string, unknown> };
          assert.equal('/custom/ping' in pluginSpec.paths, true);
          resolve();
        } catch (e) { reject(e); }
      });
    });
});
