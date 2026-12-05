import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changesText, chooseTarget, defaultSource, missingKeyText, newCommits, pathCopiesWarning, readBuild, refusal, RELEASE_KEYS, releaseTags, serviceMismatch, serviceNodeProblem, verifyTag } from '../src/daemon/update.js';
import { buildPlist, launchd } from '../src/daemon/launchd.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'angelia-upd-'));

test('update refuses a checkout, a linked global install, and a global folder inside the instance', () => {
  const state = tmp();
  const checkout = tmp();
  mkdirSync(join(checkout, '.git'));
  assert.match(refusal(checkout, tmp(), state, 'angelia-gateway')!, /runs from a checkout/);

  const pkg = tmp();
  const linked = tmp();
  symlinkSync(checkout, join(linked, 'angelia-gateway'));
  assert.match(refusal(pkg, linked, state, 'angelia-gateway')!, /is a link to a checkout/);

  assert.match(refusal(pkg, join(state, 'npm', 'lib', 'node_modules'), state, 'angelia-gateway')!, /inside the instance/);

  const real = tmp();
  mkdirSync(join(real, 'angelia-gateway'));
  assert.equal(refusal(pkg, real, state, 'angelia-gateway'), undefined);
});

test('update reads the build stamp and the repository URL from the installed package', () => {
  const root = tmp();
  assert.equal(readBuild(root), undefined);
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist', 'build.json'), '{"commit":"abc","dirty":false}');
  writeFileSync(join(root, 'package.json'), '{"repository":{"type":"git","url":"git+https://example.com/a.git"}}');
  assert.deepEqual(readBuild(root), { commit: 'abc', dirty: false });
  writeFileSync(join(root, 'dist', 'build.json'), '{"commit":');
  assert.throws(() => readBuild(root), /not valid JSON, so the installed commit is unknown/, 'a broken stamp must not skip the ancestry check');
  assert.equal(defaultSource(root), 'https://example.com/a.git');
});

