import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { isMap, isScalar, parseDocument, YAMLMap, YAMLSeq } from 'yaml';
import { loadConfig } from './config/load.js';
import { permissionPolicy, type Config } from './config/schema.js';
import { backupConfig, withTableLock } from './init.js';
import { INSTANCE_DIR } from './instance.js';
import { beyond, pendingRefusal, tablePath, writeAccepted } from './accepted.js';
import { parseRule } from '../core/permission-rules.js';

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
 * again (a load that refuses it, such as an approve rule on a group others talk in, puts the old table
 * back), and accepted for this change alone. A `permissions: <level>` word becomes the same level with
 * the rule; `permission_prompts` stays as it is, its default unchanged. Nothing is compiled: the levels
 * are Angelia's own, read from the live config. Returns false when the rule was there already.
 */
export function addApproveRule(o: ApproveRuleOpts): boolean {
  if (typeof parseRule(o.rule) === 'string') throw new Error(`not a rule: ${o.rule}`);
  return withTableLock(o.table, 'adding the rule', () => addLocked(o));
}

function addLocked(o: ApproveRuleOpts): boolean {
  const state = o.instance ?? INSTANCE_DIR;
  const pending = pendingRefusal(loadConfig(o.table), state);
  if (pending) throw new Error(`not adding the rule: ${pending}`);
  const doc = parseDocument(readFileSync(o.table, 'utf8'));
  const node = doc.getIn(['profiles', o.profile], true);
  if (!(node instanceof YAMLMap)) throw new Error(`no profile ${o.profile} in ${o.table}`);
  const was = node.get('permissions', true);
  if (isMap(was)) {
    const list = was.get('approve', true);
    if (list instanceof YAMLSeq) {
      if (list.items.some((x) => (isScalar(x) ? x.value : x) === o.rule)) return false;
      list.add(doc.createNode(o.rule));
    } else was.set('approve', doc.createNode([o.rule]));
  } else {
    // A word (`permissions: ask`), or none: the same default, now with the rule.
    const level = isScalar(was) ? String(was.value) : permissionPolicy(o.cfg.profiles[o.profile] ?? {}).default;
    node.set('permissions', doc.createNode({ default: level, approve: [o.rule] }));
  }
  const backup = backupConfig(o.table, o.now);
  writeFileSync(o.table, doc.toString({ lineWidth: 0, flowCollectionPadding: false }));
  let fresh: Config;
  try { fresh = loadConfig(o.table); } catch (e) { copyFileSync(backup, o.table); throw e; }
  const extra = beyond(state, fresh, [tablePath('profiles', o.profile, 'permissions')]);
  if (extra.length) { copyFileSync(backup, o.table); throw new Error(`not adding the rule: the routing table changed while it was written (${extra.join('; ')})`); }
  try { writeAccepted(fresh, state); } catch (e) { copyFileSync(backup, o.table); throw e; }
  o.cfg.profiles[o.profile] = fresh.profiles[o.profile];
  return true;
}
