import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATE_DIR } from './daemon.js';
import { readService, serviceInstalled, type ServiceProgram } from './service.js';
import { nodeAdvice, nodeFixProblem } from './node-fix.js';
import { daemonOwner, ROOT_RESTART, type Owner } from './owner.js';

/**
 * `angelia update`: replace the installed package with the newest signed release of its source, and
 * say what changed. The instance is out of reach by construction: the source is cloned and built in
 * a temp folder, and the only write outside it is `npm i -g` of the packed tarball, into npm's global
 * folder. That is the same path as a first install, so an update cannot drift from it.
 *
 * What it installs is checked three ways before anything is built:
 * - a release is a tag `vX.Y.Z` signed by a key in the **installed** copy's `allowed_signers`, never
 *   the one that came with the download, so a changed account cannot ship a tag this copy accepts
 *   (a copy with no keys refuses; install.sh checks the first install against the key it carries);
 * - the installed commit must be in the new one's history, so a rewritten or older source is not
 *   taken for an update (`--force` overrides this one, and only this one);
 * - no dependency runs an install script: `npm ci --ignore-scripts`, then this package's own build;
 *   the tarball carries every dependency at its locked version, so the install resolves nothing.
 * `--head` installs the branch tip instead, unsigned, and says so: that is for development.
 * A Node without the fix for CVE-2026-111497 (node-fix.ts) gets a warning, not a refusal: refusing
 * would not take the daemon off its Node, and it would keep Angelia's own security fixes out.
 *
 * It never restarts anything. The running daemon keeps the code it loaded; the user restarts when
 * it suits them, from a chat (/restart) or a terminal.
 */

/** The package a script belongs to: the nearest folder above it, links resolved, with a package.json. */
export function packageOf(script: string): string | undefined {
  let dir: string;
  try { dir = dirname(realpathSync(script)); } catch { return undefined; }
  for (let i = 0; i < 6; i++, dir = dirname(dir)) if (existsSync(join(dir, 'package.json'))) return dir;
  return undefined;
}

/**
 * A warning when PATH holds more than one copy of Angelia, or undefined. The first one is what a
 * shell runs, so a stale copy there (an old 0.2.1 under nvm, say) answers `angelia update` with its
 * own old code and old keys, while the copy the user meant sits further down, never asked.
 */
function ownPackage(root: string): boolean {
  try { return (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: unknown }).name === 'angelia-gateway'; } catch { return false; }
}

export function pathCopiesWarning(path = process.env.PATH ?? ''): string | undefined {
  const copies: { bin: string; root: string }[] = [];
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const bin = join(dir, 'angelia');
    try { if (!statSync(bin).isFile()) continue; accessSync(bin, constants.X_OK); } catch { continue; }
    const root = packageOf(bin);
    // Only Angelia's own package: another tool's `angelia` is no copy of it.
    if (root && ownPackage(root) && !copies.some((c) => c.root === root)) copies.push({ bin, root });
  }
  if (copies.length < 2) return undefined;
  const version = (root: string) => { try { return (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }).version ?? '?'; } catch { return '?'; } };
  const list = copies.map((c) => `${c.bin} (${version(c.root)}, ${c.root})`).join('; ');
  return `${copies.length} copies of angelia are on PATH, and a shell runs the first: ${list}. Remove the ones you do not use (npm rm -g ${packageName(copies[0].root)}, with that copy's Node first on PATH).`;
}

/**
 * Why the copy just updated is not the one the service runs, or undefined when it is. With two
 * Node installs (nvm and Homebrew, say) `npm i -g` goes to whichever npm comes first on PATH, while
 * launchd starts the one written in its plist: the update then lands where nothing runs it.
 */
export function serviceMismatch(updated: string, prog: ServiceProgram | undefined): string | undefined {
  if (!prog) return undefined;
  if (!existsSync(prog.entry)) return `The service starts ${prog.entry}, which no longer exists, so it cannot run any copy. Write it again: angelia service install <routing.yaml>`;
  const runs = packageOf(prog.entry);
  let here: string;
  try { here = realpathSync(updated); } catch { return undefined; }
  if (!runs || runs === here) return undefined;
  return `The service does not run this copy: it starts ${runs}, and this update went to ${here}. Update that one with its own Node first on PATH: PATH=${dirname(prog.node)}:$PATH angelia update`;
}

