import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { bareRepoWarning, checkBranch, oldGitWarning, repoGit, sandboxedProfiles, worktreeOp, WorktreeError } from '../src/core/worktree.js';
import { childEnv, safeGitEnv } from '../src/brain/argv.js';
import { API_SOCKET, ApiServer, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { post, worktreeCall } from '../src/daemon/api/client.js';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { git, rig, trackRoot } from './worktree-helpers.js';

test('worktree: a bad branch name is refused before git runs', async () => {
  for (const b of ['', '-x', '--orphan', '../x', 'a/../b', 'a b', 'x;rm', '.hidden', 'a//b', 'a..b', 'x.lock', 'a/.b'])
    assert.ok(await checkBranch(b), b);
  for (const b of ['fix-login', 'feat/x.1', 'v2_a']) assert.equal(await checkBranch(b), undefined, b);
});

test('worktree: the daemon adds next to the repo with hooks off; outside repos, .git paths and bad refs are refused; list and remove are per profile', async () => {
  const r = rig();
  assert.equal(git(r.repo, 'checkout', '-q', '-b', 'side').status, 0);
  assert.ok(existsSync(r.mark), 'control: the hook runs for plain git');
  rmSync(r.mark); git(r.repo, '-c', 'core.hooksPath=/dev/null', 'checkout', '-q', 'main'); git(r.repo, 'branch', 'spare');
  const made = await r.op({ repo: join(r.repo), branch: 'feat/x' });
  assert.equal(made.path, join(r.work, 'app-feat-x'));
  // No checkout by the daemon: the agent checks the files out in its sandbox.
  assert.equal(existsSync(join(r.work, 'app-feat-x', 'a.txt')), false, 'the daemon checks out nothing');
  assert.equal(made.next, `cd '${made.path}' && git reset -q --hard`);
  assert.equal(git(made.path!, 'reset', '-q', '--hard').status, 0);
  assert.equal(readFileSync(join(r.work, 'app-feat-x', 'a.txt'), 'utf8'), 'a\n');
  assert.equal(existsSync(r.mark), false, 'no hook ran during add');
  assert.doesNotMatch(readFileSync(join(r.repo, '.git', 'config'), 'utf8'), /feat\/x/, 'no branch config written');
  // An existing branch is checked out as it is.
  assert.equal((await r.op({ repo: r.repo, branch: 'side' })).path, join(r.work, 'app-side'));
  const refused: [Partial<Parameters<typeof worktreeOp>[0]>, RegExp][] = [
    [{ repo: r.outside, branch: 'x1' }, /not inside this profile/],
    [{ repo: join(r.work, '..', 'other'), branch: 'x2' }, /not inside this profile/],
    [{ repo: join(r.repo, '.git'), branch: 'x3' }, /\.git/],
    [{ repo: 'app', branch: 'x4' }, /absolute/],
    [{ repo: r.repo, branch: '../../etc' }, /\.\./],
    [{ repo: r.repo, branch: 'x5', from: '--output=/tmp/x' }, /--from/],
    [{ repo: r.repo, branch: 'x6', from: 'nope' }, /not a commit/],
    [{ repo: r.repo, branch: 'feat/x' }, /exists/],
    [{ repo: r.repo, branch: 'spare', from: 'main' }, /exists already/],
  ];
  for (const [req, re] of refused) await assert.rejects(r.op(req), (e: Error) => e instanceof WorktreeError && re.test(e.message), JSON.stringify(req));
  assert.equal(existsSync(join(r.root, 'etc')), false);
  // A worktree inside the profile's repo is fine to name by its folder too.
  assert.equal((await r.op({ repo: join(r.work, 'app-feat-x'), branch: 'from-wt' })).path, join(r.work, 'app-from-wt'));
  assert.deepEqual((await r.op({ op: 'list' })).worktrees!.map((w) => w.branch), ['feat/x', 'side', 'from-wt']);
  assert.deepEqual((await r.op({ op: 'list' }, 'q')).worktrees, []);
  await assert.rejects(r.op({ op: 'remove', name: 'side' }, 'q'), /no worktree side/);
  assert.equal((await r.op({ op: 'remove', name: 'side' })).path, join(r.work, 'app-side'));
  assert.equal(existsSync(join(r.work, 'app-side')), false);
  assert.equal(existsSync(r.mark), false);
});

test('worktree api: only a chat\'s own token, for its own key; the profile\'s folders bound the repo', async (t) => {
  const r = rig();
  const dir = join(r.root, 'state');
  mkdirSync(dir, { recursive: true });
  const cfg = Config.parse({ profiles: { a: { cwd: r.work }, b: { cwd: r.outside } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }, { platform: 'telegram', chat: 2, profile: 'b' }] });
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} }, whatsapp: { send: async () => {} } }, { stateDir: dir });
  t.after(() => o.shutdown());
  const token = loadOrMintToken(join(dir, 'api.token'));
  const api = new ApiServer(apiDeps(o, cfg, () => ({}), dir), token);
  const socket = join(dir, API_SOCKET);
  await api.listen(socket); t.after(() => api.close());
  const call = (body: Record<string, unknown>) => post('/worktree', body, socket).then((b) => ({ ok: true, b }), (e: Error) => ({ ok: false, b: { error: e.message } as Record<string, unknown> }));
  const mine = sessionToken(token, 'telegram:1');
  assert.match(String((await call({ token: sessionToken(token, 'telegram:2'), key: 'telegram:1', op: 'list' })).b.error), /own agent/);
  assert.match(String((await call({ token, key: 'telegram:1', op: 'list' })).b.error), /own agent/, 'not the owner\'s token either');
  assert.match(String((await call({ token: mine, key: 'telegram:1', op: 'add', repo: r.outside, branch: 'x' })).b.error), /not inside this profile/);
  const made = await call({ token: mine, key: 'telegram:1', op: 'add', repo: r.repo, branch: 'fix' });
  assert.equal(made.b.path, join(r.work, 'app-fix'));
  assert.deepEqual(((await call({ token: mine, key: 'telegram:1', op: 'list' })).b.worktrees as { branch: string }[]).map((w) => w.branch), ['fix']);
  assert.deepEqual((await call({ token: sessionToken(token, 'telegram:2'), key: 'telegram:2', op: 'list' })).b.worktrees, []);
  assert.equal(existsSync(r.mark), false);
});

