import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { clockAt, codexUsage, claudeUsageWindow, readReset, rejectedReset, usageLine, withWindow, zonedEpoch } from '../src/core/limits.js';
import { parseCommand } from '../src/core/commands.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });

// 2026-12-01 10:00 in this host's zone.
const NOW = new Date(2026, 11, 1, 10, 0).getTime();

test('reset: an epoch after a bar, seconds or milliseconds', () => {
  const at = Math.floor(NOW / 1000) + 3600;
  assert.equal(readReset(`Claude AI usage limit reached|${at}`, NOW), at * 1000);
  assert.equal(readReset(`limit reached|${at * 1000}`, NOW), at * 1000);
});

test('reset: a time of day in this zone, tomorrow when already past', () => {
  assert.equal(readReset("You've hit your limit · resets 3pm", NOW), new Date(2026, 11, 1, 15, 0).getTime());
  assert.equal(readReset('5-hour limit reached ∙ resets 2:30am', NOW), new Date(2026, 11, 2, 2, 30).getTime());
  assert.equal(readReset('Usage limit. Try again at 13:45.', NOW), new Date(2026, 11, 1, 13, 45).getTime());
});

test('reset: a named zone is honoured', () => {
  const at = readReset("You've hit your limit · resets 3pm (Europe/London)", NOW)!;
  assert.equal(at, zonedEpoch(2026, 11, at > zonedEpoch(2026, 11, 1, 15, 0, 'Europe/London') ? 2 : 1, 15, 0, 'Europe/London'));
  assert.equal(new Date(zonedEpoch(2026, 6, 1, 15, 0, 'Europe/London')).toISOString(), '2026-07-01T14:00:00.000Z', 'summer time');
  assert.equal(new Date(zonedEpoch(2026, 11, 1, 15, 0, 'Asia/Jerusalem')).toISOString(), '2026-12-01T13:00:00.000Z');
});

test('reset: a date and a time', () => {
  assert.equal(readReset("You've hit your weekly limit · resets Dec 3, 9am", NOW), new Date(2026, 11, 3, 9, 0).getTime());
  assert.equal(readReset("You've hit your usage limit. Upgrade to Pro or try again at Dec 3rd, 2026 9:15 AM.", NOW), new Date(2026, 11, 3, 9, 15).getTime());
  assert.equal(readReset('limit · resets Jan 2 at 8pm', NOW), new Date(2027, 0, 2, 20, 0).getTime(), 'a date past by more than a day is next year');
});

test('reset: a span', () => {
  assert.equal(readReset('Rate limited. Try again in 5 minutes.', NOW), NOW + 5 * 60_000);
  assert.equal(readReset('Quota exceeded. Please retry in 23h13m5s.', NOW), NOW + (23 * 3600 + 13 * 60 + 5) * 1000);
  assert.equal(readReset('usage limit · resets in 2 hours 15 minutes', NOW), NOW + 135 * 60_000);
});

test('reset: none named, or a bare hour that could be anything', () => {
  assert.equal(readReset("You've reached your Fable limit. Switch to another model.", NOW), undefined);
  assert.equal(readReset('limit reached, resets 5', NOW), undefined);
});

test('clock: today, tomorrow, later', () => {
  assert.equal(clockAt(new Date(2026, 11, 1, 15, 5).getTime(), NOW), '15:05');
  assert.equal(clockAt(new Date(2026, 11, 2, 9, 0).getTime(), NOW), 'tomorrow 09:00');
  assert.match(clockAt(new Date(2026, 11, 4, 9, 0).getTime(), NOW), /^Fri 4 Dec 09:00$/);
});

test('usage: Claude Code rate_limit_event and Codex rateLimits', () => {
  const w = claudeUsageWindow({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.62, resetsAt: Math.floor(NOW / 1000) + 3600 } });
  assert.deepEqual(w, { name: '5-hour', usedPct: 62, resetsAt: NOW + 3600_000, status: 'allowed_warning' });
  assert.equal(claudeUsageWindow({ type: 'assistant' }), undefined);
  const u = withWindow(withWindow(undefined, w!, NOW), { name: '7-day', usedPct: 30 }, NOW);
  assert.equal(usageLine(u, NOW), 'Plan usage (as the CLI last said, 10:00): 5-hour 62%, resets 11:00 · 7-day 30%');
  const c = codexUsage({ rateLimits: { primary: { usedPercent: 41, windowDurationMins: 300, resetsAt: Math.floor(NOW / 1000) + 600 }, secondary: { usedPercent: 12, windowDurationMins: 10080 } } }, NOW)!;
  assert.deepEqual(c.windows, [{ name: '5-hour', usedPct: 41, resetsAt: NOW + 600_000 }, { name: '7-day', usedPct: 12 }]);
  assert.equal(codexUsage({}, NOW), undefined);
  assert.equal(codexUsage({ rateLimits: { primary: { usedPercent: 0.6, windowDurationMins: 300 } } }, NOW)!.windows[0].usedPct, 1, 'Codex gives a percent: 0.6 is under one percent, not 60');
  assert.equal(rejectedReset({ at: NOW, windows: [{ name: '5-hour', status: 'rejected', resetsAt: NOW + 5000 }] }, NOW), NOW + 5000);
});

