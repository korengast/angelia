import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { AskError, ASK_NOTE, claudeAskArgv, codexAskArgv, GROK_ASK_TOOLS, grokAskArgv, piAskArgv } from '../src/brain/ask.js';
import { PI_PLAN_TOOLS } from '../src/brain/argv.js';
import { Questions, type QuestionHost } from '../src/core/questions.js';

const here = dirname(fileURLToPath(import.meta.url));
const cfg = Config.parse({
  profiles: {
    home: { cwd: here, model: 'opus', router: true },
    cx: { cwd: here, backend: 'codex' },
    pp: { cwd: here, backend: 'pi' },
    gg: { cwd: here, backend: 'grok' },
    ag: { cwd: here, backend: 'agy' },
  },
  routes: [],
});
const profile = cfg.profiles.home;

test('claudeAskArgv with tools "" has an empty tool list, no MCP, no session kept', () => {
  const a = claudeAskArgv(profile, undefined, 'claude', undefined, '');
  assert.equal(a[a.indexOf('--tools') + 1], '');
  assert.ok(a.includes('--strict-mcp-config') && a.includes('--no-session-persistence'));
  assert.ok(!a.includes('--resume'));
  // A session given anyway is not resumed.
  assert.ok(!claudeAskArgv(profile, 'sess-1', 'claude', undefined, '').includes('--resume'));
  // No note: it says the copy can read files, which a run with no tools cannot.
  assert.ok(!a.includes('--append-system-prompt'));
});

