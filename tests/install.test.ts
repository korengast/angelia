import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BANNER_ART } from '../src/cli/banner.js';
import { ACCEPT, REFUSE } from './node-versions.js';

const root = join(import.meta.dirname, '..');
const script = readFileSync(join(root, 'install.sh'), 'utf8');

test('install.sh carries exactly the keys in allowed_signers', () => {
  const embedded = /^SIGNERS='([^']*)'$/m.exec(script)?.[1];
  assert.notEqual(embedded, undefined, 'a SIGNERS line');
  const file = join(root, 'allowed_signers');
  assert.equal(embedded, existsSync(file) ? readFileSync(file, 'utf8').trim() : '');
});

/** install.sh up to the build, against a local repository: npm is a stand-in that stops it there. */
function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-install-'));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'f'), '1');
  git('add', 'f');
  git('commit', '-q', '-m', 'c1');
  const key = (name: string) => { execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', join(dir, name)]); return join(dir, name); };
  const release = key('release'), other = key('other');
  const tag = (name: string, k: string) => git('-c', 'gpg.format=ssh', '-c', `user.signingkey=${k}`, 'tag', '-s', name, '-m', name);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\nsleep "${NPM_STUB_SLEEP:-0}"\necho "npm reached" >&2\nexit 7\n');
  chmodSync(join(bin, 'npm'), 0o755);
  const signers = `angelia-release namespaces="git" ${readFileSync(`${release}.pub`, 'utf8').trim()}`;
  const copy = join(dir, 'install.sh');
  writeFileSync(copy, script.replace(/^SIGNERS='[^']*'$/m, `SIGNERS='${signers}'`));
  // The Node check reads process.versions.node: faked (tests/fake-node-version.cjs) to a version with the
  // fix, so these tests pass on any host Node; FAKE_NODE_VERSION in `env` sets another.
  const base = { ...process.env, PATH: `${bin}:${process.env.PATH}`, ANGELIA_REPO: `file://${repo}`, ANGELIA_STATE_DIR: join(dir, 'state'), NODE_OPTIONS: `--require ${JSON.stringify(join(import.meta.dirname, 'fake-node-version.cjs'))}`, FAKE_NODE_VERSION: '22.23.4' };
  /** In a terminal (macOS script(1) gives it one), as `curl … | sh` runs it. */
  const runTty = (env: Record<string, string> = {}) => {
    const r = spawnSync('script', ['-q', '/dev/null', 'sh', copy], { encoding: 'utf8', stdio: [openSync('/dev/null', 'r'), 'pipe', 'pipe'], env: { ...base, TERM: 'xterm-256color', ...env } });
    return `${r.stdout}${r.stderr}`;
  };
  const run = (env: Record<string, string> = {}) => {
    const r = spawnSync('sh', [copy], { encoding: 'utf8', env: { ...base, ...env } });
    return `${r.stdout}${r.stderr}`;
  };
  return { git, tag, release, other, run, runTty };
}

test('install.sh installs only a tag signed by the key it carries, and one that names itself', () => {
  const r = rig();
  r.tag('v0.1.0', r.release);
  assert.match(r.run(), /v0\.1\.0: signature checked[\s\S]*npm reached/, 'a depth-1 clone keeps the tag object');
  r.tag('v0.2.0', r.other);
  assert.match(r.run(), /v0\.2\.0 is not signed by the Angelia release key\. Nothing was installed\./);
  assert.doesNotMatch(r.run(), /npm reached/);
  r.git('tag', '-d', 'v0.2.0');
  r.git('tag', 'v0.3.0', '-m', 'unsigned');
  assert.match(r.run(), /v0\.3\.0 is not signed/);
  r.git('tag', '-d', 'v0.3.0');
  r.git('update-ref', 'refs/tags/v9.0.0', r.git('rev-parse', 'v0.1.0'));
  assert.match(r.run(), /v9\.0\.0 is a signed tag of another release under a new name/);
  r.git('tag', '-d', 'v9.0.0');
  r.git('tag', 'v1.0.0');
  assert.match(r.run(), /v1\.0\.0 is not a signed release tag/, 'a lightweight tag');
  assert.match(r.run({ ANGELIA_REF: 'main' }), /main is not a release tag: installing it unsigned[\s\S]*npm reached/);
});

test('install.sh refuses a Node without the Node2Shell fix before it fetches anything, and takes one with it', () => {
  const r = rig();
  for (const v of REFUSE) {
    const out = r.run({ FAKE_NODE_VERSION: v });
    assert.match(out, /install: Node 22\.23\.4\+, 24\.22\.1\+ or 26\.12\.1\+ is required \(CVE-2026-111497\)/, JSON.stringify(v));
    assert.doesNotMatch(out, /finding the newest release|npm reached/, JSON.stringify(v));
  }
  // Past the check is all that is asked here (the test above goes on to npm): a source with no tags stops it at once.
  for (const v of ACCEPT) assert.match(r.run({ FAKE_NODE_VERSION: v, ANGELIA_REPO: 'file:///nonexistent' }), /finding the newest release[\s\S]*no release tag/, v);
});

test('install.sh draws the same banner as angelia init, and its blink only shuts the eyes', () => {
  for (const [i, line] of BANNER_ART.entries()) {
    const m = new RegExp(`^ART${i + 1}='(.*)'$`, 'm').exec(script);
    assert.equal(m?.[1], line, `ART${i + 1}`);
  }
  assert.equal(/^ART2_SHUT='(.*)'$/m.exec(script)?.[1], (BANNER_ART[1] ?? '').replace('oo', '--'));
});

test('install.sh in a terminal: the character blinks while it works, and a failure leaves the cursor back and the tool output shown', { skip: process.platform !== 'darwin' && 'script(1) flags are macOS ones' }, () => {
  const r = rig();
  r.tag('v0.1.0', r.release);
  // A build long enough for the first blink: 28 frames, about 3 s here, over 4 s on a slow CI runner.
  const out = r.runTty({ COLORTERM: 'truecolor', NO_COLOR: '', NPM_STUB_SLEEP: '7' });
  for (const line of BANNER_ART) assert.ok(out.includes(line), line);
  assert.ok(out.includes('\x1b[38;2;208;107;107m'), 'clay');
  assert.equal(out.includes('\x1b[38;2;236;163;163m'), false, 'the colour stays');
  const shut = (BANNER_ART[1] ?? '').replace('oo', '--');
  assert.ok(out.includes(shut), 'the eyes close');
  assert.ok(out.lastIndexOf(BANNER_ART[1] ?? '') > out.lastIndexOf(shut), 'and are open at the end');
  assert.ok(out.includes('\x1b[?25l') && out.lastIndexOf('\x1b[?25h') > out.lastIndexOf('\x1b[?25l'), 'the cursor comes back');
  assert.match(out, /Angelia 0\.1\.0 ·/, 'the version once known');
  assert.match(out, /v0\.1\.0: signature checked[\s\S]*npm reached[\s\S]*install: the build failed/, 'steps kept, the hidden output shown on failure');
  const plain = r.runTty({ NO_COLOR: '1' });
  assert.ok(plain.includes(BANNER_ART[0] ?? ''));
  assert.equal(plain.includes('\x1b[38;'), false, 'no colour with NO_COLOR');
  assert.equal(plain.includes('\x1b[?25l'), false, 'and nothing moves');
  assert.equal(r.run().includes(BANNER_ART[0] ?? ''), false, 'no banner when not a terminal');
});

/** offer_safe_git alone, in a new session with no terminal (as an update from a daemon), against a
 *  global git config file of its own; `git` may be a stand-in that prints another version. */
function offerSafeGit(o: { global: string; version?: string; env?: Record<string, string> }) {
  const fn = /^offer_safe_git\(\) \{\n[\s\S]*?\n\}\n/m.exec(script)?.[0];
  assert.ok(fn, 'offer_safe_git is in install.sh');
  const dir = mkdtempSync(join(tmpdir(), 'angelia-safegit-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  if (o.version) {
    const real = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n[ "$1" = version ] && { echo '${o.version}'; exit 0; }\nexec ${real} "$@"\n`, { mode: 0o755 });
  }
  const body = `say() { printf '%s\\n' "$*"; }\n${fn}offer_safe_git\n`;
  const env: Record<string, string> = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, GIT_CONFIG_GLOBAL: o.global, GIT_CONFIG_NOSYSTEM: '1', ...o.env };
  // perl's setsid: a new session with no controlling terminal, so /dev/tty cannot open.
  return spawnSync('/usr/bin/perl', ['-MPOSIX', '-e', 'POSIX::setsid(); exec @ARGV', '/bin/sh', '-c', body], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
}

test('install.sh offer_safe_git: with no terminal it only says, and sets nothing; an [include] counts; old git is told to update (review 3, L1, L2, M3)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-safegit-cfg-'));
  const cfg = join(dir, 'gitconfig'), inc = join(dir, 'inc');
  writeFileSync(cfg, '');
  const none = offerSafeGit({ global: cfg });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /not set\. Run: git config --global safe.bareRepository explicit/);
  assert.equal(readFileSync(cfg, 'utf8'), '', 'nothing written');
  // CI set: no prompt even where a terminal might open.
  assert.match(offerSafeGit({ global: cfg, env: { CI: '1' } }).stdout, /not set/);
  writeFileSync(inc, '[safe]\n\tbareRepository = explicit\n');
  writeFileSync(cfg, `[include]\n\tpath = ${inc}\n`);
  assert.equal(offerSafeGit({ global: cfg }).stdout, '', 'set in an included file: nothing said');
  // Our own GIT_CONFIG_* entries in the env do not count as the owner's setting.
  writeFileSync(cfg, '');
  assert.match(offerSafeGit({ global: cfg, env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.bareRepository', GIT_CONFIG_VALUE_0: 'explicit' } }).stdout, /not set/);
  for (const v of ['git version 2.37.1', 'git version 2.30.1 (Apple Git-130)']) {
    const old = offerSafeGit({ global: cfg, version: v });
    assert.match(old.stdout, /older than 2\.38.*Update git/, v);
    assert.doesNotMatch(old.stdout, /Run: git config/, v);
  }
  assert.match(offerSafeGit({ global: cfg, version: 'git version 2.38.0' }).stdout, /not set/);
});
