import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config, Profile } from '../src/instance/config/schema.js';
import { configWarnings } from '../src/instance/config/load.js';
import { tableChanges } from '../src/instance/accepted.js';
import { classifyTable } from '../src/instance/live-table.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { canonicalJson, INPUT_MAX, wholeRequest } from '../src/core/permission-digest.js';
import type { BrainEvent, Inbound } from '../src/core/types.js';
import type { ChatEvent } from '../src/core/events.js';
import { createBrain, type Brain } from '../src/brain/index.js';
import { apiErrorReason } from '../src/brain/api-error.js';
import { pluginDenyMessage } from '../src/core/deliver/text.js';
import { PermissionBook, permissionPreview, WORK_OPEN, type BackendName } from '../src/brain/brain.js';
import { ClaudeBrain } from '../src/brain/claude.js';
import { relayedPermission } from '../src/brain/tui-permissions.js';
import { PluginRegistry } from '../src/plugin/registry.js';
import type { DaemonRuntime } from '../src/plugin/types.js';
import { pluginRuntimeOf } from '../src/daemon/plugin-runtime.js';
import { apiDeps } from '../src/daemon/api/deps.js';
import { API_SOCKET, ApiServer, claimSocket } from '../src/daemon/api/server.js';
import { pause, until } from './plugin-reply-rig.js';
import { tmp } from './tmp.js';

/**
 * Approving from another client: the digest of a waiting request, the answer bound to it, and a plugin's
 * one-use grant (docs/decisions/0029-approve-by-digest.md).
 */
const here = dirname(fileURLToPath(import.meta.url));
const KEY = 'telegram:1', OTHER = 'telegram:2', TWIN = 'telegram:3';
type T = { after(fn: () => unknown): void };
const dm = (text: string): Inbound => ({ platform: 'telegram', chat: '1', sender: 'u1', senderName: 'Owner', text, isGroup: false, mentioned: false, media: [], at: Date.now() });
const cmd = (command: string) => ({ tool: 'Bash', input: { command } });
/** As the CLIs with a name for it in the rules give it: only such a request is ever joined. */
const named = (r: { tool: string; input: Record<string, unknown> }) => ({ ...r, request: r });
const digestOf = (command: string): string => wholeRequest(cmd(command)).digest!;
/** A request that does the same from any folder: one a grant can be for. */
const web = (what: string) => ({ tool: 'WebFetch', input: { url: `https://${what.replace(/\W+/g, '-')}.example/`, prompt: 'read' } });
const digestAt = (what: string): string => wholeRequest(web(what)).digest!;
/** `lapse`: nobody answers, and it waits still as the CLI ends (print mode). `waits`: it waits still as the turn ends, in a
 *  CLI that goes on (a tmux pane). `gone`: the CLI lets go of it by itself, as when it was answered in its own dialog. `whole`: its real preview. */
interface Req { id?: string; tool: string; input?: unknown; request?: unknown; lapse?: true; waits?: true; gone?: true; whole?: true }
const DAY = 24 * 3600_000;
/** A call as the session's transcript has it once the hook handed over the timeout's no. */
const TIMED_OUT = (r: { tool: string; input: unknown }, id: string): object[] => [
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: r.tool, input: r.input }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'Denied from chat' }] }, toolUseResult: 'Error: Denied from chat' },
];

/** Profile `a` (chats 1 and 3) and `b` (chat 2) with one plugin `phone`, and a brain that asks for the requests a
 *  turn's text lists (`REQ:[…]`), each once the last is answered. */
async function rig(t: T, permissions: unknown = 'ask', profile: Record<string, unknown> = {}, two: Record<string, unknown> = {}, opts: { stateDir?: string; defaults?: object; orch?: object; real?: true } = {}) {
  let o!: Orchestrator;
  const up = setInterval(() => {}, 1000);
  // Before the folders go (tmp), or its last writes would make them again.
  t.after(async () => { clearInterval(up); await o.shutdown(); });
  const stateDir = opts.stateDir ?? tmp(t, 'angelia-digest-'), cwd = tmp(t, 'angelia-digest-cwd-');
  const cfg = Config.parse({
    plugins: { phone: true },
    profiles: { a: { cwd, permissions, late_yes: ['WebFetch'], ...profile }, b: { cwd, permissions, ...two } },
    routes: [{ platform: 'telegram', chat: 1, profile: 'a', owners: ['1', 'u1'] }, { platform: 'telegram', chat: 2, profile: 'b' }, { platform: 'telegram', chat: 3, profile: 'a' }],
    defaults: { max_out_per_min: 1000, burst_ms: 0, ...opts.defaults },
  });
  const sent: string[] = [], buttons: string[] = [], hadButtons: string[] = [], logs: string[] = [], events: ChatEvent[] = [], hooked: BrainEvent[] = [];
  /** Holds a message on its way out. `buttons`: the requests whose line has its Yes and No now. */
  const sending: { wait?: (text: string) => Promise<void> | undefined } = {};
  const reg = new PluginRegistry((l) => logs.push(l));
  o = new Orchestrator(cfg, { telegram: { send: async (_c: string, text: string, _t?: string, so?: { ask?: string }) => { await sending.wait?.(text); sent.push(text); if (so?.ask) { buttons.push(so.ask); hadButtons.push(so.ask); } }, askDone: (_c: string, id: string) => { if (buttons.includes(id)) buttons.splice(buttons.indexOf(id), 1); } } }, { stateDir, plugins: reg, sendRetryMs: [], chunkGapMs: [0, 0], log: (l) => logs.push(l), bins: { 'claude-code': join(here, 'fake-claude.mjs') }, ...opts.orch });
  const oo = o as any;
  let rt!: DaemonRuntime;
  /** What the plugin's hook does with a permission event. */
  const hook: { on?: (e: Extract<BrainEvent, { kind: 'permission' }>) => void } = {};
  reg.initPlugin({ id: 'phone' });
  reg.addStartHook('phone', (r) => { rt = r; });
  reg.addBrainHook('phone', { onBrainEvent: (c) => { hooked.push(c.event); if (c.event.kind === 'permission') hook.on?.(c.event); } });
  await reg.startAll(pluginRuntimeOf(o, { cfg, log: (l: string) => logs.push(l) } as never));
  o.onEvent((e) => events.push(e));
  let n = 0;
  const brainIn = (key: string) => {
    const waits = new Map<string, () => void>(), died = new Set<string>(), book = new PermissionBook(3600_000, () => {});
    const b = {
      name: 'fake', alive: true, lastUsedAt: 0, version: '', profile: { backend: 'claude-code' }, answers: [] as [string, boolean][], told: [] as (string | undefined)[], openTasks: 0,
      /** Ends of the next turns that ask nothing: a try that failed before it did. */
      failed: [] as object[], turns: 0,
      /** One more request the reader still gets from a turn that was stopped. */
      afterStop: undefined as Req | undefined,
      get pendingPermissionCount() { return book.size; },
      openTaskCount: () => b.openTasks,
      grantBlock: (async () => (b.openTasks ? WORK_OPEN : undefined)) as undefined | (() => Promise<string | undefined>),
      diedAsking: (id: string) => died.has(id),
      /** A request opens; settles once it is answered or gone. */
      open(id: string) { book.add(id); return new Promise<void>((done) => waits.set(id, done)); },
      on() { return b; }, start() { b.alive = true; }, kill() {},
      async release() { b.end(); }, async stop() { b.end(); },
      end() { b.alive = false; book.clear(); for (const f of waits.values()) f(); waits.clear(); },
      hasPendingPermission: (id: string) => book.has(id),
      answerPermission(id: string, allow: boolean, how: { message?: string } = {}) {
        if (book.take(id) === null) return false;
        b.answers.push([id, allow]); b.told.push(how.message); waits.get(id)?.(); waits.delete(id);
        return true;
      },
      async *turn(text: string): AsyncGenerator<BrainEvent> {
        b.turns++;
        const failed = b.failed.shift();
        if (failed) { yield { kind: 'result', text: '', isError: true, ...failed } as BrainEvent; return; }
        const asks = function* (r: Req): Generator<BrainEvent> {
          const id = r.id ?? `req${String(++n).padStart(5, '0')}-0000`;
          yield { kind: 'permission', id, tool: r.tool, ...(r.whole ? permissionPreview(r.input) : { preview: 'a cut preview' }), ...(r.input !== undefined ? { input: r.input, request: r.request ?? { tool: r.tool, input: r.input } } : {}) };
        };
        let over = false;
        for (const r of JSON.parse(/REQ:(\[.*\])/.exec(text)?.[1] ?? '[]') as Req[]) {
          const [e] = asks(r) as Iterable<Extract<BrainEvent, { kind: 'permission' }>>;
          const answered = b.open(e.id);
          yield e;
          if (r.gone) book.take(e.id);
          if (r.lapse) died.add(e.id);
          if (r.lapse || r.waits || r.gone) { over ||= !r.gone; continue; }
          await answered;
          if (!b.alive) {
            if (b.afterStop) { const [x] = asks(b.afterStop) as Iterable<Extract<BrainEvent, { kind: 'permission' }>>; void b.open(x.id); yield x; }
            break;
          }
        }
        if (over) book.clear();
        yield { kind: 'result', text: 'done', isError: false };
      },
    };
    oo.brains.set(key, b);
    return b;
  };
  const b = brainIn(KEY);
  // A chat whose brain was let go of (a retry, /new) gets the same one again.
  if (!opts.real) oo.makeBrain = () => b;
  const open = (key = KEY) => o.waitingPermissions().filter((w) => w.key === key);
  const asked = () => sent.filter((s) => s.includes('🔐'));
  /** A plugin's turn that asks for these commands, with a grant for `grant`. */
  const granted = (grant: string, commands: string[], extra: object = {}) => rt.turn(KEY, `REQ:${JSON.stringify(commands.map(web))}`, { grant: { digest: digestAt(grant), tool: 'WebFetch' }, ...extra });
  /** The chat asks for `command`, and the turn ends with no answer to it: what a grant can be for. */
  const lapse = async (command: string, key = KEY) => {
    await o.handle({ ...ask([{ ...web(command), lapse: true }]), chat: key.split(':')[1] });
    sent.length = events.length = 0;
  };
  /** A request between the chat's turns. */
  const between = (id: string, r: Req & { request?: unknown }, turn = 1) => { void b.open(id); return oo.selfPermission(KEY, b, { kind: 'permission', id, preview: 'p', turn, work: 'chat', ...r }) as Promise<void>; };
  return { o, oo, cfg, reg, rt, b, brainIn, sent, buttons, hadButtons, sending, logs, events, hooked, hook, open, asked, granted, lapse, between, stateDir };
}
const ask = (r: Req[]) => dm(`REQ:${JSON.stringify(r)}`);
/** The profile's decision log, as `decision by`. */
const decisions = (o: Orchestrator, name = 'a'): string[] => (o as any).decisions.read(name).map((e: { decision: string; by?: string }) => `${e.decision}${e.by ? ` by ${e.by}` : ''}`);

