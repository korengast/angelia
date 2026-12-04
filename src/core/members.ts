import type { Platform } from './types.js';

/** How long a group's people are kept before the platform is asked again: short, since no adapter
 *  tells a join, and asking is cheap (two Bot API calls on Telegram, one on WhatsApp). */
export const MEMBERS_TTL_MS = 60_000;
/** The longest the platform is waited on; past it, the group counts as unknown. */
export const MEMBERS_WAIT_MS = 10_000;

/** A group's people as the platform tells them (Sender.people), or undefined when it cannot. */
export type PeopleLookup = (platform: Platform, chat: string) => Promise<string[] | undefined> | undefined;

/**
 * Who is in a group, asked of the platform and kept for a short while: the line a question leaves in
 * a chat (`angelia ask`) goes to a group only when everyone in it is an owner. A lookup that fails,
 * times out or cannot tell everyone is unknown, never kept, and the caller stays quiet.
 */
export class GroupMembers {
  private kept = new Map<string, { at: number; people: string[] }>();

  constructor(private readonly lookup: PeopleLookup, private readonly ttlMs = MEMBERS_TTL_MS, private readonly waitMs = MEMBERS_WAIT_MS, private readonly now = () => Date.now()) {}

  /** The group's people (bare ids, as routes write owners; the instance's own account and bots left
   *  out), or undefined when the platform cannot say. */
  async people(platform: Platform, chat: string): Promise<string[] | undefined> {
    const key = `${platform}:${chat}`;
    const hit = this.kept.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.people;
    this.kept.delete(key);
    let timer: NodeJS.Timeout | undefined;
    try {
      const asked = this.lookup(platform, chat);
      if (!asked) return undefined;
      const people = await Promise.race([asked, new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), this.waitMs).unref(); })]);
      if (people) this.kept.set(key, { at: this.now(), people });
      return people;
    } catch { return undefined; } finally { clearTimeout(timer); }
  }

  /** Forget what was kept of a group: someone not known to be in it may have just written there. */
  forget(platform: Platform, chat: string): void {
    this.kept.delete(`${platform}:${chat}`);
  }

  /** Is every person in the group one of `owners`? False when the group is unknown. A group with
   *  nobody but the instance's own account counts: no one else is there to read the line. */
  async ownersOnly(platform: Platform, chat: string, owners: string[]): Promise<boolean> {
    const people = await this.people(platform, chat);
    return !!people && people.every((p) => owners.includes(p));
  }
}
