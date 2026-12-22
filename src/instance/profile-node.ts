import { isScalar, YAMLMap, type Document } from 'yaml';

/** A profile's node in the raw table, for a writer to edit. `accounts:` with nothing after it is a profile
 *  with every default (roles.ts), so it becomes an empty map here; what is no map comes back as it is. */
export function profileNode(doc: Document, name: string): unknown {
  const node = doc.getIn(['profiles', name], true);
  if (!doc.hasIn(['profiles', name]) || !(node === null || (isScalar(node) && node.value === null))) return node;
  const empty = new YAMLMap(doc.schema);
  doc.setIn(['profiles', name], empty);
  return empty;
}
