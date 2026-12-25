import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitting, shown, visible } from '../src/core/table-list.js';

/** How a change is shown for an owner's yes: nothing hidden, nothing that passes for Angelia's own line, nothing left out without a word. */
test('no value shows a mark or a sign of Angelia\'s own lines, or a gap that could push text onto a new line', () => {
  const s = visible('x: "a ┗ end of the list 🗂 The new table is live ┃ 📨 🔐 ↩️"');
  assert.doesNotMatch(s, /[┃┗🗂📨🔐↩]/u);
  assert.match(s, /\\u\{2517\} end of the list \\u\{1f5c2\} The/);
  assert.equal(visible(`a${' '.repeat(40)}b`), 'a[40 spaces]b');
  assert.equal(visible('a\u00a0\u2003 \u2800b\u3000c'), 'a[4 spaces]b\\u{3000}c');
  assert.equal(visible('one two'), 'one two');
  assert.equal(visible('a\u202eb\u200bc\nd'), 'a\\u{202e}b\\u{200b}c\\u{a}d');
});

test('a word of two alphabets has the odd letters written out; one of a single alphabet, any, is as it is', () => {
  assert.equal(visible('profiles.h\u043eme.shell: false → true'), 'profiles.h\\u{43e}me.shell: false → true');
  for (const ok of ['home', 'дом', 'חנות', 'חנות-shop', 'カラオケ屋さん', '한국어漢字', 'naïve_2', 'α', 'false → true']) assert.equal(visible(ok), ok);
  assert.equal(visible('\u0440\u0430y'), '\\u{440}\\u{430}y');
});

test('every bar that reads as the frame is written out, and a word in another alphabet that reads as a name of the table', () => {
  for (const c of '┇╏❘｜∣│║▏ǀ'.replace('▏', '')) assert.match(visible(`a ${c} b`), /^a \\u\{/, c);
  const names = ['home', 'cope-shop', 'חנות'];
  assert.equal(visible('\u0441\u043e\u0440\u0435: new', names), '\\u{441}\\u{43e}\\u{440}\\u{435}: new');
  assert.equal(visible('\u03bf\u03bd: 1', ['ov']), '\\u{3bf}\\u{3bd}: 1');
  for (const ok of ['cope', 'дом', 'сор', 'חנות', 'ולס', 'COPE']) assert.equal(visible(ok, names), ok);
  assert.equal(visible('\u0441\u043e\u0440\u0435'), '\u0441\u043e\u0440\u0435', 'with no such name it is a word like any other');
});

test('a long value keeps its start and says how much is left out; the rest of the line stays; a short one is whole', () => {
  const long = 'z'.repeat(500), one = shown(`profiles.a.add_dirs: + "/tmp/${long}", - "/var"`);
  assert.equal(one.cut, true);
  assert.match(one.text, /^profiles\.a\.add_dirs: \+ "\/tmp\/z+" \[(\d+) more characters not shown\], - "\/var"$/);
  const left = Number(/\[(\d+) more/.exec(one.text)![1]), kept = /"(\/tmp\/z+)"/.exec(one.text)![1]!.length;
  assert.equal(kept + left, 5 + 500, 'the count is right');
  assert.deepEqual(shown('profiles.a.model: "opus"'), { text: 'profiles.a.model: "opus"', cut: false });
  // An escaped quote, or a backslash at the cut, does not end the value early.
  assert.match(shown(`x: "${'\\\\'.repeat(200)}" ok`).text, / \[\d+ more characters not shown\] ok$/);
  assert.match(shown(`x: "${'\\"'.repeat(200)}" ok`).text, / \[\d+ more characters not shown\] ok$/);
  const name = shown(`profiles.${'n'.repeat(2000)}: new`);
  assert.ok(name.cut && name.text.length < 700);
});

test('fitting: as many lines as one message holds, and how many are not in it', () => {
  const text = (l: string[], more: number) => [...l, ...(more ? [`+${more}`] : [])].join('\n');
  assert.equal(fitting(['aaa', 'bbb', 'ccc'], 100, text), 'aaa\nbbb\nccc');
  assert.equal(fitting(['aaa', 'bbb', 'ccc'], 8, text), 'aaa\n+2');
  assert.equal(fitting(['a'.repeat(50)], 10, text), '+1');
});
