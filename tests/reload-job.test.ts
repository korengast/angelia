import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';

/** `angelia jobs run` in its own process beside the daemon: a job posts to a chat only while the chat is still its profile's. */
const dir = mkdtempSync(join(tmpdir(), 'angelia-reload-job-')), state = join(dir, 'st');
process.env.ANGELIA_STATE_DIR = state;
const { jobsCommand } = await import('../src/jobs/jobs-cli.js');
const { API_SOCKET, ApiServer, claimSocket, loadOrMintToken } = await import('../src/daemon/api/server.js');
const { ChatEpochs } = await import('../src/core/session/epochs.js');
const { until } = await import('./reload-rig.js');

test('a job at work while its chat goes to another profile posts nothing there; one that began after does not start', async (t) => {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const d of ['a', 'b', 'st']) mkdirSync(join(dir, d));
  const table = join(dir, 'routing.yaml'), chat = 'telegram:5';
  const serve = (profile: string) => writeFileSync(table, stringify({ telegram: {}, profiles: { a: { cwd: join(dir, 'a'), shell: true }, b: { cwd: join(dir, 'b') } }, routes: [{ platform: 'telegram', chat: '5', profile }] }));
  serve('a');
  writeFileSync(join(dir, 'a', 'angelia-jobs.yaml'), stringify({ jobs: { wait: { every: '1d', run: `touch ${dir}/on; while [ ! -f ${dir}/go ]; do sleep 0.05; done; echo from a` } } }));
  const epochs = new ChatEpochs(state, () => {}), got: string[] = [];
  epochs.given(chat, 'a');
  epochs.serves(chat, 'a', true); // it moved once before: a job does not just use the first token
  const api = new ApiServer({ send: async (_k, text) => { got.push(text); }, turn: async () => {}, sendMedia: async () => {}, routed: (k) => k === chat, tokenEpoch: (k) => epochs.of(k) }, loadOrMintToken(join(state, 'api.token')));
  await claimSocket(join(state, API_SOCKET));
  await api.listen(join(state, API_SOCKET));
  t.after(() => api.close());
  t.mock.method(console, 'log', () => {});
  const run = async (during: () => void) => {
    const over = jobsCommand(['run', 'a', 'wait', '--config', table]).then(() => 'ran', (e: Error) => e.message);
    await until(() => existsSync(join(dir, 'on')), 'the job to start');
    during();
    writeFileSync(join(dir, 'go'), '');
    const said = await over;
    for (const f of ['on', 'go']) rmSync(join(dir, f));
    return said;
  };
  assert.equal(await run(() => {}), 'ran');
  assert.deepEqual(got, ['from a']);
  assert.match(await run(() => { serve('b'); epochs.serves(chat, 'b', true); }), /bad token/);
  assert.deepEqual(got, ['from a']);
  await assert.rejects(jobsCommand(['run', 'a', 'wait', '--config', table]), /chat|route/);
});
