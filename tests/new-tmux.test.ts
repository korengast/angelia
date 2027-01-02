import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { claudeTuiArgv, tuiSettings } from '../src/brain/argv.js';
import { pathWithBins } from '../src/brain/locate.js';
import { tableChanges, writeAccepted } from '../src/instance/accepted.js';
import { loadConfig } from '../src/instance/config/load.js';
import { Profile } from '../src/instance/config/schema.js';
import { tmuxStateOf, scrubTmuxServer, tmuxWarnings } from '../src/brain/tui-launch.js';
import { paneReap, paneSetup } from '../src/daemon/pane-setup.js';
import { runInit, type Ask, type InitDeps } from '../src/instance/init.js';
import { tmuxOffer, wantsTmux, type TmuxOffer } from '../src/instance/new-tmux.js';
import { newProfileWiring, onboardChat } from '../src/instance/onboard.js';
import { makeCustomer } from '../src/instance/set-role.js';
import { switchBackend } from '../src/instance/switch-backend.js';

/** tmux mode for new Claude Code profiles (ADR 0008, amended 2026-12-30). No test here starts a tmux. */
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => mkdtempSync(join(tmpdir(), 'angelia-newtmux-'));
const TMUX_Q = /tmux/;

/** The wizard for one profile (or two with `two`), answers by question; every question asked is kept. */
async function init(o: { clis?: string[]; tmux?: boolean; old?: boolean; offer?: (got: () => void) => TmuxOffer; yes?: boolean; mode?: string; two?: boolean }) {
  const dir = tmp(), said: string[] = [], asked: string[] = [];
  let here = !!o.tmux, more = !!o.two;
  const names = ['one', 'two'];
  const ask: Ask = {
    say: (l) => said.push(l),
    text: async (q, def) => (q.startsWith('Profile name') ? names.shift()! : def ?? ''),
    secret: async () => 'token',
    choose: async (q, options, def) => {
      if (q === 'Which one?') return (o.two ? 'advanced' : 'quick') as never;
      if (q === 'Permission mode') return (o.mode ?? 'acceptEdits') as never;
      return (def ?? options[0].key) as never;
    },
    confirm: async (q, def) => {
      if (TMUX_Q.test(q) || q === 'Is it installed now?') { asked.push(q); return o.yes ?? def!; }
      if (q.endsWith('Pair it?')) return true;
      if (q === 'Add another profile?') { const m = more; more = false; return m; }
      return false;
    },
  };
  const deps: InitDeps = {
    ask, stateDir: dir, verifyToken: async () => 'mybot', waitForChat: async () => ({ id: '1', title: 'me', isGroup: false }),
    hasBin: (b) => (b === 'tmux' ? here : (o.clis ?? ['claude']).includes(b)), linkWhatsApp: async () => {}, waitForWhatsAppChat: async () => { throw new Error('no'); },
    trustGrok: async () => true, cloneAngelia: () => '', ghReady: () => false, ...(o.old ? { tmuxState: () => (here ? 'ok' as const : 'old' as const) } : {}), ...(o.offer ? { tmux: o.offer(() => { here = true; }) } : {}),
  };
  const r = await runInit(deps);
  return { said, asked, raw: parse(readFileSync(r.configPath, 'utf8')) as { profiles: Record<string, { tui?: boolean }> }, cfg: loadConfig(r.configPath) };
}
const printed = (said: string[]) => said.filter((l) => /print mode \(tui: false\)/.test(l));

test('init with tmux: a Claude Code profile gets tui: true, with no question', async () => {
  for (const mode of ['acceptEdits', 'owner']) {
    const r = await init({ tmux: true, mode, offer: () => ({ command: 'x' }) });
    assert.equal(r.raw.profiles.main.tui, true, mode);
    assert.deepEqual([r.asked, printed(r.said)], [[], []]);
  }
});

test('init without tmux: Homebrew installs it on a yes; a no, or an install that fails, is print mode and one line', async () => {
  let ran = 0;
  const brew = (got: () => void) => ({ command: 'brew install tmux', install: () => { ran++; got(); } });
  const yes = await init({ offer: brew, yes: true, two: true });
  assert.deepEqual([ran, yes.asked.length, yes.raw.profiles.one.tui, yes.raw.profiles.two.tui], [1, 1, true, true], 'asked once for both');
  const no = await init({ offer: brew, yes: false, two: true });
  assert.deepEqual([ran, no.raw.profiles.one.tui, no.raw.profiles.two.tui, printed(no.said).length], [1, false, false, 1]);
  const broke = await init({ offer: () => ({ command: 'brew install tmux', install: () => { throw new Error('no network'); } }), yes: true });
  assert.equal(broke.raw.profiles.main.tui, false);
  assert.ok(broke.said.some((l) => /not installed: no network/.test(l)));
  assert.equal(printed(broke.said).length, 1);
});

