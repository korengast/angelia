import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { childEnv } from '../src/brain/argv.js';
import { sandboxed, sandboxProfile } from '../src/brain/pi-gate.js';
import { agySandboxProfile } from '../src/brain/agy.js';
import { G, git, rig, skip } from './worktree-helpers.js';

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
