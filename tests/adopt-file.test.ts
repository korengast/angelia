import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADOPT_TURNS, takeAdoptTurns, writeAdoptTurns } from '../src/core/cut-turns.js';

// The turns a stop leaves for the next daemon (adopt-turns.json): what it says decides where an adopted
// turn's answer goes and which keys hold it, so only a plain file of a sane size, never through a link.
describe('the turns-to-adopt file', () => {
  const inbound = { platform: 'whatsapp', chat: 'g@g.us', sender: 'boss', text: 'x', isGroup: true, mentioned: false, media: [] };
  const turn = { key: 'whatsapp:g@g.us', session: 's', since: 1, inbound, typedKey: 'a'.repeat(32) };

  test('written 0600 and read back with its key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-adopt-file-'));
    writeAdoptTurns(dir, [turn as any]);
    assert.equal(statSync(join(dir, ADOPT_TURNS)).mode & 0o777, 0o600);
    assert.equal(takeAdoptTurns(dir)[0]?.typedKey, 'a'.repeat(32));
    assert.ok(!existsSync(join(dir, ADOPT_TURNS)), 'taken once');
  });

  test('a link planted under its name is not followed, and goes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-adopt-file-'));
    const elsewhere = join(dir, 'elsewhere.json');
    writeFileSync(elsewhere, JSON.stringify({ turns: [turn], at: new Date().toISOString() }));
    symlinkSync(elsewhere, join(dir, ADOPT_TURNS));
    assert.deepEqual(takeAdoptTurns(dir), []);
    assert.ok(!existsSync(join(dir, ADOPT_TURNS)), 'the link is removed');
    assert.ok(existsSync(elsewhere), 'what it pointed at is untouched');
  });

  test('a file larger than the cap is not read, and goes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-adopt-file-'));
    const big = JSON.stringify({ turns: [{ ...turn, pad: 'x'.repeat(9 * 1024 * 1024) }], at: new Date().toISOString() });
    writeFileSync(join(dir, ADOPT_TURNS), big);
    assert.deepEqual(takeAdoptTurns(dir), []);
    assert.ok(!existsSync(join(dir, ADOPT_TURNS)));
  });

  test('a folder under its name is not read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-adopt-file-'));
    mkdirSync(join(dir, ADOPT_TURNS));
    assert.deepEqual(takeAdoptTurns(dir), []);
  });

  test('a link planted at the temporary name is not written through', () => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-adopt-file-'));
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'keep me');
    symlinkSync(victim, join(dir, `${ADOPT_TURNS}.tmp`));
    writeAdoptTurns(dir, [turn as any]);
    assert.equal(readFileSync(victim, 'utf8'), 'keep me');
    assert.equal(takeAdoptTurns(dir)[0]?.typedKey, 'a'.repeat(32));
  });

  test('a planted key that is not a key is not taken as the turn\'s', () => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-adopt-file-'));
    writeAdoptTurns(dir, [{ ...turn, typedKey: 'not a key', typedKeys: ['x', 'b'.repeat(32)] } as any]);
    const [t] = takeAdoptTurns(dir);
    assert.equal(t?.typedKey, undefined);
    assert.deepEqual(t?.typedKeys, ['b'.repeat(32)]);
  });
});
