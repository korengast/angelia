import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';

/**
 * `angelia worktree add|list|remove`: the daemon makes a git worktree for a sandboxed agent, outside
 * the sandbox. The sandbox keeps every `.git` closed to the agent (a `.git` file names the repo git
 * reads config and hooks from, so the agent must not write one); the daemon writes it instead, only
 * for a repo inside the profile's own writable folders, at a path the daemon picks, with git's hooks
 * and fsmonitor off. It adds with --no-checkout: the files of an agent-made commit (its
 * .gitattributes, filters, LFS settings) are first checked out by the agent, inside the sandbox
 * (`git reset --hard`). Commits then run in the sandbox: they write objects, refs and the worktree's
 * index and HEAD, which the sandbox leaves open, never config, hooks, commondir or gitdir.
 * Every git call is async, so a slow repo never holds the daemon's other chats.
 */

export class WorktreeError extends Error {}

export interface WorktreeRow { profile: string; repo: string; path: string; branch: string; at: string }

/** git with nothing of the repo's that runs a program: no hooks, no fsmonitor, no pager, no prompt. */
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit', '-c', 'core.pager=cat', '-c', 'protocol.allow=never'];

function git(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): Promise<{ ok: boolean; out: string; err: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', ...extra };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[k];
  return new Promise((done) => {
    execFile('git', [...SAFE, ...args], { cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 4 << 20, env }, (e, out, err) =>
      done({ ok: !e, out: String(out ?? '').trim(), err: String(err ?? '').trim() || (e?.message ?? '') }));
  });
}

