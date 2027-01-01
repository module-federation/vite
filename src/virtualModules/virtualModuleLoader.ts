/**
 * Brings generated modules up to date right before a `load` hook returns them.
 *
 * The code of a share or remote wrapper depends on the environment that asks for it: its export
 * conditions, its extensions, and whether it is a server. The loader keeps what it needs from the
 * Vite config and rewrites the wrapper for that environment.
 */
import { findSharedKey } from '../utils/sharedKeyMatcher';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import { getSharedExportUsage } from '../utils/treeShaking';
import VirtualModule from '../utils/VirtualModule';
import { refreshRemoteModuleForEnvironment, writeLocalSharedImportMap } from '.';
import {
  getClientEnvironment,
  getTargetEnvironment,
  isSsrBuild,
  type TargetEnvironment,
} from './targetEnvironment';
import { addUsedShares } from './virtualRemoteEntry';
import {
  getCachedLoadSharePkg,
  getCachedPreBuildPkg,
  getLoadShareModulePath,
  getPreBuildLibImportId,
  materializeCachedLoadShareModule,
  writeLoadShareModule,
  writePreBuildLibPath,
} from './virtualShared_preBuild';
import type { HookContext, ViteConfig } from '../utils/viteTypes';

type LoadHookOptions = { ssr?: boolean };
type SharedVirtualRefreshStatus = 'refreshed' | 'not-owned' | 'not-applicable';

export type VirtualModuleLoader = ReturnType<typeof createVirtualModuleLoader>;

export function createVirtualModuleLoader(options: NormalizedModuleFederationOptions) {
  const { shared } = options;
  let config: ViteConfig;

  const refreshLoadRemoteModuleForEnvironment = (id: string, environment: TargetEnvironment) =>
    refreshRemoteModuleForEnvironment(id, options, environment);

  const refreshPreBuildModuleForEnvironment = (
    id: string,
    environment: TargetEnvironment
  ): SharedVirtualRefreshStatus => {
    const pkg = getCachedPreBuildPkg(id);
    if (!pkg) return 'not-applicable';
    const key = findSharedKey(pkg, shared);
    if (!key) return 'not-applicable';
    const requestedModule = VirtualModule.findById(id);
    const ownedModule = VirtualModule.findById(getPreBuildLibImportId(pkg, options));
    if (!requestedModule || requestedModule !== ownedModule) return 'not-owned';
    writePreBuildLibPath(pkg, shared[key], options, environment.exportConditions);
    return 'refreshed';
  };

  const refreshLoadShareModuleForEnvironment = (
    id: string,
    environment: TargetEnvironment,
    importFalseExportUsage?: ReturnType<typeof getSharedExportUsage>
  ): SharedVirtualRefreshStatus => {
    const pkg = getCachedLoadSharePkg(id);
    if (!pkg) return 'not-applicable';
    const key = findSharedKey(pkg, shared);
    if (!key) return 'not-applicable';
    const requestedModule = VirtualModule.findById(id);
    const ownedModule = VirtualModule.findById(getLoadShareModulePath(pkg, options));
    if (!requestedModule || requestedModule !== ownedModule) return 'not-owned';
    writeLoadShareModule(pkg, shared[key], options, environment, importFalseExportUsage);
    return 'refreshed';
  };

  const materializeLoadShare = (id: string) =>
    materializeCachedLoadShareModule({
      id,
      shared: options.shared,
      environment: getClientEnvironment(config, config.command),
      findSharedKey,
      addUsedShares: (pkg) => addUsedShares(pkg, options),
      writeLocalSharedImportMap: () => writeLocalSharedImportMap(options),
      federationOptions: options,
    });

  return {
    setResolvedConfig(resolvedConfig: ViteConfig) {
      config = resolvedConfig;
    },
    get isSsrBuild() {
      return isSsrBuild(config);
    },
    getEnvironment: (context: HookContext, loadOptions?: LoadHookOptions) =>
      getTargetEnvironment(config, context, loadOptions),
    refreshLoadRemoteModuleForEnvironment,
    refreshPreBuildModuleForEnvironment,
    refreshLoadShareModuleForEnvironment,
    materializeLoadShare,
  };
}
