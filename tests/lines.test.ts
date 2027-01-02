import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chatLines, LINES, ltr, type ScheduledWhy } from '../src/core/lines.js';
import { NOTICE_STATUSES, parseTargets, type Interrupted, type Notice } from '../src/core/notices.js';
import { parseDenyReason, parsePermissionReply } from '../src/core/deliver/text.js';
import { Config } from '../src/instance/config/schema.js';
import { configNotes } from '../src/instance/config/load.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { parseCommand } from '../src/core/commands.js';
import { asker } from './asker.js';

/** The notify lines in English or Hebrew: one table, the same keys, a profile's `language` picks. */
const here = dirname(fileURLToPath(import.meta.url));
const n: Notice = {
  id: 'ab12cd34', chat: 'c', profile: 'm', requester: 'u', text: 'hi\nthere', at: 0, lineIds: new Set(),
  targets: [...parseTargets(['whatsapp:15551234567'], ['Dana'], false, 30), ...parseTargets(['whatsapp:120363000000000002@g.us'], undefined, true, 30)],
};
const x: Interrupted = { id: n.id, chat: 'c', done: 1, total: 3, rest: [], row: {} as never };
const who = { recipient: '15551234567', name: 'Dana' };
// Each reason of Angelia's own for a scheduled turn that did not finish.
const OWN_WHY: ScheduledWhy[] = [{ kind: 'timeout', seconds: 600 }, { kind: 'refused', max: 10 }, { kind: 'notInstalled', bin: 'claude' }, { kind: 'notStarted' }, { kind: 'noAnswer' }, { kind: 'restarted' }, { kind: 'customer' }];
// Every line once, with the same arguments in both languages.
const all = (l: typeof LINES.en): Record<string, string> => ({
  preview: l.preview(n, 600_000, 'dm'), previewGroup: l.preview(n, 600_000, 'group'), previewTag: l.preview(n, 60_000, 'tag'),
  report: l.report(n, [{ target: n.targets[0], status: 'acked' }, { target: n.targets[1], status: 'skipped', error: 'stopped' }]),
  expired: l.expired(n), cancel: l.cancel(n), cancelBare: l.cancel(n, true), taken: l.taken(n, false), takenBare: l.taken(n, true),
  stopped: l.stopped(n), stopAll: l.stopAll([n.id]), stopAllMany: l.stopAll([n.id, 'ef56ab78']), readFirst: l.readFirst(), noTime: l.noTime(n.id), afterClose: l.afterClose(n.id), spokenAfter: l.spokenAfter(n.id),
  relayed: l.relayed(who, 'hi', 3), relayMedia: l.relayMedia(who, 'audio', true), relayOverHour: l.relayOverHour(who, 2), relayChatOverHour: l.relayChatOverHour(2), relayUnclear: l.relayUnclear(who),
  relayFailed: l.relayFailed(who, 'boom'), relayClosed: l.relayClosed(who), relayOverCap: l.relayOverCap(who), relayWaiting: l.relayWaiting(), relayRouted: l.relayRouted(who),
  relayMediaRefused: l.relayMediaRefused(), relayEmpty: l.relayEmpty(), relayTooLong: l.relayTooLong(who, 5),
  dropped: l.dropped({ id: n.id }), dispatchFailed: l.dispatchFailed(n, 'boom +15551234567\nmore'), interrupted: l.interrupted(x),
  ...jobs(l), ...chat(l), ...created(l),
});
// The lines of `angelia profile new` once each: its own, and those a notify line has other words for.
const WHYS = ['off', 'customer', 'isolated', 'telegram', 'onboard', 'owner', 'offline', 'cap', 'name', 'long', 'taken', 'table', 'ledger', 'restarted', 'member', 'refused', 'failed'] as const;
const created = (l: typeof LINES.en): Record<string, string> => {
  const c = { id: n.id, name: 'Trip' }, m = { ...n, targets: [], make: { name: 'Trip' } };
  return {
    npDm: l.newProfilePreview({ ...c, profile: 'trip', purpose: 'a\nb' }, 600_000, 'dm'), npGroup: l.newProfilePreview({ ...c, profile: 'trip' }, 600_000, 'group'), npTag: l.newProfilePreview({ ...c, profile: 'trip' }, 60_000, 'tag'),
    npTaken: l.newProfileTaken(n.id, false), npTakenBare: l.newProfileTaken(n.id, true), npExpired: l.expired(m), npCancel: l.cancel(m), npCancelBare: l.cancel(m, true), npDropped: l.dropped({ id: n.id, make: 'Trip' }),
    npReadFirst: l.readFirst(m), npNoTime: l.noTime(n.id, m), npAfterClose: l.afterClose(n.id, m), npSpokenAfter: l.spokenAfter(n.id, m),
    npNoGroup: l.newProfileNoGroup(c), npUnknown: l.newProfileUnknown(c), npHalf: l.newProfileHalf(c), npLate: l.newProfileLate(c), npMade: l.newProfileMade(c, 'trip'), npInvited: l.newProfileInvited(c, 'trip'), npNoLink: l.newProfileNoLink(c, 'trip'), npNoTmux: l.newProfileNoTmux('trip', 'missing'), npOldTmux: l.newProfileNoTmux('trip', 'old'), npInvite: l.newProfileInvite(c, 'https://chat.whatsapp.com/x'),
    ...Object.fromEntries(WHYS.map((w) => [`npRefused_${w}`, l.newProfileRefused(c, w)])),
  };
};
// The chat-user lines once each (both values of every flag), with the same arguments in both languages.
const chat = (l: typeof LINES.en): Record<string, string> => ({
  stopDone: l.stopDone(), stopDoneApp: l.stopDoneApp(), nothingRunning: l.nothingRunning(),
  newSession: l.newSession('ab12cd34', false), newSessionApp: l.newSession('ab12cd34', true),
  waitingDropped1: l.waitingDropped(1), waitingDropped3: l.waitingDropped(3), resendDropped: l.resendDropped(), noSession: l.noSession(),
  resumed: l.resumed('ab12cd34', 'digest', false), resumedRunning: l.resumed('ab12cd34', 'digest', true), resumedNoLabel: l.resumed('ab12cd34', '', false),
  resumeOtherBackend: l.resumeOtherBackend('ab12cd34', 'Codex', 'Claude Code', 'codex'),
  resumeCrossedCustomer: l.resumeCrossed('ab12cd34', true), resumeCrossed: l.resumeCrossed('ab12cd34', false),
  commandFailed: l.commandFailed(), pluginReplyFailed: l.pluginReplyFailed(), stall: l.stall(5, 10), scheduledRefused: l.scheduledRefused('job digest', 'Bash'), scheduledFailed: l.scheduledFailed('job digest', 'boom'),
  permission: l.permission('d640cc6a', 'Bash', 'touch x'),
  permAllowedPane: l.permAnswered(true, 'pane'), permDeniedPane: l.permAnswered(false, 'pane'), permAllowedApp: l.permAnswered(true, 'app'), permDeniedApp: l.permAnswered(false, 'app'), permAllowedPlugin: l.permAnswered(true, 'plugin', 'phone'), permDeniedPlugin: l.permAnswered(false, 'plugin', 'phone'),
  deniedNoReason: l.deniedNoReason('Codex'), permJoined: l.permJoined('d640cc6a', 2),
  joinAllowed1: l.joinReceipt(true, 'ab12cd34', 1), joinDenied2: l.joinReceipt(false, 'ab12cd34', 2),
  selfAsk: l.selfAsk(false), selfAskUntied: l.selfAsk(true), stillWaiting: l.stillWaiting(),
  stallStop: l.stallStop(10), bgPermission: l.bgPermission('ab12cd34'),
  permTimeout: l.permTimeout('d640cc6a'), customerDialog: l.customerDialog(), denied: l.denied(), lateAnswer: l.lateAnswer(), permReadFirst: l.permReadFirst(), buttonGone: l.buttonGone(), autoDenyFailed: l.autoDenyFailed(),
  autoDenyCap: l.autoDenyCap(10), dailyCap: l.dailyCap(20, 'work'),
  whichOne: l.whichOne([{ id: 'aaaa1111-2', tool: 'Bash', preview: 'touch aaaa' }, { id: 'bbbb2222-3', tool: 'Write', preview: `${'x'.repeat(70)}\nmore` }]),
  receiptAllowed: l.answered(true, { id: 'aaaa1111-2', tool: 'Bash', preview: 'touch aaaa' }), receiptDenied: l.answered(false, { id: 'bbbb2222-3', tool: 'Write', preview: 'x'.repeat(70) }),
  pressedAllowed: l.pressed(true, { tool: 'Bash', preview: 'touch aaaa' }), pressedDenied: l.pressed(false, { tool: 'Bash', preview: 'touch aaaa' }),
  afterCloseOpen: l.permAfterClose(true, false), afterCloseOpenButtons: l.permAfterClose(true, true), afterCloseNone: l.permAfterClose(false, false),
  followsClose: l.followsClose(false), followsCloseButtons: l.followsClose(true),
  offer: l.offer('WebSearch', 'abc123', 30, 0, false), offerNoMcp: l.offer('mcp__gmail__send', 'abc123', 30, 3, true),
  buttonYes: l.buttons().yes, buttonNo: l.buttons().no,
  keptNotAgain: l.keptNotAgain(), notOwner: l.notOwner(), resumeNone: l.resumeNone(),
  ...Object.fromEntries(OWN_WHY.map((w) => [`scheduledFailed_${w.kind}`, l.scheduledFailed('job digest', w)])),
  ...Object.fromEntries(['exit', 'interrupted', 'refusal', 'released', 'nothing to follow'].map((w) => [`scheduledFailed_${w}`, l.scheduledFailed('job digest', w)])),
  resumeRow1: l.resumeRow(1, 'ab12cd34', true, 1, '', 'digest'), resumeRow2: l.resumeRow(2, 'ef56ab78', false, 3, ' · codex', ''),
});
// The jobs lines once each, with the same arguments in both languages.
const jobs = (l: typeof LINES.en): Record<string, string> => {
  const d = l.jobDesc({ when: 'every 8h', kind: 'turn', to: 'telegram:1', text: '«Call +15551234567.»', tools: '«Bash»', session: true, agent: true });
  const who = l.jobWho('a', true);
  return {
    jobQuoteCut: l.jobQuoteCut('abc', 'a', 'digest'), jobDesc: d, jobWhoOwner: l.jobWho('a', false), jobWho: who,
    jobAdded: l.jobAdded('digest', 'a', who, d, true), jobAddedOff: l.jobAdded('digest', 'a', who, d, false),
    jobChanged: l.jobChanged('digest', 'a', who, d, d, true), jobRemoved: l.jobRemoved('digest', 'a', who, d),
    jobWaiting: l.jobWaiting('«Bash»', 'digest', 'a'),
    jobBackOther: l.jobBack({ kind: 'other' }), jobBackRemoved: l.jobBack({ kind: 'removed' }), jobBackRestored: l.jobBack({ kind: 'restored' }), jobBackLost: l.jobBack({ kind: 'lost', why: 'EIO' }),
    jobNotPlain: l.jobNotPlain('digest', 'a', 'angelia-jobs.yaml', 'removed'),
    jobTooLate: l.jobTooLate('digest', 'a', undefined), jobTooLateFailed: l.jobTooLate('digest', 'a', 'EIO'),
    jobTimerFailed: l.jobTimerFailed('digest', 'a', undefined), jobTimerFailedFailed: l.jobTimerFailed('digest', 'a', 'EIO'),
    runFailed: l.runFailed('bad', { code: 3 }, 'nope'), runStopped: l.runFailed('slow', { seconds: 0.3 }, ''),
    runMissed: l.runMissed('once', '2030-06-01 09:00'), runNotRun: l.runNotRun('once', 'the daemon did not answer'), runWorksAgain: l.runWorksAgain('tick', '2030-06-01 09:00'),
  };
};