test('/resend parses, with an optional word', () => {
  assert.deepEqual(parseCommand('/resend'), { name: 'resend' });
  assert.deepEqual(parseCommand('/resend off'), { name: 'resend', value: 'off' });
});

function rig(defaults: Record<string, unknown> = {}) {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000, ...defaults } });
  const sent: string[] = [], logs: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } },
    { stateDir: mkdtempSync(join(tmpdir(), 'angelia-limits-')), bins: { 'claude-code': FAKE }, log: (l) => logs.push(l), resendSlackMs: 0 });
  return { o, sent, logs };
}

test('a limit with its reset: the chat hears when it resets and gets the /resend offer; /status shows the usage', async (t) => {
  const { o, sent } = rig(); t.after(() => o.shutdown());
  await o.handle(dm('LIMITRESET'));
  const said = sent.at(-1)!;
  assert.match(said, /hit your limit/);
  assert.match(said, /The limit resets at (tomorrow )?\d\d:\d\d\./);
  assert.match(said, /\/model opus/);
  assert.match(said, /Send \/resend and Angelia sends your message again at/);
  await o.handle(dm('/status'));
  assert.match(sent.at(-1)!, /Plan usage \(as the CLI last said, [^)]+\): 5-hour 100%, resets [^·]+ · 7-day 31%, resets /);
});

test('limit_resend: false says the reset time and offers nothing', async (t) => {
  const { o, sent } = rig({ limit_resend: false }); t.after(() => o.shutdown());
  await o.handle(dm('LIMITRESET'));
  assert.match(sent.at(-1)!, /The limit resets at/);
  assert.doesNotMatch(sent.at(-1)!, /\/resend/);
  await o.handle(dm('/resend'));
  assert.match(sent.at(-1)!, /^Nothing to send again/);
});

test('/resend sends the stopped message again once at the reset; /resend off and /stop cancel it', async (t) => {
  const { o, sent, logs } = rig(); t.after(() => o.shutdown());
  const texts: string[] = [];
  let n = 0;
  const brain = {
    alive: true, lastUsedAt: 0, pendingPermissionCount: 0, version: '', profile: {}, session: { id: 'x', started: true },
    on() { return this; }, start() {}, kill() {}, async release() {}, async stop() {},
    hasPendingPermission: () => false, answerPermission: () => false,
    async *turn(text: string) {
      texts.push(text);
      if (n++ === 0) yield { kind: 'result', text: 'Usage limit reached. Try again in 1 second.', isError: true };
      else yield { kind: 'result', text: 'done now', isError: false };
    },
  };
  (o as unknown as { brains: Map<string, unknown> }).brains.set('telegram:1', brain);
  const put = () => (o as unknown as { brains: Map<string, unknown> }).brains.set('telegram:1', brain);
  await o.handle(dm('write the report'));
  assert.match(sent.at(-1)!, /Send \/resend/);
  put(); // a failed turn lets its brain go
  await o.handle(dm('/resend off'));
  assert.equal(sent.at(-1), 'Nothing was set to be sent again.');
  await o.handle(dm('/resend'));
  assert.match(sent.at(-1)!, /^Set: your message goes to the agent again at \d\d:\d\d, once/);
  await o.handle(dm('/resend'));
  assert.match(sent.at(-1)!, /^Already set/);
  await new Promise((r) => setTimeout(r, 1800));
  assert.equal(texts.length, 2, 'sent again once');
  assert.match(texts[1], /write the report$/);
  assert.ok(sent.includes('done now'), sent.join(' | '));
  assert.ok(logs.some((l) => l.startsWith('resend key=telegram:1')));

  // A second limit, then /stop: nothing goes again.
  n = 0;
  await o.handle(dm('again'));
  await o.handle(dm('/resend'));
  put();
  await o.handle(dm('/stop'));
  assert.match(sent.at(-1)!, /will not\.$/);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(texts.length, 3);
});

