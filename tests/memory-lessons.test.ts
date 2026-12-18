import { test } from 'node:test';
import { marked } from './memory-mark.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import { configWarnings } from '../src/instance/config/load.js';
import type { SessionMapFile } from '../src/core/types.js';
import { Memory, type MemoryHost } from '../src/core/memory/memory.js';
import { parseBlocks, type Block } from '../src/core/memory/blocks.js';
import { archiveLessons, indexName, lessonKey, lintMemory, MAX_LESSON_CHANGES, planLessons, snapshotBefore, voteShared, type Candidates } from '../src/core/memory/lessons.js';

/** The answers in these tests leave out the closing line; a real answer ends with it (END). */
const withEnd = (x: string) => (x.includes('===') && !x.includes('=== end') ? `${x}=== end\n` : x);
const pb = (x: string, ...a: [Parameters<typeof parseBlocks>[1], Parameters<typeof parseBlocks>[2]?]) => parseBlocks(withEnd(x), ...a);
import type { Row } from '../src/instance/export.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'mem-lessons-'));
const T = new Date(2026, 11, 18, 10, 0).getTime();
const lines = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `- 2026-12-01 · rule ${i + from}\n`).join('');
const file = (name: string, text: string): Block => ({ kind: 'file', name, text });

function setup(answer: string | (() => string), memory: Record<string, unknown> = {}) {
  const cwd = tmp(), dir = tmp();
  const cfg = Config.parse({ profiles: { a: { cwd, memory: { dream: true, ...memory } } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }] });
  const sessions: SessionMapFile = { version: 1, chats: {} };
  const logs: string[] = [], prompts: string[] = [];
  const host: MemoryHost = {
    cfg: () => cfg, stateDir: dir, log: (l) => logs.push(l), profileOf: () => 'a',
    oneShot: async (_p, prompt) => { prompts.push(prompt); return marked(prompt, withEnd(typeof answer === 'string' ? answer : answer())); },
    sessions: () => sessions, now: () => T, exportRows: () => [] as Row[],
  };
  const mem = (p: string, text: string) => { const f = join(cwd, 'memory', p); mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, text); };
  const read = (p: string) => readFileSync(join(cwd, 'memory', p), 'utf8');
  mem('inbox.md', '- something new\n');
  return { cwd, logs, prompts, mem, read, m: new Memory(host) };
}

test('indexName: MEMORY.md, else an index.md kept from before, else MEMORY.md', () => {
  const d = tmp();
  assert.equal(indexName(d), 'MEMORY.md');
  writeFileSync(join(d, 'index.md'), '# i\n');
  assert.equal(indexName(d), 'index.md');
  writeFileSync(join(d, 'MEMORY.md'), '# m\n');
  assert.equal(indexName(d), 'MEMORY.md');
});

test('parseBlocks: index.md is the index when named; lessons.md cannot be deleted; active.md is capped', () => {
  assert.equal(pb('=== delete: index.md\n', 'dream', 'index.md').ok, false);
  const empty = pb('=== file: index.md\n\n', 'dream', 'index.md');
  assert.ok(empty.ok && empty.dropped.length === 1 && !empty.blocks.length);
  assert.equal(pb('=== delete: lessons.md\n', 'dream').ok, false);
  const long = pb(`=== file: active.md\n${'- x\n'.repeat(101)}`, 'dream');
  assert.ok(long.ok && long.dropped.length === 1);
  const fits = pb(`=== file: active.md\n${'- x\n'.repeat(100)}`, 'dream');
  assert.ok(fits.ok && !fits.dropped.length);
});

test('parseBlocks: a block for the other index name is left out, the rest lands (the index never switches)', () => {
  for (const [out, index, name] of [['=== file: MEMORY.md\n# M\n', 'index.md', 'MEMORY.md'], ['=== delete: MEMORY.md\n', 'index.md', 'MEMORY.md'], ['=== file: index.md\n# I\n', 'MEMORY.md', 'index.md']] as const) {
    const r = pb(`${out}=== file: a.md\nx\n`, 'dream', index);
    assert.ok(r.ok);
    assert.deepEqual(r.blocks.map((b) => b.name), ['a.md']);
    assert.equal(r.dropped[0]!.name, name);
  }
});

test('lessonKey: the date and the #shared mark do not count', () => {
  assert.equal(lessonKey('- 2026-12-01 · Ask  first #shared'), lessonKey('* 2026-12-09 · ask first'));
});

