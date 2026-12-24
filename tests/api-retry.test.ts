import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { takeCutTurns } from '../src/core/cut-turns.js';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator, RETRY_PREFACE, apiRetryLine, fixedPreface } from '../src/core/orchestrator.js';
import { LOGIN_LOST_LINE } from '../src/core/deliver/text.js';
import { apiErrorReason, apiErrorText, isApiErrorReason, isApiErrorRow, loginLost, retryableApiError } from '../src/brain/api-error.js';
import { MCP_RETRY_PREFACE } from '../src/brain/mcp-dead.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');

function setup(apiRetryMs: number | number[] = 50, defaults: Record<string, unknown> = {}, stateDir = mkdtempSync(join(tmpdir(), 'angelia-apiretry-'))) {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000, ...defaults } });
  const sent: string[] = [];
  const logs: string[] = [];
  const sender = { send: async (_chat: string, text: string) => { sent.push(text); } };
  const o = new Orchestrator(cfg, { telegram: sender }, { stateDir, bins: { 'claude-code': FAKE }, apiRetryMs, log: (l) => logs.push(l) });
  return { o, sent, logs };
}
const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });

test('a lost login is told by the words Claude Code and the API use for it, and nothing else', () => {
  for (const t of ['Not logged in · Please run /login', 'Invalid API key · Please run /login', 'OAuth token has expired. Please obtain a new token or refresh your existing token.',
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}']) assert.equal(loginLost(t), true, t);
  for (const t of ['API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}', 'Request timed out.', 'logged the run in notes.md', '']) assert.equal(loginLost(t), false, t);
});

test('only an error a wait may answer is retried: 5xx, 408, 409, 429, overload, rate limit, network, login', () => {
  for (const t of ['API Error: 500 {"type":"error"}', 'API Error: 529 {"type":"overloaded_error"}', 'API Error: Connection error.', 'Request timed out.', 'API Error: fetch failed', 'Not logged in · Please run /login',
    `API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}`,
    'API Error: 408 {"type":"error","error":{"type":"timeout_error","message":"Request timed out"}}', 'API Error: 409 {"type":"error","error":{"type":"conflict"}}',
    'API Error (429 Too Many Requests)', 'Too many requests, slow down', '{"status": 503, "message": "unavailable"}', 'request failed with status code 429', 'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}'])
    assert.equal(retryableApiError(apiErrorReason(t)), true, t);
  for (const t of ['Prompt is too long', 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"bad"}}', 'API Error: 413 request too large',
    // A 4xx whose text holds the loose words is no network failure: the code decides.
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"tool network_fetch: timeout must be a number"}}',
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"network error in the tool schema"}}', 'API Error: 404 model timed out of the list', '{"status": 422, "message": "timeout is too long"}',
    'the networking module failed', 'timeouts.json is missing'])
    assert.equal(retryableApiError(apiErrorReason(t)), false, t);
  assert.equal(retryableApiError('exit'), false);
});

test('the API\'s own 429 is no usage limit: its row is held back and tried again', () => {
  const row = (text: string) => ({ type: 'assistant', isApiErrorMessage: true, message: { content: [{ type: 'text', text }] } });
  for (const t of ['API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit"}}',
    'API Error: 429 Rate limited', '{"status": 429, "message": "rate limit"}', 'API Error: {"type":"rate_limit_error","message":"You have exceeded your rate limit"}']) {
    const text = apiErrorText(row(t));
    assert.equal(text, t);
    assert.equal(retryableApiError(apiErrorReason(text!)), true, t);
  }
  for (const t of ['API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"You have reached your usage limit"}}', "You've hit your limit · resets 3pm"]) assert.equal(apiErrorText(row(t)), null, t);
});

test('only a row Claude Code marks as a failed API call counts, and a usage limit stays an answer', () => {
  const row = (text: string, extra: object = {}) => ({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text }] }, ...extra });
  assert.equal(apiErrorText(row('Not logged in · Please run /login', { isApiErrorMessage: true })), 'Not logged in · Please run /login');
  assert.equal(apiErrorText(row('API Error: 500', { error: 'server_error' })), 'API Error: 500', 'the print-mode stream marks it with error');
  assert.equal(apiErrorText(row('If it says "Please run /login", run claude and type /login.')), null, 'the same words in an answer');
  assert.equal(apiErrorText(row("You've hit your limit · resets 3pm", { isApiErrorMessage: true })), null, 'a limit has its own path');
  assert.equal(isApiErrorRow({ type: 'user', isApiErrorMessage: true }), false);
  assert.equal(isApiErrorReason(apiErrorReason('Not logged in')), true);
  assert.equal(isApiErrorReason('exit'), false);
});

test('an API error is never posted as the answer: the same turn runs again a minute later, in the same session, and answers', async (t) => {
  const { o, sent, logs } = setup(); t.after(() => o.shutdown());
  await o.handle(dm('warm up'));
  const id = o.map.getActive('telegram:1')!.id;
  sent.length = 0;
  await o.handle(dm('NOLOGINONCE what is new'));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^echo: .*NOLOGINONCE what is new$/s, 'the retry answered');
  assert.ok(!sent.some((s) => /Please run \/login/.test(s)));
  assert.equal(o.map.getActive('telegram:1')!.id, id, 'the same session, not a fresh one');
  assert.ok(logs.some((l) => /api error key=telegram:1, the same turn again/.test(l)));
});

