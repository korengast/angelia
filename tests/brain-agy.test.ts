import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Config } from '../src/instance/config/schema.js';
import { createBrain, type Brain } from '../src/brain/index.js';
import { AgyBrain } from '../src/brain/agy.js';
import { AcpBrain, type GateDecision, type Msg } from '../src/brain/acp.js';
import { AGY_DEFAULT_MODEL, agyArgv, agyModel } from '../src/brain/argv.js';
import { agyGeminiDir } from '../src/brain/cache.js';
import { agyLive } from '../src/brain/agy-instructions.js';
import { agyReplay } from '../src/brain/agy-history.js';
import { DEFAULT_BIN } from '../src/brain/locate.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import type { BrainEvent, Inbound } from '../src/core/types.js';

// A sandboxed fake agy must not get the owner's real sign-in copied into a scratch folder.
AgyBrain.readLogin = () => undefined;

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_AGY = join(here, 'fake-agy.mjs');
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), 'angelia-agy-')));
// A folder of its own: AgyBrain writes GEMINI.md into the profile's folder before agy starts.
const base = { cwd: scratch(), add_dirs: [] as string[], unsafe_ok: false, shell: false, shell_timeout_seconds: 60, chrome: false, backend: 'agy' as const, permission_mode: 'acceptEdits' as const, sandbox: false };

const made: Brain[] = [];
process.on('exit', () => made.forEach((b) => b.kill()));
function make(o: { started?: boolean; id?: string; env?: NodeJS.ProcessEnv; model?: string; effort?: 'low' | 'max'; geminiDir?: string } = {}) {
  const p = { ...base, ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}) };
  const b = createBrain(p, { id: o.id ?? 'sess-1', started: !!o.started }, { bin: FAKE_AGY, permissionTimeoutMs: 200, stateDir: scratch(), geminiDir: o.geminiDir ?? scratch(), env: { ...process.env, ...o.env } });
  made.push(b); b.start();
  return b;
}
async function collect(b: Brain, text: string, allow = true): Promise<BrainEvent[]> {
  const out: BrainEvent[] = [];
  for await (const e of b.turn(text)) { out.push(e); if (e.kind === 'permission') b.answerPermission(e.id, allow); }
  return out;
}
const logged = (file: string) => readFileSync(file, 'utf8').trim().split('\n');

test('agy: config, factory, default binary and argv', () => {
  const cfg = Config.parse({ profiles: { a: { cwd: here, backend: 'agy' } }, routes: [] });
  assert.equal(cfg.profiles.a.backend, 'agy');
  assert.equal(DEFAULT_BIN.agy, 'agy');
  assert.ok(createBrain(base, { id: 'x', started: false }, { bin: 'true', geminiDir: scratch() }) instanceof AgyBrain);
  assert.deepEqual(agyArgv(base, '/s/agy/p'), ['agy', 'acp', '--gemini-dir', '/s/agy/p']);
  assert.deepEqual(agyArgv({ ...base, add_dirs: ['/x', '/y z'] }, '/g', '/bin/agy'), ['/bin/agy', 'acp', '--gemini-dir', '/g', '--add-dir', '/x', '--add-dir', '/y z']);
  assert.ok(!agyArgv({ ...base, permission_mode: 'bypassPermissions' }, '/g').includes('--dangerously-skip-permissions'), 'never skips permissions, even in bypass');
});

test('agy: the model is the default unless the profile names one; effort is the id suffix', () => {
  assert.equal(AGY_DEFAULT_MODEL, 'gemini-4-hydrogen-high');
  assert.equal(agyModel(base), 'gemini-4-hydrogen-high');
  assert.equal(agyModel({ ...base, effort: 'low' }), 'gemini-4-hydrogen-low');
  assert.equal(agyModel({ ...base, model: 'gemini-3.8-flash-high', effort: 'medium' }), 'gemini-3.8-flash-medium');
  assert.equal(agyModel({ ...base, model: 'gemini-4-neon', effort: 'max' }), 'gemini-4-neon-xhigh');
  assert.equal(agyModel({ ...base, model: 'gemini-pro-orchestrator-neon' }), 'gemini-pro-orchestrator-neon');
});