test('the Hebrew table has exactly the English keys, and every Hebrew line differs from its English one', () => {
  assert.deepEqual(Object.keys(LINES.he).sort(), Object.keys(LINES.en).sort());
  const en = all(LINES.en), he = all(LINES.he);
  for (const k of Object.keys(en)) assert.notEqual(he[k], en[k], k);
});

test('Hebrew: numbers held left to right, the answer with its id in Hebrew, the text marked as in English', () => {
  const p = LINES.he.preview(n, 600_000, 'dm');
  assert.ok(p.includes('\u2066+15551234567\u2069'), p);
  assert.ok(p.includes(`אפשר גם לכתוב "כן ${n.id}" או "לא ${n.id}".`), p);
  for (const [k, l] of Object.entries(all(LINES.he))) assert.ok(!/\b(yes|no) [0-9a-f]{8}/.test(l), k);
  // One form in the whole table: no plural commands, no "your".
  for (const [k, l] of Object.entries(all(LINES.he))) assert.ok(!/(^|[^\u05d0-\u05ea])ו?(ענו|השיבו|כתבו|קראו|שלחו|בקשו|קצרו|בדקו|שלך|שלכם)(?![\u05d0-\u05ea])/.test(l), `${k}: ${l}`);
  // No verb with two gender forms, and nothing said of a recipient by gender.
  for (const [k, l] of Object.entries(all(LINES.he))) assert.ok(!/[\u05d0-\u05ea]\/[\u05d0-\u05ea]/.test(l), k);
  assert.ok(p.endsWith('┃ hi\n┃ there\n┗ סוף הטקסט'), p);
  assert.ok(LINES.he.report(n, [{ target: parseTargets(['whatsapp:15551234567'], undefined, false, 30)[0], status: 'sent' }]).includes('\u2066+15551234567\u2069'));
  // A platform's own error in the report: its numbers held left to right too; the daemon's own reasons in Hebrew.
  const one = parseTargets(['whatsapp:15551234567'], undefined, false, 30)[0];
  assert.ok(LINES.he.report(n, [{ target: one, status: 'failed', error: 'refused by +15551234567' }]).includes('(refused by \u2066+15551234567\u2069)'));
  assert.ok(LINES.he.report(n, [{ target: one, status: 'unreachable', error: 'a chat Angelia routes' }]).includes("(צ'אט ש-Angelia מנתבת)"));
  // /stop's note, English as 0.4.42 wrote it.
  assert.equal(LINES.en.stopAll(['a1', 'b2']), 'Notifications a1, b2: the recipients not reached yet are skipped.');
  assert.equal(LINES.en.stopAll(['a1']), 'Notification a1: the recipients not reached yet are skipped.');
  assert.equal(ltr('a +123 b +45'), 'a \u2066+123\u2069 b \u2066+45\u2069');
  // English shows the number bare, as 0.4.42 did.
  assert.ok(!LINES.en.preview(n, 600_000, 'dm').includes('\u2066'));
});

