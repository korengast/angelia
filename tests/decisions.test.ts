import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { DecisionLog, logLine, maskRequest } from '../src/core/session/decisions.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [] });

test('the decision log: one private file per profile, read back oldest first, credentials masked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-dec-'));
  const log = new DecisionLog(dir);
  log.add('a', { key: 'telegram:1', decision: 'approved', tool: 'Bash', what: 'git status', rule: 'approve: Bash(git status)' });
  log.add('a', { key: 'telegram:2', decision: 'denied', tool: 'Bash', what: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz" x', by: 'the owner in the chat', reason: 'not now' });
  log.add('נוף', { key: 'telegram:3', decision: 'refused', tool: 'Bash', what: 'rm -rf /' });
  const files = readdirSync(join(dir, 'kept', 'decisions'));
  assert.equal(files.length, 2, files.join(' '));
  for (const f of files) assert.equal(statSync(join(dir, 'kept', 'decisions', f)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, 'kept', 'decisions')).mode & 0o777, 0o700);
  const a = log.read('a');
  assert.deepEqual(a.map((e) => e.decision), ['approved', 'denied']);
  assert.doesNotMatch(a[1].what!, /abcdefghijklmnop/);
  assert.equal(a[1].reason, 'not now');
  assert.deepEqual(log.recent('a', 'telegram:2', 10).map((e) => e.decision), ['denied']);
  assert.equal(log.read('נוף').length, 1);
});

test('the decision log is cut at its size: the older half is kept as .1, and both are read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-dec-'));
  const log = new DecisionLog(dir, { maxBytes: 2000 });
  for (let n = 0; n < 40; n++) log.add('a', { key: 'k', decision: 'approved', tool: 'Bash', what: `command ${n} ${'x'.repeat(60)}` });
  const files = readdirSync(join(dir, 'kept', 'decisions')).sort();
  assert.equal(files.length, 2, files.join(' '));
  assert.ok(files.some((f) => f.endsWith('.1.jsonl')));
  const all = log.read('a');
  assert.ok(all.length < 40 && all.length > 10, String(all.length));
  assert.match(all.at(-1)!.what!, /^command 39 /);
});

test('the decision log never writes through a link', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-dec-'));
  const logs: string[] = [];
  const log = new DecisionLog(dir, { log: (l) => logs.push(l) });
  log.add('a', { key: 'k', decision: 'approved' });
  const [file] = readdirSync(join(dir, 'kept', 'decisions'));
  const target = join(dir, 'elsewhere');
  writeFileSync(target, '');
  const path = join(dir, 'kept', 'decisions', file);
  // Replace the file with a link: the next write is refused, not followed.
  unlinkSync(path);
  symlinkSync(target, path);
  log.add('a', { key: 'k', decision: 'approved' });
  assert.equal(statSync(target).size, 0);
  assert.ok(logs.some((l) => l.startsWith('decision log not written profile=a')), logs.join('\n'));
});

test('the approvals counted today survive a new log over the same folder (a restart)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-dec-'));
  const one = new DecisionLog(dir);
  one.add('a', { key: 'k', decision: 'approved' });
  one.add('a', { key: 'k', decision: 'approved' });
  one.add('a', { key: 'k', decision: 'refused' });
  assert.equal(one.approvedToday('a'), 2);
  const two = new DecisionLog(dir);
  assert.equal(two.approvedToday('a'), 2);
  const tomorrow = new DecisionLog(dir, { now: () => Date.now() + 86_400_000 });
  assert.equal(tomorrow.approvedToday('a'), 0);
});

test('a log line says when, what was decided, by what, and the request', () => {
  const now = new Date(2026, 11, 1, 15, 0).getTime();
  assert.equal(logLine({ at: new Date(2026, 11, 1, 14, 2).toISOString(), key: 'k', decision: 'approved', tool: 'Bash', what: 'git status', rule: 'approve: Bash(git status)' }, now), '14:02 approved (by rule Bash(git status)) · Bash: git status');
  assert.equal(logLine({ at: new Date(2026, 10, 30, 9, 5).toISOString(), key: 'k', decision: 'denied', tool: 'Bash', what: 'rm x', by: 'the owner in the chat', reason: 'not now' }, now), '30 Nov 09:05 denied (by the owner in the chat) · Bash: rm x · reason: not now');
});

