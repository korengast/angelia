import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { KEPT_DIR, readKept, writeKept } from './kept-file.js';
import { redactLog } from '../../daemon/redact.js';

/**
 * The decision log: every permission decision of a profile, one JSON line each, in the state folder's
 * kept/decisions/ (closed to every agent by the deny floor, like the rest of kept/). Written by the
 * daemon only, mode 0600, never followed through a link. Each profile's file is cut at MAX_BYTES: the
 * full file becomes `<name>.1.jsonl`, replacing the one before, so at most twice that is kept.
 * What a request asked is cut short and its credential shapes masked (daemon/redact.ts) before it is
 * written. Read by /log, by the daily cap on approvals (its count survives a restart), and by the
 * "always allow" offer, which counts the owner's yeses per kind of request.
 */
export const DECISIONS_DIR = 'decisions';
const MAX_BYTES = 256 * 1024;
const WHAT_MAX = 160;
const REASON_MAX = 200;

/** `approved` and `refused`: by the profile's levels (`rule`, or none for the default), or approved by a
 *  plugin's one-use grant (`by`: `plugin <id>, ...`). `allowed`,
 *  `denied` and `timed out`: an asked request's end, `by` the chat, the app, the pane, the clock or
 *  `plugin <id>`.
 *  `capped`: asked, as the daily cap on approvals was reached. `offered`: the owner was offered an
 *  approve rule for `kind` (always.ts). */
export type DecisionKind = 'approved' | 'refused' | 'allowed' | 'denied' | 'timed out' | 'capped' | 'offered' | 'carried';

export interface DecisionEntry {
  at: string;
  key: string;
  decision: DecisionKind;
  tool?: string;
  what?: string;
  by?: string;
  rule?: string;
  reason?: string;
  /** The approve rule this request would fall under, where one may be offered (always.ts). */
  kind?: string;
  /** The request was asked by the profile's default level, no rule of its own: an approve rule for
   *  its kind would pass it. */
  plain?: true;
  /** Answered by the instance's owner (onboard.owners or a route's owners, or the desk app): only these
   *  count towards an "always allow" offer. */
  owner?: true;
  /** `carried`: the approvals by the levels counted today when the file was cut, so the count survives
   *  the cut (it is the first line of the new file). */
  n?: number;
}

/**
 * Masks on top of the daemon log's (redactLog), for what a command line carries: a URL's
 * `user:password@`, curl's `-u user:password` and `--user`, and a password glued to a short flag
 * (`mysql -psecret`). Run on the whole text before it is cut, so a secret cut in half is masked too.
 */
