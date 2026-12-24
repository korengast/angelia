import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { grantRefusal, type TurnOrigin } from '../src/core/turn-origin.js';
import { ChatNotes } from '../src/core/session/notes.js';
import { GROUP, rig, turnOf, until } from './jobs-tools-rig.js';

// OriginItem.own_lines (ADR 0021): which posted lines stop the next request, over the real API. A file of its own: the time limit is per file.

/** A person's turn in GROUP that runs while `f` does; gives the turn, and its items beside the person's. */
async function during(s: Awaited<ReturnType<typeof rig>>, f: () => Promise<void>) {
  const turn = s.orch.handle({ platform: 'telegram', chat: '-100', sender: '10', senderName: '10', text: 'SLOW please', isGroup: true, mentioned: true, media: [] });
  await until(() => { const o = s.orch.turnOrigin(GROUP); return o.running && !o.pending; });
  const o = s.orch.turnOrigin(GROUP) as Extract<TurnOrigin, { running: true }>;
  await f();
  await turn;
  return { o, rest: o.items.slice(1).map((x) => [x.kind, x.own_lines]) };
}
const change = async (s: Awaited<ReturnType<typeof rig>>, body: Record<string, unknown>, status: number) => { const r = await s.agent(GROUP, undefined, body); assert.equal(r.status, status, JSON.stringify(r.body)); };
const addHi = (name: string) => ({ action: 'add', name, job: { every: '1d', send: 'hi', chat: GROUP } });

/** The posted lines GROUP's agent has not read: is each one Angelia's own? */
const marks = (s: Awaited<ReturnType<typeof rig>>) => (s.orch as unknown as { notes: ChatNotes }).notes.unseen(GROUP).notes.map((n) => n.ownLine);

test('"Job x added" does not stop the next request; an owner grant is still refused', async (t) => {
  const s = await rig(t);
  assert.equal((await s.agent(GROUP, turnOf(GROUP, ['10']), addHi('x'))).status, 200);
  assert.deepEqual(marks(s), [true]);
  const next = await during(s, () => change(s, addHi('y'), 200));
  assert.deepEqual(next.rest, [['turn', true]]);
  assert.match(grantRefusal(next.o, { owners: true, openTasks: 0 }) ?? '', /not every message in this turn is from an owner/);
});

test('a line of someone else beside Angelia\'s own stops the request, also one that repeats its text as angelia', async (t) => {
  const s = await rig(t);
  await s.orch.notify(GROUP, 'back up', undefined, { ownLine: true });
  assert.equal((await s.call('/send', s.token, { key: GROUP, text: 'back up', source: 'angelia' })).status, 200);
  assert.equal((await s.call('/send', s.token, { key: GROUP, text: 'from a script', source: 'job digest' })).status, 200);
  assert.deepEqual(marks(s), [true, undefined, undefined]);
  // The mark is in the file: a restarted daemon reads it back.
  assert.deepEqual(new ChatNotes(join(s.inst, 'posted-lines.json')).unseen(GROUP).notes.map((n) => n.ownLine), [true, undefined, undefined]);
  assert.deepEqual((await during(s, () => change(s, addHi('z'), 403))).rest, [['turn', undefined], ['job', undefined], ['turn', true]]);
});

test('a receipt that quotes an old job is never the agent\'s own: the owner\'s text stays in it after the agent\'s edits', async (t) => {
  const s = await rig(t);
  const me = turnOf(GROUP, ['10']);
  assert.equal((await s.owner({ action: 'add', name: 'x', job: { every: '1d', send: 'OWNER TEXT', chat: GROUP } })).status, 200);
  for (const every of ['2d', '3d']) assert.equal((await s.agent(GROUP, me, { action: 'edit', name: 'x', job: { every } })).status, 200);
  assert.match(s.sent.at(-1)![1], /OWNER TEXT/);
  assert.equal((await s.agent(GROUP, me, { action: 'rm', name: 'x' })).status, 200);
  assert.deepEqual(marks(s), [undefined, undefined, undefined, undefined]);
  assert.deepEqual((await during(s, () => change(s, addHi('z'), 403))).rest, [['turn', undefined]]);
});
