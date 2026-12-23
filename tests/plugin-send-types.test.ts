import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The types a plugin author sees of `runtime.send`: tests run without a type check, so this one compiles a plugin. */
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const problems = (body: string): string => {
  const dir = mkdtempSync(join(tmpdir(), 'angelia-send-types-')), file = join(dir, 'a-plugin.mts');
  writeFileSync(file, `import type { DaemonRuntime } from ${JSON.stringify(join(root, 'src', 'plugin', 'index.js'))};\ndeclare const rt: DaemonRuntime; declare const flag: boolean;\n${body}\n`);
  // The repo's own options; only what a file outside the repo needs is set here.
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ extends: join(root, 'tsconfig.json'), compilerOptions: { noEmit: true, rootDir: '/', typeRoots: [join(root, 'node_modules', '@types')] }, include: [], files: [file] }));
  const r = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', dir], { encoding: 'utf8' });
  return `${r.stdout}${r.stderr}`;
};

test('send: ids with trackReplies true, nothing without it, and a flag known only at run time gives either', () => {
  assert.equal(problems(`
    type Same<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false;
    const a = await rt.send('k', 't', { trackReplies: true, source: 'x' }); const a1: Same<typeof a, { ids: string[] }> = true;
    const b = await rt.send('k', 't'); const b1: Same<typeof b, void> = true;
    const c = await rt.send('k', 't', { source: 'x' }); const c1: Same<typeof c, void> = true;
    const d = await rt.send('k', 't', { trackReplies: flag }); const d1: Same<typeof d, { ids: string[] } | void> = true;
    const p: Promise<void> = rt.send('k', 't', { mentions: true });
    void [a1, b1, c1, d1, p];
  `), '');
  assert.match(problems("const x: string = await rt.send('k', 't', { trackReplies: true }); void x;"), /a-plugin\.mts.*error TS2322/, 'and a wrong use is seen');
});
