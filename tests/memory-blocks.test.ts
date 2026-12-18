import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBlocks, writeBlocks } from '../src/core/memory/blocks.js';

const ok = '=== file: MEMORY.md\n# Memory\n- a fact\n=== file: people.md\n# People\n=== delete: old.md\n';
test('parseBlocks: good dream output', () => {
  const r = parseBlocks(ok, 'dream');
  assert.ok(r.ok);
  assert.deepEqual(r.blocks.map((b) => [b.kind, b.name]), [['file', 'MEMORY.md'], ['file', 'people.md'], ['delete', 'old.md']]);
  assert.equal((r.blocks[0] as { text: string }).text, '# Memory\n- a fact\n');
});
test('parseBlocks: text before the first block is rejected', () => assert.equal(parseBlocks('Sure!\n' + ok, 'dream').ok, false));
test('parseBlocks: leading blank lines are permitted', () => assert.ok(parseBlocks('\n\n' + ok, 'dream').ok));
test('parseBlocks: bad names are rejected', () => {
  for (const n of ['../x.md', 'a/b.md', 'inbox.md', 'x.txt', 'שם.md', '.md']) assert.equal(parseBlocks(`=== file: ${n}\nx\n`, 'dream').ok, false, n);
});
test('parseBlocks: a file over 64 KB is rejected', () => assert.equal(parseBlocks(`=== file: a.md\n${'x'.repeat(65_537)}\n`, 'dream').ok, false));
test('parseBlocks: MEMORY.md over 150 lines is rejected', () => assert.equal(parseBlocks(`=== file: MEMORY.md\n${'- l\n'.repeat(151)}`, 'dream').ok, false));
test('parseBlocks: dream output with an empty MEMORY.md is rejected', () => assert.equal(parseBlocks('=== file: MEMORY.md\n\n', 'dream').ok, false));
test('parseBlocks: a secret-looking line is rejected, and the why does not echo it', () => {
  const r = parseBlocks('=== file: a.md\ntoken ghp_0123456789abcdefghijABCDEFGHIJ012345\n', 'dream');
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.why.includes('GitHub token') && !r.why.includes('ghp_'));
});
test('parseBlocks: a secret on a very long line is still found', () =>
  assert.equal(parseBlocks(`=== file: a.md\n${'y'.repeat(5000)} ghp_0123456789abcdefghijABCDEFGHIJ012345\n`, 'dream').ok, false));
test('parseBlocks: text with no block is rejected', () => assert.equal(parseBlocks('nothing new', 'dream').ok, false));
test('parseBlocks: a duplicate name is rejected', () => assert.equal(parseBlocks('=== file: a.md\nx\n=== delete: a.md\n', 'dream').ok, false));
test('parseBlocks note mode: exactly one block named note.md', () => {
  assert.ok(parseBlocks('=== file: note.md\n- fact\n', 'note').ok);
  assert.equal(parseBlocks('=== file: MEMORY.md\nx\n', 'note').ok, false);
  assert.equal(parseBlocks('=== file: note.md\nx\n=== file: note.md\ny\n', 'note').ok, false);
  assert.equal(parseBlocks('=== delete: note.md\n', 'note').ok, false);
});
test('writeBlocks: writes, deletes, and leaves no temp file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memblocks-'));
  writeFileSync(join(dir, 'old.md'), 'old');
  const r = parseBlocks(ok, 'dream');
  assert.ok(r.ok);
  writeBlocks(dir, r.blocks);
  assert.deepEqual(readdirSync(dir).sort(), ['MEMORY.md', 'people.md']);
  assert.equal(readFileSync(join(dir, 'people.md'), 'utf8'), '# People\n');
  writeBlocks(dir, [{ kind: 'delete', name: 'old.md' }]);
  assert.deepEqual(readdirSync(dir).sort(), ['MEMORY.md', 'people.md']);
});
test('parseBlocks: deleting MEMORY.md is rejected', () => {
  assert.equal(parseBlocks('=== delete: MEMORY.md\n', 'dream').ok, false);
  assert.equal(parseBlocks('=== delete: MEMORY.md\n', 'note').ok, false);
});
test('parseBlocks: a delete block with text is rejected', () => assert.equal(parseBlocks('=== delete: a.md\nhello\n', 'dream').ok, false));
test('parseBlocks: a card number is rejected', () => {
  const r = parseBlocks('=== file: a.md\ncard 4111 1111 1111 1111\n', 'dream');
  assert.ok(!r.ok && r.why.includes('card number') && !r.why.includes('4111'));
});
test('parseBlocks: exact limits are accepted', () => {
  assert.ok(parseBlocks(`=== file: a.md\n${'x'.repeat(65_535)}\n`, 'dream').ok);
  assert.ok(parseBlocks(`=== file: MEMORY.md\n${'- l\n'.repeat(150)}`, 'dream').ok);
});
test('parseBlocks: CRLF output parses', () => {
  const r = parseBlocks('=== file: a.md\r\nhi\r\n=== delete: b.md\r\n', 'dream');
  assert.ok(r.ok);
  assert.equal((r.blocks[0] as { text: string }).text, 'hi\n');
});
test('writeBlocks: a failed write leaves no temp file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memblocks-'));
  mkdirSync(join(dir, 'a.md'));
  assert.throws(() => writeBlocks(dir, [{ kind: 'file', name: 'a.md', text: 'x' }]));
  assert.deepEqual(readdirSync(dir), ['a.md']);
});
test('writeBlocks: a bad name throws and writes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memblocks-'));
  for (const n of ['../x.md', 'inbox.md', 'x.txt']) assert.throws(() => writeBlocks(dir, [{ kind: 'file', name: n, text: 'x' }]), n);
  assert.deepEqual(readdirSync(dir), []);
});
test('writeBlocks: no delete happens before every write succeeded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memblocks-'));
  writeFileSync(join(dir, 'old.md'), 'old');
  mkdirSync(join(dir, 'bad.md')); // a folder: the write of bad.md fails
  assert.throws(() => writeBlocks(dir, [{ kind: 'delete', name: 'old.md' }, { kind: 'file', name: 'bad.md', text: 'x' }]));
  assert.equal(readFileSync(join(dir, 'old.md'), 'utf8'), 'old');
});
test('writeBlocks: a link planted at the temporary name is not followed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memblocks-')), out = join(mkdtempSync(join(tmpdir(), 'memout-')), 'target');
  writeFileSync(out, 'keep');
  symlinkSync(out, join(dir, 'a.md.tmp'));
  writeBlocks(dir, [{ kind: 'file', name: 'a.md', text: 'new\n' }]);
  assert.equal(readFileSync(out, 'utf8'), 'keep');
  assert.equal(readFileSync(join(dir, 'a.md'), 'utf8'), 'new\n');
});
