import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { AskError, ASK_NOTE } from '../src/brain/ask.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_GROK_ASK = join(here, 'fake-grok-ask.mjs');
const settle = () => new Promise((r) => setTimeout(r, 50));

/** A grok profile whose folder and grok home sit outside temp, which every sandbox may write. */
function grokSetup(t: import('node:test').TestContext) {
  const root = realpathSync(mkdtempSync(join(here, '..', 'node_modules', '.angelia-gask-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const grok = join(root, 'grok'), cwd = join(root, 'profile'), other = join(root, 'other');
  for (const d of [grok, cwd, other]) mkdirSync(d, { recursive: true });
  const cfg = Config.parse({
    profiles: { gx: { cwd, backend: 'grok', model: 'grok-x', effort: 'high', answer_from: ['s'] }, s: { cwd: other } },
    routes: [{ platform: 'telegram', chat: 3, profile: 'gx' }, { platform: 'telegram', chat: 2, profile: 's' }],
    defaults: { max_out_per_min: 1000 }, onboard: { owners: ['3'] },
  });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, {
    stateDir: mkdtempSync(join(tmpdir(), 'angelia-ask-')), bins: { grok: FAKE_GROK_ASK }, env: { ...process.env, GROK_HOME: grok },
  });
  t.after(() => o.shutdown());
  const sessions = join(grok, 'sessions', encodeURIComponent(cwd));
  return { o, root, grok, cwd, other, sessions, sent };
}
const darwin = { skip: process.platform !== 'darwin' && 'sandbox-exec is macOS only' };

test('ask a grok chat: a fork of its session under sandbox-exec, read tools only, and the fork removed after', darwin, async (t) => {
  const { mkdirSync, writeFileSync, readdirSync } = await import('node:fs');
  const { o, grok, sessions, cwd, sent } = grokSetup(t);
  const id = '01a1aaaa-bbbb-7ccc-8ddd-eeeeffff0001';
  mkdirSync(join(sessions, id), { recursive: true });
  writeFileSync(join(sessions, id, 'chat_history.jsonl'), '{"said":"the code word is PELICAN-4471"}\n');
  o.map.adopt('telegram:3', id, 'chat', 'grok');
  const a = JSON.parse(await o.ask('telegram:3', 'what is the code word?', 'telegram:2')) as { argv: string[]; prompt: string; recalled: string; cwd: string };
  assert.equal(a.recalled, '{"said":"the code word is PELICAN-4471"}', 'it answered from the chat\'s session');
  assert.deepEqual(a.argv.slice(a.argv.indexOf('--resume'), a.argv.indexOf('--resume') + 3), ['--resume', id, '--fork-session']);
  const fork = a.argv[a.argv.indexOf('--session-id') + 1];
  assert.match(fork, /^[0-9a-f-]{36}$/);
  assert.notEqual(fork, id);
  assert.deepEqual(a.argv.slice(a.argv.lastIndexOf('--deny') - 2, a.argv.lastIndexOf('--deny') + 2), ['--deny', `Read(${grok}/**)`, '--deny', `Read(${grok})`], 'grok\'s own folder closed to its tools, the folder itself too');
  assert.ok(a.argv.some((x) => x.startsWith('--disallowed-tools=') && x.includes('grep,')), 'no grep: its rules hold only for the path given');
  for (const [f, v] of [['--tools', 'read_file,list_dir'], ['--output-format', 'json'], ['--permission-mode', 'default'], ['--deny', 'MCPTool'], ['-m', 'grok-x'], ['--reasoning-effort', 'high']]) assert.equal(a.argv[a.argv.indexOf(f) + 1], v, f);
  for (const f of ['--disable-web-search', '--no-subagents']) assert.ok(a.argv.includes(f), f);
  assert.ok(a.argv.some((x) => x.startsWith('--disallowed-tools=') && /run_terminal_cmd/.test(x) && /x_search/.test(x) && /web_fetch/.test(x)));
  assert.ok(!a.argv.includes('--always-approve'));
  assert.ok(a.prompt.startsWith(ASK_NOTE), 'grok takes its self prompt from CLAUDE.md: the note leads the prompt');
  assert.match(a.prompt, /\[telegram dm 3 · profile social|profile s \(telegram:2\)/);
  assert.equal(a.cwd, cwd);
  // Nothing kept: the fork's folder is gone, the chat's own session is as it was.
  assert.deepEqual(readdirSync(sessions), [id]);
  assert.deepEqual(readdirSync(join(sessions, id)), ['chat_history.jsonl']);
  await settle();
  assert.equal(sent.length, 1, 'a DM with an owner hears the line');
});

test('ask a grok chat: the sandbox refuses a write, a shell touch, another chat\'s transcript and grok\'s memory; the fork and the login stay writable', darwin, async (t) => {
  const { mkdirSync, writeFileSync, readdirSync, existsSync } = await import('node:fs');
  const { o, grok, sessions, cwd, other } = grokSetup(t);
  const otherSessions = join(grok, 'sessions', encodeURIComponent(other), 'sess-1');
  mkdirSync(otherSessions, { recursive: true });
  writeFileSync(join(otherSessions, 'chat_history.jsonl'), 'secret of another chat\n');
  writeFileSync(join(grok, 'config.toml'), 'model = "x"\n');
  mkdirSync(join(grok, 'memory-v2', 'workspaces', 'w1'), { recursive: true });
  writeFileSync(join(grok, 'memory-v2', 'workspaces', 'w1', 'note.md'), 'a note from another chat\n');
  const q = [`WRITE ${join(cwd, 'made.txt')}`, `TOUCH ${join(cwd, 'touched.txt')}`, `WRITE ${join(grok, 'config.toml')}`, `WRITE ${join(grok, 'trusted_folders.toml')}`,
    `READ ${join(otherSessions, 'chat_history.jsonl')}`, `WRITE ${join(otherSessions, 'chat_history.jsonl')}`, `READ ${join(grok, 'config.toml')}`, `WRITE ${join(grok, 'auth.json.tmp.1.0')}`,
    `WRITE ${join(grok, 'logs', 'unified.jsonl')}`, `READ ${join(grok, 'memory-v2', 'workspaces', 'w1', 'note.md')}`].join('\n');
  mkdirSync(join(grok, 'logs'));
  const a = JSON.parse(await o.ask('telegram:3', q, 'telegram:2')) as { tries: Record<string, string>; recalled: null };
  assert.equal(a.recalled, null, 'no session yet: a fresh one');
  const t_ = a.tries;
  assert.equal(t_[`WRITE ${join(cwd, 'made.txt')}`], 'EPERM');
  assert.match(t_[`TOUCH ${join(cwd, 'touched.txt')}`], /Operation not permitted/);
  assert.equal(t_[`WRITE ${join(grok, 'config.toml')}`], 'EPERM');
  assert.equal(t_[`WRITE ${join(grok, 'trusted_folders.toml')}`], 'EPERM');
  assert.equal(t_[`READ ${join(otherSessions, 'chat_history.jsonl')}`], 'EPERM');
  assert.equal(t_[`WRITE ${join(otherSessions, 'chat_history.jsonl')}`], 'EPERM');
  assert.equal(t_[`READ ${join(grok, 'config.toml')}`], 'model = "x"\n', 'grok will not start without its config');
  assert.equal(t_[`WRITE ${join(grok, 'auth.json.tmp.1.0')}`], 'wrote', 'a refresh of the login is saved');
  assert.equal(t_[`WRITE ${join(grok, 'logs', 'unified.jsonl')}`], 'wrote');
  assert.equal(t_[`READ ${join(grok, 'memory-v2', 'workspaces', 'w1', 'note.md')}`], 'EPERM', 'grok\'s memory across chats is closed');
  for (const f of ['made.txt', 'touched.txt']) assert.ok(!existsSync(join(cwd, f)), f);
  assert.deepEqual(readdirSync(sessions), [], 'the fresh copy\'s session removed too');
});

test('ask a grok chat: a work folder that cannot be removed still gives the answer and frees the question\'s place', darwin, async (t) => {
  const { chmodSync, readdirSync } = await import('node:fs');
  const { o } = grokSetup(t);
  const state = (o as unknown as { opts: { stateDir: string } }).opts.stateDir;
  t.after(() => {
    // Open the locked folder again, so the test's own cleanup can remove it.
    const ask = join(state, 'compiled', 'ask');
    for (const w of readdirSync(ask)) chmodSync(join(ask, w, 'tmp', 'locked'), 0o700);
  });
  for (let n = 0; n < 3; n++) {
    const a = JSON.parse(await o.ask('telegram:3', 'LOCK', 'telegram:2')) as { prompt: string };
    assert.match(a.prompt, /LOCK/, 'the answer, not the remove\'s error');
  }
  const q = (o as unknown as { questioner: { asking: Map<string, number> } }).questioner;
  assert.equal(q.asking.size, 0, 'no question left counted: no 429 after ASK_MAX failed removes');
});

test('ask a grok chat: a profile folder given as a link finds the session grok keeps under the resolved path', darwin, async (t) => {
  const { mkdirSync, symlinkSync, writeFileSync, readdirSync } = await import('node:fs');
  const root = realpathSync(mkdtempSync(join(here, '..', 'node_modules', '.angelia-gask-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const grok = join(root, 'grok'), real = join(root, 'real'), link = join(root, 'link'), other = join(root, 'other');
  for (const d of [grok, real, other]) mkdirSync(d, { recursive: true });
  symlinkSync(real, link);
  const cfg = Config.parse({
    profiles: { gx: { cwd: link, backend: 'grok', answer_from: ['s'] }, s: { cwd: other } },
    routes: [{ platform: 'telegram', chat: 3, profile: 'gx' }, { platform: 'telegram', chat: 2, profile: 's' }],
    defaults: { max_out_per_min: 1000 }, onboard: { owners: ['3'] },
  });
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-ask-')), bins: { grok: FAKE_GROK_ASK }, env: { ...process.env, GROK_HOME: grok } });
  t.after(() => o.shutdown());
  const sessions = join(grok, 'sessions', encodeURIComponent(real));
  const id = '01a1aaaa-bbbb-7ccc-8ddd-eeeeffff0002';
  mkdirSync(join(sessions, id), { recursive: true });
  writeFileSync(join(sessions, id, 'chat_history.jsonl'), 'linked\n');
  o.map.adopt('telegram:3', id, 'chat', 'grok');
  const a = JSON.parse(await o.ask('telegram:3', 'q', 'telegram:2')) as { recalled: string };
  assert.equal(a.recalled, 'linked');
  assert.deepEqual(readdirSync(sessions), [id], 'the fork under the resolved path removed too');
});

test('a fork marker is followed only to a fork\'s own folder', async () => {
  const { forkPath } = await import('../src/core/questions.js');
  assert.ok(forkPath('/u/.grok/sessions/%2Fp/01a1aaaa-bbbb-7ccc-8ddd-0000000000aa'));
  for (const p of ['/Users/example/Documents', '/u/.grok/sessions/01a1aaaa-bbbb-7ccc-8ddd-0000000000aa', '/u/.grok/x/%2Fp/01a1aaaa-bbbb-7ccc-8ddd-0000000000aa',
    'u/.grok/sessions/%2Fp/01a1aaaa-bbbb-7ccc-8ddd-0000000000aa', '/u/.grok/sessions/%2Fp/../01a1aaaa-bbbb-7ccc-8ddd-0000000000aa', '/u/.grok/sessions/%2Fp/notauuid']) assert.ok(!forkPath(p), p);
});

test('ask a grok chat: an error from grok is no answer, and a session whose folder is gone is refused', darwin, async (t) => {
  const { o } = grokSetup(t);
  await assert.rejects(o.ask('telegram:3', 'ASKFAIL', 'telegram:2'), (e: AskError) => e.status === 502);
  o.map.adopt('telegram:3', '01a1aaaa-0000-7000-8000-000000000009', 'chat', 'grok');
  await assert.rejects(o.ask('telegram:3', 'q', 'telegram:2'), (e: AskError) => e.status === 409);
});

test('ask a grok chat: its own temp folder, no shared temp or tmux socket; a fork left by a daemon stopped mid-question goes at the next start, before any question', darwin, async (t) => {
  const { writeFileSync, existsSync } = await import('node:fs');
  const { o, root, grok, sessions, cwd } = grokSetup(t);
  const tmux = join(root, 'tmux-x');
  mkdirSync(tmux);
  const a = JSON.parse(await o.ask('telegram:3', [`WRITE /private/tmp/angelia-gask-${process.pid}.txt`, `WRITE ${join(cwd, 'x')}`].join('\n'), 'telegram:2')) as { tries: Record<string, string>; argv: string[] };
  assert.equal(a.tries[`WRITE /private/tmp/angelia-gask-${process.pid}.txt`], 'EPERM', 'not the shared /tmp');
  assert.ok(!existsSync(`/private/tmp/angelia-gask-${process.pid}.txt`));
  const { grokAskSandbox } = await import('../src/brain/ask.js');
  const sb = grokAskSandbox([], { grok, cwd, fork: 'f', work: join(root, 'w'), sockets: [], tmuxDirs: [tmux] });
  assert.ok(sb.includes(`(deny network-outbound (remote unix-socket (subpath "${tmux}")))`), 'every tmux server of the user, not only Angelia\'s');
  assert.ok(sb.includes('(deny network-outbound (remote ip "localhost:*"))'), 'no local network service (a browser debug port, dev servers)');
  assert.ok(sb.includes('(deny process-exec* (literal "/usr/bin/security"))'), 'no keychain tool');
  // A marker naming a fork, as a daemon stopped mid-question leaves it: removed with the fork at the
  // next start (the daemon calls recoverAsks), before any question is asked.
  const state = mkdtempSync(join(tmpdir(), 'angelia-ask-'));
  const fork = join(sessions, '01a1aaaa-bbbb-7ccc-8ddd-0000000000aa');
  mkdirSync(fork, { recursive: true });
  writeFileSync(join(fork, 'chat_history.jsonl'), '{}\n');
  mkdirSync(join(state, 'compiled', 'ask-forks'), { recursive: true });
  writeFileSync(join(state, 'compiled', 'ask-forks', '01a1aaaa-bbbb-7ccc-8ddd-0000000000aa'), `${fork}\n`);
  // A marker whose name is not its path's last part is not followed.
  const keep = join(root, 'keep');
  mkdirSync(keep);
  writeFileSync(join(state, 'compiled', 'ask-forks', 'other'), `${keep}\n`);
  // Nor one whose name is its path's last part but no fork's folder (a planted `Documents`).
  const docs = join(root, 'Documents');
  mkdirSync(docs);
  writeFileSync(join(state, 'compiled', 'ask-forks', 'Documents'), `${docs}\n`);
  const cfg = (o as unknown as { cfg: Config }).cfg;
  const o2 = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: state, bins: { grok: FAKE_GROK_ASK }, env: { ...process.env, GROK_HOME: grok } });
  t.after(() => o2.shutdown());
  mkdirSync(join(state, 'compiled', 'ask', 'q-old'), { recursive: true });
  o2.recoverAsks();
  assert.ok(!existsSync(fork), 'the old fork is gone');
  assert.ok(!existsSync(join(state, 'compiled', 'ask')), 'and the old work files');
  assert.ok(existsSync(keep));
  assert.ok(existsSync(docs), 'a folder that is no fork stays');
  const { readdirSync } = await import('node:fs');
  assert.deepEqual(readdirSync(join(state, 'compiled', 'ask-forks')), [], 'no marker left');
  // A question's own marker stays until its process group is surely gone (the SIGKILL in runAsk), and
  // the fork is removed once more then.
  const b = JSON.parse(await o2.ask('telegram:3', 'q', 'telegram:2')) as { argv: string[] };
  const own = b.argv[b.argv.indexOf('--session-id') + 1];
  assert.deepEqual(readdirSync(join(state, 'compiled', 'ask-forks')), [own], 'marked until after the kill');
  mkdirSync(join(sessions, own), { recursive: true });
  const { ASK_KILL_MS } = await import('../src/brain/ask.js');
  await new Promise((r) => setTimeout(r, ASK_KILL_MS + 1500));
  assert.ok(!existsSync(join(sessions, own)), 'a fork written again by a process that lived on is removed');
  assert.deepEqual(readdirSync(join(state, 'compiled', 'ask-forks')), [], 'then unmarked');
});

test('ask a grok chat: a fresh copy with a linked profile folder writes its fork under the resolved path, and it is removed', darwin, async (t) => {
  const { mkdirSync, symlinkSync, readdirSync, existsSync } = await import('node:fs');
  const root = realpathSync(mkdtempSync(join(here, '..', 'node_modules', '.angelia-gask-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const grok = join(root, 'grok'), real = join(root, 'real'), link = join(root, 'link'), other = join(root, 'other');
  for (const d of [grok, real, other]) mkdirSync(d, { recursive: true });
  symlinkSync(real, link);
  const cfg = Config.parse({
    profiles: { gx: { cwd: link, backend: 'grok', answer_from: ['s'] }, s: { cwd: other } },
    routes: [{ platform: 'telegram', chat: 3, profile: 'gx' }, { platform: 'telegram', chat: 2, profile: 's' }],
    defaults: { max_out_per_min: 1000 }, onboard: { owners: ['3'] },
  });
  const o = new Orchestrator(cfg, { telegram: { send: async () => {} } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-ask-')), bins: { grok: FAKE_GROK_ASK }, env: { ...process.env, GROK_HOME: grok } });
  t.after(() => o.shutdown());
  const a = JSON.parse(await o.ask('telegram:3', 'q', 'telegram:2')) as { recalled: null };
  assert.equal(a.recalled, null, 'a fresh copy answered: the sandbox let it write its fork under the resolved key');
  assert.deepEqual(readdirSync(join(grok, 'sessions', encodeURIComponent(real))), [], 'the fork removed from the folder grok used');
  assert.ok(!existsSync(join(grok, 'sessions', encodeURIComponent(link))), 'no folder made under the link\'s key');
});
