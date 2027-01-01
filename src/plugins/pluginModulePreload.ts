/**
 * Decides which chunks a page may preload.
 *
 * Preloading the chunks that start federation would evaluate them before the host has set up the
 * share scope, so they are removed from the preload lists that Vite writes.
 */
import * as path from 'node:path';
import { bundledOnly } from '../virtualModules/targetEnvironment';
import { escapeRegExp } from '../utils/regexEscape';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import { LOAD_SHARE_TAG } from '../virtualModules';
import type { VitePlugin } from '../utils/viteTypes';
import { isOutputChunk } from '../utils/bundleHelpers';

// Chunks that hold the federation runtime, recorded per bundle. Module-level: the
// plugin instance that runs generateBundle is not always the one whose config hook
// installed resolveDependencies (`builder.sharedPlugins`).
const federationRuntimeChunkFiles = new Set<string>();
const FEDERATION_RUNTIME_MODULE_ID_RE =
  /[\\/]@module-federation[\\/](?:runtime|runtime-core|runtime-tools|sdk|error-codes)[\\/]/;

type ModulePreloadResolveContext = { hostId: string; hostType: 'html' | 'js' };

function isFederationHtmlPreloadDependency(dep: string, includeSharedRuntime = false): boolean {
  const file = path.basename(dep);
  if (
    file.includes('__mfe_internal__') ||
    file.includes('virtual_mf-') ||
    file.includes('localSharedImportMap') ||
    file.includes('hostInit')
  ) {
    return true;
  }

  return (
    includeSharedRuntime &&
    (file.includes('preload-helper') ||
      file.includes('rolldown-runtime') ||
      // Rolldown names the runtime chunk `dist`, and so it does any package entry at `dist/index.js`.
      ((file.startsWith('dist-') || file.startsWith('mf-runtime')) &&
        federationRuntimeChunkFiles.has(file)))
  );
}

export default function pluginModulePreload(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  const hasTreeShakingShared = Object.values(options.shared).some(
    (share) => !!share.shareConfig.treeShaking
  );

  return {
    name: 'module-federation-module-preload',
    enforce: 'pre',
    ...bundledOnly,
    config(config) {
      config.build = config.build || {};
      if (config.build.modulePreload === false) return;

      // The configured filename may carry a `[hash]` placeholder (the default
      // is `remoteEntry-[hash]`, emitted as `remoteEntry-<hash>.js`); match
      // the emitted file, not the pattern. Vite 8.5 resolves preloads before
      // hashing, when the name still has a placeholder such as `!~{004}~`.
      const remoteEntryBasename = path.posix.basename(options.filename);
      const hashParts = remoteEntryBasename.split(/\[hash(?::\d+)?\]/);
      const remoteEntryFilePattern = new RegExp(
        `^${hashParts.map((part) => escapeRegExp(part)).join('(?:[\\w-]+|!~\\{[\\w$]+\\}~)')}${
          hashParts.length > 1 && !/\.[^/.]+$/.test(remoteEntryBasename) ? '\\.js' : ''
        }$`
      );
      const isRemoteEntryFile = (file: string) =>
        file === remoteEntryBasename || remoteEntryFilePattern.test(file);
      const currentModulePreload =
        config.build.modulePreload && typeof config.build.modulePreload === 'object'
          ? config.build.modulePreload
          : {};
      const existingResolveDependencies = currentModulePreload.resolveDependencies;

      config.build.modulePreload = {
        ...currentModulePreload,
        resolveDependencies(filename, deps, context: ModulePreloadResolveContext) {
          const resolvedDeps = existingResolveDependencies
            ? existingResolveDependencies(filename, deps, context)
            : deps;
          const hostFile = path.basename(context.hostId);
          const shouldSkipFederationPreload =
            context.hostType === 'js' &&
            (isRemoteEntryFile(hostFile) ||
              hostFile.includes('hostInit') ||
              hostFile.includes('localSharedImportMap'));

          if (shouldSkipFederationPreload) return [];

          const hasFederationHtmlDeps =
            context.hostType === 'html' &&
            resolvedDeps.some((dep) => isFederationHtmlPreloadDependency(dep));
          const hasFederationJsDeps =
            context.hostType === 'js' &&
            resolvedDeps.some((dep) => isFederationHtmlPreloadDependency(dep));

          const treeShakingFallbackDeps = hasTreeShakingShared
            ? (dep: string) => dep.includes('__prebuild__')
            : () => false;

          // The deps of an import() are its static imports, so a share wrapper is downloaded
          // anyway: without a hint, only after the chunk that imports it has arrived.
          const isLazyShareWrapper = (dep: string) =>
            context.hostType === 'js' && path.basename(dep).includes(LOAD_SHARE_TAG);

          return hasFederationHtmlDeps || hasFederationJsDeps
            ? resolvedDeps.filter(
                (dep) =>
                  (isLazyShareWrapper(dep) || !isFederationHtmlPreloadDependency(dep, true)) &&
                  !treeShakingFallbackDeps(dep)
              )
            : resolvedDeps.filter((dep) => !treeShakingFallbackDeps(dep));
        },
      };
    },
    generateBundle(_outputOptions, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (
          isOutputChunk(chunk) &&
          (chunk.moduleIds ?? Object.keys(chunk.modules ?? {})).some((id) =>
            FEDERATION_RUNTIME_MODULE_ID_RE.test(id)
          )
        ) {
          federationRuntimeChunkFiles.add(path.basename(chunk.fileName));
        }
      }
    },
  };
}
