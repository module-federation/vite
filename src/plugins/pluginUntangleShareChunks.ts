/**
 * Repairs emitted chunks in which a share would wait for itself.
 *
 * A share deadlocks if the chunk of its local copy imports the chunk of its wrapper, directly or
 * through the helpers that the bundler puts between them. This inlines those helpers, and warns if
 * a local copy ended up in the chunk of a wrapper.
 */
import { bundledOnly } from '../virtualModules/targetEnvironment';
import { readStableNames } from '../utils/chunkImportMap';
import { inlineDeferredPrebuildNamespaceHelper } from '../utils/deferredPrebuildHelper';
import { mfWarn } from '../utils/logger';
import { findEagerFallbacksInSharedChunk } from '../virtualModules/loadShareSharedChunk';
import type { VitePlugin } from '../utils/viteTypes';

export default function pluginUntangleShareChunks(): VitePlugin {
  return {
    name: 'module-federation-untangle-share-chunks',
    enforce: 'pre',
    ...bundledOnly,
    generateBundle(_outputOptions, bundle) {
      inlineDeferredPrebuildNamespaceHelper(bundle, readStableNames(this, bundle));
      for (const [fileName, fallbacks] of findEagerFallbacksInSharedChunk(bundle)) {
        mfWarn(
          `A shared-dependency fallback was merged into the loadShare chunk ${fileName}: ` +
            `${fallbacks.join(', ')}.\n` +
            '  That fallback is no longer lazy, so consumers download their local copy even when a peer ' +
            'provides the share, and the container can deadlock.\n' +
            '  Stop the shared module from statically importing another share.'
        );
      }
    },
  };
}
