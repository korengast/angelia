import { randomBytes } from 'node:crypto';

/**
 * Who started the turn that runs now in a chat, and every message that went into it (GET /turn-origin),
 * and a one-use grant bound to that turn when every one of them is from an owner (POST
 * /turn-origin/grant, /turn-origin/check). For a helper outside the agent (an admin SSH key, say) that
 * must act only in turns an owner started: the agent cannot forge any of it, because the daemon builds
 * it from its own facts on each message, never from text in the message.
 *
 * It proves who started the turn and who wrote into it. It does not prove what the agent read during
 * the turn (a web page, a file, another profile's answer): a helper still allow-lists its commands.
 */

/** owner: a message from an owner of the instance (gate.ts isOwner). member: any other person.
 *  profile: another profile's agent (`angelia turn` or `ask` with its own chat as from). job: a
 *  scheduled job's turn. turn: `angelia turn` / POST /turn with the owner's token, or the chat's agent's
 *  own token; also a handoff brief and a resumed or restored turn. ask: `angelia ask` being answered in
 *  a read-only copy of the session. app: the owner in the desk or phone app. operator: never seen today
 *  (`angelia send --source operator` starts no turn); kept so a client knows the word. */
export const ORIGIN_KINDS = ['owner', 'member', 'profile', 'job', 'turn', 'ask', 'app', 'operator'] as const;
export type OriginKind = (typeof ORIGIN_KINDS)[number];

export interface OriginItem {
  kind: OriginKind;
  /** The sender's platform id for a person; the profile name and chat for a profile; the job's name; or a label. */
  sender: string;
  /** The chat it came from (`platform:chat`): the asking profile's chat for profile and ask. */
  chat: string;
  /** ISO time the daemon took it into the turn. */
  at: string;
}

export type TurnOrigin =
  | { running: false }
  | { running: true; turn: string; started: string; backend: string; items: OriginItem[] };

export interface Grant { grant: string; turn: string; expires: string }

/** How long a grant lives at most, even while its turn runs on. */
export const GRANT_TTL_MS = 10 * 60_000;

/** The grants given, in memory only: a restart ends them all. */
export class GrantBook {
  private readonly grants = new Map<string, { key: string; turn: string; expires: number }>();
  constructor(private readonly ttlMs = GRANT_TTL_MS, private readonly now: () => number = Date.now) {}

  give(key: string, turn: string): Grant {
    this.sweep();
    const grant = randomBytes(24).toString('base64url');
    const expires = this.now() + this.ttlMs;
    this.grants.set(grant, { key, turn, expires });
    return { grant, turn, expires: new Date(expires).toISOString() };
  }

  /** Takes the grant (one use): its key and turn, or undefined when there is none, it is used, or old. */
  take(key: string, grant: string): { turn: string } | undefined {
    const g = this.grants.get(grant);
    if (!g) return undefined;
    // Used up whatever the answer: a second check never passes, even for the right key.
    this.grants.delete(grant);
    if (g.key !== key || g.expires <= this.now()) return undefined;
    return { turn: g.turn };
  }

  /** The turn ended: its grants go with it. */
  endTurn(key: string, turn: string): void {
    for (const [id, g] of this.grants) if (g.key === key && g.turn === turn) this.grants.delete(id);
  }

  get size(): number { return this.grants.size; }

  private sweep(): void {
    const t = this.now();
    for (const [id, g] of this.grants) if (g.expires <= t) this.grants.delete(id);
  }
}

/** Why a turn gives no grant, or undefined when it does. */
export function grantRefusal(o: TurnOrigin): string | undefined {
  if (!o.running) return 'no turn is running in this chat';
  const others = o.items.filter((x) => x.kind !== 'owner');
  if (!o.items.length) return 'the turn has no known origin';
  if (others.length) return `not every message in this turn is from an owner: ${[...new Set(others.map((x) => x.kind))].join(', ')}`;
  return undefined;
}
