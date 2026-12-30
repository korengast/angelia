#!/usr/bin/env node
import { effectiveTable } from '../instance/accepted.js';
import { loadConfig, ConfigError, configWarnings, configNotes } from '../instance/config/load.js';
import { runDaemon, readStatus, STATE_DIR } from '../daemon/daemon.js';
import { configPath, describeInstance, workspaceDir } from '../instance/instance.js';
import { join, resolve } from 'node:path';
import { initCommand } from '../instance/init-terminal.js';
import { selfOverrideWarning } from '../daemon/self.js';
import { cliWarnings } from '../brain/index.js';
import { tmuxWarnings, tuiHookWarnings } from '../brain/tui.js';
import { locateBin } from '../brain/locate.js';
import { agyWarnings, floorWarnings, nestingWarnings } from '../capabilities/compile.js';
import { guideText } from '../instance/guide.js';
import { profilesText, profilesJson, readSessions } from '../instance/profiles.js';
import { checkArgs, checkSpec, usageLines } from './cli-args.js';
import type { PluginRegistry } from '../plugin/registry.js';
import type { CliContext, PluginMode } from '../plugin/types.js';
import { parseSessionKey } from '../core/types.js';
import { safeGitEnv } from '../brain/argv.js';
import { readFileSync } from 'node:fs';
import { packageRoot, pathCopiesWarning, readBuild } from '../daemon/update.js';
import { nodeFixProblem } from '../daemon/node-fix.js';

const [cmd, ...rest] = process.argv.slice(2);

// Every git this process starts, and every child it starts, gets safe.bareRepository=explicit: the
// daemon's own git calls (job commits, onboarding, updates) as much as the agents' (review 3, M2).
safeGitEnv(process.env);

/** Asked for: exit 0. Reached by an unknown command: exit 2, so a typo in a script fails loudly. */
async function usage(code = 2): Promise<never> {
  const { registry } = await loadCliPlugins('cli', undefined, true);
  const pluginLines = registry?.cliCommands().map((c) => c.line) ?? [];
  console.log(['usage: angelia <command> [arguments]', ...usageLines(), ...pluginLines].join('\n'));
  process.exit(code);
}

async function loadCliPlugins(
  mode: PluginMode,
  explicitCfg?: string,
  ignoreConfigErrors = false,
): Promise<{ registry?: PluginRegistry; ctx?: CliContext }> {
  const path = resolve(configPath(explicitCfg));
  try {
    // The accepted table, never the live one: a plugin an agent enabled by editing routing.yaml (or
    // with angelia plugin enable) waits for the owner, here as in the daemon. Fails closed: no
    // accepted table that can be read, no plugins.
    const live = loadConfig(path);
    const cfg = acceptedPluginTable(live);
    if (!cfg) return {};
    const { loadPlugins } = await import('../plugin/loader.js');
    const registry = await loadPlugins(cfg, { mode, stateDir: STATE_DIR, configPath: path });
    const ctx: CliContext = {
      stateDir: STATE_DIR,
      workspaceDir: workspaceDir(STATE_DIR),
      configPath: path,
      cfg,
      log: (line) => console.error(line),
      stdout: (text) => console.log(text),
      stderr: (text) => console.error(text),
    };
    return { registry, ctx };
  } catch (e) {
    if (ignoreConfigErrors) return {};
    throw e;
  }
}

/** The table plugins load from: the accepted one (the live one only before anything was ever
 *  accepted, as the daemon's first start). Undefined when the accepted table cannot be read. */
function acceptedPluginTable(live: ReturnType<typeof loadConfig>): ReturnType<typeof loadConfig> | undefined {
  try { return effectiveTable(live, STATE_DIR).cfg; }
  catch (e) { console.error(`plugins not loaded: the accepted table cannot be read (${(e as Error).message})`); return undefined; }
}

// Before any command runs: `--help` and a flag the command does not know must never reach it.
const checked = checkArgs(cmd, rest);
if ('help' in checked) { console.log(checked.text); process.exit(0); }
if ('error' in checked) { console.error(`${checked.error}\n${checked.text}`); process.exit(2); }

