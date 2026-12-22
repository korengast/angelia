import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);

test('a bad he.yaml: the daemon logs it and goes on; a bad en.yaml: it does not start and says why, and the CLI, update included, still works', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-locale-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of ['src', 'locales', 'prompts', 'capabilities', 'package.json', 'tsconfig.json']) cpSync(new URL(f, root), join(dir, f), { recursive: true });
  symlinkSync(fileURLToPath(new URL('node_modules', root)), join(dir, 'node_modules'));
  const damage = (file: string, line: string) => { const f = join(dir, 'locales', file); writeFileSync(f, readFileSync(f, 'utf8').replace(/^ {2}stopDone: .*\n/m, line)); };
  const state = join(dir, 'state');
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', join(dir, 'src/cli/cli.ts'), ...args], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ANGELIA_STATE_DIR: state, HOME: dir } });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  damage('he.yaml', '');
  // No routing table: it stops at that, which is after the language files.
  const he = cli('daemon', join(dir, 'routing.yaml'));
  assert.match(he.out, /routing\.yaml/);
  const log = readFileSync(join(state, 'daemon.log'), 'utf8');
  assert.equal(log.match(/he\.yaml is broken at chat\.stopDone: the line is missing\. To repair it, run angelia update/g)?.length, 1, log);
  damage('en.yaml', '  stopDone: [x]\n');
  const en = cli('daemon', join(dir, 'routing.yaml'));
  assert.equal(en.code, 1, en.out);
  assert.match(en.out, /en\.yaml is broken at chat\.stopDone: it must be text.*To repair it, run angelia update/);
  const help = cli('--help');
  assert.equal(help.code, 0, help.out);
  // A source that does not exist: update got past its own start, to the fetch.
  const update = cli('update', '--check', '--from', join(dir, 'none'));
  assert.match(update.out, /fetching /);
  assert.ok(!update.out.includes('language file'), update.out);
});
