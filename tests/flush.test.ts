import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACCEPTED_FILE, writeAccepted } from '../src/instance/accepted.js';
import { ChatNotes } from '../src/core/session/notes.js';
import { PermissionRelay } from '../src/brain/tui-permissions.js';
import { Config } from '../src/instance/config/schema.js';

/** Every fsync and rename from here on, in order: a file renamed into place unflushed can be empty
 *  after a power loss. */
function steps(t: TestContext): string[] {
  const seen: string[] = [];
  const fsync = fs.fsyncSync, rename = fs.renameSync;
  t.mock.method(fs, 'fsyncSync', (fd: number) => { seen.push('fsync'); fsync(fd); });
  t.mock.method(fs, 'renameSync', (a: fs.PathLike, b: fs.PathLike) => { seen.push('rename'); rename(a, b); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return seen;
}

const dir = () => mkdtempSync(join(tmpdir(), 'angelia-flush-'));

test('the accepted table is flushed before it is renamed into place', (t) => {
  const state = dir();
  const seen = steps(t);
  writeAccepted(Config.parse({ profiles: {}, routes: [] }), state);
  assert.deepEqual(seen, ['fsync', 'rename'], 'power lost after the rename never leaves an empty file');
  assert.equal(statSync(join(state, ACCEPTED_FILE)).mode & 0o777, 0o600);
});

test('chat notes are renamed into place with no fsync: a burst of posted lines must not wait on the disk', (t) => {
  const path = join(dir(), 'posted-lines.json');
  const notes = new ChatNotes(path);
  const seen = steps(t);
  notes.add('telegram:1', 's1', 'done', 'owner');
  assert.deepEqual(seen, ['rename'], 'notes are not data anyone would miss; an fsync per line blocked the daemon ~20 ms each');
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('a TUI permission answer is flushed before it is renamed into place; the heartbeat only renamed', (t) => {
  const relay = new PermissionRelay(join(dir(), 'permissions'));
  relay.reset();
  fs.writeFileSync(join(relay.dir, '01a1aaaa-bbbb-4ccc-8ddd-000000000001.request.json'), JSON.stringify({ tool_name: 'Bash', at: 1 }));
  assert.equal(relay.take().length, 1);
  const seen = steps(t);
  relay.beat(1);
  assert.deepEqual(seen, ['rename'], 'a beat every second must not wait on the disk');
  assert.equal(JSON.parse(readFileSync(join(relay.dir, 'relay.json'), 'utf8')).at, 1);
  seen.length = 0;
  assert.ok(relay.answer('01a1aaaa-bbbb-4ccc-8ddd-000000000001', true));
  assert.deepEqual(seen, ['fsync', 'rename'], 'power lost after the rename never leaves an empty answer');
  assert.deepEqual(JSON.parse(readFileSync(join(relay.dir, '01a1aaaa-bbbb-4ccc-8ddd-000000000001.answer.json'), 'utf8')), { allow: true });
});