test('update says what changed, and says so plainly when it cannot know', () => {
  const to = 'bbbbbbb0000';
  assert.deepEqual(changesText({ commit: 'aaaaaaa0000' }, to, ['bbbbbbb second', 'ccccccc first']),
    ['aaaaaaa → bbbbbbb, 2 commits:', '  bbbbbbb second', '  ccccccc first']);
  assert.match(changesText({ commit: 'aaaaaaa0000' }, to, undefined)[0], /not in the source's history/);
  assert.match(changesText(undefined, to, [])[0], /no build stamp/);
  assert.match(changesText({ commit: 'aaaaaaa0000', dirty: true }, to, [])[0], /uncommitted changes/);
});

test('releases are vX.Y.Z tags, newest by number, not by text', () => {
  assert.deepEqual(releaseTags(['v0.9.0', 'v0.10.0', 'latest', 'v1.0.0-rc1', 'v0.10.1', '']), ['v0.10.1', 'v0.10.0', 'v0.9.0']);
});

/** A source repo with a release key, an attacker's key, and a helper to commit and tag. */
function source() {
  const dir = tmp(), repo = join(dir, 'src');
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' }).trim();
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  const key = (name: string) => { execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', join(dir, name)]); return join(dir, name); };
  const release = key('release'), other = key('other');
  const signers = (k: string) => `angelia-release namespaces="git" ${readFileSync(`${k}.pub`, 'utf8').trim()}\n`;
  let n = 0;
  const commit = () => { writeFileSync(join(repo, 'f'), String(++n)); git('add', 'f'); git('commit', '-q', '-m', `c${n}`); return git('rev-parse', 'HEAD'); };
  const tag = (name: string, k = release) => git('-c', 'gpg.format=ssh', '-c', `user.signingkey=${k}`, 'tag', '-s', name, '-m', name);
  return { dir, repo, git, commit, tag, release, other, signers };
}

test('a release is taken only when its tag is signed by a key the installed copy trusts', () => {
  const s = source();
  const installed = tmp();
  const first = s.commit();
  assert.throws(() => chooseTarget(s.repo, installed, false), /no release tag .* --head/);
  assert.deepEqual(chooseTarget(s.repo, installed, true).commit, first, '--head is the branch tip');

  s.tag('v0.1.0');
  // A copy with no keys refuses, even when the download brings some: those are whoever-controls-the-repo's keys.
  writeFileSync(join(s.repo, 'allowed_signers'), s.signers(s.release));
  assert.throws(() => chooseTarget(s.repo, installed, false), /installed copy has no release keys.*install\.sh/);

  // The installed copy's keys decide, whatever the download brings.
  writeFileSync(join(installed, 'allowed_signers'), s.signers(s.release));
  const t = chooseTarget(s.repo, installed, false);
  assert.equal(t.tag, 'v0.1.0');
  s.git('checkout', '-q', 'main');
  s.commit();
  s.tag('v0.2.0', s.other);
  writeFileSync(join(s.repo, 'allowed_signers'), s.signers(s.other));
  assert.throws(() => chooseTarget(s.repo, installed, false), /v0\.2\.0 is not a release this copy trusts/);
  assert.match(verifyTag(s.repo, 'v0.1.0', join(installed, 'allowed_signers')) ?? 'ok', /^ok$/);

  s.git('checkout', '-q', 'main');
  const third = s.commit();
  s.git('tag', 'v0.3.0', '-m', 'unsigned');
  assert.throws(() => chooseTarget(s.repo, installed, false), /v0\.3\.0 is not a release/);
  s.tag('v0.3.1');
  const ok = chooseTarget(s.repo, installed, false);
  assert.deepEqual([ok.tag, ok.commit], ['v0.3.1', third]);

  // A genuine old tag object under a new, higher name verifies as a signature, but names itself v0.1.0.
  const obj = s.git('rev-parse', 'v0.1.0');
  s.git('update-ref', 'refs/tags/v9.0.0', obj);
  assert.equal(verifyTag(s.repo, 'v9.0.0', join(installed, 'allowed_signers')), 'the signed tag object is named v0.1.0, not v9.0.0');
  assert.throws(() => chooseTarget(s.repo, installed, false), /v9\.0\.0 is not a release.*named v0\.1\.0/);
});

test('a release signed with a known release key the copy lacks says to reinstall, an unknown key does not', () => {
  const s = source();
  const installed = tmp();
  s.commit();
  s.tag('v0.1.0');
  writeFileSync(join(installed, 'allowed_signers'), s.signers(s.other));
  const fp = execFileSync('ssh-keygen', ['-lf', `${s.release}.pub`], { encoding: 'utf8' }).split(' ')[1];
  const bad = verifyTag(s.repo, 'v0.1.0', join(installed, 'allowed_signers'));
  assert.equal(bad, `No principal matched: signed with ${fp}`);
  assert.match(missingKeyText(bad!, { [fp]: 'the release workflow key' })!, /signed with the release workflow key, which this copy does not carry: the copy predates that key.*npm install -g --ignore-scripts angelia-gateway.*useangelia\.com\/install/);
  assert.equal(missingKeyText(bad!, {}), undefined, 'a key nobody released with is not explained away');
  assert.equal(missingKeyText('no signature found', { [fp]: 'x' }), undefined);
  assert.throws(() => chooseTarget(s.repo, installed, false), (e: Error) => /v0\.1\.0 is not a release this copy trusts \(No principal matched: signed with SHA256:/.test(e.message) && !/predates/.test(e.message));
});

test('the known release keys are the keys in allowed_signers', () => {
  const lines = readFileSync(fileURLToPath(new URL('../allowed_signers', import.meta.url)), 'utf8').split('\n').filter(Boolean);
  const dir = tmp();
  const fps = lines.map((l, i) => {
    const f = join(dir, `k${i}.pub`);
    writeFileSync(f, l.split(' ').slice(2).join(' '));
    return execFileSync('ssh-keygen', ['-lf', f], { encoding: 'utf8' }).split(' ')[1];
  });
  assert.deepEqual(fps.sort(), Object.keys(RELEASE_KEYS).sort());
});

test('an update whose history does not contain the installed commit is refused without --force', () => {
  const s = source();
  const a = s.commit(), b = s.commit();
  assert.deepEqual(newCommits(s.repo, { commit: a }, b, false)?.length, 1);
  assert.throws(() => newCommits(s.repo, { commit: b }, a, false), /not in the history .* older than what is installed.*--force/);
  assert.equal(newCommits(s.repo, { commit: b }, a, true), undefined, '--force: installed, and the lines say the history is unknown');
  assert.throws(() => newCommits(s.repo, { commit: 'f'.repeat(40) }, b, false), /rewritten/);
  assert.equal(newCommits(s.repo, undefined, b, false)?.length, 2, 'no build stamp: the last commits, no refusal');
});

test('more than one angelia on PATH is a warning that names each copy, the first one first', () => {
  /** A global install: the package, and a bin folder whose `angelia` links to its cli.js, as npm does. */
  const copy = (version: string) => {
    const root = tmp(), bin = tmp();
    mkdirSync(join(root, 'dist', 'cli'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'angelia-gateway', version }));
    writeFileSync(join(root, 'dist', 'cli', 'cli.js'), '');
    chmodSync(join(root, 'dist', 'cli', 'cli.js'), 0o755);
    symlinkSync(join(root, 'dist', 'cli', 'cli.js'), join(bin, 'angelia'));
    return bin;
  };
  const stale = copy('0.2.1'), current = copy('0.3.21'), empty = tmp();
  assert.equal(pathCopiesWarning([empty, current].join(':')), undefined);
  // The same copy reached through two PATH folders is one copy.
  const again = tmp();
  symlinkSync(join(current, 'angelia'), join(again, 'angelia'));
  assert.equal(pathCopiesWarning([current, again, '/no/such/dir'].join(':')), undefined);
  const w = pathCopiesWarning([empty, stale, current, again].join(':'))!;
  assert.match(w, /^2 copies of angelia are on PATH, and a shell runs the first: /);
  assert.ok(w.indexOf('(0.2.1, ') < w.indexOf('(0.3.21, '), 'the copy a shell runs is named first');
  assert.match(w, /npm rm -g angelia-gateway/);
  // A file named angelia that cannot run is not a copy.
  const noexec = tmp();
  writeFileSync(join(noexec, 'angelia'), '');
  assert.equal(pathCopiesWarning([noexec, current].join(':')), undefined);
  // Another package's `angelia` (or one with no name) is not a copy, and its name is never the advice.
  for (const name of ['some-other-tool', undefined]) {
    const root = tmp(), bin = tmp();
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ ...(name ? { name } : {}), version: '9.9.9' }));
    writeFileSync(join(root, 'bin', 'angelia'), '');
    chmodSync(join(root, 'bin', 'angelia'), 0o755);
    symlinkSync(join(root, 'bin', 'angelia'), join(bin, 'angelia'));
    assert.equal(pathCopiesWarning([bin, current].join(':')), undefined, String(name));
  }
});

