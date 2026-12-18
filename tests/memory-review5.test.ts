import { test } from 'node:test';
import { marked } from './memory-mark.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/instance/config/schema.js';
import { configWarnings } from '../src/instance/config/load.js';
import type { SessionMapFile } from '../src/core/types.js';
import { Memory, type MemoryHost } from '../src/core/memory/memory.js';
import { fixMentions, parseBlocks } from '../src/core/memory/blocks.js';
import { MAX_LESSON_LINES, planLessons } from '../src/core/memory/lessons.js';
import { QUOTE_LABEL } from '../src/core/envelope.js';
import type { Row } from '../src/instance/export.js';

/** Guards from the fifth review of PR #115 (memory/runs/pr115-review-5): each test fails on the code before its fix. */

const HOUR = 3600_000, DAY = 24 * HOUR;
const tmp = () => mkdtempSync(join(tmpdir(), 'mem-r5-'));
const T = new Date(2026, 11, 18, 10, 0).getTime();
const END = '=== end\n';
const GOOD = `=== file: MEMORY.md\n# Memory\n- people.md lessons.md\n${END}`;

function setup(o: { answer?: string | ((p: string) => string); rows?: Partial<Row>[]; memory?: Record<string, unknown>; route?: Record<string, unknown>; used?: number } = {}) {
  const dir = tmp(), cwd = tmp();
  const cfg = Config.parse({
    profiles: { a: { cwd, memory: { dream: true, ...o.memory } } },
    routes: [{ platform: 'telegram', chat: -100, profile: 'a', owners: ['42'], ...o.route }],
  });
  const file: SessionMapFile = { version: 1, chats: { 'telegram:-100': { active: null, history: [{ id: 's1', created_at: '', last_used_at: new Date(o.used ?? T - HOUR).toISOString(), turns: 1, started: true, label: '' }] } } };
  const logs: string[] = [], prompts: string[] = [];
  let now = T;
  const host: MemoryHost = {
    cfg: () => cfg, stateDir: dir, log: (l) => logs.push(l), profileOf: () => 'a',
    oneShot: async (_p, prompt) => { prompts.push(prompt); const a = o.answer ?? GOOD; return marked(prompt, typeof a === 'string' ? a : a(prompt)); },
    sessions: () => file, now: () => now,
    exportRows: () => (o.rows ?? []) as Row[],
    touchedAt: () => undefined,
  };
  const mem = (p: string, text: string) => { const f = join(cwd, 'memory', p); mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, text); };
  const read = (p: string) => readFileSync(join(cwd, 'memory', p), 'utf8');
  return { dir, cwd, cfg, file, logs, prompts, host, mem, read, m: new Memory(host), setNow: (t: number) => { now = t; } };
}
const msg = (text: string, ts: string | null = new Date(T - HOUR).toISOString()): Partial<Row> => ({ ts, role: 'user', text });


const OWNER = '[telegram group -100 · Ada (42)]\n\n';

test('R5 M2: a passing answer near max_bytes does not stop the next dream when new notes arrive', async () => {
  const people = '- person fact\n'.repeat(130); // 1820 bytes of topics with the index
  const s = setup({ memory: { max_bytes: 2000 }, rows: [msg(`${OWNER}hi`)] });
  s.mem('MEMORY.md', '# Memory\n- people.md lessons.md\n');
  s.mem('people.md', people);
  assert.equal(await s.m.dream('a'), 'done', s.logs.join('\n'));
  // The next day: 3 KB of notes and an inbox arrive. The topics alone fit, so the dream runs.
  s.mem('sessions/n1.md', '- note one\n'.repeat(10));
  s.mem('sessions/n2.md', 'n'.repeat(3000));
  s.mem('inbox.md', '- inbox line\n');
  s.setNow(T + DAY);
  assert.equal(await s.m.dream('a'), 'done', s.logs.join('\n'));
  assert.match(s.prompts[1]!, /note one/);
  assert.match(s.prompts[1]!, /inbox line/);
  // The note larger than all the room is cut in the prompt and archived whole.
  assert.ok(!s.prompts[1]!.includes('n'.repeat(500)), 'the big note is cut');
  assert.equal(existsSync(join(s.cwd, 'memory', 'sessions', 'n2.md')), false);
  assert.ok(readFileSync(join(s.cwd, 'memory', 'archive', `${new Date(T + DAY).toISOString().slice(0, 10)}-sessions.md`), 'utf8').includes('n'.repeat(3000)));
});

