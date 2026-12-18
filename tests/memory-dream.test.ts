import { test } from 'node:test';
import { marked } from './memory-mark.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import { AskError } from '../src/brain/ask.js';
import type { SessionMapFile } from '../src/core/types.js';
import { MemoryQueue } from '../src/core/memory/queue.js';
import { DREAM_PROMPT, Memory, NOTE_PROMPT, type MemoryHost } from '../src/core/memory/memory.js';

/** The answers in these tests leave out the closing line; a real answer ends with it (END). */
const withEnd = (x: string) => (x.includes('===') && !x.includes('=== end') ? `${x}=== end\n` : x);
import type { Row } from '../src/instance/export.js';

const HOUR = 3600_000;
const tmp = () => mkdtempSync(join(tmpdir(), 'mem-dream-'));
// Local time: dream_at and the once-a-day state use the server's own clock.
const T = new Date(2026, 11, 18, 10, 0).getTime();
const GOOD = '=== file: MEMORY.md\n# Memory\n- Dana likes mornings\n';

type Answer = string | ((prompt: string) => Promise<string>);
type Used = { id: string; at: number };
const used = (id: string, at: number) => ({ id, created_at: '', last_used_at: new Date(at).toISOString(), turns: 1, started: true, label: '' });
function setup(o: { answer?: Answer; rows?: Partial<Row>[]; memory?: Record<string, unknown>; dir?: string; cwd?: string; sessions?: Used[] } = {}) {
  const dir = o.dir ?? tmp(), cwd = o.cwd ?? tmp();
  const cfg = Config.parse({
    profiles: { a: { cwd, memory: { dream: true, session_notes: true, ...o.memory } } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'a' }],
  });
  // The chat's sessions: by default one used an hour before T, so the dream reads its rows.
  const file: SessionMapFile = { version: 1, chats: { 'telegram:1': { active: null, history: (o.sessions ?? [{ id: 's1', at: T - HOUR }]).map((x) => used(x.id, x.at)) } } };
  const logs: string[] = [];
  const prompts: string[] = [];
  const exported: string[] = [];
  let now = T;
  const host: MemoryHost = {
    cfg: () => cfg,
    stateDir: dir,
    log: (l) => logs.push(l),
    profileOf: () => 'a',
    oneShot: async (_p, prompt) => {
      prompts.push(prompt);
      const a = o.answer ?? GOOD;
      return marked(prompt, withEnd(typeof a === 'string' ? a : await a(prompt)));
    },
    sessions: () => file,
    now: () => now,
    exportRows: (_k, id) => { exported.push(id); return (o.rows ?? []) as Row[]; },
  };
  const mem = (p: string, text: string) => { const f = join(cwd, 'memory', p); mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, text); };
  return { dir, cwd, logs, prompts, exported, host, mem, m: new Memory(host), setNow: (n: number) => { now = n; } };
}
const chat = (text: string, ts = new Date(T - HOUR).toISOString()): Partial<Row> => ({ ts, role: 'user', text });
const read = (cwd: string, p: string) => readFileSync(join(cwd, 'memory', p), 'utf8');

test('dream: nothing new when the inbox, the notes, and the chats are empty', async () => {
  const s = setup({ rows: [chat('old', new Date(T - 25 * HOUR).toISOString()), chat('  ')] });
  s.mem('inbox.md', '\n');
  assert.equal(await s.m.dream('a'), 'nothing new');
  assert.equal(s.prompts.length, 0);
});

test('dream: too large when the topic files are over max_bytes; oneShot is not called', async () => {
  const s = setup({ memory: { max_bytes: 1000 } });
  s.mem('inbox.md', '- new\n');
  s.mem('big.md', 'x'.repeat(2000));
  assert.equal(await s.m.dream('a'), 'too large');
  assert.equal(s.prompts.length, 0);
  assert.ok(s.logs.some((l) => l.includes('2000')));
});

