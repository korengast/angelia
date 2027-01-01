import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatInfos, FAILED_MS, GAP_MS, LIMITED_MS, LINK_MS, NAME_MS } from '../src/core/chat-info.js';
import { Orchestrator, type Sender } from '../src/core/orchestrator.js';
import { pluginRuntimeOf } from '../src/daemon/plugin-runtime.js';
import { Config } from '../src/instance/config/schema.js';
import { PluginRegistry } from '../src/plugin/registry.js';
import type { DaemonRuntime } from '../src/plugin/types.js';

// runtime.chatInfo (ADR 0030): what is asked of the platform, how often, and what never goes out. The WhatsApp side of it is in
// whatsapp-adapter.test.ts.

// Its timers hold no process open, as the daemon is open anyway: here this one does.
const open = setInterval(() => {}, 1000);
after(() => clearInterval(open));

const LINK = 'https://chat.whatsapp.com/AbCdEfGh12345678';
const G = (n: number) => `whatsapp:12036300000000000${n}@g.us`;

/** A sender that counts what it is asked. `name` and `link`: its answers, or what it throws. */
function platform(more: Partial<Sender> & { name?: unknown; link?: unknown } = {}, gap = 1) {
  const asked: string[] = [], at: number[] = [], now = { at: 1_000_000 }, log: string[] = [], open = { now: 0, most: 0 };
  const say = async (what: string, v: unknown) => {
    asked.push(what);
    at.push(performance.now());
    open.most = Math.max(open.most, ++open.now);
    await new Promise((r) => setTimeout(r, 1));
    open.now--;
    if (v instanceof Error) throw v;
    return v as never;
  };
  const p = { name: 'Team' as unknown, link: LINK as unknown, asked, at, now, log, open, infos: undefined as unknown as ChatInfos };
  const sender: Sender = { send: async () => {}, chatName: (c) => say(`name ${c.slice(-6, -5)}`, p.name), presentInvite: (c) => say(`link ${c.slice(-6, -5)}`, p.link), ...more };
  if ('name' in more) p.name = more.name;
  if ('link' in more) p.link = more.link;
  p.infos = new ChatInfos((name) => (name === 'whatsapp' ? sender : undefined), (l) => log.push(l), () => now.at, gap, 50, 100);
  return p;
}

test('chat info: a name is asked once an hour, a link only when it is wanted and once in ten minutes', async () => {
  const p = platform();
  assert.deepEqual(await p.infos.get(G(1)), { name: 'Team' });
  assert.deepEqual(p.asked, ['name 1'], 'no link where none was asked for');
  assert.deepEqual(await p.infos.get(G(1), { link: true }), { name: 'Team', link: LINK });
  await Promise.all([p.infos.get(G(1), { link: true }), p.infos.get(G(1), { link: true })]);
  assert.deepEqual(p.asked, ['name 1', 'link 1']);
  p.now.at += LINK_MS;
  await Promise.all([p.infos.get(G(1), { link: true }), p.infos.get(G(1), { link: true })]);
  assert.deepEqual(p.asked, ['name 1', 'link 1', 'link 1'], 'two at once are one question');
  p.now.at += NAME_MS;
  p.name = 'A new\u0007 name\n of  it ';
  assert.deepEqual(await p.infos.get(G(1)), { name: 'A new name of it' });
});

test('chat info: one question at a time, and a link goes before the names that wait, with the name of its own chat', async () => {
  const p = platform();
  const names = [1, 2, 3, 4].map((n) => p.infos.get(G(n)));
  await p.infos.get(G(5), { link: true });
  await Promise.all(names);
  assert.equal(p.open.most, 1);
  assert.deepEqual(p.asked.slice(0, 3), ['name 1', 'name 5', 'link 5']);
  // Its name waits among the others already when the link is wanted.
  const q = platform(), list = [1, 2, 3, 4].map((n) => q.infos.get(G(n)));
  await q.infos.get(G(4), { link: true });
  await Promise.all(list);
  assert.deepEqual(q.asked, ['name 1', 'name 4', 'link 4', 'name 2', 'name 3']);
});

test('chat info: none to be had is null, not known is absent, and a failure is not asked again at once', async () => {
  const none = platform({ link: null });
  assert.deepEqual(await none.infos.get(G(1), { link: true }), { name: 'Team', link: null });
  const p = platform({ link: new Error(`broke at ${LINK}`), name: new Error('gone') });
  assert.deepEqual(await p.infos.get(G(1), { link: true }), {});
  await p.infos.get(G(1), { link: true });
  assert.equal(p.asked.length, 2);
  assert.equal(p.log.length, 2);
  assert.doesNotMatch(p.log.join(), /chat\.whatsapp\.com|AbCdEf/, 'no link in a log, also not out of an error');
  p.now.at += FAILED_MS;
  Object.assign(p, { name: 'Team', link: LINK });
  assert.deepEqual(await p.infos.get(G(1), { link: true }), { name: 'Team', link: LINK });
  // It fails later: the last name is still its name, and the link may be another by now.
  p.now.at += NAME_MS;
  Object.assign(p, { name: new Error('x'), link: new Error('x') });
  assert.deepEqual(await p.infos.get(G(1), { link: true }), { name: 'Team' });
});

test('chat info: after "too many" nothing is asked for a while, also not what waited; offline nothing is asked at all', async () => {
  const p = platform({ name: new Error('rate-overlimit') });
  assert.deepEqual(await Promise.all([1, 2, 3].map((n) => p.infos.get(G(n)))), [{}, {}, {}]);
  assert.deepEqual(p.asked, ['name 1']);
  p.name = 'Team';
  p.now.at += LIMITED_MS - 1;
  assert.deepEqual(await p.infos.get(G(2)), {});
  p.now.at += 1;
  assert.deepEqual(await p.infos.get(G(2)), { name: 'Team' });
  const off = platform({ connected: false });
  assert.deepEqual([await off.infos.get(G(1), { link: true }), off.asked], [{}, []]);
});

