import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { ALWAYS_FAILED_LINE, Orchestrator } from '../src/core/orchestrator.js';
import { ALWAYS_WINDOW_MS, alwaysCandidates, alwaysCode, alwaysKind, offerableRule, ruleHost } from '../src/core/always.js';
import { addApproveRule, samePolicy } from '../src/instance/approve-rule.js';
import type { DecisionEntry } from '../src/core/session/decisions.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));

test('offerable rules: one MCP tool, one domain that is a name, WebSearch; nothing else', () => {
  for (const r of ['WebSearch', 'mcp__gmail__search_threads', 'WebFetch(domain:docs.example.com)', 'WebFetch(domain:example.co.uk)']) assert.ok(offerableRule(r), r);
  for (const r of ['Bash(ls)', 'Bash', 'Edit', 'Read(~/x)', 'mcp__gmail', 'mcp__gmail__*', 'WebFetch', 'WebFetch(domain:1.2.3.4)', 'WebFetch(domain:co.uk)', 'WebFetch(domain:github.io)', 'WebFetch(domain:com)', 'WebFetch(domain:co.il)', 'WebFetch(domain:[::1])', 'Agent']) assert.ok(!offerableRule(r), r);
  assert.ok(!ruleHost('192.168.1.10') && !ruleHost('10.0.0.1') && !ruleHost('pages.dev') && ruleHost('me.github.io'));
  assert.equal(alwaysKind({ tool: 'WebFetch', input: { url: 'http://127.0.0.1:8080/' } }), undefined);
});

test('kinds: one MCP tool, one web domain, web search; never shell, files or subagents', () => {
  assert.equal(alwaysKind({ tool: 'mcp__gmail__search_threads', input: { q: 'x' } }), 'mcp__gmail__search_threads');
  assert.equal(alwaysKind({ tool: 'WebFetch', input: { url: 'https://Docs.Example.com/a?b=1' } }), 'WebFetch(domain:docs.example.com)');
  assert.equal(alwaysKind({ tool: 'WebSearch', input: { query: 'x' } }), 'WebSearch');
  for (const tool of ['Bash', 'Edit', 'Write', 'Read', 'Grep', 'Agent', 'Task', 'NotebookEdit']) assert.equal(alwaysKind({ tool, input: { command: 'ls', file_path: '/tmp/x' } }), undefined, tool);
  assert.equal(alwaysKind({ tool: 'WebFetch', input: { url: 'not a url' } }), undefined);
  assert.equal(alwaysKind({ tool: 'WebFetch', input: { url: 'http://localhost:3000/' } }), undefined, 'a host with no dot');
  assert.equal(alwaysKind(undefined), undefined);
});

const ask = { default: 'ask' as const, refuse: [], ask: [], approve: [] };
const yes = (kind: string, n: number, extra: Partial<DecisionEntry> = {}): DecisionEntry[] => Array.from({ length: n }, () => ({ at: new Date().toISOString(), key: 'k', decision: 'allowed' as const, by: 'the owner in the chat', kind, plain: true as const, owner: true as const, ...extra }));

test('candidates: enough yeses by the owner, almost no no, asked by the default, not passed already', () => {
  const k = 'WebFetch(domain:example.com)';
  assert.deepEqual(alwaysCandidates('a', yes(k, 30), 30, ask, '/').map((c) => [c.kind, c.yes, c.code]), [[k, 30, alwaysCode('a', k)]]);
  assert.deepEqual(alwaysCandidates('a', yes(k, 29), 30, ask, '/'), []);
  assert.deepEqual(alwaysCandidates('a', [...yes(k, 30), ...yes(k, 2, { decision: 'denied' })], 30, ask, '/'), [], 'more than 5% no');
  assert.equal(alwaysCandidates('a', [...yes(k, 40), ...yes(k, 2, { decision: 'denied' })], 30, ask, '/').length, 1);
  assert.deepEqual(alwaysCandidates('a', yes(k, 30, { owner: undefined }), 30, ask, '/'), [], 'only the instance owner\'s answers count');
  const old = new Date(Date.now() - ALWAYS_WINDOW_MS - 60_000).toISOString();
  assert.deepEqual(alwaysCandidates('a', [...yes(k, 20, { at: old }), ...yes(k, 20)], 30, ask, '/'), [], 'only the last 30 days');
  assert.equal(alwaysCandidates('a', [{ at: old, key: 'k', decision: 'offered', kind: k }, ...yes(k, 30)], 30, ask, '/')[0].offered, true, 'an offer of any age is not made again');
  assert.deepEqual(alwaysCandidates('a', yes('Bash(ls)', 40), 30, ask, '/'), [], 'a kind that is not offerable is never listed');
  assert.deepEqual(alwaysCandidates('a', yes(k, 30, { plain: undefined }), 30, ask, '/'), [], 'asked by a rule of its own: an approve rule would not pass it');
  assert.deepEqual(alwaysCandidates('a', yes(k, 30), 30, { ...ask, approve: [k] }, '/'), [], 'approved already');
  assert.deepEqual(alwaysCandidates('a', yes(k, 30), 0, ask, '/'), [], '0: never');
  assert.equal(alwaysCandidates('a', [...yes(k, 30), { at: '', key: 'k', decision: 'offered', kind: k }], 30, ask, '/')[0].offered, true);
});

