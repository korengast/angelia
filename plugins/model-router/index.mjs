import { definePlugin, PLUGIN_API_VERSION } from 'angelia-gateway/plugin';
import { createRouterCommand, formatChatStatus, handleSessionReset } from './commands.mjs';
import { decideTurn } from './engine.mjs';
import { runOneShot } from './runner.mjs';
import { PLUGIN_ID, checkConfigWarnings, validateRouterConfig } from './schema.mjs';
import { SetupManager } from './setup.mjs';
import { RouterStateStore } from './state.mjs';

export default definePlugin({
  apiVersion: PLUGIN_API_VERSION,
  name: PLUGIN_ID,
  register(api) {
    const store = new RouterStateStore(api.stateDir, (line) => api.log(line));
    let runtimeRef = null;
    const notifyOwner = (text) => (runtimeRef ? runtimeRef.notifyOwner(text) : api.notifyOwner(text));
    const runClassifier = (opts) => runOneShot({ ...opts, env: process.env, cfg: api.cfg });
    const setup = new SetupManager({ runOneShot: runClassifier, log: (line) => api.log(line) });
    const warnedInvalid = new Set();

    api.onStart((rt) => {
      runtimeRef = rt;
    });

    api.onStop(() => {
      store.flush();
    });

    api.registerConfigChecker((cfg) => checkConfigWarnings(cfg));
    api.registerChatCommand(createRouterCommand({ api, store, setup }));
    api.registerChatStatus((ctx) => formatChatStatus(ctx, store));

    api.registerBrainHook({
      onStreamRow(ctx) {
        store.observeStreamRow(ctx.key, ctx.backend, ctx.row);
      },
    });

    api.registerTurnHook({
      timeoutMs: 28_000,
      async beforeTurn(ctx) {
        const validation = validateRouterConfig(ctx.config);
        const activeConfig = validation.ok ? validation.config : undefined;

        const setupTurn = await setup.handleMessage(ctx, activeConfig?.enabled ? activeConfig : undefined);
        if (setupTurn) return setupTurn;

        if (ctx.config?.enabled === false) return {};

        if (!activeConfig) {
          if (Object.keys(ctx.config ?? {}).length && !warnedInvalid.has(ctx.key)) {
            if (warnedInvalid.size >= 200) warnedInvalid.clear();
            warnedInvalid.add(ctx.key);
            api.log(`model-router invalid config for ${ctx.key}; failing open (${validation.errors.join('; ')})`);
          }
          if (ctx.sessionStarted && !ctx.pinned && ctx.activeModel) {
            return {
              model: ctx.activeModel,
              ...(ctx.activeEffort ? { effort: ctx.activeEffort } : {}),
            };
          }
          return {};
        }

        return await decideTurn({
          ctx,
          config: activeConfig,
          store,
          runClassifier,
          notifyOwner,
          log: (line) => api.log(line),
        });
      },
      afterTurn(ctx) {
        if (ctx.ok) store.touchTurn(ctx.key);
      },
      async onSessionReset(ctx) {
        return await handleSessionReset(ctx, store, setup);
      },
    });
  },
});
