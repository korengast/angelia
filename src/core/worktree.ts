import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';

/**
 * `angelia worktree add|list|remove`: the daemon makes a git worktree for a sandboxed agent, outside
 * the sandbox. The sandbox keeps every `.git` closed to the agent (a `.git` file names the repo git
 * reads config and hooks from, so the agent must not write one); the daemon writes it instead, only
 * for a repo inside the profile's own writable folders, at a path the daemon picks, with git's hooks
 * and fsmonitor off. Commits then run in the sandbox: they write objects, refs and the worktree's
 * index and HEAD, which the sandbox leaves open, never config, hooks, commondir or gitdir.
 */

export class WorktreeError extends Error {}

export interface WorktreeRow { profile: string; repo: string; path: string; branch: string; at: string }

/** git with nothing of the repo's that runs a program: no hooks, no fsmonitor, no pager, no prompt. */
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit', '-c', 'core.pager=cat', '-c', 'protocol.allow=never'];

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', [...SAFE, ...args], {
    cwd, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined },
  });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() || (r.error?.message ?? '') };
}

const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
const real = (p: string) => { try { return realpathSync(p); } catch { return undefined; } };

/** A branch name git takes, that cannot be read as an option or leave its folder. */
export function checkBranch(name: string): string | undefined {
  if (!name || name.startsWith('-') || name.length > 200) return 'a branch name, not starting with -';
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) return 'a branch name of letters, digits, . _ / - only';
  if (name.split('/').some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.'))) return 'no empty, . or .. parts in a branch name';
  if (spawnSync('git', ['check-ref-format', '--branch', name], { encoding: 'utf8' }).status !== 0) return `git does not take ${name} as a branch name`;
  return undefined;
}

/** The repo for a folder the agent names: its main checkout (a real `.git` folder), inside one of the
 *  profile's writable folders, never inside a `.git`. */
export function resolveRepo(dir: string, roots: string[]): string {
  if (!isAbsolute(dir)) throw new WorktreeError('the repo must be an absolute path');
  const d = real(dir);
  const rs = roots.map(real).filter((x): x is string => !!x);
  if (!d || !rs.some((r) => inside(r, d))) throw new WorktreeError(`${dir} is not inside this profile's own folders`);
  if (d.split(sep).some((s) => s.toLowerCase() === '.git')) throw new WorktreeError('not inside a .git folder');
  const common = git(d, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common.ok) throw new WorktreeError(`${dir} is not in a git repo`);
  const c = real(common.out);
  if (!c || basename(c) !== '.git' || !lstatSync(c).isDirectory()) throw new WorktreeError('only a repo with a .git folder (no bare repo, no submodule)');
  const repo = dirname(c);
  if (!rs.some((r) => inside(r, repo))) throw new WorktreeError('that repo is not inside this profile\'s own folders');
  return repo;
}

/** Where the daemon puts a worktree: next to the repo, `<repo>-<branch with / as ->`. */
export function worktreePath(repo: string, branch: string): string {
  return join(dirname(repo), `${basename(repo)}-${branch.replace(/\//g, '-')}`);
}

function load(file: string): WorktreeRow[] {
  try { const v = JSON.parse(readFileSync(file, 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
}
function save(file: string, rows: WorktreeRow[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(rows, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
}

export interface WorktreeReq { op: 'add' | 'list' | 'remove'; profile: string; roots: string[]; repo?: string; branch?: string; from?: string; name?: string }

export function worktreeOp(req: WorktreeReq, stateFile: string): { ok: true; path?: string; branch?: string; worktrees?: WorktreeRow[] } {
  const rows = load(stateFile);
  const mine = rows.filter((r) => r.profile === req.profile);
  if (req.op === 'list') return { ok: true, worktrees: mine.filter((r) => existsSync(r.path)) };
  if (req.op === 'remove') {
    const name = req.name ?? '';
    const row = mine.find((r) => r.branch === name || r.path === name || basename(r.path) === name);
    if (!row) throw new WorktreeError(`no worktree ${name} made for this profile (angelia worktree list)`);
    if (existsSync(row.path)) {
      const r = git(row.repo, ['worktree', 'remove', '--', row.path]);
      if (!r.ok) throw new WorktreeError(`git worktree remove: ${r.err} (commit or drop the changes first)`);
    }
    save(stateFile, rows.filter((r) => r !== row));
    return { ok: true, path: row.path, branch: row.branch };
  }
  const branch = req.branch ?? '';
  const bad = checkBranch(branch);
  if (bad) throw new WorktreeError(bad);
  const repo = resolveRepo(req.repo ?? '', req.roots);
  const path = worktreePath(repo, branch);
  if (existsSync(path)) throw new WorktreeError(`${path} already exists`);
  const exists = git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
  let args: string[];
  if (exists) {
    if (req.from) throw new WorktreeError(`branch ${branch} exists already; leave out --from`);
    args = ['worktree', 'add', '--', path, branch];
  } else {
    const from = req.from ?? 'HEAD';
    if (from.startsWith('-') || !/^[A-Za-z0-9._/~^@-]+$/.test(from)) throw new WorktreeError('--from must be a branch, tag or commit');
    const c = git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${from}^{commit}`]);
    if (!c.ok) throw new WorktreeError(`${from} is not a commit in ${repo}`);
    // The commit, not the name: nothing to track, so git writes no branch config.
    args = ['worktree', 'add', '--no-track', '-b', branch, '--', path, c.out];
  }
  const r = git(repo, args);
  if (!r.ok) throw new WorktreeError(`git worktree add: ${r.err}`);
  save(stateFile, [...rows, { profile: req.profile, repo, path, branch, at: new Date().toISOString() }]);
  return { ok: true, path, branch };
}