/** Profile `a` (ask all) on the owner's DM (chat 1, whose user is an owner), another person's DM (chat 2) and a group; the brain asks once per turn for a fetch of example.com. */
function rig(always: unknown = []) {
  const cfg = Config.parse({
    profiles: { a: { cwd: here, permissions: 'ask' } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'a', owners: ['u1', '1'] }, { platform: 'telegram', chat: -100, profile: 'a', owners: ['u1'] }, { platform: 'telegram', chat: 2, profile: 'a' }],
    defaults: { max_out_per_min: 1000, always_offer_after: 3 },
  });
  const sent: { chat: string; text: string }[] = [], logs: string[] = [];
  const added: string[] = [];
  const o = new Orchestrator(cfg, { telegram: { send: async (chat: string, text: string) => { sent.push({ chat, text }); } } },
    { stateDir: mkdtempSync(join(tmpdir(), 'angelia-always-')), log: (l: string) => logs.push(l), bareAnswerMinMs: 0, addApproveRule: (p: string, r: string) => { if (always === 'throw') throw new Error('the table is being written'); added.push(`${p} ${r}`); return true; } });
  let n = 0;
  const pending = new Set<string>();
  const brain = {
    alive: true, lastUsedAt: 0, pendingPermissionCount: 0, version: '', on() { return this; }, start() {}, kill() {}, async release() {}, async stop() {},
    hasPendingPermission: (id: string) => [...pending].some((p) => p.startsWith(id)),
    answerPermission: (id: string) => { const f = [...pending].find((p) => p.startsWith(id)); if (!f) return false; pending.delete(f); return true; },
    async *turn() {
      const id = `abcdef${String(++n).padStart(2, '0')}-0000-4000-8000-000000000000`;
      pending.add(id);
      yield { kind: 'permission', id, tool: 'WebFetch', preview: 'https://example.com/x', request: { tool: 'WebFetch', input: { url: 'https://example.com/x', prompt: 'read' } } };
      while (pending.size) await new Promise((r) => setTimeout(r, 10));
      yield { kind: 'result', text: 'read it', isError: false };
    },
  };
  const brains = (o as unknown as { brains: Map<string, unknown> }).brains;
  brains.set('telegram:1', brain);
  brains.set('telegram:-100', brain);
  brains.set('telegram:2', brain);
  return { o, sent, logs, added, n: () => n };
}

const msg = (chat: string, text: string): Inbound => ({ platform: 'telegram', chat, sender: chat === '2' ? 'u2' : 'u1', senderName: 'Owner', text, isGroup: chat.startsWith('-'), mentioned: true, media: [], at: Date.now() });

async function yesOnce(r: ReturnType<typeof rig>, chat: string): Promise<void> {
  const p = r.o.handle(msg(chat, 'read the page'));
  await new Promise((res) => setTimeout(res, 60));
  await r.o.handle(msg(chat, `yes abcdef${String(r.n()).padStart(2, '0')}`));
  await p;
}

