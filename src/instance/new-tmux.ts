import { userInfo } from 'node:os';
import type { Config } from './config/schema.js';
import type { Ask } from './init.js';

/**
 * tmux mode (`tui: true`) for a new Claude Code profile (ADR 0008, amended 2026-12-30). Every path that
 * makes a profile writes the key; the schema's default stays false, so a table made before keeps its mode.
 */

/** What a profile onboarding makes should run in: true tmux, false print, undefined on another CLI (no
 *  key). A `tui: false` the owner wrote in onboard.profile, or in defaults for this CLI, is kept. */
export function wantsTmux(cfg: Config): boolean | undefined {
  const own = cfg.onboard?.profile ?? {}, d = cfg.defaults, main = d.backend ?? 'claude-code';
  if ((own.backend ?? main) !== 'claude-code') return undefined;
  return (own.tui ?? (main === 'claude-code' ? d.tui : undefined)) !== false;
}

/** How setup can get tmux here. `install`: runs it (Homebrew). Absent: the person runs `command`, never Angelia. */
export interface TmuxOffer { command: string; install?(): void }

/** The offer for this machine. `find` is locateBin. */
export function tmuxOffer(find: (bin: string) => string | undefined, run: (bin: string, args: string[]) => void, platform: NodeJS.Platform = process.platform, uid = userInfo().uid): TmuxOffer {
  if (platform === 'darwin') {
    const brew = find('brew');
    return brew ? { command: 'brew install tmux', install: () => run(brew, ['install', 'tmux']) } : { command: 'brew install tmux   (needs Homebrew: https://brew.sh)' };
  }
  const how = ([['apt-get', 'apt-get install -y tmux'], ['dnf', 'dnf install -y tmux'], ['yum', 'yum install -y tmux'], ['pacman', 'pacman -S --noconfirm tmux'], ['zypper', 'zypper install -y tmux'], ['apk', 'apk add tmux']] as const).find(([bin]) => find(bin))?.[1];
  return { command: how ? `${uid === 0 ? '' : 'sudo '}${how}` : 'install the package tmux with your package manager' };
}

/** Said once where a profile was made without tmux. */
export const printModeLine = (names: string[]): string =>
  `tmux is not installed, so ${names.join(', ')} ${names.length > 1 ? 'run' : 'runs'} in print mode (tui: false): it answers here, but is not in the Claude app. To change that later: install tmux, set tui: true on the profile in routing.yaml, then /reload.`;

/** Is tmux here for these new profiles? Missing: offered once. `offer` undefined: nobody can answer, so it is not asked. */
export async function tmuxForNew(ask: Pick<Ask, 'say' | 'confirm'>, has: () => boolean, names: string[], offer?: TmuxOffer): Promise<boolean> {
  if (has()) return true;
  if (offer) {
    ask.say('tmux is not installed. With it a Claude Code chat also shows in the Claude app, and goes on through a restart of Angelia.');
    if (offer.install) {
      if (await ask.confirm(`Install it now (${offer.command})?`, true)) {
        try { offer.install(); } catch (e) { ask.say(`tmux was not installed: ${(e as Error).message.split('\n')[0]}`); }
      }
    } else {
      ask.say(`Run this in another terminal:  ${offer.command}`);
      if (await ask.confirm('Is tmux installed now?', false) && !has()) ask.say('tmux is still not found.');
    }
    if (has()) return true;
  }
  ask.say(printModeLine(names));
  return false;
}
