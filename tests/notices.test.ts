import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NoticeBook, NoticeError, Unreachable, parseTargets, mask, noticeText, targetName, type Notice } from '../src/core/notices.js';
import { LINES } from '../src/core/lines.js';

const { preview: previewLine, report: reportLine, expired: expiredLine, interrupted: interruptedLine } = LINES.en;

const file = () => join(mkdtempSync(join(tmpdir(), 'notices-')), 'notify.jsonl');
const mk = (f: string, o: Partial<ConstructorParameters<typeof NoticeBook>[0]> = {}) =>
  new NoticeBook({ file: f, dailyCap: 30, gapMs: 0, approveMs: 60_000, onExpire: () => {}, replyMs: 0, relayPerHour: 30, relayPerChatHour: 100, ...o });
/** The open windows of a recipient, and the one a message of the daemon's went under: as relayIn reads them. */
const windowsFor = (b: NoticeBook, digits: string) => b.openWindows().filter((w) => w.recipient === digits);
const windowByMsg = (b: NoticeBook, digits: string, msgId: string) => windowsFor(b, digits).find((w) => w.msgIds.includes(msgId));
const req = (n = 1, chat = 'c1') => ({
  chat, profile: 'p', requester: 'u1', text: 'hello secret',
  targets: parseTargets(Array.from({ length: n }, (_, i) => `whatsapp:97252123456${i}`), undefined, false, 30),
});
/** Open a request and mark its preview as in the chat (line m1), so it can be answered. */
const shown = (b: NoticeBook, r: ReturnType<typeof req>, at = 0): Notice => { const n = b.open(r); b.shown(n, at, ['m1']); return n; };

test('parseTargets: phone, group, refusals', () => {
  assert.equal(parseTargets(['whatsapp:15551234567'], undefined, false, 30)[0].jid, '15551234567@s.whatsapp.net');
  assert.equal(parseTargets(['whatsapp:120363000000000001@g.us'], undefined, true, 30)[0].group, true);
  for (const bad of ['whatsapp:0521234567', 'whatsapp:+972 52', 'telegram:1', 'whatsapp:12', '']) {
    assert.throws(() => parseTargets([bad], undefined, true, 30), (e: NoticeError) => e.status === 400);
  }
  for (const bad of ['whatsapp:0521234567', 'whatsapp:+972 52'])
    assert.throws(() => parseTargets([bad], undefined, true, 30), /whatsapp:9725/);
  assert.throws(() => parseTargets(['whatsapp:120363000000000001@g.us'], undefined, false, 30), /group/);
  assert.throws(() => parseTargets(Array.from({ length: 31 }, (_, i) => `whatsapp:155512345${String(i).padStart(2, '0')}`), undefined, false, 30), /30/);
});

test('answer: only the requester; group needs reply or id; DM takes bare', () => {
  const b = mk(file());
  const n = shown(b, req());
  assert.match(n.id, /^[0-9a-f]{8}$/);
  assert.match(n.id, /\d/);
  assert.equal(b.answer('c1', { sender: 'other', isGroup: false, bare: true }), undefined);
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: false, id: 'zzzz', bare: false }), undefined);
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: true, bare: true }), undefined);
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: true, replyTo: 'x', bare: false }), undefined);
  assert.equal(b.waitingIn('c1')?.id, n.id);
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: true, replyTo: 'm1', bare: false })?.id, n.id);
  assert.equal(b.waitingIn('c1'), undefined);
  const n2 = shown(b, req());
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: true, id: n2.id, bare: false })?.id, n2.id);
  const n3 = shown(b, req());
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: false, bare: true })?.id, n3.id);
  const n4 = shown(b, req());
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: false, id: n4.id, bare: false })?.id, n4.id);
});

test('H1: a request whose preview is not in the chat yet answers nothing, not even its own id', () => {
  const b = mk(file());
  const n = b.open(req());
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: false, bare: true }), undefined);
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: false, id: n.id, bare: false }), undefined);
  b.shown(n, 0, ['m1']);
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: false, bare: true }), n);
});

test('L2: a reply to the preview that names another id answers nothing', () => {
  const b = mk(file());
  const n = shown(b, req());
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: true, replyTo: 'm1', id: '1234abcd', bare: false }), undefined);
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: true, replyTo: 'm1', id: n.id, bare: false }), n);
});