/**
 * What is wrong with the Node the service starts (the plist's ProgramArguments[0]), or undefined when
 * it has the fix. That one, not the Node this update runs on, is the one under the daemon: a shell
 * can have a fixed Node first on PATH while launchd still starts an older one by its own path.
 */
export function serviceNodeProblem(prog: ServiceProgram | undefined): string | undefined {
  // A unit that starts the `angelia` command names no node.
  if (!prog || prog.node === prog.entry) return undefined;
  const r = spawnSync(prog.node, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
    // This update's NODE_OPTIONS can carry flags an older Node does not know, and it would fail for that.
    env: { ...process.env, NODE_OPTIONS: '' } });
  if (r.status !== 0) return `The service starts the Node ${prog.node}, which did not run (${r.error?.message ?? (r.stderr || `exit ${r.status}`).trim()}). Write the service file again: angelia service install <routing.yaml>`;
  const open = nodeFixProblem(r.stdout.trim(), prog.node);
  return open && `The service's ${open}: ${nodeAdvice(prog.node)}`;
}

/** The installed package's root: dist/daemon/update.js lives two levels down. */
export function packageRoot(): string {
  return dirname(dirname(dirname(fileURLToPath(import.meta.url))));
}

export interface Build { commit: string | null; dirty?: boolean; built?: string; tag?: string }

/** The build stamp, or undefined when the copy has none. A stamp that cannot be read is an error, not
 *  "no stamp": with no installed commit the ancestry check has nothing to check, and would pass. */
export function readBuild(root = packageRoot()): Build | undefined {
  const file = join(root, 'dist', 'build.json');
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
  try { return JSON.parse(text) as Build; } catch { throw new Error(`${file} is not valid JSON, so the installed commit is unknown. Reinstall with install.sh.`); }
}

/** This package's npm name, which is also its folder under npm's global root. */
export function packageName(root = packageRoot()): string {
  try { return (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: string }).name ?? 'angelia-gateway'; } catch { return 'angelia-gateway'; }
}

/** The git URL in package.json, without npm's `git+` prefix. */
export function defaultSource(root = packageRoot()): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { repository?: string | { url?: string } };
    const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
    return url?.replace(/^git\+/, '');
  } catch { return undefined; }
}

/**
 * Why this copy must not be updated this way, if it must not. A checkout (tsx, npm link) is updated
 * with git; replacing a linked global install would cut the link and silently swap a dev tree for a
 * release. A global folder inside the instance would put npm's writes where the user's content is.
 */
export function refusal(root: string, globalRoot: string, stateDir = STATE_DIR, name = packageName(root)): string | undefined {
  if (existsSync(join(root, '.git'))) return `this angelia runs from a checkout (${root}). Update it with git pull and npm run build.`;
  const installed = join(globalRoot, name);
  try {
    if (lstatSync(installed).isSymbolicLink()) return `the global angelia is a link to a checkout (${installed}). Update the checkout with git, or npm unlink it first.`;
  } catch {}
  const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);
  if (inside(resolve(globalRoot), resolve(stateDir))) return `npm's global folder (${globalRoot}) is inside the instance (${stateDir}); refusing to write there.`;
  return undefined;
}

/** The rest of PATH in a command for root: never the PATH of the user who pastes it, whose folders others may write to. */
const ROOT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** A word for a shell command shown to the user: quoted only when it needs it. */
const sh = (s: string): string => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Linux: why this user cannot update the code that runs, with the steps for root, or undefined when they can.
 * Under a system unit the code usually belongs to root on purpose, so that no agent can change it. Asked
 * before anything is fetched: `npm i -g` would find out only at the end. A system unit that runs another copy
 * than npm's global one is refused as well: the update would land where nothing runs it.
 */