test('כן <id> and לא <id> answer as yes <id> and no <id>', () => {
  assert.deepEqual(parsePermissionReply('כן ab12cd34'), { id: 'ab12cd34', allow: true });
  assert.deepEqual(parsePermissionReply('לא ab12cd34'), { id: 'ab12cd34', allow: false });
  assert.equal(parsePermissionReply('כן בבקשה'), null);
  assert.deepEqual(parseDenyReason('לא ab12cd34 לא השבוע'), { id: 'ab12cd34', reason: 'לא השבוע' });
  assert.equal(parseDenyReason('לא ab12cd34'), null, 'a plain no is an answer, not a refusal with a reason');
});

test('config: language on a profile and in defaults, en or he only; check-config notes Hebrew', () => {
  const c = Config.parse({ profiles: { m: { cwd: '/x', language: 'he' }, e: { cwd: '/x' } }, routes: [], defaults: { language: 'he' } });
  assert.equal(c.profiles.m.language, 'he');
  assert.equal(c.profiles.e.language, undefined, 'unset stays unset: an accepted table does not change');
  assert.equal(c.defaults.language, 'he');
  assert.throws(() => Config.parse({ profiles: { m: { cwd: '/x', language: 'fr' } }, routes: [] }));
  assert.throws(() => Config.parse({ profiles: {}, routes: [], defaults: { language: 'fr' } }));
  assert.ok(configNotes(c).some((l) => l.startsWith('defaults.language: he')));
  const p = Config.parse({ profiles: { m: { cwd: '/x', language: 'he' } }, routes: [] });
  assert.ok(configNotes(p).some((l) => l.startsWith('profiles.m: language: he')));
  assert.ok(!configNotes(Config.parse({ profiles: { m: { cwd: '/x' } }, routes: [] })).some((l) => l.includes('language')));
  assert.ok(configNotes(c).some((l) => l.includes('notify, jobs, permission (and the "only an owner" refusal), /stop /new /resume, stall and scheduled-turn lines') && l.endsWith('every other line stays English')));
  assert.ok(!configNotes(c).some((l) => l.includes('owner commands stay English')));
});

