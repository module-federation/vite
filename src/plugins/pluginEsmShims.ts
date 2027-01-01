/**
 * Loads the wrappers of shares and remotes in a build, in a form whose exports the bundler can
 * link.
 *
 * A wrapper only knows its exports at runtime, while a bundler links named imports ahead of time.
 * This adds the namespace export that named imports are read from, waits until the used exports of
 * a share without a local copy are known, and drops the static edges to local copies so that those
 * stay lazy. `pluginVirtualModules` is its counterpart in dev.
 */
import { bundledOnly } from '../virtualModules/targetEnvironment';
import { getSharedRequireSignal, type ModuleParseController } from './pluginModuleParseEnd';
import { findSharedKey } from '../utils/sharedKeyMatcher';
import { isServerContext } from '../utils/remoteConsumerTarget';
import { mfWarn } from '../utils/logger';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import { getIsRolldown } from '../utils/packageUtils';
import { getSharedExportUsage } from '../utils/treeShaking';
import VirtualModule from '../utils/VirtualModule';
import { LOAD_REMOTE_TAG, LOAD_SHARE_TAG } from '../virtualModules';
import { FEDERATION_ID_RE } from '../virtualModules/shareTags';
import {
  findOwnSharedModule,
  getCachedLoadSharePkg,
  markLoadShareWrapperNotCoalescable,
  prependWorkspaceSingletonSsrImport,
} from '../virtualModules/virtualShared_preBuild';
import type { VitePlugin } from '../utils/viteTypes';
import type { VirtualModuleLoader } from '../virtualModules/virtualModuleLoader';

