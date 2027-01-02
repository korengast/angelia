import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';
import { loadConfig } from '../src/instance/config/load.js';
import { DEFAULT_PROMPT, onboardChat, onboardingPrompt, profileName } from '../src/instance/onboard.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { readRecord } from '../src/capabilities/compile.js';
import type { Inbound } from '../src/core/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-claude.mjs');
const tmp = () => mkdtempSync(join(tmpdir(), 'angelia-onboard-'));

test('a profile is named after the chat, stays unique, and falls back to the chat id', () => {
  const none = () => false;
  assert.equal(profileName('Family Trip 2027!', 'x@g.us', none), 'family-trip-2027');
  assert.equal(profileName('σημειώσεις ταξιδιού', 'x@g.us', none), 'σημειώσεις-ταξιδιού');
  assert.equal(profileName(undefined, '120363000000000007@g.us', none), 'chat-000007');
  assert.equal(profileName('🎉', '-100200', none), 'chat-100200');
  const taken = new Set(['trip', 'trip-2']);
  assert.equal(profileName('Trip', 'x', (n) => taken.has(n)), 'trip-3');
});

test('the shipped prompt says it is the default, and that comment never reaches the agent', () => {
  const raw = readFileSync(DEFAULT_PROMPT, 'utf8');
  assert.match(raw, /default onboarding prompt/i);
  assert.match(raw, /onboard\.prompt/);
  const p = onboardingPrompt(DEFAULT_PROMPT, { profile: 'trip', folder: '/f/trip', instructions: 'CLAUDE.md', chat: 'whatsapp:x@g.us', chat_name: 'Trip' });
  assert.doesNotMatch(p, /<!--|\{profile\}|\{folder\}/);
  assert.match(p, /"trip", with its folder at \/f\/trip/);
  assert.match(p, /whatsapp:x@g\.us \(Trip\)/);
});

function table(extra = '') {
  const dir = tmp();
  const path = join(dir, 'routing.yaml');
  writeFileSync(path, `# my table, comments stay
profiles:
  a: {cwd: ${dir}}
routes:
  # the first chat
  - {platform: telegram, chat: 1, profile: a, owners: ["15550000001"], allow_from: ["15550000001", "15550000002", "15550000003"]}
telegram: {}
whatsapp: {}
defaults: {unmatched: onboard}
onboard:
  owners: ["15550000001"]
  allow_from: ["15550000001", "15550000002"]
  folder: ${join(dir, 'agents')}
  mention: any
  profile: {permission_mode: acceptEdits, model: some-model}
${extra}`);
  return { dir, path };
}

test('onboarding writes the profile, the route and the folder, and adds them to the live config', () => {
  const t = table();
  const cfg = loadConfig(t.path);
  const before = readFileSync(t.path, 'utf8');
  const made = onboardChat({ table: t.path, cfg, platform: 'whatsapp', chat: 'new@g.us', chatName: 'Home Reno', now: new Date('2026-09-21T10:00:00Z'), tmux: () => 'ok', instance: join(t.dir, 'instance') });
  assert.equal(made.name, 'home-reno');
  assert.equal(made.folder, join(t.dir, 'agents', 'home-reno'));
  assert.match(readFileSync(join(made.folder, 'CLAUDE.md'), 'utf8'), /still being set up/);

  const text = readFileSync(t.path, 'utf8');
  const added = text.split('\n').filter((l) => !before.split('\n').includes(l));
  assert.deepEqual(added, [
    '  home-reno:', '    permission_mode: acceptEdits', '    model: some-model', '    tui: true', `    cwd: ${made.folder}`,
    '  # Onboarded 2026-09-21 from "Home Reno".',
    '  - {platform: whatsapp, chat: new@g.us, profile: home-reno, mention: any, owners: ["15550000001"], allow_from: ["15550000001", "15550000002"]}',
  ], 'only the new profile and route are new; every other line is as it was');
  assert.equal(text.split('\n').length, before.split('\n').length + added.length);
  assert.ok(readdirSync(t.dir).some((f) => f.endsWith('.bak')), 'the old table is kept');

  const again = loadConfig(t.path);
  assert.equal(again.profiles['home-reno'].model, 'some-model');
  assert.equal(again.profiles['home-reno'].cwd, made.folder);
  assert.equal(cfg.profiles['home-reno'].model, 'some-model', 'live config has the profile');
  assert.ok(cfg.routes.some((r) => r.chat === 'new@g.us' && r.profile === 'home-reno' && r.allow_from.length === 2));
  assert.match(made.prompt, /"home-reno"/);

  delete cfg.onboard!.allow_from;
  const second = onboardChat({ table: t.path, cfg, platform: 'whatsapp', chat: 'other@g.us', chatName: 'Home Reno', instance: join(t.dir, 'instance') });
  assert.equal(second.name, 'home-reno-2');
  assert.match(readFileSync(t.path, 'utf8'), /owners: \["15550000001"\], allow_from: \["15550000001"\]\}/, 'the same list twice is written twice, not as a YAML anchor');
});