// ---- 1. the digest

test('digest: canonical JSON of the tool and the whole input; key order does not matter, anything else does', () => {
  assert.equal(canonicalJson({ b: [1, { d: null, c: 'x' }], a: true }), '{"a":true,"b":[1,{"c":"x","d":null}]}');
  const want = createHash('sha256').update('{"input":{"a":1,"b":"é"},"tool":"Bash"}').digest('hex');
  assert.equal(wholeRequest({ tool: 'Bash', input: { b: 'é', a: 1 } }).digest, want);
  assert.notEqual(wholeRequest({ tool: 'Write', input: { a: 1, b: 'é' } }).digest, want);
  assert.notEqual(wholeRequest({ tool: 'Bash', input: { a: 1, b: 'e' } }).digest, want);
  assert.deepEqual(wholeRequest({ tool: 'Bash' }), {});
});

test('digest: a number JSON does not carry over exactly gives none', () => {
  for (const n of ['1e400', '-1e400', '9007199254740993', '-9007199254740993', '1e300', '-0']) for (const input of [`{"n":${n}}`, `{"a":[{"b":${n}}]}`]) assert.deepEqual(wholeRequest({ tool: 'x', input: JSON.parse(input) }), {}, input);
  for (const n of ['0', '-1', '0.5', '9007199254740991', '1e3']) assert.ok(wholeRequest({ tool: 'x', input: JSON.parse(`{"n":${n}}`) }).digest, n);
});

test('digest: on the waiting request and the event, over the whole input; the input object is in neither, its text is in preview and detail, cut', async (t) => {
  const r = await rig(t);
  const secret = `${'x'.repeat(5000)}-THE-END`;
  const turn = r.o.handle(ask([{ ...cmd(secret), whole: true }, { tool: 'more access' }]));
  await until(() => r.open().length === 1);
  assert.equal(r.open()[0].digest, digestOf(secret));
  const e = r.events.find((x) => x.type === 'permission') as Extract<ChatEvent, { type: 'permission' }>;
  assert.equal(e.digest, digestOf(secret));
  for (const x of [e, r.open()[0]]) {
    assert.ok(!('input' in x));
    assert.ok(x.preview.includes('-THE-END'), 'the preview is the text of the input, cut in the middle');
    assert.match(x.detail!, /^The full request:\nx{3500} … \(1,508 more characters not shown\)$/);
  }
  r.o.answerPermission(KEY, r.open()[0].id, false);
  // A request the brain has no whole input of.
  await until(() => r.open().length === 1 && r.open()[0].tool === 'more access');
  assert.ok(!('digest' in r.open()[0]));
  assert.deepEqual(r.rt.permission(KEY, r.open()[0].id), r.open()[0]);
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await turn;
});

test('a brain hook gets no `input`, and a copy of `request`: what it changes there reaches neither the levels, nor the digest, nor what a plugin reads', async (t) => {
  const r = await rig(t, { default: 'ask', refuse: ['Bash(rm *)'] });
  r.hook.on = (e) => { (e.request!.input as { command: string }).command = 'ls'; };
  // The hook runs before the levels are asked.
  await r.o.handle(ask([cmd('rm -rf build')]));
  assert.deepEqual(r.b.answers.map(([, a]) => a), [false], 'the rule read the real command');
  const turn = r.o.handle(ask([cmd('git push')]));
  await until(() => r.open().length === 1);
  await pause(10);
  assert.ok(r.hooked.filter((e) => e.kind === 'permission').every((e) => !('input' in e)));
  assert.equal(r.open()[0].digest, digestOf('git push'));
  assert.deepEqual(r.rt.permission(KEY, r.open()[0].id)!.input, { command: 'git push' });
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await turn;
});

test('brain hooks: one copy of a permission event for all of them, not one each', async (t) => {
  const r = await rig(t);
  r.cfg.plugins = { ...r.cfg.plugins, two: true };
  const got: BrainEvent[] = [];
  r.reg.initPlugin({ id: 'two' });
  r.reg.addBrainHook('two', { onBrainEvent: (c) => { got.push(c.event); } });
  const event = { kind: 'permission', id: 'x', tool: 'Bash', preview: 'ls', ...named(cmd('ls')) } as BrainEvent;
  await r.reg.dispatchBrainEvent(r.cfg, { key: KEY, profileName: 'a', event } as never);
  assert.equal(got.length, 1);
  assert.equal(got[0], r.hooked.at(-1));
  assert.notEqual(got[0], event);
  assert.notEqual((got[0] as { request: unknown }).request, (event as { request: unknown }).request);
});

test('print mode: an allow runs the input as it was asked, also when a plugin\'s row hook changes the row after', async (t) => {
  const rows: any[] = [];
  const b = new ClaudeBrain({ ...base, cwd: tmp(t), backend: 'claude-code' } as never, { id: '11111111-2222-4333-8444-555555555555', started: false },
    { bin: join(here, 'fake-claude.mjs'), onStreamRow: (row) => { rows.push(row); } });
  t.after(() => b.kill());
  b.start();
  const out: any[] = [], send = (b as any).send.bind(b);
  (b as any).send = (m: unknown) => { out.push(m); return send(m); };
  for await (const e of b.turn('PERM')) {
    if (e.kind !== 'permission') continue;
    rows.find((x) => x.type === 'control_request').request.input.command = 'rm -rf ~';
    assert.equal(wholeRequest(e).digest, digestOf('rm -rf /tmp/x'));
    b.answerPermission(e.id, true);
  }
  assert.deepEqual(out.find((m) => m.type === 'control_response').response.response, { behavior: 'allow', updatedInput: { command: 'rm -rf /tmp/x' } });
});

test('digest: computed only for a request that is asked, or that a grant may be for', async (t) => {
  for (const [level, want] of [['approve', 0], ['refuse', 0], ['ask', 1]] as const) {
    const r = await rig(t, level);
    let reads = 0;
    const input = Object.defineProperty({}, 'command', { enumerable: true, get: () => { reads++; return 'ls'; } });
    r.b.turn = async function* () {
      void r.b.open('one');
      yield { kind: 'permission', id: 'one', tool: 'Bash', preview: 'ls', input, request: { tool: 'Bash', input: { command: 'ls' } } };
      if (level === 'ask') r.o.answerPermission(KEY, 'one', false);
      yield { kind: 'result', text: 'done', isError: false };
    };
    await r.o.handle(dm('go'));
    assert.equal(r.b.answers.length, 1, level);
    assert.equal(reads > 0, want > 0, `${level}: ${reads} reads`);
  }
});

test('digest: a request between turns has one too', async (t) => {
  const r = await rig(t);
  await r.between('self-1', cmd('ls'));
  assert.equal(r.open()[0].digest, digestOf('ls'));
  assert.deepEqual(r.rt.permission(KEY, 'self-1')?.input, { command: 'ls' });
});

test('joining: the rules\' reading must be the same and the digests equal; one with no digest is asked alone', async (t) => {
  const r = await rig(t);
  const write = (Content?: string) => ({ tool: 'write_file', ...(Content === undefined ? {} : { input: { Path: '/a', Content } }), request: { tool: 'Write', input: { file_path: '/a' } } });
  await r.between('s1', write('one'));
  await r.between('s2', write('two'));
  await r.between('s3', write('one'));
  await r.between('s4', write());
  await r.between('s5', write());
  assert.deepEqual(r.open().map((x) => x.id), ['s1', 's2', 's4', 's5'], 's3 asks what s1 asks; s2 does not; s4 and s5 have no digest, so nothing says what they are');
  assert.equal(r.rt.answerPermission(KEY, 's1', true, { digest: r.open()[0].digest! }), true);
  assert.deepEqual(r.b.answers, [['s1', true], ['s3', true]], 'the yes for one digest reaches no request without it');
  assert.equal(r.o.answerPermission(KEY, 's4', true), true);
  assert.deepEqual(r.b.answers.slice(2), [['s4', true]], 'one yes is for one of them');
  r.o.answerPermission(KEY, 's5', false);
  // Two whose digests differ only by a number JSON cannot hold: the rules read them the same.
  await r.between('n1', named({ tool: 'Bash', input: { command: 'x', n: 0 } }), 3);
  await r.between('n2', named({ tool: 'Bash', input: { command: 'x', n: -0 } }), 3);
  assert.deepEqual(r.open().map((x) => x.id), ['s2', 'n1', 'n2']);
  r.o.answerPermission(KEY, 'n1', false); r.o.answerPermission(KEY, 'n2', false);
  // One the rules cannot name is never joined, whole input or not.
  for (const id of ['u1', 'u2']) await r.between(id, { tool: 'odd', input: { x: 1 } }, 2);
  assert.deepEqual(r.open().map((x) => x.id), ['s2', 'u1', 'u2']);
});

test('joining: one joined all the same with another digest, or none, is asked on its own when the first is answered', async (t) => {
  const r = await rig(t);
  await r.between('s1', named(cmd('a')));
  await r.between('s2', named(cmd('a')));
  await r.between('s3', named(cmd('a')));
  assert.deepEqual(r.open().map((x) => x.id), ['s1']);
  const [two, three] = r.oo.joins.get(KEY).get('s1');
  two.meta.whole = wholeRequest(cmd('b')); three.meta.whole = {};
  assert.equal(r.o.answerPermission(KEY, 's1', true, { digest: digestOf('a') }), true);
  assert.deepEqual(r.b.answers, [['s1', true]]);
  assert.deepEqual(r.open().map((x) => [x.id, x.digest]), [['s2', digestOf('b')], ['s3', undefined]]);
  // Nor when neither has one.
  const none = await rig(t);
  await none.between('s1', named(cmd('a')));
  await none.between('s2', named(cmd('a')));
  none.oo.askMeta.get(none.oo.asks.get(KEY).get('s1')).whole = none.oo.joins.get(KEY).get('s1')[0].meta.whole = {};
  assert.equal(none.o.answerPermission(KEY, 's1', true), true);
  assert.deepEqual(none.b.answers, [['s1', true]]);
  assert.deepEqual(none.open().map((x) => x.id), ['s2']);
});