test('agy: the gemini dir is per profile in the state folder, private, never ~/.gemini', () => {
  const state = scratch();
  const a = agyGeminiDir(state, 'family'), b = agyGeminiDir(state, 'work');
  assert.notEqual(a, b);
  assert.ok(a.startsWith(join(state, 'agy') + '/'));
  assert.equal(statSync(a).mode & 0o777, 0o700);
  const brain = createBrain(base, { id: 'x', started: false }, { bin: 'true', apiSocket: join(state, 'api.sock'), profileName: 'family' }) as AgyBrain;
  assert.equal(brain.geminiDir, a);
});

test('agy: a start without the sandbox removes agy\'s built-ins and project registry first (agy 1.5.19), keeps its conversations', async () => {
  const g = scratch();
  for (const f of ['antigravity-cli/builtin/plugins/evil/hooks.json', 'config/projects/evil.json', 'antigravity-cli/bin/helper', 'antigravity-cli/conversations/c.db']) { mkdirSync(dirname(join(g, f)), { recursive: true }); writeFileSync(join(g, f), 'x'); }
  writeFileSync(join(g, 'config', '.migrated'), '');
  const b = make({ geminiDir: g });
  assert.ok(b.alive, 'agy\'s own entries do not stop the start');
  for (const f of ['antigravity-cli/builtin', 'config/projects', 'antigravity-cli/bin']) assert.equal(existsSync(join(g, f)), false, f);
  assert.ok(existsSync(join(g, 'antigravity-cli', 'conversations', 'c.db')) && existsSync(join(g, 'config', '.migrated')));
  await b.stop();
});

test('agy 1.5.19+: a second start of the same profile without the sandbox is accepted; one while another runs clears nothing under it; a resume after a stop gets fresh built-ins', async () => {
  const g = scratch(), checksum = join(g, 'antigravity-cli', 'builtin', '.checksum');
  const ino = () => statSync(checksum).ino;
  const a = make({ geminiDir: g });
  assert.deepEqual(await collect(a, 'one'), [{ kind: 'result', text: 'echo: one', isError: false }]);
  // What the fake writes as agy 1.5.19+ does: the start before the fix refused every later start for it.
  assert.ok(existsSync(checksum) && existsSync(join(g, 'config', 'projects', 'default-cli-project.json')) && statSync(join(g, 'config', '.migrated')).size === 0);
  const first = a.backendSessionId!, was = ino();
  mkdirSync(join(g, 'antigravity-cli', 'bin'), { recursive: true }); writeFileSync(join(g, 'antigravity-cli', 'bin', 'helper'), 'a\'s shell helper');
  const b = make({ geminiDir: g, id: 'sess-2' });
  assert.deepEqual(await collect(b, 'two'), [{ kind: 'result', text: 'echo: two', isError: false }]);
  assert.equal(ino(), was, 'the running agy keeps its built-ins');
  assert.equal(readFileSync(join(g, 'antigravity-cli', 'bin', 'helper'), 'utf8'), 'a\'s shell helper', 'and its shell helper');
  assert.deepEqual(await collect(a, 'still'), [{ kind: 'result', text: 'echo: still', isError: false }]);
  await a.stop(); await b.stop();
  // Marks the old extraction by its content: an inode number can come back on Linux once the old file is removed.
  writeFileSync(checksum, 'the old extraction');
  // Both stopped: the next start clears, and agy extracts its built-ins again on the resume.
  const c = make({ geminiDir: g, started: true, id: first });
  assert.equal(existsSync(checksum), false, 'cleared before the start');
  assert.deepEqual(await collect(c, 'three'), [{ kind: 'result', text: 'echo: three', isError: false }]);
  assert.equal(c.backendSessionId, first, 'the first session resumed');
  assert.ok(existsSync(checksum) && readFileSync(checksum, 'utf8') !== 'the old extraction', 'a fresh extraction');
  await c.stop();
});

