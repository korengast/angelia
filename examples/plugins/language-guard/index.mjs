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
  },
});
