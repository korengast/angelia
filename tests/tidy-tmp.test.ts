import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

test('a test process removes the temp folders it made when it exits, and no other folder', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-tidy-')));
  const other = join(tmp, 'other');
  mkdirSync(other);
  const code = `import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
    const a = mkdtempSync(${JSON.stringify(join(tmp, 'a-'))}); writeFileSync(a + '/f', 'x');
    const b = mkdtempSync(${JSON.stringify(join(other, 'b-'))});
    if (!existsSync(a + '/f') || !existsSync(b)) throw new Error('gone too early');
    process.exit(0);`;
  execFileSync(process.execPath, ['--import', pathToFileURL(join(here, 'tidy-tmp.mjs')).href, '--input-type=module', '-e', code], { env: { ...process.env, TMPDIR: tmp }, stdio: 'pipe' });
  assert.deepEqual(readdirSync(tmp), ['other'], 'its folder in the temp directory is gone');
  assert.equal(readdirSync(other).length, 1, 'a folder elsewhere stays');
  assert.ok(existsSync(other));
});

test('npm test loads it in both groups', () => {
  const script = (JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { scripts: { test: string } }).scripts.test;
  assert.equal(script.split('--import ./tests/tidy-tmp.mjs').length - 1, script.split('node --test').length - 1);
});
