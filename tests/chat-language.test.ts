import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { LINES, type LineTable } from '../src/core/lines.js';
import type { Inbound } from '../src/core/types.js';
import { asker } from './asker.js';

/**
 * The chat's own language in the permission exchange, the stall lines and the session commands: each call
 * site must use the table of the chat's profile. Telegram chat 1 is `language: he`, chat 2 is English; a line
 * built from the wrong table fails an exact comparison with the right one.
 */
const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const HE = 'telegram:1', EN = 'telegram:2', GROUP = 'whatsapp:g@g.us';
const A = 'aaaa1111-0000-4000-8000-000000000001', B = 'bbbb2222-0000-4000-8000-000000000002';
const ASK_A = { id: A, tool: 'Bash', preview: 'touch aaaa' }, ASK_B = { id: B, tool: 'Bash', preview: 'touch bbbb' };
const BOTH: [string, LineTable][] = [[HE, LINES.he], [EN, LINES.en]];

function rig(defaults: Record<string, unknown> = {}, opts: { stallTickMs?: number; bareAnswerMinMs?: number } = {}) {
  const cfg = Config.parse({
    profiles: { h: { cwd: here, language: 'he' }, e: { cwd: here } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'h' }, { platform: 'telegram', chat: 2, profile: 'e' }, { platform: 'whatsapp', chat: 'g@g.us', profile: 'h', mention: 'required', owners: ['u1'], allow_from: ['*'] }],
    defaults: { max_out_per_min: 1000, ...defaults },
  });
  const sent: Record<string, string[]> = { [HE]: [], [EN]: [], [GROUP]: [] };
  const via = (platform: string) => ({ send: async (chat: string, text: string) => { sent[`${platform}:${chat}`].push(text); return { id: `m${Math.random()}` }; } });
  const o = new Orchestrator(cfg, { telegram: via('telegram'), whatsapp: via('whatsapp') }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-chatlang-')), bins: { 'claude-code': FAKE }, log: () => {}, ...opts });
  return { o, sent };
}
const dm = (key: string, text: string): Inbound => ({ platform: 'telegram', chat: key.split(':')[1], sender: '1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [], at: Date.now() });
const MINUTE_AGO = new Date(Date.now() - 60_000).toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(5); }
}

test('a permission request and its timeout are in the chat\'s language', async (t) => {
  const { o, sent } = rig({ permission_timeout_minutes: 0.005 });
  t.after(() => o.shutdown());
  for (const [key, L] of BOTH) {
    await o.handle(dm(key, 'PERMWHY do it'));
    const [head] = sent[key][0].split('\n');
    const m = /^🔐 (\S+): (.*)$/.exec(head)!;
    const id = /([0-9a-f]{8})\)$/.exec(sent[key][0])![1];
    assert.equal(sent[key][0], L.permission(id, m[1], m[2]), key);
    assert.ok(sent[key].includes(L.permTimeout(id)), `${key}: ${sent[key].join(' | ')}`);
  }
  assert.notEqual(LINES.he.permTimeout('x'), LINES.en.permTimeout('x'));
});

test('a bare answer\'s receipt and "which one" are in the chat\'s language', async (t) => {
  const { o, sent } = rig({}, { bareAnswerMinMs: 40 });
  t.after(() => o.shutdown());
  for (const [key, L] of BOTH) {
    const f = asker(o, key);
    const lines = (...asks: { id: string; tool: string; preview: string }[]) => asks.map((a) => L.permission(a.id.slice(0, 8), a.tool, a.preview));
    // One open request: a bare answer takes it, and says which it took.
    const one = o.handle(dm(key, `ASK:${A}`));
    await until(() => sent[key].includes(lines(ASK_A)[0]), 'the request line');
    await sleep(80);
    await o.handle(dm(key, 'yes'));
    await one;
    assert.ok(sent[key].includes(L.answered(true, ASK_A)), `${key}: ${sent[key].join(' | ')}`);
    // Two open: which one?
    const two = o.handle(dm(key, `ASK:${A},${B}`));
    await until(() => f.turns.length === 2 && sent[key].includes(lines(ASK_B)[0]), 'both request lines');
    await o.handle(dm(key, 'yes'));
    assert.equal(sent[key].at(-1), L.whichOne([ASK_A, ASK_B]), key);
    f.end();
    await two;
  }
});

test('a print-mode turn that gives no output: the stall warning and the stall stop are in the chat\'s language', async (t) => {
  const { o, sent } = rig({ turn_stall_minutes: 0.03 }, { stallTickMs: 50 });
  t.after(() => o.shutdown());
  for (const [key, L] of BOTH) {
    await o.handle(dm(key, 'HANG forever'));
    assert.equal(sent[key][0], L.stall(0, 0.03), key);
    assert.equal(sent[key].at(-1), L.stallStop(0.03), key);
  }
});

test('/resume (no such session, a resumed one) and /new answer in the chat\'s language', async (t) => {
  const { o, sent } = rig();
  t.after(() => o.shutdown());
  for (const [key, L] of BOTH) {
    await o.handle(dm(key, '/resume 9'));
    assert.equal(sent[key].at(-1), L.noSession(), key);
    const old = o.map.startNew(key, 'old work');
    old.last_used_at = MINUTE_AGO; // the list sorts by last use: two sessions of one millisecond have no order
    o.map.startNew(key, 'newer work');
    await o.handle(dm(key, '/resume 2'));
    assert.equal(sent[key].at(-1), L.resumed(old.id.slice(0, 8), 'old work', false), key);
    await o.handle(dm(key, '/new'));
    assert.equal(sent[key].at(-1), L.newSession(o.map.getActive(key)!.id.slice(0, 8), false), key);
  }
});

test('/resume with no argument lists in the chat\'s language', async (t) => {
  const { o, sent } = rig();
  t.after(() => o.shutdown());
  for (const [key, L] of BOTH) {
    await o.handle(dm(key, '/resume'));
    assert.equal(sent[key].at(-1), L.resumeNone(), key);
    const first = o.map.startNew(key, 'first work');
    first.last_used_at = MINUTE_AGO; // as above
    const second = o.map.startNew(key, '');
    await o.handle(dm(key, '/resume'));
    const row = (n: number, id: string, active: boolean, label: string) => L.resumeRow(n, id.slice(0, 8), active, 0, '', label);
    assert.equal(sent[key].at(-1), [row(1, second.id, true, ''), row(2, first.id, false, 'first work')].join('\n'), key);
  }
  assert.match(sent[HE].at(-1)!, /סבבים/);
  assert.match(sent[EN].at(-1)!, /0 turns · \(no label\)/);
});

test('"yes <id>" from a member who is no owner is refused in the chat\'s language', async (t) => {
  const { o, sent } = rig({}, { bareAnswerMinMs: 0 });
  t.after(() => o.shutdown());
  const f = asker(o, GROUP);
  const grp = (text: string, sender: string): Inbound => ({ platform: 'whatsapp', chat: 'g@g.us', sender, text: `@bot ${text}`, isGroup: true, mentioned: true, botMentions: ['@bot'], media: [], at: Date.now() });
  const turn = o.handle(grp(`ASK:${A}`, 'u1'));
  await until(() => sent[GROUP].some((x) => x.includes('🔐')), 'the request line');
  await o.handle(grp('yes aaaa1111', 'intruder'));
  assert.equal(sent[GROUP].at(-1), LINES.he.notOwner());
  assert.deepEqual(f.answers, []);
  f.end();
  await turn;
});
