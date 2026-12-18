import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The answers in these tests leave out the closing line; a real answer ends with it (END). */
const withEnd = (x: string) => (x.includes('===') && !x.includes('=== end') ? `${x}=== end\n` : x);
const pb = (x: string, ...a: [Parameters<typeof parseBlocks>[1], Parameters<typeof parseBlocks>[2]?]) => parseBlocks(withEnd(x), ...a);
import { parseBlocks, writeBlocks } from '../src/core/memory/blocks.js';

const ok = '=== file: MEMORY.md\n# Memory\n- a fact\n=== file: people.md\n# People\n=== delete: old.md\n';
test('parseBlocks: good dream output', () => {
  const r = pb(ok, 'dream');
  assert.ok(r.ok);
  assert.deepEqual(r.blocks.map((b) => [b.kind, b.name]), [['file', 'MEMORY.md'], ['file', 'people.md'], ['delete', 'old.md']]);
  assert.equal((r.blocks[0] as { text: string }).text, '# Memory\n- a fact\n');
});
test('parseBlocks: text before the first block is rejected', () => assert.equal(pb('Sure!\n' + ok, 'dream').ok, false));
test('parseBlocks: leading blank lines are permitted', () => assert.ok(pb('\n\n' + ok, 'dream').ok));
test('parseBlocks: bad names are rejected', () => {
  for (const n of ['../x.md', 'a/b.md', 'inbox.md', 'x.txt', 'שם.md', '.md']) assert.equal(pb(`=== file: ${n}\nx\n`, 'dream').ok, false, n);
});
/** The why of each block a text check left out; the answer itself still parses (partial apply). */
const droppedWhy = (x: string, mode: 'note' | 'dream' = 'dream') => { const r = pb(x, mode); assert.ok(r.ok, !r.ok ? r.why : ''); return r.dropped.map((d) => d.why); };
test('parseBlocks: a file over 64 KB is left out', () => assert.deepEqual(droppedWhy(`=== file: a.md\n${'x'.repeat(65_537)}\n`), ['a.md is over 64 KB']));
test('parseBlocks: MEMORY.md over 150 lines is left out', () => assert.equal(droppedWhy(`=== file: MEMORY.md\n${'- l\n'.repeat(151)}`).length, 1));
test('parseBlocks: dream output with an empty MEMORY.md is left out', () => assert.deepEqual(droppedWhy('=== file: MEMORY.md\n\n'), ['MEMORY.md is empty']));
test('parseBlocks: a secret-looking line leaves out only its block, and the why does not echo it', () => {
  const r = pb('=== file: a.md\ntoken ghp_0123456789abcdefghijABCDEFGHIJ012345\n=== file: b.md\n- fine\n', 'dream');
  assert.ok(r.ok);
  assert.deepEqual(r.blocks.map((b) => b.name), ['b.md']);
  assert.ok(r.dropped[0]!.why.includes('GitHub token') && !r.dropped[0]!.why.includes('ghp_'));
});
test('parseBlocks: a secret on a very long line is still found', () =>
  assert.equal(droppedWhy(`=== file: a.md\n${'y'.repeat(5000)} ghp_0123456789abcdefghijABCDEFGHIJ012345\n`).length, 1));
