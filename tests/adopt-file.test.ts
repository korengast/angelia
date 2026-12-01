import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADOPT_TURNS, CUT_TURNS, takeAdoptTurns, writeAdoptTurns } from '../src/core/cut-turns.js';
import { STATE_PRIVATE } from '../src/instance/instance.js';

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

  test('the chat\'s own work is read back, only well-formed entries (ADR 0018)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-adopt-file-'));
    const work = { ids: ['toolu_1', 'bad id!', 7, 'toolu_2'], teammates: [{ name: 'scout', id: 'toolu_s', team: 'session-1' }, { name: 'x y', id: 'toolu_x' }, { name: 'builder', id: 'toolu_b' }, { name: 'nameonly' }, 'scout'] };
    writeAdoptTurns(dir, [{ ...turn, work } as any]);
    assert.deepEqual(takeAdoptTurns(dir)[0]?.work, { ids: ['toolu_1', 'toolu_2'], teammates: [{ name: 'scout', id: 'toolu_s', team: 'session-1' }, { name: 'builder', id: 'toolu_b' }] }, 'a teammate goes only with its spawn id');
    writeAdoptTurns(dir, [{ ...turn, work: { ids: ['bad id!'] } } as any]);
    assert.equal(takeAdoptTurns(dir)[0]?.work, undefined, 'nothing left: none');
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

  test('a folder under its name is not read, and goes, so the next stop can write the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-adopt-file-'));
    mkdirSync(join(dir, ADOPT_TURNS));
    writeFileSync(join(dir, ADOPT_TURNS, 'x'), 'planted');
    assert.deepEqual(takeAdoptTurns(dir), []);
    assert.ok(!existsSync(join(dir, ADOPT_TURNS)), 'the folder is removed');
    mkdirSync(join(dir, ADOPT_TURNS));
    writeAdoptTurns(dir, [turn as any]);
    assert.equal(takeAdoptTurns(dir)[0]?.typedKey, 'a'.repeat(32), 'a write over a planted folder lands');
  });

  test('the size cap counts bytes, not characters', () => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-adopt-file-'));
    // 3 bytes a character: under the cap in characters, over it in bytes.
    const big = JSON.stringify({ turns: [{ ...turn, pad: '中'.repeat(3 * 1024 * 1024) }], at: new Date().toISOString() });
    writeFileSync(join(dir, ADOPT_TURNS), big);
    assert.deepEqual(takeAdoptTurns(dir), []);
  });

  test('a message typed into the turn whose key is not a key is dropped; the typed form is kept within its cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'angelia-adopt-file-'));
    const good = { key: 'c'.repeat(32), text: 't', at: 1, turn: 1 };
    writeAdoptTurns(dir, [{ ...turn, absorbed: [good, { ...good, key: '../x' }, { ...good, key: 7 }, null], typedForm: 'a message typed before the restart' } as any]);
    const [t] = takeAdoptTurns(dir);
    assert.deepEqual(t?.absorbed, [good]);
    assert.equal(t?.typedForm, 'a message typed before the restart');
    writeAdoptTurns(dir, [{ ...turn, typedForm: 'x'.repeat(70 * 1024) } as any]);
    assert.equal(takeAdoptTurns(dir)[0]?.typedForm, undefined);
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

  test('closed to every agent: the files a restart carries are in the state folder\'s private list', () => {
    for (const f of [ADOPT_TURNS, `${ADOPT_TURNS}.tmp`, CUT_TURNS]) assert.ok(STATE_PRIVATE.files.includes(f), f);
  });
});
