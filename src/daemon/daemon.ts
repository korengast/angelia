import { isDaemonPid, pidAlive } from './pid.js';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync, mkdirSync, unlinkSync, appendFileSync, statSync } from 'node:fs';
import { workspaceDir } from '../instance/instance.js';
import { isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { anyTui, effectiveProfile, profileBackends, type Profile, type Route } from '../instance/config/schema.js';
import { loadConfig, configWarnings } from '../instance/config/load.js';
import { effectiveTable, writeAccepted } from '../instance/accepted.js';
import { cliWarnings, pathWithBins, type BackendName } from '../brain/index.js';
import { reapPanes, scrubTmuxServer, sweepPanes, tmuxWarnings, tuiHookWarnings } from '../brain/tui.js';
import { STRIP_ENV } from '../brain/argv.js';
import { clearMcpListFiles } from '../brain/connectors-check.js';
import { trustFolder } from '../brain/grok.js';
import { locateBin, profileBin } from '../brain/locate.js';
import { profileEnv, readEnvFile, SESSION_ENV, tableSecrets } from '../core/env.js';
import { Orchestrator, type Sender } from '../core/orchestrator.js';
import { prepareSendStaging } from '../core/deliver/media.js';
import { adoptOldNotes } from '../core/session/notes.js';
import { TelegramAdapter } from '../adapters/telegram/adapter.js';
import { WhatsAppAdapter } from '../adapters/whatsapp/adapter.js';
import { osTimers } from '../jobs/timers.js';
import { matchRoute } from '../core/router/match.js';
import { gate as routeGate } from '../core/router/gate.js';
import { API_SOCKET, ApiServer, claimSocket, groupId, loadOrMintToken, sessionToken } from './api/server.js';
import { selfPrompt, selfOverrideWarning, upsertSelfBlock, FILE_BACKENDS } from './self.js';
import { blockText, compileHeld, floorWarnings, nestingWarnings, originSandboxRefusal, readRecord, seedGuards } from '../capabilities/compile.js';
import { makeLaunchGuard, refreshAtStart } from './launch-guard.js';
import { launchChatRestart, takeRestartNote } from './restart.js';
import { CUT_LINE, takeCutTurns } from '../core/cut-turns.js';
import { DEFERRED_GO_LINE, DeferredRestart } from './deferred-restart.js';
import { SCAN_MS } from '../core/screen-asks.js';
import { newProfileWiring, onboardChat } from '../instance/onboard.js';
import { connectWiring } from '../instance/connect.js';
import { applyReload, planReload, type Applied } from '../instance/live-table.js';
import { apiDeps } from './api/deps.js';
import { switchBackend as switchProfileBackend } from '../instance/switch-backend.js';
import { makeCustomer as makeCustomerProfile } from '../instance/set-role.js';
import { addApproveRule as addProfileApproveRule } from '../instance/approve-rule.js';
import { setPluginConfig as setProfilePluginConfig } from '../instance/plugin-config.js';
import { nodeAdvice, nodeFixProblem } from './node-fix.js';
import { backend, readService } from './service.js';
import { inServiceCgroup } from './systemd.js';
import { cgroupOf, daemonOwner, mayAddWatchdog, yieldsToSystemUnit, type CgroupOf, type Owner } from './owner.js';
import { clearRestart, clearRunning, installWatchdog, markRunning, offerRestartExit, restartUnderWay, stopExitCode, watchdogLoaded } from './watchdog.js';
import { redactLog } from './redact.js';
import { PlatformWatch } from './platform-watch.js';
import { KEPT_DIR } from '../core/session/kept-file.js';
import type { Inbound } from '../core/types.js';
import { loadPlugins } from '../plugin/loader.js';
import { pinPlugins } from '../plugin/pins.js';
import { loadLocales } from '../core/locale.js';
import { pluginRuntimeOf } from './plugin-runtime.js';

export const STATE_DIR = process.env.ANGELIA_STATE_DIR ?? join(homedir(), '.angelia');

/** `~/.angelia/env`: the bot token and the secrets capabilities name. See core/env.ts. */
export function envFile(stateDir = STATE_DIR): Record<string, string> {
  return readEnvFile(join(stateDir, 'env'));
}

/** Past this size the log moves to daemon.log.1, replacing the one before: two files at most. */
const LOG_MAX = 10 << 20;
/** How often each platform's connection is looked at (platform-watch.ts). */
const PLATFORM_WATCH_MS = 15_000;
let logSize = -1;

/** `quiet`: the file only (a terminal command such as `angelia profile connect` prints its own words). */
export function logLine(line: string, quiet = false): void {
  const stamp = new Date().toISOString();
  // Masked before either copy: a library's error line can quote the request it made, token and all.
  line = redactLog(line);
  const file = join(STATE_DIR, 'daemon.log'), text = `${stamp} ${line}\n`;
  try {
    if (logSize < 0) logSize = existsSync(file) ? statSync(file).size : 0;
    if (logSize + text.length > LOG_MAX) { renameSync(file, `${file}.1`); logSize = 0; }
    appendFileSync(file, text, { mode: 0o600 });
    logSize += Buffer.byteLength(text);
  } catch {}
  if (process.stdout.isTTY && !quiet) console.log(`${stamp} ${line}`);
}

/** Backoff for a platform that failed to start: 30 s, then doubling, at most 5 minutes. */
const START_RETRY_MS = [30_000, 60_000, 120_000, 300_000];
let stopping = false;

/**
 * Start one platform. A failure (Wi-Fi not up yet at login, the platform down for a moment) used to
 * end the whole daemon, and the other platform with it; now it is logged and tried again in the
 * background, while everything else runs.
 */
async function startPlatform(name: string, start: () => Promise<void>, n = 0): Promise<void> {
  try { await start(); }
  catch (e) {
    const wait = START_RETRY_MS[Math.min(n, START_RETRY_MS.length - 1)];
    logLine(`${name}: start failed (${(e as Error).message}); trying again in ${Math.round(wait / 1000)} s`);
    setTimeout(() => { if (!stopping) void startPlatform(name, start, n + 1); }, wait).unref();
  }
}

export async function runDaemon(configPath: string, o: { owner?: () => Owner; cgroupOf?: CgroupOf } = {}): Promise<void> {
  // A missing or broken en.yaml stops the daemon here, not at the first chat line. With a bad he.yaml it runs, in English, and the log says so.
  const heFault = loadLocales();
  // A user unit left enabled beside the system unit: before the pid file, which is the system unit's daemon's to
  // write. Exit 0, so the user unit's Restart=on-failure does not try again every ten seconds.
  if (inServiceCgroup(() => (o.cgroupOf ?? cgroupOf)(process.pid)) && yieldsToSystemUnit((o.owner ?? daemonOwner)(), process.pid, o.cgroupOf)) {
    console.log('a systemd system unit owns this daemon, so the one of the user unit does not start. Turn the user unit off: systemctl --user disable --now angelia.service');
    process.exit(0);
  }
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  // A folder that existed before keeps whatever mode it had; the secrets inside are only as private as it is.
  const mode = statSync(STATE_DIR).mode & 0o777;
  if (mode & 0o077) { chmodSync(STATE_DIR, 0o700); logLine(`${STATE_DIR} was mode ${mode.toString(8)}; set to 700`); }
  if (heFault) logLine(heFault);
  const pidFile = join(STATE_DIR, 'daemon.pid');
  if (existsSync(pidFile)) {
    const old = Number(readFileSync(pidFile, 'utf8'));
    if (isDaemonPid(old)) throw new Error(`another angelia daemon is running (pid ${old})`);
    if (old) logLine(`daemon.pid named pid ${old}, which is not a running angelia daemon (left by a crash?); replaced`);
  }
  writeFileSync(pidFile, String(process.pid));
  markRunning(STATE_DIR);
  adoptOldNotes(STATE_DIR, logLine);
  // A warning, not a refusal: refusing would take every chat down, and the fix is the owner's to install.
  const started = nodeStart(), open = nodeFixProblem(process.versions.node, process.execPath);
  if (open) logLine(`WARNING: ${open}. This process decodes what Telegram and WhatsApp send: ${nodeAdvice(started, started !== undefined)}.`);

  // Held in memory, never copied into process.env: everything this process starts inherits that.
  const secrets = envFile();
  // The daemon runs on the table the owner accepted (instance/accepted.ts): changes an agent could have
  // made wait for /restart confirm. The first start with this version takes the table as it stands.
  const live = loadConfig(configPath);
  let cfg = live;
  try {
    const eff = effectiveTable(live, STATE_DIR);
    cfg = eff.cfg;
    if (eff.pending.length) logLine(`table: ${eff.pending.length} change(s) not accepted, running on the accepted table (/restart lists them): ${eff.pending.join('; ')}`);
    else {
      writeAccepted(live, STATE_DIR);
      // The very first start takes the plugin code as installed, as it takes the table (plugin/pins.ts).
      if (eff.first) pinPlugins(live, STATE_DIR);
    }
  } catch (e) {
    // Fails closed, as jobs do: running on the table as it stands would take every change nobody saw.
    throw new Error(`the accepted routing table cannot be read (${(e as Error).message}), so the daemon does not start. See the changes with angelia accept --check; take the table with angelia accept, then start again.`);
  }
  // Before the warnings: what an update added to the floor is then in place, not reported as missing.
  refreshAtStart(cfg, STATE_DIR, logLine);
  for (const w of configWarnings(cfg, workspaceDir(STATE_DIR))) logLine(`config warning: ${w}`);
  for (const w of [...tuiHookWarnings(cfg.profiles, undefined, cfg.routes), ...tmuxWarnings(cfg.profiles, undefined, undefined, cfg.routes), ...floorWarnings(cfg, STATE_DIR), ...nestingWarnings(cfg)]) logLine(`config warning: ${w}`);
  const missing = cliWarnings(cfg);
  for (const w of missing) logLine(`CLI MISSING: ${w}`);
  // Agents and a later /restart inherit this environment, so a CLI found outside PATH goes onto it.
  const fixed = pathWithBins(cfg);
  if (fixed.added.length) { process.env.PATH = fixed.path; logLine(`PATH: added ${fixed.added.join(', ')} (the shell that started the daemon did not have it)`); }
  const senders: Record<string, Sender> = {};
  const adapters: { stop(): Promise<void> }[] = [];

  const table = resolve(configPath);
  const socket = join(STATE_DIR, API_SOCKET);
  // The owner's API token; each agent gets one derived from it that works only for its own chat.
  const apiToken = loadOrMintToken(join(STATE_DIR, 'api.token'), (mode) => logLine(`api.token was mode ${mode.toString(8)}; set back to 600`));
  // One process carries every chat on every platform. A transient error in one of them - a socket
  // that closed mid-write, a promise nobody awaited, a plugin timer - must not be the end of all of
  // them. Node's default for both of these is to print and exit. Installed before any plugin loads.
  process.on('unhandledRejection', (reason) => logLine(`unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`));
  process.on('uncaughtException', (err) => logLine(`uncaught exception: ${err.message}`));
  let notifyOwnerRef: (text: string) => Promise<boolean> = async () => false;
  let emitEventRef: (key: string, event: Record<string, unknown>) => void = () => {};
  const plugins = await loadPlugins(cfg, {
    mode: 'daemon',
    stateDir: STATE_DIR,
    configPath: table,
    log: logLine,
    apiSocket: socket,
    apiToken,
    notifyOwner: (text) => notifyOwnerRef(text),
    emitEvent: (key, event) => emitEventRef(key, event),
    alertStateFile: join(STATE_DIR, 'compiled', 'plugin-alerts.json'),
  });
  for (const w of await plugins.configWarnings(cfg, STATE_DIR)) logLine(`config warning: ${w}`);
  const self = (profile: string) => selfPrompt({ profile, table, instance: STATE_DIR });
  const overridden = selfOverrideWarning(STATE_DIR);
  if (overridden) logLine(`config warning: ${overridden}`);
  // grok takes no system prompt at launch, so their copy lives between markers in the file they read.
  for (const [name, p] of Object.entries(cfg.profiles)) {
    const files = [...new Set(profileBackends(cfg, name).map((b) => FILE_BACKENDS[b]).filter((f): f is string => !!f))];
    for (const file of files) {
      try {
        // A compiled profile's capability lines share the block; rewriting it with the self text alone would drop them.
        const r = upsertSelfBlock(join(p.cwd, file), blockText(self(name), readRecord(p.cwd)?.blockLines ?? []));
        if (r === 'broken') logLine(`self prompt: ${name}: ${file} has one angelia:self marker without the other; left alone`);
        else if (r === 'link') logLine(`self prompt: ${name}: ${file} is a link or not a plain file; left alone`);
        else if (r !== 'unchanged') logLine(`self prompt: ${name}: ${file} ${r}`);
      } catch (e) {
        logLine(`self prompt: ${name}: ${(e as Error).message}`);
      }
    }
  }
  // Before a session starts: what would make it start with less than its last compile gave it. Fails
  // closed: a profile never compiled, or whose check cannot run, is not started (compile.ts, launchCheck).
  const seeded = seedGuards(cfg, STATE_DIR);
  if (seeded.length) logLine(`launch guard: took the compiled deny rules of ${seeded.join(', ')} from their own records (first start with the state-side guard)`);
  const launchGuard = makeLaunchGuard(cfg, STATE_DIR, logLine);
  // A connectors check's settings files that a daemon killed mid-check left (connectors-check.ts).
  try { clearMcpListFiles(STATE_DIR); } catch (e) { logLine(`connectors check: old settings files not removed: ${(e as Error).message}`); }

  const restart = {
    // Checked by the code the new daemon will run: after `angelia update` this process is the old
    // version, and a key the update added (answer_from) would refuse every /restart. The installed
    // CLI is the same file this process was started from, now holding the new code.
    check: () => {
      const r = spawnSync(process.execPath, [process.argv[1], 'check-config', configPath], { encoding: 'utf8', timeout: 30_000 });
      if (r.status === 0) return undefined;
      return (r.stderr || r.stdout || `check-config failed (${r.error?.message ?? `exit ${r.status}`})`).trim().split('\n').filter((l) => !l.startsWith('warning:')).slice(-4).join('\n');
    },
    // Also the installed code, for the same reason, and on the table the new daemon will load.
    wider: () => {
      const r = spawnSync(process.execPath, [process.argv[1], 'accept', '--check', '--config', configPath], { encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error((r.stderr || r.stdout || `accept --check failed (${r.error?.message ?? `exit ${r.status}`})`).trim().split('\n').slice(-4).join('\n'));
      // The installed code's own fingerprint: it is the one that checks it on /restart confirm.
      const lines = r.stdout.split('\n').filter((l) => l.startsWith('change: ')).map((l) => l.slice(8));
      return { lines, fingerprint: /\(fingerprint (\w+)\)/.exec(r.stdout)?.[1] ?? '' };
    },
    accept: (fingerprint: string) => {
      const r = spawnSync(process.execPath, [process.argv[1], 'accept', '--expect', fingerprint, '--config', configPath], { encoding: 'utf8', timeout: 30_000 });
      return r.status === 0 ? undefined : (r.stderr || r.stdout || `accept failed (${r.error?.message ?? `exit ${r.status}`})`).trim().split('\n').slice(-4).join('\n');
    },
    launch: (key: string) => launchChatRestart(key, table, (why) => {
      logLine(`restart failed key=${key}: ${why}`);
      void orch.notify(key, `The restart failed. Angelia is still running as before (pid ${process.pid}).\n${why}`)
        .catch((e) => logLine(`restart failure note: ${(e as Error).message}`));
    }),
  };
  // A grok profile made or switched from a chat: grok reads its CLAUDE.md only in a trusted folder,
  // and nobody is at a screen to answer grok's trust question. Says why when the trust did not hold.
  const grokTrust = async (profile: string, target?: Profile): Promise<string | undefined> => {
    const p = target ?? cfg.profiles[profile];
    if (p?.backend !== 'grok') return undefined;
    const bin = locateBin(profileBin(p));
    if (bin && await trustFolder(bin, p.cwd)) return undefined;
    return `grok did not confirm it trusts ${p.cwd}, and reads its CLAUDE.md only once it does: run grok --trust there once.`;
  };
  // A tmux server outlives the daemon and keeps the environment it was started with. One started by an
  // older build still carries the bot token and hands it to every new pane: take the secrets out.
  // Once: at the start, or before the first pane when a tmux profile comes in live.
  let scrubbed = false;
  const scrubPanes = async () => {
    if (scrubbed || !anyTui(cfg)) return;
    scrubbed = true;
    const hidden = tableSecrets(cfg);
    const removed = await scrubTmuxServer([...hidden, ...Object.keys(secrets), ...STRIP_ENV, ...SESSION_ENV], profileEnv(process.env, secrets, hidden).env);
    if (removed.length) logLine(`tmux: took ${removed.join(', ')} out of the tmux server's environment; panes started before keep them until they relaunch`);
  };
  const onboard = async (i: Inbound, chatName?: string) => {
    const made = onboardChat({ table, cfg, platform: i.platform, chat: i.chat, chatName, instance: STATE_DIR, self });
    const note = await grokTrust(made.name);
    if (note) logLine(`onboard profile=${made.name} ${note}`);
    await scrubPanes();
    return made;
  };
  // `angelia profile new`: a new profile with its WhatsApp group, after an owner's yes (core/new-profile.ts).
  const newProfile = newProfileWiring({ table, cfg, instance: STATE_DIR, self, after: async (profile) => { const note = await grokTrust(profile); if (note) logLine(`onboard profile=${profile} ${note}`); await scrubPanes(); } });
  // A profile armed with `angelia profile connect` takes an owner's first message in a new chat (connect.ts).
  const connect = connectWiring({ table, cfg, instance: STATE_DIR, self, log: logLine });
  const switchBackend = async (profile: string, backend: BackendName, route?: Pick<Route, 'platform' | 'chat' | 'thread'>) => {
    const done = switchProfileBackend({ table, cfg, profile, backend, ...(route ? { route } : {}), instance: STATE_DIR, self });
    const matched = route ? cfg.routes.find((r) => r.profile === profile && r.platform === route.platform && r.chat === route.chat && (r.thread ?? undefined) === (route.thread ?? undefined)) : undefined;
    const note = await grokTrust(profile, matched ? effectiveProfile(cfg.profiles[profile], matched) : undefined);
    await scrubPanes();
    return note ? { ...done, notes: [...done.notes, note] } : done;
  };
  // /always: one approve rule the owner said yes to, written to the table and accepted (approve-rule.ts).
  const addApproveRule = (profile: string, rule: string) => addProfileApproveRule({ table, cfg, profile, rule, instance: STATE_DIR });
  // /role customer: the owner opens a profile's chat to the people in it (set-role.ts).
  const makeCustomer = (profile: string, route: Pick<Route, 'platform' | 'chat' | 'thread'>, check?: boolean) => makeCustomerProfile({ table, cfg, profile, route, instance: STATE_DIR, self, check });
  // /reload and `angelia reload`: the changed table with no restart (live-table.ts). `after`: what the start
  // does once for the whole table, for what is new in this one.
  const reloadOpts = { table, cfg, instance: STATE_DIR, self };
  const afterReload = async (a: Applied): Promise<string[]> => {
    const lines: string[] = [];
    const bins = pathWithBins(cfg);
    if (bins.added.length) { process.env.PATH = bins.path; lines.push(`PATH: added ${bins.added.join(', ')}`); }
    lines.push(...cliWarnings(cfg).filter((w) => !missing.includes(w)).map((w) => `CLI MISSING: ${w}`));
    for (const name of a.compiled) { const note = await grokTrust(name); if (note) lines.push(note); }
    await scrubPanes();
    const tg = (rs: Route[]) => rs.filter((r) => r.platform === 'telegram').map((r) => r.chat);
    const was = tg(a.was.routes), now = tg(cfg.routes);
    await telegram?.menusChanged(now.filter((c) => !was.includes(c)), was.filter((c) => !now.includes(c)));
    return lines;
  };
  const reload = { plan: () => planReload(reloadOpts), apply: (fingerprint: string, busy?: (p: string) => boolean) => applyReload({ ...reloadOpts, busy }, fingerprint), after: afterReload,
    compileHeld: (p: string, idle: () => boolean) => { const r = compileHeld(cfg, p, { stateDir: STATE_DIR, self }, idle); if (r === true) void grokTrust(p).then((n) => { if (n) logLine(`table live: ${n}`); }, (e: Error) => logLine(`table live: ${e.message}`)); return r; } };
  const setPluginConfig = (o: { pluginId: string; scope: 'route' | 'profile' | 'instance'; profile: string; route?: Pick<Route, 'platform' | 'chat' | 'thread'>; value: boolean | Record<string, unknown> | null }) => {
    const scope = o.scope === 'instance'
      ? { kind: 'instance' as const }
      : o.scope === 'profile'
        ? { kind: 'profile' as const, profile: o.profile }
        : { kind: 'route' as const, profile: o.profile, route: o.route! };
    return setProfilePluginConfig({ table, cfg, pluginId: o.pluginId, scope, value: o.value, instance: STATE_DIR });
  };
  // A send's waiting files: the folder exists before any agent starts, and leftovers go.
  try { prepareSendStaging(STATE_DIR); } catch (e) { logLine(`send staging: ${(e as Error).message}`); }
  const orch = new Orchestrator(cfg, senders, { stateDir: STATE_DIR, log: logLine, selfPrompt: self, restart, reload, onboard, newProfile, connect, switchBackend, addApproveRule, makeCustomer, setPluginConfig, transcripts: true, secrets, sessionToken: (key, epoch) => sessionToken(apiToken, key, epoch), launchGuard, originGuard: (c, name) => originSandboxRefusal(c, name, STATE_DIR), plugins });
  emitEventRef = (key, event) => orch.emitCustomEvent(key, event);
  // Questions this daemon's last run was answering: their work files and grok forks go.
  try { orch.recoverAsks(); } catch (e) { logLine(`ask: recovery failed: ${(e as Error).message}`); }
  await scrubPanes();
  // Where an adapter may put a file from a chat: the profile folder, and only for a message that would
  // pass routing and gating. Nothing is downloaded for anyone else.
  const inboxFor = (i: Omit<Inbound, 'media'>) => { const r = matchRoute(cfg, i); return r && routeGate(i, r).ok ? cfg.profiles[r.profile].cwd : undefined; };
  const unrouted = (i: Omit<Inbound, 'media'>) => matchRoute(cfg, i) === undefined;
  const onInbound = (i: Inbound) => orch.handle(i).catch((e) => logLine(`handle error: ${(e as Error).message}`));
  // What `angelia status` shows, and the API's `/status`. The platform states are set further down.
  // Telegram's state is the adapter's own: a copy here would go on saying polling after polling died.
  let telegram: TelegramAdapter | undefined;
  const tgState = () => telegram?.state ?? 'off';
  let waState = 'off';
  const statusNow = () => {
    const pluginList = plugins.statusList();
    return {
      pid: process.pid, at: new Date().toISOString(), config: resolve(configPath),
      node: process.versions.node, nodePath: process.execPath, nodeStart: started,
      tg: tgState(), wa: waState, sessions: orch.status(),
      ...(pluginList.length ? { plugins: pluginList } : {}),
    };
  };
  // `angelia restart` from a chat's own agent waits for that turn to end (deferred-restart.ts); asked
  // over the API with the agent's own token.
  const deferred: DeferredRestart = new DeferredRestart({
    running: () => orch.runningKeys(), queued: (key) => orch.queuedFor(key), log: logLine,
    launch: (key) => void orch.notify(key, DEFERRED_GO_LINE, undefined, { ownLine: true }).catch((e) => logLine(`restart line: ${(e as Error).message}`)).finally(() => launchChatRestart(key, table, (why) => {
      deferred.failed();
      logLine(`restart failed key=${key}: ${why}`);
      void orch.notify(key, `The restart failed. Angelia is still running as before (pid ${process.pid}).\n${why}`).catch((e) => logLine(`restart failure note: ${(e as Error).message}`));
    })),
  });
  // Said once the chat's platform can deliver: WhatsApp may still be opening here.
  let waAdapter: WhatsAppAdapter | undefined;
  let platformsUp!: () => void;
  const platformsStarted = new Promise<void>((r) => { platformsUp = r; });
  const whenUp = (key: string, say: () => void) => void platformsStarted.then(() => {
    if (key.startsWith('whatsapp:') && waAdapter && !waAdapter.connected) waAdapter.once('open', say);
    else say();
  });
  // Turns the last shutdown left running in a tmux pane: taken back before any message or API call can
  // reach their chats, so what comes next queues behind them. The hook's heartbeat starts at once; the
  // chat's events once its platform can deliver. A pane that is gone is a cut turn (below).
  // A stop while the turns are taken back (the full shutdown below is not in place yet): what was taken
  // and not run is written back for the next daemon (cutTurns), then the process ends.
  // Chats owed the cut line: the last shutdown's list (taken now: the file is gone) and the turns not
  // adopted here. A stop before each is told writes them into the cut list again, beside its own, so a
  // stop while starting never loses one or overwrites the list nobody read yet.
  const cutBefore = takeCutTurns(STATE_DIR);
  const lost: string[] = [];
  const toldCut = new Set<string>();
  const owedCut = () => [...cutBefore, ...lost].filter((k) => !toldCut.has(k));
  // A stop no turn can cause (the WhatsApp self-exit, a restart or update the owner ran) does not count
  // toward a turn's recovery cap (Orchestrator.cutTurns).
  const counted = (sig: string) => sig !== 'whatsapp dead' && !restartUnderWay(STATE_DIR);
  const earlyStop = (sig: string) => { logLine(`shutdown on ${sig} while starting`); orch.flushHeld(); try { orch.cutTurns(owedCut(), counted(sig)); } catch (e) { logLine(`shutdown: ${(e as Error).message}`); } clearRunning(STATE_DIR); process.exit(stopExitCode(STATE_DIR)); };
  const earlyTerm = () => earlyStop('SIGTERM'), earlyInt = () => earlyStop('SIGINT');
  process.on('SIGTERM', earlyTerm);
  process.on('SIGINT', earlyInt);
  offerRestartExit(STATE_DIR);
  await orch.restoreTurns(whenUp, lost).catch((e) => { logLine(`turn restore failed: ${(e as Error).message}`); });
  // An agent's own jobs (angelia jobs add|edit|rm): the daemon writes the file and the timer, never the
  // agent's process (jobs/jobs-edit.ts).
  const jobWiring = { timers: osTimers(STATE_DIR), table, log: logLine };
  const api = new ApiServer({ ...apiDeps(orch, cfg, statusNow, STATE_DIR, jobWiring), restartAfterTurn: (key) => deferred.request(key) }, apiToken, plugins);
  await claimSocket(socket);
  await api.listen(socket);
  // The turn-origin socket for a helper that runs as another user (docs/security.md, "Turn origin").
  // Its failure is logged, never fatal: the main socket and the chats go on.
  if (cfg.turn_origin?.socket) {
    const o = cfg.turn_origin.socket;
    await Promise.resolve().then(() => api.listenOrigin(o.path, groupId(o.group))).then(() => logLine(`turn-origin socket listening ${o.path} group=${o.group}`), (e) => logLine(`turn-origin socket not started: ${(e as Error).message}`));
  }
  adapters.push({ stop: () => api.close() });

  // Messages held while their chat had no route (defaults.hold_unmatched_minutes): those whose chat has
  // one now. Queued before the platforms start, so no live message of the chat runs ahead of older held
  // ones; run once the platforms and plugins are up (heldReady), as restoreTurns waits for whenUp.
  let heldUp!: () => void;
  const heldReady = new Promise<void>((r) => { heldUp = r; });
  try { orch.replayHeld(heldReady); } catch (e) { logLine(`held replay failed: ${(e as Error).message}`); }
  if (cfg.telegram) {
    const token = process.env[cfg.telegram.token_env] ?? secrets[cfg.telegram.token_env];
    if (!token) throw new Error(`telegram: ${cfg.telegram.token_env} is not set`);
    const tg = new TelegramAdapter({ token, log: logLine, inboxFor, unrouted, onInbound, fileComing: (i) => orch.fileComing(i), onJoined: (chat, by, at) => orch.joined('telegram', chat, by, at), onMembersChanged: (chat) => orch.membersChanged('telegram', chat), onPress: (i, id, allow) => orch.pressed(i, id, allow), menuChats: cfg.routes.filter((r) => r.platform === 'telegram').map((r) => r.chat) });
    senders.telegram = tg;
    telegram = tg;
    adapters.push(tg);
    await startPlatform('telegram', () => tg.start());
  }
  if (cfg.whatsapp) {
    const wa = new WhatsAppAdapter({ authDir: cfg.whatsapp.auth_dir, pairing: cfg.whatsapp.pairing, phone: cfg.whatsapp.phone, log: logLine, inboxFor, unrouted, onInbound, fileComing: (i) => orch.fileComing(i), onJoined: (chat, by, at) => orch.joined('whatsapp', chat, by, at), onMembersChanged: (chat) => orch.membersChanged('whatsapp', chat), onStatus: (_chat, id, st) => orch.deliveryStatus(id, st) });
    senders.whatsapp = wa;
    waAdapter = wa;
    wa.on('open', () => { waState = 'connected'; });
    // Cleared on a close, so `angelia status` does not say connected through a reconnect, or while the
    // watchdog (adapter.ts, check()) is giving up; 'logged-out' and 'dead' come after their close.
    wa.on('close', () => { waState = 'reconnecting'; });
    wa.on('dead', () => { waState = 'not connected: restart the daemon'; });
    wa.on('logged-out', () => { waState = 'logged out: run angelia pair'; });
    adapters.push(wa);
    await startPlatform('whatsapp', () => wa.start());
    waState = wa.connected ? 'connected' : 'connecting (pairing code on the terminal if not paired yet)';
  }
  platformsUp();

  notifyOwnerRef = (text: string): Promise<boolean> => {
    const chat = orch.ownerChat('telegram') ?? orch.ownerChat('whatsapp');
    if (!chat) return Promise.resolve(false);
    return new Promise<boolean>((resolveOwner) => {
      whenUp(chat, () => {
        void orch.notify(chat, text, undefined, { source: 'angelia' })
          .then(() => resolveOwner(true))
          .catch((e) => { logLine(`owner notice failed: ${(e as Error).message}`); resolveOwner(false); });
      });
    });
  };
  plugins.setOwnerAlert((id, error) => { void notifyOwnerRef(`Plugin ${id} was disabled after an error: ${error}`); });
  const pluginRuntime = pluginRuntimeOf(orch, {
    cfg,
    stateDir: STATE_DIR,
    workspaceDir: workspaceDir(STATE_DIR),
    configPath: table,
    apiSocket: socket,
    apiToken,
    log: logLine,
    notifyOwner: notifyOwnerRef,
    emitEvent: emitEventRef,
  });
  await plugins.startAll(pluginRuntime);
  adapters.push({ stop: () => plugins.stopAll() });
  heldUp();

  // Written aside and renamed into place: a reader (angelia status, a restart looking for the table
  // it should use) must never catch half a file. A failure is logged once, not every ten seconds.
  let statusError = '';
  const writeStatus = () => {
    const path = join(STATE_DIR, 'status.json');
    try {
      writeFileSync(`${path}.tmp`, JSON.stringify(statusNow(), null, 2));
      renameSync(`${path}.tmp`, path);
      statusError = '';
    } catch (e) {
      if ((e as Error).message !== statusError) logLine(`status write failed: ${(statusError = (e as Error).message)}`);
    }
  };
  writeStatus();
  const statusTimer = setInterval(writeStatus, 10_000);
  const tmuxEnv = profileEnv(process.env, secrets, tableSecrets(cfg)).env;
  const reap = async () => {
    // Not awaited: a platform that is down holds a send for minutes, and the reap goes on.
    void orch.sendHeld();
    orch.expireHeld();
    await orch.reapIdle();
    const { keep, prefixes, end } = orch.tuiPanes();
    const gone = await sweepPanes(keep, prefixes, tmuxEnv, end);
    if (gone.length) logLine(`tmux: ended ${gone.length} pane(s) no chat uses any more: ${gone.join(', ')}`);
    // Parked and active panes too, once idle for hours or on an older build: the next message resumes them.
    const ended = await reapPanes(orch.idlePanes(), tmuxEnv, { idleHours: cfg.defaults.pane_idle_hours, mayEnd: (p) => orch.mayEndPane(p) });
    for (const p of ended) { orch.paneEnded(p); logLine(`tmux: ended pane ${p.name} key=${p.key} (${p.why}); the next message resumes it`); }
  };
  // Turns a handoff sent to the background before this restart: read them again, or drop their mark.
  // Before the first sweep below, so their panes count as ours.
  await orch.restoreBackground().catch((e) => logLine(`background restore failed: ${(e as Error).message}`));
  void orch.compileAllHeld(); // the old sessions are read: a profile held at the stop, once nothing of it runs (ADR 0028)
  // /resends the owner set before this restart: set again, or the chat told it was too late.
  await orch.restoreResends().catch((e) => logLine(`resend restore failed: ${(e as Error).message}`));
  const reapTimer = setInterval(() => void reap().catch((e) => logLine(`idle reap failed: ${(e as Error).message}`)), 60_000);
  // A /restart asked for this: tell that chat we are back.
  const note = takeRestartNote(STATE_DIR);
  if (note) whenUp(note.key, () => void orch.notify(note.key, `Angelia is back up (pid ${process.pid}).`, undefined, { ownLine: true }).catch((e) => logLine(`restart note: ${(e as Error).message}`)));
  // Chats whose turn the last shutdown cut (core/cut-turns.ts): one line each, so nobody waits on an answer that is not coming.
  for (const key of new Set([...cutBefore, ...lost])) {
    if (key === note?.key) { toldCut.add(key); continue; } // that chat asked for the restart and is told it is done
    whenUp(key, () => { toldCut.add(key); void orch.notify(key, CUT_LINE, undefined, { ownLine: true }).catch((e) => logLine(`cut turn note: ${(e as Error).message}`)); });
  }
  const deferTimer = setInterval(() => deferred.tick(), 2000);
  // Each platform's connection: kept answers go out when it is back (also after this start), and the
  // owner hears over another platform when one stays down (platform-watch.ts).
  const watch = new PlatformWatch({
    connected: () => ({ ...(telegram ? { telegram: telegram.state === 'polling' } : {}), ...(waAdapter ? { whatsapp: waAdapter.connected } : {}) }),
    flush: (p, up, fresh) => orch.flushOwedOn(p, { up, fresh }), owed: (p) => orch.owedCount(p), due: (p) => orch.owedDue(p), sentCount: (p) => orch.lateSentCount(p),
    ownerChat: (p) => orch.ownerChat(p), tell: (key, text) => orch.notify(key, text),
    alertAfterMs: cfg.defaults.platform_down_alert_minutes * 60_000, statePath: join(STATE_DIR, KEPT_DIR, 'platforms.json'), log: logLine,
  });
  const watchTick = () => void watch.tick().catch((e) => logLine(`platform watch failed: ${(e as Error).message}`));
  watchTick();
  const watchTimer = setInterval(watchTick, PLATFORM_WATCH_MS);
  waAdapter?.on('open', watchTick);
  // A permission dialog in a chat's pane that no relayed request accounts for: the chat hears of it within a minute (core/screen-asks.ts).
  const dialogTimer = setInterval(() => void orch.scanDialogs().catch((e) => logLine(`dialog scan failed: ${(e as Error).message}`)), SCAN_MS);
  orch.onEvent((e) => { if (e.type === 'turn-end') deferred.tick(e.key); });
  logLine(`daemon up pid=${process.pid} profiles=${Object.keys(cfg.profiles).length} routes=${cfg.routes.length} tg=${tgState()} wa=${waState} api=${API_SOCKET}${missing.length ? ` cli_missing=${missing.length}` : ''}`);

  const shutdown = async (sig: string, code = 0) => {
    // Once: a restart under launchd sends SIGTERM twice (the service stop and the restart itself), and
    // the second would run the whole shutdown again beside the first.
    if (stopping) return;
    stopping = true;
    logLine(`shutdown on ${sig}`);
    // A stop that hangs (a tmux that does not answer, a socket that never ends) must still end in an
    // exit, or nothing restarts us; 20 s is more than a stop ever took.
    setTimeout(() => process.exit(code), 20_000).unref();
    // Held messages are on disk before anything that can hang (the forced exit above skips the rest).
    orch.flushHeld();
    clearInterval(statusTimer); clearInterval(watchTimer); clearInterval(reapTimer); clearInterval(deferTimer); clearInterval(dialogTimer);
    try {
      // The chats with a turn running, for the next daemon to tell: before anything that can hang.
      await orch.beforeStop(owedCut(), counted(sig));
      await Promise.allSettled(adapters.map((a) => a.stop()));
      await orch.shutdown();
      try { unlinkSync(pidFile); } catch {}
      // A stop through Angelia: the watchdog reads a clean exit as one on purpose. Not the self-exit (code 1),
      // nor an exit the system unit must answer with a new daemon (RESTART_EXIT).
      if (code === 0) clearRunning(STATE_DIR);
    } finally { process.exit(code); }
  };
  process.off('SIGTERM', earlyTerm);
  process.off('SIGINT', earlyInt);
  process.on('SIGTERM', () => void shutdown('SIGTERM', stopExitCode(STATE_DIR)));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  // WhatsApp paired and not connected for two windows, its own reopen included (adapter.ts, check()).
  // Under launchd: the same stop a restart does (orch.shutdown ends every running print turn, on every
  // platform, as SIGTERM does), then a non-zero exit, which the service's KeepAlive answers with a fresh
  // process (service.ts); under the systemd unit, Restart=on-failure does the same. Started by hand,
  // nothing would start a fresh one: the line says so, and the adapter goes on opening again by itself.
  waAdapter?.on('dead', () => {
    const service = backend()?.startedByService() ?? false;
    if (service) { logLine('whatsapp: still not connected; exiting so the service starts a fresh process'); void shutdown('whatsapp dead', 1); }
    else logLine('whatsapp: still not connected; restart the daemon');
  });
  // A service installed before the watchdog existed gets it now, once: an update brings it without a
  // second `angelia service install`, and one whose load failed is tried again. Only a daemon the
  // service started, and only when none is loaded.
  if (backend()?.startedByService()) {
    const svc = backend()!, prog = readService();
    // Under a system unit no user timer is installed from here, whatever user unit was left on disk. The
    // restarter died in the old daemon's cgroup, so the mark it left is cleared by the daemon it brought.
    const owner = daemonOwner();
    if (owner.kind === 'system') clearRestart(STATE_DIR);
    if (prog && mayAddWatchdog(owner) && cfg.defaults.daemon_down_alert_minutes && !watchdogLoaded(svc.name)) {
      try { logLine(installWatchdog(svc.name, { node: prog.node, entry: prog.entry, stateDir: STATE_DIR, path: process.env.PATH ?? '', home: homedir() })); }
      catch (e) { logLine(`watchdog: not installed: ${(e as Error).message}`); }
    }
  }
  await new Promise(() => {});
}

/** The plist's node path when launchd started this daemon (launchd passes it as argv[0] and names the
 *  job in XPC_SERVICE_NAME, which its children inherit, so the parent must be launchd too): it decides whether a new Node reaches the daemon by a restart or needs the
 *  plist written again. Without the service there is no plist to point anywhere, so nothing. process.execPath
 *  is no use here: it is always the real binary, a versioned folder even when the plist names a link
 *  that follows upgrades, and `angelia restart` spawns that same binary. */
export function nodeStart(argv0 = process.argv0, service = backend()?.startedByService() ?? false): string | undefined {
  return service && isAbsolute(argv0) ? argv0 : undefined;
}

/** status's line about the daemon's Node, from what status.json recorded: fine, unknown, or what is wrong with it. */
export function nodeLine(s: { node?: unknown; nodePath?: unknown; nodeStart?: unknown }): string {
  if (typeof s.node !== 'string') return "daemon's Node unknown (started before this version); angelia restart records it";
  const path = typeof s.nodePath === 'string' ? s.nodePath : undefined;
  const open = nodeFixProblem(s.node, path);
  return open ? `warning: ${open}; ${nodeAdvice(typeof s.nodeStart === 'string' ? s.nodeStart : undefined, typeof s.nodeStart === 'string')}` : `node ${s.node}${path ? ` at ${path}` : ''} (has the CVE-2026-111497 fix)`;
}

export function readStatus(): string {
  const p = join(STATE_DIR, 'status.json');
  if (!existsSync(p)) return 'no daemon status file';
  const s = JSON.parse(readFileSync(p, 'utf8'));
  const alive = pidAlive(Number(s.pid));
  const lines = [`daemon pid ${s.pid} ${alive ? 'alive' : 'DEAD'} · written ${s.at}`, `telegram: ${s.tg} · whatsapp: ${s.wa}`];
  // The daemon's own Node, which launchd picks from the plist: not always the one this command runs on.
  lines.push(nodeLine(s));
  for (const x of s.sessions ?? []) lines.push(`  ${x.key} ${x.alive ? 'warm' : 'cold'} queued=${x.queued}`);
  if (Array.isArray(s.plugins) && s.plugins.length) {
    lines.push(`plugins (${s.plugins.length}):`);
    for (const pl of s.plugins as { id: string; version?: string; state: string; error?: string }[]) {
      lines.push(`  ${pl.id}${pl.version ? `@${pl.version}` : ''} ${pl.state}${pl.error ? ` — ${pl.error}` : ''}`);
    }
  }
  return lines.join('\n');
}

