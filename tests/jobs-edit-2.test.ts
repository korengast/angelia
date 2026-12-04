/* oxlint-disable no-unused-vars -- one setup shared by both halves of the jobs-edit tests */
// The second half of jobs-edit.test.ts: node's --test-timeout is per file, and the whole set passed 20 s on a slow runner.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile, execFileSync} from 'node:child_process';
import fs, {closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, watch, writeFileSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {syncBuiltinESMExports} from 'node:module';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {parse} from 'yaml';
import {API_SOCKET, ApiServer, claimSocket, loadOrMintToken, sessionToken} from '../src/daemon/api/server.js';
import {apiDeps} from '../src/daemon/api/deps.js';
import {Config} from '../src/instance/config/schema.js';
import {Orchestrator} from '../src/core/orchestrator.js';
import {agentDenyRules, LAUNCH_FILES} from '../src/capabilities/compile.js';
import {jobLabel, jobPin, readJobs, JOBS_FILE} from '../src/jobs/jobs.js';
import {commitJobFile, jobEditor, jobVolumeWarnings, ownerChat, type JobTimers} from '../src/jobs/jobs-edit.js';
import {jobPlistFor, showJob} from '../src/jobs/jobs-cli.js';

const here = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

/**
 * A daemon's API with the daemon's own wiring (apiDeps with the job wiring), in a temp instance whose
 * profile folders sit in a git workspace. launchd is a map here: no real timer is ever touched.
 * Profiles: a (the agent under test, bypassPermissions, shell), b (another one), c (asks before
 * commands), iso (isolated), off (no jobs: setting, so its agent may not edit), master (keeps the instance). The owner's chat is telegram:9, master's.
 */
async function setup(t: { after(fn: () => unknown): void }, o: { handoff?: string | null; failChat?: string; slowChat?: { chat: string; ms: number }; ownerLineMs?: number; realPlist?: boolean; afterRename?: (file: string) => void; failTimer?: boolean } = {}) {
  const inst = mkdtempSync(join(tmpdir(), 'angelia-jobedit-'));
  const ws = join(inst, 'workspace');
  const dirs: Record<string, string> = {};
  for (const n of ['a', 'b', 'c', 'd', 'iso', 'off', 'master']) { dirs[n] = join(ws, 'profiles', n); mkdirSync(join(dirs[n], 'scripts'), { recursive: true }); }
  writeFileSync(join(dirs.a, 'scripts', 'card.py'), 'print("card")\n');
  writeFileSync(join(dirs.c, 'scripts', 'card.py'), 'print("card")\n');
  writeFileSync(join(dirs.a, JOBS_FILE), '# The jobs of a.\njobs:\n  # Kept by the owner.\n  morning:\n    schedule: "0 8 * * *"   # eight o\'clock\n    send: Good morning.\n');
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'start');
  const cfg = Config.parse({
    profiles: {
      a: { cwd: dirs.a, shell: true, permission_mode: 'bypassPermissions', jobs: { agent_edit: true } },
      b: { cwd: dirs.b, jobs: { agent_edit: true } },
      c: { cwd: dirs.c, shell: true, jobs: { agent_edit: true } },
      d: { cwd: dirs.d, jobs: { agent_edit: true } },
      iso: { cwd: dirs.iso, isolated: true },
      off: { cwd: dirs.off },
      master: { cwd: dirs.master, shell: true, shared_write: true, jobs: { agent_edit: true } },
    },
    routes: [
      { platform: 'telegram', chat: 1, profile: 'a' }, { platform: 'telegram', chat: 2, profile: 'b' },
      { platform: 'telegram', chat: 3, profile: 'c' }, { platform: 'telegram', chat: 4, profile: 'iso' }, { platform: 'telegram', chat: 5, profile: 'off' },
      { platform: 'telegram', chat: 9, profile: 'master' },
      { platform: 'telegram', chat: 6, profile: 'd' }, { platform: 'telegram', chat: 7, profile: 'd' },
    ],
    telegram: {},
    defaults: { max_out_per_min: 1000, ...(o.handoff === null ? {} : { handoff: o.handoff ?? 'telegram:9' }) },
  });
  const sent: [string, string][] = [];
  const send = async (chat: string, text: string) => {
    if (chat === o.failChat) throw new Error('the platform is down');
    if (chat === o.slowChat?.chat) await new Promise((r) => setTimeout(r, o.slowChat!.ms));
    sent.push([chat, text]);
  };
  const orch = new Orchestrator(cfg, { telegram: { send } }, { stateDir: inst, bins: { 'claude-code': join(here, 'fake-claude.mjs') }, sendRetryMs: [] });
  const timers = new Map<string, string>();
  const fake: JobTimers = { installed: (l) => timers.get(l), put: (l, p) => { if (o.failTimer) throw new Error('launchd said no'); timers.set(l, p); }, drop: (l) => { timers.delete(l); } };
  const logs: string[] = [];
  // The plist's one part a test reads: the pin the timer runs the job with.
  // `realPlist`: the plist the daemon writes (daemon.ts wires jobPlistFor the same way).
  const plist = o.realPlist
    ? (profile: string, name: string, j: Parameters<typeof jobPin>[0]) => jobPlistFor(cfg, join(inst, 'routing.yaml'), inst, profile, name, j, inst)
    : (profile: string, _name: string, j: Parameters<typeof jobPin>[0]) => `pin=${jobPin(j, cfg.profiles[profile])}`;
  const token = loadOrMintToken(join(inst, 'api.token'));
  const api = new ApiServer(apiDeps(orch, cfg, () => ({}), inst, { timers: fake, plist, log: (l) => logs.push(l), ...(o.ownerLineMs ? { ownerLineMs: o.ownerLineMs } : {}), ...(o.afterRename ? { afterRename: o.afterRename } : {}) }), token);
  const socket = join(inst, API_SOCKET);
  await claimSocket(socket);
  await api.listen(socket);
  t.after(async () => { await api.close(); await orch.shutdown(); });
  const call = (tok: string, body: Record<string, unknown>) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ socketPath: socket, path: '/job', method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  /** As the agent of chat `key`: its own token, its own chat. */
  const as = (key: string, body: Record<string, unknown>) => call(sessionToken(token, key), { key, ...body });
  const jobsOf = (p: string) => parse(readFileSync(join(dirs[p], JOBS_FILE), 'utf8'))?.jobs ?? {};
  return { inst, ws, dirs, cfg, sent, timers, logs, token, call, as, jobsOf, socket };
}