test('after enough yeses in a private chat the rule is offered once; /always <code> adds it', async (t) => {
  const r = rig(); t.after(() => r.o.shutdown());
  for (let k = 0; k < 2; k++) await yesOnce(r, '1');
  assert.ok(!r.sent.some((s) => s.text.includes('/always')), 'not yet');
  await yesOnce(r, '1');
  const offers = r.sent.filter((s) => s.text.includes('/always '));
  assert.equal(offers.length, 1);
  const code = alwaysCode('a', 'WebFetch(domain:example.com)');
  assert.equal(offers[0].text, `You said yes to WebFetch(domain:example.com) 3 times in this profile. Send /always ${code} to approve it from now on without being asked; it adds the rule to this profile's permissions in routing.yaml. This is offered once; /always lists the offers.`);
  await yesOnce(r, '1');
  assert.equal(r.sent.filter((s) => s.text.includes('/always ')).length, 1, 'once');
  await r.o.handle(msg('1', '/always'));
  assert.equal(r.sent.at(-1)!.text, `Approve rules you can add (send /always <code>):\n${code} WebFetch(domain:example.com): yes 4 times`);
  await r.o.handle(msg('1', '/always zzzzzz'));
  assert.equal(r.sent.at(-1)!.text, 'No offer zzzzzz. /always lists them.');
  await r.o.handle(msg('1', `/always ${code}`));
  assert.deepEqual(r.added, ['a WebFetch(domain:example.com)']);
  assert.match(r.sent.at(-1)!.text, /^Added to profile a: approve WebFetch\(domain:example\.com\)\./);
});

test('never offered in a group, and /always there is refused', async (t) => {
  const r = rig(); t.after(() => r.o.shutdown());
  for (let k = 0; k < 4; k++) await yesOnce(r, '-100');
  assert.ok(!r.sent.some((s) => s.text.includes('/always')), r.sent.map((s) => s.text).join(' | '));
  await r.o.handle(msg('-100', '/always'));
  assert.equal(r.sent.at(-1)!.text, 'Not in a group: send /always in your private chat with the bot.');
});

test('another person\'s private chat with the profile: their yeses never earn an offer, and /always is not theirs', async (t) => {
  const r = rig(); t.after(() => r.o.shutdown());
  for (let k = 0; k < 4; k++) await yesOnce(r, '2');
  assert.ok(!r.sent.some((s) => s.text.includes('/always')), r.sent.map((s) => s.text).join(' | '));
  // The owner earned one in their own chat; the other person can neither list nor add it.
  for (let k = 0; k < 3; k++) await yesOnce(r, '1');
  const code = alwaysCode('a', 'WebFetch(domain:example.com)');
  await r.o.handle(msg('2', '/always'));
  assert.equal(r.sent.at(-1)!.text, 'Only an owner of this chat can do that.');
  await r.o.handle(msg('2', `/always ${code}`));
  assert.equal(r.sent.at(-1)!.text, 'Only an owner of this chat can do that.');
  assert.deepEqual(r.added, []);
});

test('an MCP rule\'s offer says it passes any input to that tool', async () => {
  const { offerLine } = await import('../src/core/always.js');
  assert.match(offerLine({ kind: 'mcp__gmail__send', code: 'abc123', yes: 30, no: 0, offered: false }), /The rule passes any input to that tool, not only what you said yes to\./);
  assert.doesNotMatch(offerLine({ kind: 'WebSearch', code: 'abc123', yes: 30, no: 0, offered: false }), /any input/);
});

test('an onboard owner counts only on a platform where the table knows that id', () => {
  const cfg = Config.parse({
    profiles: { a: { cwd: here } },
    routes: [{ platform: 'telegram', chat: 555, profile: 'a' }, { platform: 'whatsapp', chat: 'g@g.us', profile: 'a', owners: ['972500@s.whatsapp.net'] }],
    onboard: { owners: ['555', '972500'] },
  });
  const o = new Orchestrator(cfg, {}, { stateDir: mkdtempSync(join(tmpdir(), 'angelia-always-')) });
  const owner = (key: string, sender: string) => (o as unknown as { instanceOwner(k: string, s: string): boolean }).instanceOwner(key, sender);
  assert.equal(owner('telegram:555', '555'), true, 'its own private chat on Telegram');
  assert.equal(owner('whatsapp:g@g.us', '555@s.whatsapp.net'), false, 'a Telegram id means nothing on WhatsApp');
  assert.equal(owner('whatsapp:g@g.us', '972500@s.whatsapp.net'), true);
  assert.equal(owner('telegram:555', '972500'), false, 'a WhatsApp number means nothing on Telegram');
});

