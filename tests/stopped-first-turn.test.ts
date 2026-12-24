import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Orchestrator } from '../src/core/orchestrator.js';
import { Config } from '../src/instance/config/schema.js';
import { projectFolder } from '../src/brain/transcripts.js';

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
  await c.say('go on');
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
