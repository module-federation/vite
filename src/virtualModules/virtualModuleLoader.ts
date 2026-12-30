/**
 * Brings generated modules up to date right before a `load` hook returns them.
 *
 * The code of a share or remote wrapper depends on the environment that asks for it: its export
 * conditions, its extensions, and whether it is a server. The loader keeps what it needs from the
 * Vite config and rewrites the wrapper for that environment.
 */
import type { SSRTarget } from 'vite';
import { findSharedKey } from '../utils/sharedKeyMatcher';
import { getSharedExportConditions } from '../utils/sharedExportConditions';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import { getSharedExportUsage } from '../utils/treeShaking';
import { isServerEnvironment, type MfCommand } from '../utils/ssrCapabilities';
import VirtualModule from '../utils/VirtualModule';
import { refreshRemoteModuleForEnvironment, writeLocalSharedImportMap } from '.';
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
  let command: MfCommand;
  let isSsrBuild = false;
  let isProduction = false;
  let rootResolveConditions: string[] | undefined;
  let ssrResolveConditions: string[] | undefined;
  let ssrTarget: SSRTarget = 'node';

  const getLoadHookExportConditions = (context: HookContext, loadOptions?: LoadHookOptions) => {
    const environment = context.environment;
    const isSsr =
      loadOptions?.ssr === true ||
      isSsrBuild ||
      isServerEnvironment(environment?.name, environment?.config);
    return getSharedExportConditions({
      environmentConditions: environment?.config?.resolve?.conditions,
      isProduction: environment?.config?.isProduction ?? isProduction,
      isSsr,
      rootConditions: rootResolveConditions,
      ssrConditions: ssrResolveConditions,
      ssrTarget,
    });
  };

  const refreshLoadRemoteModuleForEnvironment = (
    id: string,
    context: HookContext,
    loadOptions?: LoadHookOptions
  ) =>
    refreshRemoteModuleForEnvironment(
      id,
      options,
      getLoadHookExportConditions(context, loadOptions)
    );

  const refreshPreBuildModuleForEnvironment = (
    id: string,
    context: HookContext,
    loadOptions?: LoadHookOptions
  ): SharedVirtualRefreshStatus => {
    const pkg = getCachedPreBuildPkg(id);
    if (!pkg) return 'not-applicable';
    const key = findSharedKey(pkg, shared);
    if (!key) return 'not-applicable';
    const requestedModule = VirtualModule.findById(id);
    const ownedModule = VirtualModule.findById(getPreBuildLibImportId(pkg, options));
    if (!requestedModule || requestedModule !== ownedModule) return 'not-owned';
    writePreBuildLibPath(
      pkg,
      shared[key],
      options,
      getLoadHookExportConditions(context, loadOptions)
    );
    return 'refreshed';
  };

  const refreshLoadShareModuleForEnvironment = (
    id: string,
    context: HookContext,
    loadOptions?: LoadHookOptions,
    importFalseExportUsage?: ReturnType<typeof getSharedExportUsage>
  ): SharedVirtualRefreshStatus => {
    const pkg = getCachedLoadSharePkg(id);
    if (!pkg) return 'not-applicable';
    const key = findSharedKey(pkg, shared);
    if (!key) return 'not-applicable';
    const requestedModule = VirtualModule.findById(id);
    const ownedModule = VirtualModule.findById(getLoadShareModulePath(pkg, options));
    if (!requestedModule || requestedModule !== ownedModule) return 'not-owned';
    writeLoadShareModule(
      pkg,
      shared[key],
      command,
      options,
      getLoadHookExportConditions(context, loadOptions),
      importFalseExportUsage,
      context.environment?.config?.resolve?.extensions
    );
    return 'refreshed';
  };

  const materializeLoadShare = (id: string) =>
    materializeCachedLoadShareModule({
      id,
      shared: options.shared,
      command,
      findSharedKey,
      addUsedShares: (pkg) => addUsedShares(pkg, options),
      writeLocalSharedImportMap: () => writeLocalSharedImportMap(options),
      federationOptions: options,
    });

  return {
    setCommand(currentCommand: MfCommand) {
      command = currentCommand;
    },
    setResolvedConfig(config: ViteConfig) {
      isSsrBuild = command === 'build' && Boolean(config.build?.ssr);
      rootResolveConditions = config.resolve?.conditions
        ? [...config.resolve.conditions]
        : undefined;
      ssrResolveConditions = config.ssr?.resolve?.conditions
        ? [...config.ssr.resolve.conditions]
        : undefined;
      ssrTarget = config.ssr?.target ?? 'node';
      isProduction = config.isProduction;
    },
    get command() {
      return command;
    },
    get isSsrBuild() {
      return isSsrBuild;
    },
    getLoadHookExportConditions,
    refreshLoadRemoteModuleForEnvironment,
    refreshPreBuildModuleForEnvironment,
    refreshLoadShareModuleForEnvironment,
    materializeLoadShare,
  };
}