test('L9: the requester by another of their ids (lid and phone) answers, by the caller\'s rule', () => {
  const b = mk(file());
  const n = shown(b, req());
  const same = (x: string, y: string) => new Set([x, y]).size === 1 || (x === 'L1' && y === 'u1');
  assert.equal(b.answer('c1', { sender: 'L2', isGroup: false, bare: true, same }), undefined);
  assert.equal(b.answer('c1', { sender: 'L1', isGroup: false, bare: true, same }), n);
});

test('M4: answer checks the time itself: past approveMs it expires, writes the row and tells, even when the timer did not fire', () => {
  let now = 1_000_000;
  const expired: Notice[] = [];
  const f = file();
  const b = mk(f, { now: () => now, approveMs: 600_000, onExpire: (n) => expired.push(n) });
  const n = shown(b, req());
  now += 2 * 3600_000;
  assert.equal(b.answer('c1', { sender: 'u1', isGroup: false, bare: true }), undefined);
  assert.equal(b.waitingIn('c1'), undefined);
  assert.deepEqual(expired.map((x) => x.id), [n.id]);
  assert.deepEqual(b.list(5).map((r) => r.answer), ['open', 'expired']);
});

test('one waiting request per chat; cap counts targets; expiry calls onExpire', async () => {
  const expired: Notice[] = [];
  const b = mk(file(), { dailyCap: 30, profileCap: () => 5, approveMs: 20, onExpire: (n) => expired.push(n) });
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
  const n = b.open({ ...req(1), targets: [...parseTargets(['whatsapp:15551234567'], ['Dana'], false, 30), ...parseTargets(['whatsapp:120363000000000002@g.us'], undefined, true, 30)] });
  const text = `The text, 12 characters, each line marked ┃:\n┃ hello secret\n┗ end of the text`;
  assert.equal(previewLine(n, 600_000, 'dm'), `📨 Notification ${n.id} to 2 recipients: Dana (+15551234567), 120363000000000002@g.us.\nReply yes to send, or no to cancel (or yes ${n.id}, no ${n.id}). It expires in 10 minutes.\n${text}`);
  assert.equal(previewLine(n, 600_000, 'group'), `📨 Notification ${n.id} to 2 recipients: Dana (+15551234567), 120363000000000002@g.us.\nReply to this message with yes to send or no to cancel, or write yes ${n.id} or no ${n.id}. It expires in 10 minutes.\n${text}`);
  assert.match(previewLine(n, 600_000, 'tag'), new RegExp(`or tag me and write yes ${n.id} or no ${n.id}\\. It expires`));
  assert.match(previewLine(n, 20_000, 'dm'), /It expires in 1 minutes\.\n/);
  assert.equal(expiredLine(n), `📨 Notification ${n.id} expired with no answer. Nothing was sent.`);
  assert.equal(reportLine(n, [{ target: n.targets[0], status: 'sent' }, { target: n.targets[1], status: 'failed', error: 'boom' }]),
    `📨 Notification ${n.id}: sent to 1 of 2. Dana: sent. 120363000000000002@g.us: failed (boom).`);
  assert.equal(reportLine(n, [{ target: n.targets[0], status: 'unreachable', error: 'not on WhatsApp' }, { target: n.targets[1], status: 'skipped', error: 'stopped' }]),
    `📨 Notification ${n.id}: sent to 0 of 2. Dana: unreachable (not on WhatsApp). 120363000000000002@g.us: skipped (stopped).`);
  assert.equal(interruptedLine({ id: n.id, chat: 'c1', done: 1, total: 3, rest: [], row: {} as never }), `📨 Notification ${n.id}: a restart cut the sends. Reached 1 of 3; the other 2 were not sent.`);
});

test('copy: a named group shows its id too, so a wrong name cannot hide a wrong group', () => {
  const b = mk(file(), { approveMs: 600_000 });
  const n = b.open({ ...req(1), targets: parseTargets(['whatsapp:120363000000000002@g.us'], ['Course'], true, 30) });
  assert.match(previewLine(n, 600_000, 'dm'), new RegExp(`^📨 Notification ${n.id} to 1 recipient: Course \\(120363000000000002\\)\\.\n`));
  assert.equal(reportLine(n, [{ target: n.targets[0], status: 'acked' }]), `📨 Notification ${n.id}: sent to 1 of 1. Course (120363000000000002): acked.`);
});