test('jobs lines: English as 0.4.42 wrote them; Hebrew with numbers held left to right; chatLines picks by route, then defaults, then en', () => {
  const E = LINES.en;
  assert.equal(E.runFailed('bad', { code: 3 }, 'nope'), 'Scheduled job bad failed (exit 3): nope');
  assert.equal(E.runFailed('slow', { seconds: 0.3 }, ''), 'Scheduled job slow failed (stopped after 0.3 s)');
  assert.equal(E.jobTooLate('d', 'a', undefined), 'Job d of a: the change in the line above was not made (that line came too late), and the job is as it was.');
  // The agent's quoted words are never held left to right, in the part or in the whole line.
  assert.ok(!jobs(LINES.he).jobAdded.includes('\u2066'));
  assert.ok(!jobs(LINES.he).jobDesc.includes('\u2066'));
  assert.ok(!jobs(LINES.en).jobAdded.includes('\u2066'));
  const cfg = Config.parse({
    profiles: { h: { cwd: '/x', language: 'he' }, e: { cwd: '/x' } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'h' }, { platform: 'telegram', chat: 2, profile: 'e' }],
  });
  assert.equal(chatLines(cfg, 'telegram:1'), LINES.he);
  assert.equal(chatLines(cfg, 'telegram:2'), LINES.en);
  assert.equal(chatLines(cfg, 'telegram:3'), LINES.en);
  cfg.defaults.language = 'he';
  assert.equal(chatLines(cfg, 'telegram:3'), LINES.he, 'a chat with no route: defaults.language');
  assert.equal(chatLines(cfg, 'telegram:2'), LINES.he, 'a profile with no language: defaults.language');
});

