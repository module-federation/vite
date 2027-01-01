/**
 * Creates the modules that federation generates, so that their ids are known before anything asks
 * for them.
 *
 * This happens twice. `pluginEarlyInit` works on the user config, because Vite's optimizer reports
 * an outdated dependency for ids that appear later. `pluginInitVirtualModules` repeats it with the
 * resolved config, once the runtime plugins and the SSR setup are final.
 */
import { version as viteVersion } from 'vite';
import {
  hasRemotes,
  resolveSharedVersions,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { getSsrCapabilities, isSsrConfig } from '../utils/ssrCapabilities';
import { warnIfReactFamilySharesDiffer } from '../utils/reactFamilyCoherence';
import { getRemoteEntryId, initVirtualModules } from '../virtualModules';
import { resetConcreteSharedImportSourceCache } from '../virtualModules/virtualShared_preBuild';
import type { VitePlugin } from '../utils/viteTypes';
import type { VirtualModuleLoader } from '../virtualModules/virtualModuleLoader';
import { selectProject } from '../virtualModules/selectProject';
import { getClientEnvironment } from '../virtualModules/targetEnvironment';

export function pluginEarlyInit(options: NormalizedModuleFederationOptions): VitePlugin {
  return {
    name: 'vite:module-federation-early-init',
    enforce: 'pre',
    config(config, { command: _command, mode }) {
      resetConcreteSharedImportSourceCache();
      const root = selectProject(config, mode);
      resolveSharedVersions(options.shared, root);
      // Configure SSR runtime with the host's remotes so server-side loadRemote
      // knows the entry URL for each remote when ssrEntryLoader intercepts it.
      // Create core virtual modules
      initVirtualModules(
        options,
        getClientEnvironment(config, _command),
        getRemoteEntryId(options),
        false
      );
    },
  };
}

export function pluginInitVirtualModules(
  options: NormalizedModuleFederationOptions,
  loader: VirtualModuleLoader
): VitePlugin {
  const { shared } = options;
  return {
    name: 'vite:module-federation-config',
    enforce: 'pre',
    configResolved(config) {
      loader.setResolvedConfig(config);
      const ssrCapabilities = getSsrCapabilities(
        parseInt(viteVersion, 10),
        config.command,
        hasRemotes(options),
        isSsrConfig(config)
      );
      resolveSharedVersions(shared, config.root);
      warnIfReactFamilySharesDiffer(shared);
      initVirtualModules(
        options,
        getClientEnvironment(config, config.command),
        getRemoteEntryId(options),
        ssrCapabilities.enableSsrInitBootstrap
      );
    },
  };
}