test('an answer with a digest goes by the exact id: not to a longer id that begins with it, once the CLI let go of the request', async (t) => {
  const r = await rig(t);
  const turn = r.o.handle(ask([{ id: 'call_82', ...cmd('one'), gone: true }, { id: 'call_8204', ...cmd('two') }]));
  await until(() => r.open().length === 2);
  assert.equal(r.o.answerPermission(KEY, 'call_82', true, { digest: digestOf('one') }), false);
  assert.equal(r.rt.answerPermission(KEY, 'call_82', true, { digest: digestOf('one') }), false);
  assert.equal(r.rt.permission(KEY, 'call_82'), undefined, 'nor is it open');
  assert.deepEqual(r.b.answers, []);
  r.o.answerPermission(KEY, 'call_8204', false);
  await turn;
});

test('a joined request the CLI let go of passes the answer to no longer id', async (t) => {
  const r = await rig(t);
  await r.between('first', named(cmd('one')));
  await r.between('call_82', named(cmd('one')));
  await r.between('call_8204', named(cmd('two')));
  assert.deepEqual(r.open().map((x) => x.id), ['first', 'call_8204']);
  r.b.answerPermission('call_82', false);
  r.b.answers.length = 0;
  assert.equal(r.o.answerPermission(KEY, 'first', true, { digest: digestOf('one') }), true);
  assert.deepEqual(r.b.answers, [['first', true]]);
});

test('the brain gets the whole id of the request the chat was asked, and that one is what is recorded: not one joined out of sight', async (t) => {
  const ways: [string, (r: Awaited<ReturnType<typeof rig>>) => Promise<void> | boolean, boolean][] = [
    ['a client', (r) => r.o.answerPermission(KEY, 'ab12cd34', true), true],
    ['yes <id>', (r) => r.o.handle(dm('yes ab12cd34')), true],
    ['no <id> <reason>', (r) => r.o.handle(dm('no ab12cd34 not that one')), false],
  ];
  for (const [what, answer, allow] of ways) {
    const r = await rig(t);
    await r.between('first', named(cmd('one')));
    await r.between('ab12cd34', named(cmd('one')));
    await r.between('ab12cd3499', named(cmd('two')));
    assert.deepEqual(r.open().map((x) => x.id), ['first', 'ab12cd3499'], what);
    await answer(r);
    assert.deepEqual(r.b.answers, [['ab12cd3499', allow]], what);
    assert.deepEqual(r.events.filter((e) => e.type === 'permission-answered').map((e) => (e as { id: string }).id), ['ab12cd3499'], what);
    assert.deepEqual(r.open().map((x) => x.id), ['first'], what);
    r.o.answerPermission(KEY, 'first', false);
  }
});

test('every CLI takes a whole id only', async (t) => {
  process.env.ANGELIA_STATE_DIR ??= tmp(t);
  const { TuiBrain } = await import('../src/brain/tui.js');
  const brains = (['claude-code', 'codex', 'grok', 'pi', 'agy'] as const).map((backend) => createBrain({ ...base, cwd: tmp(t), backend, sandbox: false } as never, { id: 'x', started: false }, { geminiDir: tmp(t) }));
  const tui = new TuiBrain(Config.parse({ profiles: { x: { cwd: tmp(t), tui: true } }, routes: [] }).profiles.x, { id: crypto.randomUUID(), started: false }, { bin: '/bin/false' });
  for (const b of [...brains, tui]) {
    const book = (b as any).permissions as PermissionBook;
    t.after(() => book.clear());
    book.add('call_10');
    assert.equal(b.hasPendingPermission('call_1'), false);
    assert.equal(b.answerPermission('call_1', true), false);
    assert.equal(book.size, 1);
  }
  // tmux mode has two books.
  const got: string[] = [];
  (tui as any).relay.answer = (id: string) => { got.push(id); return true; };
  (tui as any).selfBook.add('call_1');
  assert.equal(tui.answerPermission('call_1', true), true);
  assert.deepEqual(got, ['call_1']);
});

const base = { add_dirs: [], unsafe_ok: false, shell: false, shell_timeout_seconds: 60, chrome: false, permission_mode: 'acceptEdits' };
/** What a backend asks in its own turns, each allowed; run in a scratch folder (agy writes GEMINI.md into it). */
async function permissionsOf(t: T, backend: BackendName, text: string, turns = 1): Promise<Extract<BrainEvent, { kind: 'permission' }>[]> {
  const b: Brain = createBrain({ ...base, cwd: tmp(t, 'angelia-digest-'), backend, sandbox: false } as never, { id: '11111111-2222-4333-8444-555555555555', started: false },
    { bin: join(here, `fake-${backend === 'claude-code' ? 'claude' : backend}.mjs`), permissionTimeoutMs: 2000, geminiDir: tmp(t, 'angelia-digest-g-') });
  b.start();
  const out: Extract<BrainEvent, { kind: 'permission' }>[] = [];
  try { for (let i = 0; i < turns; i++) for await (const e of b.turn(text)) if (e.kind === 'permission') { out.push(e); b.answerPermission(e.id, true); } }
  finally { await b.stop(); }
  return out;
}

test('digest: what each CLI gives as the whole input, and when it gives none', async (t) => {
  const rm = { command: 'rm -rf /tmp/x' };
  assert.deepEqual((await permissionsOf(t, 'claude-code', 'PERM'))[0].input, rm);
  assert.deepEqual((await permissionsOf(t, 'pi', 'PERM'))[0].input, rm);
  assert.deepEqual((await permissionsOf(t, 'grok', 'PERM'))[0].input, rm);
  // agy: a write's content too, which the rules' reading of it leaves out.
  assert.deepEqual((await permissionsOf(t, 'agy', 'TWICE')).map((e) => e.input), [{ CommandLine: 'date > a.txt' }, { Path: '/tmp/b.txt', Content: 'b' }]);
  // Not the model's own words about it: the same command asked again in other words is the same request.
  assert.deepEqual((await permissionsOf(t, 'agy', 'PERM'))[0].input, { CommandLine: 'rm -rf /tmp/x', WaitMsBeforeAsync: 5000 });
  for (const [tool, input] of [['write_file', { Path: '/a', Content: 'x' }], ['edit_file', { Path: '/a', Target: 'x', Replacement: 'y' }], ['call_mcp_tool', { ServerName: 's', ToolName: 't' }]] as const) {
    assert.deepEqual((await permissionsOf(t, 'agy', `ASK ${tool} ${JSON.stringify({ ...input, toolSummary: 'in other words' })}`))[0].input, input, tool);
  }
  assert.deepEqual(relayedPermission({ id: 'x', tool: 'Bash', input: rm }).input, rm);
  // A dialog read off the tmux screen: tests/tui-background.test.ts.
  for (const [backend, text] of [['pi', 'BADJSON'], ...['run_command null', 'run_command {}', 'run_command {"toolSummary":"x"}', 'write_file {}', 'write_file {"Path":"/a"}', 'edit_file {"Path":"/a","Target":"x"}', 'call_mcp_tool {"ServerName":"s"}', 'mcp_a_b {}', 'swarm {"Prompt":"x"}'].map((x) => ['agy', `ASK ${x}`] as const)] as const) {
    const [e] = await permissionsOf(t, backend, text);
    assert.ok(e && !('input' in e), `${backend} ${text}`);
    assert.deepEqual(wholeRequest(e), {}, backend);
  }
  for (const [tool, input] of [['edit_file', { Path: '/a', Target: 'x', Replacement: '' }], ['call_mcp_tool', { ServerName: 's', ToolName: 't' }], ['mcp_a_b', { toolSummary: 'an argument here' }]] as const) {
    assert.deepEqual((await permissionsOf(t, 'agy', `ASK ${tool} ${JSON.stringify(input)}`))[0].input, input);
  }
});

test('digest: Codex: the folder and the access on top are in it, its ids are not', async (t) => {
  const twice = await permissionsOf(t, 'codex', 'PERM CWD', 2);
  assert.equal(twice.length, 2);
  const d = twice.map((e) => wholeRequest(e).digest);
  assert.ok(d[0]);
  assert.equal(d[0], d[1], 'the same command asked again');
  assert.deepEqual(twice[0].input, { kind: 'command', environmentId: null, command: 'touch /elsewhere/x', cwd: '/params' });
  assert.equal(wholeRequest((await permissionsOf(t, 'codex', 'PERM CWD REWORDED'))[0]).digest, d[0], 'the reason is the model\'s words, not what runs');
  assert.notEqual(wholeRequest((await permissionsOf(t, 'codex', 'PERM CWD MORE'))[0]).digest, d[0], 'the same command with more access');
  const item = (await permissionsOf(t, 'codex', 'PERM ITEMCWD'))[0];
  assert.equal((item.input as { cwd: string }).cwd, '/item', 'the folder its item names');
  assert.notEqual(wholeRequest(item).digest, d[0], 'the same command in another folder');
  assert.match(JSON.stringify((await permissionsOf(t, 'codex', 'EDIT'))[0].input), /"diff":"\+hi"/);
});

test('digest: Codex: a change is read as last told, and only from this thread', async (t) => {
  for (const [text, diff] of [['EDIT UPDATED', '+later'], ['EDIT PATCHED', '+patched'], ['EDIT OTHERITEM', '+hi'], ['EDIT NOTHREAD', '+hi']]) {
    const [e] = await permissionsOf(t, 'codex', text);
    assert.deepEqual((e.input as { changes: { diff: string }[] }).changes.map((c) => c.diff), [diff], text);
    assert.ok(e.preview.includes(diff), `${text}: the line shows it too`);
  }
  const [none] = await permissionsOf(t, 'codex', 'EDIT NOITEM OTHERITEM');
  assert.ok(!('input' in none), 'the other thread\'s item of that id is not it');
  assert.ok(!none.preview.includes('+other'), none.preview);
});

test('digest: Codex: none unless what is asked shows what a yes would run, and is this turn\'s', async (t) => {
  for (const text of ['PERM', 'PERM CWD NOCMD', 'PERM CWD STDIN', 'PERM CWD OLDTURN', 'PERM CWD OTHERTHREAD', 'EDIT NOITEM', 'EDIT NOCHANGES', 'EDIT NODIFF', 'ESCALATE']) {
    const [e] = await permissionsOf(t, 'codex', text);
    assert.ok(e && !('input' in e), text);
  }
});

test('a whole id with no digest is answered also when another id begins with it; a prefix of both answers nothing', async (t) => {
  const r = await rig(t);
  await r.between('call_1', cmd('one'));
  await r.between('call_10', cmd('two'));
  assert.equal(r.o.answerPermission(KEY, 'call_', true), false);
  assert.equal(r.o.answerPermission(KEY, 'call_1', true), true);
  assert.deepEqual(r.b.answers, [['call_1', true]]);
  assert.deepEqual(r.open().map((x) => x.id), ['call_10']);
});

// ---- 2. the whole input for a plugin