test('onboarding holds the table lock: while another writer has it, a clean refusal with no path, nothing made (L6)', () => {
  const t = table();
  const cfg = loadConfig(t.path);
  const before = readFileSync(t.path, 'utf8');
  writeFileSync(`${t.path}.lock`, String(process.pid)); // a live writer: this process
  assert.throws(() => onboardChat({ table: t.path, cfg, platform: 'whatsapp', chat: 'new@g.us', chatName: 'Home Reno', instance: join(t.dir, 'instance') }),
    (e: Error) => e.message === 'not onboarding: the routing table is being written by another process; try again in a moment');
  assert.equal(readFileSync(t.path, 'utf8'), before);
  assert.deepEqual(Object.keys(cfg.profiles), ['a']);
  rmSync(`${t.path}.lock`);
  assert.equal(onboardChat({ table: t.path, cfg, platform: 'whatsapp', chat: 'new@g.us', chatName: 'Home Reno', instance: join(t.dir, 'instance') }).name, 'home-reno');
});

test('a new profile gets its capabilities compiled before its first turn', () => {
  const t = table();
  writeFileSync(t.path, readFileSync(t.path, 'utf8').replace('defaults: {unmatched: onboard}', `capabilities:\n  private: {kind: directory, path: ${t.dir}}\ndefaults: {unmatched: onboard, deny: [private]}`));
  const made = onboardChat({ table: t.path, cfg: loadConfig(t.path), platform: 'whatsapp', chat: 'n@g.us', chatName: 'Deny Me', instance: join(t.dir, 'instance') });
  assert.ok(readRecord(made.folder), 'compiled');
  assert.match(readFileSync(join(made.folder, '.claude', 'settings.json'), 'utf8'), /"deny"/);
});

test('in the default folder the workspace repo is made if missing, and each new profile is one commit', async () => {
  const t = table();
  writeFileSync(t.path, readFileSync(t.path, 'utf8').replace(/  folder: .*\n/, ''));
  const instance = join(t.dir, 'instance');
  const made = onboardChat({ table: t.path, cfg: loadConfig(t.path), platform: 'whatsapp', chat: 'n@g.us', chatName: 'Kept', instance });
  assert.equal(made.folder, join(instance, 'workspace', 'profiles', 'kept'));
  // The commit runs off the event loop: the new chat's reply does not wait for git.
  assert.doesNotMatch(execFileSync('git', ['log', '--format=%s'], { cwd: join(instance, 'workspace'), encoding: 'utf8' }), /Onboard kept/);
  assert.equal(await made.git, 'committed');
  const log = execFileSync('git', ['log', '--format=%s', '--name-only'], { cwd: join(instance, 'workspace'), encoding: 'utf8' });
  // The deny floor is compiled into the new profile and lands in the same commit as its instructions.
  assert.match(log, /^Onboard kept\n\nprofiles\/kept\/\.claude\/angelia-compiled\.json\nprofiles\/kept\/\.claude\/settings\.json\nprofiles\/kept\/CLAUDE\.md/);
  assert.match(log, /Angelia workspace: initial skeleton/);

  const remote = join(t.dir, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: join(instance, 'workspace') });
  const pushed = onboardChat({ table: t.path, cfg: loadConfig(t.path), platform: 'whatsapp', chat: 'm@g.us', chatName: 'Sent', instance });
  assert.equal(await pushed.git, 'committed and pushed');
  assert.match(execFileSync('git', ['--git-dir', remote, 'log', '--format=%s', 'main'], { encoding: 'utf8' }), /^Onboard sent\n/);
});

