import type { AppCommand } from '../core/commands.js';
import type { Orchestrator } from '../core/orchestrator.js';
import type { SharedRuntime } from '../plugin/types.js';

/** What a plugin reaches of the running daemon: `own` is the daemon's part, the rest is the orchestrator's. */
export function pluginRuntimeOf(orch: Orchestrator, own: Omit<SharedRuntime, 'routed' | 'profileFor' | 'send' | 'replyChat' | 'pluginOn' | 'chatInfo' | 'permission' | 'answerPermission' | 'turn' | 'command'>): SharedRuntime {
  return {
    ...own,
    routed: (key) => orch.routed(key),
    profileFor: (key) => orch.profileFor(key),
    send: (key, text, o, onSent) => orch.notify(key, text, o?.fromKey, { ...o, onSent, ownLine: false }),
    replyChat: (key) => orch.replyChat(key),
    pluginOn: (key, plugin) => orch.pluginOn(key, plugin),
    chatInfo: (key, o) => orch.chatInfo(key, o),
    permission: (key, id) => orch.openPermission(key, id),
    answerPermission: (key, id, allow, o) => orch.takeAnswer(key, id, allow, o),
    turn: (key, text, o) => orch.injectTurn(key, text, o?.fromAgent, o?.fromKey, 'plugin', o?.surface, o?.turnId, o?.media, false, o?.source === 'owner', undefined, undefined, {
      midturn: o?.midturn === true,
      ...(o?.answerTo && typeof o.answerTo.key === 'string' ? { answerTo: { key: o.answerTo.key, ...(typeof o.answerTo.line === 'string' ? { line: o.answerTo.line } : {}) } } : {}),
      ...(o?.source && o.source !== 'owner' ? { via: { plugin: o.source, owner: o.owner === true } } : {}),
      ...(o?.grant ? { grant: o.grant } : {}),
    }),
    command: (key, name) => orch.appCommand(key, name as AppCommand),
  };
}
