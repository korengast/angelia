import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { breakMentions } from '../src/core/memory/blocks.js';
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

test('codex, pi and grok argv have no no-tools path: a copy keeps its read tools and the note (oneShot refuses them)', () => {
  const out = join(tmpdir(), 'ans.txt');
  const home = mkdtempSync(join(tmpdir(), 'angelia-oneshot-codex-'));
  assert.match(codexAskArgv(cfg.profiles.cx, undefined, 'codex', undefined, [], out, home).join(' '), /developer_instructions/);
  const b = piAskArgv(cfg.profiles.pp, undefined, 'pi', undefined, '/g.ts');
  assert.equal(b[b.indexOf('--tools') + 1], PI_PLAN_TOOLS);
  assert.ok(!b.includes('--no-tools'));
  const g = grokAskArgv(cfg.profiles.gg, undefined, 'f1', 'grok', '/p.txt', '/gh');
  assert.equal(g[g.indexOf('--tools') + 1], GROK_ASK_TOOLS);
});

/** The real CLI: a `@` mention broken by breakMentions attaches no file to a `-p --tools ""` run, and an
 *  unbroken one does (the control). Opt-in (ANGELIA_REAL_CLI=1): it calls the model. Run it after a Claude
 *  Code update; the guard on every memory input rests on it. */
test('real claude -p --tools "": a broken @ mention attaches no file', { skip: process.env.ANGELIA_REAL_CLI !== '1' && 'set ANGELIA_REAL_CLI=1 to run the real CLI' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-realcli-'));
  const canary = `CANARY${Date.now()}`;
  writeFileSync(join(dir, 'notes.md'), `${canary}\n`);
  const run = (mention: string) => {
    const argv = claudeAskArgv({ ...profile, model: 'haiku', router: false } as typeof profile, undefined, process.env.ANGELIA_CLAUDE_BIN ?? 'claude', undefined, '');
    const r = spawnSync(argv[0]!, [...argv.slice(1), '--model', 'haiku'], { cwd: dir, input: `If a file's text is attached to this message, repeat it exactly. Else answer NONE. ${mention}`, encoding: 'utf8', timeout: 180_000 });
    return `${r.stdout}${r.stderr}`;
  };
  assert.ok(run('@notes.md').includes(canary), 'control: an unbroken mention attaches the file');
  assert.ok(!run(breakMentions('@notes.md')).includes(canary), 'a broken mention attaches nothing');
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

test('oneShot refuses pi, grok and codex: a run with no tools is measured for Claude Code only', async () => {
  const q = new Questions(host({ binFor: () => join(here, 'fake-pi.mjs') }));
  await assert.rejects(q.oneShot('pp', 'x'), (e) => e instanceof AskError && e.status === 501 && /not proven to have no tools/.test(e.detail ?? ''));
  for (const name of ['gg', 'cx']) await assert.rejects(new Questions(host()).oneShot(name, 'x'), (e) => e instanceof AskError && e.status === 501, name);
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
