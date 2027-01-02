import { agyLoginProblem } from '../brain/agy-login.js';
import { standIn } from '../adapters/telegram/adapter.js';
import { locateBin } from '../brain/locate.js';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Bot } from 'grammy';
import { banner } from '../cli/banner.js';
import { packageRoot } from '../daemon/update.js';
import { trustFolder } from '../brain/grok.js';
import { tmuxState } from '../brain/tui-launch.js';
import { tmuxOffer, type TmuxOffer } from './new-tmux.js';
import { runInit, type Ask, type PairedChat } from './init.js';
import { bareRepoWarning, oldGitWarning } from '../core/worktree.js';

/** Terminal implementation of the wizard's questions. */
export function terminalAsk(): Ask {
  const rl = createInterface({ input: stdin, output: stdout, terminal: stdin.isTTY });
  let muted = false;
  const raw = rl as unknown as { _writeToOutput: (s: string) => void; output: { write(s: string): void } };
  raw._writeToOutput = (s: string) => { if (!muted) raw.output.write(s); };
  return {
    say: (line) => console.log(line),
    async text(q, def) {
      const a = (await rl.question(`${q}${def ? ` [${def}]` : ''}: `)).trim();
      return a || def || this.text(q, def);
    },
    async secret(q) {
      stdout.write(`${q}: `);
      muted = true;
      try { return (await rl.question('')).trim(); } finally { muted = false; stdout.write('\n'); }
    },
    async choose(q, options, def) {
      console.log(q);
      options.forEach((o, i) => console.log(`  ${i + 1}. ${o.label}`));
      const defIdx = def ? options.findIndex((o) => o.key === def) + 1 : 1;
      for (;;) {
        const a = (await rl.question(`Choice [${defIdx}]: `)).trim();
        const n = a ? Number(a) : defIdx;
        if (n >= 1 && n <= options.length) return options[n - 1].key;
      }
    },
    async confirm(q, def = false) {
      const a = (await rl.question(`${q} [${def ? 'Y/n' : 'y/N'}]: `)).trim().toLowerCase();
      return a ? a.startsWith('y') : def;
    },
  };
}

export async function verifyToken(token: string): Promise<string> {
  const me = await new Bot(token).api.getMe();
  return me.username ?? String(me.id);
}

/** Long-poll getUpdates until a message arrives; drain older updates first so a stale one is not paired. */
export async function waitForChat(token: string): Promise<PairedChat> {
  const api = new Bot(token).api;
  let offset = 0;
  const old = await api.getUpdates({ offset: -1, timeout: 0 });
  if (old.length) offset = old[old.length - 1].update_id + 1;
  for (;;) {
    const updates = await api.getUpdates({ offset, timeout: 30, allowed_updates: ['message'] });
    for (const u of updates) {
      offset = u.update_id + 1;
      const m = u.message;
      if (!m) continue;
      // An anonymous admin or a channel post would pair a stand-in id as the owner (adapter.ts).
      if (standIn(m)) { console.log('Ignored a message sent as a channel or by an anonymous admin. Send it from your own account.'); continue; }
      await api.getUpdates({ offset, timeout: 0 }); // acknowledge so the daemon does not replay it
      const isGroup = m.chat.type === 'group' || m.chat.type === 'supergroup';
      const title = isGroup ? (m.chat.title ?? String(m.chat.id)) : [m.chat.first_name, m.chat.last_name].filter(Boolean).join(' ') || String(m.chat.id);
      return { id: String(m.chat.id), title, isGroup, sender: m.from ? String(m.from.id) : undefined };
    }
  }
}

export async function initCommand(): Promise<void> {
  process.stdout.write(banner(installedVersion(), { isTTY: process.stdout.isTTY, env: process.env }));
  const ask = terminalAsk();
  // Baileys is loaded only when WhatsApp is chosen: a Telegram-only setup never pays for it.
  const wa = () => import('../adapters/whatsapp/pair.js');
  await runInit({
    ask, stateDir: process.env.ANGELIA_STATE_DIR, verifyToken, waitForChat, hasBin,
    linkWhatsApp: async (authDir) => (await wa()).linkWhatsApp({ auth_dir: authDir, pairing: 'qr' }),
    waitForWhatsAppChat: async (authDir) => (await wa()).waitForWhatsAppChat(authDir),
    trustGrok: async (cwd) => { const bin = locateBin('grok'); return !!bin && trustFolder(bin, cwd); },
    agyLogin: async () => { const bin = locateBin('agy'); return bin ? agyLoginProblem(bin) : 'agy is not installed'; },
    cloneAngelia,
    tmux: terminalTmux(),
    tmuxState: () => tmuxState(),
    safeGit: {
      warning: () => bareRepoWarning(),
      old: () => oldGitWarning(),
      set: () => { execFileSync('git', ['config', '--global', 'safe.bareRepository', 'explicit'], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 5000 }); },
    },
    startService: process.platform === 'darwin'
      ? async (config) => (await import('../daemon/service.js')).serviceCommand(['install', config])
      : undefined,
  });
  process.exit(0);
}

/** The tmux offer of a terminal with a person at it; undefined when nobody can answer (stdin is no terminal). */
export function terminalTmux(): TmuxOffer | undefined {
  return stdin.isTTY ? tmuxOffer(locateBin, (bin, args) => { execFileSync(bin, args, { stdio: 'inherit' }); }) : undefined;
}

/** A full clone of the repository the installed package names: the profile works on the code, and
 *  the history is part of that. */
function cloneAngelia(dest: string): string {
  const repo = packageJson().repository?.url?.replace(/^git\+/, '');
  if (!repo) throw new Error('the installed package names no repository');
  execFileSync('git', ['clone', '-q', repo, dest], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 120_000 });
  return `Cloned Angelia into ${dest}.`;
}

/** Found where the daemon would find it: PATH, then the usual install folders (locateBin). The
 *  wizard used to search PATH only and call a CLI, whisper or ffmpeg missing that the daemon finds. */
const hasBin = (bin: string): boolean => !!locateBin(bin);

interface PackageJson { version?: string; repository?: { url?: string } }

/** The installed package's package.json; empty when it cannot be read. */
function packageJson(): PackageJson {
  try {
    return JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as PackageJson;
  } catch {
    return {};
  }
}

/** The installed package's version, for the banner; '?' when it cannot be read. */
const installedVersion = (): string => packageJson().version ?? '?';
