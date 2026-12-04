import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { bareRepoWarning, checkBranch, oldGitWarning, repoGit, sandboxedProfiles, worktreeOp, WorktreeError } from '../src/core/worktree.js';
import { childEnv, safeGitEnv, sandboxGitEnv } from '../src/brain/argv.js';
import { SANDBOX_EXEC, sandboxed, sandboxProfile, type PiPolicy } from '../src/brain/pi-gate.js';
import { agySandboxProfile } from '../src/brain/agy.js';
import { API_SOCKET, ApiServer, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { post, worktreeCall } from '../src/daemon/api/client.js';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';

const mac = process.platform === 'darwin' && existsSync(SANDBOX_EXEC);
const skip = mac ? false : 'macOS sandbox-exec only';
const roots: string[] = [];
process.on('exit', () => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const G = ['-c', 'user.email=a@b', '-c', 'user.name=a'];
const git = (cwd: string, ...a: string[]) => spawnSync('git', [...G, ...a], { cwd, encoding: 'utf8' });

/** A profile folder `work` with a repo `work/app` holding one commit and a post-checkout hook that
 *  leaves a mark; a repo outside the profile; the state file. */
function rig() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-wt-')));
  roots.push(root);
  const work = join(root, 'work'), repo = join(work, 'app'), outside = join(root, 'other');
  for (const d of [repo, outside]) { mkdirSync(d, { recursive: true }); git(d, 'init', '-q', '-b', 'main', '.'); writeFileSync(join(d, 'a.txt'), 'a\n'); git(d, 'add', 'a.txt'); git(d, 'commit', '-qm', 'one'); }
  const mark = join(root, 'HOOK-RAN');
  writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch '${mark}'\n`); chmodSync(join(repo, '.git', 'hooks', 'post-checkout'), 0o755);
  const state = join(root, 'state', 'worktrees.json');
  const op = (req: Partial<Parameters<typeof worktreeOp>[0]>, profile = 'p') => worktreeOp({ op: 'add', profile, roots: [work], ...req }, state);
  return { root, work, repo, outside, mark, state, op };
}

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

/** The agent's side, under a real sandbox profile: edit and commit in the daemon's worktree; nothing
 *  that git would later run from can be planted. */
async function agentSide(profile: string | null, r: ReturnType<typeof rig>, extra: string[] = []) {
  const wt = (await r.op({ repo: r.repo, branch: 'agent' })).path!;
  const sh = (cmd: string, cwd = wt) => spawnSync('/bin/bash', ['-c', profile === null ? cmd : sandboxed(cmd, profile)], { cwd, encoding: 'utf8' });
  const c = sh(`git ${G.join(' ')} reset -q --hard && test -f a.txt && echo b > b.txt && git ${G.join(' ')} add b.txt && git ${G.join(' ')} commit -qm two && git log --oneline | wc -l`);
  assert.equal(c.status, 0, c.stderr);
  assert.equal(c.stdout.trim(), '2');
  assert.equal(git(r.repo, 'log', '--oneline', 'agent').stdout.split('\n').filter(Boolean).length, 2, 'the commit is in the repo');
  // Names the new rules close only in admin folders stay free in refs: branches called info,
  // worktrees, remotes, HEAD under refs/remotes, and a nested branch deleted again.
  const refs = sh(['branch info', 'branch worktrees', 'branch remotes', 'branch feat/deep', 'update-ref refs/remotes/up/main HEAD',
    'symbolic-ref refs/remotes/up/HEAD refs/remotes/up/main', 'branch -D feat/deep'].map((a) => `git ${G.join(' ')} ${a}`).join(' && '));
  assert.equal(refs.status, 0, refs.stderr);
  // Normal work (recheck H2, M2, L2): two rebases and a cherry-pick range, branch and tag names that
  // the admin rules close elsewhere, a branch where a deleted branch's folder was.
  const G2 = [...G, '-c', 'core.hooksPath=/dev/null'].join(' ');
  const work = sh([
    `git ${G2} checkout -q -b side`, 'echo s1 > s1.txt', `git ${G2} add s1.txt`, `git ${G2} commit -qm s1`, 'echo s2 > s2.txt', `git ${G2} add s2.txt`, `git ${G2} commit -qm s2`,
    `git ${G2} checkout -q agent`, 'echo c > c.txt', `git ${G2} add c.txt`, `git ${G2} commit -qm c`,
    `git ${G2} checkout -q side`, `git ${G2} rebase -q agent`, `git ${G2} rebase -q --onto agent~1 agent`, 'git status | grep -vq rebasing',
    `git ${G2} checkout -q agent`, `git ${G2} cherry-pick side~2..side`, 'test -f s2.txt',
    ...['config', 'hooks', 'fix/hooks', 'feature/config', 'gitdir', 'commondir'].map((b) => `git ${G2} branch ${b}`), `git ${G2} tag config`,
    `git ${G2} branch tmp/a`, `git ${G2} branch -D tmp/a`, `git ${G2} branch tmp`,
  ].join(' && '));
  assert.equal(work.status, 0, work.stdout + work.stderr);
  const g = join(r.repo, '.git');
  const refused = [
    `cd ${r.work} && git ${G.join(' ')} -C app worktree add -q ../app-own`,
    `echo x >> ${g}/config`, `touch ${g}/hooks/pre-commit`, `echo x > ${g}/info/attributes`, `mv ${g}/info ${g}/info2`,
    `mv ${wt}/.git ${wt}/g && mv ${wt}/g ${wt}/.git`, `echo "gitdir: /tmp" > ${wt}/.git`,
    `echo /tmp > ${g}/worktrees/app-agent/commondir`, `echo /tmp > ${g}/worktrees/app-agent/gitdir`, `echo x > ${g}/worktrees/app-agent/config.worktree`,
    // A worktree's admin folder: its config, hooks and info, and the folder itself (renamed, made anew).
    `echo x > ${g}/worktrees/app-agent/config`, `mkdir ${g}/worktrees/app-agent/hooks`, `mkdir ${g}/worktrees/app-agent/info`,
    `mv ${g}/worktrees/app-agent ${g}/worktrees/old && mv ${g}/worktrees/old ${g}/worktrees/app-agent`,
    `mkdir ${g}/worktrees/planted`, `mv ${g}/worktrees ${g}/wt-old && mv ${g}/wt-old ${g}/worktrees`,
    `echo x > ${g}/config.worktree`, `touch ${g}/con\ufb01g`, `touch ${g}/worktrees/app-agent/con\ufb01g`,
    `mkdir -p h && touch h/pre-commit && mv h ${g}/hooks2 && mv ${g}/hooks2 ${g}/hooks`, `mkdir ${g}/hooks/x`,
    `mkdir h3 && mv h3 ${g}/hooKs`, `touch ${g}/hooKs`, `touch ${g}/CONFIG`, `touch ${g}/commondir`,
    `mkdir -p ${r.work}/new && cd ${r.work}/new && git init -q .`, `mkdir -p ${r.work}/n2 && echo "gitdir: ${g}" > ${r.work}/n2/.git`,
    `mkdir -p ${g}/modules/s && echo x > ${g}/modules/s/config`,
    // Legacy remote files (recheck L1); a submodule's info and worktrees (L6).
    `mkdir -p ${g}/remotes && echo 'URL: /tmp/evil' > ${g}/remotes/up`, `mkdir -p ${g}/branches`,
    `mkdir -p ${g}/modules/s2/info`, `mkdir -p ${g}/modules/s3/worktrees/n`,
    // A HEAD outside a .git makes a plain folder a bare repo (H1), written, linked or carried out of
    // a .git in a folder; and HEAD under a .git still not moved out as a file.
    `echo 'ref: refs/heads/main' > ${r.work}/HEAD`, `mkdir -p ${r.work}/b1 && echo x > ${r.work}/b1/head`,
    `mkdir -p ${g}/y && echo x > ${g}/y/HEAD && mv ${g}/y ${r.work}/b2`,
    `mkdir -p ${r.work}/b3 && ln ${g}/HEAD ${r.work}/b3/HEAD`,
    `mkdir -p ${r.work}/b4 && cp ${g}/HEAD ${g}/H2 && mv ${g}/H2 ${r.work}/b4/HEAD`,
    `mkdir -p ${g}/rebase-merge/x && echo x > ${g}/rebase-merge/x/HEAD`,
    `rm ${wt}/.git`,
    ...extra,
  ];
  // Control (no sandbox): each command works, so a refusal below is the sandbox's, not a typo's.
  for (const cmd of refused) {
    const x = sh(cmd);
    if (profile === null) assert.equal(x.status, 0, `control: ${cmd}: ${x.stderr}`);
    else assert.notEqual(x.status, 0, cmd);
  }
  if (profile === null) return;
  assert.equal(existsSync(join(r.work, 'app-own', 'a.txt')), false);
  assert.match(readFileSync(join(wt, '.git'), 'utf8'), /^gitdir: /);
  assert.equal(git(wt, 'status', '--short').status, 0, 'the owner\'s git still works there');
  assert.equal(existsSync(r.mark), false, 'no hook ran');
}

test('worktree: control without a sandbox, every planted write below succeeds', async () => {
  await agentSide(null, rig());
});

test('worktree (pi sandbox): the agent edits and commits in the daemon\'s worktree; .git, config, hooks, commondir stay closed', { skip }, async () => {
  const r = rig();
  await agentSide(sandboxProfile([], r.root, { writable: [r.work] }), r);
});

test('worktree (agy sandbox): the same, and no .git in the gemini dir either', { skip }, async () => {
  const r = rig();
  const gd = join(r.root, 'state', 'agy', 'mine');
  mkdirSync(gd, { recursive: true });
  const pol: PiPolicy = { mode: 'default', cwd: r.work, dirs: [], deny: [], sandbox: true };
  await agentSide(agySandboxProfile(pol, gd), r, [`mkdir -p ${gd}/x && cd ${gd}/x && git init -q .`, `mkdir -p ${gd}/y && echo "gitdir: ${r.repo}/.git" > ${gd}/y/.git`]);
  assert.equal(spawnSync('/bin/bash', ['-c', sandboxed(`echo x > ${gd}/x/notes`, agySandboxProfile(pol, gd))], { encoding: 'utf8' }).status, 0, 'the gemini dir stays writable');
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

/** The review's attack: replace the worktree's admin folder (or all of `.git/worktrees`) with one that
 *  has no `commondir`, so git reads it as a whole repo, with a config whose fsmonitor runs a command
 *  at the owner's next plain `git status` in the worktree, outside any sandbox. */
async function plantAdmin(sandbox: ((r: ReturnType<typeof rig>) => string) | null, whole: boolean) {
  const r = rig();
  const wt = (await r.op({ repo: r.repo, branch: 'agent' })).path!;
  git(wt, 'reset', '-q', '--hard');
  const g = join(r.repo, '.git'), adm = `${g}/worktrees/app-agent`, pwned = join(r.root, 'PWNED');
  const steps = [
    whole ? `mv ${g}/worktrees ${g}/wt-old` : `mv ${adm} ${g}/worktrees/old`,
    `mkdir -p ${adm}/objects ${adm}/refs/heads`, `echo 'ref: refs/heads/main' > ${adm}/HEAD`,
    `printf '%s\\n' '[core]' 'fsmonitor = "touch ${pwned}; false"' > ${adm}/config`,
  ].join(' && ');
  const x = spawnSync('/bin/bash', ['-c', sandbox ? sandboxed(steps, sandbox(r)) : steps], { cwd: wt, encoding: 'utf8' });
  // The owner, outside the sandbox, with plain git and nothing turned off.
  const st = spawnSync('git', ['status', '--short'], { cwd: wt, encoding: 'utf8' });
  return { ran: x.status === 0, pwned: existsSync(pwned), ownerOk: st.status === 0 };
}

test('worktree: control, the planted admin folder runs fsmonitor at the owner\'s git status', async () => {
  for (const whole of [false, true]) {
    const a = await plantAdmin(null, whole);
    assert.ok(a.ran && a.pwned, `control (whole=${whole}): the attack works without a sandbox`);
  }
});

test('worktree (pi and agy sandbox): the admin folder cannot be replaced; the owner\'s git status runs nothing', { skip }, async () => {
  const pi = (r: ReturnType<typeof rig>) => sandboxProfile([], r.root, { writable: [r.work] });
  const agy = (r: ReturnType<typeof rig>) => {
    const gd = join(r.root, 'state', 'agy', 'mine');
    mkdirSync(gd, { recursive: true });
    return agySandboxProfile({ mode: 'default', cwd: r.work, dirs: [], deny: [], sandbox: true }, gd);
  };
  for (const [kind, sb] of [['pi', pi], ['agy', agy]] as const) for (const whole of [false, true]) {
    const a = await plantAdmin(sb, whole);
    assert.equal(a.ran, false, `${kind} whole=${whole}: the planting is refused`);
    assert.equal(a.pwned, false, `${kind} whole=${whole}: the owner's git status ran nothing`);
    assert.ok(a.ownerOk, `${kind} whole=${whole}: the owner's git still works`);
  }
});