test('worktree: a repo that is the profile\'s folder itself is refused (the worktree would land outside it)', async () => {
  const r = rig();
  const op = (req: Partial<Parameters<typeof worktreeOp>[0]>) => worktreeOp({ op: 'add', profile: 'p', roots: [r.repo], ...req }, r.state);
  await assert.rejects(op({ repo: r.repo, branch: 'x' }), /outside this profile's own folders/);
  assert.equal(existsSync(join(r.work, 'app-x')), false);
});

test('worktree: --from takes a tag or HEAD~1; a symlink to the repo resolves to the real repo', async () => {
  const r = rig();
  writeFileSync(join(r.repo, 'a.txt'), 'two\n'); git(r.repo, 'commit', '-qam', 'two'); git(r.repo, 'tag', 'v1', 'HEAD~1');
  for (const [branch, from] of [['t', 'v1'], ['h', 'HEAD~1']]) {
    const m = await r.op({ repo: r.repo, branch, from });
    assert.equal(git(m.path!, 'reset', '-q', '--hard').status, 0);
    assert.equal(readFileSync(join(m.path!, 'a.txt'), 'utf8'), 'a\n', from);
  }
  symlinkSync(r.repo, join(r.work, 'link'));
  assert.equal((await r.op({ repo: join(r.work, 'link'), branch: 'via-link' })).path, join(r.work, 'app-via-link'));
  symlinkSync(r.outside, join(r.work, 'out-link'));
  await assert.rejects(r.op({ repo: join(r.work, 'out-link'), branch: 'esc' }), /not inside this profile/);
});

test('worktree: a state file that cannot be written leaves no worktree behind', async () => {
  const r = rig();
  const blocker = join(r.root, 'not-a-dir');
  writeFileSync(blocker, '');
  await assert.rejects(worktreeOp({ op: 'add', profile: 'p', roots: [r.work], repo: r.repo, branch: 'lost' }, join(blocker, 'worktrees.json')), /removed again/);
  assert.equal(existsSync(join(r.work, 'app-lost')), false);
  assert.doesNotMatch(git(r.repo, 'worktree', 'list').stdout, /app-lost/);
});

test('worktree cli: add with --from and --repo, list, remove, and bad usage', async (t) => {
  const r = rig();
  const dir = join(r.root, 'state');
  mkdirSync(dir, { recursive: true });
  const cfg = Config.parse({ profiles: { a: { cwd: r.work } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }] });
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} }, whatsapp: { send: async () => {} } }, { stateDir: dir });
  t.after(() => o.shutdown());
  const token = loadOrMintToken(join(dir, 'api.token'));
  const api = new ApiServer(apiDeps(o, cfg, () => ({}), dir), token);
  const socket = join(dir, API_SOCKET);
  await api.listen(socket); t.after(() => api.close());
  const env = { k: process.env.ANGELIA_SESSION_KEY, t: process.env.ANGELIA_API_TOKEN };
  t.after(() => { for (const [n, v] of [['ANGELIA_SESSION_KEY', env.k], ['ANGELIA_API_TOKEN', env.t]] as const) if (v === undefined) delete process.env[n]; else process.env[n] = v; });
  process.env.ANGELIA_SESSION_KEY = 'telegram:1'; process.env.ANGELIA_API_TOKEN = sessionToken(token, 'telegram:1');
  const out: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  try {
    await worktreeCall(['add', 'cli-x', '--from', 'main', '--repo', r.repo], socket);
    await worktreeCall(['list'], socket);
    await worktreeCall(['remove', 'cli-x'], socket);
    await assert.rejects(worktreeCall(['add'], socket), /usage/);
    await assert.rejects(worktreeCall(['add', 'y', '--from'], socket), /--from needs a value/);
    await assert.rejects(worktreeCall(['add', 'a', 'b', '--repo', r.repo], socket), /usage/);
    await assert.rejects(worktreeCall(['nope'], socket), /usage/);
  } finally { console.log = log; }
  const p = join(r.work, 'app-cli-x');
  assert.deepEqual(out, [p, `no files yet: check them out with  cd '${p}' && git reset -q --hard`, `cli-x  ${p}`, `removed ${p}`]);
});

