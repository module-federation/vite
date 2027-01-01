/**
 * Registers every configured share before the app imports one, and tells Vite's dependency
 * optimizer which local copies to pre-bundle.
 *
 * The shared import map has to be complete on the first load. Shares that the optimizer cannot
 * bundle are excluded, so that Vite does not warn about them.
 */
import { getSharedRequest, getSharedRuntimeKey } from '../utils/sharedKeyMatcher';
import {
  hasShared,
  type NormalizedModuleFederationOptions,
  type ShareItem,
} from '../utils/normalizeModuleFederationOptions';
import { hasPackageDependency } from '../utils/packageUtils';
import { getCommonSharedSubpaths } from '../utils/pathNormalization';
import { writeLocalSharedImportMap } from '../virtualModules';
import { addConfiguredShare } from '../virtualModules/virtualRemoteEntry';
import {
  getLoadShareModulePath,
  writeLoadShareModule,
  writePreBuildLibPath,
} from '../virtualModules/virtualShared_preBuild';
import type { VitePlugin } from '../utils/viteTypes';
import { selectProject } from '../virtualModules/selectProject';
import { getClientEnvironment } from '../virtualModules/targetEnvironment';
import { getSharedIncludeEntry } from '../utils/sharedIncludeEntry';

export default function pluginConfiguredShares(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  const { shared } = options;
  const isLitShare = (pkg: string) => pkg === 'lit' || pkg.startsWith('lit/');
  return {
    name: 'module-federation-configured-shares',
    enforce: 'pre',
    config(config, { command: _command, mode }) {
      // Create shared module virtual files EARLY and register shares eagerly
      // so localSharedImportMap has content on first load in both serve/build.
      if (!hasShared(options)) return;

      const root = selectProject(config, mode);
      const environment = getClientEnvironment(config, _command);
      const isVinext = hasPackageDependency('vinext');
      for (const key of Object.keys(shared)) {
        const shareItem: ShareItem = shared[key];
        const request = getSharedRequest(key, shareItem);
        const runtimeKey = getSharedRuntimeKey(key, shareItem);
        if (key.endsWith('/') || request.endsWith('/') || runtimeKey.endsWith('/')) {
          if (!environment.isBundled && shareItem.shareConfig.import !== false) {
            const optimizeDeps = (config.optimizeDeps ??= {});
            optimizeDeps.include ??= [];
            optimizeDeps.exclude ??= [];
            for (const subpath of getCommonSharedSubpaths(request)) {
              writePreBuildLibPath(subpath, shareItem, options);
              const includeEntry = getSharedIncludeEntry(subpath, root);
              if (includeEntry) {
                optimizeDeps.include.push(includeEntry);
              } else {
                optimizeDeps.exclude.push(subpath);
              }
            }
          }
          continue;
        }
        if (isVinext && runtimeKey === 'react') {
          addConfiguredShare(runtimeKey, options);
          continue;
        }
        getLoadShareModulePath(runtimeKey, options);
        writeLoadShareModule(runtimeKey, shareItem, options, environment);
        // Skip prebuild for shared deps with import: false — the host must
        // provide them, so no local fallback source is needed.
        if (shareItem.shareConfig.import !== false) {
          writePreBuildLibPath(runtimeKey, shareItem, options);
        }
        addConfiguredShare(runtimeKey, options);
        if (!environment.isBundled && shareItem.shareConfig.import !== false) {
          const optimizeDeps = (config.optimizeDeps ??= {});
          optimizeDeps.include ??= [];
          optimizeDeps.exclude ??= [];
          // Lit must stay outside dependency optimization because its
          // submodules rely on parent initialization order. Other shared
          // deps, including singleton React, must remain optimizable so
          // local prebuild fallbacks receive Vite's CJS-to-ESM interop.
          // Singleton identity is enforced by the federation share cache
          // and loadShare proxy, independently from dependency optimization.
          // Shares resolving to raw .jsx/.tsx source can't be optimized by
          // Vite at all, so route them to exclude the same way.
          const includeEntry = isLitShare(runtimeKey)
            ? undefined
            : getSharedIncludeEntry(runtimeKey, root);
          if (optimizeDeps.include.includes(runtimeKey)) {
            optimizeDeps.exclude = optimizeDeps.exclude.filter((dep) => dep !== runtimeKey);
          } else if (!includeEntry || optimizeDeps.exclude.includes(runtimeKey)) {
            optimizeDeps.exclude.push(runtimeKey);
          } else {
            optimizeDeps.include.push(includeEntry);
          }
          const commonSubpaths =
            shareItem.shareConfig.request === undefined &&
            shareItem.shareConfig.shareKey === undefined
              ? getCommonSharedSubpaths(runtimeKey)
              : [];
          for (const subpath of commonSubpaths) {
            const subpathIncludeEntry = getSharedIncludeEntry(subpath, root);
            if (
              ['react/compiler-runtime', 'react-dom/client', 'react-dom/profiling'].includes(
                subpath
              ) &&
              !subpathIncludeEntry
            ) {
              // These entry points only exist in newer React versions.
              // Generating their prebuild wrappers for older versions creates
              // imports that Vite cannot resolve.
              optimizeDeps.exclude.push(subpath);
              continue;
            }
            getLoadShareModulePath(subpath, options);
            writeLoadShareModule(subpath, shareItem, options, environment);
            writePreBuildLibPath(subpath, shareItem, options);
            addConfiguredShare(subpath, options);
            if (subpathIncludeEntry) {
              optimizeDeps.include.push(subpathIncludeEntry);
              // Prevent subpaths like react-dom/client from using a later, incompatible optimizer generation.
              if (runtimeKey === 'react-dom' && includeEntry) {
                optimizeDeps.include.push(`${includeEntry} > ${subpath}`);
              }
            } else {
              optimizeDeps.exclude.push(subpath);
            }
          }
        }
      }
      writeLocalSharedImportMap(options);
    },
  };
}