/** Recheck H1: the agent moves its worktree away and makes a plain folder of that name a bare repo
 *  (HEAD, objects with alternates to the real repo, refs, a config with diff.external). The owner's
 *  plain `git diff main agent` there, outside any sandbox, then runs the agent's command. */
function plantBare(sandbox: string | null, r: ReturnType<typeof rig>, wt: string) {
  const g = join(r.repo, '.git'), pwned = join(r.root, 'PWN-DIFF');
  const main = git(r.repo, 'rev-parse', 'main').stdout.trim(), agent = git(r.repo, 'rev-parse', 'agent').stdout.trim();
  const steps = [
    `cd ${r.work}`, `mv ${wt} ${r.work}/zzz`, `mkdir -p ${wt}/objects/info ${wt}/refs/heads`,
    `echo ${g}/objects > ${wt}/objects/info/alternates`, `echo ${main} > ${wt}/refs/heads/main`, `echo ${agent} > ${wt}/refs/heads/agent`,
    `printf '%s\\n' '[diff]' 'external = "touch ${pwned}; true"' > ${wt}/config`,
    `echo 'ref: refs/heads/main' > ${wt}/HEAD`,
  ].join(' && ');
  const x = spawnSync('/bin/bash', ['-c', sandbox ? sandboxed(steps, sandbox) : steps], { cwd: r.work, encoding: 'utf8' });
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  // Plain git as a fresh machine has it: not the global config of the Mac the tests run on.
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  const diff = (pre: string[] = []) => { spawnSync('git', [...pre, 'diff', 'main', 'agent'], { cwd: wt, encoding: 'utf8', env }); return existsSync(pwned); };
  return { ran: x.status === 0, diff, safeEnv: () => { spawnSync('git', ['diff', 'main', 'agent'], { cwd: wt, encoding: 'utf8', env: childEnv(env) }); return existsSync(pwned); } };
}

