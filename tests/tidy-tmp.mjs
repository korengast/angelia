// Loaded by `npm test` (--import) into every test file's process: the folders it makes in the temp
// directory with mkdtemp go away when it exits. Without this a full run leaves thousands of them,
// and on a machine whose /tmp is memory (tmpfs) they fill it. A process that is killed leaves its own.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const { mkdtemp, mkdtempSync, rmSync, lstatSync, chmodSync, readdirSync, realpathSync } = fs;
const mkdtempAsync = fs.promises.mkdtemp;
const made = new Set();
const real = (p) => { try { return realpathSync(p); } catch { return p; } };
// Read at each call, since a test may change TMPDIR. /tmp too: some tests need its short path for a socket.
const roots = () => [tmpdir(), '/tmp'].flatMap((p) => [resolve(p), real(resolve(p))]);
// Only a folder directly in a temp directory: one inside another goes with it, one elsewhere is left alone.
const note = (dir) => { const d = resolve(String(dir)); if (roots().includes(dirname(d))) made.add(d); return dir; };

fs.mkdtempSync = (...args) => note(mkdtempSync(...args));
fs.promises.mkdtemp = async (...args) => note(await mkdtempAsync(...args));
fs.mkdtemp = (...args) => {
  const done = args.pop();
  mkdtemp(...args, (err, dir) => { if (!err) note(dir); done(err, dir); });
};
syncBuiltinESMExports();

const unlock = (dir) => {
  if (!lstatSync(dir).isDirectory()) return;
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) unlock(join(dir, e.name));
};
const rm = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
const tidy = () => {
  for (const dir of made) {
    try { rm(dir); } catch {
      // A test can leave a folder that its owner may not read or write.
      try { unlock(dir); rm(dir); } catch (e) { fs.writeSync(2, `tidy-tmp: ${dir} stays: ${e.code ?? e.message}\n`); }
    }
  }
};
process.on('exit', tidy);
// Last of the exit handlers: the others stop the children that still write there.
process.on('newListener', (event, fn) => {
  if (event !== 'exit' || fn === tidy) return;
  queueMicrotask(() => { process.removeListener('exit', tidy); process.on('exit', tidy); });
});
