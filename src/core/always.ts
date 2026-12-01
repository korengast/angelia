import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { decide, parseRule, type PermissionPolicy, type ToolRequest } from './permission-rules.js';
import type { DecisionEntry } from './session/decisions.js';

/**
 * "Always allow", offered from evidence: after the instance's owner said yes to one kind of request
 * often enough, with almost no no, the owner's private chat is offered an approve rule for exactly that
 * kind (Brigade's playbook autonomy, kept narrow). Only kinds whose rule names one thing: one MCP tool,
 * one web domain, web search (offerableRule). Never a shell command, a file read or edit, or a subagent:
 * a rule for those would pass far more than what was said yes to.
 */

/** Past this share of no among the owner's answers to a kind, it is not offered. */
const MAX_NO_SHARE = 0.05;
/** Only the owner's answers of the last 30 days count. */
export const ALWAYS_WINDOW_MS = 30 * 86_400_000;

/** Common suffixes under which anyone can register a name: a domain rule for one of these, or for a
 *  host one label above nothing, would pass every site under it. Not the whole public suffix list, so
 *  the check also wants two labels above any two-letter country code with a second-level label. */
const SHARED_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.il', 'org.il', 'ac.il', 'gov.il', 'net.il', 'muni.il', 'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'co.nz', 'org.nz',
  'com.br', 'com.cn', 'com.tw', 'com.hk', 'com.sg', 'com.mx', 'com.tr', 'co.in', 'co.za', 'co.kr', 'com.ar',
  'github.io', 'gitlab.io', 'herokuapp.com', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'web.app',
  'firebaseapp.com', 'appspot.com', 'blogspot.com', 'cloudfront.net', 's3.amazonaws.com', 'azurewebsites.net',
  'onrender.com', 'fly.dev', 'glitch.me', 'repl.co', 'ngrok.io', 'ngrok-free.app', 'trycloudflare.com',
]);
const SECOND_LEVEL = /^(co|com|net|org|ac|edu|gov|ne|or|go|mil|ltd|plc|me)$/;

/** A host a domain rule may name: a name (no IP literal), at least two labels, not a shared suffix. */
export function ruleHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) || isIP(h) || /^\d+$/.test(h.split('.').at(-1)!)) return false;
  if (SHARED_SUFFIXES.has(h)) return false;
  const labels = h.split('.');
  // `co.xx` and the like: a second-level label under a country code is a suffix too.
  if (labels.length === 2 && labels[1].length === 2 && SECOND_LEVEL.test(labels[0])) return false;
  return true;
}

/** Whether a rule is one "always allow" may offer and /always may write: mcp__server__tool, one
 *  WebFetch(domain:host), or WebSearch. Anything else is refused. */
export function offerableRule(rule: string): boolean {
  if (rule === 'WebSearch') return true;
  if (/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_.-]+$/.test(rule) && !rule.includes('*')) return typeof parseRule(rule) !== 'string';
  const d = /^WebFetch\(domain:([^()\s]+)\)$/.exec(rule);
  return !!d && ruleHost(d[1]);
}

/** The approve rule a request falls under, where one may be offered; undefined for any other request. */
export function alwaysKind(req: ToolRequest | undefined): string | undefined {
  if (!req) return undefined;
  const t = req.tool;
  if (t.startsWith('mcp__')) return checked(t, req);
  if (t === 'WebSearch') return checked('WebSearch', req);
  if (t === 'WebFetch') {
    const url = (req.input as { url?: unknown } | undefined)?.url;
    if (typeof url !== 'string') return undefined;
    let host: string;
    try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch { return undefined; }
    return checked(`WebFetch(domain:${host})`, req);
  }
  return undefined;
}

/** The rule, if it is offerable and passes the request it came from (an approve rule leans strict). */
function checked(rule: string, req: ToolRequest): string | undefined {
  if (!offerableRule(rule)) return undefined;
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

/**
 * The kinds the instance's owner (an entry marked `owner`) said yes to at least `after` times in the
 * last ALWAYS_WINDOW_MS, asked by the profile's default level (no rule of its own), with at most
 * MAX_NO_SHARE no, which are offerable and which the levels would not pass already. `offered`: the kinds
 * offered before (OfferedFile, which outlives the log's cuts), so none is offered twice. From the decision log, so a restart
 * keeps the count.
 */
export function alwaysCandidates(profile: string, entries: DecisionEntry[], after: number, policy: PermissionPolicy, cwd: string, now = Date.now(), offered: Set<string> = new Set()): AlwaysCandidate[] {
  if (after <= 0) return [];
  const by = new Map<string, { yes: number; no: number; offered: boolean }>();
  for (const e of entries) {
    if (!e.kind || !offerableRule(e.kind)) continue;
    const c = by.get(e.kind) ?? { yes: 0, no: 0, offered: offered.has(e.kind) };
    by.set(e.kind, c);
    if (e.decision === 'offered') { c.offered = true; continue; }
    if (!e.plain || !e.owner || now - Date.parse(e.at) > ALWAYS_WINDOW_MS) continue;
    if (e.decision === 'allowed') c.yes++;
    else if (e.decision === 'denied') c.no++;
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
  const mcp = c.kind.startsWith('mcp__') ? ' The rule passes any input to that tool, not only what you said yes to.' : '';
  return `You said yes to ${c.kind} ${c.yes} times in this profile${c.no ? ` (no ${c.no} times)` : ''}. Send /always ${c.code} to approve it from now on without being asked; it adds the rule to this profile's permissions in routing.yaml.${mcp} This is offered once; /always lists the offers.`;
}