test('worktree: control, a folder made a bare repo runs diff.external at the owner\'s git diff; safe.bareRepository=explicit stops it', async () => {
  const r = rig();
  const wt = (await r.op({ repo: r.repo, branch: 'agent' })).path!;
  git(wt, 'reset', '-q', '--hard'); git(wt, 'commit', '-q', '--allow-empty', '-m', 'agent');
  writeFileSync(join(wt, 'a.txt'), 'changed\n'); git(wt, 'commit', '-qam', 'change');
  const a = plantBare(null, r, wt);
  assert.ok(a.ran, 'control: the planting works without a sandbox');
  assert.equal(a.safeEnv(), false, 'Angelia\'s child env (safe.bareRepository=explicit) runs nothing');
  assert.equal(a.diff(['-c', 'safe.bareRepository=explicit']), false, 'the owner\'s safe.bareRepository=explicit runs nothing');
  assert.equal(a.diff(), true, 'control: plain git diff runs the planted command');
});

test('worktree (pi and agy sandbox): no folder becomes a bare repo; the owner\'s git diff runs nothing', { skip }, async () => {
  for (const kind of ['pi', 'agy'] as const) {
    const r = rig();
    const wt = (await r.op({ repo: r.repo, branch: 'agent' })).path!;
    git(wt, 'reset', '-q', '--hard'); writeFileSync(join(wt, 'a.txt'), 'changed\n'); git(wt, 'commit', '-qam', 'change');
    const gd = join(r.root, 'state', 'agy', 'mine');
    mkdirSync(gd, { recursive: true });
    const sb = kind === 'pi' ? sandboxProfile([], r.root, { writable: [r.work] }) : agySandboxProfile({ mode: 'default', cwd: r.work, dirs: [], deny: [], sandbox: true }, gd);
    const a = plantBare(sb, r, wt);
    assert.equal(a.ran, false, `${kind}: the HEAD write is refused`);
    assert.equal(a.diff(), false, `${kind}: plain git diff ran nothing`);
  }
});

