/**
 * Serves the modules that federation generates, such as `virtual:mf:...` wrappers for shares and
 * remotes: resolves their ids and returns their current code.
 *
 * Where Vite bundles, the wrappers of shares and remotes are loaded by `pluginEsmShims` instead,
 * because the bundler has to see their exports.
 */
import { findSharedKey } from '../utils/sharedKeyMatcher';
import { watchFileEvents } from '../utils/devServerHost';
import { escapeRegExp } from '../utils/regexEscape';
import { isServerContext } from '../utils/remoteConsumerTarget';
import { mapCodeToCodeWithSourcemap } from '../utils/mapCodeToCodeWithSourcemap';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import { resolveImportPath } from '../utils/packageUtils';
import { SSR_ENTRY_LOADER_SPECIFIER } from '../utils/ssrCapabilities';
import VirtualModule from '../utils/VirtualModule';
import {
  isOwnedPendingSharesId,
  PENDING_SHARES_TAG,
  refreshPendingShares,
  LOAD_REMOTE_TAG,
  LOAD_SHARE_TAG,
  PREBUILD_TAG,
} from '../virtualModules';
import { FEDERATION_ID_RE } from '../virtualModules/shareTags';
import {
  HOST_AUTO_INIT_TAG,
  isOwnedHostAutoInitId,
  refreshHostAutoInit,
} from '../virtualModules/virtualRemoteEntry';
import {
  findCurrentLoadShareForStaleOwnerId,
  findOwnSharedModule,
  invalidateSharedExportInspectionCache,
  prependWorkspaceSingletonSsrImport,
} from '../virtualModules/virtualShared_preBuild';
import type { VitePlugin } from '../utils/viteTypes';
import type { VirtualModuleLoader } from '../virtualModules/virtualModuleLoader';
import type { ModuleParseController } from './pluginModuleParseEnd';

export default function pluginVirtualModules(
  options: NormalizedModuleFederationOptions,
  loader: VirtualModuleLoader,
  moduleParseController: ModuleParseController
): VitePlugin {
  return {
    name: 'vite:module-federation-virtual-modules',
    enforce: 'pre',
    configureServer(server) {
      watchFileEvents(server.watcher, invalidateSharedExportInspectionCache);
    },
    resolveId: {
      cache: true,
      filter: {
        id: [FEDERATION_ID_RE, new RegExp(`^${escapeRegExp(SSR_ENTRY_LOADER_SPECIFIER)}$`)],
      },
      handler(id) {
        if (id === SSR_ENTRY_LOADER_SPECIFIER) return resolveImportPath(id);
        let virtualModule = VirtualModule.findById(id);
        if (!virtualModule) {
          loader.materializeLoadShare(id);
          virtualModule =
            VirtualModule.findById(id) ??
            findCurrentLoadShareForStaleOwnerId(id, options.shared, findSharedKey, options);
        }
        if (!virtualModule) return;
        return virtualModule.getResolvedId();
      },
    },

    load: {
      filter: { id: FEDERATION_ID_RE },
      handler(id, loadOptions) {
        const environment = loader.getEnvironment(this, loadOptions);
        if (
          id.includes(LOAD_REMOTE_TAG) &&
          !loader.refreshLoadRemoteModuleForEnvironment(id, environment)
        ) {
          return;
        }
        if (!environment.isBundled && id.includes(LOAD_SHARE_TAG)) {
          id =
            findCurrentLoadShareForStaleOwnerId(
              id,
              options.shared,
              findSharedKey,
              options
            )?.getResolvedId() ?? id;
          if (loader.refreshLoadShareModuleForEnvironment(id, environment) === 'not-owned') return;
        }
        if (
          id.includes(PREBUILD_TAG) &&
          loader.refreshPreBuildModuleForEnvironment(id, environment) === 'not-owned'
        ) {
          return;
        }
        if (id.includes(HOST_AUTO_INIT_TAG) && isOwnedHostAutoInitId(id, options)) {
          refreshHostAutoInit(options, environment);
        }
        if (id.includes(PENDING_SHARES_TAG) && isOwnedPendingSharesId(id, options)) return '';
        const virtualModule = findOwnSharedModule(id, options) ?? VirtualModule.findById(id);
        if (!virtualModule) return;
        if (
          environment.isBundled &&
          (id.includes(LOAD_SHARE_TAG) || id.includes(LOAD_REMOTE_TAG))
        ) {
          return;
        }
        // In serve mode this hook answers before the esm-shims load hook (build
        // only), so the server's local fallback edge has to be added here too.
        // Without it a remote-only singleton's SSR branch reads an undeclared
        // `__mfLocalShare` (#1419). Coalescing is build only, so unlike the
        // build hook there is no wrapper to mark here. Vite 5 has no
        // environment in dev and flags SSR through the load options instead.
        const code = virtualModule.code;
        if (code && id.includes(LOAD_SHARE_TAG)) {
          if (isServerContext(this, loadOptions?.ssr === true)) {
            return prependWorkspaceSingletonSsrImport(code);
          }
        }
        return code;
      },
    },

    transform: {
      filter: { id: FEDERATION_ID_RE },
      async handler(_code, id) {
        if (!id.includes(PENDING_SHARES_TAG) || !isOwnedPendingSharesId(id, options)) return;

        await moduleParseController.parsePromise;
        refreshPendingShares(options);
        return mapCodeToCodeWithSourcemap(VirtualModule.findById(id)?.code);
      },
    },
  };
}