test('init without tmux on Linux: the command is shown and never run; a yes counts only when tmux is there', async () => {
  const cmd = 'sudo apt-get install -y tmux';
  const lied = await init({ offer: () => ({ command: cmd }), yes: true });
  assert.ok(lied.said.some((l) => l.includes(cmd)));
  assert.equal(lied.raw.profiles.main.tui, false);
  const did = await init({ offer: (got) => ({ get command() { got(); return cmd; } }), yes: true });
  assert.equal(did.raw.profiles.main.tui, true);
});

test('init with nobody to answer: not asked, print mode, one line', async () => {
  const r = await init({});
  assert.deepEqual([r.asked, r.raw.profiles.main.tui, printed(r.said).length], [[], false, 1]);
});

test('init on another CLI: no tui key, no question, no line', async () => {
  const r = await init({ clis: ['codex'], offer: () => ({ command: 'x' }) });
  assert.equal(r.cfg.profiles.main.backend, 'codex');
  assert.ok(!('tui' in r.raw.profiles.main));
  assert.deepEqual([r.asked, printed(r.said)], [[], []]);
});

test('the offer: Homebrew runs on macOS only; on Linux the exact command, sudo in it unless root', () => {
  const ran: string[][] = [], run = (b: string, a: string[]) => { ran.push([b, ...a]); };
  const only = (...bins: string[]) => (b: string) => (bins.includes(b) ? `/x/${b}` : undefined);
  tmuxOffer(only('brew'), run, 'darwin', 501).install!();
  assert.deepEqual(ran, [['/x/brew', 'install', 'tmux']]);
  assert.match(tmuxOffer(only(), run, 'darwin', 501).command, /brew\.sh/);
  assert.equal(tmuxOffer(only(), run, 'darwin', 501).install, undefined);
  for (const [bin, uid, want] of [['apt-get', 1000, 'sudo apt-get install -y tmux'], ['apt-get', 0, 'apt-get install -y tmux'], ['dnf', 1000, 'sudo dnf install -y tmux']] as const) {
    const o = tmuxOffer(only(bin, 'brew'), run, 'linux', uid);
    assert.deepEqual([o.command, o.install], [want, undefined]);
  }
  assert.match(tmuxOffer(only(), run, 'linux', 1000).command, /package manager/);
});

/** A table with one old profile and an onboard: block. */
function table(profile = '{permission_mode: acceptEdits}', defaults = '') {
  const dir = tmp(), path = join(dir, 'routing.yaml'), instance = join(dir, 'instance');
  mkdirSync(join(dir, 'old'));
  writeFileSync(path, `profiles:\n  old: {cwd: ${join(dir, 'old')}}\nroutes:\n  - {platform: telegram, chat: 1, profile: old, owners: ["1"]}\ntelegram: {}\nwhatsapp: {}\ndefaults: {unmatched: onboard${defaults}}\nonboard:\n  owners: ["15550000001"]\n  folder: ${join(dir, 'agents')}\n  profile: ${profile}\n`);
  const cfg = loadConfig(path);
  writeAccepted(cfg, instance);
  return { dir, path, instance, cfg };
}
const make = (t: ReturnType<typeof table>, tmux?: boolean) => onboardChat({ table: t.path, cfg: t.cfg, platform: 'whatsapp', chat: '120363000000000005@g.us', chatName: 'Shop', instance: t.instance, ...(tmux === undefined ? {} : { tmux: () => (tmux ? 'ok' as const : 'missing' as const) }) });
const written = (t: ReturnType<typeof table>) => (parse(readFileSync(t.path, 'utf8')) as { profiles: Record<string, Record<string, unknown>> }).profiles;

test('onboarding: tui: true with tmux, tui: false and one line without; the old profile is as it was, and its mode is still print', () => {
  for (const tmux of [true, false]) {
    const t = table(), before = structuredClone(t.cfg), made = make(t, tmux);
    assert.equal(written(t).shop.tui, tmux);
    assert.equal(t.cfg.profiles.shop.tui, tmux);
    assert.equal(!!made.noTmux, !tmux);
    assert.deepEqual(written(t).old, { cwd: join(t.dir, 'old') });
    assert.equal(loadConfig(t.path).profiles.old.tui, false);
    // The list an owner reads names the key.
    assert.equal(tableChanges(before, t.cfg).includes('profiles.shop.tui: true'), tmux);
  }
});