export function rootOwnedCode(target: string, owner: Owner, platform: NodeJS.Platform = process.platform,
  writable: (p: string) => boolean = (p) => { try { accessSync(p, constants.W_OK); return true; } catch { return false; } }): string | undefined {
  if (platform !== 'linux') return undefined;
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const unit = owner.kind === 'system' ? owner.unit : undefined;
  const prog = unit?.program;
  const runs = (prog && packageOf(prog.entry)) ?? real(target);
  const other = runs !== real(target);
  // The package folder, and for npm the one it sits in too: npm renames the old copy there.
  const checkout = existsSync(join(runs, '.git'));
  const locked = (checkout ? [runs] : [runs, dirname(runs)]).find((p) => existsSync(p) && !writable(p));
  if (!locked && !other) return undefined;
  const why = locked
    ? `this user cannot write to ${locked}, where the code of ${unit ? `the system unit ${unit.file}` : 'angelia'} is`
    : `the system unit ${unit!.file} runs the copy in ${runs}, and this update would go to ${target}`;
  const node = prog?.node ?? process.execPath, own = join(runs, 'dist', 'cli', 'cli.js');
  // npm's global folder may hold no copy yet: then the one that runs now.
  const entry = prog?.entry ?? (existsSync(own) ? own : process.argv[1] ?? own);
  // npm's prefix, so that root's npm writes to this copy and not to a global folder of its own.
  const prefix = /^(.*)\/lib\/node_modules\/[^/]+$/.exec(runs)?.[1];
  const sudo = locked ? 'sudo ' : '';
  // Neither git nor npm put it there, so no `angelia update` can replace it: root's would go to root's own npm folder.
  if (!checkout && !prefix) {
    return `${why}. Nothing was changed. angelia update cannot update that copy: it is no git checkout and not in an npm global folder. ${locked ? 'As root, replace' : 'Replace'} it by hand: get the new release (npm pack angelia-gateway), unpack it into a new folder, put that folder in place of ${runs}, then restart the daemon: ${unit ? ROOT_RESTART : 'angelia restart'}`;
  }
  const steps = checkout
    ? [`cd ${sh(runs)}`, `${sudo}git pull`, `${sudo}npm ci --ignore-scripts`, `${sudo}npm run build`]
    : [`${sudo}env PATH=${sh(`${dirname(node)}:${ROOT_PATH}`)} npm_config_prefix=${sh(prefix!)} ${[...new Set([node, entry])].map(sh).join(' ')} update`];
  return `${why}. Nothing was changed. ${locked ? 'As root' : 'Update that copy'}:\n${[...steps, ...(unit ? [ROOT_RESTART] : [])].join('\n')}${unit ? '' : '\nThen restart the daemon: /restart in a chat, or angelia restart'}`;
}

/** Release tags (`v1.2.3`), newest first. Anything else is not a release. */
export function releaseTags(tags: string[]): string[] {
  const parts = (t: string) => t.slice(1).split('.').map(Number);
  return tags.filter((t) => /^v\d+\.\d+\.\d+$/.test(t)).sort((a, b) => {
    const x = parts(a), y = parts(b);
    for (let k = 0; k < 3; k++) if (x[k] !== y[k]) return y[k] - x[k];
    return 0;
  });
}

/** A copy's release keys (`allowed_signers` at its root), when it has them. */
export function signersFile(root: string): string | undefined {
  const f = join(root, 'allowed_signers');
  return existsSync(f) ? f : undefined;
}

/** Undefined when `tag` in `repo` is signed by a key in `signers` and names itself; otherwise the
 *  reason. The name inside the tag object is checked too: a genuine old tag object under a new ref
 *  (`v99.0.0` pointing at `v0.1.0`) would otherwise verify and be taken as the newest release. */
export function verifyTag(repo: string, tag: string, signers: string): string | undefined {
  const r = spawnSync('git', ['-c', `gpg.ssh.allowedSignersFile=${signers}`, 'verify-tag', tag], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) {
    const out = `${r.stderr ?? ''}${r.stdout ?? ''}`.trim();
    const last = out.split('\n').filter(Boolean).pop() ?? `git verify-tag ${tag} failed`;
    // A good signature by a key not in `signers`: name the key, so the caller can tell whose it is.
    const key = /^No principal matched/m.test(out) && /signature with \S+ key (SHA256:\S+)/.exec(out)?.[1];
    return key ? `${last.replace(/\.$/, '')}: signed with ${key}` : last;
  }
  const named = /^tag (.+)$/m.exec(spawnSync('git', ['cat-file', 'tag', tag], { cwd: repo, encoding: 'utf8' }).stdout ?? '')?.[1];
  return named === tag ? undefined : `the signed tag object is named ${named ?? 'nothing'}, not ${tag}`;
}

/**
 * The keys that sign Angelia releases, by fingerprint, as in README.md. A copy that does not carry
 * one cannot check what it signs: copies installed before 0.3.15 have no release workflow key, and
 * every release from 0.3.16 on is signed with it. No update can fix such a copy; only a reinstall.
 * Known limit: the hint reaches only a copy with this code, and such a copy already carries both
 * keys in allowed_signers, so it is close to dead code until a new key is added. It only adds text:
 * verification still rests on allowed_signers alone.
 */