/** A path for a shell line: single-quoted. */
const shq = (p: string) => `'${p.replace(/'/g, `'\\''`)}'`;
const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
const real = (p: string) => { try { return realpathSync(p); } catch { return undefined; } };

/** A branch name git takes, that cannot be read as an option or leave its folder. */
export async function checkBranch(name: string): Promise<string | undefined> {
  if (!name || name.startsWith('-') || name.length > 200) return 'a branch name, not starting with -';
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) return 'a branch name of letters, digits, . _ / - only';
  if (name.split('/').some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.'))) return 'no empty, . or .. parts in a branch name';
  // At `/`, with no repo looked for: $TMPDIR is the agent's to write, and a repo planted there would
  // have its config read (a bad line there once broke every profile's `worktree add`).
  if (!(await git('/', ['check-ref-format', '--branch', name], { GIT_CEILING_DIRECTORIES: '/' })).ok) return `git does not take ${name} as a branch name`;
  return undefined;
}

/** The repo for a folder the agent names: its main checkout (a real `.git` folder), inside one of the
 *  profile's writable folders, never inside a `.git`. */
export async function resolveRepo(dir: string, roots: string[]): Promise<string> {
  if (!isAbsolute(dir)) throw new WorktreeError('the repo must be an absolute path');
  const d = real(dir);
  const rs = roots.map(real).filter((x): x is string => !!x);
  if (!d || !rs.some((r) => inside(r, d))) throw new WorktreeError(`${dir} is not inside this profile's own folders`);
  if (d.split(sep).some((s) => s.toLowerCase() === '.git')) throw new WorktreeError('not inside a .git folder');
  const common = await git(d, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common.ok) throw new WorktreeError(`${dir} is not in a git repo`);
  const c = real(common.out);
  if (!c || basename(c) !== '.git' || !lstatSync(c).isDirectory()) throw new WorktreeError('only a repo with a .git folder (no bare repo, no submodule)');
  const repo = dirname(c);
  if (!rs.some((r) => inside(r, repo))) throw new WorktreeError('that repo is not inside this profile\'s own folders');
  // The worktree goes next to the repo; that folder must be the profile's too (a repo that is itself
  // the profile's folder would put it outside, where the sandboxed agent cannot write).
  if (!rs.some((r) => inside(r, dirname(repo)))) throw new WorktreeError(`the worktree would go next to ${repo}, outside this profile's own folders: use a repo in a subfolder, or add the parent folder to add_dirs`);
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
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(rows, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

export interface WorktreeReq { op: 'add' | 'list' | 'remove'; profile: string; roots: string[]; repo?: string; branch?: string; from?: string; name?: string }

export type WorktreeResult = { ok: true; path?: string; branch?: string; worktrees?: WorktreeRow[]; next?: string };

/** No lock: each row change reads the state file again and saves it in one sync step, so no other
 *  call runs between, and git runs outside any queue (a slow git holds no other profile's calls). */
export async function worktreeOp(req: WorktreeReq, stateFile: string): Promise<WorktreeResult> {
  const rows = load(stateFile);
  const mine = rows.filter((r) => r.profile === req.profile);
  if (req.op === 'list') return { ok: true, worktrees: mine.filter((r) => existsSync(r.path)) };
  if (req.op === 'remove') {
    const name = req.name ?? '';
    const row = mine.find((r) => r.branch === name || r.path === name || basename(r.path) === name);
    if (!row) throw new WorktreeError(`no worktree ${name} made for this profile (angelia worktree list)`);
    if (existsSync(row.path)) {
      // Never checked out (no index yet): nothing in it to lose, and git would call every file deleted.
      const idx = await git(row.path, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
      const fresh = idx.ok && !existsSync(idx.out);
      const r = await git(row.repo, ['worktree', 'remove', ...(fresh ? ['--force'] : []), '--', row.path]);
      if (!r.ok) throw new WorktreeError(`git worktree remove: ${r.err} (commit or drop the changes first)`);
    } else {
      // The folder is gone: git's admin folder for it stays, and the agent cannot remove it (.git/worktrees
      // is closed to it), so a new add of that branch would fail. `remove --force` drops only this one;
      // a prune would drop every stale worktree of the repo, the owner's on an unmounted disk too (recheck L4).
      await git(row.repo, ['worktree', 'remove', '--force', '--', row.path]);
    }
    // Read again and saved at once (sync, so no other call runs between): git ran unlocked, and a
    // slow git in one profile holds no other call (recheck L5).
    save(stateFile, load(stateFile).filter((r) => !(r.profile === row.profile && r.path === row.path)));
    return { ok: true, path: row.path, branch: row.branch };
  }
  const branch = req.branch ?? '';
  const bad = await checkBranch(branch);
  if (bad) throw new WorktreeError(bad);
  const repo = await resolveRepo(req.repo ?? '', req.roots);
  const path = worktreePath(repo, branch);
  if (existsSync(path)) throw new WorktreeError(`${path} already exists`);
  const exists = (await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok;
  let args: string[];
  if (exists) {
    if (req.from) throw new WorktreeError(`branch ${branch} exists already; leave out --from`);
    args = ['worktree', 'add', '--no-checkout', '--', path, branch];
  } else {
    const from = req.from ?? 'HEAD';
    if (from.startsWith('-') || !/^[A-Za-z0-9._/~^@-]+$/.test(from)) throw new WorktreeError('--from must be a branch, tag or commit');
    const c = await git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${from}^{commit}`]);
    if (!c.ok) throw new WorktreeError(`${from} is not a commit in ${repo}`);
    // The commit, not the name: nothing to track, so git writes no branch config.
    args = ['worktree', 'add', '--no-checkout', '--no-track', '-b', branch, '--', path, c.out];
  }
  const r = await git(repo, args);
  if (!r.ok) throw new WorktreeError(`git worktree add: ${r.err}`);
  try { save(stateFile, [...load(stateFile), { profile: req.profile, repo, path, branch, at: new Date().toISOString() }]); }
  catch (e) {
    // No row means no `remove` later: take the worktree away again (the branch stays, as git leaves it).
    await git(repo, ['worktree', 'remove', '--force', '--', path]);
    throw new WorktreeError(`could not record the worktree, so it was removed again: ${(e as Error).message}`);
  }
  return { ok: true, path, branch, next: `cd ${shq(path)} && git reset -q --hard` };
}

/** For `angelia status` and check-config: the owner's own git, outside every sandbox, reads a folder a
 *  sandboxed agent made into a bare repo, and runs that repo's config (diff.external at `git diff`),
 *  unless the owner's global config says safe.bareRepository=explicit. `file`: a config file to read
 *  instead of the global one (tests). */
export function bareRepoWarning(file?: string): string | undefined {
  const r = spawnSync('git', ['config', ...(file ? ['--file', file] : ['--global']), '--get', 'safe.bareRepository'], { encoding: 'utf8', timeout: 5000 });
  if (r.error) return undefined;
  if (r.stdout.trim().toLowerCase() === 'explicit') return undefined;
  return 'your git reads any folder as a bare repo, so a folder a sandboxed agent planted can run a command at your git diff there. Run: git config --global safe.bareRepository explicit';
}
