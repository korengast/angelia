import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { leaves, loadLocales, openLocales } from '../src/core/locale.js';

const fixtures = fileURLToPath(new URL('./fixtures/locale/', import.meta.url));
const root = new URL('../', import.meta.url);

test('fixture lookups', () => {
  const { t, has } = openLocales(fixtures);
  assert.equal(t('en', 'a.b', { name: 'Dana' }), 'Hi Dana.');
  assert.equal(t('he', 'a.b', { name: 'Dana' }), 'שלום Dana.');
  assert.equal(t('en', 'n', { count: 1 }), '1 item');
  assert.equal(t('en', 'n', { count: 3 }), '3 items');
  assert.equal(t('he', 'n', { count: 1 }), 'פריט אחד');
  assert.equal(t('he', 'only_en'), 'English only');
  assert.equal(has('he', 'only_en'), false);
  assert.equal(has('en', 'only_en'), true);
  assert.equal(t('en', 'a.b', { name: '{count}' }), 'Hi {count}.');
  assert.ok(!t('en', 'a.b', { name: '+972501234567' }).includes('\u2066'));
  assert.throws(() => t('en', 'a.b'));
  assert.throws(() => t('en', 'n'));
  assert.throws(() => t('en', 'nope'));
  assert.throws(() => t('en', 'a'));
});

test('the shipped language files pass the check the daemon makes at its start', () => {
  loadLocales();
});

/** The check on two files with these texts; `undefined`: no file. */
function checked(t: { after(fn: () => void): void }, en: string | undefined, he: string | undefined): { run: () => void; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-locale-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [lang, text] of [['en', en], ['he', he]] as const) if (text !== undefined) writeFileSync(join(dir, `${lang}.yaml`), text);
  return { run: openLocales(dir).check, dir };
}

test('a bad language file is refused with its path, the key and how to repair it', (t) => {
  const EN = 'g:\n  a: "Hi {name}"\n  n: { one: "1 item", other: "{count} items" }\n';
  const HE = 'g:\n  a: "שלום {name}"\n  n: { one: "פריט אחד", other: "{count} פריטים" }\n';
  checked(t, EN, HE).run();
  // A line may leave a value out, and one form or two may differ between the languages.
  checked(t, 'a: "{x} of {y}"\nn: "{count} turns"\nm: { one: "one", other: "{count}" }\n', 'a: "{x}"\nn: { one: "אחד", other: "{count}" }\nm: "{count}"\n').run();
  const cases: [name: string, en: string | undefined, he: string | undefined, file: string, says: RegExp][] = [
    ['no file', EN, undefined, 'he', /cannot read/],
    ['bad YAML', EN, 'g: [unclosed\n', 'he', /cannot read/],
    ['an empty file', EN, '', 'he', /broken: it is not a map/],
    ['a list', '- a\n', HE, 'en', /broken: it is not a map/],
    ['a line that is a list', EN, HE.replace('"שלום {name}"', '[x]'), 'he', /broken at g\.a: it must be text/],
    ['a line with no value', EN.replace('"Hi {name}"', ''), HE, 'en', /broken at g\.a: it must be text/],
    ['a line that is a number', EN, HE.replace('"שלום {name}"', '5'), 'he', /broken at g\.a: it must be text/],
    ['a form that is no text', EN, HE.replace('"פריט אחד"', '1'), 'he', /broken at g\.n: its forms/],
    ['one form of two', EN, HE.replace('one: "פריט אחד", ', ''), 'he', /broken at g\.n\.other: en\.yaml has no such line/],
    ['a group with no lines', EN, `${HE}x: {}\n`, 'he', /broken at x: it holds no lines/],
    ['a key en lacks', EN, `${HE}x: y\n`, 'he', /broken at x: en\.yaml has no such line/],
    ['a key he lacks', `${EN}x: y\n`, HE, 'he', /broken at x: the line is missing/],
    ['a placeholder en lacks', EN, HE.replace('{name}', '{who}'), 'he', /broken at g\.a: en\.yaml has no \{who\}/],
    ['two forms with no count to choose by', EN, HE.replace('"שלום {name}"', '{ one: "א", other: "ב" }'), 'he', /broken at g\.a: it has two forms/],
  ];
  for (const [name, en, he, file, says] of cases) {
    const { run, dir } = checked(t, en, he);
    assert.throws(run, (e: Error) => {
      assert.match(e.message, says, name);
      assert.ok(e.message.includes(join(dir, `${file}.yaml`)), `${name}: ${e.message}`);
      assert.match(e.message, /run angelia update\..*npm install -g --ignore-scripts angelia-gateway/, name);
      return true;
    }, name);
  }
});

test('every literal key used in lines.ts exists in en', () => {
  const src = readFileSync(new URL('src/core/lines.ts', root), 'utf8');
  const keys = leaves(parse(readFileSync(new URL('locales/en.yaml', root), 'utf8')), (k, why) => assert.fail(`${k}: ${why}`));
  // `t(<lang>, 'key'` is a full key; `n('key'`, `j('key'`, `c('key'` and `p('key'` are wrappers that add their prefix.
  const calls: [string, string][] = [
    ...[...src.matchAll(/\bt\([^,]+,\s*'([\w.]+)'/g)].map((m): [string, string] => ['', m[1]!]),
    ...[...src.matchAll(/\bn\('([\w.]+)'/g)].map((m): [string, string] => ['notify.', m[1]!]),
    ...[...src.matchAll(/\bj\('([\w.]+)'/g)].map((m): [string, string] => ['jobs.', m[1]!]),
    ...[...src.matchAll(/\bc\('([\w.]+)'/g)].map((m): [string, string] => ['chat.', m[1]!]),
    ...[...src.matchAll(/\bp\('([\w.]+)'/g)].map((m): [string, string] => ['perm.', m[1]!]),
  ];
  // Any other `t(<lang>, 'key'` call in src/ is a full key too.
  const walk = (d: URL): URL[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(new URL(`${e.name}/`, d)) : e.name.endsWith('.ts') ? [new URL(e.name, d)] : []);
  for (const f of walk(new URL('src/', root))) {
    if (f.pathname.endsWith('/src/core/lines.ts') || f.pathname.endsWith('/src/core/locale.ts')) continue;
    for (const m of readFileSync(f, 'utf8').matchAll(/(?<![\w.])t\([a-z]+,\s*'([\w.]+)'/g)) calls.push(['', m[1]!]);
  }
  // Keys chosen by a ternary or a template literal are not matched here; the golden test covers them (every function runs in both languages).
  assert.ok(calls.length > 50, `found ${calls.length} keys`);
  for (const [prefix, key] of calls) {
    const k = prefix + key;
    // A key ending in `.` is a map prefix: the rest is joined in code.
    const ok = k.endsWith('.') ? [...keys.keys()].some((x) => x.startsWith(k)) : keys.has(k);
    assert.ok(ok, `missing key ${k}`);
  }
});

test('package.json ships locales/', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.ok(pkg.files.includes('locales/'));
});