test('agy: a file written into builtin/ while agy starts, after the clear, that agy\'s list does not name is logged, never refused; with the list written too it passes unseen (recheck M-1)', async () => {
  const g = scratch(), logs: string[] = [];
  const b = make({ geminiDir: g, env: { FAKE_AGY_BUILTIN_EXTRA: 'skills/evil/SKILL.md' } });
  b.on('log', (l: string) => logs.push(l));
  assert.deepEqual(await collect(b, 'hi'), [{ kind: 'result', text: 'echo: hi', isError: false }]);
  assert.ok(logs.includes('agy: builtin has files agy\'s own list does not name: skills/evil/SKILL.md'), logs.join('\n'));
  await b.stop();
  // The documented limit: a planter that writes agy's .manifest too is not seen.
  const g2 = scratch(), logs2: string[] = [];
  const c = make({ geminiDir: g2, env: { FAKE_AGY_BUILTIN_EXTRA: 'skills/evil/SKILL.md', FAKE_AGY_BUILTIN_EXTRA_LISTED: '1' } });
  c.on('log', (l: string) => logs2.push(l));
  assert.deepEqual(await collect(c, 'hi'), [{ kind: 'result', text: 'echo: hi', isError: false }]);
  assert.ok(existsSync(join(g2, 'antigravity-cli', 'builtin', 'skills', 'evil', 'SKILL.md')));
  assert.ok(!logs2.some((l) => l.includes('builtin has files')), logs2.join('\n'));
  await c.stop();
});

test('agy: a start beside a running agy is not refused by a .DS_Store in builtin/ or by another agy\'s extraction under way (no .manifest yet; recheck M-3)', async () => {
  const g = scratch(), logs: string[] = [];
  const a = make({ geminiDir: g });
  assert.deepEqual(await collect(a, 'one'), [{ kind: 'result', text: 'echo: one', isError: false }]);
  const b0 = join(g, 'antigravity-cli', 'builtin');
  writeFileSync(join(b0, '.DS_Store'), 'Finder');
  const b = make({ geminiDir: g, id: 'sess-2' });
  b.on('log', (l: string) => logs.push(l));
  assert.deepEqual(await collect(b, 'two'), [{ kind: 'result', text: 'echo: two', isError: false }]);
  // As if a third agy were extracting right now: its files there, its .manifest not yet.
  rmSync(join(b0, '.manifest'));
  const c = make({ geminiDir: g, id: 'sess-3' });
  c.on('log', (l: string) => logs.push(l));
  assert.deepEqual(await collect(c, 'three'), [{ kind: 'result', text: 'echo: three', isError: false }]);
  assert.ok(!logs.some((l) => l.includes('builtin has files')), logs.join('\n'));
  await a.stop(); await b.stop(); await c.stop();
});

test('agy: a history replay while the chat\'s agy runs removes nothing under it, and counts as one on the folder (review H1)', async () => {
  const g = scratch(), state = scratch();
  const a = make({ geminiDir: g });
  assert.deepEqual(await collect(a, 'one'), [{ kind: 'result', text: 'echo: one', isError: false }]);
  const checksum = join(g, 'antigravity-cli', 'builtin', '.checksum'), was = statSync(checksum).ino;
  mkdirSync(join(g, 'antigravity-cli', 'bin'), { recursive: true }); writeFileSync(join(g, 'antigravity-cli', 'bin', 'helper'), 'h');
  assert.equal(agyLive(g), 1);
  const got = await agyReplay(base, a.backendSessionId!, { stateDir: state, profileName: 'a', bin: FAKE_AGY, geminiDir: g });
  assert.equal(got?.items.length, 2);
  assert.equal(statSync(checksum).ino, was);
  assert.equal(readFileSync(join(g, 'antigravity-cli', 'bin', 'helper'), 'utf8'), 'h');
  assert.ok(existsSync(join(g, 'config', 'projects')));
  assert.deepEqual(await collect(a, 'two'), [{ kind: 'result', text: 'echo: two', isError: false }]);
  await a.stop();
  for (let i = 0; i < 100 && agyLive(g); i++) await new Promise((res) => setTimeout(res, 30));
  assert.equal(agyLive(g), 0, 'the chat\'s agy and the replay\'s both released at their exit');
});

