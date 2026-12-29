// Loaded by `npm test` (--import) into every test file's process: the folders it makes in the temp
// directory with mkdtempSync go away when it exits. Without this a full run leaves thousands of them,
// and on a machine whose /tmp is memory (tmpfs) they fill it. A process that is killed leaves its own.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';

const make = fs.mkdtempSync;
const rm = fs.rmSync;
const root = resolve(tmpdir());
const made = [];
fs.mkdtempSync = (...args) => {
  const dir = make(...args);
  // Only a folder directly in the temp directory: one inside another goes with it, one elsewhere is not ours.
  if (typeof dir === 'string' && dirname(resolve(dir)) === root) made.push(resolve(dir));
  return dir;
};
syncBuiltinESMExports();
process.on('exit', () => {
  for (const dir of made) {
    try { rm(dir, { recursive: true, force: true }); } catch { /* still written to by a child: left behind */ }
  }
});
