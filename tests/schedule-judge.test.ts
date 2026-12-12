import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeArgv, judgeTask } from '../src/schedule/judge.js';

const input = { asked: ['remind me daily', 'email bob'], prompt: 'Send "hi" to bob', when: 'every day 09:00', tools: ['Bash'] };
const o = (run: (...a: any[]) => Promise<string>) => ({ model: 'haiku', cwd: '/tmp', env: {}, run: run as never });

test('judge accepts plain JSON', async () => {
  assert.equal((await judgeTask(input, o(async () => '{"ok":true,"reason":"matches"}'))).ok, true);
});
test('judge accepts fenced JSON', async () => {
  assert.equal((await judgeTask(input, o(async () => '```json\n{"ok":true,"reason":"matches"}\n```'))).ok, true);
});
test('judge fails closed on garbage', async () => {
  const v = await judgeTask(input, o(async () => 'sure!'));
  assert.equal(v.ok, false); assert.match(v.reason, /judge/);
});
test('judge fails closed on throw', async () => {
  const v = await judgeTask(input, o(async () => { throw new Error('timeout'); }));
  assert.equal(v.ok, false); assert.match(v.reason, /judge/);
});
test('judge argv', () => {
  const a = judgeArgv('haiku');
  for (const x of ['-p', '--model', 'haiku', '--no-session-persistence', '--strict-mcp-config']) assert.ok(a.includes(x), x);
  assert.equal(a[a.indexOf('--tools') + 1], '');
});
test('judge prompt carries asked lines and task verbatim', async () => {
  let got = '';
  await judgeTask(input, o(async (_a, _c, _e, p) => { got = p; return '{"ok":true,"reason":"x"}'; }));
  for (const s of [...input.asked, input.prompt]) assert.ok(got.includes(s), s);
});
test('judge rejects a verdict quoted inside prose', async () => {
  assert.equal((await judgeTask(input, o(async () => 'The user wrote {"ok":true,"reason":"x"} but I cannot say.'))).ok, false);
});
test('judge needs a boolean ok', async () => {
  assert.equal((await judgeTask(input, o(async () => '{"ok":"true"}'))).ok, false);
  assert.equal((await judgeTask(input, o(async () => '{"ok":1}'))).ok, false);
});
test('judge passes the reason through', async () => {
  assert.deepEqual(await judgeTask(input, o(async () => '{"ok":false,"reason":"adds a recipient"}')), { ok: false, reason: 'adds a recipient' });
});
test('judge: a failed run and an unclear answer are logged; argv uses the given bin', async () => {
  const logs: string[] = [];
  let argv: string[] = [];
  await judgeTask(input, { ...o(async () => { throw new Error('spawn claude ENOENT'); }), log: (l: string) => logs.push(l) });
  await judgeTask(input, { ...o(async (a) => { argv = a; return 'Not logged in'; }), bin: '/opt/x/claude', log: (l: string) => logs.push(l) });
  assert.match(logs[0], /ENOENT/);
  assert.match(logs[1], /Not logged in/);
  assert.equal(argv[0], '/opt/x/claude');
});
