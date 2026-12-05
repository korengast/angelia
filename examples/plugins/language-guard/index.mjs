import { fileURLToPath } from 'node:url';
import { definePlugin, PLUGIN_API_VERSION } from 'angelia-gateway/plugin';
import { RETRY_MARK } from './guard.mjs';

export default definePlugin({
  apiVersion: PLUGIN_API_VERSION,
  name: 'language-guard',
  register(api) {
    api.registerStopCheck({
      script: fileURLToPath(new URL('./guard.mjs', import.meta.url)),
      retractMarker: RETRY_MARK,
    });
    // The check runs in Claude Code's Stop hook only: say so for a profile on another CLI.
    api.registerConfigChecker((cfg) => {
      const top = cfg.plugins?.['language-guard'];
      const instanceOn = top === true || top?.enabled === true;
      const out = [];
      for (const [name, p] of Object.entries(cfg.profiles)) {
        const own = p.plugins?.['language-guard'];
        const on = own === undefined ? instanceOn : own !== false;
        const backend = p.backend ?? 'claude-code';
        if (on && backend !== 'claude-code') out.push(`profile ${name} runs ${backend}: the language check works with claude-code only, so it does nothing there`);
      }
      return out;
    });
  },
});
