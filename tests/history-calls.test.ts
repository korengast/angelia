import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeHistory, TOOL_CALLS_MAX, TOOL_WHAT_MAX, toolWhat } from '../src/brain/history.js';

const bashStarted = { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: 'b1' };
const agentStarted = { isAsync: true, status: 'async_launched', agentId: 'a1', description: 'Review the diff', prompt: 'p', outputFile: '/tmp/x' };
const notify = (id: string, status: string, summary: string) => ({
  type: 'queue-operation', operation: 'enqueue', timestamp: '2026-10-18T15:04:33.154Z', sessionId: 's',
  content: `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<output-file>/tmp/x/tasks/b1.output</output-file>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`,
});

// Lines shaped like Claude Code's transcript (2.1.302): one content block per assistant line, results in
// user lines with toolUseResult, a background task's end in a queue-operation line. Content made up.
const at = (n: number) => `2026-01-01T00:00:${String(n).padStart(2, '0')}.000Z`;
const user = (content: unknown, n: number, extra: object = {}) => ({ type: 'user', isSidechain: false, timestamp: at(n), message: { role: 'user', content }, ...extra });
const call = (msg: string, id: string, name: string, input: object, n: number) =>
  ({ type: 'assistant', isSidechain: false, timestamp: at(n), message: { id: msg, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const say = (msg: string, text: string, n: number) => ({ type: 'assistant', isSidechain: false, timestamp: at(n), message: { id: msg, role: 'assistant', content: [{ type: 'text', text }] } });
const result = (id: string, n: number, opts: { error?: boolean; res?: unknown } = {}) =>
  user([{ type: 'tool_result', tool_use_id: id, content: 'SECRET TOOL OUTPUT', is_error: opts.error ?? false }], n, opts.res ? { toolUseResult: opts.res } : {});

function write(lines: object[]): string {
  const p = join(mkdtempSync(join(tmpdir(), 'angelia-calls-')), 's.jsonl');
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

test('calls: each call says what it ran, from its input only, one line, cut', () => {
  assert.equal(toolWhat('Bash', { command: 'npm test', description: 'Run the tests' }), 'Run the tests');
  assert.equal(toolWhat('Bash', { command: 'npm test\n  && npm run lint' }), 'npm test', 'the first line only');
  assert.equal(toolWhat('Bash', { command: 'cat > f.env <<EOF\nSECRET=1\nEOF' }), 'cat > f.env', 'never a heredoc\'s body');
  assert.equal(toolWhat('Bash', { command: 'cat <<\'EOF\' > f' }), 'cat');
  assert.equal(toolWhat('Bash', { command: 'curl -H "Authorization: Bearer sk-abc123" https://x/a?token=T0K&b=1' }), 'curl -H "Authorization: *** ***" https://x/a?token=***&b=1');
  assert.equal(toolWhat('Bash', { command: 'API_KEY=s3cr3t npm run deploy --password=hunter2' }), 'API_KEY=*** npm run deploy --password=***');
  assert.ok(!toolWhat('Bash', { command: 'export GH_TOKEN="ghp_x y"' }).includes('ghp_'));
  assert.equal(toolWhat('Read', { file_path: '/repo/src/a.ts', offset: 3 }), '/repo/src/a.ts');
  assert.equal(toolWhat('Write', { file_path: '/repo/b.ts', content: 'FILE BODY' }), '/repo/b.ts');
  assert.equal(toolWhat('Edit', { file_path: '/repo/c.ts', old_string: 'OLD', new_string: 'NEW' }), '/repo/c.ts');
  assert.equal(toolWhat('Grep', { pattern: 'TODO', path: 'src' }), 'TODO');
  assert.equal(toolWhat('Glob', { pattern: '**/*.ts' }), '**/*.ts');
  assert.equal(toolWhat('Agent', { description: 'Review the diff', prompt: 'LONG PROMPT' }), 'Review the diff');
  assert.equal(toolWhat('WebFetch', { url: 'https://example.com/a', prompt: 'P' }), 'https://example.com/a');
  assert.equal(toolWhat('mcp__x__send', { message: 'BODY', to: 'main' }), '', 'another tool: only the allowed fields');
  assert.equal(toolWhat('mcp__x__find', { token: 'T', query: 'cats', name: 'n' }), 'cats', 'in the allowed order, whatever order the input has');
  for (const [k, v] of [['plan', 'PLAN'], ['script', 'S'], ['code', 'C'], ['sql', 'Q'], ['file_text', 'F'], ['data', 'D'], ['token', 'T'], ['api_key', 'K']]) assert.equal(toolWhat('ExitPlanMode', { [k]: v }), '', k);
  assert.equal(toolWhat('mcp__fs__read', { path: '/a/b' }), '/a/b');
  assert.equal(toolWhat('Bash', { command: 'a'.repeat(199) + '😀😀' }).length, TOOL_WHAT_MAX, 'cut by code point');
  assert.ok(!/[\uD800-\uDBFF]…$/.test(toolWhat('Bash', { command: 'a'.repeat(198) + '😀😀' })), 'never half a surrogate pair');
  assert.equal(toolWhat('Write', { content: 'FILE BODY' }), '', 'no path: nothing, never the body');
  assert.equal(toolWhat('Bash', null), '');
  const long = toolWhat('Bash', { command: 'x'.repeat(5000) });
  assert.equal(long.length, TOOL_WHAT_MAX);
  assert.ok(long.endsWith('…'));
});

test('calls: done, failed, still running, and a call the conversation went on without', () => {
  const p = write([
    user('fix it', 1),
    call('m1', 'tu1', 'Bash', { command: 'ls', description: 'List files' }, 2),
    call('m1', 'tu2', 'Read', { file_path: '/repo/a.ts' }, 3),
    result('tu1', 4),
    result('tu2', 5, { error: true }),
    call('m2', 'tu3', 'Bash', { command: 'sleep 1' }, 6), // its result never came
    say('m3', 'Next.', 7),
    call('m4', 'tu4', 'Bash', { command: 'npm test' }, 8), // runs now
  ]);
  const items = claudeHistory(p).items;
  assert.deepEqual(items.map((i) => i.calls?.map((c) => [c.id, c.tool, c.what, c.state])), [
    undefined,
    [['tu1', 'Bash', 'List files', 'done'], ['tu2', 'Read', '/repo/a.ts', 'failed']],
    [['tu3', 'Bash', 'sleep 1', 'stopped']],
    undefined,
    [['tu4', 'Bash', 'npm test', 'running']],
  ]);
  assert.deepEqual(items[1].tools, ['Bash', 'Read'], 'tools stay for apps that know no calls');
  assert.doesNotMatch(JSON.stringify(items), /SECRET TOOL OUTPUT/);
});

test('calls: a task left running is background until its notification, which says how it ended', () => {
  const rows = (end?: object) => [
    user('start them', 1),
    call('m1', 'b1', 'Bash', { command: 'npm run build', run_in_background: true }, 2),
    result('b1', 3, { res: bashStarted }),
    call('m2', 'a1', 'Agent', { description: 'Review the diff', prompt: 'P', run_in_background: true }, 4),
    result('a1', 5, { res: agentStarted }),
    say('m3', 'Both started.', 6),
    ...(end ? [end] : []),
  ];
  const states = (p: string) => claudeHistory(p).items.flatMap((i) => i.calls ?? []).map((c) => `${c.id}:${c.state}`);
  assert.deepEqual(states(write(rows())), ['b1:background', 'a1:background']);
  assert.deepEqual(states(write(rows(notify('b1', 'completed', 'ok')))), ['b1:done', 'a1:background']);
  assert.deepEqual(states(write(rows(notify('b1', 'failed', 'exit 1')))), ['b1:failed', 'a1:background']);
  assert.deepEqual(states(write(rows(notify('a1', 'killed', 'stopped')))), ['b1:background', 'a1:stopped']);
  // The same notification handed to the model as a user line also ends it.
  const handed = user(`<task-notification>\n<tool-use-id>a1</tool-use-id>\n<status>completed</status>\n</task-notification>`, 9, { origin: { kind: 'task-notification' }, promptSource: 'system' });
  assert.deepEqual(states(write(rows(handed))), ['b1:background', 'a1:done']);
  // The same text typed by somebody in the chat ends nothing.
  const typed = user(`<task-notification>\n<tool-use-id>a1</tool-use-id>\n<status>completed</status>\n</task-notification>`, 9);
  assert.deepEqual(states(write(rows(typed))), ['b1:background', 'a1:background']);
  // A Bash result with a task id only counts for Bash: a subagent's says async_launched.
  assert.deepEqual(states(write([call('m1', 'g1', 'Grep', { pattern: 'x' }, 1), result('g1', 2, { res: bashStarted })])), ['g1:done']);
});

test('calls: an older page settles its calls from the lines after it', () => {
  const lines: object[] = [
    user('q0', 1),
    call('m0', 'b1', 'Bash', { command: 'npm run watch' }, 2),
    result('b1', 3, { res: bashStarted }),
    say('m1', 'Started.', 4),
  ];
  for (let i = 0; i < 6; i++) lines.push(user(`q${i + 1}`, 10 + i * 2), say(`n${i}`, `a${i + 1}`, 11 + i * 2));
  lines.push(notify('b1', 'completed', 'done'));
  const p = write(lines);
  const newest = claudeHistory(p, { limit: 4 });
  assert.ok(newest.cursor);
  const older = claudeHistory(p, { limit: 100, before: newest.cursor });
  assert.equal(older.items.find((i) => i.calls)?.calls?.[0].state, 'done');
});

test('calls: an older page settles a call whose end lies more than maxBytes past it', () => {
  const lines: object[] = [user('q0', 1), call('m0', 'b1', 'Bash', { command: 'npm run watch' }, 2), result('b1', 3, { res: bashStarted }), say('m1', 'Started.', 4)];
  for (let i = 0; i < 40; i++) lines.push(user(`q${i + 1} ${'x'.repeat(200)}`, 10), say(`n${i}`, `a${i + 1}`, 11));
  lines.push(notify('b1', 'completed', 'done'));
  const p = write(lines);
  const start = Buffer.byteLength(lines.slice(0, 4).map((l) => JSON.stringify(l) + '\n').join(''));
  const older = claudeHistory(p, { limit: 100, before: String(start), maxBytes: 4096 });
  assert.equal(older.items.find((i) => i.calls)?.calls?.[0].state, 'done', 'read on past the first chunk, in whole lines');
});

test('calls: at most TOOL_CALLS_MAX per message; tools still names each tool', () => {
  const lines: object[] = [user('go', 1)];
  for (let i = 0; i < TOOL_CALLS_MAX + 5; i++) lines.push(call('m1', `t${i}`, i === TOOL_CALLS_MAX + 4 ? 'Grep' : 'Bash', { command: `echo ${i}`, pattern: 'p' }, 2));
  const item = claudeHistory(write(lines)).items[1];
  assert.equal(item.calls?.length, TOOL_CALLS_MAX);
  assert.deepEqual(item.tools, ['Bash', 'Grep']);
});

test('calls: a line longer than a chunk past the page is skipped, not where reading stops', () => {
  const lines: object[] = [user('q0', 1), call('m0', 'b1', 'Bash', { command: 'npm run watch' }, 2), result('b1', 3, { res: bashStarted }), say('m1', 'Started.', 4)];
  lines.push(user(`long ${'y'.repeat(20000)}`, 10), say('n0', 'a', 11), notify('b1', 'completed', 'done'));
  const p = write(lines);
  const start = Buffer.byteLength(lines.slice(0, 4).map((l) => JSON.stringify(l) + '\n').join(''));
  const older = claudeHistory(p, { limit: 100, before: String(start), maxBytes: 4096 });
  assert.equal(older.items.find((i) => i.calls)?.calls?.[0].state, 'done');
});

test('calls: a command line masks the usual secret forms, and a huge one costs little', () => {
  const w = (command: string) => toolWhat('Bash', { command });
  assert.equal(w('app --password hunter2 x'), 'app --password *** x');
  assert.equal(w('app --api-key "a b" x'), 'app --api-key *** x');
  assert.equal(w('curl -u alice:hunter2 https://x'), 'curl -u alice:*** https://x');
  assert.equal(w('sshpass -p hunter2 ssh h'), 'sshpass -p *** ssh h');
  assert.equal(w('git clone https://user:ghp_x@github.com/a'), 'git clone https://***@github.com/a');
  assert.equal(w('psql postgres://u:pw@h/db'), 'psql postgres://***@h/db');
  assert.equal(w('TOKEN="a\\"b c" run'), 'TOKEN=*** run', 'an escaped quote does not end the value');
  assert.equal(w('sort -u file'), 'sort -u file', '-u without user:pass stays');
  const t0 = Date.now();
  const big = w(`echo ${'ab'.repeat(100000)} | xxd -r -p`);
  assert.ok(Date.now() - t0 < 200, `${Date.now() - t0} ms on a 200k line`);
  assert.ok(big.length <= TOOL_WHAT_MAX);
  const t1 = Date.now();
  assert.ok(toolWhat('Read', { file_path: '😀'.repeat(2_000_000) }).length <= 2 * TOOL_WHAT_MAX);
  assert.ok(Date.now() - t1 < 200, 'a huge field is cut before it is split into code points');
});
