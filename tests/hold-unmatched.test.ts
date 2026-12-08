import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, configNotes } from '../src/instance/config/load.js';
import { writeAccepted } from '../src/instance/accepted.js';
import { arm, connectWiring } from '../src/instance/connect.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { HeldUnmatched, HELD_UNMATCHED_FILE } from '../src/core/session/held-unmatched.js';
import { KEPT_DIR } from '../src/core/session/kept-file.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const SECRET = 'my secret text 7731';

const dm = (sender: string, text: string, more: Partial<Inbound> = {}): Inbound => ({ platform: 'telegram', chat: '555', sender, text, isGroup: false, mentioned: false, media: [], ...more });
const grp = (sender: string, text: string, more: Partial<Inbound> = {}): Inbound => ({ platform: 'whatsapp', chat: 'new@g.us', sender, senderName: 'N', text, isGroup: true, mentioned: true, media: [], ...more });

/** A temp instance. `route555`: route telegram:555 (allow_from u1, u2). Never the real ~/.angelia. */
function instance(o: { hold?: number; route555?: boolean; dir?: string; unmatched?: string } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'angelia-hold-'));
  const inst = join(dir, 'instance'), agents = join(dir, 'agents'), folder = join(agents, 'recipes');
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(dir, 'a'), { recursive: true });
  writeFileSync(join(folder, 'CLAUDE.md'), '# recipes\n');
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, `profiles:
  a: {cwd: ${join(dir, 'a')}, bin: ${FAKE}}
  recipes: {cwd: ${folder}, bin: ${FAKE}}
routes:
  - {platform: telegram, chat: 1, profile: a}
${o.route555 ? '  - {platform: telegram, chat: 555, profile: recipes, owners: ["u1"], allow_from: ["u1", "u2"]}\n  - {platform: whatsapp, chat: new@g.us, profile: recipes, owners: ["u1"], allow_from: ["u1", "u2"]}\n' : ''}telegram: {}
whatsapp: {}
defaults: {unmatched: ${o.unmatched ?? 'drop'}, max_out_per_min: 1000${o.hold !== undefined ? `, hold_unmatched_minutes: ${o.hold}` : ''}}
onboard:
  owners: ["u1"]
  allow_from: ["u1", "u2"]
  folder: ${agents}
  profile: {bin: ${FAKE}}
`);
  const cfg = loadConfig(table);
  writeAccepted(cfg, inst);
  return { dir, inst, table, cfg };
}

function orch(t: { after(fn: () => unknown): void }, o: Parameters<typeof instance>[0] = {}) {
  const s = instance(o);
  const sent: { chat: string; text: string }[] = [];
  const logs: string[] = [];
  const sender = { send: async (chat: string, text: string) => { sent.push({ chat, text }); }, chatName: async () => 'Kitchen' };
  const orchestrator = new Orchestrator(s.cfg, { telegram: sender, whatsapp: sender }, {
    stateDir: s.inst, bins: { 'claude-code': FAKE }, log: (l) => logs.push(l), onboard: () => { throw new Error('stub onboarding'); },
    connect: connectWiring({ table: s.table, cfg: s.cfg, instance: s.inst, log: (l) => logs.push(l) }),
  });
  t.after(() => orchestrator.shutdown());
  return { ...s, o: orchestrator, sent, logs, file: join(s.inst, KEPT_DIR, HELD_UNMATCHED_FILE) };
}

async function until(f: () => boolean, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); }
}

const heldTexts = (file: string) => existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')).held as { i: Inbound }[]).map((e) => e.i.text) : [];

test('off by default: nothing is kept, the drop line has no held', async (t) => {
  const s = orch(t);
  assert.equal(s.cfg.defaults.hold_unmatched_minutes, 0);
  await s.o.handle(dm('u1', SECRET));
  assert.ok(!existsSync(s.file));
  assert.ok(s.logs.some((l) => l === 'drop key=telegram:555 reason=unmatched'), s.logs.join('\n'));
});