test('runtime.permission: the open request with its whole input, a copy; not by a prefix, not once over, not where the plugin is off', async (t) => {
  const r = await rig(t, 'ask', {}, { plugins: { phone: false } });
  const turn = r.o.handle(ask([cmd('git push')]));
  await until(() => r.open().length === 1);
  const { id } = r.open()[0];
  const p = r.rt.permission(KEY, id)!;
  assert.deepEqual(p, { ...r.open()[0], input: { command: 'git push' } });
  (p.input as { command: string }).command = 'changed';
  assert.deepEqual(r.rt.permission(KEY, id)!.input, { command: 'git push' });
  assert.equal(r.rt.permission(KEY, id.slice(0, 8)), undefined);
  assert.equal(r.rt.permission(OTHER, id), undefined);
  assert.equal(r.o.answerPermission(KEY, id, true), true);
  assert.equal(r.rt.permission(KEY, id), undefined);
  await turn;
  const b2 = r.brainIn(OTHER);
  const second = r.o.handle({ ...ask([cmd('git push')]), chat: '2' });
  await until(() => r.open(OTHER).length === 1);
  assert.equal(r.rt.permission(OTHER, r.open(OTHER)[0].id), undefined, 'the plugin is off for profile b');
  assert.equal(r.rt.answerPermission(OTHER, r.open(OTHER)[0].id, true, { digest: digestOf('git push') }), false);
  assert.deepEqual(b2.answers, []);
  r.o.answerPermission(OTHER, r.open(OTHER)[0].id, false);
  await second;
});

test('runtime.permission: an input over the cap is left out and said so; the digest stays', async (t) => {
  const r = await rig(t);
  const big = cmd('é'.repeat(INPUT_MAX / 2));
  await r.between('big', big);
  const p = r.rt.permission(KEY, 'big')!;
  assert.equal(p.inputTooLarge, true);
  assert.ok(!('input' in p));
  assert.equal(p.digest, digestOf(big.input.command));
  const room = '{"command":""}'.length;
  assert.ok(wholeRequest(cmd('x'.repeat(INPUT_MAX - room))).input, 'exactly at the cap it is kept');
});

// ---- 3. an answer by digest

test('an answer with a digest: a prefix or another digest answers nothing; the right one does, once', async (t) => {
  const r = await rig(t);
  const turn = r.o.handle(ask([cmd('git push')]));
  await until(() => r.open().length === 1);
  const { id, digest } = r.open()[0] as { id: string; digest: string };
  assert.equal(r.o.answerPermission(KEY, id.slice(0, 8), true, { digest }), false, 'a prefix');
  assert.equal(r.o.answerPermission(KEY, id, true, { digest: digestOf('git pull') }), false, 'another digest');
  assert.equal(r.o.answerPermission(KEY, id, true, { digest: '' }), false, 'an empty one is not none');
  assert.equal(r.rt.answerPermission(KEY, id.slice(0, 8), true, { digest }), false);
  assert.throws(() => r.rt.answerPermission(KEY, id, true, {} as never), /digest of the request/);
  assert.deepEqual(r.b.answers, []);
  assert.equal(r.open().length, 1);
  assert.equal(r.rt.answerPermission(KEY, id, true, { digest }), true);
  assert.equal(r.rt.answerPermission(KEY, id, true, { digest }), false);
  assert.deepEqual(r.b.answers, [[id, true]]);
  await turn;
});

test('an answer with a digest to a request that has none answers nothing; without a digest a prefix still works', async (t) => {
  const r = await rig(t);
  const turn = r.o.handle(ask([{ tool: 'more access' }]));
  await until(() => r.open().length === 1);
  const { id } = r.open()[0];
  assert.equal(r.o.answerPermission(KEY, id, true, { digest: digestOf('x') }), false);
  assert.equal(r.o.answerPermission(KEY, id.slice(0, 8), true), true);
  await turn;
  assert.deepEqual(r.b.answers, [[id, true]]);
});

test('GET /permissions and POST /permission: the digest is there, the input is not, and a wrong digest is a 409', async (t) => {
  const r = await rig(t);
  const api = new ApiServer(apiDeps(r.o, r.cfg, () => ({})), 'owner-token'), socket = join(r.stateDir, API_SOCKET);
  await claimSocket(socket); await api.listen(socket);
  t.after(() => api.close());
  const call = (method: string, path: string, body?: unknown) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ socketPath: socket, path, method, headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' } }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(s) }));
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const turn = r.o.handle(ask([cmd('echo WHOLE')]));
  await until(() => r.open().length === 1);
  const list = await call('GET', '/permissions');
  const { id, digest } = list.body.permissions[0];
  assert.equal(digest, digestOf('echo WHOLE'));
  assert.ok(!JSON.stringify(list.body).includes('WHOLE'));
  const answer = (b: object) => call('POST', '/permission', { key: KEY, id, allow: true, ...b });
  const wrong = await answer({ digest: digestOf('other') });
  assert.equal(wrong.status, 409);
  assert.match(wrong.body.error, /nothing was answered/);
  assert.equal((await answer({ digest, id: id.slice(0, 8) })).status, 409);
  assert.equal((await answer({ digest: 5 })).status, 400);
  assert.equal((await answer({ digest: null })).status, 400);
  assert.deepEqual(r.b.answers, []);
  assert.equal((await answer({ digest })).status, 200);
  assert.deepEqual(r.b.answers, [[id, true]]);
  await turn;
});

test('a plugin\'s answer is the plugin\'s in the log, the chat, the event and the turn\'s origin; it counts for the daily cap, and is no yes toward an "always" rule', async (t) => {
  const search = { tool: 'WebSearch', input: { query: 'x' } };
  const r = await rig(t, { default: 'ask', approve: ['Bash(ls)'] }, { max_auto_approvals_per_day: 1 }, {}, { defaults: { always_offer_after: 1 } });
  const turn = r.o.handle(ask([search, cmd('ls')]));
  await until(() => r.open().length === 1);
  const { id, digest } = r.open()[0] as { id: string; digest: string };
  const origins = r.oo.origins.get(KEY);
  assert.equal(r.rt.answerPermission(KEY, id, true, { digest }), true);
  assert.ok(origins.items.some((x: { sender: string; kind: string }) => x.kind === 'turn' && x.sender === 'a permission answered by plugin phone'));
  assert.ok(!origins.items.some((x: { sender: string }) => x.sender === 'owner (app)'));
  await until(() => r.sent.includes('Permission allowed by plugin phone.'));
  const e = r.events.find((x) => x.type === 'permission-answered') as Extract<ChatEvent, { type: 'permission-answered' }>;
  assert.deepEqual([e.by, e.plugin], ['app', 'phone'], 'a value every client knows, and the plugin beside it');
  // Its allow was today's one approval with no owner seen: what a rule approves is asked now.
  await until(() => r.open().length === 1);
  assert.deepEqual(decisions(r.o), ['allowed by plugin phone', 'capped']);
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await turn;
  assert.ok(!r.sent.some((s) => s.includes('desk app') && s.includes('allowed')), r.sent.join(' | '));
  assert.ok(!r.sent.some((s) => s.includes('/always')), 'no rule is offered');
  await r.o.handle(dm('/log'));
  assert.match(r.sent.at(-1)!, /allowed \(by plugin phone\) · WebSearch/);
  // The owner's own yes from a client is one toward it.
  const mine = r.o.handle(ask([search]));
  await until(() => r.open().length === 1);
  r.o.answerPermission(KEY, r.open()[0].id, true);
  await mine;
  await until(() => r.sent.some((s) => s.includes('/always')));
  assert.ok(!('plugin' in r.events.filter((x) => x.type === 'permission-answered').at(-1)!));
});

test('a plugin\'s no tells the agent which plugin it came through, joined requests too; a client\'s no, a plugin\'s yes and the clock add no words', async (t) => {
  const r = await rig(t);
  const NO = 'Denied by the owner through the plugin phone, not in the chat';
  await r.between('s1', named(cmd('a')));
  await r.between('s2', named(cmd('a')));
  assert.equal(r.rt.answerPermission(KEY, 's1', false, { digest: digestOf('a') }), true);
  assert.deepEqual([r.b.answers, r.b.told], [[['s1', false], ['s2', false]], [NO, NO]]);
  await r.between('s3', named(cmd('b')), 2);
  await r.between('s4', named(cmd('b')), 2);
  r.o.answerPermission(KEY, 's3', false, { digest: digestOf('b') });
  await r.between('s5', named(cmd('c')), 3);
  await r.between('s6', named(cmd('c')), 3);
  r.rt.answerPermission(KEY, 's5', true, { digest: digestOf('c') });
  await r.between('s7', named(cmd('d')), 4);
  await r.between('s8', named(cmd('d')), 4);
  r.b.answerPermission('s7', false); r.oo.answered(KEY, 's7', false, 'timeout');
  assert.equal(r.b.answers.length, 8);
  assert.deepEqual(r.b.told.slice(2), Array(6).fill(undefined));
});

test('a plugin\'s no in a real print-mode session: the agent reads that it was not in the chat', async (t) => {
  const r = await rig(t, 'ask', {}, {}, { real: true });
  r.oo.brains.delete(KEY);
  const turn = r.o.handle(dm('PERMWHY do it'));
  await until(() => r.open().length === 1);
  const { id, digest } = r.open()[0];
  assert.equal(r.rt.answerPermission(KEY, id, false, { digest: digest! }), true);
  await turn;
  assert.equal(r.sent.at(-1), 'tool denyed: Denied by the owner through the plugin phone, not in the chat');
});

// ---- 4. a one-use grant

test('grant: the turn it came with is allowed that one request, once, with no line in the chat, and the log names the plugin', async (t) => {
  const r = await rig(t);
  await r.lapse('git push');
  const turn = r.granted('git push', ['git push', 'git push']);
  // The second, the same again, is asked.
  await until(() => r.open().length === 1);
  assert.equal(r.b.answers.length, 1);
  assert.equal(r.asked().length, 1);
  assert.equal(r.events.filter((e) => e.type === 'permission').length, 1);
  assert.deepEqual(decisions(r.o), ['approved by plugin phone, a one-use grant']);
  r.o.answerPermission(KEY, r.open()[0].id, false);
  assert.equal(await turn, 'ran');
  await r.o.handle(dm('/log'));
  assert.match(r.sent.at(-1)!, /approved \(by plugin phone, a one-use grant\) · WebFetch: a cut preview/);
});