test('parseBlocks: a note with a secret fails as a whole', () => assert.equal(pb('=== file: note.md\nghp_0123456789abcdefghijABCDEFGHIJ012345\n', 'note').ok, false));
test('parseBlocks: an @ path gets the zero-width space in code, in a code span too; an email, a bare @name stay as they are', () => {
  for (const t of ['remember: @.env', '@~/x.md', 'see @docs/a.md', '@../up.md', '@/etc/passwd', '- @secrets.md', '`@.env` is an import', '(@.env)']) {
    const r = pb(`=== file: a.md\n${t}\n`, 'dream');
    assert.ok(r.ok && r.dropped.length === 0 && r.blocks.length === 1, t);
    const text = (r.blocks[0] as { text: string }).text;
    assert.equal(text, `${t.replace('@', '@\u200b')}\n`, t);
  }
  for (const t of ['mail dana@example.com', 'ask @ada', 'x @ y', 'see @\u200b.env']) assert.deepEqual(droppedWhy(`=== file: a.md\n${t}\n`), [], t);
});
test('parseBlocks: an answer with no end line, or text after it, is refused', () => {
  assert.equal(parseBlocks('=== file: a.md\n- cut', 'dream').ok, false);
  assert.equal(parseBlocks('=== file: a.md\n- x\n=== end\nHope this helps!\n', 'dream').ok, false);
  const r = parseBlocks('=== file: a.md\n- x\n=== end\n\n', 'dream');
  assert.ok(r.ok && (r.blocks[0] as { text: string }).text === '- x\n');
});
test('parseBlocks: text with no block is rejected', () => assert.equal(pb('nothing new', 'dream').ok, false));
test('parseBlocks: a duplicate name is rejected', () => assert.equal(pb('=== file: a.md\nx\n=== delete: a.md\n', 'dream').ok, false));
test('parseBlocks note mode: exactly one block named note.md', () => {
  assert.ok(pb('=== file: note.md\n- fact\n', 'note').ok);
  assert.equal(pb('=== file: MEMORY.md\nx\n', 'note').ok, false);
  assert.equal(pb('=== file: note.md\nx\n=== file: note.md\ny\n', 'note').ok, false);
  assert.equal(pb('=== delete: note.md\n', 'note').ok, false);
});
test('writeBlocks: writes, deletes, and leaves no temp file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memblocks-'));
  writeFileSync(join(dir, 'old.md'), 'old');
  const r = pb(ok, 'dream');
  assert.ok(r.ok);
  writeBlocks(dir, r.blocks);
  assert.deepEqual(readdirSync(dir).sort(), ['MEMORY.md', 'people.md']);
  assert.equal(readFileSync(join(dir, 'people.md'), 'utf8'), '# People\n');
  writeBlocks(dir, [{ kind: 'delete', name: 'old.md' }]);
  assert.deepEqual(readdirSync(dir).sort(), ['MEMORY.md', 'people.md']);
});
test('parseBlocks: deleting MEMORY.md is rejected', () => {
  assert.equal(pb('=== delete: MEMORY.md\n', 'dream').ok, false);
  assert.equal(pb('=== delete: MEMORY.md\n', 'note').ok, false);
});
test('parseBlocks: a delete block with text is rejected', () => assert.equal(pb('=== delete: a.md\nhello\n', 'dream').ok, false));
test('parseBlocks: a card number is left out', () => {
  const [why] = droppedWhy('=== file: a.md\ncard 4111 1111 1111 1111\n');
  assert.ok(why!.includes('card number') && !why!.includes('4111'));
});
test('parseBlocks: exact limits are accepted', () => {
  assert.ok(pb(`=== file: a.md\n${'x'.repeat(65_535)}\n`, 'dream').ok);
  assert.ok(pb(`=== file: MEMORY.md\n${'- l\n'.repeat(150)}`, 'dream').ok);
});
test('parseBlocks: CRLF output parses', () => {
  const r = pb('=== file: a.md\r\nhi\r\n=== delete: b.md\r\n', 'dream');
  assert.ok(r.ok);
  assert.equal((r.blocks[0] as { text: string }).text, 'hi\n');
});
test('writeBlocks: a failed write leaves no temp file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memblocks-'));
  mkdirSync(join(dir, 'a.md'));
  const r = writeBlocks(dir, [{ kind: 'file', name: 'a.md', text: 'x' }]);
  assert.equal(r.failed.length, 1);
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
  const r = writeBlocks(dir, [{ kind: 'delete', name: 'old.md' }, { kind: 'file', name: 'bad.md', text: 'x' }, { kind: 'file', name: 'good.md', text: 'g' }]);
  assert.deepEqual(r.failed.map((f) => f.block.name), ['bad.md']);
  // The deletes run after the writes; a failed write is left out, the other blocks still land (L4).
  assert.equal(readFileSync(join(dir, 'good.md'), 'utf8'), 'g');
});
test('writeBlocks: a link planted at the temporary name is not followed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memblocks-')), out = join(mkdtempSync(join(tmpdir(), 'memout-')), 'target');
  writeFileSync(out, 'keep');
  symlinkSync(out, join(dir, 'a.md.tmp'));
  writeBlocks(dir, [{ kind: 'file', name: 'a.md', text: 'new\n' }]);
  assert.equal(readFileSync(out, 'utf8'), 'keep');
  assert.equal(readFileSync(join(dir, 'a.md'), 'utf8'), 'new\n');
});