try {
  switch (cmd) {
    case '--help': case '-h': case 'help':
      await usage(0);
      break;
    case '--version': case '-v': case 'version': {
      // The package's version, and the commit and tag the build stamp names (none for a copy built by hand).
      const root = packageRoot();
      const b = readBuild(root);
      const v = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }).version ?? '?';
      console.log(`angelia ${v}${b?.commit ? ` (${b.commit.slice(0, 7)}${b.tag ? `, ${b.tag}` : ''}${b.dirty ? ', modified' : ''})` : ''}`);
      break;
    }
    case 'init':
      await initCommand();
      break;
    case 'check-config': {
      const path = configPath(rest[0]);
      const cfg = loadConfig(path);
      // Name the table that was actually checked. The instance summary describes the default one,
      // which is the wrong thing to print when a path was given.
      console.log(rest[0] ? `table    ${resolve(path)}` : describeInstance());
      const { jobVolumeWarnings } = await import('../jobs/jobs-edit.js');
      const warnings = [...configWarnings(cfg, workspaceDir(STATE_DIR)), ...cliWarnings(cfg), ...tuiHookWarnings(cfg.profiles, undefined, cfg.routes), ...tmuxWarnings(cfg.profiles, undefined, undefined, cfg.routes), ...floorWarnings(cfg, STATE_DIR), ...nestingWarnings(cfg), ...agyWarnings(cfg, STATE_DIR), ...jobVolumeWarnings(cfg, STATE_DIR)];
      const overridden = selfOverrideWarning();
      if (overridden) warnings.push(overridden);
      const wt = await import('../core/worktree.js');
      const bare = wt.sandboxedProfiles(cfg).length ? wt.bareRepoWarning() : undefined;
      if (bare) warnings.push(bare);
      // The Node running this check, which is the one `angelia daemon` from this shell would run on.
      const open = nodeFixProblem(process.versions.node, process.execPath);
      if (open) warnings.push(open);
      const copies = pathCopiesWarning();
      if (copies) warnings.push(copies);
      // Read only: a table nobody accepted yet is the daemon's to record at its next start.
      try {
        const { pending } = effectiveTable(cfg, STATE_DIR);
        if (pending.length) warnings.push(`${pending.length} change(s) to the table not accepted yet: the daemon runs on the accepted table until /reload, /restart confirm or angelia accept (angelia accept --check lists them)`);
      } catch (e) { warnings.push(`the accepted table cannot be read: ${(e as Error).message}`); }
      const { registry: checkPlugins } = await loadCliPlugins('check', rest[0], true);
      if (checkPlugins) warnings.push(...(await checkPlugins.configWarnings(cfg, STATE_DIR)));
      // Plugins the live table enables but the owner has not accepted: named, never loaded.
      {
        const { enabledPluginIds } = await import('../plugin/config.js');
        const acc = acceptedPluginTable(cfg);
        const on = new Set(acc ? enabledPluginIds(acc) : []);
        const waiting = enabledPluginIds(cfg).filter((id) => !on.has(id));
        if (waiting.length) warnings.push(`plugin(s) enabled but not accepted yet, not loaded: ${waiting.join(', ')} (angelia accept or /restart confirm)`);
      }
      for (const n of configNotes(cfg)) console.log(`note: ${n}`);
      for (const w of warnings) console.log(`warning: ${w}`);
      console.log(`ok: ${Object.keys(cfg.profiles).length} profiles, ${cfg.routes.length} routes${warnings.length ? `, ${warnings.length} warning(s)` : ''}`);
      break;
    }
    case 'daemon':
      await runDaemon(configPath(rest[0]));
      break;
    case 'send': case 'turn': {
      const { localCall } = await import('../daemon/api/client.js');
      await localCall(cmd, rest);
      break;
    }
    case 'ask': {
      const { askCall } = await import('../daemon/api/client.js');
      console.log(await askCall(rest));
      break;
    }
    case 'handoff': {
      const { handoffCommand } = await import('./handoff-cli.js');
      console.log(await handoffCommand(rest));
      break;
    }
    case 'api': {
      if (rest[0] !== 'spec') throw new Error('usage: angelia api spec [--plugins] [--config <routing.yaml>]');
      const { openApiDocument } = await import('../daemon/api/openapi.js');
      if (rest.includes('--plugins')) {
        const cfgIdx = rest.indexOf('--config');
        const cfgArg = cfgIdx >= 0 ? rest[cfgIdx + 1] : undefined;
        const { registry } = await loadCliPlugins('check', cfgArg, true);
        console.log(JSON.stringify(openApiDocument(registry), null, 2));
        break;
      }
      console.log(JSON.stringify(openApiDocument(), null, 2));
      break;
    }
    case 'export': {
      const all = rest.includes('--all'), tools = rest.includes('--tools');
      const at = rest.indexOf('--session');
      const session = at >= 0 ? rest[at + 1] : undefined;
      const [chat] = rest.filter((a, i) => !a.startsWith('--') && !(at >= 0 && i === at + 1));
      if (!chat) throw new Error('usage: angelia export <platform:chat> [--all | --session <id>] [--tools] [--relay]');
      const { agyExportRows, exportChat, relayShow } = await import('../instance/export.js');
      const relay = relayShow(rest.includes('--relay'));
      const cfg = loadConfig(configPath());
      const sessions = readSessions(join(STATE_DIR, 'sessions.json'));
      const agy = await agyExportRows(cfg, sessions, chat, { all, session, stateDir: STATE_DIR, warn: (l) => console.error(l) });
      for (const row of exportChat(cfg, sessions, chat, { all, session, tools, agy, stateDir: STATE_DIR, relay })) process.stdout.write(JSON.stringify(row) + '\n');
      break;
    }
    case 'memory': {
      const { memoryCall } = await import('../daemon/api/client.js');
      await memoryCall(rest);
      break;
    }
    case 'jobs': {
      const { jobsCommand } = await import('../jobs/jobs-cli.js');
      await jobsCommand(rest);
      break;
    }
    case 'worktree': {
      const { worktreeCall } = await import('../daemon/api/client.js');
      await worktreeCall(rest);
      break;
    }
    case 'notify': {
      const { notifyCall } = await import('../daemon/api/notify-cli.js');
      await notifyCall(rest);
      break;
    }
    case 'send-media': {
      const { sendMediaCall } = await import('../daemon/api/client.js');
      await sendMediaCall(rest);
      break;
    }
    case 'call': {
      const { callApi } = await import('../daemon/api/client.js');
      await callApi(rest);
      break;
    }
    case 'pair': {
      const { pairWhatsApp } = await import('../adapters/whatsapp/pair.js');
      await pairWhatsApp(configPath(rest[0]));
      break;
    }
    case 'unpair': {
      const { unpairWhatsApp } = await import('../adapters/whatsapp/pair.js');
      await unpairWhatsApp(configPath(rest[0]));
      break;
    }
    case 'profiles': {
      const json = rest.includes('--json');
      const cfg = loadConfig(configPath(rest.find((a) => !a.startsWith('--'))));
      if (!json) { const { armedList } = await import('../instance/connect.js'); console.log(profilesText(cfg, armedList(STATE_DIR))); break; }
      console.log(JSON.stringify(profilesJson(cfg, readSessions(join(STATE_DIR, 'sessions.json'))), null, 2));
      break;
    }
    case 'profile': {
      // The same steps onboarding takes, by hand: for a chat that should get an agent before anyone writes in it.
      const [sub, chat, ...words] = rest;
      if (sub === 'connect') {
        const { connectCommand } = await import('./connect-cli.js');
        const { selfPrompt } = await import('../daemon/self.js');
        const { logLine } = await import('../daemon/daemon.js');
        const table = resolve(configPath());
        console.log(await connectCommand(rest.slice(1), { stateDir: STATE_DIR, table, self: (p) => selfPrompt({ profile: p, table, instance: STATE_DIR }), log: (l) => logLine(l, true) }));
        break;
      }
      if (sub === 'new') {
        const { profileNewCall } = await import('../daemon/api/profile-new-cli.js');
        await profileNewCall(rest.slice(1));
        break;
      }
      if (['--hours', '--cancel', '--allow', '--owners', '--mention'].some((f) => rest.includes(f))) throw new Error('--hours, --cancel, --allow, --owners and --mention are for angelia profile connect; a chat\'s profile takes its settings from the onboard: block');
      const { platform, chat: id, thread } = parseSessionKey(chat ?? '');
      if (sub !== 'add' || (platform !== 'whatsapp' && platform !== 'telegram')) {
        const { registry: cliPlugins, ctx } = await loadCliPlugins('cli', undefined, true);
        const match = cliPlugins?.matchProfileSubcommand(rest);
        if (match && ctx) {
          const check = checkSpec(`profile ${match.command.name}`, { line: match.command.line ?? `  profile ${match.command.name}`, ...match.command }, rest);
          if ('help' in check) { console.log(check.text); process.exit(0); }
          if ('error' in check) { console.error(`${check.error}\n${check.text}`); process.exit(2); }
          const code = await match.command.run(rest, ctx);
          if (typeof code === 'number' && code !== 0) process.exit(code);
          break;
        }
      }
      if (sub !== 'add' || !id || (platform !== 'whatsapp' && platform !== 'telegram')) throw new Error('usage: angelia profile add <whatsapp|telegram:chat> [name]\n       angelia profile new <name> [--purpose <text>]\n       angelia profile connect <profile> whatsapp|telegram|<platform:chat> [--hours N] (angelia profile connect --help)');
      if (thread) throw new Error('profile add takes a chat, not a topic: a topic gets its own route under the chat\'s profile, by hand (angelia guide routing)');
      const table = resolve(configPath());
      const cfg = loadConfig(table);
      if (!cfg.onboard) throw new Error('profile add takes the new profile\'s settings from the onboard: block in the routing table; add one first (angelia guide onboard)');
      if (cfg.routes.some((r) => r.platform === platform && r.chat === id)) throw new Error(`${chat} is already routed`);
      const { onboardChat } = await import('../instance/onboard.js');
      const { tmuxForNew, wantsTmux } = await import('../instance/new-tmux.js');
      const { terminalAsk, terminalTmux } = await import('../instance/init-terminal.js');
      const { selfPrompt } = await import('../daemon/self.js');
      // At a terminal a missing tmux is offered; with nobody to answer the profile runs in print mode.
      const has = () => !!locateBin('tmux'), offer = wantsTmux(cfg) && !has() ? terminalTmux() : undefined;
      const tmux = offer ? await tmuxForNew(terminalAsk(), has, [words.join(' ') || chat!], offer) : has();
      const made = onboardChat({ table, cfg, platform, chat: id, chatName: words.join(' ') || undefined, hasTmux: () => tmux, instance: STATE_DIR, self: (p) => selfPrompt({ profile: p, table, instance: STATE_DIR }) });
      console.log(`Made profile ${made.name} in ${made.folder}, routed to ${chat}.${made.git ? ` Workspace git: ${await made.git}.` : ''}\nIts starter instructions ask it to set itself up on the first message. Make it live with angelia reload; a restart does it too.${made.noTmux && !offer ? `\n${made.noTmux}` : ''}`);
      if (offer) process.exit(0); // the question left the terminal open
      break;
    }
    case 'guide':
      console.log(guideText(rest[0]));
      break;
    case 'workspace': {
      if (rest[0] === 'commit') {
        const { commitWorkspace } = await import('../instance/workspace-commit.js');
        const { workspaceGates } = await import('../instance/workspace-gates.js');
        const at = rest.findIndex((a) => a === '-m' || a === '--message');
        const paths = rest.slice(1).filter((a, i) => !a.startsWith('--') && !(at >= 0 && (i + 1 === at || i + 1 === at + 1)));
        console.log(commitWorkspace({ workspace: workspaceDir(STATE_DIR), message: at >= 0 ? rest[at + 1] ?? '' : '', paths, push: !rest.includes('--no-push'), gates: workspaceGates(configPath(), workspaceDir(STATE_DIR)) }));
        break;
      }
      if (rest[0] !== 'sync') throw new Error('usage: angelia workspace sync [--quiet] | angelia workspace commit -m <message> [path...] [--no-push]');
      const { syncWorkspace } = await import('../instance/instance.js');
      const done = syncWorkspace(workspaceDir(STATE_DIR));
      if (done || !rest.includes('--quiet')) console.log(done || 'nothing to save');
      break;
    }
    case 'status': {
      console.log(describeInstance());
      const overridden = selfOverrideWarning();
      if (overridden) console.log(`warning: ${overridden}`);
      const copies = pathCopiesWarning();
      if (copies) console.log(`warning: ${copies}`);
      // Only when an agent runs in the sandbox (pi, agy): it alone can plant a bare repo.
      const wt = await import('../core/worktree.js');
      let boxed = false;
      try { boxed = wt.sandboxedProfiles(loadConfig(configPath())).length > 0; } catch { /* no table yet: nothing sandboxed */ }
      const bare = boxed ? wt.bareRepoWarning() : undefined;
      if (bare) console.log(`warning: ${bare}`);
      console.log(readStatus());
      break;
    }
    case 'restart': {
      const { restartCommand } = await import('../daemon/restart.js');
      await restartCommand(rest);
      break;
    }
    case 'transcribe': {
      const { transcribe } = await import('../voice/transcribe.js');
      process.exit(transcribe(rest));
    }
    case 'speak': {
      const { speak } = await import('../voice/speak.js');
      process.exit(speak(rest));
    }
    case 'accept': {
      const { acceptCommand } = await import('../instance/accept-cli.js');
      await acceptCommand(rest);
      break;
    }
    case 'reload': {
      const { reloadCall } = await import('../daemon/api/reload-cli.js');
      await reloadCall(rest);
      break;
    }
    case 'compile': {
      const { compileCommand } = await import('../capabilities/cli.js');
      await compileCommand(rest);
      break;
    }
    case 'update': {
      const { updateCommand } = await import('../daemon/update.js');
      await updateCommand(rest);
      break;
    }
    case 'watchdog': {
      const { watchdogCommand } = await import('../daemon/watchdog-cli.js');
      await watchdogCommand();
      break;
    }
    case 'health': {
      const { healthCommand } = await import('../daemon/health.js');
      await healthCommand(rest);
      break;
    }
    case 'canary': {
      const { canaryCommand } = await import('../brain/canary.js');
      process.exit(await canaryCommand(rest));
    }
    case 'plugin': {
      const { pluginCommand } = await import('../plugin/cli.js');
      console.log(await pluginCommand(rest));
      break;
    }
    case 'service': {
      const { serviceCommand } = await import('../daemon/service.js');
      await serviceCommand(rest);
      break;
    }
    default: {
      const { registry: cliPlugins, ctx } = await loadCliPlugins('cli', undefined, true);
      const pluginCmd = cmd ? cliPlugins?.cliCommand(cmd) : undefined;
      if (!pluginCmd || !ctx) { await usage(2); break; }
      const check = checkSpec(cmd, pluginCmd.value, rest);
      if ('help' in check) { console.log(check.text); process.exit(0); }
      if ('error' in check) { console.error(`${check.error}\n${check.text}`); process.exit(2); }
      const code = await pluginCmd.value.run(rest, ctx);
      if (typeof code === 'number' && code !== 0) process.exit(code);
      break;
    }
  }
} catch (e) {
  console.error(e instanceof ConfigError ? `config error: ${e.message}` : (e as Error).message);
  process.exit(1);
}