test('planLessons: up to the cap passes and lists the lines taken out; over it only lessons.md is left out', () => {
  const before = `# Lessons\n${lines(10)}`;
  const ok = planLessons([file('lessons.md', `# Lessons\n- 2026-12-18 · new\n${lines(10 - MAX_LESSON_CHANGES, MAX_LESSON_CHANGES)}`)], before, undefined);
  assert.equal(ok.refused, undefined);
  assert.equal(ok.archived.length, MAX_LESSON_CHANGES);
  const no = planLessons([file('MEMORY.md', '# M\n'), file('lessons.md', `# Lessons\n${lines(10 - MAX_LESSON_CHANGES - 1, MAX_LESSON_CHANGES + 1)}`)], before, undefined);
  assert.match(no.refused!, /at most 5/);
  assert.deepEqual(no.blocks.map((x) => x.name), ['MEMORY.md']);
});

test('planLessons: #shared lines stay without the tag and become candidates, minus what the shared file holds', () => {
  const after = '- 2026-12-01 · rule 0 #shared\n- 2026-12-18 · also new #shared\n';
  const plan = planLessons([file('lessons.md', after)], '- 2026-12-01 · rule 0\n', '- 2026-11-01 · rule 0\n');
  assert.deepEqual(plan.candidates, ['- 2026-12-18 · also new']);
  assert.equal((plan.blocks[0] as { text: string }).text, '- 2026-12-01 · rule 0\n- 2026-12-18 · also new\n');
  assert.equal(plan.archived.length, 0);
  assert.equal(planLessons([file('lessons.md', after)], '', undefined).candidates.length, 0);
});

test('voteShared: a lesson moves only when a second profile marks it', () => {
  const c: Candidates = {};
  assert.deepEqual(voteShared(c, 'a', ['- 2026-12-01 · Ask once']), []);
  assert.deepEqual(voteShared(c, 'a', ['- 2026-12-02 · ask once']), []);
  assert.deepEqual(voteShared(c, 'b', ['- 2026-12-03 · ask  once']), ['- 2026-12-01 · Ask once']);
  assert.deepEqual(c, {});
});

test('snapshotBefore: the first change of the day always keeps the old text; later that day only a delete or a shrink under half', () => {
  const d = tmp();
  const read = new Map([['a.md', 'x'.repeat(100)], ['b.md', 'y'.repeat(100)], ['c.md', 'z'.repeat(100)], ['same.md', 's']]);
  const kept = snapshotBefore(d, [{ kind: 'delete', name: 'a.md' }, file('b.md', 'y'.repeat(10)), file('c.md', 'w'.repeat(100)), file('new.md', 'n'), file('same.md', 's')], read, '2026-12-18');
  assert.deepEqual(kept, ['a.md', 'b.md', 'c.md'], 'a rewrite of similar size is kept on the first change of the day');
  assert.equal(readFileSync(join(d, 'archive', '2026-12-18-a.md'), 'utf8'), 'x'.repeat(100));
  assert.equal(readFileSync(join(d, 'archive', '2026-12-18-c.md'), 'utf8'), 'z'.repeat(100));
  const again = new Map([['c.md', 'w'.repeat(100)]]);
  assert.deepEqual(snapshotBefore(d, [file('c.md', 'v'.repeat(60))], again, '2026-12-18'), [], 'a second change that day under the shrink rule is not kept again');
  assert.deepEqual(snapshotBefore(d, [file('c.md', 'v'.repeat(10))], again, '2026-12-18'), ['c.md']);
});