test('a table that would not load is put back as it was', async () => {
  const t = table();
  const cfg = loadConfig(t.path);
  // Its own instance: without one, onboarding reads (and could write) the real ~/.angelia.
  const instance = join(t.dir, 'instance');
  const { writeAccepted } = await import('../src/instance/accepted.js');
  writeAccepted(cfg, instance);
  const before = readFileSync(t.path, 'utf8');
  // Written, then refused by the loader: bypassPermissions next to a folder holding .env.
  writeFileSync(join(t.dir, '.env'), '');
  cfg.onboard!.profile = { permission_mode: 'bypassPermissions', add_dirs: [t.dir] };
  assert.throws(() => onboardChat({ table: t.path, cfg, platform: 'whatsapp', chat: 'n@g.us', chatName: 'X', instance }), /\.env/);
  assert.equal(readFileSync(t.path, 'utf8'), before);
  assert.ok(!('x' in cfg.profiles));
});

test('a failure before the table is committed leaves no folder and no profile; the owner\'s prompt gone is such a failure', async () => {
  const { writeAccepted } = await import('../src/instance/accepted.js');
  const { newProfileWiring } = await import('../src/instance/onboard.js');
  const setup = () => {
    const t = table(), cfg = loadConfig(t.path), instance = join(t.dir, 'instance');
    writeAccepted(cfg, instance);
    const go = () => onboardChat({ table: t.path, cfg, platform: 'whatsapp', chat: 'n@g.us', chatName: 'X', instance });
    return { ...t, cfg, instance, go, folder: join(t.dir, 'agents', 'x'), before: readFileSync(t.path, 'utf8') };
  };
  const clean = (s: ReturnType<typeof setup>) => {
    assert.equal(existsSync(s.folder), false, 'the new folder is gone');
    assert.equal(readFileSync(s.path, 'utf8'), s.before);
    assert.ok(!('x' in s.cfg.profiles) && !s.cfg.routes.some((r) => r.chat === 'n@g.us'));
    assert.equal(newProfileWiring({ table: s.path, cfg: s.cfg, instance: s.instance }).check('X'), 'x', 'the name is free again');
  };
  const gone = setup();
  gone.cfg.onboard!.prompt = join(gone.dir, 'removed.md');
  assert.throws(gone.go, /ENOENT/);
  clean(gone);
  // After the mkdir: the written table is refused by the loader.
  const refused = setup(), profile = refused.cfg.onboard!.profile;
  writeFileSync(join(refused.dir, '.env'), '');
  refused.cfg.onboard!.profile = { permission_mode: 'bypassPermissions', add_dirs: [refused.dir] };
  assert.throws(refused.go, /\.env/);
  refused.cfg.onboard!.profile = profile;
  clean(refused);
});

test('after the table is committed nothing takes the folder away: with the prompt removed later, the profile loads and gets the shipped prompt', async () => {
  const { writeAccepted } = await import('../src/instance/accepted.js');
  const { newProfileWiring } = await import('../src/instance/onboard.js');
  const t = table(), cfg = loadConfig(t.path), instance = join(t.dir, 'instance'), prompt = join(t.dir, 'mine.md');
  writeAccepted(cfg, instance);
  writeFileSync(prompt, 'my own prompt for {profile}');
  cfg.onboard!.prompt = prompt;
  const w = newProfileWiring({ table: t.path, cfg, instance, after: async () => { rmSync(prompt); throw new Error('a step after the commit'); } });
  await assert.rejects(w.make('n@g.us', 'X', '1'), /after the commit/);
  assert.ok(existsSync(join(t.dir, 'agents', 'x', 'CLAUDE.md')));
  assert.equal(loadConfig(t.path).routes.find((r) => r.chat === 'n@g.us')?.profile, 'x');
  assert.match(w.prompt('x', 'n@g.us', 'X'), /Your job now/, 'a restart goes on without the file');
});

test('a table that cannot be put back keeps the new folder it names, so it still loads', async () => {
  const { writeAccepted } = await import('../src/instance/accepted.js');
  const t = table(), cfg = loadConfig(t.path), instance = join(t.dir, 'instance');
  writeAccepted(cfg, instance);
  // A step after the write fails (only grok's asks for the self block), and the table can no longer be written.
  cfg.onboard!.profile = { backend: 'grok' };
  const self = () => { chmodSync(t.path, 0o444); throw new Error('compile broke'); };
  assert.throws(() => onboardChat({ table: t.path, cfg, platform: 'whatsapp', chat: 'n@g.us', chatName: 'X', instance, self }), /compile broke; and the table was not put back/);
  assert.ok(existsSync(join(t.dir, 'agents', 'x', 'CLAUDE.md')));
  assert.ok(loadConfig(t.path).profiles.x);
  assert.ok(!('x' in cfg.profiles), 'not live');
});