export function maskRequest(text: string): string {
  return redactLog(text)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1<redacted>@')
    // curl's user and password, quoted (a space may be in it) or not.
    .replace(/(^|\s)(-u|--user)(\s+|=)(["'])[^"']*:[^"']*\4/g, '$1$2$3<redacted>')
    .replace(/(^|\s)(-u|--user)(\s+|=)[^\s"':]+:[^\s"']+/g, '$1$2$3<redacted>')
    // A token handed on the command line: gh auth login --with-token X, openssl -k X, sshpass -p X.
    .replace(/(--with-token(?:\s+|=))(["']?)[^\s"']+\2/g, '$1<redacted>')
    .replace(/(\bopenssl\b[^;&|\n]*?\s-(?:k|pass)\s+)(["']?)[^\s"']+\2/g, '$1<redacted>')
    .replace(/(\bsshpass\b[^;&|\n]*?\s-p\s+)(["']?)[^\s"']+\2/g, '$1<redacted>')
    // curl -u glued to its value, --password with a space, docker login -p X.
    .replace(/(^|\s)-u(["']?)[^\s"':]+:[^\s"']+\2(?=\s|$)/g, '$1-u<redacted>')
    .replace(/(--password\s+)(["']?)[^\s"']+\2/g, '$1<redacted>')
    .replace(/(\bdocker\s+login\b[^;&|\n]*?\s-p\s+)(["']?)[^\s"']+\2/g, '$1<redacted>')
    // Headers and JSON a command carries: Basic credentials, an API key header, a "password" field.
    .replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=._-]+/gi, '$1<redacted>')
    .replace(/(X-Api-Key:\s*)[^\s"']+/gi, '$1<redacted>')
    .replace(/("password"\s*:\s*")(?:[^"\\]|\\.)*"/gi, '$1<redacted>"')
    // NAME=value where the name says secret, however short the value (the daemon log's masks want 8+).
    .replace(/(\b[A-Za-z_]*(?:TOKEN|KEY|PASS|SECRET)[A-Za-z0-9_]*=)(["']?)[^\s"']+\2/gi, '$1<redacted>')
    .replace(/(^|\s)(--password=)(["']?)[^\s"']+\3/g, '$1$2<redacted>')
    // `-p<secret>` only where a password tool reads it so: elsewhere -p is a port, a path flag, -print.
    .replace(PASSWORD_TOOLS, (m) => m.replace(/(^|\s)-p(?=[^\s-])(["']?)[^\s"']+\2/g, '$1-p<redacted>'));
}
const PASSWORD_TOOLS = /\b(?:mysql\w*|mariadb\w*|sshpass)\b[^;&|\n]*/gi;

function cut(s: string, max: number): string { const t = s.replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max)}…` : t; }

/** A file name for a profile: its plain letters, and a hash so two names never share a file. */
function fileName(profile: string): string {
  const slug = profile.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'profile';
  return `${slug}-${createHash('sha256').update(profile).digest('hex').slice(0, 10)}`;
}

function localDay(at: number): string { const d = new Date(at); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }

export class DecisionLog {
  private readonly dir: string;
  /** Approvals by the levels today, per profile, seeded from the files at the first question. */
  private today = new Map<string, { day: string; n: number }>();

  constructor(stateDir: string, private readonly o: { log?: (line: string) => void; now?: () => number; maxBytes?: number } = {}) {
    this.dir = join(stateDir, 'kept', DECISIONS_DIR);
  }

  private now(): number { return this.o.now?.() ?? Date.now(); }
  private path(profile: string, old = false): string { return join(this.dir, `${fileName(profile)}${old ? '.1' : ''}.jsonl`); }

  /** One decision. Never throws: a log that cannot be written must not stop a turn. */
  add(profile: string, e: Omit<DecisionEntry, 'at'>): void {
    const at = this.now();
    const entry: DecisionEntry = {
      at: new Date(at).toISOString(), key: e.key, decision: e.decision,
      ...(e.tool !== undefined ? { tool: cut(e.tool, 80) } : {}),
      ...(e.what !== undefined ? { what: cut(maskRequest(e.what), WHAT_MAX) } : {}),
      ...(e.by !== undefined ? { by: e.by } : {}),
      ...(e.rule !== undefined ? { rule: cut(e.rule, 200) } : {}),
      ...(e.reason !== undefined ? { reason: cut(maskRequest(e.reason), REASON_MAX) } : {}),
      ...(e.kind !== undefined ? { kind: e.kind } : {}),
      ...(e.plain ? { plain: true as const } : {}),
      ...(e.owner ? { owner: true as const } : {}),
      ...(e.n !== undefined ? { n: e.n } : {}),
    };
    if (unasked(e)) {
      const c = this.counted(profile, at);
      c.n++;
    }
    const path = this.path(profile);
    try {
      const size = this.append(path, entry);
      if (size > (this.o.maxBytes ?? MAX_BYTES)) {
        renameSync(path, this.path(profile, true));
        this.o.log?.(`decision log of ${profile} reached ${size} bytes: the older half kept as .1`);
        // Today's count goes on in the new file: the .1 it was read from is replaced at the next cut.
        this.append(path, { at: entry.at, key: '', decision: 'carried', n: this.counted(profile, at).n });
      }
    } catch (err) { this.o.log?.(`decision log not written profile=${profile}: ${(err as Error).message}`); }
  }

  /** One line at the end of the file, never through a link, 0600; the file's size after it. Throws. */
  private append(path: string, entry: DecisionEntry): number {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, `${JSON.stringify(entry)}\n`); return fstatSync(fd).size; } finally { closeSync(fd); }
  }

  /** A file's text, as kept-file.ts reads: a plain file only, opened without following a link, its size
   *  checked on the open file; undefined for anything else. */
  private readFile(p: string): string | undefined {
    const max = 4 * (this.o.maxBytes ?? MAX_BYTES);
    let fd: number | undefined;
    try {
      const st = lstatSync(p);
      if (!st.isFile() || st.size > max) return undefined;
      fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW);
      const size = fstatSync(fd).size;
      if (size > max) return undefined;
      const buf = Buffer.alloc(size);
      let got = 0;
      while (got < size) { const n = readSync(fd, buf, got, size - got, got); if (!n) break; got += n; }
      return buf.subarray(0, got).toString('utf8');
    } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
  }

  /** Every entry kept for a profile, oldest first. A line that is not an entry is skipped. */
  read(profile: string): DecisionEntry[] {
    const out: DecisionEntry[] = [];
    for (const p of [this.path(profile, true), this.path(profile)]) {
      const text = this.readFile(p);
      if (text === undefined) continue;
      for (const line of text.split('\n')) {
        if (!line) continue;
        try {
          const e = JSON.parse(line) as DecisionEntry;
          if (e && typeof e.at === 'string' && typeof e.key === 'string' && typeof e.decision === 'string') out.push(e);
        } catch { /* a torn line */ }
      }
    }
    return out;
  }

  /** The last `n` entries of one chat, oldest first. */
  recent(profile: string, key: string, n: number): DecisionEntry[] {
    return this.read(profile).filter((e) => e.key === key && e.decision !== 'offered' && e.decision !== 'carried').slice(-n);
  }

  /** How many requests were approved today with no answer of the owner's that the daemon saw (this host's day). */
  approvedToday(profile: string): number { return this.counted(profile, this.now()).n; }

  private counted(profile: string, at: number): { day: string; n: number } {
    const day = localDay(at);
    let c = this.today.get(profile);
    if (!c || c.day !== day) {
      const from = new Date(at); from.setHours(0, 0, 0, 0);
      // A `carried` line of today holds the count up to the cut: it replaces what was counted before it.
      let n = 0;
      for (const e of this.read(profile)) {
        if (Date.parse(e.at) < from.getTime()) continue;
        if (e.decision === 'carried' && typeof e.n === 'number') n = e.n;
        else if (unasked(e)) n++;
      }
      this.today.set(profile, c = { day, n });
    }
    return c;
  }
}

/** Counts against the daily cap: approved by the levels or a grant, or allowed by a plugin. */
function unasked(e: Pick<DecisionEntry, 'decision' | 'by'>): boolean {
  return e.decision === 'approved' || (e.decision === 'allowed' && e.by?.startsWith('plugin ') === true);
}

/** One entry as /log shows it: "14:02 approved (rule Bash(git status *)) · Bash: git status". */
export function logLine(e: DecisionEntry, now = Date.now()): string {
  const t = new Date(e.at), n = new Date(now);
  const pad = (x: number) => String(x).padStart(2, '0');
  const hm = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  const when = localDay(t.getTime()) === localDay(n.getTime()) ? hm : `${t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${hm}`;
  const how = e.decision === 'approved' || e.decision === 'refused'
    ? (e.rule ? `by ${e.rule.replace(/^(approve|refuse): /, 'rule ')}` : e.by?.startsWith('plugin ') ? `by ${e.by}` : 'by the default level')
    : e.decision === 'capped' ? 'asked: daily cap reached'
    : e.by ? `by ${e.by}` : '';
  const what = [e.tool, e.what].filter(Boolean).join(': ');
  return `${when} ${e.decision}${how ? ` (${how})` : ''}${what ? ` · ${what}` : ''}${e.reason ? ` · reason: ${e.reason}` : ''}`;
}

/**
 * The "always allow" offers made, per profile (kept/always-offered.json, 0600, written and read as
 * kept files are): a small file of its own, so an offer is never made twice even after the decision
 * log was cut and its older half replaced.
 */
export class OfferedFile {
  private readonly path: string;
  private data: Record<string, string[]>;

  constructor(stateDir: string, private readonly log: (line: string) => void = () => {}) {
    this.path = join(stateDir, KEPT_DIR, 'always-offered.json');
    const raw = readKept(this.path, 256 * 1024, (x) => !!x && typeof x === 'object' && !Array.isArray(x) && Object.values(x as object).every((v) => Array.isArray(v) && v.every((k) => typeof k === 'string')), log) as Record<string, string[]> | undefined;
    this.data = raw ?? {};
  }

  of(profile: string): Set<string> { return new Set(this.data[profile] ?? []); }

  /** Never throws. */
  add(profile: string, kind: string): void {
    const list = this.data[profile] ?? [];
    if (list.includes(kind)) return;
    this.data[profile] = [...list, kind].slice(-500);
    try { writeKept(this.path, this.data); } catch (e) { this.log(`always-offered.json not written: ${(e as Error).message}`); }
  }
}
