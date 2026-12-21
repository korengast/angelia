import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NoticeBook, NoticeError, parseTargets, previewLine, reportLine, expiredLine, type Notice } from '../src/core/notices.js';

const file = () => join(mkdtempSync(join(tmpdir(), 'notices-')), 'notify.jsonl');
const mk = (f: string, o: Partial<ConstructorParameters<typeof NoticeBook>[0]> = {}) =>
  new NoticeBook({ file: f, dailyCap: 30, gapMs: 0, approveMs: 60_000, onExpire: () => {}, ...o });
const req = (n = 1, chat = 'c1') => ({
  chat, profile: 'p', requester: 'u1', text: 'hello secret',
  targets: parseTargets(Array.from({ length: n }, (_, i) => `whatsapp:97252123456${i}`), false, 30),
});

test('parseTargets: phone, group, refusals', () => {
  assert.equal(parseTargets(['whatsapp:15551234567'], false, 30)[0].jid, '15551234567@s.whatsapp.net');
  assert.equal(parseTargets(['whatsapp:120363000000000001@g.us'], true, 30)[0].group, true);
  for (const bad of ['whatsapp:0521234567', 'whatsapp:+972 52', 'telegram:1', 'whatsapp:12', '']) {
    assert.throws(() => parseTargets([bad], true, 30), (e: NoticeError) => e.status === 400);
  }
  for (const bad of ['whatsapp:0521234567', 'whatsapp:+972 52'])
    assert.throws(() => parseTargets([bad], true, 30), /whatsapp:9725/);
  assert.throws(() => parseTargets(['whatsapp:120363000000000001@g.us'], false, 30), /group/);
  assert.throws(() => parseTargets(Array(31).fill('whatsapp:15551234567'), false, 30), /30/);
});

test('answer: only the requester; group needs reply or id; DM takes bare', () => {
  const b = mk(file());
  const n = b.open(req());
  assert.match(n.id, /^[0-9a-f]{8}$/);
  assert.match(n.id, /\d/);
  b.markLine(n.id, 'm1');
  assert.equal(b.answer('c1', { sender: 'other', isGroup: false, bare: true }), undefined);
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: false, id: 'zzzz', bare: false }), undefined);
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: true, bare: true }), undefined);
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: true, replyTo: 'x', bare: false }), undefined);
  assert.equal(b.waitingIn('c1')?.id, n.id);
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: true, replyTo: 'm1', bare: false })?.id, n.id);
  assert.equal(b.waitingIn('c1'), undefined);
  const n2 = b.open(req());
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: true, id: n2.id, bare: false })?.id, n2.id);
  const n3 = b.open(req());
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: false, bare: true })?.id, n3.id);
  const n4 = b.open(req());
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: false, id: n4.id, bare: false })?.id, n4.id);
});

test('one waiting request per chat; cap counts targets; expiry calls onExpire', async () => {
  const expired: Notice[] = [];
  const b = mk(file(), { dailyCap: 5, approveMs: 20, onExpire: (n) => expired.push(n) });
  const n = b.open(req(2));
  assert.throws(() => b.open(req()), (e: NoticeError) => e.status === 429);
  assert.throws(() => b.open(req(4, 'c2')), (e: NoticeError) => e.status === 429);
  b.open(req(3, 'c2'));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(expired.length, 2);
  assert.equal(expired[0].id, n.id);
  assert.equal(b.waitingIn('c1'), undefined);
});

test('dispatch: gap between sends across two requests', async () => {
  const b = mk(file(), { gapMs: 40, dailyCap: 3 });
  const times: number[] = [];
  const send = async () => { times.push(Date.now()); return 'sent' as const; };
  const n1 = b.open(req(1, 'c1'));
  const n2 = b.open(req(2, 'c2'));
  await b.dispatch(n1, send);
  const res = await b.dispatch(n2, send);
  assert.equal(times.length, 3);
  assert.ok(times[1] - times[0] >= 35 && times[2] - times[1] >= 35);
  assert.deepEqual(res.map((r) => r.status), ['sent', 'sent']);
  assert.equal(b.sentToday(), 3);
});

