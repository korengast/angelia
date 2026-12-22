import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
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
    const ok = k.endsWith('.') ? [...keys.keys()].some((x) => x.startsWith(k)) : keys.has(k) || keys.has(`${k}.one`);
    assert.ok(ok, `missing key ${k}`);
  }
});

test('package.json ships locales/', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.ok(pkg.files.includes('locales/'));
});

test('a missing language file does not stop an import; loadLocales names the file', async (t) => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { loadLocales } = await import('../src/core/locale.js');
  const dir = mkdtempSync(join(tmpdir(), 'angelia-locale-'));
  writeFileSync(join(dir, 'en.yaml'), 'a: b\n');
  useLocaleDir(dir);
  t.after(() => useLocaleDir());
  // Nothing is read at import time (the CLI's --help and update must work without the files).
  await import('../src/core/lines.js');
  await import('../src/core/deliver/text.js');
  assert.throws(() => loadLocales(), (e: Error) => e.message.includes(join(dir, 'he.yaml')) && /Reinstall or update Angelia/.test(e.message));
  writeFileSync(join(dir, 'he.yaml'), 'a: [unclosed\n');
  assert.throws(() => loadLocales(), (e: Error) => e.message.includes('he.yaml') && /Reinstall or update Angelia/.test(e.message));
});