test('update says when the copy it updated is not the one the service runs', () => {
  // Two Node installs, each with its own global copy; the service starts the first through a bin link.
  const base = mkdtempSync(join(tmpdir(), 'angelia-twocopies-'));
  const copy = (prefix: string) => {
    const pkg = join(base, prefix, 'lib', 'node_modules', 'angelia-gateway');
    mkdirSync(join(pkg, 'dist', 'cli'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), '{"name":"angelia-gateway"}');
    writeFileSync(join(pkg, 'dist', 'cli', 'cli.js'), '');
    mkdirSync(join(base, prefix, 'bin'), { recursive: true });
    symlinkSync(join(pkg, 'dist', 'cli', 'cli.js'), join(base, prefix, 'bin', 'angelia'));
    return pkg;
  };
  const runs = copy('brew'), other = copy('nvm');
  const plist = buildPlist({ node: join(base, 'brew', 'bin', 'node'), entry: join(base, 'brew', 'bin', 'angelia'), config: '/t/routing.yaml', stateDir: '/s', path: '/usr/bin', home: '/h' });
  assert.equal(serviceMismatch(runs, launchd.read(plist)), undefined, 'the service runs the updated copy');
  const said = serviceMismatch(other, launchd.read(plist));
  assert.ok(said?.includes(`PATH=${join(base, 'brew', 'bin')}:$PATH angelia update`), said);
  assert.equal(serviceMismatch(other, launchd.read('<plist/>')), undefined, 'a plist it cannot read is not a mismatch');
  // The other copy was removed and its bin link dangles: the service runs nothing at all.
  const gone = buildPlist({ node: '/n/node', entry: join(base, 'removed', 'bin', 'angelia'), config: '/t/r.yaml', stateDir: '/s', path: '/usr/bin', home: '/h' });
  assert.match(serviceMismatch(runs, launchd.read(gone)) ?? '', /no longer exists.*angelia service install/);
});

test('update asks the Node the service starts for its version, not the one it runs on', () => {
  const dir = tmp();
  /** A node that answers `-p process.versions.node` with `version`, at `path` under dir. */
  const fakeNode = (path: string, version: string) => {
    const p = join(dir, path);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, `#!/bin/sh\n[ "$1 $2" = "-p process.versions.node" ] && echo ${version}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const plist = (node: string) => buildPlist({ node, entry: '/e/angelia', config: '/t/routing.yaml', stateDir: '/s', path: '/usr/bin', home: '/h' });
  assert.equal(serviceNodeProblem(launchd.read(plist(fakeNode('bin/node', '24.22.1')))), undefined, 'a fixed Node says nothing');
  const link = fakeNode('opt/bin/node', '24.22.0');
  assert.equal(serviceNodeProblem(launchd.read(plist(link))), `The service's Node 24.22.0 at ${link} is open to CVE-2026-111497 (Node2Shell, remote code execution through the Brotli decoder); Node 22.23.4+, 24.22.1+ or 26.12.1+ has the fix: install a fixed Node, then angelia restart`);
  // nvm's folder stays on its version: the plist has to name the new one.
  const nvm = fakeNode('.nvm/versions/node/v25.1.0/bin/node', '25.1.0');
  assert.match(serviceNodeProblem(launchd.read(plist(nvm))) ?? '', /Node 25\.1\.0 .*then angelia service install <routing\.yaml> so the service starts it/);
  assert.match(serviceNodeProblem(launchd.read(plist(join(dir, 'gone', 'node')))) ?? '', /^The service starts the Node .*gone\/node, which did not run .*angelia service install <routing\.yaml>$/);
  assert.equal(serviceNodeProblem(launchd.read('<plist/>')), undefined, 'a plist it cannot read');
});