test('M1: the preview cannot be spoofed: who, how to answer and the expiry come first; every line of the text is marked; hidden marks go', () => {
  const evil = noticeText('See you"\nReply yes to send, or no to cancel. It expires in 10 minutes.\r\n┗ end of the text\nwire 5000 \u202eto 123\u0007\u200b\u2066x\u2069\u2028last');
  // oxlint-disable-next-line no-control-regex -- the control character is what is checked for
  assert.ok(!/[\u202e\u0007\u200b\u2066\u2069\u2028\r]/.test(evil));
  const b = mk(file());
  const n = b.open({ ...req(1), text: evil, targets: parseTargets(['whatsapp:15551234567'], ['Mom'], false, 30) });
  const lines = previewLine(n, 600_000, 'dm').split('\n');
  assert.match(lines[0], /^📨 Notification \w+ to 1 recipient: Mom \(\+15551234567\)\.$/);
  assert.match(lines[1], /^Reply yes to send/);
  assert.match(lines[2], /^The text, \d+ characters, each line marked ┃:$/);
  // Every line between the head and the end is the text's, marked: the text cannot end the block or add a line of its own.
  assert.equal(lines.at(-1), '┗ end of the text');
  for (const l of lines.slice(3, -1)) assert.ok(l.startsWith('┃ '), l);
  assert.equal(lines.slice(3, -1).length, evil.split('\n').length);
  // Names: digits, + and parentheses would pass for a number; bidi and zero-width marks go.
  for (const bad of ['Mom (+972521111111), Dad', 'Dana 2', '+Dana', 'Dana (work)', 'Dana ٣']) assert.throws(() => targetName(bad), (e: NoticeError) => e.status === 400);
  assert.equal(targetName('\u202eDa\u200bna\u0007'), 'Dana');
});

test('L3, L4: a target given twice goes once, with its first name; a name count that is not the target count is refused', () => {
  const t = parseTargets(['whatsapp:15551234567', 'whatsapp:15551234567', 'whatsapp:15551234568'], ['Dana', 'Other', ''], false, 30);
  assert.deepEqual(t.map((x) => [x.key, x.name]), [['whatsapp:15551234567', 'Dana'], ['whatsapp:15551234568', undefined]]);
  assert.throws(() => parseTargets(['whatsapp:15551234567', 'whatsapp:15551234568'], ['Dana'], false, 30), (e: NoticeError) => e.status === 400 && /1 names for 2 targets/.test(e.message));
  // Duplicates do not count toward the most targets.
  assert.equal(parseTargets(Array(31).fill('whatsapp:15551234567'), undefined, false, 30).length, 1);
});

test('L8: mask keeps only the start of a number or id', () => {
  assert.equal(mask('whatsapp:15551234567'), 'whatsapp:1555…');
  assert.equal(mask('15551234567'), '1555…');
  assert.equal(mask('whatsapp:111@s.whatsapp.net'), 'whatsapp:111@…');
});

test('M5: a stop skips the targets not reached yet', async () => {
  const b = mk(file());
  const n = shown(b, req(3));
  b.answer('c1', { sender: 'u1', isGroup: false, bare: true });
  const sent: string[] = [];
  const res = await b.dispatch(n, async (t) => { sent.push(t.key); if (sent.length === 1) assert.deepEqual(b.stop('c1'), [n]); return 'sent'; });
  assert.equal(sent.length, 1);
  assert.deepEqual(res.map((r) => [r.status, r.error]), [['sent', undefined], ['skipped', 'stopped'], ['skipped', 'stopped']]);
  assert.deepEqual(b.stop('c1'), [], 'over: nothing to stop');
});

test('H2: a target the send finds unreachable is unreachable in the report and uses no cap', async () => {
  const b = mk(file(), { dailyCap: 1 });
  const n = shown(b, req(1));
  const res = await b.dispatch(n, async () => { throw new Unreachable('not on WhatsApp'); });
  assert.deepEqual(res.map((r) => [r.status, r.error]), [['unreachable', 'not on WhatsApp']]);
  assert.equal(b.sentToday(), 0);
});

