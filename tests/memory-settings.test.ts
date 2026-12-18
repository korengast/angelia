import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import { configNotes, configWarnings } from '../src/instance/config/load.js';
import { memoryFor, memoryOn, MEMORY_DEFAULTS } from '../src/core/memory/settings.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'angelia-mem-'));
const route = (profile: string) => ({ platform: 'telegram', chat: 1, profile, owners: ['1'] });

test('memoryFor: a profile key replaces only that default key', () => {
  assert.deepEqual(memoryFor({}, {}), MEMORY_DEFAULTS);
  const m = memoryFor({ memory: { dream: true, dream_at: '04:00' } }, { memory: { session_notes: true, model: 'haiku' } });
  assert.deepEqual(m, { ...MEMORY_DEFAULTS, dream: true, dream_at: '04:00', session_notes: true, model: 'haiku' });
  assert.equal(memoryOn(MEMORY_DEFAULTS), false);
  assert.equal(memoryOn({ ...MEMORY_DEFAULTS, dream: true }), true);
});

test('schema: dream_at must be HH:MM; a route memory key is rejected', () => {
  const base = { profiles: { a: { cwd: '/tmp' } }, routes: [route('a')] };
  assert.equal(Config.safeParse({ ...base, profiles: { a: { cwd: '/tmp', memory: { dream_at: '25:00' } } } }).success, false);
  assert.equal(Config.safeParse({ ...base, profiles: { a: { cwd: '/tmp', memory: { dream_at: '04:15', dream: true } } } }).success, true);
  assert.equal(Config.safeParse({ ...base, defaults: { memory: { max_bytes: 5 } } }).success, false);
  assert.equal(Config.safeParse({ ...base, routes: [{ ...route('a'), memory: { dream: true } }] }).success, false);
});

test('configNotes: one line for each profile with memory on', () => {
  const cfg = Config.parse({ profiles: { a: { cwd: '/tmp', memory: { dream: true, model: 'sonnet' } }, b: { cwd: '/tmp' } }, routes: [route('a'), route('b')] });
  const notes = configNotes(cfg).filter((n) => n.includes('memory:'));
  assert.equal(notes.length, 1, notes.join('\n'));
  assert.ok(notes[0].startsWith('profiles.a: memory:') && notes[0].includes('dream 03:30') && notes[0].includes('sonnet'), notes[0]);
});

test('warnings: agy with memory on, a missing dream_prompt, a prompt outside the profile folder', () => {
  const cwd = tmp();
  const w = (p: object) => configWarnings(Config.parse({ profiles: { x: { cwd, ...p } }, routes: [route('x')] })).filter((l) => l.startsWith('profiles.x: memory'));
  assert.ok(w({ backend: 'agy', memory: { dream: true } }).some((l) => l.includes('profiles.x: memory: agy cannot run')));
  assert.equal(w({ backend: 'agy' }).length, 0);
  assert.ok(w({ memory: { dream: true, dream_prompt: 'nope.md' } }).some((l) => l.includes('dream_prompt')));
  assert.ok(w({ memory: { dream: true, dream_prompt: '../x.md' } }).some((l) => l.includes('outside the profile folder')));
  writeFileSync(join(cwd, 'ok.md'), 'x');
  assert.equal(w({ memory: { dream: true, dream_prompt: 'ok.md' } }).length, 0);
});

test('warnings: memory/ over max_bytes, and an old angelia-dream timer file', () => {
  const cwd = tmp();
  mkdirSync(join(cwd, 'memory'));
  writeFileSync(join(cwd, 'memory', 'MEMORY.md'), 'x'.repeat(300));
  const cfg = Config.parse({ profiles: { x: { cwd, memory: { dream: true, max_bytes: 1000 } } }, routes: [route('x')] });
  assert.ok(!configWarnings(cfg).some((l) => l.includes('max_bytes')));
  const big = Config.parse({ profiles: { x: { cwd, memory: { dream: true, max_bytes: 1000 } } }, routes: [route('x')] });
  writeFileSync(join(cwd, 'memory', 'b.md'), 'x'.repeat(800));
  assert.ok(configWarnings(big).some((l) => l.includes('max_bytes')));

  const home = tmp();
  const old = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.ok(!configWarnings(cfg).some((l) => l.includes('angelia-dream')));
    mkdirSync(join(home, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(join(home, '.config', 'systemd', 'user', 'angelia-dream.timer'), '');
    assert.ok(configWarnings(cfg).some((l) => l.includes('angelia-dream')));
  } finally { process.env.HOME = old; }
});

test('warnings: agy is judged on the profile\'s own backend, as Memory does at runtime', () => {
  const cwd = tmp();
  const cfg = Config.parse({ profiles: { x: { cwd, memory: { dream: true } } }, routes: [route('x'), { platform: 'telegram', chat: 2, profile: 'x', backend: 'agy' }] });
  assert.ok(!configWarnings(cfg).some((l) => l.includes('agy cannot run')));
});

test('warnings: a dream_prompt that is a link is not a plain file', () => {
  const cwd = tmp();
  writeFileSync(join(cwd, 'real.md'), 'x');
  symlinkSync(join(cwd, 'real.md'), join(cwd, 'link.md'));
  const w = configWarnings(Config.parse({ profiles: { x: { cwd, memory: { dream: true, dream_prompt: 'link.md' } } }, routes: [route('x')] }));
  assert.ok(w.some((l) => l.includes('dream_prompt link.md is not a plain file')), w.join('\n'));
});

test('warnings: memory/ over max_bytes says the dream stops', () => {
  const cwd = tmp();
  mkdirSync(join(cwd, 'memory'));
  writeFileSync(join(cwd, 'memory', 'MEMORY.md'), 'x'.repeat(2000));
  const w = configWarnings(Config.parse({ profiles: { x: { cwd, memory: { dream: true, max_bytes: 1000 } } }, routes: [route('x')] }));
  assert.ok(w.some((l) => l.includes('the dream stops: shrink memory/ by hand or raise max_bytes')), w.join('\n'));
});