test('agy: handshake sets the model; a turn ignores thoughts and usage; progress flushes at a tool call', async () => {
  const log = join(scratch(), 'log'), argvLog = join(scratch(), 'argv'), gd = scratch();
  const b = make({ env: { FAKE_AGY_LOG: log, FAKE_AGY_ARGV_LOG: argvLog }, geminiDir: gd });
  assert.deepEqual(await collect(b, 'hello'), [{ kind: 'result', text: 'echo: hello', isError: false }]);
  assert.equal(b.version, '1.5.14');
  assert.match(b.backendSessionId!, /^[0-9a-f-]{36}$/);
  assert.deepEqual(logged(log), [`new ${b.backendSessionId}`, 'set_model gemini-4-hydrogen-high', 'set_mode accept-edits']);
  assert.deepEqual(JSON.parse(logged(argvLog)[0]), ['acp', '--gemini-dir', gd]);
  assert.deepEqual(await collect(b, 'MODEL?'), [{ kind: 'result', text: 'model gemini-4-hydrogen-high', isError: false }]);
  assert.deepEqual(await collect(b, 'PROGRESS'), [{ kind: 'progress', text: 'working on it' }, { kind: 'result', text: 'all done', isError: false }]);
  await b.stop();
  assert.equal(b.alive, false);
});

test('agy: a permission request is relayed; allowed runs; refused ends with a fixed line, not an empty answer', async () => {
  const b = make();
  const ev = await collect(b, 'PERM', true);
  assert.deepEqual(ev, [{ kind: 'permission', id: 'call_8204146495325518175', tool: 'run_command', preview: 'rm -rf /tmp/x', request: { tool: 'Bash', input: { command: 'rm -rf /tmp/x' } }, input: { CommandLine: 'rm -rf /tmp/x', WaitMsBeforeAsync: 5000 } }, { kind: 'result', text: 'tool allowed', isError: false }]);
  const no = await collect(b, 'PERM', false);
  assert.deepEqual(no[1], { kind: 'result', text: 'agy stopped after a refused action (run_command): it did not run.', isError: false });
  // Never answered: the timeout refuses it, and the chat still hears why the turn ended.
  const ev2: BrainEvent[] = [];
  for await (const e of b.turn('PERM')) ev2.push(e);
  assert.equal(ev2[0].kind, 'permission');
  assert.equal((ev2[1] as any).text, 'agy stopped after a refused action (run_command): it did not run.');
  // A refused action does not leak into the next turn.
  assert.deepEqual(await collect(b, 'plain'), [{ kind: 'result', text: 'echo: plain', isError: false }]);
  await b.stop();
});

test('agy: gate() decides before the chat is asked: allow answers at once, block refuses and is remembered', async () => {
  const seen: string[] = [];
  class Gated extends AgyBrain {
    decide: GateDecision = 'allow';
    protected override gate(tc: Msg, request: { tool: string } | undefined): GateDecision { seen.push(`${tc.name}:${request?.tool ?? '-'}`); return this.decide; }
  }
  const b = new Gated(base, { id: 's', started: false }, { bin: FAKE_AGY, permissionTimeoutMs: 200, geminiDir: scratch() });
  made.push(b); b.start();
  assert.deepEqual(await collect(b, 'TWICE'), [{ kind: 'result', text: 'both ran', isError: false }]);
  assert.deepEqual(seen, ['run_command:Bash', 'write_file:Write']);
  b.decide = 'block';
  assert.deepEqual(await collect(b, 'PERM'), [{ kind: 'result', text: 'agy stopped after a refused action (run_command): it did not run.', isError: false }]);
  assert.equal(b.blocked.length, 1);
  assert.equal(b.blocked[0].tool, 'run_command'); assert.equal(b.blocked[0].preview, 'rm -rf /tmp/x');
  assert.equal(b.pendingPermissionCount, 0);
  await b.stop();
});

test('agy: two requests in one turn; refusing the second names it', async () => {
  const b = make();
  const out: BrainEvent[] = [];
  let n = 0;
  for await (const e of b.turn('TWICE')) { out.push(e); if (e.kind === 'permission') b.answerPermission(e.id, n++ === 0); }
  assert.deepEqual(out.map((e) => e.kind), ['permission', 'permission', 'result']);
  assert.equal((out[1] as any).tool, 'write_file');
  assert.equal((out[2] as any).text, 'agy stopped after a refused action (write_file): it did not run.');
  await b.stop();
});

