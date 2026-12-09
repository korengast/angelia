import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SANDBOX_EXEC } from '../src/brain/pi-gate.js';
import { worktreeOp } from '../src/core/worktree.js';

export const mac = process.platform === 'darwin' && existsSync(SANDBOX_EXEC);
export const skip = mac ? false : 'macOS sandbox-exec only';
const roots: string[] = [];
process.on('exit', () => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

export function trackRoot(root: string): string {
  roots.push(root);
  return root;
}

export const G = ['-c', 'user.email=a@b', '-c', 'user.name=a'];
export const git = (cwd: string, ...a: string[]) => spawnSync('git', [...G, ...a], { cwd, encoding: 'utf8' });

/** A profile folder `work` with a repo `work/app` holding one commit and a post-checkout hook that
 *  leaves a mark; a repo outside the profile; the state file. */
export function rig() {
  const root = trackRoot(realpathSync(mkdtempSync(join(tmpdir(), 'angelia-wt-'))));
  const work = join(root, 'work'), repo = join(work, 'app'), outside = join(root, 'other');
  for (const d of [repo, outside]) { mkdirSync(d, { recursive: true }); git(d, 'init', '-q', '-b', 'main', '.'); writeFileSync(join(d, 'a.txt'), 'a\n'); git(d, 'add', 'a.txt'); git(d, 'commit', '-qm', 'one'); }
  const mark = join(root, 'HOOK-RAN');
  writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch '${mark}'\n`); chmodSync(join(repo, '.git', 'hooks', 'post-checkout'), 0o755);
  const state = join(root, 'state', 'worktrees.json');
  const op = (req: Partial<Parameters<typeof worktreeOp>[0]>, profile = 'p') => worktreeOp({ op: 'add', profile, roots: [work], ...req }, state);
  return { root, work, repo, outside, mark, state, op };
}