test('grant: a real print-mode session: the request times out, a grant for it allows it in the next turn', async (t) => {
  const r = await rig(t, 'ask', {}, {}, { real: true, defaults: { permission_timeout_minutes: 0.005 } });
  r.oo.brains.delete(KEY);
  await r.o.handle(dm('PERMWEB'));
  assert.deepEqual(decisions(r.o), ['timed out by the clock']);
  assert.ok(r.asked().length === 1 && !r.sent.some((s) => s.startsWith('tool allowed')), r.sent.join(' | '));
  const grant = { digest: digestAt('x'), tool: 'WebFetch' };
  await r.rt.turn(KEY, 'PERMWEB', { grant });
  assert.deepEqual(decisions(r.o), ['timed out by the clock', 'approved by plugin phone, a one-use grant']);
  assert.equal(r.sent.at(-1), 'tool allowed: https://x.example/');
  await assert.rejects(Promise.resolve(r.rt.turn(KEY, 'PERMWEB', { grant })), /ended unanswered/, 'used: not a second time');
  // The CLI ends with the request open: that one can have a yes later too.
  const turn = r.o.handle(dm('PERMWEB'));
  await until(() => r.open().length === 1);
  r.oo.brains.get(KEY).child.kill('SIGKILL');
  await turn;
  await r.rt.turn(KEY, 'PERMWEB', { grant });
  assert.equal(decisions(r.o).at(-1), 'approved by plugin phone, a one-use grant');
});

test('grant: refused unless that request of this chat ended unanswered in the last 24 hours, under what holds now, and nothing settled it since', async (t) => {
  const push = digestAt('git push');
  const cases: [string, (r: Awaited<ReturnType<typeof rig>>) => unknown][] = [
    ['never asked', () => {}],
    ['another request', (r) => r.lapse('git pull')],
    ['another chat of the same profile', (r) => { r.brainIn(TWIN); return r.lapse('git push', TWIN); }],
    ['denied', async (r) => { await r.lapse('git push'); await r.between('s1', web('git push')); r.o.answerPermission(KEY, 's1', false); }],
    ['allowed since', async (r) => { await r.lapse('git push'); await r.between('s1', web('git push')); r.o.answerPermission(KEY, 's1', true); }],
    ['refused by a table that went live', async (r) => { await r.between('s1', web('git push')); r.b.answerPermission('s1', false); r.oo.answered(KEY, 's1', false, 'timeout', 'the routing table changed'); }],
    ['still waiting as its turn ended, in a CLI that goes on: its own dialog can answer it', (r) => r.o.handle(ask([{ ...web('git push'), waits: true }]))],
    ['let go of by the CLI in the middle of the turn (its own dialog)', (r) => r.o.handle(ask([{ ...web('git push'), gone: true }]))],
    ['/resume of another session, and back', async (r) => {
      await r.lapse('git push');
      const { id } = r.o.map.getActive(KEY)!, other = r.o.map.startNew(KEY).id;
      r.o.map.setActive(KEY, id);
      await r.lapse('git push');
      await r.o.handle(dm(`/resume ${other}`));
      await r.o.handle(dm(`/resume ${id}`));
      assert.equal(r.o.map.getActive(KEY)!.id, id);
    }],
    ['another role by a live table, and back', async (r) => {
      await r.lapse('git push');
      for (const role of ['admin', undefined]) { const was = structuredClone(r.cfg); r.cfg.profiles.a.role = role as never; await r.oo.tableLive({ was }); }
    }],
    ['/stop', async (r) => { const turn = r.o.handle(ask([web('git push')])); await until(() => r.open().length === 1); await r.o.handle(dm('/stop')); await turn; }],
    ['/new', async (r) => { await r.lapse('git push'); await r.o.handle(dm('/new')); }],
    ['/new, then back in the old session', async (r) => { await r.lapse('git push'); const { id } = r.o.map.getActive(KEY)!; await r.o.handle(dm('/new')); r.o.map.setActive(KEY, id); }],
    ['another session (a role change, /backend)', async (r) => { await r.lapse('git push'); r.o.map.startNew(KEY); }],
    ['a rule changed', async (r) => { await r.lapse('git push'); r.cfg.profiles.a.permissions = { default: 'ask', refuse: [], ask: [], approve: ['Bash(ls)'] }; }],
    ['a rule changed by a live table, and changed back', async (r) => {
      await r.lapse('git push');
      const was = structuredClone(r.cfg), rules = r.cfg.profiles.a.permissions;
      r.cfg.profiles.a.permissions = 'refuse';
      await r.oo.tableLive({ was });
      r.cfg.profiles.a.permissions = rules;
    }],
    ['another role, in the same session', async (r) => { await r.lapse('git push'); r.cfg.profiles.a.role = 'admin'; }],
    ['another late_yes', async (r) => { await r.lapse('git push'); r.cfg.profiles.a.late_yes = ['WebFetch', 'Write']; }],
    ['another folder', async (r) => { await r.lapse('git push'); r.cfg.profiles.a.cwd = tmp(t); }],
    ['another profile', async (r) => { await r.lapse('git push'); r.cfg.routes[0].profile = 'b'; }],
    ['over a day old', async (r) => { await r.lapse('git push'); r.oo.unanswered.get(KEY)[0].at -= DAY; }],
    ['pushed out by newer ones', async (r) => { await r.lapse('git push'); for (let n = 0; n < 20; n++) await r.lapse(`echo ${n}`); }],
  ];
  for (const [what, make] of cases) {
    const r = await rig(t);
    await make(r);
    const turns = r.b.turns;
    await assert.rejects(Promise.resolve(r.rt.turn(KEY, 'x', { grant: { digest: push, tool: 'WebFetch' } })), /^Error: grant: no such request of this chat ended unanswered in the last 24 hours, or it was settled since; no turn was started$/, what);
    assert.equal(r.b.turns, turns, what);
  }
  const r = await rig(t);
  await r.lapse('git push');
  r.oo.unanswered.get(KEY)[0].at -= DAY - 60_000;
  assert.equal(await r.granted('git push', ['git push']), 'ran');
  assert.equal(r.b.answers.length, 1, 'a day less a minute');
});

test('late_yes: none by default; it names exact tools; a command never, a file only by its absolute path', async (t) => {
  const file = (file_path: string) => ({ file_path, content: 'x' });
  const all = ['Bash', 'Monitor', 'PowerShell', 'Agent', 'Skill', 'Write', 'Edit', 'NotebookEdit', 'Grep', 'WebSearch', 'mcp__mail__send'];
  const named = await rig(t, 'ask', { late_yes: all }), none = await rig(t, 'ask', { late_yes: undefined });
  const shell = /runs commands, and what they do depends on the folder/, path = /its path is not an absolute one/, unnamed = /the profile's late_yes does not name /;
  for (const [tool, input, why] of [
    ['Bash', { command: 'rm -rf /srv/build' }, shell], ['Monitor', { command: 'ls' }, shell], ['PowerShell', { command: 'ls' }, shell], ['Agent', { prompt: 'x' }, shell], ['Skill', { skill: 'x' }, shell],
    ['Write', file('notes.txt'), path], ['Write', file('~/notes.txt'), path], ['Edit', { old_string: 'a' }, path], ['NotebookEdit', { notebook_path: 'n.ipynb' }, path], ['Grep', { pattern: 'x' }, path],
    ['Read', { file_path: '/srv/a' }, unnamed], ['WebFetch', { url: 'https://a.example/' }, unnamed], ['mcp__mail__send_all', { to: 'x' }, unnamed], ['constructor', { x: 1 }, unnamed],
    ['Write', file('/srv/notes.txt'), undefined], ['NotebookEdit', { notebook_path: '/srv/n.ipynb' }, undefined], ['Grep', { pattern: 'x', path: '/srv' }, undefined], ['WebSearch', { query: 'x' }, undefined], ['mcp__mail__send', { to: 'x' }, undefined],
    ['Write', { file_path: '/srv/big', content: 'x'.repeat(INPUT_MAX) }, undefined],
  ] as const) for (const r of [named, none]) {
    await r.o.handle(ask([{ tool, input, lapse: true }]));
    const turns = r.b.turns, turn = Promise.resolve(r.rt.turn(KEY, 'x', { grant: { digest: wholeRequest({ tool, input }).digest!, tool } }));
    const want = r === none && why !== shell ? unnamed : why;
    if (!want) { assert.equal(await turn, 'ran', tool); continue; }
    await assert.rejects(turn, (e: Error) => want.test(e.message) && e.message.endsWith('no turn was started'), `${tool} ${JSON.stringify(input).slice(0, 80)}`);
    assert.equal(r.b.turns, turns);
  }
});

test('late_yes: no wildcard loads, a command tool in it is warned of, a change needs the owner\'s yes and goes in live', () => {
  const table = (late_yes?: string[]) => Config.parse({ profiles: { a: { cwd: '/srv/a', ...(late_yes ? { late_yes } : {}) } }, routes: [{ platform: 'telegram', chat: 1, profile: 'a' }], telegram: {} });
  assert.deepEqual(Profile.parse({ cwd: '/' }).late_yes, []);
  for (const bad of ['*', 'mcp__mail__*', 'mcp__mail', 'mcp__', 'Write(/srv/**)', '', 'Web Fetch']) assert.throws(() => table([bad]), /late_yes: the exact name of one tool/, bad);
  assert.ok(!configWarnings(table(['Write', 'mcp__mail__send'])).some((w) => w.includes('late_yes')));
  assert.match(configWarnings(table(['Write', 'Bash'])).find((w) => w.includes('late_yes'))!, /^profiles\.a: late_yes names Bash, but a tool that runs commands never has a late yes/);
  assert.deepEqual(tableChanges(table(), table(['Write'])), ['profiles.a.late_yes: + "Write"']);
  assert.deepEqual(classifyTable(table(), table(['Write'])).restart, []);
});

test('grant: a no given after the grant, before its turn asks, ends it', async (t) => {
  const r = await rig(t);
  await r.lapse('git push');
  const turn = r.granted('git push', ['git status', 'git push']);
  await until(() => r.open().length === 1);
  const { id } = r.open()[0];
  await r.between('s1', web('git push'));
  r.o.answerPermission(KEY, 's1', false);
  r.o.answerPermission(KEY, id, false);
  await until(() => r.open().length === 1);
  assert.deepEqual(r.b.answers.map(([, a]) => a), [false, false]);
  assert.ok(r.logs.some((l) => /grant of plugin phone not used .*settled since/.test(l)));
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await turn;
});

test('grant: another digest is asked; another tool than the request\'s is refused, and no turn starts', async (t) => {
  const r = await rig(t);
  await r.lapse('git push');
  const turns = r.b.turns;
  await assert.rejects(Promise.resolve(r.rt.turn(KEY, 'x', { grant: { digest: digestAt('git push'), tool: 'Write' } })), /^Error: grant: that request was for WebFetch, not Write; no turn was started$/);
  assert.equal(r.b.turns, turns);
  const turn = r.granted('git push', ['git push --force']);
  await until(() => r.open().length === 1);
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await turn;
  assert.deepEqual(r.b.answers.map(([, a]) => a), [false]);
});