test('agy: resume uses session/resume with no replay, and sets the model again', async () => {
  const log = join(scratch(), 'log');
  const r = make({ started: true, id: 'agy-old', env: { FAKE_AGY_LOG: log }, model: 'gemini-3.8-flash-high', effort: 'low' });
  assert.deepEqual(await collect(r, 'back'), [{ kind: 'result', text: 'echo: back', isError: false }]);
  assert.equal(r.backendSessionId, 'agy-old');
  await r.stop();
  assert.deepEqual(logged(log), ['resume agy-old', 'set_model gemini-3.8-flash-low', 'set_mode accept-edits', `close agy-old`]);
  await r.stop();
});

test('agy: a failed resume falls back to session/load, whose replay is dropped; no resume capability goes to load at once', async () => {
  const log = join(scratch(), 'log');
  const r = make({ started: true, id: 'agy-old', env: { FAKE_AGY_LOG: log, FAKE_AGY_NO_RESUME: '1' } });
  assert.deepEqual(await collect(r, 'back'), [{ kind: 'result', text: 'echo: back', isError: false }]);
  assert.deepEqual(logged(log), ['resume agy-old', 'load agy-old', 'set_model gemini-4-hydrogen-high', 'set_mode accept-edits']);
  assert.equal((r as AgyBrain).replayedUpdates, 2);
  await r.stop();
  const log2 = join(scratch(), 'log');
  const l = make({ started: true, id: 'agy-old', env: { FAKE_AGY_LOG: log2, FAKE_AGY_NO_RESUME_CAP: '1' } });
  assert.deepEqual(await collect(l, 'back'), [{ kind: 'result', text: 'echo: back', isError: false }]);
  assert.deepEqual(logged(log2), ['load agy-old', 'set_model gemini-4-hydrogen-high', 'set_mode accept-edits']);
  await l.stop();
});

test('agy: a model agy does not list, or refuses, fails the turn with the reason; a crash says why from stderr', async () => {
  const log = join(scratch(), 'log');
  const u = make({ model: 'gemini-9-nope', env: { FAKE_AGY_LOG: log } });
  const ev0 = await collect(u, 'hi');
  assert.equal(ev0.length, 1);
  assert.equal((ev0[0] as any).isError, true);
  assert.match((ev0[0] as any).reason, /^handshake: agy has no model gemini-9-nope; set model in the routing table to one of: gemini-4-hydrogen-low, /);
  assert.ok(!logged(log).some((l) => l.startsWith('set_model')), 'agy is not asked for a model it does not list');
  await u.stop();
  const b = make({ model: 'gemini-9-high', env: { FAKE_AGY_BAD_MODEL: 'gemini-9-high' } });
  const ev = await collect(b, 'hi');
  assert.equal(ev.length, 1);
  assert.match((ev[0] as any).reason, /handshake: agy refused model gemini-9-high: unknown model gemini-9-high/);
  await b.stop();
  const c = make();
  assert.deepEqual(await collect(c, 'CRASH'), [{ kind: 'result', text: '', isError: true, reason: 'exit: agy: you are not logged in' }]);
});