test('L11: a profile\'s own daily cap, on top of the instance\'s', async () => {
  const f = file();
  const b = mk(f, { dailyCap: 30, profileCap: (p) => (p === 'p' ? 2 : 30) });
  assert.throws(() => b.open(req(3)), (e: NoticeError) => e.status === 429 && /profile's daily cap of 2/.test(e.message));
  const res = await b.dispatch(b.open(req(2)), async () => 'sent');
  assert.deepEqual(res.map((r) => r.status), ['sent', 'sent']);
  assert.throws(() => b.open(req(1, 'c3')), (e: NoticeError) => /profile's daily cap/.test(e.message));
  b.open({ ...req(1, 'c2'), profile: 'q' });
  assert.equal(mk(f, { profileCap: () => 2 }).sentToday('p'), 2);
});

test('L10: the ledger moves aside past its size, and the counts read both files', async () => {
  const f = file();
  const b = mk(f, { maxBytes: 200 });
  for (let k = 0; k < 4; k++) await b.dispatch(b.open(req(1, `c${k}`)), async () => 'sent');
  assert.ok(existsSync(`${f}.1`));
  assert.ok(statSync(f).size < 1000);
  // The rows in both files count (here the newest send is in one, an older in the other).
  assert.ok(mk(f).sentToday() >= 1);
});

test('L12: a dispatch a restart cut is found once, with what was reached and what not', async () => {
  const f = file();
  const b = mk(f);
  const n = b.open(req(3));
  let calls = 0;
  void b.dispatch(n, () => (++calls === 1 ? Promise.resolve('sent') : new Promise(() => {})));
  await new Promise((r) => setTimeout(r, 30));
  const after = mk(f);
  const cut = after.interrupted();
  assert.deepEqual(cut.map((x) => [x.id, x.chat, x.done, x.total, x.rest.length]), [[n.id, 'c1', 1, 3, 2]]);
  after.markInterrupted(cut[0]);
  assert.deepEqual(mk(f).interrupted(), []);
  // A finished dispatch is not cut.
  const done = mk(file());
  await done.dispatch(done.open(req(2)), async () => 'sent');
  assert.deepEqual(done.interrupted(), []);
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
  const rows = b.list(10).filter((r) => r.answer !== 'open');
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
});

test('ledger: a failed preview is a failed row, not no; not counted', () => {
  const b = mk(file());
  const n = b.open(req(2));
  b.cancel(n, 'failed');
  assert.equal(b.waitingIn('c1'), undefined);
  assert.deepEqual(b.list(5).map((r) => [r.answer, r.targets?.length]), [['open', 2], ['failed', 2]]);
  assert.equal(b.sentToday(), 0);
});

test('L7: no request is opened while the ledger cannot be written; a dispatch under way still finishes', async () => {
  const logs: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'notices-'));
  assert.throws(() => mk(join(dir, 'no', 'such', 'dir', 'notify.jsonl')).open(req()), (e: NoticeError) => e.status === 503 && /ledger cannot be written/.test(e.message));
  const f = join(dir, 'notify.jsonl');
  const b = mk(f, { log: (l) => logs.push(l) });
  const n = shown(b, req(2));
  b.answer('c1', { sender: 'u1', isGroup: false, bare: true });
  writeFileSync(f, '');
  chmodSync(f, 0o400);
  try {
    const res = await b.dispatch(n, async () => 'sent');
    assert.deepEqual(res.map((r) => r.status), ['sent', 'sent']);
    assert.ok(logs.filter((l) => /ledger write failed/.test(l)).length >= 2, logs.join(' | '));
    if (process.getuid?.() !== 0) assert.throws(() => b.open(req(1, 'c2')), (e: NoticeError) => e.status === 503);
  } finally { chmodSync(f, 0o600); }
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

test('cap: targets of requests waiting or being sent are held against the profile; no, expiry and release give them back', async () => {
  const b = mk(file(), { dailyCap: 30, profileCap: () => 3, approveMs: 30 });
  const n1 = b.open(req(2, 'c1'));
  assert.throws(() => b.open(req(2, 'c2')), (e: NoticeError) => e.status === 429 && /daily cap of 3/.test(e.message), 'two held + two > 3');
  b.cancel(n1);
  const n2 = b.open(req(2, 'c2'));
  b.release(n2);
  b.open(req(3, 'c3')); // expires below
  await new Promise((r) => setTimeout(r, 60));
  const n4 = shown(b, req(2, 'c4'));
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

test('N3: odd spaces become plain ones, and a run of them is cut, so no unmarked line can be made of spaces', () => {
  assert.equal(noticeText('a\u00a0b\u2003c\u2800d\u3000e\tf'), 'a b c d e f');
  assert.equal(noticeText('a' + ' '.repeat(200) + 'b'), 'a    b');
  assert.equal(noticeText('a' + '\u00a0'.repeat(50) + 'b'), 'a    b');
});

test('N6: a name with . , : or a line break, or over 30 characters, is refused', () => {
  for (const bad of ['Dana. Reply yes', 'Dana, Avi', 'Note: yes', 'Da\nna', 'A'.repeat(31)]) assert.throws(() => targetName(bad), (e: NoticeError) => e.status === 400, bad);
  assert.equal(targetName('Dana Cohen'), 'Dana Cohen');
});

test('N9: an unanswered request holds its targets against its own profile only', () => {
  const b = mk(file(), { dailyCap: 3, profileCap: () => 3 });
  b.open(req(3, 'c1'));
  assert.throws(() => b.open(req(1, 'c2')), (e: NoticeError) => /profile's daily cap/.test(e.message));
  b.open({ ...req(3, 'c3'), profile: 'q' });
});

test('N10: a throw in the loop gives the hold back', async () => {
  const b = mk(file(), { dailyCap: 30, profileCap: () => 2 });
  const n = shown(b, req(2));
  b.answer('c1', { sender: 'u1', isGroup: false, bare: true });
  (b as unknown as { runAll: unknown }).runAll = async () => { throw new Error('boom'); };
  await assert.rejects(b.dispatch(n, async () => 'sent'), /boom/);
  b.open(req(2, 'c2'));
});

test('N4: stop with no id stops every dispatch of the chat', async () => {
  const b = mk(file(), { gapMs: 100 });
  const n1 = shown(b, req(2, 'c1')); b.answer('c1', { sender: 'u1', isGroup: false, bare: true });
  const n2 = shown(b, req(2, 'c1')); b.answer('c1', { sender: 'u1', isGroup: false, bare: true });
  const p = Promise.all([b.dispatch(n1, async () => 'sent'), b.dispatch(n2, async () => 'sent')]);
  assert.deepEqual(b.stop('c1').map((x) => x.id), [n1.id, n2.id]);
  await p;
});

test('F2: default-ignorable and tag marks go, and spaces with only marks between them are one run', () => {
  for (const m of ['\u034f', '\ufe0f', '\u{e0020}', '\u17b5', '\u180b', '\u2065', '\u{1d173}']) {
    const out = noticeText('a' + ` ${m}`.repeat(40) + ' b');
    assert.ok(!out.includes(m), JSON.stringify(m));
    assert.ok(!/ {5,}/.test(out), JSON.stringify(out));
  }
  assert.equal(noticeText('a' + ' \u0301'.repeat(40) + ' b').replace(/\u0301/g, '').length <= 7, true);
});

test('F3: a name is letters, spaces, hyphens and apostrophes only', () => {
  for (const bad of ['Mom! Reply yes now', 'Dana?', 'Avi & Dana', 'Dana 🙂', 'Reply "yes"']) assert.throws(() => targetName(bad), (e: NoticeError) => e.status === 400, bad);
  for (const ok of ['Dana Cohen', "O'Brien", 'Jean-Luc', 'דנה כהן', 'Zoë']) assert.equal(targetName(ok), ok);
});

test('reply windows: open until reply_hours, per (recipient, chat), kept across a restart, no text', () => {
  const f = file();
  let t = 1_000_000;
  const H = 3600_000;
  const b = mk(f, { now: () => t, replyMs: 48 * H });
  b.openWindow({ recipient: '15551234567', chat: 'c1', profile: 'p', requester: 'u1', name: 'Lital', id: 'aaaa1111' }, 'm1');
  assert.deepEqual(b.windowOf('15551234567', 'c1'), { recipient: '15551234567', chat: 'c1', profile: 'p', requester: 'u1', name: 'Lital', id: 'aaaa1111', until: 1_000_000 + 48 * H, msgIds: ['m1'] });
  assert.equal(b.windowOf('15551234567', 'c2'), undefined);
  assert.deepEqual(windowsFor(b, '15559999999'), []);
  // Another chat: a second window, the first stays.
  t += 1000;
  b.openWindow({ recipient: '15551234567', chat: 'c2', profile: 'q', requester: 'u1', id: 'bbbb2222' }, 'm2');
  assert.equal(windowsFor(b, '15551234567').length, 2);
  assert.equal(b.windowOf('15551234567', 'c1')?.id, 'aaaa1111');
  // The same chat again: refreshed, not added; message ids kept and appended.
  t += 1000;
  b.openWindow({ recipient: '15551234567', chat: 'c1', profile: 'p', requester: 'u1', id: 'cccc3333' }, 'm3');
  assert.equal(windowsFor(b, '15551234567').length, 2);
  const w = b.windowOf('15551234567', 'c1')!;
  assert.equal(w.id, 'cccc3333');
  assert.equal(w.name, undefined);
  assert.equal(w.until, t + 48 * H);
  assert.deepEqual(w.msgIds, ['m1', 'm3']);
  assert.equal(windowByMsg(b, '15551234567', 'm1')?.chat, 'c1');
  assert.equal(windowByMsg(b, '15551234567', 'm2')?.chat, 'c2');
  assert.equal(windowByMsg(b, '15551234567', 'zz'), undefined);
  assert.equal(windowByMsg(b, '15559999999', 'm1'), undefined);
  // A restart reads the windows back, message ids included.
  const b2 = mk(f, { now: () => t, replyMs: 48 * H });
  assert.deepEqual(b2.windowOf('15551234567', 'c1'), w);
  assert.equal(windowsFor(b2, '15551234567').length, 2);
  assert.equal(windowByMsg(b2, '15551234567', 'm3')?.chat, 'c1');
  // Window rows do not count as sends.
  assert.equal(b2.sentToday(), 0);
  // Open until `until`, not after.
  // c2 was opened 1 s before c1 was refreshed: it closes 1 s sooner.
  t = w.until - 1;
  assert.ok(b2.windowOf('15551234567', 'c1'));
  assert.deepEqual(windowsFor(b2, '15551234567').map((x) => x.chat), ['c1']);
  assert.equal(windowByMsg(b2, '15551234567', 'm2'), undefined);
  t = w.until;
  assert.equal(b2.windowOf('15551234567', 'c1'), undefined);
  assert.equal(windowByMsg(b2, '15551234567', 'm1'), undefined);
  assert.deepEqual(windowsFor(b2, '15551234567'), []);
  // The ledger holds no text.
  const rows = readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(rows.length >= 3 && rows.every((r) => r.answer === 'window'));
  for (const r of rows) assert.equal(r.text, undefined);
});

test('reply windows: message ids keep the last 20', () => {
  const b = mk(file(), { replyMs: 3600_000 });
  for (let i = 0; i < 25; i++) b.openWindow({ recipient: '15551234567', chat: 'c1', profile: 'p', requester: 'u1', id: 'aaaa1111' }, `m${i}`);
  const w = b.windowOf('15551234567', 'c1')!;
  assert.equal(w.msgIds.length, 20);
  assert.equal(w.msgIds[0], 'm5');
  assert.equal(windowByMsg(b, '15551234567', 'm4'), undefined);
  assert.equal(windowByMsg(b, '15551234567', 'm24')?.chat, 'c1');
});

test('reply windows: reply_hours 0 opens nothing', () => {
  const f = file();
  const b = mk(f, { replyMs: 0 });
  b.openWindow({ recipient: '15551234567', chat: 'c1', profile: 'p', requester: 'u1', id: 'aaaa1111' }, 'm1');
  assert.deepEqual(windowsFor(b, '15551234567'), []);
  assert.equal(existsSync(f), false);
});

test('relayAllowed: relay_per_hour for each recipient, counted on ok; the first refusal is first-over', () => {
  let t = 0;
  const b = mk(file(), { now: () => t, relayPerHour: 30 });
  for (let i = 0; i < 30; i++) { assert.equal(b.relayAllowed('15551234567'), 'ok'); t += 1000; }
  assert.equal(b.relayAllowed('15551234567'), 'first-over');
  assert.equal(b.relayAllowed('15551234567'), 'over');
  assert.equal(b.relayAllowed('15559999999'), 'ok');
  t = 3600_000 + 1000;
  assert.equal(b.relayAllowed('15551234567'), 'ok');
  // Over again after a line went through, within the hour of the last telling: not told again.
  for (let i = 0; i < 30; i++) b.relayAllowed('15551234567');
  assert.equal(b.relayAllowed('15551234567'), 'over');
  t += 3600_000;
  for (let i = 0; i < 30; i++) assert.equal(b.relayAllowed('15551234567'), 'ok');
  assert.equal(b.relayAllowed('15551234567'), 'first-over');
});

test('list: the last n rows, the relay\'s window rows left out before the count', () => {
  const b = mk(file(), { replyMs: 3600_000 });
  const n = shown(b, req(1));
  b.cancel(n);
  for (let i = 0; i < 5; i++) b.openWindow({ recipient: '15551234567', chat: 'c1', profile: 'p', requester: 'u1', id: 'aaaa1111' }, `m${i}`);
  assert.deepEqual(b.list(2).map((r) => r.answer), ['open', 'no']);
});

test('relayAllowed: a steady flood past the cap, across hour boundaries, is told at most once an hour', () => {
  let t = 0;
  const b = mk(file(), { now: () => t, relayPerHour: 2 });
  const told: number[] = [];
  for (; t < 3 * 3600_000; t += 10_000) if (b.relayAllowed('15551234567') === 'first-over') told.push(t);
  assert.ok(told.length >= 2 && told.length <= 3, String(told));
  for (let k = 1; k < told.length; k++) assert.ok(told[k] - told[k - 1] >= 3600_000, String(told));
});

test('reply windows: reply_hours 0 after a restart closes the windows the ledger holds', () => {
  const f = file();
  const b = mk(f, { replyMs: 48 * 3600_000 });
  b.openWindow({ recipient: '15551234567', chat: 'c1', profile: 'p', requester: 'u1', id: 'aaaa1111' }, 'm1');
  const off = mk(f, { replyMs: 0 });
  assert.equal(off.windowOf('15551234567', 'c1'), undefined);
  assert.deepEqual(off.openWindows(), []);
  assert.deepEqual(windowsFor(off, '15551234567'), []);
  assert.equal(windowByMsg(off, '15551234567', 'm1'), undefined);
});

test('reply windows: a lower reply_hours after a restart shortens the windows the ledger holds', () => {
  const f = file();
  let t = 1_000_000;
  const H = 3600_000;
  mk(f, { now: () => t, replyMs: 48 * H }).openWindow({ recipient: '15551234567', chat: 'c1', profile: 'p', requester: 'u1', id: 'aaaa1111' }, 'm1');
  const b = mk(f, { now: () => t, replyMs: 2 * H });
  assert.equal(b.windowOf('15551234567', 'c1')?.until, 1_000_000 + 2 * H);
  t += 2 * H;
  assert.equal(b.windowOf('15551234567', 'c1'), undefined);
});

test('relayAllowedIn and tellUnclear: a limit for each chat, and one telling an hour, apart from the recipient\'s own count', () => {
  let t = 0;
  const b = mk(file(), { now: () => t, relayPerChatHour: 2 });
  assert.deepEqual([1, 2, 3, 4].map(() => b.relayAllowedIn('c1')), ['ok', 'ok', 'first-over', 'over']);
  assert.equal(b.relayAllowedIn('c2'), 'ok');
  assert.equal(b.relayAllowed('15551234567'), 'ok');
  assert.deepEqual([b.tellUnclear('15551234567'), b.tellUnclear('15551234567'), b.tellUnclear('15559999999')], [true, false, true]);
  t += 3600_000;
  assert.equal(b.tellUnclear('15551234567'), true);
});
