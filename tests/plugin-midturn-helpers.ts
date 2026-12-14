import { ROW } from './tui-stub.js';

/** The turn's first Enter: a tool call starts and the screen shows the turn at work. */
export const working = (p: { rows: (...r: object[]) => void; prompt: () => object; show: (s: 'busy') => void }) => { p.rows(p.prompt(), ROW.call('t1')); p.show('busy'); };

/** DaemonRuntime.turn as the daemon wires it (daemon.ts): a plugin's turn, with or without `midturn`. */
export const pluginTurn = (o: any, key: string, text: string, midturn: boolean, extra: object = {}): Promise<string> =>
  o.injectTurn(key, text, false, undefined, 'plugin', undefined, undefined, [], false, false, undefined, undefined, { midturn, ...extra });

/** A plugin set whose beforeTurn gives `res` (and records each call). */
export const hooks = (res: object) => new Proxy({}, { get: (_t, k) => k === 'runBeforeTurn' ? async () => res : k === 'stopChecksForProfile' ? () => [] : k === 'chatStatusLines' ? () => [] : k === 'runSessionReset' ? async () => {} : k === 'onNotify' ? async () => false : () => undefined });