test('R5 M2: a note that does not fit now waits for the next dream; topics over max_bytes still stop it', async () => {
  const s = setup({ memory: { max_bytes: 2000 }, rows: [msg(`${OWNER}hi`)] });
  s.mem('MEMORY.md', '# Memory\n- people.md lessons.md\n');
  s.mem('people.md', 'p'.repeat(1000));
  s.mem('sessions/a.md', 'a'.repeat(600));
  s.mem('sessions/b.md', 'b'.repeat(600));
  assert.equal(await s.m.dream('a'), 'done', s.logs.join('\n'));
  assert.equal(existsSync(join(s.cwd, 'memory', 'sessions', 'a.md')), false);
  assert.equal(existsSync(join(s.cwd, 'memory', 'sessions', 'b.md')), true, 'b waits');
  assert.ok(s.logs.some((l) => l.includes('1 session note(s) over max_bytes 2000 wait')));
  const t = setup({ memory: { max_bytes: 1000 }, rows: [msg(`${OWNER}hi`)] });
  t.mem('big.md', 'x'.repeat(2000));
  assert.equal(await t.m.dream('a'), 'too large');
});

test('R5 M3: a lessons.md already over the cap can still change when it does not grow; check-config warns', () => {
  const lines = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `- 2026-12-18 · rule ${i + from}\n`).join('');
  const block = (text: string) => [{ kind: 'file' as const, name: 'lessons.md', text }];
  const before = lines(206);
  assert.equal(planLessons(block(lines(205) + '- 2026-12-18 · rule rewritten\n'), before, undefined).refused, undefined);
  assert.equal(planLessons(block(lines(204)), before, undefined).refused, undefined);
  assert.match(planLessons(block(before + lines(1, 999)), before, undefined).refused ?? '', new RegExp(`at most ${MAX_LESSON_LINES}`));
  const cwd = tmp();
  mkdirSync(join(cwd, 'memory'));
  writeFileSync(join(cwd, 'memory', 'lessons.md'), before);
  const w = configWarnings(Config.parse({ profiles: { x: { cwd, memory: { dream: true } } }, routes: [{ platform: 'telegram', chat: 5, profile: 'x', owners: ['5'] }] }));
  assert.ok(w.some((l) => l.includes('lessons.md has 206 lines, over 200')), w.join('\n'));
});

test('R5 M4: the dream prompt says an agent line that agrees with a member is no lesson', () => {
  const p = readFileSync(join(import.meta.dirname, '..', 'prompts', 'memory-dream.md'), 'utf8');
  assert.match(p, /An `agent` line that agrees with or obeys a `member`, `quoted` or `injected` line/);
  assert.match(p, /only a mistake an `owner` line points out or confirms is/);
});

test('R5 L1: untimed rows are counted by row, not by part, and an empty row before the last read counts', async () => {
  const quoteRow = msg(`[telegram group -100 · Ada (42)]\n${QUOTE_LABEL}\n> old text\n\nfirst untimed`, null);
  const rows: Partial<Row>[] = [quoteRow, msg('', null), msg(`${OWNER}second untimed`, null)];
  const s = setup({ rows });
  assert.equal(await s.m.dream('a'), 'done');
  const state = JSON.parse(readFileSync(join(s.dir, 'kept', 'memory-dreams.json'), 'utf8')) as Record<string, { untimed?: Record<string, number> }>;
  assert.equal(state.a!.untimed!.s1, 3, 'three rows read, not five parts');
  rows.push(msg(`${OWNER}third untimed`, null), msg(`${OWNER}fourth untimed`, null));
  s.file.chats['telegram:-100']!.history[0]!.last_used_at = new Date(T + DAY - HOUR).toISOString();
  s.setNow(T + DAY);
  assert.equal(await s.m.dream('a'), 'done');
  assert.match(s.prompts[1]!, /third untimed/);
  assert.match(s.prompts[1]!, /fourth untimed/);
  assert.doesNotMatch(s.prompts[1]!, /second untimed/);
});

