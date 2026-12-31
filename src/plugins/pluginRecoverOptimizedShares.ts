/**
 * Recovers the shares that only pre-bundled dependencies import when Vite starts with a warm
 * optimizer cache.
 *
 * `pluginOptimizeShared` finds these shares while the optimizer runs. With a warm cache it does not
 * run, so they are read from the cached files before the first request is answered.
 */
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { bindContainerScope } from '../utils/containerScope';
import { addBundledPackage } from '../utils/shareDependents';
import { mfWarn } from '../utils/logger';
import {
  hasShared,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { getOwnedCachedLoadSharePkg } from '../virtualModules/virtualShared_preBuild';
import type { VitePlugin } from '../utils/viteTypes';
import type { VirtualModuleLoader } from '../virtualModules/virtualModuleLoader';

export default function pluginRecoverOptimizedShares(
  options: NormalizedModuleFederationOptions,
  loader: VirtualModuleLoader
): VitePlugin {
  return {
    name: 'module-federation-recover-optimized-shares',
    enforce: 'pre',
    configureServer(server) {
      // On a warm optimizer cache Vite skips the dependency scan, so shares imported
      // only by pre-bundled deps are never reported. Recover them from the cache before
      // the first request, by which time Vite has validated or discarded it.
      // Without a client optimizer (disabled, or Vite 8 bundled dev) a leftover cache is unused.
      const { noDiscovery, include } = server.config.optimizeDeps ?? {};
      const hasOptimizer = server.environments
        ? Boolean(server.environments.client?.depsOptimizer)
        : !(noDiscovery && !include?.length); // Vite 5
      if (!hasOptimizer || !hasShared(options)) return;
      const recoverOptimizedDepShares = bindContainerScope(async () => {
        const depsDir = path.join(server.config.cacheDir, 'deps');
        let metadata: Record<string, Record<string, { file?: unknown; src?: unknown }> | undefined>;
        try {
          metadata = JSON.parse(await readFile(path.join(depsDir, '_metadata.json'), 'utf8'));
        } catch {
          return;
        }
        // Only files the committed cache lists; shared imports stay external under virtual ids.
        const files = new Set<string>();
        for (const entries of [metadata.optimized, metadata.chunks]) {
          for (const entry of Object.values(entries ?? {})) {
            if (typeof entry?.file === 'string') files.add(entry.file);
            if (typeof entry?.src === 'string') {
              addBundledPackage(path.resolve(depsDir, entry.src), options);
            }
          }
        }
        const sources = await Promise.all(
          Array.from(files, (file) => readFile(path.resolve(depsDir, file), 'utf8').catch(() => ''))
        );
        const ids = new Set(sources.flatMap((code) => code.match(/virtual:mf:[^"'`\s]+/g) ?? []));

        for (const id of ids) {
          if (!getOwnedCachedLoadSharePkg(id, options)) continue;
          try {
            loader.materializeLoadShare(id);
          } catch (error) {
            mfWarn(`Could not recover ${id} from the optimized dependency cache: ${error}`);
          }
        }
      });
      let optimizedDepShares: Promise<void> | undefined;
      server.middlewares.use((_req, _res, next) => {
        optimizedDepShares ??= recoverOptimizedDepShares().catch((error) =>
          mfWarn(`Could not recover shares from the optimized dependency cache: ${error}`)
        );
        void optimizedDepShares.then(() => next());
      });
    },
  };
}
