import assert from 'node:assert/strict';
import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { HISTORY_FILE, lastDone, loadTasks, recordDone, saveTasks, TASKS_FILE, type Task } from '../src/schedule/store.js';
import { tmp } from './tmp.js';

const task: Task = { id: 'ab12cd34', profile: 'p', key: 'k', creator: 'u', group: false, at: '2026-12-01T09:00', tz: 'UTC', prompt: 'hi', tools: ['Read'], state: 'active', created: '2026-11-28T00:00:00Z', approval: 'none' };

test('round trip', (t) => {
  const d = tmp(t);
  saveTasks(d, [task]);
  assert.deepEqual(loadTasks(d), [task]);
  assert.equal(statSync(join(d, TASKS_FILE)).mode & 0o777, 0o600);
});

test('missing file', (t) => assert.deepEqual(loadTasks(tmp(t)), []));

test('corrupt file', (t) => {
  const d = tmp(t);
  writeFileSync(join(d, TASKS_FILE), '{nope');
  assert.throws(() => loadTasks(d), /tasks\.json is not valid/);
});

test('lastDone', (t) => {
  const d = tmp(t);
  for (let i = 0; i < 25; i++) recordDone(d, { id: `i${i}`, profile: 'p', key: 'a', creator: 'u', at: 't', result: 'ok' });
  recordDone(d, { id: 'b1', profile: 'p', key: 'b', creator: 'u', at: 't', result: 'ok' });
  assert.equal(lastDone(d, 'a').length, 20);
  assert.equal(lastDone(d, 'a')[0]!.id, 'i24');
  assert.equal(lastDone(d, undefined).length, 20);
  assert.equal(lastDone(d, undefined)[0]!.id, 'b1');
});

test('lastDone skips a torn line and a missing file', (t) => {
  const d = tmp(t);
  assert.deepEqual(lastDone(d, undefined), []);
  recordDone(d, { id: 'x', profile: 'p', key: 'a', creator: 'u', at: 't', result: 'ok' });
  appendFileSync(join(d, HISTORY_FILE), '{"id":"tor');
  assert.deepEqual(lastDone(d, 'a').map((r) => r.id), ['x']);
});