test('cap: targets of requests waiting or being sent are held; no, expiry and release give them back', async () => {
  const b = mk(file(), { dailyCap: 3, approveMs: 30 });
  const n1 = b.open(req(2, 'c1'));
  assert.throws(() => b.open(req(2, 'c2')), (e: NoticeError) => e.status === 429 && /daily cap of 3/.test(e.message), 'two held + two > 3');
  b.cancel(n1);
  const n2 = b.open(req(2, 'c2'));
  b.release(n2);
  b.open(req(3, 'c3')); // expires below
  await new Promise((r) => setTimeout(r, 60));
  const n4 = b.open(req(2, 'c4'));
  assert.equal(b.answer('c4', { sender: 'u1', isGroup: false, bare: true }), n4);
  assert.throws(() => b.open(req(2, 'c5')), (e: NoticeError) => e.status === 429, 'answered, not yet sent: still held');
  let go!: () => void;
  const gate = new Promise<void>((r) => { go = r; });
  const sends = b.dispatch(n4, async () => { await gate; return 'sent'; });
  await new Promise((r) => setTimeout(r, 10));
  assert.throws(() => b.open(req(2, 'c5')), (e: NoticeError) => e.status === 429, 'a send in flight still holds its target');
  go();
  await sends;
  assert.equal(b.sentToday(), 2);
  b.open(req(1, 'c5'));
  assert.throws(() => b.open(req(1, 'c6')), (e: NoticeError) => e.status === 429, 'sent ones count, as the held one does');
});

test("ledger: a new book reads today's count from the file; no text in it; mode 600", async () => {
  const f = file();
  const b = mk(f);
  await b.dispatch(b.open(req(2)), async () => 'sent');
  assert.equal(mk(f).sentToday(), 2);
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.ok(!readFileSync(f, 'utf8').includes('hello secret'));
  assert.equal(mk(f).list(1).length, 1);
});

test('ledger: yesterday does not count', async () => {
  const f = file();
  let t = new Date(2026, 0, 5, 12).getTime();
  const b = mk(f, { now: () => t });
  await b.dispatch(b.open(req(2)), async () => 'sent');
  t += 24 * 3600_000;
  assert.equal(mk(f, { now: () => t }).sentToday(), 0);
});

test('dispatch interrupted: rows already appended count after restart', async () => {
  const f = file();
  const b = mk(f);
  const n = b.open(req(3));
  let calls = 0;
  void b.dispatch(n, () => (++calls === 1 ? Promise.resolve('sent') : new Promise(() => {})));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 2);
  assert.equal(mk(f).sentToday(), 1);
});

test('copy', () => {
  const b = mk(file(), { approveMs: 600_000 });
  const n = b.open({ ...req(1), targets: [...parseTargets(['whatsapp:15551234567'], false, 30), ...parseTargets(['whatsapp:120363000000000002@g.us'], true, 30)] });
  n.targets[0].name = 'Dana';
  assert.equal(previewLine(n, 600_000, 'dm'), `📨 Notification ${n.id} to Dana (+15551234567), 120363000000000002@g.us:\n"hello secret"\nReply yes to send, or no to cancel. It expires in 10 minutes.`);
  assert.equal(previewLine(n, 600_000, 'group'), `📨 Notification ${n.id} to Dana (+15551234567), 120363000000000002@g.us:\n"hello secret"\nReply to this message with yes to send or no to cancel, or write yes ${n.id} or no ${n.id}. It expires in 10 minutes.`);
  assert.equal(previewLine(n, 600_000, 'tag'), `📨 Notification ${n.id} to Dana (+15551234567), 120363000000000002@g.us:\n"hello secret"\nReply to this message with yes to send or no to cancel, or tag me and write yes ${n.id} or no ${n.id}. It expires in 10 minutes.`);
  assert.match(previewLine(n, 20_000, 'dm'), /It expires in 1 minutes\.$/);
  assert.equal(expiredLine(n), `📨 Notification ${n.id} expired with no answer. Nothing was sent.`);
  assert.equal(reportLine(n, [{ target: n.targets[0], status: 'sent' }, { target: n.targets[1], status: 'failed', error: 'boom' }]),
    `📨 Notification ${n.id}: sent to 1 of 2. Dana: sent. 120363000000000002@g.us: failed (boom).`);
});