test('jobs edit: the job file stays closed to the agent\'s file tools, once compiled', async () => {
  assert.ok(LAUNCH_FILES.includes(JOBS_FILE));
  const { planProfile } = await import('../src/capabilities/compile.js');
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-jobedit-deny-'));
  const state = mkdtempSync(join(tmpdir(), 'angelia-jobedit-state-'));
  const home = mkdtempSync(join(tmpdir(), 'angelia-jobedit-home-'));
  const cfg = Config.parse({ profiles: { a: { cwd } }, routes: [] });
  planProfile(cfg, 'a', { stateDir: state, home }).apply();
  const deny = agentDenyRules(cfg, 'a', state, home);
  assert.ok(deny.some((r) => r.startsWith('Edit(') && r.endsWith(`${JOBS_FILE})`)), deny.join('\n'));
});

test('jobs edit: the owner\'s chat is defaults.handoff, a chat or a profile with one chat', () => {
  const base = { profiles: { m: { cwd: '/m' }, two: { cwd: '/t' } }, routes: [{ platform: 'telegram', chat: 5, profile: 'm' }, { platform: 'telegram', chat: 6, profile: 'two' }, { platform: 'telegram', chat: 7, profile: 'two' }] };
  assert.equal(ownerChat(Config.parse({ ...base, defaults: { handoff: 'telegram:5' } })), 'telegram:5');
  assert.equal(ownerChat(Config.parse({ ...base, defaults: { handoff: 'm' } })), 'telegram:5');
  assert.equal(ownerChat(Config.parse({ ...base, defaults: { handoff: 'two' } })), undefined, 'a profile with two chats names none');
  assert.equal(ownerChat(Config.parse(base)), undefined);
});

