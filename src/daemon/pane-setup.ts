import { pathWithBins } from '../brain/locate.js';
import { anyTui, type Config } from '../instance/config/schema.js';

/**
 * What must be true before the daemon starts its first tmux pane: the folder of tmux on its PATH, and no
 * secret in the environment of a tmux server that an older daemon left (scrubTmuxServer). Called at the
 * start, and before the first turn of a tmux profile that came in live. The clean-up runs once: every caller
 * waits for the same one. One that failed is logged, and the next caller tries again.
 */
export function paneSetup(o: { cfg: Config; scrub: () => Promise<string[]>; log: (line: string) => void; env?: NodeJS.ProcessEnv }): () => Promise<void> {
  const env = o.env ?? process.env;
  let clean: Promise<void> | undefined;
  return async () => {
    if (!anyTui(o.cfg)) return;
    const bins = pathWithBins(o.cfg, env);
    if (bins.added.length) { env.PATH = bins.path; o.log(`PATH: added ${bins.added.join(', ')}`); }
    clean ??= o.scrub().then(
      (gone) => { if (gone.length) o.log(`tmux: took ${gone.join(', ')} out of the tmux server's environment; panes started before keep them until they relaunch`); },
      (e: Error) => { clean = undefined; o.log(`tmux: the tmux server's environment was not checked for secrets (${e.message}); tried again before the next new tmux profile, or at the next start`); },
    );
    await clean;
  };
}