test('setting 0 deletes a store left by an earlier run', (t) => {
  const s = instance({ hold: 0 });
  const file = join(s.inst, KEPT_DIR, HELD_UNMATCHED_FILE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ held: [] }));
  const o = new Orchestrator(s.cfg, {}, { stateDir: s.inst, log: () => {} });
  t.after(() => o.shutdown());
  assert.ok(!existsSync(file));
});

test('kept: a DM is held (file mode 600, no text in the log), replayed at start once a route exists', async (t) => {
  const s = orch(t, { hold: 60 });
  await s.o.handle(dm('u2', SECRET));
  await s.o.handle(dm('u2', 'second'));
  assert.deepEqual(heldTexts(s.file), [SECRET, 'second']);
  assert.equal(statSync(s.file).mode & 0o777, 0o600);
  assert.ok(s.logs.some((l) => l === 'drop key=telegram:555 reason=unmatched held'), s.logs.join('\n'));
  // Restart with a route for the chat: same state folder, new table.
  const r = instance({ hold: 60, route555: true, dir: s.dir });
  const sent: string[] = [], logs: string[] = [];
  const o2 = new Orchestrator(r.cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: r.inst, bins: { 'claude-code': FAKE }, log: (l) => logs.push(l) });
  t.after(() => o2.shutdown());
  o2.replayHeld();
  await until(() => sent.length >= 2);
  assert.match(sent[0], new RegExp(`${SECRET}$`));
  assert.match(sent[1], /second$/);
  assert.ok(logs.includes('replayed key=telegram:555 n=2'), logs.join('\n'));
  assert.ok(!existsSync(s.file), 'handed over: removed from the store');
  for (const l of [...s.logs, ...logs]) assert.ok(!l.includes(SECRET), `text in the log: ${l}`);
});

test('gates still apply on replay: a group sender not in allow_from is dropped, not held again', async (t) => {
  const s = orch(t, { hold: 60 });
  await s.o.handle(grp('stranger', SECRET));
  assert.deepEqual(heldTexts(s.file), [SECRET]);
  const r = instance({ hold: 60, route555: true, dir: s.dir });
  const sent: string[] = [], logs: string[] = [];
  const o2 = new Orchestrator(r.cfg, { whatsapp: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir: r.inst, bins: { 'claude-code': FAKE }, log: (l) => logs.push(l) });
  t.after(() => o2.shutdown());
  o2.replayHeld();
  await until(() => logs.some((l) => l.startsWith('drop key=whatsapp:new@g.us reason=sender sender=stranger')));
  assert.ok(!logs.some((l) => l.includes(' held')));
  assert.ok(!existsSync(s.file));
  o2.replayHeld();
  assert.equal(sent.length, 0);
  assert.equal(logs.filter((l) => l.startsWith('replayed')).length, 1);
});

test('live: a group mention is held, a group message with no mention is not; both replay paths after a connect on join', async (t) => {
  const s = orch(t, { hold: 60 });
  await s.o.handle(grp('u2', 'not to the bot', { mentioned: false }));
  assert.ok(!existsSync(s.file), 'a group with no mention is not held');
  assert.ok(s.logs.includes('drop key=whatsapp:new@g.us reason=unmatched'));
  await s.o.handle(grp('u2', 'first'));
  await s.o.handle(grp('u3', 'not allowed'));
  await s.o.handle(grp('u2', 'second'));
  assert.deepEqual(heldTexts(s.file), ['first', 'not allowed', 'second']);
  arm(s.inst, { profile: 'recipes', platform: 'whatsapp' });
  await s.o.joined('whatsapp', 'new@g.us', ['u1'], Date.now());
  await until(() => s.sent.length >= 2 && s.logs.some((l) => l.includes('reason=sender sender=u3')));
  assert.match(s.sent[0].text, /first$/);
  assert.match(s.sent[1].text, /second$/);
  assert.equal(s.sent.length, 2);
  assert.ok(s.logs.includes('replayed key=whatsapp:new@g.us n=3'), s.logs.join('\n'));
  assert.ok(!existsSync(s.file));
});