test('addApproveRule: a table behind a link is written where it is, the link kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-approve-'));
  const cwd = join(dir, 'p'); mkdirSync(cwd);
  const real = join(dir, 'real.yaml'), table = join(dir, 'routing.yaml');
  writeFileSync(real, `telegram: { token_env: QA_TG }\nprofiles:\n  a:\n    cwd: ${cwd}\nroutes:\n  - { platform: telegram, chat: 1, profile: a }\n`);
  symlinkSync(real, table);
  const cfg = Config.parse({ profiles: { a: { cwd } }, routes: [] });
  assert.equal(addApproveRule({ table, cfg, profile: 'a', rule: 'WebSearch', instance: dir }), true);
  assert.ok(lstatSync(table).isSymbolicLink());
  assert.match(readFileSync(real, 'utf8'), /- WebSearch/);
});

test('a table that cannot take the rule: nothing changes, the chat hears why', async (t) => {
  const r = rig('throw'); t.after(() => r.o.shutdown());
  for (let k = 0; k < 3; k++) await yesOnce(r, '1');
  await r.o.handle(msg('1', `/always ${alwaysCode('a', 'WebFetch(domain:example.com)')}`));
  assert.equal(r.sent.at(-1)!.text, ALWAYS_FAILED_LINE);
  assert.ok(r.logs.some((l) => l.endsWith('the table is being written')), 'the detail is in the log');
});

test('addApproveRule: the rule goes under permissions.approve, the layout stays, the change is accepted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-approve-'));
  const cwd = join(dir, 'p'); mkdirSync(cwd);
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, `# my table\ntelegram: { token_env: QA_TG }\nprofiles:\n  a:\n    cwd: ${cwd}   # keep me\n    permissions: ask\n  b:\n    cwd: ${cwd}\n    permissions:\n      default: ask\n      approve: [Bash(git status)]\nroutes:\n  - { platform: telegram, chat: 1, profile: a }\n  - { platform: telegram, chat: 2, profile: b }\n`);
  const cfg = Config.parse({ profiles: { a: { cwd }, b: { cwd } }, routes: [] });
  assert.equal(addApproveRule({ table, cfg, profile: 'a', rule: 'WebSearch', instance: dir }), true);
  assert.equal(addApproveRule({ table, cfg, profile: 'b', rule: 'mcp__gmail__search', instance: dir }), true);
  const now = readFileSync(table, 'utf8');
  assert.match(now, /^# my table\n/); assert.match(now, /# keep me/);
  assert.match(now, /^ {4}permissions:\n {6}default: ask\n {6}approve:\n {8}- WebSearch\n/m);
  assert.match(now, /approve: \[ Bash\(git status\), mcp__gmail__search \]|approve: \[Bash\(git status\), mcp__gmail__search\]/);
  assert.deepEqual(cfg.profiles.a.permissions, { default: 'ask', refuse: [], ask: [], approve: ['WebSearch'] });
  assert.equal(addApproveRule({ table, cfg, profile: 'a', rule: 'WebSearch', instance: dir }), false, 'there already');
  // An edit nobody accepted stops it, untouched.
  writeFileSync(table, now.replace('# keep me', '# keep me\n    shell: true'));
  assert.throws(() => addApproveRule({ table, cfg, profile: 'a', rule: 'WebFetch(domain:x.com)', instance: dir }), /not adding the rule: the routing table has 1 change/);
  assert.throws(() => addApproveRule({ table, cfg, profile: 'a', rule: 'Bash(', instance: dir }), /not a rule/);
});

test('addApproveRule: a load that refuses the rule (a group others talk in) puts the table back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-approve-'));
  const cwd = join(dir, 'p'); mkdirSync(cwd);
  const table = join(dir, 'routing.yaml');
  const text = `telegram: { token_env: QA_TG }\nprofiles:\n  a:\n    cwd: ${cwd}\nroutes:\n  - { platform: telegram, chat: -100, profile: a, owners: [u1], allow_from: ['*'] }\n`;
  writeFileSync(table, text);
  const cfg = Config.parse({ profiles: { a: { cwd } }, routes: [] });
  assert.throws(() => addApproveRule({ table, cfg, profile: 'a', rule: 'WebSearch', instance: dir }), /people other than the owners/);
  assert.equal(readFileSync(table, 'utf8'), text);
});