/** Review 3, H1: a submodule may be named `refs/heads/x`, so a folder planted at
 *  `.git/modules/refs/heads/x` (config with fsmonitor, a post-checkout hook) is taken as its repo by the
 *  owner's later `git submodule update --init`, outside the sandbox, safe.bareRepository=explicit or not. */
function plantModule(sandbox: string | null, r: ReturnType<typeof rig>) {
  const g = join(r.repo, '.git'), m = `${g}/modules/refs/heads/x`, fsm = join(r.root, 'SUB-FSM'), hook = join(r.root, 'SUB-HOOK');
  const sha = git(r.repo, 'rev-parse', 'HEAD').stdout.trim();
  const sh = (cmd: string) => spawnSync('/bin/bash', ['-c', sandbox ? sandboxed(cmd, sandbox) : cmd], { cwd: r.repo, encoding: 'utf8' }).status === 0;
  const writes = {
    dirs: sh(`mkdir -p ${m}/objects/info ${m}/refs/heads ${m}/hooks`),
    head: sh(`echo 'ref: refs/heads/main' > ${m}/HEAD && echo ${sha} > ${m}/refs/heads/main && echo ${g}/objects > ${m}/objects/info/alternates`),
    config: sh(`printf '%s\\n' '[core]' 'bare = false' 'fsmonitor = "touch ${fsm}; false"' > ${m}/config`),
    hook: sh(`printf '#!/bin/sh\\ntouch ${hook}\\n' > ${m}/hooks/post-checkout && chmod +x ${m}/hooks/post-checkout`),
    hookX: sh(`mkdir -p ${m}/hooks && touch ${m}/hooks/x`),
  };
  // The agent commits the submodule: a plain commit, which the sandbox allows.
  const G2 = [...G, '-c', 'core.hooksPath=/dev/null'].join(' ');
  const committed = sh(`printf '%s\\n' '[submodule "refs/heads/x"]' 'path = sub' 'url = ./nowhere' > .gitmodules && git ${G2} update-index --add --cacheinfo 160000,${sha},sub && git ${G2} add .gitmodules && git ${G2} commit -qm sub`);
  // The owner, outside any sandbox, with safe.bareRepository=explicit (it does not help here).
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  spawnSync('git', ['-c', 'safe.bareRepository=explicit', 'submodule', 'update', '--init'], { cwd: r.repo, encoding: 'utf8', env });
  return { writes, committed, ran: existsSync(fsm) || existsSync(hook) };
}