test('/resend is the owner\'s', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'whatsapp', chat: 'g@g.us', profile: 'a', owners: ['u1'], allow_from: ['*'] }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { whatsapp: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-limits-')), bins: { 'claude-code': FAKE } });
  t.after(() => o.shutdown());
  await o.handle({ platform: 'whatsapp', chat: 'g@g.us', sender: 'other', text: '/resend', isGroup: true, mentioned: true, media: [] });
  assert.equal(sent.at(-1), 'Only an owner of this chat can do that.');
});

test('reset: a few minutes of clock difference allowed; further back, or a date that does not exist, is no reset', () => {
  assert.equal(readReset(`limit reached|${Math.floor((NOW - 3 * 60_000) / 1000)}`, NOW), NOW - 3 * 60_000);
  assert.equal(readReset(`limit reached|${Math.floor((NOW - 30 * 60_000) / 1000)}`, NOW), undefined);
  assert.equal(readReset('limit · resets 9:58am', NOW), new Date(2026, 11, 1, 9, 58).getTime(), 'two minutes ago: today, not tomorrow');
  assert.equal(readReset('limit · resets Feb 30, 9am', NOW), undefined);
  assert.equal(readReset('try again at Dec 1st, 2025 9:15 AM', NOW), undefined, 'a year ago');
});

/** A chat on a fake brain whose turns answer `script` in order (text, isError), then "done". */
function scripted(script: { text: string; isError: boolean }[], defaults: Record<string, unknown> = {}) {
  const r = rig(defaults);
  let n = 0;
  const brain = {
    alive: true, lastUsedAt: 0, pendingPermissionCount: 0, version: '', profile: {}, session: { id: 'x', started: true },
    on() { return this; }, start() {}, kill() {}, async release() {}, async stop() {},
    hasPendingPermission: () => false, answerPermission: () => false,
    async *turn() { yield { kind: 'result', ...(script[n++] ?? { text: 'done', isError: false }) }; },
  };
  const put = () => (r.o as unknown as { brains: Map<string, unknown> }).brains.set('telegram:1', brain);
  put();
  return { ...r, put };
}

test('an answer that only reads like a limit (no error, no refused window) gets the reset time but no /resend', async (t) => {
  const r = scripted([{ text: 'Usage limit reached. Try again in 2 hours.', isError: false }]); t.after(() => r.o.shutdown());
  await r.o.handle(dm('hi'));
  assert.match(r.sent.at(-1)!, /The limit resets at/);
  assert.doesNotMatch(r.sent.at(-1)!, /\/resend/);
});

test('a /resend already set is kept through a second limit, and no new offer is made', async (t) => {
  const r = scripted([{ text: 'Usage limit reached. Try again in 2 hours.', isError: true }, { text: 'Usage limit reached. Try again in 5 hours.', isError: true }]); t.after(() => r.o.shutdown());
  await r.o.handle(dm('first'));
  r.put();
  await r.o.handle(dm('/resend'));
  assert.match(r.sent.at(-1)!, /^Set: /);
  const at = (r.o as unknown as { resends: Map<string, { at: number; i: Inbound }> }).resends.get('telegram:1')!;
  await r.o.handle(dm('second'));
  r.put();
  assert.doesNotMatch(r.sent.at(-1)!, /\/resend/, 'no new offer');
  const still = (r.o as unknown as { resends: Map<string, { at: number; i: Inbound; timer?: unknown }> }).resends.get('telegram:1')!;
  assert.equal(still.at, at.at);
  assert.equal(still.i.text, 'first');
  assert.ok(still.timer);
});

