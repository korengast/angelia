import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { childEnv, sandboxGitEnv } from '../src/brain/argv.js';
import { sandboxed, sandboxProfile, type PiPolicy } from '../src/brain/pi-gate.js';
import { agySandboxProfile } from '../src/brain/agy.js';
import { G, git, rig, skip } from './worktree-helpers.js';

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
