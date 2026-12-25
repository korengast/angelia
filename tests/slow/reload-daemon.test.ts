import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { tmp } from '../tmp.js';

/** The daemon itself, in a process and a folder of its own, with no platform: `angelia reload` from a terminal reaches it, and it runs on. */
const CLI = fileURLToPath(new URL('../../src/cli/cli.ts', import.meta.url));

test('angelia reload against a running daemon: nothing, a free field, a restart field, one that needs a yes, and one accepted on the host', { timeout: 120_000 }, async (t) => {
  const dir = tmp(t, 'angelia-reload-d-'), state = join(dir, 'st'), table = join(dir, 'routing.yaml');
  for (const d of ['a', 'new']) mkdirSync(join(dir, d));
  const raw: Record<string, any> = { defaults: { daemon_down_alert_minutes: 0 }, profiles: { a: { cwd: join(dir, 'a') } }, routes: [] };
  const edit = (f: () => void = () => {}) => { f(); writeFileSync(table, stringify(raw)); };
  edit();
  const env: NodeJS.ProcessEnv = { ...process.env, ANGELIA_STATE_DIR: state, HOME: dir, ANGELIA_TMUX_SOCKET: `angelia-reload-d-${process.pid}` };
  // Not this shell's: an agent's chat, or the service the tests may run under.
  for (const k of ['ANGELIA_SESSION_KEY', 'ANGELIA_API_TOKEN', 'ANGELIA_TURN_SECRET', 'INVOCATION_ID', 'JOURNAL_STREAM', 'XPC_SERVICE_NAME']) delete env[k];
  const daemon = spawn(process.execPath, ['--import', 'tsx', CLI, 'daemon', table], { env, stdio: 'ignore' });
  t.after(() => new Promise<void>((done) => { if (daemon.exitCode !== null) return done(); daemon.once('exit', () => done()); daemon.kill('SIGTERM'); }));
  const log = () => (existsSync(join(state, 'daemon.log')) ? readFileSync(join(state, 'daemon.log'), 'utf8') : '');
  for (const end = Date.now() + 30_000; !/daemon up pid=/.test(log());) { assert.ok(Date.now() < end && daemon.exitCode === null, log()); await new Promise((r) => setTimeout(r, 100)); }
  const cli = (...args: string[]) => { const r = spawnSync(process.execPath, ['--import', 'tsx', CLI, ...args], { env, encoding: 'utf8', timeout: 30_000 }); return [r.status, `${r.stdout}${r.stderr}`.trim()]; };
  assert.deepEqual(cli('reload'), [0, 'nothing to take: the daemon runs on the table as it is']);
  // A terminal is no profile's own agent: it has a yes only by angelia accept.
  edit(() => { raw.profiles.a.model = 'opus'; });
  assert.match(String(cli('reload')[1]), /^not taken: there is no direct chat with an owner/);
  assert.match(String(cli('accept', '--config', table)[1]), /Accepted\. angelia reload makes the running daemon take it/);
  assert.deepEqual(cli('reload'), [0, 'live now, with no restart: 1 change(s)']);
  edit(() => { raw.defaults.session_brief = false; });
  assert.deepEqual(cli('reload'), [1, 'not taken: these fields need a restart (/restart by the owner): defaults.session_brief']);
  edit(() => { delete raw.defaults.session_brief; raw.profiles.new = { cwd: join(dir, 'new') }; });
  const no = cli('reload');
  assert.equal(no[0], 1);
  assert.match(String(no[1]), /^not taken: there is no direct chat with an owner/);
  assert.equal(existsSync(join(dir, 'new', '.claude')), false);
  assert.equal(cli('accept', '--config', table)[0], 0);
  assert.deepEqual(cli('reload'), [0, 'live now, with no restart: 2 change(s)']);
  assert.ok(existsSync(join(dir, 'new', '.claude', 'settings.json')), 'compiled');
  assert.match(log(), /table live by=a terminal compiled=.*new/);
  assert.equal(daemon.exitCode, null);
});