test('dream: on success, empties inbox.md and deletes only the notes it read', async () => {
  const s = setup({
    answer: async () => { s.mem('sessions/c.md', '- c\n'); return GOOD + '=== file: people.md\n- Dana\n'; },
  });
  s.mem('inbox.md', '- remember Dana\n');
  s.mem('sessions/a.md', '- a\n');
  s.mem('sessions/b.md', '- b\n');
  s.mem('old.md', '- old topic\n');
  assert.equal(await s.m.dream('a'), 'done');
  assert.equal(read(s.cwd, 'MEMORY.md'), '# Memory\n- Dana likes mornings\n');
  assert.equal(read(s.cwd, 'people.md'), '- Dana\n');
  assert.equal(read(s.cwd, 'inbox.md'), '');
  assert.equal(existsSync(join(s.cwd, 'memory', 'sessions', 'a.md')), false);
  assert.equal(existsSync(join(s.cwd, 'memory', 'sessions', 'b.md')), false);
  assert.equal(read(s.cwd, 'sessions/c.md'), '- c\n');
  const p = s.prompts[0]!;
  assert.ok(p.indexOf('--- old.md') < p.indexOf('--- inbox.md'));
  assert.ok(p.indexOf('--- inbox.md') < p.indexOf('--- sessions/a.md'));
  assert.match(p, /- remember Dana/);
});

test('dream: a bad answer writes nothing and keeps the inbox and the notes', async () => {
  for (const answer of ['no blocks', '=== file: ../x.md\nhi\n', async () => { throw new Error('usage limit'); }]) {
    const s = setup({ answer });
    s.mem('inbox.md', '- remember Dana\n');
    s.mem('sessions/a.md', '- a\n');
    assert.equal(await s.m.dream('a'), 'failed');
    assert.equal(existsSync(join(s.cwd, 'memory', 'MEMORY.md')), false);
    assert.equal(read(s.cwd, 'inbox.md'), '- remember Dana\n');
    assert.equal(read(s.cwd, 'sessions/a.md'), '- a\n');
    assert.equal(s.logs.filter((l) => l.includes('dream failed')).length, 1);
  }
});

test('dream: writes the open note jobs of the profile first, also those with tries >= 3', async () => {
  const s = setup({
    rows: [chat('I like mornings')],
    answer: async (prompt) => (prompt.includes('nightly dream') ? GOOD : '=== file: note.md\n- from the note job\n'),
  });
  const q = new MemoryQueue(s.dir, () => {});
  q.add({ profile: 'a', key: 'telegram:1', session: '12345678-aaaa', ended_at: '2026-12-18T08:00:00Z' });
  for (let n = 0; n < 3; n++) q.failed({ session: '12345678-aaaa', ended_at: '2026-12-18T08:00:00Z' }, T);
  s.m = new Memory(s.host);
  assert.equal(await s.m.dream('a'), 'done');
  assert.equal(s.prompts.length, 2);
  assert.match(s.prompts[1]!, /--- sessions\/2026-12-18-12345678\.md\n- from the note job/);
  assert.equal(new MemoryQueue(s.dir, () => {}).ofProfile('a').length, 0);
});

test('first dream creates memory/ and MEMORY.md', async () => {
  const s = setup({ rows: [chat('I like mornings')] });
  assert.equal(existsSync(join(s.cwd, 'memory')), false);
  assert.equal(await s.m.dream('a'), 'done');
  assert.equal(read(s.cwd, 'MEMORY.md'), '# Memory\n- Dana likes mornings\n');
  assert.match(s.prompts[0]!, /telegram:1 member .*:\n> I like mornings/);
});

test('a second dream of a profile while one runs is refused', async () => {
  let release!: () => void;
  const s = setup({ rows: [chat('hi')], answer: () => new Promise((r) => { release = () => r(GOOD); }) });
  const first = s.m.dream('a');
  await new Promise((r) => setImmediate(r));
  assert.equal(await s.m.dream('a'), 'running');
  release();
  assert.equal(await first, 'done');
});

