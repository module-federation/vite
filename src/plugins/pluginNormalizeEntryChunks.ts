/**
 * Hides the entry chunks of federation, such as the remote entry, from frameworks that expect the
 * app to have exactly one entry.
 */
import { bundledOnly } from '../virtualModules/targetEnvironment';
import type { VitePlugin } from '../utils/viteTypes';

export default function pluginNormalizeEntryChunks(): VitePlugin {
  return {
    // Some frameworks (e.g. TanStack Start) assume the bundle has exactly one
    // isEntry chunk and throw when they see extras. MF emits additional entry
    // chunks (hostInit, remoteEntry) that are not the real app
    // entry. Mark them as non-entry before any framework scanner runs.
    name: 'mf:normalize-entry-chunks',
    enforce: 'pre',
    ...bundledOnly,
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (typeof chunk !== 'object' || chunk === null || chunk.type !== 'chunk' || !chunk.isEntry)
          continue;
        const facadeId = chunk.facadeModuleId ?? '';
        if (
          facadeId.includes('__mf__virtual') ||
          facadeId.startsWith('virtual:mf-') ||
          facadeId.startsWith('virtual:mf:') ||
          facadeId.startsWith('\0virtual:mf-') ||
          facadeId.startsWith('\0virtual:mf:')
        ) {
          chunk.isEntry = false;
        }
      }
    },
  };
}
