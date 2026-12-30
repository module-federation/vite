/**
 * Prepares the lists of Vite's dependency optimizer: other plugins can add to them, `include` wins
 * over `exclude`, and a share that is a file of the project is left out.
 */
import { existsSync } from 'fs';
import * as path from 'node:path';
import { findSharedKey } from '../utils/sharedKeyMatcher';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import type { VitePlugin } from '../utils/viteTypes';

export default function pluginNormalizeOptimizeDeps({
  shared,
}: NormalizedModuleFederationOptions): VitePlugin {
  return {
    name: 'normalizeOptimizeDeps',
    // Later plugins may push into these arrays without creating them first.
    config(config) {
      config.optimizeDeps ||= {};
      config.optimizeDeps.include ||= [];
      config.optimizeDeps.exclude ||= [];
      config.optimizeDeps.needsInterop ||= [];
    },
    configResolved(config) {
      const { include, exclude } = config.optimizeDeps ?? {};
      if (!include?.length) return;
      const included = new Set(include);
      if (exclude) config.optimizeDeps.exclude = exclude.filter((dep) => !included.has(dep));

      // Vite resolves `include` as if index.html imported it: `react` would find `<root>/react.js`.
      // Left out, the installed package is optimized once a module imports it.
      const isProjectFile = (dep: string) =>
        ['', ...config.resolve.extensions].some((ext) =>
          existsSync(path.join(config.root, dep + ext))
        );
      config.optimizeDeps.include = include.filter(
        (dep) => !(findSharedKey(dep, shared) && isProjectFile(dep))
      );
    },
  };
}
