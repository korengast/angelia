import { pathWithBins } from '../brain/locate.js';
import { reapPanes, sweepPanes } from '../brain/tui-panes.js';
import type { Orchestrator } from '../core/orchestrator.js';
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

/** The panes' part of the daemon's reap: those no chat uses, then the idle ones. `env` is asked for each time:
 *  paneSetup can put tmux's folder on the PATH while the daemon runs. */
export function paneReap(o: { orch: Pick<Orchestrator, 'tuiPanes' | 'idlePanes' | 'mayEndPane' | 'paneEnded'>; cfg: Config; log: (line: string) => void; env: () => NodeJS.ProcessEnv }): () => Promise<void> {
  return async () => {
    const env = o.env(), { keep, prefixes, end } = o.orch.tuiPanes();
    const gone = await sweepPanes(keep, prefixes, env, end);
    if (gone.length) o.log(`tmux: ended ${gone.length} pane(s) no chat uses any more: ${gone.join(', ')}`);
    // Parked and active panes too, once idle for hours, on an older build, or a customer's that is still linked
    // to the Claude app: the next message resumes them.
    const ended = await reapPanes(o.orch.idlePanes(), env, { idleHours: o.cfg.defaults.pane_idle_hours, mayEnd: (p) => o.orch.mayEndPane(p) });
    for (const p of ended) { o.orch.paneEnded(p); o.log(`tmux: ended pane ${p.name} key=${p.key} (${p.why}); the next message resumes it`); }
  };
}