/** Profile `a` on a DM; the brain asks for each request in turn, then answers. */
function rig(profile: Record<string, unknown>, stateDir = mkdtempSync(join(tmpdir(), 'angelia-cap-'))) {
  const cfg = Config.parse({ profiles: { a: { cwd: here, ...profile } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], defaults: { max_out_per_min: 1000 } });
  const sent: string[] = [], logs: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string) => { sent.push(text); } } }, { stateDir, log: (l: string) => logs.push(l) });
  const given: { id: string; allow: boolean }[] = [];
  let n = 0;
  const brain = {
    alive: true, lastUsedAt: 0, pendingPermissionCount: 0, version: '', on() { return this; }, start() {}, kill() {}, async release() {}, async stop() {},
    hasPendingPermission: () => true,
    answerPermission: (id: string, allow: boolean) => { given.push({ id, allow }); return true; },
    async *turn() {
      for (const cmd of ['git status', 'git log']) yield { kind: 'permission', id: `abcdef${String(++n).padStart(2, '0')}-0000-4000-8000-000000000000`, tool: 'Bash', preview: cmd, request: { tool: 'Bash', input: { command: cmd } } };
      yield { kind: 'result', text: 'done', isError: false };
    },
  };
  (o as unknown as { brains: Map<string, unknown> }).brains.set('telegram:1', brain);
  return { o, sent, logs, given, stateDir };
}

test('the default daily cap is 1000', () => {
  assert.equal(Config.parse({ profiles: {}, routes: [] }).defaults.max_auto_approvals_per_day, 1000);
});