test('dueDreams: before dream_at no, after yes; dream runs once per local day across a restart', async () => {
  const s = setup({ rows: [chat('hi', new Date(2026, 11, 18, 2, 0).toISOString())] });
  const early = new Date(2026, 11, 18, 3, 29).getTime(), late = new Date(2026, 11, 18, 3, 31).getTime();
  assert.deepEqual(s.m.dueDreams(early), []);
  assert.deepEqual(s.m.dueDreams(late), ['a']);
  s.setNow(late);
  await s.m.tick(late);
  assert.equal(s.prompts.length, 1);
  const again = setup({ dir: s.dir, cwd: s.cwd, rows: [chat('hi', new Date(2026, 11, 18, 2, 0).toISOString())] });
  again.setNow(late + HOUR);
  assert.deepEqual(again.m.dueDreams(late + HOUR), []);
  await again.m.tick(late + HOUR);
  assert.equal(again.prompts.length, 0);
  // The next local day it is due again.
  assert.deepEqual(again.m.dueDreams(new Date(2026, 11, 19, 3, 31).getTime()), ['a']);
});

test('dueDreams: a failed run tries again after one hour, not before', async () => {
  const s = setup({ rows: [chat('hi')], answer: 'bad' });
  const t = new Date(2026, 11, 18, 4, 0).getTime();
  s.setNow(t);
  await s.m.tick(t);
  assert.equal(s.prompts.length, 1);
  assert.deepEqual(s.m.dueDreams(t + 30 * 60_000), []);
  assert.deepEqual(s.m.dueDreams(t + HOUR), ['a']);
});

test('dream_prompt replaces the built-in prompt, and the output rules still follow it', async () => {
  const s = setup({ rows: [chat('hi')], memory: { dream_prompt: 'my-dream.md' } });
  writeFileSync(join(s.cwd, 'my-dream.md'), 'CUSTOM DREAM TEXT\n');
  assert.equal(await s.m.dream('a'), 'done');
  assert.ok(s.prompts[0]!.startsWith('CUSTOM DREAM TEXT'));
  assert.match(s.prompts[0]!, /=== [0-9a-f]{8} file:/);
  assert.doesNotMatch(s.prompts[0]!, /nightly dream/);

  const out = setup({ rows: [chat('hi')], memory: { dream_prompt: '../outside.md' } });
  assert.equal(await out.m.dream('a'), 'done');
  assert.match(out.prompts[0]!, /nightly dream/);
  assert.ok(out.logs.some((l) => l.includes('dream_prompt')));
});

test('dream: a linked topic file, note, or inbox.md is not read, and the inbox target is not written', async () => {
  const outside = tmp();
  writeFileSync(join(outside, 'secret'), 'OUTSIDE TEXT\n');
  const s = setup({ rows: [chat('hi')] });
  s.mem('inbox.md', 'x'); // makes memory/ and memory/sessions/ parents
  s.mem('sessions/a.md', '- a\n');
  const link = (p: string) => { const f = join(s.cwd, 'memory', p); rmSync(f, { force: true }); symlinkSync(join(outside, 'secret'), f); };
  link('inbox.md');
  link('topic.md');
  link('sessions/b.md');
  assert.equal(await s.m.dream('a'), 'done');
  assert.doesNotMatch(s.prompts[0]!, /OUTSIDE TEXT/);
  assert.equal(readFileSync(join(outside, 'secret'), 'utf8'), 'OUTSIDE TEXT\n');
  assert.ok(s.logs.some((l) => l.includes('not a plain file')));
});

test('dream: an inbox changed during the run other than by an append stays as it is now', async () => {
  const s = setup({ answer: async () => { s.mem('inbox.md', '- rewritten\n'); return GOOD; } });
  s.mem('inbox.md', '- first\n');
  assert.equal(await s.m.dream('a'), 'done');
  assert.equal(read(s.cwd, 'inbox.md'), '- rewritten\n');
  const app = setup({ answer: async () => { app.mem('inbox.md', '- first\n- added\n'); return GOOD; } });
  app.mem('inbox.md', '- first\n');
  assert.equal(await app.m.dream('a'), 'done');
  assert.equal(read(app.cwd, 'inbox.md'), '- added\n');
});

test('dream: an agy profile is skipped with one log line a day, and not tried each hour', async () => {
  const s = setup({ rows: [chat('hi')], memory: {} });
  s.host.cfg().profiles.a!.backend = 'agy';
  const t = new Date(2026, 11, 18, 4, 0).getTime();
  s.setNow(t);
  await s.m.tick(t);
  assert.equal(s.prompts.length, 0);
  assert.equal(s.logs.filter((l) => l.includes('agy')).length, 1);
  assert.deepEqual(s.m.dueDreams(t + 2 * HOUR), []);
});