export const RELEASE_KEYS: Record<string, string> = {
  'SHA256:74hZgwt/ABiUQz6C9A1r7hpHZtCRq1KfC1KvvCR1ys0': 'the release key',
  'SHA256:+9Y9DX+JEDqt5Kxkfr83lQ/cKdo1E2pPgQT10ssc5Lw': 'the release workflow key (release-ci@useangelia.com)',
};

/** What to do when `reason` (from verifyTag) is a known release key this copy lacks, or undefined. */
export function missingKeyText(reason: string, known = RELEASE_KEYS): string | undefined {
  const key = /^No principal matched: signed with (SHA256:\S+)$/.exec(reason)?.[1];
  const name = key && known[key];
  return name ? `It is signed with ${name}, which this copy does not carry: the copy predates that key (copies installed before 0.3.15 lack the release workflow key). An update cannot add it. Reinstall: npm install -g --ignore-scripts angelia-gateway, or curl -fsSL https://useangelia.com/install | sh` : undefined;
}

export interface Target { commit: string; tag?: string; notes: string[] }

/**
 * Put the clone at what should be installed and say why it may be. A release: the newest `vX.Y.Z`,
 * checked out and verified. `--head`: the branch tip as cloned. Throws, with nothing installed, when
 * there is no release or its signature is not one the installed copy trusts.
 */
export function chooseTarget(src: string, installedRoot: string, head: boolean): Target {
  if (head) return { commit: run('git', ['rev-parse', 'HEAD'], src), notes: ['--head: the branch tip, not a signed release.'] };
  const tag = releaseTags(run('git', ['tag', '--list', 'v*'], src).split('\n'))[0];
  if (!tag) throw new Error('the source has no release tag (v1.2.3) yet. angelia update --head installs its branch tip, unsigned.');
  run('git', ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', tag], src);
  // No keys here means no way to check, never "trust the keys the download brings": whoever controls
  // the repository that day would choose them. Every public copy has keys; reinstall one that has not.
  const signers = signersFile(installedRoot);
  if (!signers) throw new Error(`${tag} cannot be checked: the installed copy has no release keys (allowed_signers). Nothing was installed. Reinstall with install.sh, or use --head for the unsigned branch tip.`);
  const bad = verifyTag(src, tag, signers);
  if (bad) {
    const old = missingKeyText(bad);
    throw new Error(`${tag} is not a release this copy trusts (${bad}). Nothing was installed.${old ? ` ${old}` : ''}`);
  }
  return { commit: run('git', ['rev-parse', 'HEAD'], src), tag, notes: [`${tag}: signature checked.`] };
}

/**
 * The commits the update brings, or undefined when the installed commit is not in the target's
 * history. That means the source was rewritten, or is older than what is installed: refused unless
 * `force`, because a moved branch or tag must not pass for an update.
 */
export function newCommits(src: string, installed: Build | undefined, target: string, force: boolean): string[] | undefined {
  if (!installed?.commit) return run('git', ['log', '--oneline', '--no-merges', '-10', target], src).split('\n').filter(Boolean);
  try { run('git', ['merge-base', '--is-ancestor', installed.commit, target], src); }
  catch {
    if (!force) throw new Error(`the installed copy (${installed.commit.slice(0, 7)}) is not in the history of ${target.slice(0, 7)}: the source was rewritten, or it is older than what is installed. Nothing was installed. angelia update --force installs it anyway.`);
    return undefined;
  }
  return run('git', ['log', '--oneline', '--no-merges', `${installed.commit}..${target}`], src).split('\n').filter(Boolean);
}

/** The lines `update` prints about the commits between the installed build and the new one. */
export function changesText(from: Build | undefined, to: string, log: string[] | undefined): string[] {
  const short = (c: string) => c.slice(0, 7);
  if (!from?.commit) return [`The installed copy has no build stamp, so the exact changes are unknown. Now at ${short(to)}.`, ...(log ?? []).map((l) => `  ${l}`)];
  const lines: string[] = [];
  if (from.dirty) lines.push(`The installed copy was built from ${short(from.commit)} with uncommitted changes.`);
  if (!log) return [...lines, `${short(from.commit)} is not in the source's history (rewritten, or built from elsewhere). Now at ${short(to)}.`];
  return [...lines, `${short(from.commit)} → ${short(to)}, ${log.length} commit${log.length === 1 ? '' : 's'}:`, ...log.map((l) => `  ${l}`)];
}

function run(cmd: string, args: string[], cwd?: string): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) {
    const out = `${r.stderr ?? ''}${r.stdout ?? ''}`.trim().split('\n').slice(-12).join('\n');
    throw new Error(`${cmd} ${args.join(' ')} failed${r.error ? `: ${r.error.message}` : ''}\n${out}`);
  }
  return (r.stdout ?? '').trim();
}