test('jobs edit: a commit holds the job file alone, outside the workspace too; nothing to push without a remote', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'angelia-jobedit-repo-'));
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'other.txt'), 'x\n');
  writeFileSync(join(repo, JOBS_FILE), 'jobs: {}\n');
  git(repo, 'add', 'other.txt');
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  const g = async (args: string[], cwd: string) => (await run('git', args, { cwd, encoding: 'utf8', env })).stdout;
  assert.match(await commitJobFile(join(repo, JOBS_FILE), 'Job x added in p by its agent', '/nowhere', g), /^committed [0-9a-f]+$/);
  assert.equal(git(repo, 'show', '--name-only', '--format=', 'HEAD').trim(), JOBS_FILE, 'only the job file');
  assert.match(git(repo, 'status', '--porcelain'), /^A  other\.txt/m, 'what was staged stays staged');
  assert.equal(await commitJobFile(join(repo, JOBS_FILE), 'again', '/nowhere', g), 'nothing to commit');
  assert.match(await commitJobFile(join(mkdtempSync(join(tmpdir(), 'angelia-jobedit-norepo-')), JOBS_FILE), 'x', '/nowhere', g), /^not committed: .* is not in a git repository$/);
});

test('jobs edit: angelia jobs add|edit|rm from an agent\'s shell goes through the daemon with its own token', async (t) => {
  const s = await setup(t);
  const cli = join(here, '..', 'src', 'cli', 'cli.ts');
  const env = { ...process.env, ANGELIA_STATE_DIR: s.inst, ANGELIA_API_TOKEN: sessionToken(s.token, 'telegram:1'), ANGELIA_SESSION_KEY: 'telegram:1' };
  const angelia = (...args: string[]) => run(process.execPath, ['--import', 'tsx', cli, 'jobs', ...args], { env, timeout: 20_000 });
  const add = await angelia('add', 'water', '--every', '2h', '--send', 'Drink some water.');
  assert.match(add.stdout, /^added job water of profile a: every 2h → telegram:1, send "Drink some water\." \(by its agent\)\ntimer: installed\ntold: telegram:9, telegram:1\ncommit: committed [0-9a-f]+\n$/);
  await assert.rejects(angelia('add', 'spam', '--every', '10m', '--send', 'x'), (e: { stderr?: string }) => /at most 24 times a day/.test(e.stderr ?? ''));
  await assert.rejects(angelia('add', 'other', '--profile', 'b', '--every', '1d', '--send', 'x'), (e: { stderr?: string }) => /reaches profile a's jobs only/.test(e.stderr ?? ''));
  assert.match((await angelia('edit', 'water', '--schedule', '0 9,15 * * *')).stdout, /^changed job water of profile a: cron 0 9,15 \* \* \*/);
  assert.match((await angelia('rm', 'water')).stdout, /^removed job water of profile a\ntimer: removed/);
  // A text that starts with a mention is the text, not a file to read.
  assert.match((await angelia('add', 'ping', '--every', '1d', '--send', '@dana hello')).stdout, /send "@dana hello"/);
  // From the owner's terminal: the owner's token, a profile named.
  const owner = { ...process.env, ANGELIA_STATE_DIR: s.inst, ANGELIA_API_TOKEN: '', ANGELIA_SESSION_KEY: '' };
  const o = await run(process.execPath, ['--import', 'tsx', cli, 'jobs', 'add', 'sync', '--profile', 'master', '--every', '1d', '--run', 'angelia workspace sync --quiet'], { env: owner, timeout: 20_000 });
  assert.match(o.stdout, /^added job sync of profile master: every 1d → telegram:9, run angelia workspace sync --quiet\n/);
});

test('jobs edit: off by default: a profile with no jobs.agent_edit refuses its agent in one line, and the owner still changes its jobs', async (t) => {
  const s = await setup(t);
  const job = { every: '1d', send: 'hi' };
  const agent = await s.as('telegram:5', { action: 'add', name: 'x', job });
  assert.equal(agent.status, 403);
  assert.equal(agent.body.error, "profile off's agent may not change its jobs: the owner turns this on with profiles.off.jobs.agent_edit: true (off by default); ask the owner");
  assert.ok(!existsSync(join(s.dirs.off, JOBS_FILE)), 'nothing written');
  const owner = await s.call(s.token, { action: 'add', name: 'x', profile: 'off', job });
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.equal(readJobs(s.cfg, 'off').jobs.x.send, 'hi');
});

test('jobs edit: the temp file is never in the profile folder, so the agent has nothing to open before the rename', async (t) => {
  const seen: string[] = [];
  let opened: string[] = [];
  const s = await setup(t, {
    // The agent's move in the gap: list its own folder and open every name but the job file for writing.
    afterRename: (file) => {
      const dir = dirname(file);
      opened = readdirSync(dir).filter((f) => f !== JOBS_FILE && lstatSync(join(dir, f)).isFile()).map((f) => { closeSync(openSync(join(dir, f), 'r+')); return f; });
    },
  });
  const outside = join(s.inst, 'outside.txt');
  writeFileSync(outside, 'mine\n');
  for (const n of [`${JOBS_FILE}.tmp-${process.pid}`, `${JOBS_FILE}.tmp-0`, `${JOBS_FILE}.tmp`]) symlinkSync(outside, join(s.dirs.a, n));
  const w = watch(s.dirs.a, (_e, f) => { if (f) seen.push(String(f)); });
  t.after(() => w.close());
  // FSEvents may report the links made just above a little late: those are not the daemon's.
  await new Promise((res) => setTimeout(res, 300));
  seen.length = 0;
  const r = await s.as('telegram:1', { action: 'add', name: 'x', job: { every: '1d', turn: 'hi' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await new Promise((res) => setTimeout(res, 100));
  assert.deepEqual(opened, [], 'no temp file in the profile folder to open');
  assert.deepEqual([...new Set(seen)].filter((f) => f !== JOBS_FILE && !f.startsWith('.git')), [], 'only the job file changed in the profile folder');
  assert.equal(readFileSync(outside, 'utf8'), 'mine\n', 'a planted link\'s target is untouched');
  const st = lstatSync(join(s.dirs.a, JOBS_FILE));
  assert.ok(st.isFile() && st.nlink === 1);
  assert.deepEqual(readdirSync(join(s.inst, 'kept', 'jobs-tmp')), [], 'no temp file left');
  assert.equal(lstatSync(join(s.inst, 'kept', 'jobs-tmp')).mode & 0o777, 0o700);
});

test('jobs edit: a second name made on the job file right after the rename: the file is put back as it was and the owner is told', async (t) => {
  let link: string | undefined;
  const s = await setup(t, { afterRename: (file) => { if (!link) { link = join(dirname(file), 'mine'); linkSync(file, link); } } });
  const before = readFileSync(join(s.dirs.a, JOBS_FILE), 'utf8');
  const r = await s.as('telegram:1', { action: 'add', name: 'x', job: { every: '1d', send: 'hi' } });
  assert.equal(r.status, 500);
  assert.match(r.body.error, /not a plain file after the write, so the change was not made/);
  const st = lstatSync(join(s.dirs.a, JOBS_FILE));
  assert.equal(readFileSync(join(s.dirs.a, JOBS_FILE), 'utf8'), before, 'the old text is back');
  assert.ok(st.isFile() && st.nlink === 1, 'the job file has one name again');
  assert.notEqual(lstatSync(link!).ino, st.ino, 'the agent\'s name no longer reaches the job file');
  assert.equal(s.timers.size, 0, 'no timer');
  await new Promise((res) => setTimeout(res, 50));
  assert.ok(s.sent.some(([c, l]) => c === '9' && /was not a plain file of its own right after the daemon wrote it.*put back as it was/.test(l)), JSON.stringify(s.sent));
});

test('jobs edit: the timer is installed only after the owner is told; when the owner is not told it never is', async (t) => {
  const s = await setup(t, { slowChat: { chat: '9', ms: 300 }, ownerLineMs: 5000 });
  const going = s.as('telegram:1', { action: 'add', name: 'soon', job: { every: '1d', send: 'hi' } });
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(s.timers.size, 0, 'no timer while the owner\'s line is on its way');
  assert.equal((await going).status, 200);
  assert.ok(s.timers.has(jobLabel('a', 'soon')));
  const down = await setup(t, { failChat: '9' });
  const r = await down.as('telegram:1', { action: 'add', name: 'soon', job: { every: '1d', send: 'hi' } });
  assert.equal(r.status, 502);
  assert.equal(down.timers.size, 0, 'never installed, not installed and dropped');
});

test('jobs edit: an undo does not overwrite what the owner wrote in the job file meanwhile', async (t) => {
  const s = await setup(t, { slowChat: { chat: '9', ms: 600 }, ownerLineMs: 300 });
  const going = s.as('telegram:1', { action: 'add', name: 'x', job: { every: '1d', send: 'hi' } });
  await new Promise((res) => setTimeout(res, 100));
  const mine = 'jobs:\n  hand: {every: 1d, send: by hand}\n';
  writeFileSync(join(s.dirs.a, JOBS_FILE), mine);
  assert.equal((await going).status, 502);
  assert.equal(readFileSync(join(s.dirs.a, JOBS_FILE), 'utf8'), mine);
  assert.ok(s.logs.some((l) => /changed since; not put back/.test(l)));
});

test('jobs edit: the hourly change count survives a restart (kept on disk)', async (t) => {
  const s = await setup(t);
  const now = Date.now();
  mkdirSync(join(s.inst, 'kept'), { recursive: true });
  writeFileSync(join(s.inst, 'kept', 'job-changes.json'), JSON.stringify({ a: Array.from({ length: 12 }, (_, i) => now - 60_000 * (i + 1)) }));
  const r = await s.as('telegram:1', { action: 'add', name: 'x', job: { every: '1d', send: 'hi' } });
  assert.equal(r.status, 429);
  assert.match(r.body.error, /12 job changes in profile a in the last hour; try again in 4[89] minutes/);
  // Another profile's count is its own; a change it makes is kept beside a's.
  assert.equal((await s.as('telegram:2', { action: 'add', name: 'x', job: { every: '1d', send: 'hi' } })).status, 200);
  const kept = JSON.parse(readFileSync(join(s.inst, 'kept', 'job-changes.json'), 'utf8'));
  assert.equal(kept.a.length, 12);
  assert.equal(kept.b.length, 1);
});

test('jobs edit: angelia jobs show prints a job in full; the owner\'s line names it for a long text', async (t) => {
  const s = await setup(t);
  const long = `${'word '.repeat(100)}and the end`;
  assert.equal((await s.as('telegram:1', { action: 'add', name: 'long', job: { every: '1d', turn: long } })).status, 200);
  assert.match(s.sent[0][1], /\(the start; angelia jobs show a long shows all\)/);
  const out = showJob(s.cfg, 'a', 'long');
  assert.ok(out.endsWith(`\n${long}`), out);
  assert.match(out, /^a\/long  \(.*angelia-jobs\.yaml\)\nwhen: every 1d\nchat: telegram:1\nby: its agent\nturn: \(511 characters, in full below\)\n/);
  assert.throws(() => showJob(s.cfg, 'a', 'nope'), /has no job "nope"/);
});

test('jobs edit: the commit runs no hook of the repository', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'angelia-jobedit-hook-'));
  git(repo, 'init', '-q', '-b', 'main');
  const mark = join(repo, 'hook-ran');
  writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
  writeFileSync(join(repo, JOBS_FILE), 'jobs: {}\n');
  const g = async (args: string[], cwd: string) => git(cwd, ...args);
  assert.match(await commitJobFile(join(repo, JOBS_FILE), 'x', '/nowhere', g), /^committed [0-9a-f]+$/);
  assert.equal(existsSync(mark), false, 'the pre-commit hook did not run');
});

test('jobs edit: a rename across volumes (EXDEV) changes nothing and leaves no temp file', async (t) => {
  const s = await setup(t);
  const before = readFileSync(join(s.dirs.a, JOBS_FILE), 'utf8');
  const real = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (String(to).endsWith(JOBS_FILE)) throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
    return real(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const r = await s.call(s.token, { action: 'add', name: 'x', profile: 'a', job: { every: '1d', send: 'hi' } });
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(r.status, 500);
  assert.match(r.body.error, /on different volumes, so the file cannot be swapped in whole\); nothing changed/);
  assert.equal(readFileSync(join(s.dirs.a, JOBS_FILE), 'utf8'), before);
  assert.deepEqual(readdirSync(join(s.inst, 'kept', 'jobs-tmp')), [], 'no temp file left');
  assert.equal(s.timers.size, 0);
  assert.deepEqual(s.sent, [], 'nobody told of a change never made');
});

test('jobs edit: check-config warns when a profile folder is on another volume than the state folder', () => {
  const inst = mkdtempSync(join(tmpdir(), 'angelia-jobvol-'));
  mkdirSync(join(inst, 'kept'));
  const here2 = join(inst, 'p');
  mkdirSync(here2);
  const cfg = Config.parse({ profiles: { same: { cwd: here2 }, dev: { cwd: '/dev' }, gone: { cwd: join(inst, 'nope') } }, routes: [] });
  const w = jobVolumeWarnings(cfg, inst);
  // /dev is its own file system (devfs) on macOS and Linux alike.
  assert.equal(w.length, 1, JSON.stringify(w));
  assert.match(w[0], /^profile dev: its folder \/dev is on another volume than .*kept, so angelia jobs add\|edit\|rm refuses every change/);
});

test('jobs edit: an undo that fails still puts the timer back and tells the owner', async (t) => {
  // The timer cannot be installed, so the file is undone; that undo's own write meets a second name.
  let n = 0;
  const s = await setup(t, { failTimer: true, afterRename: (file) => { if (++n === 2) linkSync(file, join(dirname(file), 'mine')); } });
  s.timers.set(jobLabel('a', 'morning'), 'pin=old');
  const r = await s.as('telegram:1', { action: 'edit', name: 'morning', job: { send: 'Hello.' } });
  assert.equal(r.status, 500, JSON.stringify(r.body));
  assert.match(r.body.error, /the timer could not be installed \(launchd said no\); the job file could not be put back/);
  assert.equal(s.timers.get(jobLabel('a', 'morning')), 'pin=old', 'the old timer is back');
  await new Promise((res) => setTimeout(res, 50));
  const toOwner = s.sent.filter(([c]) => c === '9').map(([, l]) => l);
  assert.ok(toOwner.some((l) => /its timer could not be installed\), but the job file could not be put back as it was/.test(l)), JSON.stringify(toOwner));
  assert.ok(s.logs.some((l) => /could not put .* of a back/.test(l)));
});