test('archiveLessons appends with a header once', () => {
  const d = tmp();
  archiveLessons(d, ['- a'], '2026-12-18');
  archiveLessons(d, ['- b'], '2026-12-19');
  const t = readFileSync(join(d, 'archive', 'lessons.md'), 'utf8');
  assert.equal(t.match(/# Archived lessons/g)?.length, 1);
  assert.match(t, /- a \(archived 2026-12-18\)\n- b \(archived 2026-12-19\)\n$/);
});

test('lintMemory: a file the index does not name, and a link to a missing file', () => {
  const d = tmp();
  writeFileSync(join(d, 'index.md'), '- `people.md`: people\n- [plans](plans/x.md)\n- [gone](gone.md)\n');
  writeFileSync(join(d, 'people.md'), 'x');
  writeFileSync(join(d, 'orphan.md'), 'x');
  writeFileSync(join(d, 'inbox.md'), 'x');
  mkdirSync(join(d, 'plans'));
  writeFileSync(join(d, 'plans', 'x.md'), 'x');
  assert.deepEqual(lintMemory(d).sort(), ['index.md links gone.md, which is not there', 'orphan.md is not named in index.md']);
});

test('dream: a profile with index.md keeps it as its index; no MEMORY.md appears', async () => {
  const s = setup('=== file: index.md\n# Index\n- `people.md`\n=== file: people.md\n- Dana\n');
  s.mem('index.md', '# Index\n');
  assert.equal(await s.m.dream('a'), 'done');
  assert.equal(existsSync(join(s.cwd, 'memory', 'MEMORY.md')), false);
  assert.match(s.read('index.md'), /people\.md/);
  assert.match(s.prompts[0]!, /memory\/index\.md: the index/);
  assert.ok(!s.prompts[0]!.includes('{{index}}'));
});

test('dream: rewriting too many lessons keeps lessons.md; the rest lands', async () => {
  const s = setup(`=== file: MEMORY.md\n# M2\n- lessons.md\n=== file: lessons.md\n# Lessons\n`);
  s.mem('MEMORY.md', '# M\n- lessons.md\n');
  s.mem('lessons.md', `# Lessons\n${lines(MAX_LESSON_CHANGES + 1)}`);
  assert.equal(await s.m.dream('a'), 'done');
  assert.equal(s.read('lessons.md'), `# Lessons\n${lines(MAX_LESSON_CHANGES + 1)}`);
  assert.equal(s.read('MEMORY.md'), '# M2\n- lessons.md\n');
  assert.ok(s.logs.some((l) => l.includes('at most 5')));
});

test('dream: dropped lessons and a collapsed file are archived; lint is logged; a file changed mid-run is kept', async () => {
  const out = '=== file: MEMORY.md\n# M\n- lessons.md people.md live.md\n=== file: lessons.md\n# Lessons\n- 2026-12-01 · rule 1\n=== file: people.md\n- D\n=== file: live.md\n- dream\n';
  const s = setup(() => { s.mem('live.md', '- a live session wrote this\n'); return out; });
  s.mem('MEMORY.md', '# M\n- lessons.md people.md live.md\n');
  s.mem('lessons.md', '# Lessons\n- 2026-12-01 · rule 0\n- 2026-12-01 · rule 1\n');
  s.mem('people.md', '- Dana likes mornings and tea and long walks\n');
  s.mem('live.md', '- before\n');
  s.mem('stray.md', 'x');
  assert.equal(await s.m.dream('a'), 'done');
  assert.equal(s.read('lessons.md'), '# Lessons\n- 2026-12-01 · rule 1\n');
  assert.match(s.read('archive/lessons.md'), /rule 0 \(archived 2026-12-18\)/);
  assert.equal(s.read('archive/2026-12-18-people.md'), '- Dana likes mornings and tea and long walks\n');
  assert.equal(s.read('live.md'), '- a live session wrote this\n');
  assert.ok(s.logs.some((l) => l.includes('live.md changed during the run')));
  assert.ok(s.logs.some((l) => l.includes('lint profile=a: stray.md is not named in MEMORY.md')));
});

test('dream: shared lessons are read only input; a #shared lesson lands after two profiles mark it', async () => {
  const shared = join(tmp(), 'LESSONS.md');
  writeFileSync(shared, '# Shared\n- 2026-11-01 · old shared rule\n');
  const s = setup('=== file: MEMORY.md\n# M\n- lessons.md\n=== file: lessons.md\n- 2026-12-18 · ask once #shared\n', { shared_lessons: shared });
  s.mem('MEMORY.md', '# M\n- lessons.md\n');
  assert.equal(await s.m.dream('a'), 'done');
  assert.match(s.prompts[0]!, /--- shared lessons \(read only\)\n# Shared/);
  assert.equal(s.read('lessons.md'), '- 2026-12-18 · ask once\n');
  assert.equal(readFileSync(shared, 'utf8'), '# Shared\n- 2026-11-01 · old shared rule\n');
  assert.ok(s.logs.some((l) => l.includes('1 shared lesson candidate(s) recorded')));
});

test('check-config: lint findings and a shared_lessons folder that is not there', () => {
  const cwd = tmp();
  mkdirSync(join(cwd, 'memory'));
  writeFileSync(join(cwd, 'memory', 'index.md'), '# I\n');
  writeFileSync(join(cwd, 'memory', 'stray.md'), 'x');
  const w = configWarnings(Config.parse({ profiles: { x: { cwd, memory: { dream: true, shared_lessons: '/nonexistent-dir-xyz/L.md' } } }, routes: [{ platform: 'telegram', chat: 1, profile: 'x' }] }));
  assert.ok(w.some((l) => l.includes('stray.md is not named in index.md')), w.join('\n'));
  assert.ok(w.some((l) => l.includes('shared_lessons')), w.join('\n'));
});