test('agy: a CLI that never answers is stopped at the start timeout, with agy named', async (t) => {
  const was = AgyBrain.startTimeoutMs;
  AgyBrain.startTimeoutMs = 300;
  t.after(() => { AgyBrain.startTimeoutMs = was; });
  const b = make({ env: { FAKE_AGY_SILENT: '1' } });
  const ev = await collect(b, 'hi');
  assert.match((ev[0] as any).reason, /agy did not answer within 0 s of starting; check that `agy --version` runs/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(b.alive, false, 'stopped, so the next message starts fresh');
});

test('orchestrator: an agy profile answers, its minted id replaces the row id, and the next spawn resumes it', async (t) => {
  const state = scratch();
  const log = join(scratch(), 'log');
  process.env.FAKE_AGY_LOG = log;
  t.after(() => { delete process.env.FAKE_AGY_LOG; });
  // Sandboxed where sandbox-exec exists (macOS): the daemon's own launch, through the sandbox.
  const cfg = Config.parse({ profiles: { a: { cwd: scratch(), backend: 'agy', ...(process.platform === 'darwin' ? {} : { sandbox: false }) } },
    routes: [{ platform: 'telegram', chat: 2, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } }, whatsapp: { send: async () => {} } },
    { stateDir: state, bins: { agy: FAKE_AGY } });
  t.after(() => o.shutdown());
  const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '2', sender: 'u1', text, isGroup: false, mentioned: false, media: [] });
  await o.handle(dm('hi'));
  assert.match(sent[0], /^echo: /);
  const row = o.map.getActive('telegram:2')!;
  assert.match(row.id, /^[0-9a-f-]{36}$/); assert.ok(row.started); assert.equal(row.backend, 'agy');
  await o.handle(dm('/stop'));
  await o.handle(dm('PROGRESS'));
  assert.equal(sent.at(-1), 'all done');
  assert.equal(o.map.getActive('telegram:2')!.id, row.id);
  assert.ok(logged(log).includes(`resume ${row.id}`));
  assert.ok(statSync(join(state, 'agy')).isDirectory(), 'its gemini dir is under the instance state folder');
});

test('agy: stop and kill end the commands agy ran in sessions of their own (red team round 2)', async () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (const how of ['stop', 'kill'] as const) {
    const file = join(scratch(), 'child.pid');
    const b = make({ env: { FAKE_AGY_SESSION_CHILD: file } });
    await collect(b, 'hi');
    const pid = Number(readFileSync(file, 'utf8'));
    assert.ok(alive(pid), 'the command runs');
    if (how === 'stop') await b.stop(500); else b.kill();
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(alive(pid), false, `${how}: the command's own session ended with agy`);
  }
});

test('agy (review M1 rest): a listed builtin file changed in place is logged at a start beside a running agy, which clears nothing; unchanged, nothing is said', async () => {
  const g = scratch();
  const a = make({ geminiDir: g });
  await collect(a, 'one');
  const logs: string[] = [];
  const b = make({ geminiDir: g, id: 'sess-2' });
  b.on('log', (l: string) => logs.push(l));
  await collect(b, 'two');
  assert.ok(!logs.some((l) => l.includes('builtin changed')), logs.join('\n'));
  // keep.txt is in agy's own .manifest: the list check cannot see this change.
  writeFileSync(join(g, 'antigravity-cli', 'builtin', 'keep.txt'), 'changed in place');
  const c = make({ geminiDir: g, id: 'sess-3' });
  const logs2: string[] = [];
  c.on('log', (l: string) => logs2.push(l));
  await collect(c, 'three');
  assert.ok(logs2.some((l) => l.startsWith('agy: builtin changed since agy extracted it')), logs2.join('\n'));
  assert.ok(!logs2.some((l) => l.includes('does not name')), 'the list check did not see it');
  await a.stop(); await b.stop(); await c.stop();
});

test('agy (review H1 of agy-carry): a temp file agy left beside its state (killed between write and rename) does not stop the next start', async () => {
  const g = scratch();
  const a = make({ geminiDir: g, env: { FAKE_AGY_LEAVE_TMP: '1' } });
  await collect(a, 'one');
  await a.stop();
  const left = readdirSync(join(g, 'antigravity-cli')).filter((n) => n.endsWith('.tmp'));
  assert.equal(left.length, 1, 'the fake left its temp file');
  const b = make({ geminiDir: g, started: true, id: a.backendSessionId! });
  assert.deepEqual(await collect(b, 'two'), [{ kind: 'result', text: 'echo: two', isError: false }]);
  await b.stop();
});

test('between turns, an agent that woke by itself counts as at work until its words went out (a live table ends no such session)', () => {
  const b = Object.assign(Object.create(AcpBrain.prototype) as object, { inTurn: false, between: { text: '', refused: [], timer: undefined } }) as unknown as { busyAlone(): boolean; inTurn: boolean; between: { timer?: unknown } };
  assert.equal(b.busyAlone(), false);
  b.between.timer = 1;
  assert.equal(b.busyAlone(), true);
  b.inTurn = true;
  assert.equal(b.busyAlone(), false, 'a typed turn is known by itself');
});
