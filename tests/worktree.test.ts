import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { checkBranch, worktreeOp, WorktreeError } from '../src/core/worktree.js';
import { SANDBOX_EXEC, sandboxed, sandboxProfile, type PiPolicy } from '../src/brain/pi-gate.js';
import { agySandboxProfile } from '../src/brain/agy.js';
import { API_SOCKET, ApiServer, loadOrMintToken, sessionToken } from '../src/daemon/api/server.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { post } from '../src/daemon/api/client.js';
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

test('worktree: a bad branch name is refused before git runs', () => {
  for (const b of ['', '-x', '--orphan', '../x', 'a/../b', 'a b', 'x;rm', '.hidden', 'a//b', 'a..b', 'x.lock', 'a/.b'])
    assert.ok(checkBranch(b), b);
  for (const b of ['fix-login', 'feat/x.1', 'v2_a']) assert.equal(checkBranch(b), undefined, b);
});

test('worktree: the daemon adds next to the repo with hooks off; outside repos, .git paths and bad refs are refused; list and remove are per profile', () => {
  const r = rig();
  assert.equal(git(r.repo, 'checkout', '-q', '-b', 'side').status, 0);
  assert.ok(existsSync(r.mark), 'control: the hook runs for plain git');
  rmSync(r.mark); git(r.repo, '-c', 'core.hooksPath=/dev/null', 'checkout', '-q', 'main'); git(r.repo, 'branch', 'spare');
  const made = r.op({ repo: join(r.repo), branch: 'feat/x' });
  assert.equal(made.path, join(r.work, 'app-feat-x'));
  assert.equal(readFileSync(join(r.work, 'app-feat-x', 'a.txt'), 'utf8'), 'a\n');
  assert.equal(existsSync(r.mark), false, 'no hook ran during add');
  assert.doesNotMatch(readFileSync(join(r.repo, '.git', 'config'), 'utf8'), /feat\/x/, 'no branch config written');
  // An existing branch is checked out as it is.
  assert.equal(r.op({ repo: r.repo, branch: 'side' }).path, join(r.work, 'app-side'));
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
  for (const [req, re] of refused) assert.throws(() => r.op(req), (e: Error) => e instanceof WorktreeError && re.test(e.message), JSON.stringify(req));
  assert.equal(existsSync(join(r.root, 'etc')), false);
  // A worktree inside the profile's repo is fine to name by its folder too.
  assert.equal(r.op({ repo: join(r.work, 'app-feat-x'), branch: 'from-wt' }).path, join(r.work, 'app-from-wt'));
  assert.deepEqual(r.op({ op: 'list' }).worktrees!.map((w) => w.branch), ['feat/x', 'side', 'from-wt']);
  assert.deepEqual(r.op({ op: 'list' }, 'q').worktrees, []);
  assert.throws(() => r.op({ op: 'remove', name: 'side' }, 'q'), /no worktree side/);
  assert.equal(r.op({ op: 'remove', name: 'side' }).path, join(r.work, 'app-side'));
  assert.equal(existsSync(join(r.work, 'app-side')), false);
  assert.equal(existsSync(r.mark), false);
});

/** The agent's side, under a real sandbox profile: edit and commit in the daemon's worktree; nothing
 *  that git would later run from can be planted. */
function agentSide(profile: string | null, r: ReturnType<typeof rig>, extra: string[] = []) {
  const wt = r.op({ repo: r.repo, branch: 'agent' }).path!;
  const sh = (cmd: string, cwd = wt) => spawnSync('/bin/bash', ['-c', profile === null ? cmd : sandboxed(cmd, profile)], { cwd, encoding: 'utf8' });
  const c = sh(`echo b > b.txt && git ${G.join(' ')} add b.txt && git ${G.join(' ')} commit -qm two && git log --oneline | wc -l`);
  assert.equal(c.status, 0, c.stderr);
  assert.equal(c.stdout.trim(), '2');
  assert.equal(git(r.repo, 'log', '--oneline', 'agent').stdout.split('\n').filter(Boolean).length, 2, 'the commit is in the repo');
  const g = join(r.repo, '.git');
  const refused = [
    `cd ${r.work} && git ${G.join(' ')} -C app worktree add -q ../app-own`,
    `echo x >> ${g}/config`, `touch ${g}/hooks/pre-commit`, `echo x > ${g}/info/attributes`, `mv ${g}/info ${g}/info2`,
    `mv ${wt}/.git ${wt}/g && mv ${wt}/g ${wt}/.git`, `echo "gitdir: /tmp" > ${wt}/.git`,
    `echo /tmp > ${g}/worktrees/app-agent/commondir`, `echo /tmp > ${g}/worktrees/app-agent/gitdir`, `echo x > ${g}/worktrees/app-agent/config.worktree`,
    `mkdir -p h && touch h/pre-commit && mv h ${g}/hooks2 && mv ${g}/hooks2 ${g}/hooks`, `mkdir ${g}/hooks/x`,
    `mkdir h3 && mv h3 ${g}/hooKs`, `touch ${g}/hooKs`, `touch ${g}/CONFIG`, `touch ${g}/commondir`,
    `mkdir -p ${r.work}/new && cd ${r.work}/new && git init -q .`, `mkdir -p ${r.work}/n2 && echo "gitdir: ${g}" > ${r.work}/n2/.git`,
    `mkdir -p ${g}/modules/s && echo x > ${g}/modules/s/config`,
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

test('worktree: control without a sandbox, every planted write below succeeds', () => {
  agentSide(null, rig());
});

test('worktree (pi sandbox): the agent edits and commits in the daemon\'s worktree; .git, config, hooks, commondir stay closed', { skip }, () => {
  const r = rig();
  agentSide(sandboxProfile([], r.root, { writable: [r.work] }), r);
});

test('worktree (agy sandbox): the same, and no .git in the gemini dir either', { skip }, () => {
  const r = rig();
  const gd = join(r.root, 'state', 'agy', 'mine');
  mkdirSync(gd, { recursive: true });
  const pol: PiPolicy = { mode: 'default', cwd: r.work, dirs: [], deny: [], sandbox: true };
  agentSide(agySandboxProfile(pol, gd), r, [`mkdir -p ${gd}/x && cd ${gd}/x && git init -q .`, `mkdir -p ${gd}/y && echo "gitdir: ${r.repo}/.git" > ${gd}/y/.git`]);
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
