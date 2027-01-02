/**
 * Assembles the plugins that make up module federation.
 *
 * Every plugin has one purpose, described at the top of its file. They are grouped by what they
 * work on, and the order matters: Vite runs the same hook of all plugins in this order, so for
 * example the modules that federation generates have to exist before a scan can register a share in
 * them.
 */
import addEntry from './plugins/pluginAddEntry';
import pluginBundledDev from './plugins/pluginBundledDev';
import { checkAliasConflicts } from './plugins/pluginCheckAliasConflicts';
import pluginChunkImportMap from './plugins/pluginChunkImportMap';
import pluginConfiguredRemotes from './plugins/pluginConfiguredRemotes';
import pluginConfiguredShares from './plugins/pluginConfiguredShares';
import pluginDevRemoteHmr from './plugins/pluginDevRemoteHmr';
import pluginEntryScan from './plugins/pluginEntryScan';
import pluginEsmShims from './plugins/pluginEsmShims';
import pluginExternalRuntimeCore from './plugins/pluginExternalRuntimeCore';
import pluginFederationChunks from './plugins/pluginFederationChunks';
import pluginFederationRuntime from './plugins/pluginFederationRuntime';
import pluginFixPreload from './plugins/pluginFixPreload';
import { pluginHostProvidesAllSharedHost } from './plugins/pluginHostProvidesAllSharedHost';
import { pluginHostProvidesAllSharedRemote } from './plugins/pluginHostProvidesAllSharedRemote';
import pluginIgnoreGeneratedFiles from './plugins/pluginIgnoreGeneratedFiles';
import { pluginEarlyInit, pluginInitVirtualModules } from './plugins/pluginInitVirtualModules';
import pluginLazyConsumeOnlyShares from './plugins/pluginLazyConsumeOnlyShares';
import pluginLocalRemotes from './plugins/pluginLocalRemotes';
import pluginManifest from './plugins/pluginMFManifest';
import pluginModuleParseEnd, {
  createModuleParseController,
  getSharedRequireSignal,
} from './plugins/pluginModuleParseEnd';
import pluginModulePreload from './plugins/pluginModulePreload';
import pluginNativeEntryScan, { type NativeEntryScan } from './plugins/pluginNativeEntryScan';
import pluginNitro from './plugins/pluginNitro';
import pluginNormalizeEntryChunks from './plugins/pluginNormalizeEntryChunks';
import pluginNormalizeOptimizeDeps from './plugins/pluginNormalizeOptimizeDeps';
import pluginOptimizeShared from './plugins/pluginOptimizeShared';
import pluginProxyRemoteEntry from './plugins/pluginProxyRemoteEntry';
import pluginProxyRemotes from './plugins/pluginProxyRemotes';
import { proxySharedModule } from './plugins/pluginProxySharedModule_preBuild';
import pluginRecoverOptimizedShares from './plugins/pluginRecoverOptimizedShares';
import pluginRemoteEntryCssHash from './plugins/pluginRemoteEntryCssHash';
import { pluginRemoteNamedExports } from './plugins/pluginRemoteNamedExports';
import pluginRuntimeDefines from './plugins/pluginRuntimeDefines';
import pluginSharePreloads from './plugins/pluginSharePreloads';
import pluginSsrEntryLoader from './plugins/pluginSsrEntryLoader';
import { pluginSSRRemoteEntry } from './plugins/pluginSSRRemoteEntry';
import pluginSsrRuntimeInit from './plugins/pluginSsrRuntimeInit';
import pluginUntangleShareChunks from './plugins/pluginUntangleShareChunks';
import pluginVarRemoteEntry from './plugins/pluginVarRemoteEntry';
import { pluginVinextReactServerAlias, pluginVinextRscPreload } from './plugins/pluginVinext';
import pluginVirtualModules from './plugins/pluginVirtualModules';
import aliasToArrayPlugin from './utils/aliasToArrayPlugin';
import { applyExternalRuntimeExperiments } from './utils/externalRuntimeExperiments';
import { getIgnoredOptionWarning } from './utils/hostProvidesAllShared';
import { createModuleFederationError, mfWarn } from './utils/logger';
import type {
  ModuleFederationOptions,
  NormalizedModuleFederationOptions,
  PluginExperimentsOptions,
  PluginManifestOptions,
  SsrEntryLoaderConfig,
  SsrEntryLoaderStrategy,
  TreeShakingConfig,
} from './utils/normalizeModuleFederationOptions';
import {
  hasRemotes,
  hasShared,
  isRemoteContainer,
  normalizeModuleFederationOptions,
} from './utils/normalizeModuleFederationOptions';
import { bindPluginsToScope } from './utils/containerScope';
import type { VitePlugin } from './utils/viteTypes';
import { getHostAutoInitPath, getRemoteEntryId } from './virtualModules';
import { createParseBarrierFilter } from './virtualModules/parseBarrierFilter';
import { getVirtualExposesId } from './virtualModules/virtualExposes';
import { createVirtualModuleLoader } from './virtualModules/virtualModuleLoader';

/** Dynamic remote type hints are a runtime plugin; hostProvidesAllShared has no runtime. */
function withoutDynamicRemoteTypeHints(
  options: NormalizedModuleFederationOptions
): NormalizedModuleFederationOptions {
  if (options.dev === false) return options;
  const dev = options.dev === true || options.dev === undefined ? {} : options.dev;
  return { ...options, dev: { ...dev, disableDynamicRemoteTypeHints: true } };
}

function loadPluginDts(options: NormalizedModuleFederationOptions): Promise<VitePlugin[]>[] {
  if (options.dts === false) {
    return [];
  }

  return [import('./plugins/pluginDts').then(({ default: pluginDts }) => pluginDts(options))];
}