test('chat info: a pause between two questions, 1.5 seconds when nothing else is said', async () => {
  const p = platform({}, 60);
  await Promise.all([1, 2, 3].map((n) => p.infos.get(G(n))));
  for (const i of [1, 2]) assert.ok(p.at[i]! - p.at[i - 1]! >= 59, p.at.join());
  assert.deepEqual([GAP_MS, (new ChatInfos(() => undefined, () => {}) as unknown as { gapMs: number }).gapMs], [1500, 1500]);
});

test('chat info: when there is no name now, the last one stays, and it is asked again in five minutes', async () => {
  const p = platform();
  await p.infos.get(G(1));
  p.now.at += NAME_MS;
  p.name = undefined;
  assert.deepEqual(await p.infos.get(G(1)), { name: 'Team' });
  p.now.at += FAILED_MS;
  p.name = 'Other';
  assert.deepEqual(await p.infos.get(G(1)), { name: 'Other' });
});

test('chat info: a chat that left the table while its question waited is not asked', async () => {
  const p = platform();
  let there = true;
  const first = p.infos.get(G(1)), second = p.infos.get(G(2), { link: true, still: () => there });
  there = false;
  assert.deepEqual([await first, await second, p.asked], [{ name: 'Team' }, {}, ['name 1']]);
});

test('chat info: who waits is told in time that there is no answer, and the next question waits for the end of that one', async () => {
  let end!: (v: string) => void, ended = false;
  const asked: [string, boolean][] = [];
  const p = platform({ chatName: (c) => { asked.push([c.slice(-6, -5), ended]); return asked.length === 1 ? new Promise((r) => { end = r; }) : Promise.resolve('Two'); } });
  const two = p.infos.get(G(1)).then(async (one) => { assert.deepEqual(one, {}); await new Promise((r) => setTimeout(r, 20)); assert.equal(asked.length, 1); ended = true; end('late'); });
  assert.deepEqual(await p.infos.get(G(2)), { name: 'Two' });
  await two;
  assert.deepEqual(asked, [['1', false], ['2', true]]);
});

test('chat info: an answer that never comes is given up, and the next one is asked', async () => {
  const p = platform({ chatName: (c) => (c.endsWith('1@g.us') ? new Promise(() => {}) : Promise.resolve('Two')) });
  assert.deepEqual(await Promise.all([p.infos.get(G(1)), p.infos.get(G(2))]), [{}, { name: 'Two' }]);
});

test('chat info: a private chat has no name and no link, and a platform with no links says none', async () => {
  const p = platform();
  assert.deepEqual([await p.infos.get('whatsapp:15550001@s.whatsapp.net', { link: true }), await p.infos.get('whatsapp:15550001@s.whatsapp.net'), p.asked], [{ link: null }, {}, []]);
  const names = platform({ presentInvite: undefined });
  assert.deepEqual(await names.infos.get(G(1), { link: true }), { name: 'Team', link: null });
  assert.deepEqual(await p.infos.get('telegram:-100', { link: true }), {}, 'a platform that is not there');
});

test('runtime.chatInfo: only for a chat in the table where the plugin is on, before the question and after it', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'angelia-chatinfo-'));
  const cfg = Config.parse({
    plugins: { phone: true }, profiles: { a: { cwd: stateDir }, b: { cwd: stateDir, plugins: { phone: false } } },
    routes: [{ platform: 'whatsapp', chat: G(1).slice(9), profile: 'a' }, { platform: 'whatsapp', chat: G(2).slice(9), profile: 'b' }],
  });
  const asked: string[] = [];
  let meanwhile = () => {};
  const o = new Orchestrator(cfg, { whatsapp: { send: async () => {}, chatName: async (c: string) => { asked.push(c); meanwhile(); return 'Team'; }, presentInvite: async () => LINK } }, { stateDir });
  t.after(() => o.shutdown());
  const reg = new PluginRegistry(() => {});
  (o as any).opts.plugins = reg;
  let rt!: DaemonRuntime;
  reg.initPlugin({ id: 'phone' });
  reg.addStartHook('phone', (r) => { rt = r; });
  await reg.startAll(pluginRuntimeOf(o, { cfg, log: () => {} } as never));
  assert.deepEqual(await rt.chatInfo(G(1), { link: true }), { name: 'Team', link: LINK });
  assert.deepEqual(await rt.chatInfo(G(1)), { name: 'Team' });
  // Off for one group only, in its route.
  cfg.routes.push({ ...cfg.routes[0]!, chat: G(5).slice(9), plugins: { phone: false } });
  for (const key of [G(2), G(3), G(5), 'nonsense', '']) assert.deepEqual(await rt.chatInfo(key, { link: true }), {}, key);
  assert.deepEqual(asked, [G(1).slice(9)], 'of the others nothing was asked');
  // The table lets the chat go while the platform is asked.
  cfg.routes.push({ ...cfg.routes[0]!, chat: G(4).slice(9) });
  meanwhile = () => { cfg.routes.pop(); };
  assert.deepEqual(await rt.chatInfo(G(4), { link: true }), {});
  // And the owner turns the plugin off there.
  cfg.routes.push({ ...cfg.routes[0]!, chat: G(6).slice(9) });
  meanwhile = () => { cfg.routes.at(-1)!.plugins = { phone: false }; };
  assert.deepEqual(await rt.chatInfo(G(6), { link: true }), {});
});
