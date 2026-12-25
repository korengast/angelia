import { resolve } from 'node:path';
import { loadConfig } from './config/load.js';
import { configPath, INSTANCE_DIR } from './instance.js';
import { changesHash, readAccepted, tableChanges, tableDiff, writeAccepted } from './accepted.js';
import { pinPlugins, pluginCodeState } from '../plugin/pins.js';

/**
 * angelia accept [--check] [--expect <fingerprint>] [--config <routing.yaml>]
 * Take the routing table as it stands as the accepted one (instance/accepted.ts): the daemon runs on
 * it from its next start. --check lists the changes since the last accepted table and the fingerprint
 * of that list, and changes nothing. --expect accepts only when the changes are still that list (what
 * /restart confirm passes, so an edit made after the owner looked is not taken with it).
 */
export async function acceptCommand(argv: string[]): Promise<void> {
  const at = argv.indexOf('--config');
  const cfg = loadConfig(resolve(configPath(at >= 0 ? argv[at + 1] : undefined)));
  const acc = readAccepted(INSTANCE_DIR);
  // Changed plugin code is a change too: the owner sees it and the fingerprint covers it.
  // The hash is in each code line, so the fingerprint binds the code the owner saw, and the accept pins
  // these same hashes (no second read). Code that cannot be pinned is a warning, not a change.
  const code = pluginCodeState(cfg, INSTANCE_DIR);
  const lines = [...(acc ? tableChanges(acc, cfg) : []), ...code.lines];
  for (const w of code.warnings) console.log(`warning: ${w}`);
  if (argv.includes('--check')) {
    for (const l of lines) console.log(`change: ${l}`);
    console.log(lines.length ? `${lines.length} change(s) not accepted yet (fingerprint ${changesHash(lines)})` : 'nothing new to accept');
    return;
  }
  const ex = argv.indexOf('--expect');
  if (ex >= 0 && argv[ex + 1] !== changesHash(lines)) throw new Error('the routing table changed again since the list you saw; send /restart to see the new list (or angelia accept --check)');
  for (const l of lines) console.log(`accepted: ${l}`);
  writeAccepted(cfg, INSTANCE_DIR);
  // The owner accepts the plugin code as installed now, too (plugin/pins.ts).
  const pins = Object.keys(pinPlugins(cfg, INSTANCE_DIR, code.hashes));
  if (pins.length) console.log(`plugin code accepted: ${pins.join(', ')}`);
  // Fields that grant nothing are not in the list, but an agent's reload takes another profile's only once accepted.
  console.log(lines.length || !acc || tableDiff(acc, cfg, { free: true }).length ? 'Accepted. angelia reload makes the running daemon take it; its next start (/restart) does too.' : 'Nothing new to accept.');
}
