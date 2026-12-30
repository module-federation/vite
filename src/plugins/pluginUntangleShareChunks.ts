/**
 * Repairs emitted chunks in which a share would wait for itself.
 *
 * A share deadlocks if the chunk of its local copy imports the chunk of its wrapper, directly or
 * through the helpers that the bundler puts between them. This inlines those helpers, and warns if
 * a local copy ended up in the chunk of a wrapper.
 */
import {
  collectLoadShareProxyChunks,
  collectSystemProxyInfos,
  rewriteEsmProxyConsumers,
  rewriteSystemProxyConsumers,
  isOutputChunk,
} from '../utils/bundleHelpers';
import { readStableNames } from '../utils/chunkImportMap';
import { inlineDeferredPrebuildNamespaceHelper } from '../utils/deferredPrebuildHelper';
import { mfWarn } from '../utils/logger';
import { LOAD_SHARE_TAG } from '../virtualModules';
import { findEagerFallbacksInSharedChunk } from '../virtualModules/loadShareSharedChunk';
import type { VitePlugin } from '../utils/viteTypes';

export default function pluginUntangleShareChunks(): VitePlugin {
  return {
    name: 'module-federation-untangle-share-chunks',
    enforce: 'pre',
    apply: 'build',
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

      // Break transitive proxy deadlock.
      //
      // Rollup's CJS plugin creates commonjs-proxy wrapper chunks for
      // loadShare modules. These proxies share CJS helpers
      // (getDefaultExportFromCjs, getAugmentedNamespace) with prebuild
      // chunks (react, react-dom). This creates a transitive dependency:
      //   prebuild chunk -> commonjs-proxy -> loadShare chunk
      // When get() dynamically imports the prebuild chunk during
      // loadShare execution, it blocks on itself, causing deadlock.
      //
      // Fix: extract helper functions from commonjs-proxy chunks and
      // inline them in consuming chunks, then remove the proxy imports.
      const proxyChunks = collectLoadShareProxyChunks(bundle, LOAD_SHARE_TAG);
      if (proxyChunks.size > 0) {
        const systemProxyInfo = collectSystemProxyInfos(proxyChunks, LOAD_SHARE_TAG);

        // Extract helper functions from each proxy chunk.
        // Proxy chunks export: standalone helpers + wrapped loadShare namespace.
        // We only inline the standalone helpers; namespace deps are redirected.
        for (const [fileName, chunk] of Object.entries(bundle)) {
          if (!isOutputChunk(chunk)) continue;
          if (proxyChunks.has(fileName)) continue;

          let code = chunk.code;
          if (!fileName.includes(LOAD_SHARE_TAG)) {
            code = rewriteEsmProxyConsumers(code, proxyChunks);
          }

          code = rewriteSystemProxyConsumers(code, systemProxyInfo);

          if (code !== chunk.code) {
            chunk.code = code;
          }
        }
      }
    },
  };
}
