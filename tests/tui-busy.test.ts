import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { drawnPaste, hookMarker, idleWith, ROW } from './tui-stub.js';

const here = dirname(fileURLToPath(import.meta.url));
const frame = (name: string) => readFileSync(join(here, 'fixtures', `pane-${name}.txt`), 'utf8');

test('tmux mode: a turn typed in the Claude app while the chat\'s message waits is never posted as the chat\'s answer', { timeout: 30_000 }, async () => {
  // Own state dir before tui.js reads it at import, so nothing here can touch a live Angelia.
  process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-tuibusy-'));
  const { TuiBrain, BUSY_PANE_LINE } = await import('../src/brain/tui.js');
  const cwd = mkdtempSync(join(tmpdir(), 'angelia-tuibusy-cwd-'));
  const profile = Config.parse({ profiles: { x: { cwd, tui: true } }, routes: [] }).profiles.x;
  const brain = new TuiBrain(profile, { id: '55555555-6666-7777-8888-999999999999', started: true }, { bin: '/bin/false' });
  const b = brain as any;
  b.ready = Promise.resolve(null);
  b.up = true;
  mkdirSync(b.dir, { recursive: true });
  // Its own transcript in the temp folder; each turn's rows, then the real hook's marker for it.
  b.transcript = join(cwd, 'transcript.jsonl');
  writeFileSync(b.transcript, '');
  const marker = (text: string, prompt: string) => {
    appendFileSync(b.transcript, [ROW.prompt(prompt), ROW.text(text)].map((r) => `${JSON.stringify(r)}\n`).join(''));
    hookMarker(join(b.dir, 'turn.json'), b.transcript, text);
  };
  // The pane: busy with the app's turn for three looks, which then ends with its own Stop marker;
  // idle; the pasted text lands; after Enter the chat's turn answers with a marker of its own.
  // The box shows the paste once it is pasted, drawn for its text.
  let looks = 0, entered = false, landed = '';
  b.capture = async () => {
    looks++;
    if (looks <= 3) return frame('busy');
    if (looks === 4) { marker('the app turn\'s answer', 'typed in the app'); return frame('idle'); }
    return entered || !landed ? frame('idle') : landed;
  };
  b.sessionAlive = async () => true;
  b.tm = async (a: string[]) => {
    if (a[0] === 'load-buffer') landed = idleWith(drawnPaste(readFileSync(a[a.length - 1], 'utf8')));
    if (a[0] === 'send-keys' && a.includes('Enter')) { entered = true; setTimeout(() => marker('the chat\'s answer', 'what is in this folder?'), 2000); }
    return { code: 0, out: '' };
  };
  const events = [];
  for await (const e of brain.turn('what is in this folder?')) events.push(e);
  assert.deepEqual(events[0], { kind: 'notice', text: BUSY_PANE_LINE });
  assert.deepEqual(events.at(-1), { kind: 'result', text: 'the chat\'s answer', isError: false });
  assert.ok(!events.some((e) => JSON.stringify(e).includes('the app turn')));
});
