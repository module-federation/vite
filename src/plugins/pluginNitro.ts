/**
 * Lets the server build of Nitro finish. Some TanStack Start projects end the process right after
 * the client build, before Nitro has written the server.
 */
import { hasPackageDependency } from '../utils/packageUtils';
import type { VitePlugin } from '../utils/viteTypes';

export default function pluginNitro(): VitePlugin {
  return {
    name: 'module-federation-nitro',
    enforce: 'post',
    configResolved(config) {
      // TanStack Start/Nitro performs its server build from a deferred
      // closeBundle task. Some example integrations add a build-exit hook
      // that calls process.exit() immediately, which aborts that task after
      // the client build and leaves .output/server/index.mjs missing.
      // Disable only that explicitly named workaround; other exit hooks and
      // non-Nitro projects remain untouched.
      if (!hasPackageDependency('nitro')) return;
      const prematureExit = config.plugins.find((plugin) => plugin.name === 'tanstack-build-exit');
      if (prematureExit) {
        prematureExit.closeBundle = undefined;
      }
    },
  };
}
