import { test } from 'node:test';
import { marked } from './memory-mark.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Orchestrator } from '../src/core/orchestrator.js';
import { Config } from '../src/instance/config/schema.js';
import { SessionMap } from '../src/core/session/map.js';
import { MemoryQueue } from '../src/core/memory/queue.js';
import { Memory, type MemoryHost } from '../src/core/memory/memory.js';
import type { Inbound, SessionRow } from '../src/core/types.js';

/** The answers in these tests leave out the closing line; a real answer ends with it (END). */
const withEnd = (x: string) => (x.includes('===') && !x.includes('=== end') ? `${x}=== end\n` : x);
import type { Row } from '../src/instance/export.js';

const MIN = 60_000;
const tmp = () => mkdtempSync(join(tmpdir(), 'mem-notes-'));

function setup(o: { notes?: boolean; answer?: string | (() => Promise<string>); rows?: Partial<Row>[] } = {}) {
  const dir = tmp(), cwd = tmp();
  const cfg = Config.parse({
    profiles: { a: { cwd, memory: { session_notes: o.notes ?? true } } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'a' }],
  });
  const map = new SessionMap(join(dir, 'sessions.json'));
  const logs: string[] = [];
  const prompts: string[] = [];
  let now = Date.parse('2026-12-18T10:00:00Z');
  const host: MemoryHost = {
    cfg: () => cfg,
    stateDir: dir,
    log: (l) => logs.push(l),
    profileOf: (k) => (k.startsWith('telegram:') ? 'a' : undefined),
    oneShot: async (_p, prompt) => { prompts.push(prompt); const a = o.answer ?? '=== file: note.md\n- Dana likes mornings\n'; return marked(prompt, withEnd(typeof a === 'string' ? a : await a())); },
    sessions: () => map.file(),
    now: () => now,
    exportRows: () => (o.rows ?? [{ ts: '2026-12-18T09:00:00Z', role: 'user', text: 'I like mornings' }]) as Row[],
  };
  const row: SessionRow = { id: '12345678-aaaa-bbbb-cccc-000000000000', created_at: '', last_used_at: '', turns: 1, started: true, label: '' };
  return { dir, cwd, cfg, map, logs, prompts, host, row, mem: new Memory(host), setNow: (n: number) => { now = n; }, getNow: () => now };
}

test('onLeave: new, resume, and backend changes call it for a started row only', () => {
  const map = new SessionMap(join(tmp(), 'sessions.json'));
  const calls: [string, string][] = [];
  map.onLeave = (k, r) => calls.push([k, r.id]);
  const k = 'telegram:1';
  const first = map.startNew(k);
  map.startNew(k);
  assert.equal(calls.length, 0, 'an unstarted row leaves no call');
  const second = map.getActive(k)!;
  map.recordTurn(k, second.id);
  const third = map.startNew(k, '', 'codex');
  assert.deepEqual(calls, [[k, second.id]]);
  map.recordTurn(k, third.id);
  map.setActive(k, second.id);
  assert.deepEqual(calls, [[k, second.id], [k, third.id]]);
  map.setActive(k, second.id);
  assert.equal(calls.length, 2, 'the same row stays active: no call');
  assert.ok(first);
});

test('sessionLeft queues one job when session_notes is on, and none when off', () => {
  const on = setup();
  on.mem.sessionLeft('telegram:1', on.row);
  assert.equal(new MemoryQueue(on.dir, () => {}).ofProfile('a').length, 1);
  const off = setup({ notes: false });
  off.mem.sessionLeft('telegram:1', off.row);
  assert.equal(new MemoryQueue(off.dir, () => {}).ofProfile('a').length, 0);
});

