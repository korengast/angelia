/**
 * `angelia-gateway/plugin` (apiVersion 1, experimental).
 *
 * Plugins write instance configuration through `withTableLock` and `writeTable`, and compile/profile
 * helpers below; routing table edits stay pending until the owner accepts them (`angelia accept` or
 * `/restart confirm`). It intentionally omits any helper to mark table changes accepted, and `arm`
 * (connect.ts), whose later bind writes the accepted table (ADR 0020 item 4).
 */
export { PLUGIN_API_VERSION, definePlugin } from './types.js';
export type {
  AfterTurnContext,
  AngeliaPlugin,
  ApiCaller,
  ApiRequestContext,
  BeforeTurnContext,
  BeforeTurnResult,
  BrainCustomizeContext,
  BrainCustomization,
  BrainEventContext,
  BrainHook,
  BrainLaunchContext,
  BrainLaunchPatch,
  ChatCommandContext,
  ChatStatusContext,
  CliContext,
  DaemonRuntime,
  NotifyContext,
  PluginApi,
  PluginApiRoute,
  PluginChatCommand,
  PluginCliCommand,
  PluginManifest,
  PluginMode,
  PluginPackageMeta,
  PluginProfileSubcommand,
  PluginStatus,
  ResolvedRoute,
  ResolvedStopCheck,
  SessionResetContext,
  SessionResetResult,
  StopCheckSpec,
  StreamRowContext,
  StreamRowResult,
  TokenPrincipal,
  TokenVerifier,
  TurnHook,
  VirtualPlatform,
} from './types.js';

export { withTableLock, writeTable } from '../instance/init.js';
export {
  beyond,
  changesHash,
  effectiveTable,
  pendingRefusal,
  readAccepted,
  tableChanges,
  tablePath,
} from '../instance/accepted.js';
export { agentDenyRules, planProfile, readRecord, refreshFloors } from '../capabilities/compile.js';
export {
  INSTANCE_DIR,
  buildSkeleton,
  configPath,
  pluginsDir,
  profileDir,
  profilesDir,
  workspaceDir,
} from '../instance/instance.js';
export { commitProfile } from '../instance/onboard.js';
export { ConfigError, loadConfig, loadConfigText } from '../instance/config/load.js';

export type {
  Config,
  InstancePluginEntry,
  Profile,
  ProfilePluginEntry,
  Route,
} from '../instance/config/schema.js';
export type { BrainSession } from '../brain/brain.js';
export type { Catalog } from '../brain/catalog.js';
export type { ChatEvent, ChatListener } from '../core/events.js';
export type { RecentItem } from '../core/session/recent.js';
export type { Sender, SendOptions } from '../core/orchestrator.js';
export type { BrainEvent, Inbound } from '../core/types.js';
export type { ProfilePlan } from '../capabilities/compile.js';