test('Hebrew jobs lines: only the daemon\'s own parts are held left to right, never a command\'s output or the agent\'s words', () => {
  const H = LINES.he;
  const failed = H.runFailed('bad', { code: 3 }, 'call +15551234567 failed');
  assert.ok(failed.endsWith(': call +15551234567 failed'), failed);
  assert.ok(!failed.includes('\u2066'), failed);
  // A daemon error in the same kind of line is the daemon's: held.
  assert.ok(H.runNotRun('bad', 'no route for +15551234567').endsWith('\u2066+15551234567\u2069'));
  assert.ok(H.jobTooLate('d', 'a', 'EIO +15551234567').includes('(EIO \u2066+15551234567\u2069)'));
  const d = H.jobDesc({ when: 'at 2030-06-01 09:00+02', kind: 'send', to: 'telegram:1', text: '«Call +15551234567.»', session: false, agent: true });
  assert.ok(d.includes('09:00\u2066+02\u2069') && d.includes('«Call +15551234567.»'), d);
  assert.ok(!H.jobWaiting('«+15551234567»', 'd', 'a').includes('\u2066'));
});

test('a notify flow in a language: he profile posts the Hebrew preview, taken line and report; the table falls back to defaults, then en', async (t) => {
  const cfg = Config.parse({
    profiles: { h: { cwd: here, language: 'he', notify: { enabled: true } }, e: { cwd: here } },
    routes: [{ platform: 'whatsapp', chat: '111@s.whatsapp.net', profile: 'h' }, { platform: 'whatsapp', chat: '222@s.whatsapp.net', profile: 'e' }],
    defaults: { max_out_per_min: 1000 },
  });
  const sent: { chat: string; text: string }[] = [];
  const wa = { send: async (chat: string, text: string) => { sent.push({ chat, text }); return { id: `m${sent.length}`, status: 'acked' as const }; } };
  const o = new Orchestrator(cfg, { whatsapp: wa }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-lines-')), noticeGapMs: 0, bareAnswerMinMs: 0, log: () => {} });
  t.after(() => o.shutdown());
  const D = 'whatsapp:111@s.whatsapp.net';
  asker(o, D);
  o.turnOrigin = (k: string) => (k === D
    ? { running: true, turn: 't1', started: '', backend: 'claude-code', pending: false, items: [{ kind: 'owner', sender: '111', chat: D, at: '' }], session_clean: true }
    : { running: false, session_clean: true });
  o.openTasks = () => 0;
  const { id } = await o.requestNotice(D, { targets: ['whatsapp:15551234567'], names: ['Dana'], text: 'hi' });
  const to = () => sent.filter((s) => s.chat === '111@s.whatsapp.net').map((s) => s.text);
  assert.equal(to()[0], LINES.he.preview({ id, targets: parseTargets(['whatsapp:15551234567'], ['Dana'], false, 30), text: 'hi' }, 600_000, 'dm'));
  await o.handle({ platform: 'whatsapp', chat: '111@s.whatsapp.net', sender: '111', text: `כן ${id}`, isGroup: false, mentioned: false, media: [], at: Date.now() });
  const end = Date.now() + 3000;
  while (!to().some((l) => l.startsWith(`📨 התראה ${id}: נשלחה`))) { if (Date.now() > end) throw new Error(to().join(' | ')); await new Promise((r) => setTimeout(r, 5)); }
  assert.ok(to().includes(`📨 התראה ${id}: כן. היא נשלחת עכשיו לנמען אחד. כדי לעצור את השאר יש לכתוב "לא ${id}".`), to().join(' | '));
  assert.ok(to().includes(`📨 התראה ${id}: נשלחה ל-1 מתוך 1. Dana: נשלחה ✓.`), to().join(' | '));
  assert.deepEqual(sent.filter((s) => s.chat === '15551234567@s.whatsapp.net').map((s) => s.text), ['hi'], 'the text goes as written, no marks added');
  const table = (k: string) => (o as unknown as { lineTable(k: string): unknown }).lineTable(k);
  assert.equal(table(D), LINES.he);
  assert.equal(table('whatsapp:222@s.whatsapp.net'), LINES.en);
  assert.equal(table('whatsapp:999@s.whatsapp.net'), LINES.en);
  (o as unknown as { cfg: Config }).cfg.defaults.language = 'he';
  assert.equal(table('whatsapp:999@s.whatsapp.net'), LINES.he, 'a chat with no route: defaults.language');
});

test('the chat-user lines in English are the 0.4.46 literals', () => {
  const E = LINES.en;
  assert.equal(E.stopDone() + E.waitingDropped(2), 'Stopped. 2 waiting messages dropped.');
  assert.equal(E.waitingDropped(0), '');
  assert.equal(LINES.he.waitingDropped(0), '');
  assert.equal(E.resumed('ab12cd34', '', true), 'Resumed ab12cd34 · (no label). Its turn is still running; the answer comes here.');
  assert.equal(E.permission('d640cc6a', 'Bash', 'touch x'), '🔐 Bash: touch x\nReply "yes" or "no". (request d640cc6a)');
  assert.equal(E.joinReceipt(false, 'ab12cd34', 1), 'Denied with request ab12cd34: 1 identical request joined to it (2 in all).');
  assert.equal(E.selfAsk(false), 'The agent woke up by itself (a background task ended, or a message came) and asks:');
  assert.equal(E.selfAsk(true), 'A turn Angelia did not type in this session asks (the agent woke by itself, or someone typed in the Claude app):');
  assert.equal(E.stillWaiting(), 'Angelia restarted while this request waited. It still waits; a reply to its first message works too:');
  assert.equal(E.nothingRunning(), 'Nothing running.');
  assert.equal(E.noSession(), 'No such session.');
  assert.equal(E.resumeNone(), 'No sessions yet.');
  assert.equal(E.resumed('ab12cd34', 'digest', false), 'Resumed ab12cd34 · digest');
  assert.equal(E.resumeRow(1, 'ab12cd34', true, 1, ' · codex', ''), '1. ab12cd34 * · 1 turns · codex · (no label)');
  assert.equal(E.permTimeout('d640cc6a'), 'No answer to the permission request in time, so it was denied. (d640cc6a)');
  assert.equal(E.denied(), 'Denied; the agent stopped.');
  assert.equal(E.lateAnswer(), 'Too late: that request is no longer waiting for the chat. If Claude still asks, answer it in the Claude app or in its pane.');
  assert.equal(E.permReadFirst(), 'That request only just arrived, so your answer was not taken for it. Read the request, then answer again.');
  assert.equal(E.buttonGone(), 'That request is no longer waiting.');
  assert.equal(E.notOwner(), 'Only an owner of this chat can do that.');
  assert.equal(E.pressed(true, { tool: 'Bash', preview: 'touch \u2069x' }), 'Allowed: Bash: touch \u2069x');
  assert.equal(E.answered(false, { id: 'aaaa1111-2', tool: 'Bash', preview: 'touch x' }), 'Denied: Bash: touch x (request aaaa1111)');
  assert.equal(E.whichOne([{ id: 'aaaa1111-2', tool: 'Bash', preview: 'touch x' }, { id: 'bbbb2222-3', tool: 'Write', preview: 'y' }]), 'Which one? 2 requests are waiting:\naaaa1111 Bash: touch x\nbbbb2222 Write: y\nAnswer "yes <id>" or "no <id>", or reply to the request\'s own message.');
  assert.equal(E.offer('WebSearch', 'abc123', 30, 2, false), 'You said yes to WebSearch 30 times in this profile (no 2 times). Send /always abc123 to approve it from now on without being asked; it adds the rule to this profile\'s permissions in routing.yaml. This is offered once; /always lists the offers.');
  assert.equal(E.stallStop(10), 'The agent gave no output for 10 minutes, so Angelia stopped it. Send your message again, or /new for a fresh session.');
  assert.equal(E.permAnswered(false, 'app'), 'Permission denied from the desk app.');
  assert.equal(E.stall(5, 10), 'Nothing new from the agent for 5 minutes. It may be stuck; Angelia stops it at 10 minutes, or send /stop now.');
});

test('every line matches the golden file (the move to YAML keeps the words)', () => {
  // Write first: a golden run against `{}` must not fail before the file exists.
  if (process.env.WRITE_GOLDEN) writeFileSync(join(here, 'fixtures/lines-golden.json'), JSON.stringify({ en: all(LINES.en), he: all(LINES.he) }, null, 2) + '\n');
  const golden = JSON.parse(readFileSync(join(here, 'fixtures/lines-golden.json'), 'utf8'));
  assert.deepEqual({ en: all(LINES.en), he: all(LINES.he) }, golden);
});

test('a he chat gets the Hebrew /stop line; an en chat the English one', async (t) => {
  const cfg = Config.parse({
    profiles: { h: { cwd: here, language: 'he' }, e: { cwd: here } },
    routes: [{ platform: 'whatsapp', chat: '111@s.whatsapp.net', profile: 'h' }, { platform: 'whatsapp', chat: '222@s.whatsapp.net', profile: 'e' }],
    defaults: { max_out_per_min: 1000 },
  });
  const sent: { chat: string; text: string }[] = [];
  const wa = { send: async (chat: string, text: string) => { sent.push({ chat, text }); return { id: `m${sent.length}`, status: 'acked' as const }; } };
  const o = new Orchestrator(cfg, { whatsapp: wa }, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-lines-')), noticeGapMs: 0, log: () => {} });
  t.after(() => o.shutdown());
  for (const [chat, L] of [['111@s.whatsapp.net', LINES.he], ['222@s.whatsapp.net', LINES.en]] as const) {
    await o.handle({ platform: 'whatsapp', chat, sender: chat.slice(0, 3), text: '/stop', isGroup: false, mentioned: false, media: [], at: Date.now() });
    assert.equal(sent.filter((s) => s.chat === chat).at(-1)?.text, L.nothingRunning());
  }
});

test('every value of a type that picks a key at run time has its line, in both languages', () => {
  const forms = ['dm', 'group', 'tag'] as const;
  const kinds = ['image', 'document', 'audio', 'video'] as const;
  const jobKinds = ['turn', 'send', 'run'] as const;
  const backs = [{ kind: 'other' }, { kind: 'removed' }, { kind: 'restored' }, { kind: 'lost', why: 'EIO' }] as const;
  for (const l of [LINES.en, LINES.he]) {
    for (const f of forms) assert.ok(l.preview(n, 600_000, f));
    for (const status of NOTICE_STATUSES) assert.ok(l.report(n, [{ target: n.targets[0], status }]), status);
    for (const k of kinds) assert.ok(l.relayMedia(who, k, false) && l.relayMedia(who, k, true), k);
    for (const k of jobKinds) assert.ok(l.jobDesc({ when: 'every 8h', kind: k, to: 'telegram:1', text: 'x', session: false, agent: false }), k);
    for (const b of backs) assert.ok(l.jobBack(b), b.kind);
  }
});

test('Hebrew minutes: "דקה אחת" for one, in the stall warning and the stall stop; English keeps "1 minutes"', () => {
  assert.match(LINES.he.stall(1, 1), /כבר דקה אחת\..*אחרי דקה אחת בסך הכול/);
  assert.match(LINES.he.stall(5, 10), /כבר 5 דקות\..*אחרי 10 דקות בסך הכול/);
  assert.match(LINES.he.stallStop(1), /במשך דקה אחת,/);
  assert.equal(LINES.en.stall(1, 1), 'Nothing new from the agent for 1 minutes. It may be stuck; Angelia stops it at 1 minutes, or send /stop now.');
});

test('Hebrew: a tool, its input, a session id and a label sit in an isolate the value cannot close', () => {
  const H = LINES.he;
  assert.equal(H.pressed(true, { tool: 'Bash', preview: 'rm -rf ./x' }), 'אושר: \u2066Bash: rm -rf ./x\u2069');
  assert.equal(H.pressed(false, { tool: 'Bash', preview: 'rm x' }), 'נדחה: \u2066Bash: rm x\u2069');
  assert.equal(H.answered(true, { id: 'aaaa1111-2', tool: 'Bash', preview: 'rm x' }), 'אושר: \u2066Bash: rm x\u2069 (בקשה aaaa1111)');
  assert.equal(H.resumeRow(1, 'ab12cd34', true, 1, ' · codex', 'old work'), '1. \u2066ab12cd34 *\u2069 · סבב אחד · codex · \u2068old work\u2069');
  // A value with marks of its own, or a line break or a control character that ends a paragraph (which ends every isolate), opens and closes nothing.
  const evil = 'a\u2069b\u2066c\u202ed\ne\u0085f\u001cg\u001eh\u0000i';
  for (const l of [H.pressed(true, { tool: evil, preview: evil }), H.resumeRow(1, 'ab12cd34', false, 2, '', evil), H.offer(evil, 'abc123', 30, 1, false)]) {
    assert.ok(!/[\u202a-\u202e\p{Cc}]/u.test(l), JSON.stringify(l));
    assert.match(l.replace(/[^\u2066-\u2069]/g, ''), /^([\u2066-\u2068]\u2069)+$/, JSON.stringify(l));
  }
  // The full command in the request itself, and an id to type, are never marked: they are copied.
  assert.ok(!/[\u2066-\u2069]/.test(H.permission('d640cc6a', 'Bash', 'touch x')));
  // An id copied from the list with a mark still resumes.
  assert.deepEqual(parseCommand('/resume \u2066ab12cd34'), { name: 'resume', selector: 'ab12cd34' });
});

test('a scheduled turn\'s failure: Angelia\'s own reason in Hebrew, outside text as it came; English as 0.4.46', () => {
  const why = (l: typeof LINES.en) => OWN_WHY.map((w) => l.scheduledFailed('job x', w));
  assert.deepEqual(why(LINES.en), ['stopped after 600 s', 'refused 10 times', 'claude is not installed where Angelia can find it', 'its agent was not started (angelia check-config on the host says why)', 'no answer', 'Angelia restarted', 'the profile became a customer one'].map((r) => `Scheduled job x did not finish: ${r}`));
  for (const l of why(LINES.he)) assert.match(l.split(': ')[1], /[\u05d0-\u05ea]/, l);
  assert.equal(LINES.en.scheduledFailed('job x', 'exit'), 'Scheduled job x did not finish: exit');
  assert.equal(LINES.he.scheduledFailed('job x', 'exit: boom'), 'הפעלה מתוזמנת (job x) לא הסתיימה: exit: boom');
});

test('the desk app knows a resumed session by the start of the line, in each language: it must not change alone', () => {
  for (const running of [false, true]) {
    assert.match(LINES.en.resumed('ab12cd34', 'x', running), /^Resumed \S+ · /);
    assert.match(LINES.he.resumed('ab12cd34', 'x', running), /^הסשן \S+ · /);
  }
});

test('a customer\'s chat is not in the Claude app, and no line for it says so', async () => {
  const { linesOf } = await import('../src/core/lines.js'), { withoutApp, WOKEN_LINE } = await import('../src/core/deliver/text.js');
  const { BUSY_PANE_LINE, screenOnlyLine } = await import('../src/brain/tui.js'), { screenAlarmLine } = await import('../src/core/screen-asks.js');
  for (const language of ['en', 'he'] as const) {
    const cfg = { profiles: { c: { role: 'customer', language }, o: { role: 'owner', language } }, defaults: {} } as never;
    const said = (n: string) => { const l = linesOf(cfg, n); return [l.bgPermission('x'), l.permAnswered(true, 'pane'), l.permAnswered(false, 'pane'), l.selfAsk(true), l.lateAnswer(), l.autoDenyFailed(), l.customerDialog()]; };
    assert.deepEqual(said('c').filter((x) => /Claude app|באפליקציית/.test(x)), []);
    assert.equal(said('o').filter((x) => /Claude app|באפליקציית/.test(x)).length, 6);
  }
  assert.equal(withoutApp(BUSY_PANE_LINE), 'The session is busy with another turn (in its pane); your message waits for it.');
  assert.equal(withoutApp(WOKEN_LINE), "Background work ended; the agent's answer is in the session, not posted here.");
  assert.match(withoutApp(screenAlarmLine({ name: 'n', tool: 'Bash', preview: 'p' })), /answer it in the pane \(tmux/);
  assert.match(withoutApp(screenOnlyLine('n')), /Answer it in the pane \(tmux/);
});