test('unmatched: onboard, a non-owner is held with the drop line marked', async (t) => {
  const s = orch(t, { hold: 60, unmatched: 'onboard' });
  await s.o.handle(dm('u2', 'hello'));
  assert.ok(s.logs.includes('drop key=telegram:555 reason=unmatched-not-owner sender=u2 held'), s.logs.join('\n'));
  await s.o.handle(grp('u1', 'owner, no mention', { mentioned: false }));
  assert.ok(s.logs.includes('drop key=whatsapp:new@g.us reason=unmatched-not-mentioned'));
  assert.deepEqual(heldTexts(s.file), ['hello']);
});

test('store: caps of 5 per chat and 200 in all, oldest go first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-hold-'));
  const h = new HeldUnmatched(dir, 60, () => {});
  for (let n = 0; n < 7; n++) h.hold('telegram:555', dm('u', `m${n}`));
  for (let n = 0; n < 250; n++) h.hold(`telegram:${1000 + n}`, dm('u', `x${n}`, { chat: String(1000 + n) }));
  assert.equal(h.size, 200);
  const all = h.take(() => true).map((e) => e.i.text);
  assert.equal(all.length, 200);
  assert.ok(!all.some((x) => x.startsWith('m')), 'the oldest (chat 555) went first');
  assert.equal(all[0], 'x50');
  const h2 = new HeldUnmatched(mkdtempSync(join(tmpdir(), 'angelia-hold-')), 60, () => {});
  for (let n = 0; n < 7; n++) h2.hold('telegram:555', dm('u', `m${n}`));
  assert.deepEqual(h2.take(() => true).map((e) => e.i.text), ['m2', 'm3', 'm4', 'm5', 'm6']);
});

test('store: expiry by receive time, on load and on write; survives a restart; only routed chats are taken', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-hold-'));
  let now = 1_000_000_000;
  const h = new HeldUnmatched(dir, 10, () => {}, () => now);
  h.hold('telegram:1', dm('u', 'old', { chat: '1' }));
  now += 6 * 60_000;
  h.hold('telegram:2', dm('u', 'mid', { chat: '2' }));
  h.hold('telegram:3', dm('u', 'other', { chat: '3' }));
  // Restart: read back.
  const h2 = new HeldUnmatched(dir, 10, () => {}, () => now);
  assert.equal(h2.size, 3);
  assert.ok(h2.take(() => false).length === 0);
  now += 5 * 60_000; // 'old' is 11 minutes old
  const h3 = new HeldUnmatched(dir, 10, () => {}, () => now);
  assert.equal(h3.size, 2, 'expired on load');
  const got = h3.take((i) => i.chat === '2');
  assert.deepEqual(got.map((e) => e.i.text), ['mid']);
  assert.ok(h3.fromDisk(got[0]));
  now += 10 * 60_000;
  h3.hold('telegram:4', dm('u', 'new', { chat: '4' }));
  const file = join(dir, KEPT_DIR, HELD_UNMATCHED_FILE);
  assert.deepEqual(heldTexts(file), ['new'], 'expired on write');
});

test('media refs are kept as paths; a file gone by replay is noted as missing', async (t) => {
  const s = orch(t, { hold: 60 });
  const pic = join(s.dir, 'pic.jpg');
  writeFileSync(pic, 'x');
  await s.o.handle(dm('u2', 'with a file', { media: [pic, join(s.dir, 'gone.jpg')] }));
  const kept = JSON.parse(readFileSync(s.file, 'utf8')).held[0].i;
  assert.deepEqual(kept.media, [pic, join(s.dir, 'gone.jpg')]);
  const r = instance({ hold: 60, route555: true, dir: s.dir });
  const logs: string[] = [];
  const o2 = new Orchestrator(r.cfg, { telegram: { send: async () => {} } }, { stateDir: r.inst, bins: { 'claude-code': FAKE }, log: (l) => logs.push(l) });
  t.after(() => o2.shutdown());
  o2.replayHeld();
  assert.ok(logs.includes('replayed key=telegram:555: 1 media file(s) missing'), logs.join('\n'));
});

test('check-config notes the setting when on', () => {
  assert.ok(configNotes(instance({ hold: 30 }).cfg).some((l) => l.startsWith('defaults.hold_unmatched_minutes: 30')));
  assert.ok(!configNotes(instance().cfg).some((l) => l.includes('hold_unmatched')));
});