test('safeGitEnv: adds safe.bareRepository=explicit after the entries already there, once', () => {
  const e = safeGitEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'cat' });
  assert.deepEqual([e.GIT_CONFIG_COUNT, e.GIT_CONFIG_KEY_0, e.GIT_CONFIG_KEY_1, e.GIT_CONFIG_VALUE_1], ['2', 'core.pager', 'safe.bareRepository', 'explicit']);
  assert.equal(safeGitEnv(e).GIT_CONFIG_COUNT, '2');
  assert.equal(childEnv({}).GIT_CONFIG_KEY_0, 'safe.bareRepository');
  // Git takes the last entry: a later `all` beats an earlier `explicit`, so explicit goes after it (recheck L3).
  const l = safeGitEnv({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'safe.bareRepository', GIT_CONFIG_VALUE_0: 'explicit', GIT_CONFIG_KEY_1: 'safe.bareRepository', GIT_CONFIG_VALUE_1: 'all' });
  assert.deepEqual([l.GIT_CONFIG_COUNT, l.GIT_CONFIG_KEY_2, l.GIT_CONFIG_VALUE_2], ['3', 'safe.bareRepository', 'explicit']);
  const got = spawnSync('git', ['config', '--get', 'safe.bareRepository'], { encoding: 'utf8', env: { ...process.env, ...l } });
  assert.equal(got.stdout.trim(), 'explicit');
});