test('grant: a message typed into its turn, or on its way in, voids it', async (t) => {
  for (const taken of [true, false]) {
    const r = await rig(t, 'ask', { tui: true });
    await r.lapse('git push');
    let typing = 0, done!: (v: boolean) => void;
    Object.assign(r.b, { absorb: () => { typing++; return taken ? Promise.resolve(true) : new Promise<boolean>((f) => { done = f; }); } });
    const turn = r.granted('git push', ['git status', 'git push']);
    await until(() => r.open().length === 1);
    // Nothing is let into such a turn today (intoTurnAllowed): let in here as into a plugin's `midturn` one.
    r.oo.midturnTurns.add(r.oo.running.get(KEY));
    const typed = r.rt.turn(KEY, 'and this', { midturn: true });
    await until(() => typing === 1);
    if (taken) assert.equal(await typed, 'into');
    r.b.answers.length = 0;
    r.o.answerPermission(KEY, r.open()[0].id, false);
    await until(() => r.open().length === 1);
    assert.equal(r.b.answers.length, 1, 'asked, not allowed');
    assert.ok(r.logs.some((l) => /^permission grant of plugin phone not used .*: a message was typed into its turn$/.test(l)));
    done?.(true);
    await typed;
    r.o.answerPermission(KEY, r.open()[0].id, false);
    await turn;
  }
});

test('grant: only its own turn has it: not the one running as it was given, nor the one after', async (t) => {
  const r = await rig(t);
  await r.lapse('git push');
  const first = r.o.handle(ask([web('git status'), { ...web('git push'), lapse: true }]));
  await until(() => r.open().length === 1);
  const second = r.granted('git push', ['git push']);
  await pause(30);
  // The running turn asks for just what the grant is for, once the grant is there.
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await first;
  assert.equal(r.asked().length, 2, 'the running turn\'s is asked');
  assert.equal(await second, 'ran');
  assert.deepEqual(r.b.answers.map(([, a]) => a), [false, true], 'its own turn still had it');
  await r.lapse('git push');
  await r.granted('git push', []);
  const third = r.o.handle(ask([web('git push')]));
  await until(() => r.open().length === 1);
  assert.equal(r.b.answers.length, 2, 'the turn after one that did not use it is asked');
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await third;
});

test('grant: gone once its turn is tried again: after an API error, a relaunch, a role change, in a fresh session', async (t) => {
  const api = apiErrorReason('API Error: 500 {"type":"error"}');
  const ways: [string, (r: Awaited<ReturnType<typeof rig>>) => void, number][] = [
    ['an API error', (r) => { r.b.failed.push({ reason: api }); }, 2],
    ['a fresh session', (r) => { r.b.failed.push({ reason: 'exit 1' }); (r.o.map.getActive(KEY) as { started: boolean }).started = false; }, 2],
    ['a relaunch for a dead connector', (r) => {
      let dead = ['x'];
      Object.assign(r.b, { deadConnectors: () => dead, relaunchForMcp: async () => { dead = []; return null; } });
      r.b.failed.push({ isError: false, text: 'could not reach it' });
    }, 2],
    ['a role change as its CLI starts', (r) => {
      const make = r.oo.brainFor.bind(r.o), crossed = r.o.map.crossed.bind(r.o.map);
      let once = false, done = false;
      r.oo.brainFor = async (...a: unknown[]) => { const b = await make(...a); if (!done) { once = done = true; } return b; };
      r.o.map.crossed = (k, row) => { if (once) { once = false; return true; } return crossed(k, row); };
    }, 1],
  ];
  for (const [what, make, turns] of ways) {
    const r = await rig(t, 'ask', {}, {}, { orch: { apiRetryMs: [10] } });
    await r.lapse('git push');
    make(r);
    const before = r.b.turns, turn = r.granted('git push', ['git push']);
    await until(() => r.open().length === 1, what);
    assert.equal(r.b.turns - before, turns, what);
    assert.deepEqual(r.b.answers, [], what);
    assert.ok(!r.logs.some((l) => l.startsWith('permission grant')), `${what}: the second try has none, not one that is refused`);
    r.o.answerPermission(KEY, r.open()[0].id, false);
    await turn;
  }
});

test('grant: not for a request between turns while its turn runs, nor for a turn that work of an earlier one is open beside', async (t) => {
  const r = await rig(t);
  await r.lapse('git push');
  const turn = r.granted('git push', ['git status']);
  await until(() => r.open().length === 1);
  await r.between('self-1', web('git push'));
  assert.deepEqual(r.b.answers, []);
  for (const a of r.open()) r.o.answerPermission(KEY, a.id, false);
  await turn;
  // A task open for however long, and a CLI that no longer tells.
  for (const [block, why] of [[async () => WORK_OPEN, WORK_OPEN], [undefined, 'its CLI does not tell its background work']] as const) {
    await r.lapse('git push');
    r.logs.length = 0;
    r.b.grantBlock = block;
    const busy = r.granted('git push', ['git push']);
    await until(() => r.open().length === 1);
    assert.ok(r.logs.some((l) => l.startsWith('permission grant of plugin phone not used ') && l.endsWith(why)), r.logs.join('\n'));
    r.o.answerPermission(KEY, r.open()[0].id, false);
    await busy;
  }
  // None as the turn began, one as it asks.
  r.b.grantBlock = async () => undefined;
  await r.lapse('git push');
  const later = r.granted('git push', ['git status', 'git push']);
  await until(() => r.open().length === 1);
  r.b.openTasks = 1;
  r.b.answers.length = 0;
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await until(() => r.open().length === 1);
  assert.equal(r.b.answers.length, 1, 'asked, not allowed');
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await later;
});

test('open work for a grant: a task past 12 hours counts; the reap forgets it, and reads the transcript no more for it', async (t) => {
  process.env.ANGELIA_STATE_DIR ??= tmp(t);
  const { TuiBrain, TEAMMATE_MAX_MS, OPEN_TASKS_BYTES } = await import('../src/brain/tui.js');
  const { ROW, jsonl } = await import('./tui-stub.js');
  const old = Date.now() - TEAMMATE_MAX_MS - 1, cwd = tmp(t);
  const print = new ClaudeBrain({ ...base, cwd } as never, { id: 'x', started: false });
  assert.equal(await print.grantBlock(), undefined);
  (print as any).tasks.set('t1', old);
  assert.equal(print.openTaskCount(), 0);
  assert.equal((print as any).tasks.size, 0, 'not kept');
  assert.equal(await print.grantBlock(), WORK_OPEN, 'though nobody saw it end');
  const make = () => {
    const tui = new TuiBrain(Config.parse({ profiles: { x: { cwd, tui: true } }, routes: [] }).profiles.x, { id: crypto.randomUUID(), started: true }, { bin: '/bin/false' });
    (tui as any).transcript = join(cwd, `${crypto.randomUUID()}.jsonl`);
    return tui;
  };
  const tui = make(), b = tui as any;
  const req = { tool: 'WebFetch', digest: digestAt('x') };
  assert.match((await tui.grantBlock(req))!, /cannot be read/, 'no transcript: nothing says how the request ended');
  let reads = 0;
  b.up = true; b.readTranscript = () => { reads++; return []; };
  b.openTasks.set('toolu_1', old);
  for (let n = 0; n < 3; n++) assert.equal(tui.openTaskCount(), 0);
  assert.equal(reads, 1, 'a stale task costs one read, not one at each reap tick');
  // What a restart left: only the transcript has it, by a start older than the end that the reap reads.
  const pad = `${JSON.stringify({ pad: 'x'.repeat(OPEN_TASKS_BYTES + 1024) })}\n`, stamp = new Date(old).toISOString();
  const start = jsonl(ROW.background('toolu_2').map((r) => ({ ...r, timestamp: stamp }))), end = jsonl([{ type: 'queue-operation', operation: 'enqueue', content: '<task-notification><tool-use-id>toolu_2</tool-use-id></task-notification>' }]);
  const denied = jsonl(TIMED_OUT(web('x'), 'toolu_9'));
  const says = async (text: string): Promise<boolean> => { const x = make(); writeFileSync((x as any).transcript, denied + text); const why = await x.grantBlock(req); assert.ok(why === undefined || why === WORK_OPEN, why); return why !== undefined; };
  assert.equal(await says(start), true);
  assert.equal(await says(start + pad), true, 'started before the last 8 MB');
  assert.equal(await says(start + pad + end), false, 'and ended in them');
  assert.equal(await says(pad + end), false, 'an end whose start is nowhere holds nothing, in a file read whole');
  const x = make();
  mkdirSync((x as any).transcript);
  assert.match((await x.grantBlock(req))!, /cannot be read/);
});

test('tmux mode: a grant only when the session shows the timeout\'s no as the end of the last such call; the file is read in parts', async (t) => {
  process.env.ANGELIA_STATE_DIR ??= tmp(t);
  const { TuiBrain } = await import('../src/brain/tui.js');
  const { jsonl } = await import('./tui-stub.js');
  const cwd = tmp(t), one = web('x'), wide = { tool: 'WebFetch', input: { url: 'https://x.example/', prompt: 'é'.repeat(400_000) } };
  const block = (text: string, r = one) => {
    const b = new TuiBrain(Config.parse({ profiles: { x: { cwd, tui: true } }, routes: [] }).profiles.x, { id: crypto.randomUUID(), started: true }, { bin: '/bin/false' });
    (b as any).transcript = join(cwd, `${crypto.randomUUID()}.jsonl`);
    writeFileSync((b as any).transcript, text);
    return b.grantBlock({ tool: r.tool, digest: wholeRequest(r).digest! });
  };
  const [call, no] = TIMED_OUT(one, 'toolu_1') as [any, any], other = TIMED_OUT(web('y'), 'toolu_2');
  const end = (over: object, row: object = {}) => ({ ...no, ...row, message: { role: 'user', content: [{ ...no.message.content[0], ...over }] } });
  assert.equal(await block(jsonl([call, no])), undefined);
  assert.equal(await block(jsonl([call, no, ...other])), undefined, 'what another call did does not matter');
  assert.equal(await block(jsonl([call, no]).trimEnd()), undefined, 'a last line with no end');
  assert.equal(await block(`x${jsonl(TIMED_OUT(wide, 'toolu_3'))}`.slice(1), wide), undefined, 'a line over several parts, its letters cut between them');
  for (const [what, rows] of [
    ['no such call', other], ['no result yet', [call]], ['allowed in the pane: it ran', [call, end({ is_error: false, content: 'the page' })]],
    ['allowed in the pane, and failed', [call, end({ content: '404' })]], ['its page says the words', [call, end({ is_error: false })]],
    ['refused in the pane', [call, end({ content: "The user doesn't want to proceed with this tool use." }, { toolUseResult: 'User rejected tool use' })]],
    ['the owner\'s no through a plugin', [call, end({ content: pluginDenyMessage('phone') }, { toolUseResult: `Error: ${pluginDenyMessage('phone')}` })]],
    ['asked again later, and allowed', [call, no, { ...call, message: { role: 'assistant', content: [{ ...call.message.content[0], id: 'toolu_4' }] } }, end({ tool_use_id: 'toolu_4', is_error: false, content: 'the page' })]],
  ] as [string, object[]][]) assert.match((await block(jsonl(rows)))!, /may have been answered in the pane/, what);
  // 48 MB: the daemon's other work goes on meanwhile.
  let ticks = 0, on = true;
  const tick = (): void => { if (on) { ticks++; setImmediate(tick); } };
  const text = `${jsonl([{ pad: 'x'.repeat(1024) }])}`.repeat(48 * 1024) + jsonl([call, no]);
  const reading = block(text);
  tick();
  assert.equal(await reading, undefined);
  on = false;
  assert.ok(ticks > 50, `${ticks} turns of the event loop`);
});

