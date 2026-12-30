/**
 * Bundles the whole app up front in Vite's bundled dev (`experimental.bundledDev`), instead of
 * compiling modules when they are first requested.
 */
import { getIsRolldown } from '../utils/packageUtils';
import type { VitePlugin } from '../utils/viteTypes';

export default function pluginBundledDev(): VitePlugin {
  return {
    name: 'module-federation-bundled-dev',
    enforce: 'post',
    apply: 'serve',
    config(config) {
      if (!getIsRolldown(this) || !config.experimental?.bundledDev) return;

      config.build ??= {};
      // Under `experimental.bundledDev` the host bootstrap reaches the app entry
      // through a dynamic import, so Rolldown lazy-compiles it. Lazy compilation
      // registers every module as a synchronous factory, which turns any
      // top-level await in the entry graph into a SyntaxError (#1386). Bundle the
      // dev graph eagerly instead, as pure Vite does for the entry.
      config.build.rolldownOptions ??= {};
      config.build.rolldownOptions.experimental ??= {};
      const devMode = config.build.rolldownOptions.experimental.devMode;
      if (typeof devMode === 'object') devMode.lazy ??= false;
      else if (devMode === undefined)
        config.build.rolldownOptions.experimental.devMode = { lazy: false };
    },
  };
}
