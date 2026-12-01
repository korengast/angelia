import { createHash } from 'node:crypto';
import { decide, parseRule, type PermissionPolicy, type ToolRequest } from './permission-rules.js';
import type { DecisionEntry } from './session/decisions.js';

/**
 * "Always allow", offered from evidence: after the owner said yes to one kind of request often enough,
 * with almost no no, the owner's private chat is offered an approve rule for exactly that kind (Brigade's
 * playbook autonomy, kept narrow). Only kinds whose rule names one thing: one MCP tool, one web domain,
 * web search. Never a shell command, a file read or edit, or a subagent: a rule for those would pass
 * far more than what was said yes to.
 */

/** Past this share of no among the owner's answers to a kind, it is not offered. */
const MAX_NO_SHARE = 0.05;

/** The approve rule a request falls under, where one may be offered; undefined for any other request. */
export function alwaysKind(req: ToolRequest | undefined): string | undefined {
  if (!req) return undefined;
  const t = req.tool;
  if (/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_.-]+$/.test(t) && !t.endsWith('__*')) return checked(t, req);
  if (t === 'WebSearch') return checked('WebSearch', req);
  if (t === 'WebFetch') {
    const url = (req.input as { url?: unknown } | undefined)?.url;
    if (typeof url !== 'string') return undefined;
    let host: string;
    try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch { return undefined; }
    if (!/^[a-z0-9.-]+$/.test(host) || !host.includes('.')) return undefined;
    return checked(`WebFetch(domain:${host})`, req);
  }
  return undefined;
}

/** The rule, if it parses and passes the request it came from (an approve rule leans strict). */
function checked(rule: string, req: ToolRequest): string | undefined {
  if (typeof parseRule(rule) === 'string') return undefined;
  const d = decide({ default: 'ask', refuse: [], ask: [], approve: [rule] }, req, { cwd: '/' });
  return d.level === 'approve' ? rule : undefined;
}

/** A request of that kind, to ask the profile's levels whether they would pass it already. */
function sample(kind: string): ToolRequest {
  const d = /^WebFetch\(domain:(.+)\)$/.exec(kind);
  if (d) return { tool: 'WebFetch', input: { url: `https://${d[1]}/` } };
  if (kind === 'WebSearch') return { tool: 'WebSearch', input: { query: 'x' } };
  return { tool: kind, input: {} };
}

/** A short code for one kind of one profile: what /always takes. */
export function alwaysCode(profile: string, kind: string): string {
  return createHash('sha256').update(`${profile}\u0000${kind}`).digest('hex').slice(0, 6);
}

export interface AlwaysCandidate { kind: string; code: string; yes: number; no: number; offered: boolean }

const OWNER = new Set(['the owner in the chat', 'the owner in the desk app']);

/**
 * The kinds the owner said yes to at least `after` times, asked by the profile's default level (no rule
 * of its own), with at most MAX_NO_SHARE no, and which the levels would not pass already. From the
 * decision log, so a restart keeps the count.
 */
export function alwaysCandidates(profile: string, entries: DecisionEntry[], after: number, policy: PermissionPolicy, cwd: string): AlwaysCandidate[] {
  if (after <= 0) return [];
  const by = new Map<string, { yes: number; no: number; offered: boolean }>();
  for (const e of entries) {
    if (!e.kind) continue;
    const c = by.get(e.kind) ?? { yes: 0, no: 0, offered: false };
    if (e.decision === 'offered') c.offered = true;
    else if (e.plain && e.by && OWNER.has(e.by)) {
      if (e.decision === 'allowed') c.yes++;
      else if (e.decision === 'denied') c.no++;
    }
    by.set(e.kind, c);
  }
  const out: AlwaysCandidate[] = [];
  for (const [kind, c] of by) {
    if (c.yes < after || c.no > (c.yes + c.no) * MAX_NO_SHARE) continue;
    if (decide(policy, sample(kind), { cwd }).level !== 'ask') continue;
    out.push({ kind, code: alwaysCode(profile, kind), ...c });
  }
  return out.sort((a, b) => b.yes - a.yes);
}

/** The one message that offers a rule. */
export function offerLine(c: AlwaysCandidate): string {
  return `You said yes to ${c.kind} ${c.yes} times here${c.no ? ` (no ${c.no} times)` : ''}. Send /always ${c.code} to approve it from now on without being asked; it adds the rule to this profile's permissions in routing.yaml. This is offered once; /always lists the offers.`;
}