test('a login still lost after the retry is one plain line on what to do; another API error keeps the failure line', async (t) => {
  const { o, sent, logs } = setup(); t.after(() => o.shutdown());
  await o.handle(dm('NOLOGIN hello'));
  assert.deepEqual(sent, [LOGIN_LOST_LINE], 'one short retry, then what to do: no long waits for a login');
  assert.equal(logs.filter((l) => l.startsWith('api error key=telegram:1')).length, 1);
  sent.length = 0;
  await o.handle(dm('APIERR hello'));
  assert.equal(sent.length, 2);
  assert.equal(sent[0], apiRetryLine([5, 15]));
  assert.match(sent[1], /^Something broke on my side \(api-error: API Error: 500 .*\)\. Try again, or \/new\.$/);
  sent.length = 0;
  await o.handle(dm('back'));
  assert.match(sent[0], /^echo:/, 'the chat answers again');
});

test('/stop during the wait cancels the retry: nothing is typed again and nothing more is said', async (t) => {
  const { o, sent, logs } = setup(1500); t.after(() => o.shutdown());
  const turn = o.handle(dm('NOLOGIN hello'));
  for (let n = 0; n < 50 && !logs.some((l) => l.startsWith('api error')); n++) await new Promise((r) => setTimeout(r, 100));
  await o.handle(dm('/stop'));
  await turn;
  assert.deepEqual(sent, ['Stopped.']);
  assert.ok(logs.some((l) => /api retry dropped key=telegram:1/.test(l)));
});

test('the ladder: tried again after each wait of api_retry_minutes, told once before the long waits, and the retry is told to check what is done', async (t) => {
  const { o, sent, logs } = setup(30); t.after(() => o.shutdown());
  await o.handle(dm('APIERR again'));
  const tries = logs.filter((l) => l.startsWith('api error key=telegram:1'));
  assert.deepEqual(tries.map((l) => /\(try (\d) of 3\)/.exec(l)?.[1]), ['1', '2', '3']);
  assert.equal(sent.filter((s) => s === apiRetryLine([5, 15])).length, 1, 'one line, before the second wait');
  assert.equal(sent.length, 2);
  // The retry typed the line in front, once, however many tries.
  sent.length = 0;
  await o.handle(dm('NOLOGINONCE carry on'));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes(RETRY_PREFACE), 'the retried text carries the check line');
  assert.equal(sent[0].split(RETRY_PREFACE).length, 2, 'once');
  assert.match(apiRetryLine([5, 15]), /^The AI service failed again\. Angelia tries your message again in 5 minutes, then 15 minutes\./);
  assert.match(apiRetryLine([1]), /again in 1 minute\./);
});

test('api_retry_minutes: [] tries nothing again', async (t) => {
  const { o, sent, logs } = setup(undefined as unknown as number, { api_retry_minutes: [] }); t.after(() => o.shutdown());
  await o.handle(dm('NOLOGINONCE once'));
  assert.deepEqual(sent, [LOGIN_LOST_LINE]);
  assert.ok(!logs.some((l) => l.startsWith('api error')));
});

test('/stop in a long wait of the ladder frees the chat within a second', async (t) => {
  const { o, sent, logs } = setup([20, 60_000]); t.after(() => o.shutdown());
  const turn = o.handle(dm('APIERR hello'));
  for (let n = 0; n < 50 && !logs.some((l) => /try 2 of 2/.test(l)); n++) await new Promise((r) => setTimeout(r, 50));
  const at = Date.now();
  await o.handle(dm('/stop'));
  await turn;
  assert.ok(Date.now() - at < 2500, 'the wait ended at the stop');
  assert.ok(sent.includes('Stopped.'));
  assert.ok(logs.some((l) => /api retry dropped key=telegram:1/.test(l)));
});

test('a restart during a retry wait cuts the turn: the next daemon tells the chat to send it again', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-apiretry-cut-'));
  const { o, logs } = setup([60_000], {}, dir); t.after(() => o.shutdown());
  const turn = o.handle(dm('APIERR hello'));
  for (let n = 0; n < 100 && !logs.some((l) => /try 1 of 1/.test(l)); n++) await new Promise((r) => setTimeout(r, 50));
  (o as unknown as { cutTurns(): void }).cutTurns();
  await turn;
  assert.deepEqual(takeCutTurns(dir), ['telegram:1']);
  assert.ok(logs.some((l) => /waiting to be tried again after an API error is cut/.test(l)));
});

test('Angelia\'s own posted lines and the retry\'s fixed preface stay marked when the turn runs again; a script\'s line stays a script\'s', async (t) => {
  const { o } = setup(); t.after(() => o.shutdown());
  await o.notify('telegram:1', 'back up', undefined, { ownLine: true });
  await o.notify('telegram:1', 'from a script', undefined, { source: 'job digest' });
  const items: [string, boolean][] = [];
  const priv = o as unknown as { addOrigin(key: string, x: { kind: string; own_lines?: true }): void };
  const add = priv.addOrigin.bind(o);
  priv.addOrigin = (key, x) => { items.push([x.kind, !!x.own_lines]); add(key, x); };
  await o.handle(dm('NOLOGINONCE what is new'));
  assert.deepEqual(items, [['job', false], ['turn', true], ['turn', true], ['job', false], ['turn', true]]);
});

test('a preface is a retry\'s own only when it holds nothing but the fixed lines', () => {
  assert.equal(fixedPreface(RETRY_PREFACE), true);
  assert.equal(fixedPreface(`${MCP_RETRY_PREFACE}\n\n${RETRY_PREFACE}`), true);
  assert.equal(fixedPreface(`${RETRY_PREFACE}\n\na handoff`), false);
  assert.equal(fixedPreface('a handoff'), false);
});