export default function pluginEsmShims(
  options: NormalizedModuleFederationOptions,
  loader: VirtualModuleLoader,
  moduleParseController: ModuleParseController
): VitePlugin {
  const { shared } = options;

  const getCompleteImportFalseExportUsage = (id: string) => {
    const pkg = getCachedLoadSharePkg(id);
    if (!pkg) return undefined;
    const key = findSharedKey(pkg, shared);
    if (!key || shared[key].shareConfig.import !== false) return undefined;

    const analyzedUsage = moduleParseController.parsePromise.then((completion) => {
      if (!completion.complete) {
        // The fallback is safe but invisible: without this the build silently
        // pays the barrier's timeout and emits the complete export surface.
        // A failed build has no output to warn about, and reports its own error.
        void moduleParseController.buildFailed.then((failed) => {
          if (failed || moduleParseController.discardWarned) return;
          moduleParseController.discardWarned = true;
          mfWarn(
            `import: false shared export analysis was discarded (reason: ${completion.reason})` +
              ' — falling back to the complete export surface, so shared consumers keep every' +
              ' detected named export.' +
              (completion.reason === 'idle-timeout' || completion.reason === 'timeout'
                ? ' If the build is simply slow, increasing moduleParseIdleTimeout may let the analysis finish.'
                : '')
          );
        });
        return undefined;
      }
      return getSharedExportUsage(pkg, shared[key], key, options);
    });
    // A require can use any export, so there is nothing to wait for.
    return Promise.race([
      analyzedUsage,
      getSharedRequireSignal(moduleParseController, pkg).promise.then(() => undefined),
    ]);
  };

  return {
    name: 'module-federation-esm-shims',
    enforce: 'pre',
    ...bundledOnly,
    load: {
      filter: { id: FEDERATION_ID_RE },
      handler(id, loadOptions) {
        const commonJsProxySuffix = '?commonjs-proxy';
        if (id.includes(LOAD_SHARE_TAG) && id.endsWith(commonJsProxySuffix)) {
          const target = id.slice(id.startsWith('\0') ? 1 : 0, -commonJsProxySuffix.length);
          return `export { __moduleExports as default } from ${JSON.stringify(target)};`;
        }

        const environment = loader.getEnvironment(this, loadOptions);
        const loadVirtualModule = (
          importFalseExportUsage?: ReturnType<typeof getSharedExportUsage>
        ) => {
          if (!id.includes(LOAD_SHARE_TAG) && !id.includes(LOAD_REMOTE_TAG)) return;
          if (
            id.includes(LOAD_REMOTE_TAG) &&
            !loader.refreshLoadRemoteModuleForEnvironment(id, environment)
          ) {
            return;
          }
          if (
            id.includes(LOAD_SHARE_TAG) &&
            loader.refreshLoadShareModuleForEnvironment(id, environment, importFalseExportUsage) ===
              'not-owned'
          ) {
            return;
          }
          const virtualModule = findOwnSharedModule(id, options) ?? VirtualModule.findById(id);
          if (!virtualModule?.code) return null;
          let code = virtualModule.code;

          // Vite 5 SSR builds have no `this.environment`, so fall back to root
          // build.ssr to ensure SSR-only local fallback imports are still prepended.
          if (isServerContext(this, loader.isSsrBuild)) {
            const withSsrImport = prependWorkspaceSingletonSsrImport(code);
            if (withSsrImport !== code) {
              const pkg = getCachedLoadSharePkg(id);
              if (pkg) markLoadShareWrapperNotCoalescable(pkg, options, id);
              code = withSsrImport;
            }
          }

          // Remove static imports/re-exports of prebuild modules to prevent
          // Rollup from merging them into the loadShare chunk.  Without this,
          // Rollup deduplicates and merges React code into the loadShare chunk,
          // so get() in localSharedImportMap ends up dynamically importing the
          // SAME chunk whose async init is already executing, causing deadlock.
          // The prebuild modules remain reachable via the dynamic import() in
          // localSharedImportMap's get() function, which naturally creates a
          // separate chunk.
          code = code.replace(/import\s+["'][^"']*__prebuild__[^"']*["']\s*;?/g, '');
          code = code.replace(/export\s+\*\s+from\s+["'][^"']*__prebuild__[^"']*["']\s*;?/g, '');

          /**
           * Shared/remote shims only have `export default exportModule`.
           *
           * We add a second named export (__moduleExports) that holds the full
           * module namespace and point syntheticNamedExports at it.  This lets
           * Rollup resolve named imports (e.g. `import { useState } from 'react'`)
           * from the namespace while still applying its normal default-export
           * interop — which is needed for libraries like @emotion/styled where
           * `import styled from '@emotion/styled'` must receive the .default
           * function, not the raw namespace object.
           *
           * Using 'default' as the syntheticNamedExports key would skip the
           * interop and break default imports.
           *
           * @see https://rollupjs.org/plugin-development/#synthetic-named-exports
           */
          const hasModuleExports =
            /\b(?:var|let|const)\s+__moduleExports\b/.test(code) ||
            /\bexport\s+const\s+__moduleExports\b/.test(code) ||
            /\bexport\s*\{[^}]*__moduleExports/.test(code);

          if (!hasModuleExports) {
            const nextCode = code.replace(
              'export default exportModule',
              'export const __moduleExports = exportModule;\n' +
                'export default exportModule.__esModule ? exportModule.default : exportModule'
            );
            code =
              nextCode === code
                ? `${code}\nexport const __moduleExports = exportModule;\n`
                : nextCode;
          }
          // Rollup supports syntheticNamedExports to resolve named imports
          // from the __moduleExports namespace.  Rolldown (Vite 8+) does not
          // support this — the pluginRemoteNamedExports transform handles
          // named-export resolution on the consumer side instead.
          if (getIsRolldown(this)) {
            return { code };
          }
          return { code, syntheticNamedExports: '__moduleExports' };
        };

        const pendingImportFalseExportUsage = id.includes(LOAD_SHARE_TAG)
          ? getCompleteImportFalseExportUsage(id)
          : undefined;
        if (pendingImportFalseExportUsage) {
          return pendingImportFalseExportUsage.then(loadVirtualModule);
        }
        return loadVirtualModule();
      },
    },
  };
}