export async function updateCommand(argv: string[], findOwner: () => Owner = daemonOwner): Promise<void> {
  const check = argv.includes('--check'), head = argv.includes('--head'), force = argv.includes('--force');
  const open = nodeFixProblem();
  if (open) console.log(`Warning: ${open}. Updating anyway: install a fixed Node too.`);
  const copies = pathCopiesWarning();
  if (copies) console.log(`Warning: ${copies}`);
  const fromAt = argv.indexOf('--from');
  let source = fromAt >= 0 ? argv[fromAt + 1] : undefined;
  if (fromAt >= 0 && !source) throw new Error('--from needs a git URL or a folder');
  if (source && !/^[a-z+]+:\/\/|^git@/.test(source)) source = isAbsolute(source) ? source : resolve(source.replace(/^~(?=\/|$)/, process.env.HOME ?? '~'));
  source ??= defaultSource();
  if (!source) throw new Error('no source to update from: package.json has no repository. Pass --from <git URL or folder>.');

  const root = packageRoot();
  const globalRoot = run('npm', ['root', '-g']);
  const owner = findOwner();
  const locked = rootOwnedCode(join(globalRoot, packageName(root)), owner);
  const no = refusal(root, globalRoot);
  // --check writes nothing, so it still lists what root's update would bring.
  const stop = check ? no : owner.kind === 'system' ? locked ?? no : no ?? locked;
  if (stop) throw new Error(stop);
  if (locked) console.log(`Note: ${locked}`);

  const installed = readBuild(root);
  const tmp = mkdtempSync(join(tmpdir(), 'angelia-update-'));
  try {
    const src = join(tmp, 'src');
    console.log(`fetching ${source}`);
    run('git', ['clone', '--quiet', source, src]);
    const name = packageName(src);
    if (name !== packageName(root)) throw new Error(`the source is now the package ${name}, not ${packageName(root)}. Install it once by hand: npm rm -g ${packageName(root)} && npm i -g ${source}`);
    const target = chooseTarget(src, root, head);
    if (installed?.commit === target.commit && !installed.dirty) { console.log(`Already up to date at ${target.tag ?? target.commit.slice(0, 7)}.`); return; }
    const log = newCommits(src, installed, target.commit, force);
    for (const l of [...target.notes, ...changesText(installed, target.commit, log)]) console.log(l);
    if (check) { console.log('--check: nothing installed.'); return; }

    // No dependency's install script runs, here or in the global install: this package's own build
    // is the only code executed before the new copy is in place. None of the dependencies needs one.
    console.log('building');
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], src);
    run('npm', ['run', 'build'], src);
    run('npm', ['pack', '--ignore-scripts', '--pack-destination', tmp], src);
    const tgz = readdirSync(tmp).find((f) => f.endsWith('.tgz'));
    if (!tgz) throw new Error('npm pack produced no tarball');
    console.log('installing');
    run('npm', ['i', '-g', '--ignore-scripts', '--no-audit', '--no-fund', join(tmp, tgz)], tmp);

    const now = readBuild(join(globalRoot, name));
    if (now?.commit !== target.commit) throw new Error(`installed, but the global copy reports ${now?.commit ?? 'no build stamp'}, not ${target.commit}`);
    console.log(`Updated to ${target.tag ? `${target.tag} (${target.commit.slice(0, 7)})` : target.commit.slice(0, 7)}. The instance (${STATE_DIR}) was not touched.`);
    console.log('The running daemon still has the old code: send /restart in a chat, or run angelia restart.');
    if (owner.kind === 'system' || serviceInstalled()) {
      const prog = owner.kind === 'system' ? owner.unit.program : readService(); // undefined: no service file to compare with
      const off = prog && serviceMismatch(join(globalRoot, name), prog);
      if (off) console.log(`Warning: ${off}`);
      const node = prog && serviceNodeProblem(prog);
      if (node) console.log(`Warning: ${node}.`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
