import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/instance/config/schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fake-tui.sh');
const hasTmux = (() => { try { execFileSync('tmux', ['-V']); return true; } catch { return false; } })();

test('a pane that outlived a restart is relaunched only when its launch changed and it is idle', { skip: !hasTmux && 'no tmux', timeout: 60_000 }, async (t) => {
  // Own socket and own state dir, so nothing here can touch a live Angelia.
  const socket = `angelia-test-${process.pid}`;
  const state = mkdtempSync(join(tmpdir(), 'angelia-tuirl-'));
  process.env.ANGELIA_TMUX_SOCKET = socket;
  process.env.ANGELIA_STATE_DIR = state;
  const { TuiBrain } = await import('../src/brain/tui.js');
  const tmux = (...a: string[]) => execFileSync('tmux', ['-L', socket, ...a], { encoding: 'utf8' }).trim();
  t.after(() => { try { tmux('kill-server'); } catch { /* already gone */ } });

  const cwd = mkdtempSync(join(tmpdir(), 'angelia-tuirl-cwd-'));
  const profile = Config.parse({ profiles: { x: { cwd, tui: true } }, routes: [] }).profiles.x;
  const session = { id: '11111111-2222-3333-4444-555555555555', started: true };
  const brain = (system: string) => new TuiBrain(profile, session, { bin: FAKE, system });
  const ready = async (b: InstanceType<typeof TuiBrain>) => { b.start(); return (b as any).ready as Promise<string | null>; };
  const panePid = (name: string) => tmux('list-panes', '-t', name, '-F', '#{pane_pid}');

  const first = brain('v1');
  assert.equal(await ready(first), null);
  const pid1 = panePid(first.name);
  const fp = join(state, 'tui', first.name, 'launch.sha256');
  assert.ok(existsSync(fp));

  // Same launch after a "restart": reattached, not relaunched.
  assert.equal(await ready(brain('v1')), null);
  assert.equal(panePid(first.name), pid1);

  // New self prompt, idle pane: relaunched, resumed, fingerprint updated.
  const second = brain('v2');
  assert.equal(await ready(second), null);
  const pid2 = panePid(first.name);
  assert.notEqual(pid2, pid1);
  assert.equal(readFileSync(fp, 'utf8'), (second as any).fingerprint(true));
  assert.match(tmux('list-panes', '-t', first.name, '-F', '#{pane_start_command}'), /--resume 11111111-2222-3333-4444-555555555555/);

  // A compile that changes the profile's denies: relaunched too, since Claude reads settings at launch.
  const { mkdirSync: md, writeFileSync: wf } = await import('node:fs');
  md(join(cwd, '.claude'), { recursive: true });
  wf(join(cwd, '.claude', 'angelia-compiled.json'), JSON.stringify({ version: 1, deny: ['Read(~/.angelia/env)'], additionalDirectories: [], mcpServers: [], mcpStrict: false }));
  assert.equal(await ready(brain('v2')), null);
  const pid3 = panePid(first.name);
  assert.notEqual(pid3, pid2);

  // A customer pane an older version linked to the Claude app (its settings file has no word against it), at
  // work as the daemon came back: not cut, and launched again without the link before the next turn, though
  // background work is open there. The fake CLI takes no paste, so the turn itself fails after that.
  const customer = Config.parse({ profiles: { x: { cwd, tui: true, role: 'customer' } }, routes: [] }).profiles.x;
  const c = new TuiBrain(customer, { id: '99999999-2222-3333-4444-555555555555', started: true }, { bin: FAKE, relaunchSettleMs: 50, promptTimeoutMs: 1500, landMs: 300 });
  const logs: string[] = [], file = join(mkdtempSync(join(tmpdir(), 'angelia-tuirl-p-')), 't.jsonl');
  c.on('log', (l: string) => logs.push(l));
  const command = () => tmux('list-panes', '-t', c.name, '-F', '#{pane_start_command}');
  const born = async (frame: string) => {
    tmux('new-session', '-d', '-s', c.name, '-x', '220', '-y', '50', 'env', `FAKE_TUI_FRAME=${frame}`, FAKE, '--remote-control', c.name);
    md(join(state, 'tui', c.name), { recursive: true });
    wf(join(state, 'tui', c.name, 'settings.json'), '{"hooks":{}}');
    await new Promise((r) => setTimeout(r, 300));
  };
  const run = async () => { for await (const e of c.turn('hello')) if (e.kind === 'result') return; };
  await born('pane-busy.txt');
  assert.equal(await ready(c), null);
  await run();
  assert.match(command(), /--remote-control/, 'never in the middle of a turn');
  tmux('kill-session', '-t', c.name);
  await born('pane-idle.txt');
  (c as any).up = true;
  (c as any).transcript = file;
  const at = new Date().toISOString();
  wf(file, [
    { type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 9', run_in_background: true } }] } },
    { type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Command running in background with ID: b1' }] }, toolUseResult: { backgroundTaskId: 'b1' } },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n');
  // tmux does not end the old pane: nothing is typed into it, the chat is told, and the next message tries again.
  const tm = (c as any).tm.bind(c), sentKeys: string[] = [], linkedPid = panePid(c.name);
  (c as any).tm = async (a: string[], ...rest: unknown[]) => { if (/paste|send-keys/.test(a[0])) sentKeys.push(a[0]); return a[0] === 'kill-session' ? { code: 1, out: '', err: 'no way' } : tm(a, ...rest); };
  const results: any[] = [];
  for await (const e of c.turn('hello')) if (e.kind === 'result') results.push(e);
  assert.deepEqual(results.map((e) => [e.isError, e.keep, e.reason]), [[true, true, 'not delivered: its session could not be started again']]);
  assert.deepEqual([sentKeys, panePid(c.name)], [[], linkedPid]);
  assert.ok(logs.some((l) => /could not be ended \(no way\); the message was not typed/.test(l)) && !logs.some((l) => /launched again/.test(l)), logs.join('\n'));
  (c as any).tm = tm;
  await run();
  assert.doesNotMatch(command(), /--remote-control/);
  assert.match(command(), /--resume 99999999/);
  assert.equal(JSON.parse(readFileSync(join(state, 'tui', c.name, 'settings.json'), 'utf8')).disableRemoteControl, true);
  assert.equal(logs.filter((l) => /was still linked to the Claude app/.test(l)).length, 1, logs.join('\n'));
  const pid = panePid(c.name);
  await run();
  assert.equal(panePid(c.name), pid, 'once');

  // A pane from before fingerprints, in the middle of a turn: left alone.
  tmux('kill-session', '-t', first.name);
  tmux('new-session', '-d', '-s', first.name, '-x', '220', '-y', '50', 'env', 'FAKE_TUI_FRAME=pane-busy.txt', FAKE);
  const busyPid = panePid(first.name);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await ready(brain('v3')), null);
  assert.equal(panePid(first.name), busyPid);
});