test('writeNote: two calls for one job at the same time run oneShot once', async () => {
  let release!: () => void;
  const s = setup({ rows: [chat('hi')], answer: () => new Promise((r) => { release = () => r('=== file: note.md\n- n\n'); }) });
  const q = new MemoryQueue(s.dir, () => {});
  q.add({ profile: 'a', key: 'telegram:1', session: 'abcdefgh-1', ended_at: '2026-12-18T08:00:00Z' });
  const m = new Memory(s.host);
  const [job] = m.queue.ofProfile('a');
  const first = m.writeNote(job!);
  await new Promise((r) => setImmediate(r));
  assert.equal(await m.writeNote(job!), false);
  release();
  assert.equal(await first, true);
  assert.equal(s.prompts.length, 1);
});

test('dream: a memory/ that is a link fails and writes nothing through it', async () => {
  const outside = tmp();
  const s = setup({ rows: [chat('hi')] });
  symlinkSync(outside, join(s.cwd, 'memory'));
  assert.equal(await s.m.dream('a'), 'failed');
  assert.equal(existsSync(join(outside, 'MEMORY.md')), false);
});

test('dream: memory/ swapped for a link during the run: nothing is written or deleted through it', async () => {
  const outside = tmp();
  writeFileSync(join(outside, 'CLAUDE.md'), 'keep\n');
  const s = setup({
    rows: [chat('hi')],
    answer: async () => {
      renameSync(join(s.cwd, 'memory'), join(s.cwd, 'memory-old'));
      symlinkSync(outside, join(s.cwd, 'memory'));
      return GOOD + '=== delete: CLAUDE.md\n';
    },
  });
  s.mem('inbox.md', '- x\n');
  assert.equal(await s.m.dream('a'), 'failed');
  assert.equal(existsSync(join(outside, 'MEMORY.md')), false);
  assert.equal(readFileSync(join(outside, 'CLAUDE.md'), 'utf8'), 'keep\n');
});

test('writeNote: a memory/ that is a link fails and writes nothing through it', async () => {
  const outside = tmp();
  const s = setup({ rows: [chat('hi')], answer: '=== file: note.md\n- n\n' });
  symlinkSync(outside, join(s.cwd, 'memory'));
  s.m.queue.add({ profile: 'a', key: 'telegram:1', session: 'abcdefgh-2', ended_at: '2026-12-18T08:00:00Z' });
  assert.equal(await s.m.writeNote(s.m.queue.ofProfile('a')[0]!), false);
  assert.equal(existsSync(join(outside, 'sessions')), false);
});

test('dream: reads only the sessions used in the last 24 hours, one at a time', async () => {
  const s = setup({ rows: [chat('hi')], sessions: [{ id: 'old', at: T - 25 * HOUR }, { id: 'new1', at: T - HOUR }, { id: 'new2', at: T - 2 * HOUR }] });
  assert.equal(await s.m.dream('a'), 'done');
  assert.deepEqual(s.exported, ['new1', 'new2']);
});

test('dream: the chats take the oldest messages up to max_bytes of text; the cut is logged and the rest waits for the next dream', async () => {
  const s = setup({ memory: { max_bytes: 1000 }, rows: [chat('O'.repeat(600), new Date(T - 2 * HOUR).toISOString()), chat('N'.repeat(600))] });
  assert.equal(await s.m.dream('a'), 'done');
  assert.match(s.prompts[0]!, /O{600}/);
  assert.doesNotMatch(s.prompts[0]!, /N{600}/);
  assert.ok(s.logs.some((l) => l.includes('1 newer message(s) wait for the next dream')));
});

test('dream: a note rewritten during the run is not deleted', async () => {
  const s = setup({ answer: async () => { s.mem('sessions/a.md', '- a, again\n'); return GOOD; } });
  s.mem('sessions/a.md', '- a\n');
  s.mem('sessions/b.md', '- b\n');
  assert.equal(await s.m.dream('a'), 'done');
  assert.equal(read(s.cwd, 'sessions/a.md'), '- a, again\n');
  assert.equal(existsSync(join(s.cwd, 'memory', 'sessions', 'b.md')), false);
});