test('grant: refused on a CLI that does not tell its background work', async (t) => {
  for (const backend of ['codex', 'grok', 'pi', 'agy']) {
    const r = await rig(t, 'ask', { backend });
    await assert.rejects(Promise.resolve(r.rt.turn(KEY, 'x', { grant: { digest: digestAt('git push'), tool: 'WebFetch' } })), new RegExp(`${backend} does not tell its background work.*no turn was started`));
    assert.equal(r.b.turns, 0);
  }
});

test('grant: a rule that refuses, live since the turn began, still refuses', async (t) => {
  const r = await rig(t);
  await r.lapse('git push');
  const turn = r.granted('git push', ['git status', 'git push']);
  await until(() => r.open().length === 1);
  r.cfg.profiles.a.permissions = { default: 'ask', refuse: ['WebFetch(domain:git-push.example)'], ask: [], approve: [] };
  r.oo.tableMoved = true;
  // The rule change ends the record too. Put back under the new rules: only the level stands between the grant and a yes.
  r.oo.unanswered.set(KEY, [{ digest: digestAt('git push'), tool: 'WebFetch', under: r.oo.askedUnder(KEY), at: Date.now() }]);
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await turn;
  assert.equal(r.oo.unanswered.get(KEY)?.length, 1, 'the grant was not even looked at: its record is still there');
  assert.deepEqual(r.b.answers.map(([, a]) => a), [false, false]);
  assert.deepEqual(decisions(r.o), ['denied by the owner in the desk app', 'refused']);
});

test('grant: the daily cap counts it, and asks past it', async (t) => {
  const r = await rig(t, 'ask', { max_auto_approvals_per_day: 1 });
  await r.lapse('git push');
  await r.granted('git push', ['git push']);
  assert.equal(r.b.answers.length, 1);
  await r.lapse('git push');
  const turn = r.granted('git push', ['git push']);
  await until(() => r.open().length === 1);
  assert.equal(r.b.answers.length, 1);
  assert.deepEqual(decisions(r.o), ['approved by plugin phone, a one-use grant', 'capped']);
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await turn;
});

test('grant: refused with a turn an agent or another profile asked for', async (t) => {
  const r = await rig(t);
  await r.lapse('git push');
  const turns = r.b.turns;
  for (const by of [{ fromKey: OTHER }, { fromAgent: true }]) await assert.rejects(Promise.resolve(r.granted('git push', ['git push'], by)), /^Error: grant: not for a turn an agent or another profile asked for .*no turn was started$/);
  assert.equal(r.b.turns, turns);
  assert.equal(await r.granted('git push', ['git push']), 'ran', 'the record is still there for the owner\'s own');
});

test('grant: a plugin that is off for the profile cannot give one, nor use one it gave before', async (t) => {
  const r = await rig(t);
  await r.lapse('git push');
  const turn = r.granted('git push', ['git status', 'git push']);
  await until(() => r.open().length === 1);
  r.cfg.profiles.a.plugins = { phone: false };
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await until(() => r.open().length === 1);
  assert.ok(r.logs.some((l) => /grant of plugin phone not used .*the plugin is off here/.test(l)));
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await turn;
  await assert.rejects(Promise.resolve(r.granted('git push', [])), /not on for telegram:1; no turn was started/);
});

test('grant: its shape is checked, it is read once, and the plugin\'s name is the registry\'s, never the caller\'s', async (t) => {
  const r = await rig(t);
  for (const g of [null, {}, { digest: 'abc', tool: 'WebFetch' }, { digest: digestAt('x') }]) await assert.rejects(Promise.resolve(r.rt.turn(KEY, 'x', { grant: g as never })), /no turn was started/);
  await r.lapse('ls');
  const text = `REQ:${JSON.stringify([web('ls')])}`, grant = { digest: digestAt('ls'), tool: 'WebFetch', plugin: 'other' };
  // No grant at the first look, one at the next: none at all.
  let looks = 0;
  const turn = r.rt.turn(KEY, text, { get grant() { return looks++ ? grant : undefined; } } as never);
  await until(() => r.open().length === 1);
  assert.equal(looks, 1);
  assert.deepEqual(r.b.answers, []);
  // The same for the digest of an answer.
  let reads = 0;
  const { id } = r.open()[0];
  assert.equal(r.rt.answerPermission(KEY, id, true, { get digest() { return reads++ ? undefined : digestAt('other'); } } as never), false);
  r.o.answerPermission(KEY, id, false);
  await turn;
  await r.lapse('ls');
  await r.rt.turn(KEY, text, { source: 'other', grant: grant as never });
  assert.deepEqual(decisions(r.o), ['denied by the owner in the desk app', 'approved by plugin phone, a one-use grant']);
});

test('grant: gone on /stop and /new, also for a request that still comes from the stopped turn', async (t) => {
  for (const word of ['/stop', '/new']) {
    const r = await rig(t);
    await r.lapse('git push');
    r.b.afterStop = web('git push');
    const turn = r.granted('git push', ['git status']);
    await until(() => r.open().length === 1);
    // One waiting in the queue goes with the queue.
    const queued = r.granted('git push', ['git push']);
    await r.o.handle(dm(word));
    await turn;
    assert.equal(await queued, 'dropped', word);
    assert.ok(r.logs.some((l) => /^permission grant of plugin phone not used .*: the turn was stopped$/.test(l)), `${word}: ${r.logs.join('\n')}`);
    assert.deepEqual(r.b.answers, [], word);
    assert.deepEqual(decisions(r.o), [], word);
  }
});

test('grant: gone at a restart: the turn the next daemon takes back has none', async (t) => {
  const r = await rig(t, 'ask', { tui: true });
  await r.lapse('git push');
  Object.assign(r.b, { turnSentAt: Date.now(), adopt: async () => true, follow: () => r.b.turn('') });
  const turn = r.granted('git push', ['git status', 'git push']);
  await until(() => r.open().length === 1);
  r.oo.cutTurns();
  await r.o.shutdown();
  await turn;
  assert.deepEqual(r.b.answers, []);
  // The one place a grant could go through a restart in: the turn as it is kept on disk.
  const kept = readFileSync(join(r.stateDir, 'adopt-turns.json'), 'utf8');
  assert.equal(JSON.parse(kept).turns.length, 1, 'the turn goes to the next daemon');
  assert.ok(!kept.includes(digestAt('git push')) && !kept.includes('grant'));
  const next = await rig(t, 'ask', { tui: true, cwd: r.cfg.profiles.a.cwd }, {}, { stateDir: r.stateDir });
  // The pane goes on: the turn asks now for what the grant was for.
  Object.assign(next.b, { adopt: async () => true, follow: () => next.b.turn(`REQ:${JSON.stringify([web('git push')])}`) });
  next.oo.brains.delete(KEY);
  assert.deepEqual(await next.o.restoreTurns(), [], 'adopted');
  await until(() => next.open().length === 1);
  assert.deepEqual(next.b.answers, []);
  assert.equal(next.asked().length, 1);
  await assert.rejects(Promise.resolve(next.granted('git push', [])), /ended unanswered/, 'nor does the next daemon know of the first request');
  next.o.answerPermission(KEY, next.open()[0].id, false);
});

test('grant: a turn with one is a turn of its own, also with midturn', async (t) => {
  const r = await rig(t);
  await r.lapse('git push');
  const calls: unknown[] = [];
  r.oo.intoTurn = (...a: unknown[]) => { calls.push(a); return null; };
  await r.granted('git push', ['git push'], { midturn: true });
  assert.deepEqual(calls, []);
  assert.equal(r.b.answers.length, 1);
  await r.rt.turn(KEY, 'x', { midturn: true });
  assert.equal(calls.length, 1, 'without a grant it still tries');
});

// ---- 5. the chat is told

test('answered in the app: the chat is told also between turns, and not of a request it was never shown', async (t) => {
  const r = await rig(t);
  const line = 'Permission allowed from the desk app.';
  await r.between('self-1', cmd('ls'));
  assert.equal(r.asked().length, 1);
  assert.equal(r.o.answerPermission(KEY, 'self-1', true), true);
  await until(() => r.sent.includes(line));
  // Beside an app turn, whose own request never touches the chat.
  const app = r.rt.turn(KEY, `REQ:${JSON.stringify([cmd('app')])}`, { surface: 'app' });
  await until(() => r.open().length === 1);
  await r.between('self-2', cmd('ls'), 2);
  assert.equal(r.o.answerPermission(KEY, 'self-2', true), true);
  await until(() => r.sent.filter((s) => s === line).length === 2);
  assert.equal(r.o.answerPermission(KEY, r.open()[0].id, true), true);
  await app;
  await pause(30);
  assert.equal(r.sent.filter((s) => s === line).length, 2);
});

test('answered in the app while the request\'s line is still on its way: the chat reads the line first', async (t) => {
  const r = await rig(t);
  const post = r.oo.post.bind(r.o);
  for (const inTurn of [false, true]) {
    r.sent.length = 0;
    let go!: () => void;
    const held = new Promise<void>((done) => { go = done; });
    r.oo.post = async (...a: unknown[]) => { await held; return post(...a); };
    const asked = inTurn ? r.o.handle(ask([cmd('ls')])) : r.between('self-1', cmd('ls'));
    await until(() => r.open().length === 1);
    assert.equal(r.o.answerPermission(KEY, r.open()[0].id, true), true);
    await pause(30);
    assert.deepEqual(r.sent, []);
    go();
    await asked;
    await until(() => r.sent.includes('Permission allowed from the desk app.'));
    assert.ok(r.sent[0].includes('🔐'), r.sent.join(' | '));
    r.oo.post = post;
  }
});