test('a folder someone else makes meanwhile is refused, and stays', async () => {
  const { writeAccepted } = await import('../src/instance/accepted.js');
  const t = table(), cfg = loadConfig(t.path), instance = join(t.dir, 'instance'), folder = join(t.dir, 'agents', 'x');
  writeAccepted(cfg, instance);
  // The table's clock is read after the name was chosen and before the folder is made.
  const now = new Date();
  now.toISOString = () => { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'theirs'), ''); return '2026-01-01T00:00:00.000Z'; };
  const before = readFileSync(t.path, 'utf8');
  assert.throws(() => onboardChat({ table: t.path, cfg, platform: 'whatsapp', chat: 'n@g.us', chatName: 'X', instance, now }), /EEXIST/);
  assert.ok(existsSync(join(folder, 'theirs')));
  assert.equal(readFileSync(t.path, 'utf8'), before);
});

test('the onboard block is checked when the table loads', () => {
  const dir = tmp();
  const write = (y: string) => { const p = join(dir, `t${Math.random()}.yaml`); writeFileSync(p, `profiles: {a: {cwd: ${dir}}}\nroutes: []\n${y}`); return p; };
  assert.throws(() => loadConfig(write('defaults: {unmatched: onboard}\n')), /needs an onboard/);
  assert.throws(() => loadConfig(write('onboard: {owners: []}\n')), /at least one sender/);
  assert.throws(() => loadConfig(write('onboard: {owners: ["1"], profile: {permission_mode: yolo}}\n')), /onboard\.profile\.permission_mode/);
  assert.throws(() => loadConfig(write('onboard: {owners: ["1"], profile: {cwd: /x}}\n')), /onboard\.folder/);
  assert.equal(loadConfig(write('defaults: {unmatched: onboard}\nonboard: {owners: ["1"]}\n')).defaults.unmatched, 'onboard');
});

function orch(owners = ['u1'], skip: string[] = [], mention?: 'required' | 'any', noTmux?: 'missing' | 'old') {
  const cfg = Config.parse({
    profiles: { a: { cwd: here } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }],
    defaults: { unmatched: 'onboard', max_out_per_min: 1000 }, onboard: { owners, skip, mention },
  });
  const sent: { chat: string; text: string }[] = [];
  const made: string[] = [];
  const sender = { send: async (chat: string, text: string) => { sent.push({ chat, text }); }, chatName: async () => 'Trip' };
  const onboard = (i: Inbound, chatName?: string) => {
    made.push(`${i.chat}/${chatName}`);
    cfg.profiles.trip = cfg.profiles.a;
    cfg.routes.push({ platform: i.platform, chat: i.chat, profile: 'trip', allow_from: [], owners: owners });
    return { name: 'trip', prompt: 'SETUP PROMPT', ...(noTmux ? { noTmux } : {}) };
  };
  const o = new Orchestrator(cfg, { telegram: sender, whatsapp: sender }, { stateDir: tmp(), bins: { 'claude-code': FAKE }, onboard });
  return { o, sent, made };
}
const msg = (sender: string, text: string): Inbound => ({ platform: 'whatsapp', chat: 'new@g.us', sender, senderName: 'N', text, isGroup: true, mentioned: true, media: [] });

test('an owner in an unknown chat gets a new profile, whose first turn carries the prompt', async (t) => {
  const { o, sent, made } = orch(); t.after(() => o.shutdown());
  await Promise.all([o.handle(msg('u1', 'plan our trip')), o.handle(msg('u1', 'and hotels'))]);
  assert.deepEqual(made, ['new@g.us/Trip'], 'made once, even with two messages in flight');
  assert.match(sent[0].text, /I made a profile for it, named trip/);
  assert.match(sent[1].text, /^echo: SETUP PROMPT\n\n\[whatsapp group new@g\.us · N \(u1\)\]\n\nplan our trip$/);
  assert.match(sent[2].text, /^echo: \[whatsapp group new@g\.us · N \(u1\)\]\n\nand hotels$/, 'the prompt goes once');
  assert.equal(o.map.getActive('whatsapp:new@g.us')!.label, 'plan our trip', 'the session is labelled with the message, not the prompt');
});

