import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { versionAtLeast } from '../brain/argv.js';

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

/** git on one repo, named outright: `--git-dir` and `--work-tree` and a ceiling at its parent, so git
 *  never looks for a repo by itself. Between resolveRepo and a later call the agent may move the repo
 *  away and leave a plain folder there; discovery would then walk up to a parent repo (the workspace
 *  repo that holds every profile) and act on it (review 3, M1). */
export function repoGit(repo: string, args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  return git(repo, ['--git-dir', join(repo, '.git'), '--work-tree', repo, ...args], { GIT_CEILING_DIRECTORIES: dirname(repo) });
}

/** Anything at the path, a dangling link too (existsSync follows links: a link the agent later points
 *  at an empty outside folder would read as free; review 3, L4). */
const taken = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };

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
  // Discovery stops at the profile's folder that holds it: never a repo above the profile's folders.
  const ceiling = rs.filter((r) => inside(r, d)).map((r) => dirname(r)).join(':');
  const common = await git(d, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { GIT_CEILING_DIRECTORIES: ceiling });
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
    const drop = () => save(stateFile, load(stateFile).filter((r) => !(r.profile === row.profile && r.path === row.path)));
    // Repo and worktree both gone: nothing for git to do, only the row.
    if (!taken(row.repo) && !taken(row.path)) { drop(); return { ok: true, path: row.path, branch: row.branch }; }
    // The state file's paths, checked again against the profile's folders as they are now: a folder
    // taken out of add_dirs since, or a repo moved, is not acted on (review 3, L5).
    const repo = await resolveRepo(row.repo, req.roots);
    if (repo !== row.repo || row.path !== worktreePath(repo, row.branch)) throw new WorktreeError(`${row.path} is no longer a worktree of ${row.repo} in this profile's own folders`);
    if (taken(row.path)) {
      // Never checked out (no index yet): nothing in it to lose, and git would call every file deleted.
      const idx = await git(row.path, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { GIT_CEILING_DIRECTORIES: dirname(row.path) });
      const fresh = idx.ok && !existsSync(idx.out);
      const r = await repoGit(repo, ['worktree', 'remove', ...(fresh ? ['--force'] : []), '--', row.path]);
      if (!r.ok) throw new WorktreeError(`git worktree remove: ${r.err} (commit or drop the changes first)`);
    } else {
      // The folder is gone: git's admin folder for it stays, and the agent cannot remove it (.git/worktrees
      // is closed to it), so a new add of that branch would fail. `remove --force` drops only this one;
      // a prune would drop every stale worktree of the repo, the owner's on an unmounted disk too (recheck L4).
      await repoGit(repo, ['worktree', 'remove', '--force', '--', row.path]);
    }
    // Read again and saved at once (sync, so no other call runs between): git ran unlocked, and a
    // slow git in one profile holds no other call (recheck L5).
    drop();
    return { ok: true, path: row.path, branch: row.branch };
  }
  const branch = req.branch ?? '';
  const bad = await checkBranch(branch);
  if (bad) throw new WorktreeError(bad);
  const repo = await resolveRepo(req.repo ?? '', req.roots);
  const path = worktreePath(repo, branch);
  if (taken(path)) throw new WorktreeError(`${path} already exists`);
  const exists = (await repoGit(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok;
  let args: string[];
  if (exists) {
    if (req.from) throw new WorktreeError(`branch ${branch} exists already; leave out --from`);
    args = ['worktree', 'add', '--no-checkout', '--', path, branch];
  } else {
    const from = req.from ?? 'HEAD';
    if (from.startsWith('-') || !/^[A-Za-z0-9._/~^@-]+$/.test(from)) throw new WorktreeError('--from must be a branch, tag or commit');
    const c = await repoGit(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${from}^{commit}`]);
    if (!c.ok) throw new WorktreeError(`${from} is not a commit in ${repo}`);
    // The commit, not the name: nothing to track, so git writes no branch config.
    args = ['worktree', 'add', '--no-checkout', '--no-track', '-b', branch, '--', path, c.out];
  }
  const r = await repoGit(repo, args);
  if (!r.ok) throw new WorktreeError(`git worktree add: ${r.err}`);
  // Made in the repo that was checked: a swap between the check and the add (a link put at the repo's
  // place) would have made a worktree of another repo. Then it is taken away again.
  const madeIn = await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { GIT_CEILING_DIRECTORIES: dirname(path) });
  if (!madeIn.ok || real(madeIn.out) !== join(repo, '.git')) {
    rmSync(path, { recursive: true, force: true });
    throw new WorktreeError(`${repo} changed while the worktree was made; nothing was kept`);
  }
  try { save(stateFile, [...load(stateFile), { profile: req.profile, repo, path, branch, at: new Date().toISOString() }]); }
  catch (e) {
    // No row means no `remove` later: take the worktree away again (the branch stays, as git leaves it).
    await repoGit(repo, ['worktree', 'remove', '--force', '--', path]);
    throw new WorktreeError(`could not record the worktree, so it was removed again: ${(e as Error).message}`);
  }
  return { ok: true, path, branch, next: `cd ${shq(path)} && git reset -q --hard` };
}

/** Git below 2.38 ignores safe.bareRepository: the setting is then there and guards nothing (review 3, M3). */
export const SAFE_GIT_MIN = '2.38.0';

/** Undefined when this git honours safe.bareRepository (or its version cannot be read). `version`: the
 *  `git version` line to judge instead of running git (tests). */
export function oldGitWarning(version?: string): string | undefined {
  const line = version ?? spawnSync('git', ['version'], { encoding: 'utf8', timeout: 5000 }).stdout ?? '';
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(line);
  if (!m || versionAtLeast(`${m[1]}.${m[2]}.${m[3] ?? 0}`, SAFE_GIT_MIN)) return undefined;
  return `your git is ${m[0]}, older than 2.38, and ignores safe.bareRepository: a folder a sandboxed agent planted as a bare repo can run a command at your git diff there. Update git.`;
}

/** For `angelia status`, check-config and init: the owner's own git, outside every sandbox, reads a
 *  folder a sandboxed agent made into a bare repo, and runs that repo's config (diff.external at `git
 *  diff`), unless the owner's git says safe.bareRepository=explicit. Read as plain git reads it outside
 *  any repo: system and global config with their `[include]`s, the last value winning (review 3, L1),
 *  and none of our own GIT_CONFIG_* entries (safeGitEnv puts explicit in every process of ours).
 *  `o.global`: a config file to read as the global one, with no system config (tests). */
export function bareRepoWarning(o: { global?: string; version?: string } = {}): string | undefined {
  const old = oldGitWarning(o.version);
  if (old) return old;
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  env.GIT_CEILING_DIRECTORIES = '/';
  if (o.global) Object.assign(env, { GIT_CONFIG_GLOBAL: o.global, GIT_CONFIG_NOSYSTEM: '1' });
  const r = spawnSync('git', ['config', '--includes', '--get', 'safe.bareRepository'], { cwd: '/', encoding: 'utf8', timeout: 5000, env });
  if (r.error) return undefined;
  if (r.stdout.trim().toLowerCase() === 'explicit') return undefined;
  return 'your git reads any folder as a bare repo, so a folder a sandboxed agent planted can run a command at your git diff there. Run: git config --global safe.bareRepository explicit';
}

/** Profiles whose agent runs in Angelia's macOS sandbox (pi or agy, on the profile or a route, and
 *  not `sandbox: false`): only they can plant a bare repo, so only then is the warning worth showing
 *  (review 3, L6). */
export function sandboxedProfiles(cfg: { profiles: Record<string, { backend?: string; sandbox?: boolean }>; routes: { profile: string; backend?: string }[] }): string[] {
  const boxed = (b?: string) => b === 'pi' || b === 'agy';
  return Object.entries(cfg.profiles).filter(([name, p]) => p.sandbox !== false
    && (boxed(p.backend) || cfg.routes.some((r) => r.profile === name && boxed(r.backend)))).map(([name]) => name);
}