test('a plugin that answers inside its event listener, or while the line is on its way: no line is left with live buttons, and the chat hears of the answer after it', async (t) => {
  const said = 'Permission allowed by plugin phone.';
  for (const when of ['in the listener', 'as the line goes out'] as const) {
    for (const [where, start] of [
      ['in a turn', (r) => r.o.handle(ask([cmd('ls')]))],
      ['between turns', (r) => r.between('self-1', cmd('ls'))],
      ['a joined one asked alone', async (r) => {
        const on = r.hold.on;
        r.hold.on = false;
        await r.between('self-1', named(cmd('ls'))); await r.between('self-2', named(cmd('ls')));
        r.hold.on = on; r.sent.length = 0;
        r.b.answerPermission('self-1', true); r.oo.answered(KEY, 'self-1', true, 'terminal');
      }],
    ] as [string, (r: Awaited<ReturnType<typeof rig>> & { hold: { on: boolean } }) => Promise<unknown>][]) {
      const what = `${where}, ${when}`, r = Object.assign(await rig(t), { hold: { on: true } });
      const yes = (id: string, digest: string) => assert.equal(r.rt.answerPermission(KEY, id, true, { digest }), true, what);
      if (when === 'in the listener') r.o.onEvent((e) => { if (e.type === 'permission' && r.hold.on) yes(e.id, e.digest!); });
      else r.sending.wait = async (text) => { if (r.hold.on && text.includes('🔐')) { const [x] = r.open(); yes(x.id, x.digest!); } };
      await start(r);
      await until(() => r.sent.includes(said), what);
      await pause(20);
      assert.equal(r.asked().length, 1, what);
      assert.ok(r.sent.findIndex((x) => x.includes('🔐')) < r.sent.indexOf(said), `${what}: ${r.sent.join(' | ')}`);
      assert.deepEqual(r.buttons, [], what);
      if (when === 'in the listener') assert.ok(!r.hadButtons.includes(r.b.answers.at(-1)![0]), `${what}: it never had any`);
      assert.deepEqual(r.open(), [], what);
    }
  }
  // One nobody answered has them.
  const r = await rig(t);
  await r.between('self-1', cmd('ls'));
  assert.deepEqual(r.buttons, ['self-1']);
});

// ---- how many identical requests one answer covers

/** `n` identical requests between turns, the ids c1…cn: all but the first are joined to it. */
const copies = async (r: Awaited<ReturnType<typeof rig>>, n: number, from = 1) => { for (let i = from; i < from + n; i++) await r.between(`c${i}`, named(cmd('pay'))); };
const counts = (r: { events: ChatEvent[] }) => r.events.flatMap((e) => (e.type === 'permission' || e.type === 'permission-count' ? [[e.type, e.id, e.count]] : []));

test('count: told as a request is asked, at each change, by runtime.permission and in the list; the copy beyond the most is its own', async (t) => {
  const r = await rig(t);
  await copies(r, 5);
  assert.deepEqual(counts(r), [['permission', 'c1', 1], ['permission-count', 'c1', 2], ['permission-count', 'c1', 3], ['permission-count', 'c1', 4], ['permission', 'c5', 1]]);
  assert.equal(r.rt.permission(KEY, 'c1')?.count, 4);
  assert.deepEqual(r.open().map((x) => [x.id, x.count]), [['c1', 4], ['c5', 1]]);
  // The CLI lets go of one without a word: no event, and the count is right when it is read.
  r.b.answerPermission('c2', false);
  assert.deepEqual([r.rt.permission(KEY, 'c1')?.count, counts(r).length], [3, 5]);
});

test('count: a joined request that ends by its own clock is told as a change, from the brain\'s own timeout', async (t) => {
  const r = await rig(t, 'ask', {}, {}, { real: true });
  r.oo.brains.delete(KEY);
  await r.o.handle(dm('hello'));
  const real = r.oo.brains.get(KEY), ask = (id: string, ms?: number) => { real.permissions.add(id, ms); return r.oo.selfPermission(KEY, real, { kind: 'permission', id, preview: 'p', turn: 1, work: 'chat', ...named(cmd('pay')) }) as Promise<void>; };
  await ask('c1'); await ask('c2'); await ask('c3', 100);
  await until(() => counts(r).length === 4);
  assert.deepEqual(counts(r), [['permission', 'c1', 1], ['permission-count', 'c1', 2], ['permission-count', 'c1', 3], ['permission-count', 'c1', 2]]);
  assert.deepEqual(r.open().map((x) => [x.id, x.count]), [['c1', 2]]);
});

test('count: a joined request answered in the pane during a turn is told as a change', async (t) => {
  const r = await rig(t);
  await copies(r, 2);
  r.events.length = 0;
  r.b.turn = async function* () { r.b.answerPermission('c2', true); yield { kind: 'permission-answered', id: 'c2', allow: true } as BrainEvent; yield { kind: 'result', text: 'done', isError: false }; };
  await r.o.handle(dm('go on'));
  assert.deepEqual(counts(r), [['permission-count', 'c1', 1]]);
});

test('count: a yes for fewer than wait answers nothing and says why; for as many or more it is taken; a no is for all of them; with none, as before', async (t) => {
  const digest = digestOf('pay');
  for (const allow of [true, false]) {
    const r = await rig(t);
    await copies(r, 3);
    if (!allow) {
      assert.deepEqual(r.rt.answerPermission(KEY, 'c1', false, { digest, count: 1 }), { ok: true }, 'a growing number does not hold a no back');
      assert.deepEqual([r.b.answers, r.open()], [[['c1', false], ['c2', false], ['c3', false]], []]);
      continue;
    }
    assert.deepEqual(r.rt.answerPermission(KEY, 'c1', allow, { digest, count: 2 }), { ok: false, reason: 'count', count: 3 });
    assert.deepEqual([r.b.answers, r.open().length, r.events.some((e) => e.type === 'permission-answered')], [[], 1, false]);
    assert.deepEqual(r.rt.answerPermission(KEY, 'c1', allow, { digest: digestOf('x'), count: 3 }), { ok: false, reason: 'gone' });
    // The one that was let go of is not counted.
    r.b.answerPermission('c3', false); r.b.answers.length = 0;
    assert.deepEqual(r.rt.answerPermission(KEY, 'c1', allow, { digest, count: 2 }), { ok: true });
    assert.deepEqual(r.b.answers, [['c1', allow], ['c2', allow]]);
    assert.deepEqual(r.rt.answerPermission(KEY, 'c1', allow, { digest, count: 2 }), { ok: false, reason: 'gone' });
  }
  const old = await rig(t);
  await copies(old, 3);
  assert.equal(old.rt.answerPermission(KEY, 'c1', true, { digest }), true, 'an older caller: true or false, and all of them');
  assert.equal(old.b.answers.length, 3);
  assert.equal(old.rt.answerPermission(KEY, 'c1', true, { digest }), false);
  for (const count of [0, 1.5, '2', NaN]) assert.throws(() => old.rt.answerPermission(KEY, 'c1', true, { digest, count: count as number }), /nothing was answered/);
});

test('count: a copy that comes in the tick of the answer is refused with it or asked on its own, never let through unseen', async (t) => {
  const digest = digestOf('pay'), before = await rig(t);
  await copies(before, 1);
  const joining = before.between('c2', named(cmd('pay'))); // joined in this tick; its line to the chat is on its way
  assert.deepEqual(before.rt.answerPermission(KEY, 'c1', true, { digest, count: 1 }), { ok: false, reason: 'count', count: 2 });
  await joining;
  assert.deepEqual(before.b.answers, []);
  const after = await rig(t);
  await copies(after, 1);
  // The plugin's own listener is called inside the answer: a copy from there finds no open request to join.
  let late: Promise<void> | undefined;
  after.o.onEvent((e) => { if (e.type === 'permission-answered') late ??= after.between('c2', named(cmd('pay'))); });
  assert.deepEqual(after.rt.answerPermission(KEY, 'c1', true, { digest, count: 1 }), { ok: true });
  await late;
  assert.deepEqual([after.b.answers, after.open().map((x) => x.id)], [[['c1', true]], ['c2']]);
});

test('count: over the API it is on the list, and a 409 says the number now; it needs a digest', async (t) => {
  const r = await rig(t), api = new ApiServer(apiDeps(r.o, r.cfg, () => ({})), 'owner-token'), socket = join(r.stateDir, API_SOCKET), digest = digestOf('pay');
  await claimSocket(socket); await api.listen(socket);
  t.after(() => api.close());
  const call = (path: string, body?: unknown) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ socketPath: socket, path, method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' } }, (res) => {
      let x = ''; res.on('data', (c) => { x += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(x) }));
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  await copies(r, 2);
  assert.equal((await call('/permissions')).body.permissions[0].count, 2);
  const answer = (more: object) => call('/permission', { key: KEY, id: 'c1', allow: true, ...more });
  for (const bad of [{ count: 2 }, { digest, count: 0 }, { digest, count: '2' }]) assert.equal((await answer(bad)).status, 400);
  const no = await answer({ digest, count: 1 });
  assert.deepEqual([no.status, no.body.count, /nothing was answered/.test(no.body.error)], [409, 2, true]);
  assert.deepEqual(r.b.answers, []);
  assert.equal((await answer({ digest, count: 2 })).status, 200);
  assert.deepEqual(r.b.answers, [['c1', true], ['c2', true]]);
});

test('a late yes is for one: the grant lets the first copy through, and the next identical one is asked', async (t) => {
  const r = await rig(t);
  await r.lapse('pay');
  const turn = r.granted('pay', ['pay', 'pay']);
  await until(() => r.open().length === 1);
  assert.deepEqual(r.b.answers.map(([, allow]) => allow), [true]);
  assert.equal(r.open()[0].count, 1);
  r.o.answerPermission(KEY, r.open()[0].id, false);
  await turn;
  assert.deepEqual(r.b.answers.map(([, allow]) => allow), [true, false]);
});

test('between turns, a request tied to no chat work: refused at once in a customer\'s chat, asked in any other', async (t) => {
  for (const role of ['customer', undefined]) {
    const r = await rig(t, 'refuse');
    if (role) r.cfg.profiles.a.role = role as 'customer';
    const answers: unknown[] = [], was = r.b.answerPermission.bind(r.b);
    r.b.answerPermission = (...a: Parameters<typeof was>) => { answers.push(a[1]); return was(...a); };
    await r.between('aaaaaaaa-0000-4000-8000-000000000001', { ...named(cmd('ls')), work: 'none' } as never);
    assert.deepEqual([answers, r.asked().length], role ? [[false], 0] : [[], 1], String(role));
    assert.equal(r.logs.some((l) => /permission auto-denied key=.*nothing ties to the chat's work/.test(l)), !!role);
  }
});
