import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** The folder in the state folder for what the daemon keeps through a platform outage: the answers
 *  not delivered yet and each platform's outage clock. A folder, so the deny floor covers it whole,
 *  the temporary and damaged copies included (instance.ts, STATE_PRIVATE). */
export const KEPT_DIR = 'kept';
/** A damaged copy older than this is deleted at the next load. */
export const DAMAGED_KEEP_MS = 7 * 24 * 3600_000;

/**
 * Write JSON aside, flushed, then renamed into place, mode 0600. The temporary file is unlinked first
 * and made with O_EXCL | O_NOFOLLOW: a link planted under its name is never followed. Throws.
 */
export function writeKept(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  try { unlinkSync(tmp); } catch { /* not there */ }
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, JSON.stringify(data)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

/**
 * The parsed file, or undefined when there is none. Whatever cannot be taken as it is (not a plain
 * file, larger than `maxBytes`, unreadable, not JSON, not the shape `valid` wants) is moved aside with
 * a log line, or left and logged when even that fails: never a throw, so the daemon always starts.
 * Damaged copies older than DAMAGED_KEEP_MS are deleted.
 */
export function readKept(path: string, maxBytes: number, valid: (x: unknown) => boolean, log: (line: string) => void, now = Date.now()): unknown {
  pruneDamaged(path, now, log);
  const name = basename(path);
  let fd: number | undefined;
  try {
    let st;
    try { st = lstatSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
    if (!st.isFile()) throw new Error('not a plain file');
    if (st.size > maxBytes) throw new Error(`larger than ${maxBytes} bytes`);
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const size = fstatSync(fd).size;
    if (size > maxBytes) throw new Error(`larger than ${maxBytes} bytes`);
    const buf = Buffer.alloc(size);
    let got = 0;
    while (got < size) { const n = readSync(fd, buf, got, size - got, got); if (!n) break; got += n; }
    const data: unknown = JSON.parse(buf.subarray(0, got).toString('utf8'));
    if (!valid(data)) throw new Error('not the expected content');
    return data;
  } catch (e) {
    const aside = `${path}.damaged-${now}`;
    try { renameSync(path, aside); log(`${name} could not be read (${(e as Error).message}); moved to ${aside}, starting empty`); }
    catch (e2) { log(`${name} could not be read (${(e as Error).message}) nor moved aside (${(e2 as Error).message}); starting empty`); }
    return undefined;
  } finally { if (fd !== undefined) closeSync(fd); }
}

function pruneDamaged(path: string, now: number, log: (line: string) => void): void {
  const dir = dirname(path), prefix = `${basename(path)}.damaged-`;
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!n.startsWith(prefix)) continue;
    const at = Number(n.slice(prefix.length));
    if (!Number.isFinite(at) || now - at < DAMAGED_KEEP_MS) continue;
    try { unlinkSync(join(dir, n)); log(`deleted ${n}: a damaged copy older than 7 days`); } catch { /* gone */ }
  }
}
