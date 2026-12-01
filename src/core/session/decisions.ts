import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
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

/** `approved` and `refused`: by the profile's levels (`rule`, or none for the default). `allowed`,
 *  `denied` and `timed out`: an asked request's end, `by` the chat, the app, the pane or the clock.
 *  `capped`: asked, as the daily cap on approvals was reached. `offered`: the owner was offered an
 *  approve rule for `kind` (always.ts). */
export type DecisionKind = 'approved' | 'refused' | 'allowed' | 'denied' | 'timed out' | 'capped' | 'offered';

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
}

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
      ...(e.what !== undefined ? { what: redactLog(cut(e.what, WHAT_MAX)) } : {}),
      ...(e.by !== undefined ? { by: e.by } : {}),
      ...(e.rule !== undefined ? { rule: cut(e.rule, 200) } : {}),
      ...(e.reason !== undefined ? { reason: redactLog(cut(e.reason, REASON_MAX)) } : {}),
      ...(e.kind !== undefined ? { kind: e.kind } : {}),
      ...(e.plain ? { plain: true as const } : {}),
    };
    if (e.decision === 'approved') {
      const c = this.counted(profile, at);
      c.n++;
    }
    const path = this.path(profile);
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      let size: number;
      try { writeSync(fd, `${JSON.stringify(entry)}\n`); size = fstatSync(fd).size; } finally { closeSync(fd); }
      if (size > (this.o.maxBytes ?? MAX_BYTES)) { renameSync(path, this.path(profile, true)); this.o.log?.(`decision log of ${profile} reached ${size} bytes: the older half kept as .1`); }
    } catch (err) { this.o.log?.(`decision log not written profile=${profile}: ${(err as Error).message}`); }
  }

  /** Every entry kept for a profile, oldest first. A line that is not an entry is skipped. */
  read(profile: string): DecisionEntry[] {
    const out: DecisionEntry[] = [];
    for (const p of [this.path(profile, true), this.path(profile)]) {
      let text: string;
      try {
        const st = lstatSync(p);
        if (!st.isFile() || st.size > 4 * (this.o.maxBytes ?? MAX_BYTES)) continue;
        text = readFileSync(p, 'utf8');
      } catch { continue; }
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
    return this.read(profile).filter((e) => e.key === key && e.decision !== 'offered').slice(-n);
  }

  /** How many requests the profile's levels approved today (this host's day). */
  approvedToday(profile: string): number { return this.counted(profile, this.now()).n; }

  private counted(profile: string, at: number): { day: string; n: number } {
    const day = localDay(at);
    let c = this.today.get(profile);
    if (!c || c.day !== day) {
      const from = new Date(at); from.setHours(0, 0, 0, 0);
      const n = this.read(profile).filter((e) => e.decision === 'approved' && Date.parse(e.at) >= from.getTime()).length;
      this.today.set(profile, c = { day, n });
    }
    return c;
  }
}

/** One entry as /log shows it: "14:02 approved (rule Bash(git status *)) · Bash: git status". */
export function logLine(e: DecisionEntry, now = Date.now()): string {
  const t = new Date(e.at), n = new Date(now);
  const pad = (x: number) => String(x).padStart(2, '0');
  const hm = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  const when = localDay(t.getTime()) === localDay(n.getTime()) ? hm : `${t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${hm}`;
  const how = e.decision === 'approved' || e.decision === 'refused'
    ? (e.rule ? `by ${e.rule.replace(/^(approve|refuse): /, 'rule ')}` : 'by the default level')
    : e.decision === 'capped' ? 'asked: daily cap reached'
    : e.by ? `by ${e.by}` : '';
  const what = [e.tool, e.what].filter(Boolean).join(': ');
  return `${when} ${e.decision}${how ? ` (${how})` : ''}${what ? ` · ${what}` : ''}${e.reason ? ` · reason: ${e.reason}` : ''}`;
}
