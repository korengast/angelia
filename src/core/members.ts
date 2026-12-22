import type { Config, Route } from '../instance/config/schema.js';
import type { Platform } from './types.js';
import { isGroupChat } from './types.js';

/** How long a group's people are kept before the platform is asked again. A join or a leave the
 *  adapter hears (WhatsApp's group-participants event, Telegram's member service messages) forgets
 *  them at once; the keep is short for a change no adapter tells, and asking is cheap. */
export const MEMBERS_TTL_MS = 60_000;
/** The longest the platform is waited on; past it, the group counts as unknown. */
export const MEMBERS_WAIT_MS = 10_000;
/** How old a kept answer may be for a check that cannot wait (ownersOnlyNow), while a fresh one is
 *  asked in the background. Only forget() drops it sooner: a told join or leave, or a stranger's message. */
export const MEMBERS_STALE_MS = 10 * 60_000;

/** A group's people as the platform tells them (Sender.people), or undefined when it cannot. */
export type PeopleLookup = (platform: Platform, chat: string) => Promise<string[] | undefined> | undefined;

/** The entries of an owner list that count on one platform, bare: `whatsapp:155…` only on WhatsApp (how the
 *  table's `owners:` fills onboard.owners, roles.ts), an id with no platform on each. */
export function idsOn(list: readonly (string | number)[] | undefined, platform: string): string[] {
  return (list ?? []).map(String).flatMap((x) => {
    const m = /^(whatsapp|telegram):(.+)$/.exec(x);
    return !m ? [x] : m[1] === platform ? [m[2]!] : [];
  });
}

/**
 * The owners of a chat on one platform: the route's owners, and onboard.owners: one written with its
 * platform there, one without only where a route of that platform names the id an owner or is its own
 * private chat (not one whose user the table says is no owner: dm_owner: false). An id means something only on its
 * own platform: a Telegram user id equal to an owner's phone number is no owner on WhatsApp.
 */
export function platformOwners(cfg: Pick<Config, 'routes' | 'onboard'>, platform: Platform, route?: Pick<Route, 'owners'>): string[] {
  const bare = (x: string) => x.replace(/@.*$/, '');
  const here = cfg.routes.filter((r) => r.platform === platform);
  const known = new Set(here.flatMap((r) => [...r.owners.map(String), ...(!isGroupChat(r.platform, String(r.chat)) && r.dm_owner !== false ? [bare(String(r.chat))] : [])]));
  const named = new Set((cfg.onboard?.owners ?? []).map(String).filter((o) => o.startsWith(`${platform}:`)).map((o) => o.slice(platform.length + 1)));
  return [...idsOn(cfg.onboard?.owners, platform).filter((o) => named.has(o) || known.has(o) || known.has(bare(o))), ...(route?.owners ?? []).map(String)];
}

/**
 * Who is in a group, asked of the platform and kept for a short while: the line a question leaves in
 * a chat (`angelia ask`) goes to a group only when everyone in it is an owner, and a bare yes counts
 * there. A lookup that fails, times out or cannot tell everyone is unknown, never kept, and the caller
 * stays quiet.
 */
export class GroupMembers {
  private kept = new Map<string, { at: number; people: string[] }>();
  /** Raised by forget(): a lookup that started before it does not put its old answer back. */
  private gen = new Map<string, number>();
  private asking = new Map<string, { gen: number; p: Promise<string[] | undefined> }>();

  constructor(private readonly lookup: PeopleLookup, private readonly ttlMs = MEMBERS_TTL_MS, private readonly waitMs = MEMBERS_WAIT_MS, private readonly now = () => Date.now(), private readonly staleMs = MEMBERS_STALE_MS) {}

  private fresh(key: string): string[] | undefined {
    const hit = this.kept.get(key);
    return hit && this.now() - hit.at < this.ttlMs ? hit.people : undefined;
  }

  /** The group's people (bare ids, as routes write owners; the instance's own account and bots left
   *  out), or undefined when the platform cannot say. Callers at the same time share one lookup. */
  people(platform: Platform, chat: string): Promise<string[] | undefined> {
    const key = `${platform}:${chat}`;
    const hit = this.fresh(key);
    if (hit) return Promise.resolve(hit);
    const gen = this.gen.get(key) ?? 0;
    const going = this.asking.get(key);
    if (going && going.gen === gen) return going.p;
    const p = this.ask(platform, chat).then((people) => {
      if (this.asking.get(key)?.p === p) this.asking.delete(key);
      // A forget while this was asked: its answer may miss who joined, so no caller gets it.
      if ((this.gen.get(key) ?? 0) !== gen) return undefined;
      // An unknown answer drops an older owners-only one: fail closed, not on for the stale window.
      if (people) this.kept.set(key, { at: this.now(), people }); else this.kept.delete(key);
      return people;
    });
    this.asking.set(key, { gen, p });
    return p;
  }

  private async ask(platform: Platform, chat: string): Promise<string[] | undefined> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const asked = this.lookup(platform, chat);
      if (!asked) return undefined;
      return await Promise.race([asked, new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), this.waitMs).unref(); })]);
    } catch { return undefined; } finally { clearTimeout(timer); }
  }

  /** Forget what was kept of a group: its people changed, or someone not known to be in it wrote. */
  forget(platform: Platform, chat: string): void {
    const key = `${platform}:${chat}`;
    this.kept.delete(key);
    this.gen.set(key, (this.gen.get(key) ?? 0) + 1);
    this.asking.delete(key);
  }

  /** Forget every group of a platform: the adapter cannot say which changed (it was not listening). */
  forgetAll(platform: Platform): void {
    const keys = new Set([...this.kept.keys(), ...this.asking.keys(), ...this.gen.keys()]);
    for (const key of keys) if (key.startsWith(`${platform}:`)) this.forget(platform, key.slice(platform.length + 1));
  }

  /** Is every person in the group one of `owners`? False when the group is unknown. A group with
   *  nobody but the instance's own account counts: no one else is there to read the line. */
  async ownersOnly(platform: Platform, chat: string, owners: string[]): Promise<boolean> {
    const people = await this.people(platform, chat);
    return !!people && people.every((p) => owners.includes(p));
  }

  /** ownersOnly from what is kept, without waiting: for a path that must not await before a message
   *  takes its place in the chat's queue. An answer older than the keep still counts, up to
   *  MEMBERS_STALE_MS, and is asked again in the background; a group not kept counts as not
   *  owners-only, and is asked in the background so a later message knows. */
  ownersOnlyNow(platform: Platform, chat: string, owners: string[]): boolean {
    const key = `${platform}:${chat}`;
    const hit = this.kept.get(key);
    const age = hit ? this.now() - hit.at : Infinity;
    if (age >= this.ttlMs) void this.people(platform, chat);
    return !!hit && age < this.staleMs && hit.people.every((p) => owners.includes(p));
  }

  /** Ask the platform now, in the background, unless a fresh answer is kept: a request just went to
   *  the group, and the owner's bare yes to it must not find the group unknown. */
  warm(platform: Platform, chat: string): void {
    void this.people(platform, chat);
  }
}