function federation(mfUserOptions: ModuleFederationOptions): any[] {
  // Federation is a no-op under test runners; set `MFE_VITE_NO_TEST_ENV_CHECK=true` to load it.
  if (
    process.env.MFE_VITE_NO_TEST_ENV_CHECK !== 'true' &&
    (process.env.NODE_ENV === 'test' ||
      process.env.VITEST != null ||
      process.env.JEST_WORKER_ID != null)
  ) {
    return [];
  }
  const options = normalizeModuleFederationOptions(mfUserOptions);
  if (!options.name) throw createModuleFederationError('name is required');
  // hostProvidesAllShared never touches the runtime pipeline below: a container with
  // exposes is built as a remote, any other container as the host that owns the import map.
  if (options.experiments.hostProvidesAllShared) {
    const ignored = getIgnoredOptionWarning(mfUserOptions);
    if (ignored) mfWarn(ignored);
    const container = isRemoteContainer(options)
      ? pluginHostProvidesAllSharedRemote(options)
      : pluginHostProvidesAllSharedHost(options);
    return [container, ...loadPluginDts(withoutDynamicRemoteTypeHints(options))];
  }
  applyExternalRuntimeExperiments(options);

  const { shared, filename, hostInitInjectLocation } = options;

  const remoteEntryId = getRemoteEntryId(options);
  const virtualExposesId = getVirtualExposesId(options);
  const loader = createVirtualModuleLoader(options);
  const nativeEntryScan: NativeEntryScan = {};
  const moduleParseController = createModuleParseController();

  return bindPluginsToScope([
    // Serve the modules that federation generates.
    pluginVirtualModules(options, loader, moduleParseController),
    pluginRecoverOptimizedShares(options, loader),
    ...(options.experiments.externalRuntime ? [pluginExternalRuntimeCore()] : []),
    ...(options.experiments.rolldownNativeScan && (hasShared(options) || hasRemotes(options))
      ? [pluginNativeEntryScan(options, nativeEntryScan)]
      : []),

    // Create these modules and register the remotes and shares in them.
    pluginIgnoreGeneratedFiles(options),
    pluginEarlyInit(options),
    pluginConfiguredRemotes(options),
    pluginEntryScan(options, nativeEntryScan),
    pluginOptimizeShared(options),
    pluginConfiguredShares(options),
    pluginSsrEntryLoader(options),
    ...pluginVinextReactServerAlias(),
    pluginInitVirtualModules(options, loader),

    // Prepare the Vite config and the dev server.
    aliasToArrayPlugin,
    checkAliasConflicts({ shared }),
    pluginNormalizeOptimizeDeps(options),
    ...loadPluginDts(options),
    ...pluginLocalRemotes(options, mfUserOptions.experiments?.localRemotes),
    pluginDevRemoteHmr(options),

    // Add the entries: the remote entry, the start of the host, and the exposes.
    pluginNormalizeEntryChunks(),
    ...addEntry({
      entryName: 'remoteEntry',
      entryPath: remoteEntryId,
      fileName: filename,
      usesOutputFileNames: !mfUserOptions.filename && !isRemoteContainer(options),
      federationOptions: options,
    }),
    ...addEntry({
      entryName: 'hostInit',
      entryPath: () => getHostAutoInitPath(options),
      inject: hostInitInjectLocation,
      forceClientInjected: isRemoteContainer(options),
      skipTransformFor: Object.values(options.exposes).map((expose) => expose.import),
      federationOptions: options,
    }),
    pluginProxyRemoteEntry({
      options,
      remoteEntryId,
      virtualExposesId,
      getParsePromise: () => moduleParseController.parsePromise,
    }),
    ...pluginRemoteEntryCssHash(options),

    // Connect imports in the app to remotes and shares.
    pluginSharePreloads(options),
    pluginProxyRemotes(options),
    pluginRemoteNamedExports(options),
    ...pluginModuleParseEnd(
      createParseBarrierFilter(options),
      {
        moduleParseTimeout: options.moduleParseTimeout,
        moduleParseIdleTimeout: options.moduleParseIdleTimeout,
        exposedModuleImports: Object.values(options.exposes).map((expose) => expose.import),
      },
      moduleParseController
    ),
    ...proxySharedModule({
      shared,
      federationOptions: options,
      getParsePromise: () => moduleParseController.parsePromise,
      onConsumeOnlyRequire: (source) =>
        getSharedRequireSignal(moduleParseController, source).resolve(),
    }),
    pluginLazyConsumeOnlyShares(options),

    // Shape the output of a build.
    pluginModulePreload(options),
    pluginFederationChunks(options),
    pluginEsmShims(options, loader, moduleParseController),
    pluginUntangleShareChunks(),

    // Set up the federation runtime.
    pluginFederationRuntime(options),
    ...pluginBundledDev(options),
    pluginRuntimeDefines(options),
    pluginNitro(),

    // Write additional files, and finish the output.
    ...pluginManifest(options),
    ...pluginSSRRemoteEntry(options),
    ...pluginSsrRuntimeInit(options),
    ...pluginVarRemoteEntry(options),
    pluginVinextRscPreload(),
    ...pluginFixPreload(options),
    ...pluginChunkImportMap(options),
  ] satisfies Array<
    Promise<VitePlugin[]> | (VitePlugin & { _options?: NormalizedModuleFederationOptions })
  >);
}

function createModuleFederationConfig<T extends ModuleFederationOptions>(options: T): T {
  return options;
}

export {
  createModuleFederationConfig,
  federation,
  type ModuleFederationOptions,
  type PluginExperimentsOptions,
  type PluginManifestOptions,
  type SsrEntryLoaderConfig,
  type SsrEntryLoaderStrategy,
  type TreeShakingConfig,
};