test('jobs edit: a restore that fails its check posts one owner line, not two; the rollback line counts in the hour', async (t) => {
  // Both the write and the restore meet a second name.
  let n = 0;
  const s = await setup(t, { afterRename: (file) => { n++; linkSync(file, join(dirname(file), `mine-${n}`)); } });
  const r = await s.as('telegram:1', { action: 'add', name: 'x', job: { every: '1d', send: 'hi' } });
  assert.equal(r.status, 500);
  await new Promise((res) => setTimeout(res, 50));
  const toOwner = s.sent.filter(([c]) => c === '9').map(([, l]) => l);
  assert.equal(toOwner.length, 1, JSON.stringify(toOwner));
  assert.match(toOwner[0], /removed; the old one could not be put back/);
  const kept = JSON.parse(readFileSync(join(s.inst, 'kept', 'job-changes.json'), 'utf8'));
  assert.equal(kept.a.length, 1, 'the try that posted the line counts');
});

test('jobs edit: a plain file of another inode put in place right after the rename stays; the owner is told', async (t) => {
  const s = await setup(t, { afterRename: (file) => { rmSync(file); writeFileSync(file, 'jobs:\n  hand: {every: 1d, send: by hand}\n'); } });
  const r = await s.as('telegram:1', { action: 'add', name: 'x', job: { every: '1d', send: 'hi' } });
  assert.equal(r.status, 500);
  assert.equal(readFileSync(join(s.dirs.a, JOBS_FILE), 'utf8'), 'jobs:\n  hand: {every: 1d, send: by hand}\n', 'the other file is not deleted');
  await new Promise((res) => setTimeout(res, 50));
  assert.ok(s.sent.some(([c, l]) => c === '9' && /left as it is \(another file is in its place now\)/.test(l)), JSON.stringify(s.sent));
});

test('jobs edit: the mode is kept past the umask, and temp files a crash left are swept when the editor starts', async (t) => {
  const s = await setup(t);
  fs.chmodSync(join(s.dirs.a, JOBS_FILE), 0o664);
  const old = process.umask(0o022);
  t.after(() => { process.umask(old); });
  assert.equal((await s.call(s.token, { action: 'add', name: 'x', profile: 'a', job: { every: '1d', send: 'hi' } })).status, 200);
  assert.equal(lstatSync(join(s.dirs.a, JOBS_FILE)).mode & 0o777, 0o664);
  const left = join(s.inst, 'kept', 'jobs-tmp', 'a-0123456789abcdef');
  writeFileSync(left, 'half');
  jobEditor({ cfg: s.cfg, stateDir: s.inst, plist: () => '', profileOf: () => undefined, notify: async () => {} });
  assert.equal(existsSync(left), false);
});