test('onboarding: what the owner wrote in the table stands, and another CLI gets no key', () => {
  const cases: [string, string, unknown][] = [
    ['{tui: false}', '', false], ['{tui: true}', '', true], ['{}', ', tui: false', false],
    ['{backend: codex}', '', undefined], ['{backend: codex, tui: true}', '', undefined], ['{}', ', backend: codex', undefined],
    ['{backend: claude-code}', ', backend: codex, tui: false', true], // that default is codex's
  ];
  for (const [profile, defaults, want] of cases) {
    const t = table(profile, defaults), made = make(t, true);
    assert.equal(written(t).shop.tui, want, `${profile} ${defaults}`);
    assert.equal(made.noTmux, undefined);
  }
  const chosen = table('{tui: false}');
  assert.equal(wantsTmux(chosen.cfg), false);
  assert.equal(make(chosen, false).noTmux, undefined, 'print mode was the choice: nothing to say');
});

test('a tmux below 3.2 cannot start a pane: it counts as missing, and the line says it is too old', async (t) => {
  for (const [v, want] of [['tmux 3.1c', 'old'], ['tmux 2.9a', 'old'], ['tmux 3.2', 'ok'], ['tmux 3.4', 'ok'], ['tmux 3.10', 'ok'], ['tmux next-3.7', 'ok'], ['tmux master', 'ok'], [null, 'missing']] as const) assert.equal(tmuxStateOf(v), want, String(v));
  assert.match(tmuxWarnings({ a: Profile.parse({ cwd: '/x', tui: true }) }, 'tmux 3.0', 'linux')[0]!, /older than 3\.2: those chats cannot start/);
  const r = await init({ old: true });
  assert.equal(r.raw.profiles.main.tui, false);
  assert.match(printed(r.said)[0]!, /^tmux is too old \(3\.2 or newer is needed\), so main runs/);
  const up = await init({ old: true, offer: (got) => ({ command: 'brew install tmux', install: got }), yes: true });
  assert.equal(up.raw.profiles.main.tui, true);

  // Onboarding looks for tmux as the command line does, and asks it.
  const bin = tmp(), was = process.env.PATH;
  t.after(() => { process.env.PATH = was; });
  process.env.PATH = `${bin}:${was}`;
  for (const [v, tui, lack] of [['3.1c', false, 'old'], ['3.4', true, undefined]] as const) {
    writeFileSync(join(bin, 'tmux'), `#!/bin/sh\necho "tmux ${v}"\n`); chmodSync(join(bin, 'tmux'), 0o755);
    const x = table(), made = make(x);
    assert.deepEqual([written(x).shop.tui, made.noTmux], [tui, lack], v);
  }
});

test('before the first pane: tmux\'s folder is on the PATH, and one clean-up is waited for by every caller', async () => {
  const home = tmp(), bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\n'); chmodSync(join(bin, 'claude'), 0o755);
  const t = table(), env: NodeJS.ProcessEnv = { PATH: '/nonexistent' }, logs: string[] = [];
  let runs = 0, go!: (r: string[]) => void, fail!: (e: Error) => void;
  const ready = paneSetup({ cfg: t.cfg, env, log: (l) => logs.push(l), scrub: () => { runs++; return new Promise((a, b) => { go = a; fail = b; }); } });
  await ready();
  assert.equal(runs, 0, 'no tmux profile yet');
  make(t, true);
  t.cfg.profiles.shop.bin = join(bin, 'claude');
  let done = 0;
  const both = [ready(), ready()].map((p) => p.then(() => done++));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([runs, done], [1, 0], 'the second waits too');
  assert.ok(env.PATH!.split(':').includes(bin));
  fail(new Error('tmux did not answer in time'));
  await Promise.all(both);
  assert.equal(logs.filter((l) => /not checked for secrets \(tmux did not answer in time\)/.test(l)).length, 1);
  const again = ready();
  assert.equal(runs, 2, 'a failed one is tried again');
  go(['BOT_TOKEN']); await again;
  await ready();
  assert.equal(runs, 2, 'a good one is not');
  assert.ok(logs.some((l) => /took BOT_TOKEN out/.test(l)));
});

test('the clean-up says when tmux failed; no server running is nothing to clean', async () => {
  const bin = tmp(), say = (body: string) => { writeFileSync(join(bin, 'tmux'), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, 'tmux'), 0o755); };
  const env = { PATH: `${bin}:/usr/bin:/bin` };
  say('echo "no server running on /tmp/x" >&2; exit 1');
  assert.deepEqual(await scrubTmuxServer(['A'], env), []);
  say('echo "server exited unexpectedly" >&2; exit 1');
  await assert.rejects(scrubTmuxServer(['A'], env), /server exited unexpectedly/);
  say('case "$*" in *show-environment*) echo A=1;; *) echo "no way" >&2; exit 1;; esac');
  await assert.rejects(scrubTmuxServer(['A'], env), /no way/);
  assert.deepEqual(await scrubTmuxServer(['A'], { PATH: tmp() }), [], 'no tmux here: nothing to clean, and no line about it at each start');
});

