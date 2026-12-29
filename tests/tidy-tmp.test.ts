import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

test('a test process removes the temp folders it made when it exits, and no other folder', (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-tidy-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const other = join(tmp, 'other');
  mkdirSync(other);
  const code = `import { mkdirSync, mkdtempSync, renameSync, writeFileSync, existsSync } from 'node:fs';
    const a = mkdtempSync(${JSON.stringify(join(tmp, 'a-'))}); writeFileSync(a + '/f', 'x');
    const b = mkdtempSync(${JSON.stringify(join(other, 'b-'))});
    const short = mkdtempSync('/tmp/angelia-tidy-probe-');
    const c = mkdtempSync(${JSON.stringify(join(tmp, 'c-'))}); renameSync(c, ${JSON.stringify(join(other, 'moved'))}); mkdirSync(c);
    console.log(JSON.stringify({ short, c }));
    if (!existsSync(a + '/f') || !existsSync(b)) throw new Error('gone too early');
    process.exit(0);`;
  const out = execFileSync(process.execPath, ['--import', pathToFileURL(join(here, 'tidy-tmp.mjs')).href, '--input-type=module', '-e', code], { env: { ...process.env, TMPDIR: tmp }, stdio: 'pipe', encoding: 'utf8', timeout: 15_000 });
  const { short, c } = JSON.parse(out) as { short: string; c: string };
  assert.deepEqual(readdirSync(tmp).sort(), [basename(c), 'other'].sort(), 'its own folder is gone; another one that took the name of a moved one stays');
  assert.equal(existsSync(short), false, 'one made in /tmp goes too, with TMPDIR elsewhere');
  assert.equal(readdirSync(other).length, 2, 'a folder elsewhere stays');
  assert.ok(existsSync(other));
});

test('under the test runner: a pass and a failure keep their results, a writing child and a locked folder leave nothing', (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-tidy-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const src = join(tmp, 'src'); const own = join(tmp, 'own');
  mkdirSync(src); mkdirSync(own);
  const head = `import { test } from 'node:test'; import { chmodSync, existsSync, mkdirSync, mkdtempSync, promises, mkdtemp } from 'node:fs';
    import { spawn } from 'node:child_process'; import { tmpdir } from 'node:os'; import { join } from 'node:path';`;
  // The child writes all the time, and is stopped only by an exit handler added after the hook's.
  const writer = "const fs = require('fs'); let n = 0; setInterval(() => { try { fs.mkdirSync(process.argv[1], { recursive: true }); fs.writeFileSync(process.argv[1] + '/' + n++, 'x'); } catch {} }, 1);";
  writeFileSync(join(src, 'pass.test.mjs'), `${head}
    test('passes', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'p-'));
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(writer)}, join(dir, 'w')], { stdio: 'ignore' });
      process.on('exit', () => child.kill('SIGKILL'));
      const locked = join(await promises.mkdtemp(join(tmpdir(), 'q-')), 'locked');
      mkdirSync(join(locked, 'in'), { recursive: true }); chmodSync(locked, 0o000);
      await new Promise((done) => mkdtemp(join(tmpdir(), 'r-'), done));
      while (!existsSync(join(dir, 'w', '0'))) await new Promise((r) => setTimeout(r, 20));
    });`);
  writeFileSync(join(src, 'fail.test.mjs'), `${head}
    test('fails', () => { mkdtempSync(join(tmpdir(), 'f-')); throw new Error('the reason'); });`);
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: own };
  delete env.NODE_TEST_CONTEXT;
  const run = (name: string) => spawnSync(process.execPath, ['--test', '--test-force-exit', '--import', pathToFileURL(join(here, 'tidy-tmp.mjs')).href, join(src, name)], { env, encoding: 'utf8', timeout: 15_000 });
  const pass = run('pass.test.mjs');
  assert.ifError(pass.error);
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.deepEqual(readdirSync(own), []);
  const fail = run('fail.test.mjs');
  assert.ifError(fail.error);
  assert.equal(fail.status, 1);
  assert.match(fail.stdout, /the reason/);
  assert.deepEqual(readdirSync(own), []);
});

test('npm test loads it in both groups', () => {
  const script = (JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { scripts: { test: string } }).scripts.test;
  const runs = script.split('&&').filter((c) => / --test /.test(c));
  assert.ok(runs.length >= 2, script);
  for (const c of runs) assert.ok(c.includes('--import ./tests/tidy-tmp.mjs'), c);
});
