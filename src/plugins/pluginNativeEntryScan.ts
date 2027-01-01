/**
 * Scans the entry files with Rolldown instead of the JavaScript scan
 * (`experiments.rolldownNativeScan`). `pluginEntryScan` uses the result.
 */
import { unbundledDevOnly } from '../virtualModules/targetEnvironment';
import { mfWarn } from '../utils/logger';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import { getIsRolldown } from '../utils/packageUtils';
import { getEntryAliases } from '../utils/entryScan';
import { runEntryScan, type EntryScan } from '../utils/nativeEntryScan';
import type { VitePlugin } from '../utils/viteTypes';
import { getConfiguredEntryFiles } from './pluginEntryScan';

export interface NativeEntryScan {
  result?: EntryScan;
}

export default function pluginNativeEntryScan(
  options: NormalizedModuleFederationOptions,
  nativeEntryScan: NativeEntryScan
): VitePlugin {
  return {
    name: 'vite:module-federation-native-entry-scan',
    ...unbundledDevOnly,
    enforce: 'pre',
    async config(config) {
      // Vite 5-7 compatibility: only Vite 8 ships Rolldown. Without a result, the JavaScript scan is used.
      if (!getIsRolldown(this)) {
        mfWarn(
          'experiments.rolldownNativeScan requires Vite 8. Using the JavaScript scan instead.'
        );
        return;
      }

      const root = config.root || process.cwd();

      try {
        nativeEntryScan.result = await runEntryScan({
          root,
          entryFiles: getConfiguredEntryFiles(config, root),
          exposes: Object.values(options.exposes).map((expose) => expose.import),
          aliases: getEntryAliases(config.resolve?.alias),
          remotes: Object.keys(options.remotes),
          shared: options.shared,
        });
      } catch (error) {
        mfWarn(
          `experiments.rolldownNativeScan failed. Using the JavaScript scan instead: ${error}`
        );
      }
    },
  };
}