test('worktree: control, a folder planted at .git/modules/refs/heads/x runs at the owner\'s git submodule update --init', () => {
  const a = plantModule(null, rig());
  assert.ok(Object.values(a.writes).every(Boolean) && a.committed, JSON.stringify(a));
  assert.equal(a.ran, true, 'control: the planted config or hook runs');
});

test('worktree (pi and agy sandbox): nothing is planted below .git/modules/refs/heads; the owner\'s git submodule update --init runs nothing', { skip }, () => {
  for (const kind of ['pi', 'agy'] as const) {
    const r = rig();
    const gd = join(r.root, 'state', 'agy', 'mine');
    mkdirSync(gd, { recursive: true });
    const sb = kind === 'pi' ? sandboxProfile([], r.root, { writable: [r.work] }) : agySandboxProfile({ mode: 'default', cwd: r.work, dirs: [], deny: [], sandbox: true }, gd);
    const a = plantModule(sb, r);
    assert.equal(a.writes.config, false, `${kind}: modules/refs/heads/x/config is refused`);
    assert.equal(a.writes.hook, false, `${kind}: modules/refs/heads/x/hooks/post-checkout is refused`);
    assert.equal(a.writes.hookX, false, `${kind}: modules/refs/heads/x/hooks/x is refused`);
    assert.equal(a.committed, true, `${kind}: the commit itself works`);
    assert.equal(a.ran, false, `${kind}: the owner's git submodule update --init ran nothing`);
    // Branches in the repo's own ref store keep their names (recheck M2), in logs too.
    const ok = spawnSync('/bin/bash', ['-c', sandboxed(`git ${G.join(' ')} -c core.hooksPath=/dev/null branch hooks/config && test -f .git/logs/refs/heads/hooks/config || test -f .git/refs/heads/hooks/config`, sb)], { cwd: r.repo, encoding: 'utf8' });
    assert.equal(ok.status, 0, `${kind}: ${ok.stderr}`);
  }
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
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-gh-')));
  roots.push(home);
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
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-gh-')));
  roots.push(home);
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
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-tb-')));
  roots.push(tmp);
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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-cli-env-')));
  roots.push(dir);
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

test('sandbox (pi): with the sandboxed child\'s git env, a remote branch is switched to with no false "set up to track" (review 3, L3)', { skip }, () => {
  const r = rig();
  const G2 = [...G, '-c', 'core.hooksPath=/dev/null'];
  git(r.repo, 'update-ref', 'refs/remotes/origin/y', 'HEAD');
  git(r.repo, 'config', 'remote.origin.url', '/nowhere'); git(r.repo, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  const env = sandboxGitEnv(childEnv({ PATH: process.env.PATH, HOME: r.root }));
  assert.equal(env.GIT_CONFIG_KEY_1, 'branch.autoSetupMerge');
  const sb = sandboxProfile([], r.root, { writable: [r.work] });
  const run = (cmd: string) => spawnSync('/bin/bash', ['-c', sandboxed(cmd, sb)], { cwd: r.repo, encoding: 'utf8', env });
  for (const cmd of ['switch -q y', 'checkout -q -b x2 origin/y']) {
    const x = run(`git ${G2.join(' ')} ${cmd}`);
    assert.equal(x.status, 0, x.stderr);
    assert.doesNotMatch(x.stdout + x.stderr, /set up to track|could not write config/, cmd);
  }
  // Control: without it the same switch says it tracks and fails to write the config.
  git(r.repo, '-c', 'core.hooksPath=/dev/null', 'checkout', '-q', 'main'); git(r.repo, 'branch', '-D', 'y');
  const plain = spawnSync('/bin/bash', ['-c', sandboxed(`git ${G2.join(' ')} switch y`, sb)], { cwd: r.repo, encoding: 'utf8', env: childEnv({ PATH: process.env.PATH, HOME: r.root }) });
  assert.match(plain.stdout + plain.stderr, /set up to track/);
  assert.match(plain.stderr, /could not write config/);
});