test('writeNote: writes memory/sessions/<YYYY-MM-DD>-<id8>.md from the oneShot answer', async () => {
  const s = setup();
  s.mem.sessionLeft('telegram:1', s.row);
  const [job] = new MemoryQueue(s.dir, () => {}).ofProfile('a');
  assert.equal(await s.mem.writeNote(job!), true);
  const file = join(s.cwd, 'memory', 'sessions', '2026-12-18-12345678.md');
  assert.equal(readFileSync(file, 'utf8'), '- Dana likes mornings\n');
  assert.match(s.prompts[0]!, /member 2026-12-18T09:00:00Z:\n> I like mornings/);
  assert.equal(new MemoryQueue(s.dir, () => {}).ofProfile('a').length, 0);
});

test('writeNote: a session with no user text writes no note and leaves the queue', async () => {
  const s = setup({ rows: [{ ts: null, role: 'assistant', text: 'hello' }, { ts: null, role: 'user', text: '  ' }] });
  s.mem.sessionLeft('telegram:1', s.row);
  const [job] = new MemoryQueue(s.dir, () => {}).ofProfile('a');
  assert.equal(await s.mem.writeNote(job!), false);
  assert.equal(s.prompts.length, 0);
  assert.equal(existsSync(join(s.cwd, 'memory', 'sessions')), false);
  assert.equal(new MemoryQueue(s.dir, () => {}).ofProfile('a').length, 0);
});

test('writeNote: a bad answer keeps the job, tries 1, next_at +15 min; after 3 tries due() skips it', async () => {
  const s = setup({ answer: 'no blocks here' });
  s.mem.sessionLeft('telegram:1', s.row);
  await s.mem.tick(s.getNow());
  const q = () => new MemoryQueue(s.dir, () => {});
  const [job] = q().ofProfile('a');
  assert.equal(job!.tries, 1);
  assert.equal(Date.parse(job!.next_at), s.getNow() + 15 * MIN);
  assert.equal(q().due(s.getNow()).length, 0);
  for (let n = 1; n < 3; n++) { s.setNow(s.getNow() + 15 * MIN); await s.mem.tick(s.getNow()); }
  assert.equal(q().ofProfile('a')[0]!.tries, 3);
  assert.equal(q().due(s.getNow() + 60 * MIN).length, 0);
  assert.equal(q().ofProfile('a').length, 1, 'kept for the dream');
});

test('note for a key with no route is skipped', async () => {
  const s = setup();
  delete (s.host as Partial<MemoryHost>).exportRows;
  s.mem = new Memory(s.host);
  s.mem.sessionLeft('telegram:2', s.row);
  const [job] = new MemoryQueue(s.dir, () => {}).ofProfile('a');
  assert.equal(await s.mem.writeNote(job!), false);
  assert.equal(new MemoryQueue(s.dir, () => {}).ofProfile('a').length, 0);
  assert.equal(s.logs.filter((l) => l.includes('no route')).length, 1);
});

test('the queue survives a restart', () => {
  const dir = tmp();
  new MemoryQueue(dir, () => {}).add({ profile: 'a', key: 'telegram:1', session: 's1', ended_at: '2026-12-18T10:00:00Z' });
  const jobs = new MemoryQueue(dir, () => {}).ofProfile('a');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.tries, 0);
});

test('orchestrator: /new after a turn queues a note job when session_notes is on', async (t) => {
  const here = dirname(fileURLToPath(import.meta.url));
  const stateDir = tmp(), cwd = tmp();
  const cfg = Config.parse({
    profiles: { a: { cwd, memory: { session_notes: true } } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'a' }],
    defaults: { max_out_per_min: 1000 },
  });
  const sender = { send: async () => {} };
  const o = new Orchestrator(cfg, { telegram: sender }, { stateDir, bins: { 'claude-code': join(here, 'fake-claude.mjs') } });
  t.after(() => o.shutdown());
  const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });
  await o.handle(dm('hello'));
  const first = o.map.getActive('telegram:1')!.id;
  await o.handle(dm('/new'));
  const jobs = new MemoryQueue(stateDir, () => {}).ofProfile('a');
  assert.deepEqual(jobs.map((j) => [j.key, j.session, j.tries]), [['telegram:1', first, 0]]);
});