test('a profile made with no tmux: the chat hears it with the line about the new profile', async (t) => {
  const { o, sent } = orch(['u1'], [], undefined, 'old'); t.after(() => o.shutdown());
  await o.handle(msg('u1', 'hello'));
  assert.equal(sent.filter((s) => /tmux is too old .*trip runs in print mode/.test(s.text)).length, 1);
  assert.match(sent.find((s) => /tmux is too old .*trip runs in print mode/.test(s.text))!.text, /^New chat\. I made a profile for it/);
});

test('anyone else in an unknown chat is dropped without a word, and a command makes nothing', async (t) => {
  const { o, sent, made } = orch(); t.after(() => o.shutdown());
  await o.handle(msg('stranger', 'hi'));
  await o.handle(msg('u1', '/help'));
  assert.deepEqual(made, []);
  assert.equal(sent.length, 0);
});

test('in a group, an owner starts a profile only by addressing the bot; a DM needs no mention', async (t) => {
  const { o, sent, made } = orch(); t.after(() => o.shutdown());
  await o.handle({ ...msg('u1', 'lunch anyone?'), mentioned: false });
  assert.deepEqual(made, [], 'an owner chatting in a group the bot sits in makes nothing');
  assert.equal(sent.length, 0);
  await o.handle({ ...msg('u1', 'hello there'), chat: 'u1', isGroup: false, mentioned: false });
  assert.deepEqual(made, ['u1/Trip']);
});

test('with onboard.mention: any, an owner starts a group profile without a mention; a stranger still cannot', async (t) => {
  const { o, made } = orch(['u1'], [], 'any'); t.after(() => o.shutdown());
  await o.handle({ ...msg('stranger', 'hi all'), mentioned: false });
  assert.deepEqual(made, []);
  await o.handle({ ...msg('u1', 'lunch anyone?'), mentioned: false });
  assert.deepEqual(made, ['new@g.us/Trip']);
});

test('a chat on the skip list is never onboarded, even for an owner', async (t) => {
  const { o, sent, made } = orch(['u1'], ['whatsapp:new@g.us']); t.after(() => o.shutdown());
  await o.handle(msg('u1', 'hello'));
  assert.deepEqual(made, []);
  assert.equal(sent.length, 0);
  assert.throws(() => Config.parse({ profiles: {}, routes: [], onboard: { owners: ['1'], skip: ['new@g.us'] } }), /platform:chat/);
});

test('onboarding builds only on the accepted table, and records the table it wrote as accepted', async () => {
  const { readAccepted, writeAccepted } = await import('../src/instance/accepted.js');
  const t = table();
  const instance = join(t.dir, 'instance');
  const cfg = loadConfig(t.path);
  writeAccepted(cfg, instance);
  // An agent edits the table: onboarding would hand every new chat a shell.
  writeFileSync(t.path, readFileSync(t.path, 'utf8').replace('profile: {permission_mode: acceptEdits, model: some-model}', 'profile: {permission_mode: acceptEdits, model: some-model, shell: true}'));
  const before = readFileSync(t.path, 'utf8');
  assert.throws(() => onboardChat({ table: t.path, cfg, platform: 'whatsapp', chat: 'n@g.us', chatName: 'Late', instance }), /not onboarding: the routing table has 1 change\(s\) the owner has not accepted/);
  assert.equal(readFileSync(t.path, 'utf8'), before, 'the table is not touched');

  writeAccepted(loadConfig(t.path), instance);
  const made = onboardChat({ table: t.path, cfg, platform: 'whatsapp', chat: 'n@g.us', chatName: 'Late', instance });
  assert.ok(readAccepted(instance)!.profiles[made.name], 'the new profile is part of the accepted table');
});

test('a Hebrew group name onboards on an accepted table, with no confirm (master, 2026-10-10)', async () => {
  const { writeAccepted, readAccepted } = await import('../src/instance/accepted.js');
  const t = table();
  const instance = join(t.dir, 'instance');
  const cfg = loadConfig(t.path);
  writeAccepted(cfg, instance);
  const made = onboardChat({ table: t.path, cfg, platform: 'whatsapp', chat: 'hebrew@g.us', chatName: 'יומן מטבח ביתי', instance });
  assert.equal(made.name, 'יומן-מטבח-ביתי');
  assert.ok(readAccepted(instance)!.profiles[made.name], 'recorded as accepted: the next /restart asks nothing');
});