test('daily cap: past max_auto_approvals_per_day the levels ask instead, the chat hears why once, and /log shows it all', async (t) => {
  const r = rig({ permissions: { default: 'ask', approve: ['Bash(git *)'] }, max_auto_approvals_per_day: 1 }); t.after(() => r.o.shutdown());
  await r.o.handle(dm('go'));
  assert.equal(r.given.length, 1, 'the first approved');
  const asked = r.sent.filter((s) => s.includes('🔐'));
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^Profile a has had 1 requests approved by its rules today, its daily limit/);
  assert.ok(r.logs.some((l) => /the profile's 1 approvals for today are used/.test(l)), r.logs.join('\n'));
  await r.o.handle(dm('/log'));
  const log = r.sent.at(-1)!;
  assert.match(log, /^Last 2 permission decisions in this chat:\n\d\d:\d\d approved \(by rule Bash\(git \*\)\) · Bash: git status\n\d\d:\d\d capped \(asked: daily cap reached\) · Bash: git log$/);

  // A second turn the same day: the cap line is not said again.
  const before = r.sent.length;
  await r.o.handle(dm('again'));
  const more = r.sent.slice(before).filter((s) => s.includes('🔐'));
  // Both asked: git log is still open from the first turn, but a request joins only one of its own turn.
  assert.equal(more.length, 2);
  assert.ok(!r.logs.some((l) => l.startsWith('permission joined')), r.logs.join('\n'));
  assert.equal(r.logs.filter((l) => /approvals for today are used/.test(l)).length, 1, 'the cap is logged once a day');
  assert.ok(more.every((s) => !s.startsWith('Profile a has had')), more.join(' | '));
});

test('daily cap: the count holds through a restart; 0 means no cap', async (t) => {
  const first = rig({ permissions: { default: 'ask', approve: ['Bash(git *)'] }, max_auto_approvals_per_day: 2 }); t.after(() => first.o.shutdown());
  await first.o.handle(dm('go'));
  assert.equal(first.given.length, 2);
  const again = rig({ permissions: { default: 'ask', approve: ['Bash(git *)'] }, max_auto_approvals_per_day: 2 }, first.stateDir); t.after(() => again.o.shutdown());
  await again.o.handle(dm('go'));
  assert.equal(again.given.length, 0, 'both asked: the day\'s two are used');
  const off = rig({ permissions: { default: 'ask', approve: ['Bash(git *)'] }, max_auto_approvals_per_day: 0 }, first.stateDir); t.after(() => off.o.shutdown());
  await off.o.handle(dm('go'));
  assert.equal(off.given.length, 2);
});

test('an answered request is logged with who answered', async (t) => {
  const r = rig({ permissions: 'ask' }); t.after(() => r.o.shutdown());
  const p = r.o.handle(dm('go'));
  await new Promise((res) => setTimeout(res, 100));
  await r.o.handle(dm('no abcdef01'));
  await p;
  await r.o.handle(dm('/log'));
  assert.match(r.sent.at(-1)!, /denied \(by the owner in the chat\) · Bash: git status/);
});

test('credentials are masked before the cut: URL userinfo, curl -u, --password=, mysql -p; -p elsewhere stays', () => {
  assert.equal(maskRequest('git clone https://someone:s3cretpw@github.com/x/y'), 'git clone https://<redacted>@github.com/x/y');
  assert.equal(maskRequest('curl -u admin:hunter22 https://x'), 'curl -u <redacted> https://x');
  assert.equal(maskRequest('curl --user=admin:hunter22 https://x'), 'curl --user=<redacted> https://x');
  assert.equal(maskRequest('tool --password=hunter22 run'), 'tool --password=<redacted> run');
  assert.equal(maskRequest('mysql -uroot -phunter22 db'), 'mysql -uroot -p<redacted> db');
  assert.equal(maskRequest('find . -print && mkdir -p a'), 'find . -print && mkdir -p a');
  assert.equal(maskRequest('sshpass -p hunter22 ssh host'), 'sshpass -p <redacted> ssh host');
  assert.equal(maskRequest('echo x | gh auth login --with-token ghp_short'), 'echo x | gh auth login --with-token <redacted>');
  assert.equal(maskRequest('curl --user "admin:pass word" https://x'), 'curl --user <redacted> https://x');
  assert.equal(maskRequest("curl -u 'admin:pw' https://x"), 'curl -u <redacted> https://x');
  assert.equal(maskRequest('API_KEY=ab1 GH_TOKEN=x DB_PASS="p" MY_SECRET=s run'), 'API_KEY=<redacted> GH_TOKEN=<redacted> DB_PASS=<redacted> MY_SECRET=<redacted> run');
  assert.equal(maskRequest('openssl enc -aes256 -k hunter22 -in f'), 'openssl enc -aes256 -k <redacted> -in f');
  assert.equal(maskRequest('LANG=C ls'), 'LANG=C ls');
  assert.equal(maskRequest('curl -uadmin:pw https://x'), 'curl -u<redacted> https://x');
  assert.equal(maskRequest('tool --password hunter2 go'), 'tool --password <redacted> go');
  assert.equal(maskRequest('docker login -u me -p pw registry.io'), 'docker login -u me -p <redacted> registry.io');
  assert.equal(maskRequest('curl -H "Authorization: Basic YWJjOmRlZg==" x'), 'curl -H "Authorization: Basic <redacted>" x');
  assert.equal(maskRequest('curl -H "X-Api-Key: k1" x'), 'curl -H "X-Api-Key: <redacted>" x');
  assert.equal(maskRequest(`curl -d '{"user":"a","password":"p"}' x`), `curl -d '{"user":"a","password":"<redacted>"}' x`);
  const dir = mkdtempSync(join(tmpdir(), 'angelia-dec-'));
  const log = new DecisionLog(dir);
  // The secret straddles the 160-character cut: masked first, so no half of it is kept.
  log.add('a', { key: 'k', decision: 'approved', tool: 'Bash', what: `${'x'.repeat(140)} curl -u admin:hunter2hunter2hunter2 https://example.com` });
  const what = log.read('a')[0].what!;
  assert.doesNotMatch(what, /hunter/);
  assert.ok(what.length <= 161, String(what.length));
});

test('a cut file carries the day\'s count: approvals counted through two cuts and a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-dec-'));
  const log = new DecisionLog(dir, { maxBytes: 1500 });
  for (let n = 0; n < 60; n++) log.add('a', { key: 'k', decision: 'approved', tool: 'Bash', what: `command ${n} ${'y'.repeat(40)}` });
  assert.equal(log.approvedToday('a'), 60);
  assert.ok(log.read('a').some((e) => e.decision === 'carried'));
  assert.equal(new DecisionLog(dir, { maxBytes: 1500 }).approvedToday('a'), 60, 'the older entries are gone; the carried count is not');
  assert.ok(!log.recent('a', 'k', 100).some((e) => e.decision === 'carried'), '/log does not show it');
});

test('the decision log is not read through a link', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-dec-'));
  const log = new DecisionLog(dir);
  log.add('a', { key: 'k', decision: 'approved' });
  const [file] = readdirSync(join(dir, 'kept', 'decisions'));
  const path = join(dir, 'kept', 'decisions', file);
  const other = join(dir, 'other.jsonl');
  writeFileSync(other, `${JSON.stringify({ at: new Date().toISOString(), key: 'k', decision: 'approved' })}\n`.repeat(5));
  unlinkSync(path);
  symlinkSync(other, path);
  assert.deepEqual(new DecisionLog(dir).read('a'), []);
});