test('dream prompt: states the max_bytes budget, with the built-in and an own dream_prompt', async () => {
  const s = setup({ rows: [chat('hi')], memory: { max_bytes: 54321 } });
  assert.equal(await s.m.dream('a'), 'done');
  assert.match(s.prompts[0]!, /under 54321 bytes/);
  assert.doesNotMatch(s.prompts[0]!, /\{\{max_bytes\}\}/);
  const own = setup({ rows: [chat('hi')], memory: { dream_prompt: 'my.md' } });
  writeFileSync(join(own.cwd, 'my.md'), 'MINE\n');
  assert.equal(await own.m.dream('a'), 'done');
  assert.match(own.prompts[0]!, /under 200000 bytes/);
});

test('prompts: the note and the dream prompts forbid card numbers and IBANs', () => {
  for (const f of [NOTE_PROMPT, DREAM_PROMPT]) assert.match(readFileSync(f, 'utf8'), /IBAN/, f);
});

test('stop: a tick stops after the item in progress, and no run starts after stop', async () => {
  const s = setup({ rows: [chat('hi')], answer: async () => { s.m.stop(); return '=== file: note.md\n- n\n'; } });
  s.m.queue.add({ profile: 'a', key: 'telegram:1', session: 'aaaaaaaa-1', ended_at: '2026-12-18T08:00:00Z' });
  s.m.queue.add({ profile: 'a', key: 'telegram:1', session: 'bbbbbbbb-1', ended_at: '2026-12-18T08:00:00Z' });
  await s.m.tick(T);
  assert.equal(s.prompts.length, 1, 'the second job and the due dream do not start');
  const left = s.m.queue.ofProfile('a');
  assert.deepEqual(left.map((j) => [j.session, j.tries]), [['bbbbbbbb-1', 0]]);
  assert.equal(await s.m.dream('a'), 'failed');
  assert.equal(await s.m.writeNote(left[0]!), false);
  assert.equal(s.prompts.length, 1);
  assert.equal(s.m.queue.ofProfile('a')[0]!.tries, 0, 'a stopped run is no failed try');
});

test('writeNote: a run aborted at shutdown (499) is no failed try', async () => {
  const s = setup({ rows: [chat('hi')], answer: async () => { throw new AskError('the question was withdrawn', 499); } });
  s.m.queue.add({ profile: 'a', key: 'telegram:1', session: 'cccccccc-1', ended_at: '2026-12-18T08:00:00Z' });
  assert.equal(await s.m.writeNote(s.m.queue.ofProfile('a')[0]!), false);
  const [j] = s.m.queue.ofProfile('a');
  assert.equal(j!.tries, 0);
  assert.equal(j!.next_at, '2026-12-18T08:00:00Z');
});

test('writeNote: a job no longer queued (a dream finished it) does not run', async () => {
  const s = setup({ rows: [chat('hi')], answer: '=== file: note.md\n- n\n' });
  s.m.queue.add({ profile: 'a', key: 'telegram:1', session: 'dddddddd-1', ended_at: '2026-12-18T08:00:00Z' });
  const [job] = s.m.queue.due(T);
  s.m.queue.done(job!);
  assert.equal(await s.m.writeNote(job!), false);
  assert.equal(s.prompts.length, 0);
});

test('queue: done and failed match the session and its end, not the session alone', () => {
  const q = new MemoryQueue(tmp(), () => {});
  q.add({ profile: 'a', key: 'k', session: 's', ended_at: '2026-12-18T08:00:00Z' });
  const stale = { session: 's', ended_at: '2026-12-18T07:00:00Z' };
  q.failed(stale, T);
  assert.equal(q.ofProfile('a')[0]!.tries, 0);
  q.done(stale);
  assert.equal(q.ofProfile('a').length, 1);
  assert.equal(q.has(stale), false);
  q.done({ session: 's', ended_at: '2026-12-18T08:00:00Z' });
  assert.equal(q.ofProfile('a').length, 0);
});
