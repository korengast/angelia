import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Orchestrator } from '../src/core/orchestrator.js';
import { Config } from '../src/instance/config/schema.js';
import { projectFolder } from '../src/brain/transcripts.js';
import { START_EXIT } from '../src/brain/tui.js';
import { stubChat, until } from './tui-stub.js';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');

/** A claude that keeps a transcript from its first prompt on and refuses --session-id for an id that has
 *  one, as the real one does. `lost`: it cannot resume either. */
function setup(lost = false) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-stopped-first-')));
  const cwd = join(dir, 'a'), root = join(dir, 'projects'), launches = join(dir, 'launches');
  const folder = join(root, projectFolder(cwd));
  mkdirSync(cwd); mkdirSync(folder, { recursive: true }); writeFileSync(launches, '');
  const bin = join(dir, 'claude.mjs');
  writeFileSync(bin, `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const a = process.argv, i = a.findIndex((x) => x === '--session-id' || x === '--resume');
if (i > 0) {
  const file = ${JSON.stringify(folder)} + '/' + a[i + 1] + '.jsonl';
  appendFileSync(${JSON.stringify(launches)}, a[i] + ' ' + a[i + 1] + '\\n');
  if (a[i] === '--session-id' && existsSync(file)) { console.error('Error: Session ID ' + a[i + 1] + ' is already in use.'); process.exit(1); }
  if (a[i] === '--resume' && ${lost}) { console.error('No conversation found'); process.exit(1); }
  writeFileSync(file, '{"type":"user"}\\n');
}
await import(${JSON.stringify(FAKE)});
`, { mode: 0o755 });
  const cfg = Config.parse({ profiles: { a: { cwd } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: join(dir, 'state'), bins: { 'claude-code': bin }, transcripts: root });
  const say = (text: string) => o.handle({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });
  return { o, sent, say, launched: () => readFileSync(launches, 'utf8').trim().split('\n').filter(Boolean).map((l) => l.split(' ')) };
}

async function stopFirst(c: ReturnType<typeof setup>): Promise<void> {
  const first = c.say('SLOW build it');
  for (const end = Date.now() + 8000; c.launched().length < 1; await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error('timed out');
  await new Promise((r) => setTimeout(r, 200));
  await c.say('/stop');
  await first;
  c.sent.length = 0;
}

test('a first turn that was stopped keeps its session: the next message resumes it', async (t) => {
  const c = setup(); t.after(() => c.o.shutdown());
  await stopFirst(c);
  // The owner's /status names the session to resume at a terminal.
  await c.say('/status');
  assert.match(c.sent.at(-1)!, /--resume/);
  c.sent.length = 0;
  // Long idle: still resumed, not reset. A plugin's beforeTurn hears that the session has begun.
  const priv = c.o as unknown as { cfg: Config; map: { getActive(k: string): { last_used_at: string } }; opts: { plugins?: unknown } };
  priv.cfg.defaults.idle_new_hours = 12;
  priv.map.getActive('telegram:1').last_used_at = new Date(Date.now() - 13 * 3_600_000).toISOString();
  const begun: boolean[] = [];
  priv.opts.plugins = new Proxy({}, { get: (_, k) => (k === 'runBeforeTurn' ? async (_c: unknown, x: { sessionStarted: boolean }) => { begun.push(x.sessionStarted); return {}; }
    : k === 'customizeBrain' || k === 'runBeforeLaunch' ? async () => [] : () => undefined) });
  await c.say('go on');
  priv.opts.plugins = undefined;
  assert.deepEqual(begun, [true]);
  const l = c.launched();
  assert.deepEqual(l.map((x) => x[0]), ['--session-id', '--resume']);
  assert.equal(l[1][1], l[0][1], 'the same session');
  assert.equal(c.sent.length, 1, c.sent.join(' | '));
  assert.doesNotMatch(c.sent[0], /Something broke|Try again/);
});

test('when that session cannot be resumed, the message still gets one retry in a fresh one', async (t) => {
  const c = setup(true); t.after(() => c.o.shutdown());
  await stopFirst(c);
  await c.say('go on');
  const l = c.launched();
  assert.deepEqual(l.map((x) => x[0]), ['--session-id', '--resume', '--session-id']);
  assert.notEqual(l[2][1], l[0][1]);
  assert.equal(c.sent.length, 1, c.sent.join(' | '));
});

test('tmux mode: the pane is launched with --resume after a stopped first turn; one that dies at that is a start exit', { timeout: 18_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'angelia-stopped-root-')));
  const c = await stubChat({}, {}, {}, { orch: { transcripts: root } }); t.after(() => c.o.shutdown());
  // The first prompt goes in, a tool call runs, and the user stops it.
  c.onEnter((n, p) => { if (n === 1) { p.show('busy'); p.rows(p.prompt()); } });
  const first = c.say('build it');
  await until(() => c.pane()?.enters === 1);
  const old = c.brain();
  const folder = join(root, projectFolder(c.cwd));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${old.session.id}.jsonl`), '{"type":"user"}\n');
  await c.say('/stop');
  await first;
  // The next message's brain, and what its real launch asks tmux for.
  c.onEnter((n, p) => { if (n === 2) { p.rows(p.prompt()); p.stop('Done.'); } });
  void c.say('go on');
  await until(() => c.brain() !== old);
  const b = c.brain(), p = c.pane();
  assert.equal(b.session.id, old.session.id);
  p.die();
  const tm = b.tm;
  b.tm = async (a: string[], ...rest: unknown[]) => { const r = await tm(a, ...rest); if (a[0] === 'new-session') p.die(); return r; };
  const why = await b.ensure();
  const argv = p.launches.at(-1)!;
  assert.equal(argv[argv.indexOf('--resume') + 1], old.session.id);
  assert.ok(!argv.includes('--session-id'));
  assert.ok(why.startsWith(START_EXIT), why);
});