test('claudeAskArgv with no tools argument keeps Read,Grep,Glob', () => {
  const a = claudeAskArgv(profile, undefined);
  assert.equal(a[a.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(a[a.indexOf('--append-system-prompt') + 1], ASK_NOTE);
});

test('codexAskArgv with tools "": still the read-only sandbox, no network, no web, no note', () => {
  const out = join(tmpdir(), 'ans.txt');
  const home = mkdtempSync(join(tmpdir(), 'angelia-oneshot-codex-'));
  const a = codexAskArgv(cfg.profiles.cx, undefined, 'codex', undefined, [], out, home, '');
  const s = a.join(' ');
  assert.match(s, /extends=":read-only"/);
  assert.match(s, /network\.enabled=false/);
  assert.match(s, /web_search="disabled"/);
  assert.doesNotMatch(s, /workspace-write|danger-full-access|developer_instructions/);
  assert.ok(!a.includes('fork'));
  assert.match(codexAskArgv(cfg.profiles.cx, undefined, 'codex', undefined, [], out, home).join(' '), /developer_instructions/);
});

test('piAskArgv with tools "": --no-tools, no read tool list, no session', () => {
  const a = piAskArgv(cfg.profiles.pp, undefined, 'pi', undefined, '/g.ts', '');
  assert.ok(a.includes('--no-tools'));
  assert.ok(!a.includes('--tools') && !a.includes(PI_PLAN_TOOLS));
  assert.ok(a.includes('--no-session') && !a.includes('--fork'));
  assert.ok(!a.includes('--append-system-prompt'));
  const b = piAskArgv(cfg.profiles.pp, undefined, 'pi', undefined, '/g.ts');
  assert.equal(b[b.indexOf('--tools') + 1], PI_PLAN_TOOLS);
});

test('grokAskArgv with tools "": an empty tool list, the read tools refused too, no MCP, no session', () => {
  const a = grokAskArgv(cfg.profiles.gg, undefined, 'f1', 'grok', '/p.txt', '/gh', '');
  assert.equal(a[a.indexOf('--tools') + 1], '');
  const no = a.find((x) => x.startsWith('--disallowed-tools='))!;
  for (const t of [...GROK_ASK_TOOLS.split(','), 'run_terminal_cmd', 'write_file', 'web_fetch']) assert.ok(no.split('=')[1].split(',').includes(t), t);
  assert.ok(a.includes('--disable-web-search') && a.includes('--no-subagents'));
  assert.equal(a[a.indexOf('--deny') + 1], 'MCPTool');
  assert.ok(!a.includes('--resume'));
  const b = grokAskArgv(cfg.profiles.gg, undefined, 'f1', 'grok', '/p.txt', '/gh');
  assert.equal(b[b.indexOf('--tools') + 1], GROK_ASK_TOOLS);
});

function host(over: Partial<QuestionHost> = {}): QuestionHost & { lines: string[] } {
  const lines: string[] = [];
  return {
    cfg,
    map: { getActive: () => { throw new Error('oneShot reads no session'); } } as unknown as QuestionHost['map'],
    opts: { stateDir: mkdtempSync(join(tmpdir(), 'angelia-oneshot-')), selfPrompt: () => 'SELF PROMPT' },
    chatKey: () => undefined,
    routeOf: () => undefined,
    profileName: () => undefined,
    peerAllowed: () => 'no peers',
    binFor: () => join(here, 'fake-claude.mjs'),
    childEnv: () => ({ env: { ...process.env, HOME: homedir() }, granted: [] }) as unknown as ReturnType<QuestionHost['childEnv']>,
    notify: async () => { throw new Error('oneShot tells no chat'); },
    people: () => undefined,
    log: (l: string) => { lines.push(l); },
    lines,
    ...over,
  };
}

test('oneShot refuses agy', async () => {
  await assert.rejects(new Questions(host()).oneShot('ag', 'hi'), (e) => e instanceof AskError && e.status === 501);
});

test('oneShot refuses an unknown profile and a launch the guard refuses', async () => {
  await assert.rejects(new Questions(host()).oneShot('nope', 'hi'), AskError);
  const h = host({ opts: { launchGuard: () => ['compile first'] } });
  await assert.rejects(new Questions(h).oneShot('home', 'hi'), (e) => e instanceof AskError && e.status === 409);
});

test('oneShot: fresh, in the profile folder, no tools, no self prompt or note, the model given', async () => {
  const q = new Questions(host());
  const a = JSON.parse(await q.oneShot('home', 'write the note', { model: 'haiku' })) as { argv: string[]; prompt: string; cwd: string };
  assert.equal(a.argv[a.argv.indexOf('--tools') + 1], '');
  assert.ok(!a.argv.includes('--resume') && !a.argv.includes('--append-system-prompt'));
  assert.equal(a.argv[a.argv.indexOf('--model') + 1], 'haiku');
  assert.equal(a.prompt, 'write the note');
  assert.equal(a.cwd, here);
  // No model given: the profile's own, as the builder resolves it (model and router).
  const b = JSON.parse(await q.oneShot('home', 'x', { model: '' })) as { argv: string[] };
  const own = claudeAskArgv(profile, undefined, 'claude', undefined, '');
  assert.ok(own.includes('--model'));
  assert.equal(b.argv[b.argv.indexOf('--model') + 1], own[own.indexOf('--model') + 1]);
});

test('oneShot on pi: no gate policy in its env, so the gate blocks every tool call', async () => {
  const q = new Questions(host({
    binFor: () => join(here, 'fake-pi.mjs'),
    childEnv: () => ({ env: { ...process.env, ANGELIA_PI_POLICY: '{"mode":"plan"}' }, granted: [] }) as unknown as ReturnType<QuestionHost['childEnv']>,
  }));
  const a = JSON.parse(await q.oneShot('pp', 'x')) as { argv: string[]; policy: unknown };
  assert.equal(a.policy, null);
  assert.ok(a.argv.includes('--no-tools'));
});

/** A host where ask() reaches profile home for any key, with no session. */
const askHost = () => host({
  chatKey: (k: string) => k,
  routeOf: () => ({ profile: 'home', owners: [] }) as unknown as ReturnType<QuestionHost['routeOf']>,
  map: { getActive: () => undefined } as unknown as QuestionHost['map'],
});

test('an in-flight oneShot takes no question slot', async () => {
  const q = new Questions(askHost());
  const slow = q.oneShot('home', 'ASKSLOW');
  // ASK_TOTAL (4) questions, on chats of ASK_MAX (2) each, all beside the memory run; a 5th is refused.
  const asks = ['telegram:1', 'telegram:1', 'telegram:2', 'telegram:2'].map((k) => q.ask(k, 'ASKSLOW'));
  await assert.rejects(q.ask('telegram:3', 'x'), (e) => e instanceof AskError && e.status === 429);
  await Promise.all([...asks, slow]);
});

test('abortAll stops a running oneShot', async () => {
  const q = new Questions(host());
  const slow = q.oneShot('home', 'ASKSLOW');
  await new Promise((r) => setTimeout(r, 100));
  q.abortAll();
  await assert.rejects(slow, (e) => e instanceof AskError && e.status === 499);
});