test('bareRepoWarning: warns when the owner\'s git config lacks safe.bareRepository=explicit; reads includes, the last value, never our own env (review 3, L1)', () => {
  const home = trackRoot(realpathSync(mkdtempSync(join(tmpdir(), 'angelia-gh-'))));
  const cfg = join(home, 'gitconfig'), inc = join(home, 'inc');
  const warn = () => bareRepoWarning({ global: cfg });
  writeFileSync(cfg, '');
  assert.match(String(warn()), /safe.bareRepository explicit/);
  writeFileSync(cfg, '[safe]\n\tbareRepository = explicit\n');
  assert.equal(warn(), undefined);
  // Set in an included file: no warning.
  writeFileSync(inc, '[safe]\n\tbareRepository = explicit\n');
  writeFileSync(cfg, `[include]\n\tpath = ${inc}\n`);
  assert.equal(warn(), undefined, 'an [include] is read');
  // A later `all` in an included file wins, as it does for git.
  writeFileSync(inc, '[safe]\n\tbareRepository = all\n');
  writeFileSync(cfg, `[safe]\n\tbareRepository = explicit\n[include]\n\tpath = ${inc}\n`);
  assert.match(String(warn()), /safe.bareRepository explicit/, 'the last value counts');
  // Our own process env carries explicit (safeGitEnv at start): it must not hide the owner's gap.
  const saved = { ...process.env };
  try {
    safeGitEnv(process.env);
    writeFileSync(cfg, '');
    assert.match(String(warn()), /safe.bareRepository explicit/, 'our GIT_CONFIG_* entries are not the owner\'s config');
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
});

test('bareRepoWarning: git below 2.38 ignores the setting, so it says to update git, set or not (review 3, M3)', async () => {
  const home = trackRoot(realpathSync(mkdtempSync(join(tmpdir(), 'angelia-gh-'))));
  const cfg = join(home, 'gitconfig');
  writeFileSync(cfg, '[safe]\n\tbareRepository = explicit\n');
  for (const v of ['git version 2.37.9', 'git version 2.30.1 (Apple Git-130)', 'git version 1.9']) assert.match(String(bareRepoWarning({ global: cfg, version: v })), /older than 2\.38.*Update git/, v);
  for (const v of ['git version 2.38.0', 'git version 2.52.0', 'git version 3.0']) assert.equal(bareRepoWarning({ global: cfg, version: v }), undefined, v);
  assert.equal(oldGitWarning('git version 2.52.0'), undefined);
  // init only says to update: setting it would guard nothing.
  const { offerSafeGit } = await import('../src/instance/init.js');
  const said: string[] = [];
  let asked = false, sets = 0;
  await offerSafeGit({ ask: { say: (l: string) => { said.push(l); }, confirm: async () => { asked = true; return true; } } as never, safeGit: { warning: () => 'old', old: () => oldGitWarning('git version 2.30.0'), set: () => { sets++; } } });
  assert.equal(asked, false); assert.equal(sets, 0);
  assert.match(said.join('\n'), /Update git/);
});

test('sandboxedProfiles: only pi or agy, on the profile or a route, without sandbox: false (review 3, L6)', () => {
  const cfg = Config.parse({ profiles: { a: { cwd: '/tmp' }, b: { cwd: '/tmp', backend: 'pi' }, c: { cwd: '/tmp', backend: 'agy', sandbox: false }, d: { cwd: '/tmp' } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'a' }, { platform: 'telegram', chat: 2, profile: 'd', backend: 'agy' }] });
  assert.deepEqual(sandboxedProfiles(cfg), ['b', 'd']);
  assert.deepEqual(sandboxedProfiles(Config.parse({ profiles: { a: { cwd: '/tmp' } }, routes: [] })), []);
});

test('worktree: remove of a row whose folder is gone drops only its admin folder, so the branch can be added again', async () => {
  const r = rig();
  const wt = (await r.op({ repo: r.repo, branch: 'gone' })).path!;
  // The owner's own worktree on a disk not mounted now: a prune would drop it too (recheck L4).
  const own = join(r.root, 'disk', 'own');
  git(r.repo, 'worktree', 'add', '-q', '--no-checkout', own, '-b', 'own');
  rmSync(join(r.root, 'disk'), { recursive: true, force: true });
  rmSync(wt, { recursive: true, force: true });
  await r.op({ op: 'remove', name: 'gone' });
  assert.equal(existsSync(join(r.repo, '.git', 'worktrees', 'app-gone')), false);
  assert.equal(existsSync(join(r.repo, '.git', 'worktrees', 'own')), true, 'the owner\'s stale worktree stays');
  assert.equal((await r.op({ repo: r.repo, branch: 'gone' })).path, wt);
});

