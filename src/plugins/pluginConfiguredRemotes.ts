/**
 * Registers every configured remote before the app imports one, and keeps remotes out of Vite's
 * dependency optimizer.
 *
 * A build can reach the remote entry before the first module that imports a remote. The registry
 * would then be written without any.
 */
import {
  hasRemotes,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { ensureUsedRemote } from '../virtualModules/virtualRemotes';
import type { VitePlugin } from '../utils/viteTypes';

export default function pluginConfiguredRemotes(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  const { remotes } = options;
  return {
    name: 'module-federation-configured-remotes',
    enforce: 'pre',
    config(config, { command: _command }) {
      // Eagerly register configured remotes before localSharedImportMap is
      // first written. In build, remoteEntry can be traced before app modules
      // hit the remote alias resolver, which otherwise leaves usedRemotes empty
      // in the emitted localSharedImportMap chunk.
      // Register the remote key only — a configured alias is not an imported
      // root (`.`) expose. Actual modules are recorded when the app imports them.
      if (!hasRemotes(options)) return;

      for (const key of Object.keys(remotes)) {
        ensureUsedRemote(key, options);
      }
      if (_command === 'serve') {
        config.optimizeDeps = config.optimizeDeps || {};
        config.optimizeDeps.exclude = config.optimizeDeps.exclude || [];
        config.optimizeDeps.include = config.optimizeDeps.include || [];
        // Prebundling bare remote specifiers rewrites imports like
        // `import("remote/x")` to optimized dep files. That bypasses the
        // remote namespace fixup path and can resolve same-named packages.
        config.optimizeDeps.exclude.push(...Object.keys(remotes));
      }
    },
  };
}
