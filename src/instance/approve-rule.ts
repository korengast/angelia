import { closeSync, constants, fchmodSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { profileNode } from './profile-node.js';
import { isAlias, isMap, isScalar, isSeq, parseDocument, YAMLMap } from 'yaml';
import { loadConfigText } from './config/load.js';
import { permissionPolicy, type Config } from './config/schema.js';
import { withTableLock } from './init.js';
import { INSTANCE_DIR } from './instance.js';
import { beyond, pendingRefusal, tablePath, writeAccepted } from './accepted.js';
import { offerableRule } from '../core/always.js';
import type { PermissionPolicy } from '../core/permission-rules.js';

export interface ApproveRuleOpts {
  table: string;
  /** The daemon's live config: the changed profile replaces the old one in it. */
  cfg: Config;
  profile: string;
  rule: string;
  instance?: string;
  now?: Date;
}

/**
 * `/always <code>`: the owner's yes to an approve rule the chat offered (core/always.ts). One rule goes
 * under the profile's `permissions.approve`, the way /backend writes the table: under the table's lock,
 * only on a table the owner accepted, edited in place with the owner's layout kept, backed up, loaded
 * again, and accepted for this change alone. Only an offerable rule (one MCP tool, one web domain,
 * WebSearch). The table's bytes are read once: the check, the edit and the backup are all of the same
 * text, and each write goes to a temporary file renamed into place.
 *
 * `permissions` given through an alias (`permissions: *strict`) is copied into the profile first, so the
 * anchor and every other profile using it stay as they were; a `permissions: <level>` word becomes the
 * same level with the rule. After the write the profile's levels must be exactly what they were plus
 * this one approve rule (nothing dropped, nothing else added: a merge key, an anchor the edit could not
 * see); anything else puts the old table back. Nothing is compiled: the levels are Angelia's own, read
 * from the live config. Returns false when the rule was there already.
 */
export function addApproveRule(o: ApproveRuleOpts): boolean {
  if (!offerableRule(o.rule)) throw new Error(`not a rule /always may add: ${o.rule}`);
  return withTableLock(o.table, 'adding the rule', () => addLocked(o));
}

function addLocked(o: ApproveRuleOpts): boolean {
  const state = o.instance ?? INSTANCE_DIR;
  // A table kept behind a link is written where it is: a rename onto the link would replace the link.
  const table = realpathSync(o.table);
  const text = readFileSync(table, 'utf8');
  const live = loadConfigText(text, o.table);
  const pending = pendingRefusal(live, state);
  if (pending) throw new Error(`not adding the rule: ${pending}`);
  const was = live.profiles[o.profile];
  if (!was) throw new Error(`no profile ${o.profile} in ${o.table}`);
  const before = permissionPolicy(was);
  if (before.approve.includes(o.rule)) return false;

  const doc = parseDocument(text);
  const node = profileNode(doc, o.profile);
  if (!(node instanceof YAMLMap)) throw new Error(`profile ${o.profile} is not a plain map in ${o.table}; add the rule by hand`);
  let perms: unknown = node.get('permissions', true);
  // An alias: its map is copied into this profile, never edited where the anchor is.
  if (isAlias(perms)) {
    const target = perms.resolve(doc);
    perms = target === undefined ? undefined : doc.createNode(target.toJS(doc));
    node.set('permissions', perms);
  }
  if (isMap(perms)) {
    const list = perms.get('approve', true);
    if (isAlias(list)) perms.set('approve', doc.createNode([...((list.resolve(doc)?.toJS(doc) as unknown[]) ?? []), o.rule]));
    else if (isSeq(list)) list.add(doc.createNode(o.rule));
    else perms.set('approve', doc.createNode([o.rule]));
  } else {
    // A word (`permissions: ask`), or none: the same default, now with the rule.
    const level = isScalar(perms) ? String(perms.value) : before.default;
    node.set('permissions', doc.createNode({ default: level, approve: [o.rule] }));
  }
  const next = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
  let fresh: Config;
  try { fresh = loadConfigText(next, o.table); } catch (e) { throw new Error(`not adding the rule: the table would not load with it (${(e as Error).message})`); }
  const after = permissionPolicy(fresh.profiles[o.profile] ?? {});
  if (!samePolicy(after, { ...before, approve: [...before.approve, o.rule] })) throw new Error('not adding the rule: the edit would change more of the profile\'s permissions than the one rule; add it by hand');
  const extra = beyond(state, fresh, [tablePath('profiles', o.profile, 'permissions')]);
  if (extra.length) throw new Error(`not adding the rule: the routing table changed while it was read (${extra.join('; ')})`);
  const stamp = (o.now ?? new Date()).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const mode = statSync(table).mode & 0o777;
  writeAtomic(`${table}.${stamp}.bak`, text, 0o600);
  writeAtomic(table, next, mode);
  try { writeAccepted(fresh, state); } catch (e) { writeAtomic(table, text, mode); throw e; }
  o.cfg.profiles[o.profile] = fresh.profiles[o.profile];
  return true;
}

/** The same levels, rule for rule; the order of rules within a list does not matter. */
export function samePolicy(a: PermissionPolicy, b: PermissionPolicy): boolean {
  const same = (x: string[], y: string[]) => x.length === y.length && [...x].sort().join('\n') === [...y].sort().join('\n');
  return a.default === b.default && same(a.refuse, b.refuse) && same(a.ask, b.ask) && same(a.approve, b.approve);
}

/** Written to a temporary file beside it (made new, never through a link), flushed, renamed into place,
 *  with `mode` (the table keeps its own; a backup is 0600). */
function writeAtomic(path: string, text: string, mode: number): void {
  const tmp = `${path}.tmp-${process.pid}`;
  try { unlinkSync(tmp); } catch { /* not there */ }
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, text); fchmodSync(fd, mode); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
}