test('worktree: a broken repo in $TMPDIR does not break the branch check (recheck M1)', async () => {
  const tmp = trackRoot(realpathSync(mkdtempSync(join(tmpdir(), 'angelia-tb-'))));
  for (const d of ['objects', 'refs']) mkdirSync(join(tmp, d));
  writeFileSync(join(tmp, 'HEAD'), 'ref: refs/heads/main\n'); writeFileSync(join(tmp, 'config'), '[[[ broken\n');
  const old = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try { assert.equal(await checkBranch('fix-login'), undefined); } finally { if (old === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = old; }
});

test('worktree: a repo swapped for a plain folder inside a parent repo is refused; git never reaches the parent (review 3, M1)', async () => {
  const r = rig();
  // The profile's folders sit in a parent repo, as profiles sit in the workspace repo.
  git(r.root, 'init', '-q', '-b', 'main', '.'); writeFileSync(join(r.root, 'p.txt'), 'p\n'); git(r.root, 'add', 'p.txt'); git(r.root, 'commit', '-qm', 'parent');
  const made = await r.op({ repo: r.repo, branch: 'kept' });
  renameSync(r.repo, join(r.work, 'moved'));
  mkdirSync(r.repo);
  // The call the daemon makes after its check: with the repo named outright, git does not walk up.
  const top = await repoGit(r.repo, ['rev-parse', '--show-toplevel']);
  assert.equal(top.ok, false, `reached ${top.out}`);
  const plain = await repoGit(r.repo, ['worktree', 'list']);
  assert.equal(plain.ok, false);
  await assert.rejects(r.op({ repo: r.repo, branch: 'x' }), WorktreeError);
  await assert.rejects(r.op({ op: 'remove', name: 'kept' }), WorktreeError);
  assert.equal(git(r.root, 'worktree', 'list').stdout.trim().split('\n').length, 1, 'no worktree of the parent repo');
  assert.equal(existsSync(join(r.work, 'app-x')), false);
  assert.ok(existsSync(made.path!), 'the old worktree is left alone');
});

test('worktree: a dangling link at the worktree path counts as taken (review 3, L4)', async () => {
  const r = rig();
  const empty = join(r.root, 'empty-out');
  symlinkSync(empty, join(r.work, 'app-lnk'));
  await assert.rejects(r.op({ repo: r.repo, branch: 'lnk' }), /already exists/);
  mkdirSync(empty);
  await assert.rejects(r.op({ repo: r.repo, branch: 'lnk' }), /already exists/);
  assert.equal(existsSync(join(empty, '.git')), false, 'git wrote nothing through the link');
});

test('worktree: remove checks the row again against the profile\'s folders as they are now (review 3, L5)', async () => {
  const r = rig();
  const made = await r.op({ repo: r.repo, branch: 'gone-dir' });
  // The folder is taken out of the profile's folders: the row is not acted on.
  const other = join(r.root, 'elsewhere'); mkdirSync(other);
  await assert.rejects(worktreeOp({ op: 'remove', profile: 'p', roots: [other], name: 'gone-dir' }, r.state), /not inside this profile/);
  assert.ok(existsSync(made.path!), 'still there');
  // A row whose repo and worktree are both gone is dropped without git.
  const r2 = rig();
  const m2 = await r2.op({ repo: r2.repo, branch: 'b' });
  rmSync(m2.path!, { recursive: true }); rmSync(r2.repo, { recursive: true });
  assert.equal((await r2.op({ op: 'remove', name: 'b' })).branch, 'b');
  assert.deepEqual(JSON.parse(readFileSync(r2.state, 'utf8')), []);
});

test('cli: every angelia process, the daemon included, starts with safe.bareRepository=explicit in its own env (review 3, M2)', () => {
  const dir = trackRoot(realpathSync(mkdtempSync(join(tmpdir(), 'angelia-cli-env-'))));
  const out = join(dir, 'env.json'), pre = join(dir, 'pre.mjs');
  writeFileSync(pre, `process.on('exit', () => require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env)));\n`.replace("require('node:fs')", 'process.getBuiltinModule("node:fs")'));
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_CONFIG')) delete env[k];
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--import', pre, join(import.meta.dirname, '..', 'src', 'cli', 'cli.ts'), '--help'], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  const e = JSON.parse(readFileSync(out, 'utf8')) as NodeJS.ProcessEnv;
  const got = spawnSync('git', ['config', '--get', 'safe.bareRepository'], { cwd: '/', encoding: 'utf8', env: { ...e, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  assert.equal(got.stdout.trim(), 'explicit');
});