test('plan usage and a set /resend show in /status for owners only', async (t) => {
  const cfg = Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'whatsapp', chat: 'g@g.us', profile: 'a', owners: ['u1'], allow_from: ['*'] }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [];
  const o = new Orchestrator(cfg, { whatsapp: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-limits-')), bins: { 'claude-code': FAKE } });
  t.after(() => o.shutdown());
  const g = (sender: string, text: string): Inbound => ({ platform: 'whatsapp', chat: 'g@g.us', sender, text, isGroup: true, mentioned: true, media: [] });
  await o.handle(g('u1', 'LIMITRESET'));
  await o.handle(g('u1', '/status'));
  assert.match(sent.at(-1)!, /Plan usage/);
  await o.handle(g('other', '/status'));
  assert.doesNotMatch(sent.at(-1)!, /Plan usage/);
});

test('a set /resend is kept through a restart and set again; one whose reset passed over an hour ago is dropped and the chat told', async (t) => {
  const r = scripted([{ text: 'Usage limit reached. Try again in 2 hours.', isError: true }]); t.after(() => r.o.shutdown());
  const state = (r.o as unknown as { stateDir: string }).stateDir;
  await r.o.handle(dm('write the report'));
  await r.o.handle(dm('/resend'));
  const file = join(state, 'kept', 'resends.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const kept = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(kept.resends.length, 1);
  assert.equal(kept.resends[0].i.text, 'write the report');
  await r.o.beforeStop();
  await r.o.shutdown();
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).resends.length, 1, 'the stop keeps it for the next daemon');

  const next = rig(); t.after(() => next.o.shutdown());
  const again = new Orchestrator(Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } }), { telegram: { send: async (_c: string, text: string) => { next.sent.push(text); } } }, { stateDir: state, bins: { 'claude-code': FAKE } });
  t.after(() => again.shutdown());
  await again.restoreResends();
  const set = (again as unknown as { resends: Map<string, { timer?: unknown; i: Inbound }> }).resends.get('telegram:1');
  assert.ok(set?.timer, 'set again');
  assert.equal(set!.i.text, 'write the report');
  await again.handle(dm('/status'));
  assert.match(next.sent.at(-1)!, /Your message goes again at/);
  await again.handle(dm('/new'));
  assert.match(next.sent.at(-1)!, /^New session [0-9a-f]{8} started\. The message set to go again at the limit's reset will not\.$/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).resends, []);

  writeFileSync(file, JSON.stringify({ resends: [{ key: 'telegram:1', name: 'a', at: Date.now() - 2 * 3_600_000, i: dm('old one') }] }));
  const late = new Orchestrator(Config.parse({ profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } }), { telegram: { send: async (_c: string, text: string) => { next.sent.push(text); } } }, { stateDir: state, bins: { 'claude-code': FAKE } });
  t.after(() => late.shutdown());
  await late.restoreResends();
  assert.match(next.sent.at(-1)!, /^Angelia was not running when the usage limit reset at .*, so the message set to go again then was not sent\. Send it again if you still need it\.$/);
  assert.equal((late as unknown as { resends: Map<string, unknown> }).resends.size, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).resends, []);
});

test('the desk app\'s New and Stop cancel a set /resend; a timer that fires during the stop leaves it for the next daemon', async (t) => {
  const r = scripted([{ text: 'Usage limit reached. Try again in 2 hours.', isError: true }, { text: 'Usage limit reached. Try again in 2 hours.', isError: true }]); t.after(() => r.o.shutdown());
  const resends = () => (r.o as unknown as { resends: Map<string, { timer?: unknown }> }).resends;
  await r.o.handle(dm('one'));
  r.put();
  await r.o.handle(dm('/resend'));
  await r.o.appCommand('telegram:1', 'stop');
  assert.equal(resends().size, 0, 'Stop from the app');
  r.put();
  await r.o.handle(dm('two'));
  r.put();
  await r.o.handle(dm('/resend'));
  await r.o.appCommand('telegram:1', 'new');
  assert.equal(resends().size, 0, 'New from the app');
});

test('a /resend whose time comes as the daemon stops stays in the file', async (t) => {
  const r = rig(); t.after(() => r.o.shutdown());
  const state = (r.o as unknown as { stateDir: string }).stateDir;
  const file = join(state, 'kept', 'resends.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ resends: [{ key: 'telegram:1', name: 'a', at: Date.now() + 300, i: dm('later') }] }));
  await r.o.restoreResends();
  await r.o.beforeStop();
  await new Promise((res) => setTimeout(res, 700));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).resends.length, 1);
  assert.ok(r.logs.some((l) => l === 'resend left for the next daemon key=telegram:1: the daemon stops'), r.logs.join('\n'));
});

test('a kept /resend of another chat, or more than 7 days ahead, is not set again', async (t) => {
  const r = rig(); t.after(() => r.o.shutdown());
  const state = (r.o as unknown as { stateDir: string }).stateDir;
  const file = join(state, 'kept', 'resends.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ resends: [
    { key: 'telegram:1', name: 'a', at: Date.now() + 60_000, i: { ...dm('elsewhere'), chat: '2' } },
    { key: 'telegram:1', name: 'a', at: Date.now() + 8 * 86_400_000, i: dm('far') },
  ] }));
  await r.o.restoreResends();
  assert.equal((r.o as unknown as { resends: Map<string, unknown> }).resends.size, 0);
  assert.ok(r.logs.some((l) => l === 'resend not restored key=telegram:1: its message is not of that chat'));
  assert.ok(r.logs.some((l) => l === 'resend not restored key=telegram:1: its time is more than 7 days ahead'));
});