test('the reap finds a tmux whose folder came on the PATH while the daemon ran', async () => {
  const bin = tmp(), env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }, logs: string[] = [];
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh\ncase "$*" in *list-sessions*) echo angelia-x-1;; *capture-pane*) cat ${join(import.meta.dirname, 'fixtures', 'pane-idle.txt')};; esac\n`); chmodSync(join(bin, 'tmux'), 0o755);
  const orch = { tuiPanes: () => ({ keep: new Set<string>(), prefixes: ['angelia-x-'], end: new Set<string>() }), idlePanes: () => [], mayEndPane: () => true, paneEnded: () => {} };
  const reap = paneReap({ orch, cfg: table().cfg, log: (l) => logs.push(l), env: () => ({ ...env, PATH: env.PATH }) });
  env.PATH = `${bin}:${env.PATH}`;
  await reap();
  assert.deepEqual(logs, ['tmux: ended 1 pane(s) no chat uses any more: angelia-x-1']);
});

test('why a profile made before is in print mode: want of tmux, or no reason to name', () => {
  const t = table(); make(t, false);
  const why = (state: 'ok' | 'missing' | 'old') => newProfileWiring({ table: t.path, cfg: t.cfg, instance: t.instance, tmux: () => state }).noTmux!('shop');
  assert.deepEqual([why('missing'), why('old'), why('ok')], ['missing', 'old', undefined]);
  t.cfg.profiles.shop.tui = true;
  assert.equal(why('missing'), undefined);
});

test('angelia profile add writes the key', () => {
  const t = table(), bin = tmp();
  writeFileSync(join(bin, 'tmux'), '#!/bin/sh\necho "tmux 3.7"\n'); chmodSync(join(bin, 'tmux'), 0o755);
  const out = execFileSync(process.execPath, ['--import', 'tsx', join(root, 'src/cli/cli.ts'), 'profile', 'add', 'whatsapp:120363000000000005@g.us', 'Shop'],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ANGELIA_STATE_DIR: t.instance, ANGELIA_CONFIG: t.path } });
  assert.match(out, /Made profile shop/);
  assert.equal(written(t).shop.tui, true);
});

test('a customer profile keeps tmux mode, with the customer launch', () => {
  const t = table('{role: owner}');
  make(t, true);
  const home = tmp();
  makeCustomer({ table: t.path, cfg: t.cfg, profile: 'shop', route: { platform: 'whatsapp', chat: '120363000000000005@g.us' }, instance: t.instance, home });
  assert.deepEqual([written(t).shop.role, written(t).shop.tui], ['customer', true]);
  const p = t.cfg.profiles.shop, argv = claudeTuiArgv(p, { id: 'ab12cd34', started: false }, 'claude', '/s.json', 'n');
  assert.equal(argv[argv.indexOf('--setting-sources') + 1], 'project,local');
  assert.ok(!argv[argv.indexOf('--tools') + 1].split(',').includes('Bash'));
  assert.ok(!('skipDangerousModePermissionPrompt' in tuiSettings(p, {})));
});

test('/backend: away from Claude Code the key is kept aside, back it returns; a profile made on another CLI gets none', () => {
  for (const tmux of [true, false]) {
    const t = table(); make(t, tmux);
    const go = (backend: 'codex' | 'claude-code') => switchBackend({ table: t.path, cfg: t.cfg, profile: 'shop', backend, instance: t.instance });
    go('codex');
    assert.ok(!('tui' in written(t).shop));
    go('claude-code');
    assert.equal(written(t).shop.tui, tmux);
  }
  const t = table('{backend: codex}'); make(t, true);
  switchBackend({ table: t.path, cfg: t.cfg, profile: 'shop', backend: 'claude-code', instance: t.instance });
  assert.ok(!('tui' in written(t).shop));
});

test('tmux mode accepts bypassPermissions for the owner, who chose it in the table; no other mode has the key', () => {
  const p = (permission_mode: string) => Profile.parse({ cwd: '/tmp/x', permission_mode, tui: true });
  assert.equal(tuiSettings(p('bypassPermissions'), {}).skipDangerousModePermissionPrompt, true);
  for (const m of ['default', 'acceptEdits', 'plan']) assert.ok(!('skipDangerousModePermissionPrompt' in tuiSettings(p(m), {})), m);
});

test('the daemon\'s PATH gets the folder of tmux when a profile runs in it', () => {
  const home = tmp(), bin = join(home, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'tmux'), '#!/bin/sh\n'); chmodSync(join(bin, 'tmux'), 0o755);
  const t = table('{}'); make(t, true);
  assert.ok(pathWithBins(t.cfg, { PATH: '/nonexistent' }, home).added.includes(bin));
  t.cfg.profiles.shop.tui = false;
  assert.ok(!pathWithBins(t.cfg, { PATH: '/nonexistent' }, home).added.includes(bin));
});