test('addApproveRule: permissions through a YAML alias are copied, with their refuse and ask rules; the anchor stays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-approve-'));
  const cwd = join(dir, 'p'); mkdirSync(cwd);
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, `telegram: { token_env: QA_TG }\nprofiles:\n  b:\n    cwd: ${cwd}\n    permissions: &strict\n      default: ask\n      refuse: [Bash(rm *)]\n      ask: [Bash(git push *)]\n  a:\n    cwd: ${cwd}\n    permissions: *strict\nroutes:\n  - { platform: telegram, chat: 1, profile: a }\n`);
  chmodSync(table, 0o644);
  const cfg = Config.parse({ profiles: { a: { cwd }, b: { cwd } }, routes: [] });
  assert.equal(addApproveRule({ table, cfg, profile: 'a', rule: 'WebSearch', instance: dir }), true);
  assert.deepEqual(cfg.profiles.a.permissions, { default: 'ask', refuse: ['Bash(rm *)'], ask: ['Bash(git push *)'], approve: ['WebSearch'] });
  const now = readFileSync(table, 'utf8');
  assert.match(now, /permissions: &strict\n {6}default: ask\n {6}refuse: \[ ?Bash\(rm \*\) ?\]\n {6}ask: \[ ?Bash\(git push \*\) ?\]\n {2}a:/, 'the anchor as it was');
  assert.equal(statSync(table).mode & 0o777, 0o644, 'the table keeps its mode');
});

test('addApproveRule: only offerable rules; the check after the edit wants the old levels plus the one rule', () => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-approve-'));
  const cwd = join(dir, 'p'); mkdirSync(cwd);
  const table = join(dir, 'routing.yaml');
  writeFileSync(table, `telegram: { token_env: QA_TG }\nprofiles:\n  a:\n    cwd: ${cwd}\nroutes:\n  - { platform: telegram, chat: 1, profile: a }\n`);
  const cfg = Config.parse({ profiles: { a: { cwd } }, routes: [] });
  assert.throws(() => addApproveRule({ table, cfg, profile: 'a', rule: 'Bash(ls)', instance: dir }), /not a rule \/always may add/);
  assert.throws(() => addApproveRule({ table, cfg, profile: 'a', rule: 'WebFetch(domain:10.0.0.1)', instance: dir }), /not a rule \/always may add/);
  const p = { default: 'ask' as const, refuse: ['Bash(rm *)'], ask: [], approve: ['WebSearch'] };
  assert.ok(samePolicy(p, { ...p, approve: ['WebSearch'] }));
  assert.ok(!samePolicy({ ...p, refuse: [] }, p), 'a refuse rule lost');
  assert.ok(!samePolicy({ ...p, approve: ['WebSearch', 'Bash'] }, p), 'more approved');
  assert.ok(!samePolicy({ ...p, default: 'approve' }, p));
});

test('the offers made are kept in a file of their own: a cut decision log never brings one back', async () => {
  const { OfferedFile } = await import('../src/core/session/decisions.js');
  const dir = mkdtempSync(join(tmpdir(), 'angelia-offered-'));
  new OfferedFile(dir).add('a', 'WebSearch');
  const set = new OfferedFile(dir).of('a');
  assert.deepEqual([...set], ['WebSearch']);
  assert.equal(statSync(join(dir, 'kept', 'always-offered.json')).mode & 0o777, 0o600);
  assert.equal(alwaysCandidates('a', yes('WebSearch', 30), 30, ask, '/', Date.now(), set)[0].offered, true);
});

test('yeses from the desk app in someone else\'s private chat earn no offer there', async (t) => {
  const r = rig(); t.after(() => r.o.shutdown());
  for (let k = 0; k < 4; k++) {
    const p = r.o.handle(msg('2', 'read the page'));
    await new Promise((res) => setTimeout(res, 60));
    assert.ok(r.o.answerPermission('telegram:2', `abcdef${String(r.n()).padStart(2, '0')}`, true));
    await p;
  }
  assert.ok(!r.sent.some((s) => s.text.includes('/always')), r.sent.map((s) => s.text).join(' | '));
});
