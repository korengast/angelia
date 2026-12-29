// Loaded by `npm test` (--import) into every test file's process: the folders it makes in the temp
// directory with mkdtemp go away when it exits. Without this a full run leaves thousands of them,
// and on a machine whose /tmp is memory (tmpfs) they fill it. A process that is killed leaves its own.
// Nothing here may throw at exit: that would fail a file whose tests passed.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const { rmSync, lstatSync, chmodSync, readdirSync, realpathSync, writeSync } = fs;
const BUDGET_MS = 2000; // The runner's time limit covers this too.
const made = new Map();
const real = (p) => { try { return realpathSync(p); } catch { return p; } };
// Read at each call, since a test may change TMPDIR. /tmp too: some tests need its short path for a socket.
const roots = () => [tmpdir(), '/tmp'].flatMap((p) => [resolve(p), real(resolve(p))]);
const id = (dir) => { const s = lstatSync(dir); return `${s.dev}:${s.ino}`; };
// Only a folder directly in a temp directory: one inside another goes with it, one elsewhere is left alone.
const note = (dir) => {
  try { const d = resolve(String(dir)); if (roots().includes(dirname(d))) made.set(d, id(d)); } catch { /* gone already */ }
  return dir;
};
const noted = (r) => { note(r.path); return r; };

const wrap = (on, name, by) => { const was = on[name]; if (was) on[name] = by(was.bind(on)); };
wrap(fs, 'mkdtempSync', (make) => (...args) => note(make(...args)));
wrap(fs, 'mkdtempDisposableSync', (make) => (...args) => noted(make(...args)));
wrap(fs.promises, 'mkdtemp', (make) => async (...args) => note(await make(...args)));
wrap(fs.promises, 'mkdtempDisposable', (make) => async (...args) => noted(await make(...args)));
wrap(fs, 'mkdtemp', (make) => (...args) => {
  const done = args.pop();
  make(...args, (err, dir) => { if (!err) note(dir); done(err, dir); });
});
syncBuiltinESMExports();

// A test can leave a folder that its owner may not read or write.
const unlock = (dir) => {
  try {
    chmodSync(dir, 0o700);
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) unlock(join(dir, e.name));
  } catch { /* the rest of the tree still goes */ }
};
const rm = (dir) => rmSync(dir, { recursive: true, force: true });
const tidy = () => {
  const end = Date.now() + BUDGET_MS;
  const late = [];
  for (const [dir, was] of made) {
    // Moved or removed by its test, and the name taken by another folder since: not ours.
    try { if (id(dir) !== was) continue; } catch { continue; }
    if (Date.now() > end) { late.push(dir); continue; }
    try { rm(dir); } catch { unlock(dir); try { rm(dir); } catch { late.push(dir); } }
  }
  if (!late.length) return;
  // A child that was only just told to stop can still write there: once more, after this process.
  try { spawn('/bin/sh', ['-c', 'sleep 2; rm -rf -- "$@"', 'tidy-tmp', ...late], { detached: true, stdio: 'ignore' }).unref(); } catch { /* said below */ }
  try { writeSync(2, `tidy-tmp: removed after the exit: ${late.join(' ')}\n`); } catch { /* nobody reads it */ }
};
// After every exit handler, whenever it was added: they stop the children that write there.
const emit = process.emit;
process.emit = function (event, ...args) {
  try { return emit.call(this, event, ...args); } finally { if (event === 'exit') tidy(); }
};