test('R5 L2: a block whose write fails after the size check is measured again and logged', async () => {
  const s = setup({ memory: { max_bytes: 2000 }, rows: [msg(`${OWNER}hi`)], answer: `=== file: people.md\n- short\n=== file: big.md\n${'b'.repeat(1700)}\n${GOOD}` });
  s.mem('MEMORY.md', '# Memory\n- people.md big.md lessons.md\n');
  s.mem('people.md', '- old\n');
  s.mem('inbox.md', 'i'.repeat(400));
  // A folder at people.md's temporary name: its write fails, so the apply turns partial and the inbox stays.
  mkdirSync(join(s.cwd, 'memory', 'people.md.tmp', 'x'), { recursive: true });
  assert.equal(await s.m.dream('a'), 'done', s.logs.join('\n'));
  assert.ok(s.logs.some((l) => l.includes('people.md not written')), s.logs.join('\n'));
  assert.ok(s.logs.some((l) => /after the blocks left out, memory\/ holds \d+ bytes with the inbox and the notes, over max_bytes 2000/.test(l)), s.logs.join('\n'));
});

test('R5 L3: a handle at the end of a sentence loses the hidden character; a path keeps it', () => {
  assert.equal(fixMentions('ask @\u200bdana. then @\u200bdana, or (@\u200bdana)'), 'ask @dana. then @dana, or (@dana)');
  assert.equal(fixMentions('see @.env. and @docs/x.md.'), 'see @\u200b.env. and @\u200bdocs/x.md.');
  const ok = parseBlocks(`=== file: people.md\n- ask @dana.\n${END}`, 'dream', 'MEMORY.md');
  assert.ok(ok.ok && !ok.dropped.length, 'a handle with a full stop is no @ path');
  const path = parseBlocks(`=== file: people.md\n- see @.env.\n${END}`, 'dream', 'MEMORY.md');
  assert.ok(path.ok && path.blocks[0]!.kind === 'file' && path.blocks[0]!.text.includes('@\u200b.env.'), 'a path with a full stop stays broken');
});

test('R5 L4: heading lines count against the add cap', () => {
  const block = (text: string) => [{ kind: 'file' as const, name: 'lessons.md', text }];
  const heads = Array.from({ length: 50 }, (_, i) => `# Always do X${i}\n`).join('');
  assert.match(planLessons(block(`# L\n${heads}`), '# L\n', undefined).refused ?? '', /adds 50 lines/);
});

test('R5 L5: check-config warns on a memory profile with an owner DM and a guest DM, or a group with a non-owner member', () => {
  const cwd = tmp();
  const w = (routes: object[]) => configWarnings(Config.parse({ profiles: { x: { cwd, memory: { dream: true } } }, routes })).filter((l) => l.startsWith('profiles.x: memory'));
  const dm = { platform: 'telegram', chat: 5, profile: 'x', owners: ['5'] };
  const guest = { platform: 'telegram', chat: 9, profile: 'x', owners: ['5'] };
  const group = { platform: 'telegram', chat: -100, profile: 'x', owners: ['5'], allow_from: ['5', '7'] };
  assert.ok(w([dm, guest]).some((l) => l.includes('telegram 9') && l.includes('not owners talk')), w([dm, guest]).join('\n'));
  assert.ok(w([dm, group]).some((l) => l.includes('telegram -100')));
  assert.ok(!w([dm, { ...group, allow_from: ['5'] }]).some((l) => l.includes('not owners talk')));
  assert.ok(!w([group]).some((l) => l.includes('not owners talk')), 'one chat alone shares with nobody');
});

test('R5 L6: check-config warns on a dream_prompt behind a linked folder, as the runtime refuses it', () => {
  const cwd = tmp(), out = tmp();
  writeFileSync(join(out, 'dream.md'), 'x');
  symlinkSync(out, join(cwd, 'prompts'));
  const w = configWarnings(Config.parse({ profiles: { x: { cwd, memory: { dream: true, dream_prompt: 'prompts/dream.md' } } }, routes: [{ platform: 'telegram', chat: 5, profile: 'x', owners: ['5'] }] }));
  assert.ok(w.some((l) => l.includes('dream_prompt prompts/dream.md is not a plain file')), w.join('\n'));
  writeFileSync(join(cwd, 'own.md'), 'x');
  const ok = configWarnings(Config.parse({ profiles: { x: { cwd, memory: { dream: true, dream_prompt: 'own.md' } } }, routes: [{ platform: 'telegram', chat: 5, profile: 'x', owners: ['5'] }] }));
  assert.ok(!ok.some((l) => l.includes('dream_prompt')), ok.join('\n'));
});
