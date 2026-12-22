import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { has, keysOf, t, useLocaleDir } from '../src/core/locale.js';

const fixtures = fileURLToPath(new URL('./fixtures/locale/', import.meta.url));
const root = new URL('../', import.meta.url);

test('fixture lookups', (ctx) => {
  useLocaleDir(fixtures);
  ctx.after(() => useLocaleDir());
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

test('en and he have the same keys; a he line holds no placeholder en lacks', () => {
  const en = keysOf('en');
  const he = keysOf('he');
  assert.deepEqual([...he.keys()].sort(), [...en.keys()].sort());
  // A language may leave a value out (he says no "the other N"), never add one en cannot fill.
  for (const [k, names] of he) assert.ok(names.every((x) => en.get(k)!.includes(x)), `placeholders of ${k}`);
});

test('every literal key used in lines.ts exists in en', () => {
  const src = readFileSync(new URL('src/core/lines.ts', root), 'utf8');
  const keys = keysOf('en');
  for (const m of src.matchAll(/\bt\([^,]+,\s*'([\w.]+)'/g)) {
    const k = m[1]!;
    const ok = k.endsWith('.') ? [...keys.keys()].some((x) => x.startsWith(k)) : keys.has(k) || keys.has(`${k}.one`);
    assert.ok(ok, `missing key ${k}`);
  }
});

test('package.json ships locales/', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.ok(pkg.files.includes('locales/'));
});
