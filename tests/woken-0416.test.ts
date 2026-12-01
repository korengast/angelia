import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ADR 0018: what a tmux-mode agent is told about the turns it starts by itself. Own state dir and socket
// before the brain modules load.
process.env.ANGELIA_STATE_DIR = mkdtempSync(join(tmpdir(), 'angelia-woken-'));
process.env.ANGELIA_TMUX_SOCKET = `angelia-test-woken-${process.pid}`;
const { TUI_WOKEN_NOTE, tuiSystem } = await import('../src/brain/tui.js');
const { claudeTuiArgv } = await import('../src/brain/argv.js');
const { Config } = await import('../src/instance/config/schema.js');

test('a tmux pane launches with the delivery note after the self prompt; print mode has none', () => {
  assert.match(TUI_WOKEN_NOTE, /angelia send "\$ANGELIA_SESSION_KEY"/);
  assert.match(TUI_WOKEN_NOTE, /\[SILENT\]/);
  assert.equal(tuiSystem(undefined), TUI_WOKEN_NOTE);
  assert.equal(tuiSystem('You are the profile "a".'), `You are the profile "a".\n${TUI_WOKEN_NOTE}`);
  const p = Config.parse({ profiles: { a: { cwd: '/tmp', tui: true } }, routes: [] }).profiles.a;
  const argv = claudeTuiArgv(p, { id: 'x', started: false }, 'claude', '/tmp/s.json', 'angelia-a-x', tuiSystem('self'));
  assert.equal(argv[argv.indexOf('--append-system-prompt') + 1], `self\n${TUI_WOKEN_NOTE}`);
});

test('woken_line is a boolean on a profile, unset by default', () => {
  const c = Config.parse({ profiles: { a: { cwd: '/tmp', tui: true, woken_line: false }, b: { cwd: '/tmp', tui: true } }, routes: [] });
  assert.equal(c.profiles.a.woken_line, false);
  assert.equal(c.profiles.b.woken_line, undefined);
  assert.throws(() => Config.parse({ profiles: { a: { cwd: '/tmp', woken_line: 'no' } }, routes: [] }));
});
