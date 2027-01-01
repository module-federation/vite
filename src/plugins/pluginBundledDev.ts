/**
 * Supports the environments that Vite bundles in dev: the client with `experimental.bundledDev`, a
 * server with `isBundled`.
 *
 * - `module-federation-bundled-dev` bundles the whole client up front, instead of compiling modules
 *   when they are first requested.
 * - `module-federation-bundled-dev-server-shares` lets Node load the shares of a server, as in
 *   builds.
 */
import { createFilter } from 'vite';
import {
  getIsRolldown,
  getPackageName,
  getPackageNameFromNodeModulePath,
} from '../utils/packageUtils';
import type { VitePlugin } from '../utils/viteTypes';
import {
  getCachedLoadSharePkg,
  getCachedPreBuildPkg,
} from '../virtualModules/virtualShared_preBuild';

export default function pluginBundledDev(): VitePlugin[] {
  return [
    {
      name: 'module-federation-bundled-dev',
      enforce: 'post',
      apply: (config, { command }) => command === 'serve' && !!config.experimental?.bundledDev,
      configEnvironment(name, config) {
        if (name !== 'client' || !getIsRolldown(this)) return;

        // Under `experimental.bundledDev` the host bootstrap reaches the app entry
        // through a dynamic import, so Rolldown lazy-compiles it. Lazy compilation
        // registers every module as a synchronous factory, which turns any
        // top-level await in the entry graph into a SyntaxError (#1386). Bundle the
        // dev graph eagerly instead, as pure Vite does for the entry.
        const rolldownOptions = ((config.build ??= {}).rolldownOptions ??= {});
        const devMode = ((rolldownOptions.experimental ??= {}).devMode ??= {});
        if (typeof devMode === 'object') devMode.lazy ??= false;
      },
    },
    {
      name: 'module-federation-bundled-dev-server-shares',
      enforce: 'pre',
      apply: 'serve',
      applyToEnvironment: ({ config }) => config.isBundled && config.consumer === 'server',
      async resolveId(source, importer, options) {
        const share =
          importer && (getCachedPreBuildPkg(importer) ?? getCachedLoadSharePkg(importer));
        if (!share || !this.environment) return;

        const { noExternal } = this.environment.config.resolve;
        const pkg = getPackageName(share);
        if (noExternal === true || !createFilter(undefined, noExternal, { resolve: false })(pkg))
          return;

        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        // Vite bundles packages into a server in dev, but remotes get the copy that Node loads.
        if (resolved && getPackageNameFromNodeModulePath(resolved.id) === pkg) {
          return { id: share, external: true };
        }
      },
    },
  ];
}