test('copy: a named group shows its id too, so a wrong name cannot hide a wrong group', () => {
  const b = mk(file(), { approveMs: 600_000 });
  const n = b.open({ ...req(1), targets: parseTargets(['whatsapp:120363000000000002@g.us'], true, 30) });
  n.targets[0].name = 'Course 33';
  assert.equal(previewLine(n, 600_000, 'dm'), `📨 Notification ${n.id} to Course 33 (120363000000000002):\n"hello secret"\nReply yes to send, or no to cancel. It expires in 10 minutes.`);
  assert.equal(reportLine(n, [{ target: n.targets[0], status: 'acked' }]), `📨 Notification ${n.id}: sent to 1 of 1. Course 33 (120363000000000002): acked.`);
});

test('two dispatches at once: gap between every pair', async () => {
  const b = mk(file(), { gapMs: 40, dailyCap: 4 });
  const times: number[] = [];
  const send = async () => { times.push(Date.now()); return 'sent' as const; };
  const n1 = b.open(req(2, 'c1'));
  const n2 = b.open(req(2, 'c2'));
  const [r1, r2] = await Promise.all([b.dispatch(n1, send), b.dispatch(n2, send)]);
  assert.equal(times.length, 4);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 35);
  assert.deepEqual([...r1, ...r2].map((r) => r.status), ['sent', 'sent', 'sent', 'sent']);
  assert.equal(b.sentToday(), 4);
});

test('ledger: a no and an expired request get a row, not counted', async () => {
  const f = file();
  const b = mk(f, { approveMs: 20 });
  const n = b.open(req(2, 'c1'));
  b.open(req(1, 'c2'));
  b.answer('c1', { sender: 'u1', isGroup: false, bare: true });
  b.cancel(n);
  await new Promise((r) => setTimeout(r, 60));
  const rows = b.list(10);
  assert.deepEqual(rows.map((r) => r.answer), ['no', 'expired']);
  assert.deepEqual(rows[0].targets?.length, 2);
  assert.equal(rows[1].target, undefined);
  assert.equal(b.sentToday(), 0);
  assert.equal(mk(f).sentToday(), 0);
  assert.ok(!readFileSync(f, 'utf8').includes('hello secret'));
});

test('open: 429 past the cap', () => {
  const b = mk(file(), { dailyCap: 2 });
  assert.throws(() => b.open(req(3)), (e: NoticeError) => e.status === 429 && /daily cap of 2/.test(e.message));
  b.open(req(2));
});

test('ledger: a failed preview is a failed row, not no; not counted', () => {
  const b = mk(file());
  const n = b.open(req(2));
  b.cancel(n, 'failed');
  assert.equal(b.waitingIn('c1'), undefined);
  assert.deepEqual(b.list(5).map((r) => [r.answer, r.targets?.length]), [['failed', 2]]);
  assert.equal(b.sentToday(), 0);
});

test('ledger write fails: logged; the expired line and every send and the result still come', async () => {
  const logs: string[] = [];
  const expired: Notice[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'notices-'));
  const b = mk(join(dir, 'no', 'such', 'dir', 'notify.jsonl'), { approveMs: 20, onExpire: (n) => expired.push(n), log: (l) => logs.push(l) });
  b.open(req(1, 'c2'));
  const n = b.open(req(2));
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: false, bare: true }), n);
  const sent: string[] = [];
  const res = await b.dispatch(n, async (t) => { sent.push(t.key); return 'sent'; });
  assert.deepEqual(res.map((r) => r.status), ['sent', 'sent']);
  assert.equal(sent.length, 2);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(expired.length, 1);
  assert.ok(logs.filter((l) => /ledger write failed/.test(l)).length >= 3, logs.join(' | '));
});

test('gap: a new book waits from the newest send row, so a restart keeps the gap', async () => {
  const f = file();
  const a = mk(f);
  await a.dispatch(a.open(req(1)), async () => 'sent');
  const b = mk(f, { gapMs: 60 });
  const start = Date.now();
  let at = 0;
  await b.dispatch(b.open(req(1)), async () => { at = Date.now(); return 'sent'; });
  assert.ok(at - start >= 40, `waited ${at - start} ms`);
});
