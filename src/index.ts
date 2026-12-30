import { existsSync, readFileSync } from 'fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'module';
import * as path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'url';
import type { AliasOptions, Rolldown, UserConfig, SSRTarget, ViteBuilder } from 'vite';
import { version as viteVersion } from 'vite';
import addEntry, { getBuildInput } from './plugins/pluginAddEntry';
import { checkAliasConflicts } from './plugins/pluginCheckAliasConflicts';
import pluginChunkImportMap from './plugins/pluginChunkImportMap';
import pluginDevRemoteHmr, { shouldIgnoreFile } from './plugins/pluginDevRemoteHmr';
import pluginExternalRuntimeCore from './plugins/pluginExternalRuntimeCore';
import pluginLazyConsumeOnlyShares from './plugins/pluginLazyConsumeOnlyShares';
import pluginLocalRemotes from './plugins/pluginLocalRemotes';
import pluginManifest from './plugins/pluginMFManifest';
import pluginModuleParseEnd, {
  createModuleParseController,
  getConfiguredInputImports,
  getSharedRequireSignal,
} from './plugins/pluginModuleParseEnd';
import pluginProxyRemoteEntry from './plugins/pluginProxyRemoteEntry';
import pluginProxyRemotes from './plugins/pluginProxyRemotes';
import pluginSharePreloads from './plugins/pluginSharePreloads';
import {
  excludeSharedSubDependencies,
  findSharedKey,
  getSharedPackageFromFile,
  isSharedPackageDependency,
  keepsOwnPackageEdge,
  proxySharedModule,
} from './plugins/pluginProxySharedModule_preBuild';
import { pluginRemoteNamedExports } from './plugins/pluginRemoteNamedExports';
import { pluginSSRRemoteEntry } from './plugins/pluginSSRRemoteEntry';
import pluginVarRemoteEntry from './plugins/pluginVarRemoteEntry';
import pluginSsrRuntimeInit from './plugins/pluginSsrRuntimeInit';
import aliasToArrayPlugin from './utils/aliasToArrayPlugin';
import { bindContainerScope } from './utils/containerScope';
import { watchFileEvents } from './utils/devServerHost';
import { escapeRegExp } from './utils/regexEscape';
import { isServerContext } from './utils/remoteConsumerTarget';
import { addBundledPackage } from './utils/shareDependents';
import { collectRemoteDependencies, type RemoteDependencyCache } from './utils/remoteDependencies';
import {
  collectLoadShareProxyChunks,
  collectSystemProxyInfos,
  rewriteEsmProxyConsumers,
  rewriteSystemProxyConsumers,
} from './utils/bundleHelpers';
import { normalizePathForImport } from './utils/buildPaths';
import { readStableNames } from './utils/chunkImportMap';
import { inlineDeferredPrebuildNamespaceHelper } from './utils/deferredPrebuildHelper';
import { sha256 } from './utils/hash';
import { pluginHostProvidesAllSharedHost } from './plugins/pluginHostProvidesAllSharedHost';
import { pluginHostProvidesAllSharedRemote } from './plugins/pluginHostProvidesAllSharedRemote';
import { getIgnoredOptionWarning, isRemoteSpecifier } from './utils/hostProvidesAllShared';
import { createModuleFederationError, mfWarn } from './utils/logger';
import { mapCodeToCodeWithSourcemap } from './utils/mapCodeToCodeWithSourcemap';
import { getSharedExportConditions } from './utils/sharedExportConditions';
import { getSharedRequest, getSharedRuntimeKey } from './utils/sharedKeyMatcher';
import type {
  ModuleFederationOptions,
  NormalizedModuleFederationOptions,
  PluginExperimentsOptions,
  PluginManifestOptions,
  ShareItem,
  SsrEntryLoaderConfig,
  SsrEntryLoaderStrategy,
  TreeShakingConfig,
} from './utils/normalizeModuleFederationOptions';
import {
  hasRemotes,
  hasShared,
  isRemoteContainer,
  normalizeModuleFederationOptions,
  resolveDisableAssetsAnalyze,
  resolveSharedVersions,
} from './utils/normalizeModuleFederationOptions';
import {
  findPackageInDependents,
  getIsRolldown,
  getInstalledPackageEntry,
  getInstalledPackageJson,
  getPackageName,
  getPackageNameFromNodeModulePath,
  hasPackageDependency,
  isFile,
  isPackageExportAvailable,
  resolveImportPath,
  resolveModulePath,
  setPackageDetectionCwd,
  supportsCodeSplittingGroupDebugName,
} from './utils/packageUtils';
import {
  applyRuntimeCapabilityDefines,
  getRuntimeCapabilityConfigurationWarnings,
} from './utils/runtimeCapabilityOptimization';
import { getSharedExportUsage } from './utils/treeShaking';
import {
  getSsrCapabilities,
  isServerEnvironment,
  isSsrConfig,
  SSR_ENTRY_LOADER_SPECIFIER,
  SSR_ONLY_RUNTIME_PLUGINS,
} from './utils/ssrCapabilities';
import { getRuntimePluginSpecifier } from './utils/runtimePluginSpecifier';
import { warnIfReactFamilySharesDiffer } from './utils/reactFamilyCoherence';
import {
  getCommonSharedSubpaths,
  isAssetLikeImport,
  isViteOptimizableEntry,
  removeTrailingSlash,
} from './utils/pathNormalization';
import { findModuleImportDescriptors, getScannableModuleSource } from './utils/htmlEntryUtils';
import {
  ENTRY_SOURCE_EXTENSIONS,
  findRemoteName,
  getEntryAliases,
  getHtmlModuleScripts,
  resolveEntryAlias,
} from './utils/entryScan';
import { type EntryScan, runEntryScan } from './utils/nativeEntryScan';
import VirtualModule, { createViteEncodedIdPrefixRegExp } from './utils/VirtualModule';
import {
  getHostAutoInitPath,
  isOwnedPendingSharesId,
  PENDING_SHARES_TAG,
  refreshPendingShares,
  getRemoteEntryId,
  initVirtualModules,
  LOAD_REMOTE_TAG,
  LOAD_SHARE_TAG,
  PREBUILD_TAG,
  refreshRemoteModuleForEnvironment,
  LOCAL_SHARED_IMPORT_MAP_ID,
  REMOTE_ENTRY_ID,
  setWorkspaceEntryConditions,
  TREE_SHAKING_GRAPH_QUERY,
  TREE_SHAKING_PROVIDER_TAG,
  writeLocalSharedImportMap,
} from './virtualModules';
import { FEDERATION_ID_RE } from './virtualModules/shareTags';
import { getVirtualExposesId } from './virtualModules/virtualExposes';
import {
  addConfiguredShare,
  addUsedShares,
  HOST_AUTO_INIT_TAG,
  isOwnedHostAutoInitId,
  refreshHostAutoInit,
} from './virtualModules/virtualRemoteEntry';
import {
  addUsedRemote,
  ensureUsedRemote,
  markPreloadRemote,
  markStaticRemote,
} from './virtualModules/virtualRemotes';
import { getRuntimeInitStatusImportId } from './virtualModules/virtualRuntimeInitStatus';
import {
  findEagerFallbacksInSharedChunk,
  getSharedChunkName,
  isSharedCacheHelpersId,
} from './virtualModules/loadShareSharedChunk';
import {
  findCurrentLoadShareForStaleOwnerId,
  findOwnSharedModule,
  getCachedLoadSharePkg,
  getCachedPreBuildPkg,
  getLoadShareModulePath,
  getOwnedCachedLoadSharePkg,
  getPreBuildLibImportId,
  invalidateSharedExportInspectionCache,
  isCoalescableLoadShareWrapper,
  markLoadShareWrapperNotCoalescable,
  materializeCachedLoadShareModule,
  prependWorkspaceSingletonSsrImport,
  resetConcreteSharedImportSourceCache,
  writeLoadShareModule,
  writePreBuildLibPath,
} from './virtualModules/virtualShared_preBuild';
import { getFederationScopeKey } from './virtualModules/virtualModuleScope';
import type {
  ChunkingContext,
  CodeBundle,
  CodeChunk,
  CodeSplittingGroup,
  HookContext,
  JsxOptions,
  ModuleInfo,
  Vite7OutputOptions,
  Vite8OutputOptions,
  ViteConfig,
  VitePlugin,
} from './utils/viteTypes';
import type { MfCommand } from './utils/ssrCapabilities';
import type { EntryAlias } from './utils/entryScan';
import type { DefineConfig } from './utils/runtimeCapabilityOptimization';
import type { RuntimePluginEntry } from './utils/runtimePluginSpecifier';

const patchedManualChunks = new WeakMap<Function, { options: NormalizedModuleFederationOptions }>();
// Plugin-created codeSplitting groups, tracked by object identity so a user group
// that happens to share a federation group's name (e.g. `vite-preload-helper`)
// isn't mistaken for one of ours and dropped.
const federationGroups = new WeakSet<object>();

// Chunks that hold the federation runtime, recorded per bundle. Module-level: the
// plugin instance that runs generateBundle is not always the one whose config hook
// installed resolveDependencies (`builder.sharedPlugins`).
const federationRuntimeChunkFiles = new Set<string>();
const FEDERATION_RUNTIME_MODULE_ID_RE =
  /[\\/]@module-federation[\\/](?:runtime|runtime-core|runtime-tools|sdk|error-codes)[\\/]/;

// Rolldown injects the `__vite_preload` helper as a special runtime module and,
// left to automatic chunking, hoists it into whichever loadShare chunk first uses
// it. When that shared singleton's source statically imports another shared
// singleton, the resulting cross-loadShare static import closes a top-level-await
// cycle and the host deadlocks on bootstrap. Isolate the helper into its own
// dependency-free, TLA-free chunk so no loadShare chunk imports it from a sibling.
const PRELOAD_HELPER_CHUNK = 'vite-preload-helper';
// Matches Rolldown's injected helper module id (`\0vite/preload-helper.js`).
// Anchored on the `vite/` segment so a user module merely named "preload-helper"
// isn't pulled into this chunk; the leading virtual-module NUL is optional.
const PRELOAD_HELPER_TEST = /\0?vite\/preload-helper/;

type FederationChunkReachability = {
  hasBootstrap: boolean;
  fallbackRoots: string[];
  hasNonFederationRoot: boolean;
};

function safeGetChunkModuleInfo(graph: ChunkingContext | undefined, id: string): ModuleInfo | null {
  if (typeof graph?.getModuleInfo !== 'function') return null;
  try {
    return graph.getModuleInfo(id);
  } catch {
    // Rolldown 1.2.0 throws for some internal ids.
    return null;
  }
}

function isFederationBootstrapModule(id: string, runtimeInitId: string): boolean {
  return (
    id.includes(REMOTE_ENTRY_ID) ||
    id.includes('virtual:mf-exposes') ||
    id.includes(HOST_AUTO_INIT_TAG) ||
    id.includes(PENDING_SHARES_TAG) ||
    id.includes(LOCAL_SHARED_IMPORT_MAP_ID) ||
    id.includes(runtimeInitId) ||
    id.includes('__mf_v__runtimeInit__mf_v__') ||
    isSharedCacheHelpersId(id) ||
    id.includes(LOAD_SHARE_TAG) ||
    id.includes(LOAD_REMOTE_TAG)
  );
}

function isFederationFallbackDynamicImporter(importer: string): boolean {
  return importer.includes(LOCAL_SHARED_IMPORT_MAP_ID) || importer.includes(LOAD_SHARE_TAG);
}

function hashChunkKey(key: string): string {
  return sha256(key).slice(0, 8);
}

function getFederationReachability(
  id: string,
  graph: ChunkingContext,
  runtimeInitId: string,
  cache: Map<string, FederationChunkReachability>
): FederationChunkReachability {
  const existing = cache.get(id);
  if (existing) return existing;

  let hasBootstrap = false;
  let hasNonFederationRoot = false;
  const fallbackRoots = new Set<string>();
  const visited = new Set<string>();
  const stack = [id] satisfies string[];

  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);

    if (cur !== id) {
      const cached = cache.get(cur);
      if (cached) {
        if (cached.hasBootstrap) hasBootstrap = true;
        if (cached.hasNonFederationRoot) hasNonFederationRoot = true;
        for (const root of cached.fallbackRoots) fallbackRoots.add(root);
        continue;
      }
    }

    // A wrapper may import its fallback statically (host without exposes,
    // non-singleton share). That fallback still belongs to the share, not to the
    // runtime: in `mf-runtime` it would close a cycle with the wrapper chunk.
    if (cur.includes(LOAD_SHARE_TAG)) continue;
    if (isFederationBootstrapModule(cur, runtimeInitId)) {
      hasBootstrap = true;
      continue;
    }

    const info = safeGetChunkModuleInfo(graph, cur);
    if (
      cur.includes(PREBUILD_TAG) ||
      cur.includes(TREE_SHAKING_PROVIDER_TAG) ||
      info?.dynamicImporters?.some(isFederationFallbackDynamicImporter)
    ) {
      fallbackRoots.add(cur);
    }

    const importers = info?.importers ?? [];
    const hasNonFedDynamic = Boolean(
      info?.dynamicImporters?.some((imp) => !isFederationFallbackDynamicImporter(imp))
    );
    const hasImplicit = Boolean(info?.implicitlyLoadedAfterOneOf?.length);
    if (info?.isEntry || hasNonFedDynamic || hasImplicit || (!info && cur !== id)) {
      hasNonFederationRoot = true;
    }

    for (const importer of importers) {
      if (!visited.has(importer)) {
        stack.push(importer);
      }
    }
  }

  const result = {
    hasBootstrap,
    fallbackRoots: [...fallbackRoots].sort(),
    hasNonFederationRoot,
  } satisfies FederationChunkReachability;
  cache.set(id, result);
  return result;
}

// Keep modules statically required by the federation runtime or any shared
// fallback out of user vendor chunks. Otherwise loading the runtime or a share
// fallback during init evaluates unrelated vendor libraries before loadShare
// bindings are populated.
function getFederationDependencyChunkName(
  id: string,
  graph: ChunkingContext | undefined,
  runtimeInitId: string,
  cache: Map<string, FederationChunkReachability>
): string | null {
  if (typeof graph?.getModuleInfo !== 'function') return null;
  if (isFederationBootstrapModule(id, runtimeInitId)) return null;

  const { hasBootstrap, fallbackRoots, hasNonFederationRoot } = getFederationReachability(
    id,
    graph,
    runtimeInitId,
    cache
  );

  if (hasBootstrap) {
    return 'mf-runtime';
  }
  if (fallbackRoots.length === 0) {
    return null;
  }
  if (hasNonFederationRoot) {
    return `mf-shared-deps-${hashChunkKey(fallbackRoots.join('\0'))}`;
  }
  if (fallbackRoots.length === 1) {
    const match = fallbackRoots[0].match(/([^/\\]+__prebuild__[^/\\]+)/);
    return match
      ? match[1]
          .replace(/^\0+/, '')
          .replace(/\.js$/, '')
          .replace(/[^a-zA-Z0-9._-]/g, '_')
      : `${PREBUILD_TAG}${hashChunkKey(fallbackRoots[0])}`;
  }
  return `${PREBUILD_TAG}shared-${hashChunkKey(fallbackRoots.join('\0'))}`;
}

// Federation groups must always outrank user-provided codeSplitting groups so a
// user group can never capture a runtimeInit/loadShare wrapper or the preload
// helper (Rolldown assigns each module to the highest-priority matching group).
// User group priorities are clamped below this value.
const MF_GROUP_PRIORITY = 1_000_000;
const USER_GROUP_MAX_PRIORITY = MF_GROUP_PRIORITY - 1;

function getBundledDevHtmlPreambleChunk(id: string, ctx: ChunkingContext): string | null {
  return safeGetChunkModuleInfo(ctx, id)?.importers?.some((importer) =>
    importer.includes('?html-proxy')
  )
    ? 'mf-html-preamble'
    : null;
}

type ViteWatchOptions = NonNullable<NonNullable<UserConfig['server']>['watch']>;
type ViteWatchConfig = ViteWatchOptions | boolean | null | undefined;

function normalizeVinextRscPreloadHints(code: string): string {
  return code
    .replace(/(:HL\[[^\]\n]*?,)"stylesheet"/g, '$1"style"')
    .replace(/(:HL\[[^\]\n]*?,)\\"stylesheet\\"/g, '$1\\"style\\"');
}

function ignoreFederationGeneratedFiles(
  config: UserConfig,
  options: NormalizedModuleFederationOptions
): void {
  config.server ??= {};
  const watch = config.server.watch as ViteWatchConfig;

  if (watch === false || watch === null) {
    return;
  }

  const watchOptions = watch === true || watch === undefined ? {} : watch;
  config.server.watch = watchOptions;

  const federationIgnore = (file: string) => shouldIgnoreFile(file, options);
  const ignored = watchOptions.ignored;
  if (!ignored) {
    watchOptions.ignored = federationIgnore;
    return;
  }
  if (Array.isArray(ignored)) {
    ignored.push(federationIgnore);
    return;
  }
  watchOptions.ignored = [ignored, federationIgnore];
}

function isSharedResolverInternalImporter(importer: string | undefined): boolean {
  return !!importer && (importer.includes(LOAD_SHARE_TAG) || importer.includes('__prebuild__'));
}

function isCommonJsImporter(importer: string | undefined): boolean {
  return !!importer && (importer.endsWith('.cjs') || importer.includes('/cjs/'));
}

function isReactDomSelfReference(source: string, importer: string | undefined): boolean {
  return source === 'react-dom' && getPackageNameFromNodeModulePath(importer ?? '') === 'react-dom';
}

type OutputNameOptions = Pick<
  Vite8OutputOptions,
  'entryFileNames' | 'chunkFileNames' | 'assetFileNames'
>;
type EnvironmentWithRolldownOptions = ViteBuilder['environments'][string] & {
  getRolldownOptions?: () => Rolldown.RolldownOptions | Promise<Rolldown.RolldownOptions>;
};
type ModulePreloadResolveContext = { hostId: string; hostType: 'html' | 'js' };
function isOutputChunk(chunk: CodeBundle[string]): chunk is CodeChunk {
  return chunk.type === 'chunk';
}

function appendResolveAlias(config: UserConfig, alias: EntryAlias): void {
  const resolve = (config.resolve ??= {});
  const existingAlias = resolve.alias;
  if (!existingAlias) {
    resolve.alias = [alias];
    return;
  }
  if (Array.isArray(existingAlias)) {
    existingAlias.push(alias);
    return;
  }
  resolve.alias = [
    ...Object.entries(existingAlias).map(([find, replacement]) => ({ find, replacement })),
    alias,
  ];
}

// `<dir>/index.js` runtime entry, captured as (directory, extension) so the
// sibling `helpers` module can be addressed with the same extension.
const RUNTIME_INDEX_ENTRY_RE = /^(.*[\\/])index(\.[cm]?js)$/;
const TRAILING_SLASH_RE = /\/$/;

function getRuntimeHelpersImplementation(runtimeImplementation: string): string {
  const indexEntryMatch = RUNTIME_INDEX_ENTRY_RE.exec(runtimeImplementation);
  if (indexEntryMatch) {
    return normalizePathForImport(`${indexEntryMatch[1]}helpers${indexEntryMatch[2]}`);
  }

  const extension = path.extname(runtimeImplementation);
  if (extension) {
    return normalizePathForImport(
      path.join(path.dirname(runtimeImplementation), `helpers${extension}`)
    );
  }

  if (path.isAbsolute(runtimeImplementation) || runtimeImplementation.startsWith('.')) {
    return normalizePathForImport(path.join(runtimeImplementation, 'helpers'));
  }

  return `${runtimeImplementation.replace(TRAILING_SLASH_RE, '')}/helpers`;
}

const UNSAFE_JS_SOURCE_CHAR_MAP: Record<string, string> = {
  '<': '\\u003C',
  '>': '\\u003E',
  '/': '\\u002F',
  '\\': '\\\\',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
  '\0': '\\0',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

function escapeUnsafeJsSourceChars(str: string): string {
  return str.replace(/[<>/\\\b\f\n\r\t\0\u2028\u2029]/g, (char) => {
    return UNSAFE_JS_SOURCE_CHAR_MAP[char] ?? char;
  });
}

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

// Returns false for subpaths that either aren't exported by the installed
// package (e.g. react/compiler-runtime on React 18) or resolve to a file
// Vite's optimizer refuses to bundle (e.g. raw .tsx source), so callers can
// exclude them from Vite's dep optimizer instead of letting Vite silently
// drop them with a "Cannot optimize dependency" warning every dev start.
function canResolveSharedSubpath(subpath: string, projectRoot: string): boolean {
  try {
    return isViteOptimizableEntry(
      resolveModulePath(subpath, path.join(projectRoot, 'package.json'))
    );
  } catch (error) {
    // An ESM-only package (an `exports` map with no CommonJS `require`/`default`
    // condition) makes Node's require.resolve throw ERR_PACKAGE_PATH_NOT_EXPORTED even
    // though Vite's own resolver can resolve it. Excluding such a package from dependency
    // optimization serves its raw CommonJS sub-dependencies to the browser in dev, which
    // blanks the app. Resolve its import target and let Vite pre-bundle it (and its
    // transitive CJS deps) with interop when the target is optimizable.
    //
    // Only apply this to a package's main entry (a bare specifier). A *subpath* can throw
    // the same code simply because it isn't exported at all (e.g. react/compiler-runtime
    // on React versions that predate it), which genuinely cannot be optimized and must
    // stay excluded. https://github.com/module-federation/vite/issues/974
    if (
      (error as NodeJS.ErrnoException)?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' &&
      !isBarePackageSubpath(subpath)
    ) {
      const entry = resolveViteImportPackageEntry(subpath, projectRoot);
      return entry !== undefined && existsSync(entry) && isViteOptimizableEntry(entry);
    }
    return false;
  }
}

// A share only a dependency installs is pre-bundled through it, e.g. `ui > react-i18next`.
function getSharedIncludeEntry(subpath: string, projectRoot: string): string | undefined {
  if (canResolveSharedSubpath(subpath, projectRoot)) return subpath;
  const dependent = findPackageInDependents(getPackageName(subpath), projectRoot);
  if (dependent && canResolveSharedSubpath(subpath, dependent.dependentDir)) {
    return [...dependent.chain, subpath].join(' > ');
  }
  return undefined;
}

const VITE_DEV_IMPORT_CONDITIONS = new Set([
  'browser',
  'development',
  'import',
  'module',
  'default',
]);

function resolveConditionalExportTarget(target: unknown): string | undefined {
  if (typeof target === 'string') return target;
  if (Array.isArray(target)) {
    for (const candidate of target) {
      const resolved = resolveConditionalExportTarget(candidate);
      if (resolved) return resolved;
    }
    return undefined;
  }
  if (!target || typeof target !== 'object') return undefined;

  for (const [condition, candidate] of Object.entries(target)) {
    if (!VITE_DEV_IMPORT_CONDITIONS.has(condition)) continue;
    const resolved = resolveConditionalExportTarget(candidate);
    if (resolved) return resolved;
  }
  return undefined;
}

function resolveViteImportPackageEntry(
  packageName: string,
  projectRoot: string
): string | undefined {
  const installed = getInstalledPackageJson(packageName, { cwd: projectRoot });
  if (!installed) return undefined;

  const exportsField = installed.packageJson.exports;
  let rootExport: unknown = exportsField;
  if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const exportsRecord = exportsField as Record<string, unknown>;
    if (Object.keys(exportsRecord).some((key) => key.startsWith('.'))) {
      rootExport = exportsRecord['.'];
    }
  }

  const target = resolveConditionalExportTarget(rootExport);
  if (!target?.startsWith('./')) return undefined;
  const resolved = path.resolve(installed.dir, target);
  const relative = path.relative(installed.dir, resolved);
  if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  return resolved;
}

// True when `specifier` addresses a subpath of a package (e.g. `react/compiler-runtime`)
// rather than its main entry (e.g. `react` or `@scope/pkg`).
function isBarePackageSubpath(specifier: string): boolean {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.length > 2 : segments.length > 1;
}

/**
 * Vite's dependency scanner cannot see through the virtual loadShare modules
 * generated for shared packages. As a result, dependencies of a linked/shared
 * package may be discovered one request at a time and each discovery starts a
 * new optimizer pass. Seed the optimizer with the complete dependency graph
 * before the first request instead.
 *
 * Vite then resolves the package's own dependency graph using its normal
 * scanner, preserving package and peer-dependency resolution semantics.
 */
function collectLinkedSharedEntries(
  shared: NormalizedModuleFederationOptions['shared'],
  projectRoot: string,
  exposes: NormalizedModuleFederationOptions['exposes']
): string[] {
  const additions = new Set<string>();

  for (const [packageName, share] of Object.entries(shared)) {
    if (share.shareConfig.import === false) continue;
    const configuredImport = share.shareConfig.import;
    if (typeof configuredImport === 'string') {
      const entry = path.isAbsolute(configuredImport)
        ? configuredImport
        : path.resolve(projectRoot, configuredImport);
      if (existsSync(entry) && !entry.replaceAll('\\', '/').includes('/node_modules/')) {
        additions.add(entry);
        continue;
      }
    }
    const installed = getInstalledPackageJson(packageName, { cwd: projectRoot });
    if (!installed || installed.dir.replaceAll('\\', '/').includes('/node_modules/')) continue;
    const entry = getInstalledPackageEntry(packageName, { cwd: projectRoot });
    if (entry && existsSync(entry)) additions.add(entry);
  }

  for (const expose of Object.values(exposes)) {
    const source = expose.import;
    if (source.startsWith('.') || path.isAbsolute(source)) {
      const entry = path.resolve(projectRoot, source);
      if (existsSync(entry)) additions.add(entry);
    }
  }

  return [...additions];
}

// React Router's build plugin appends a synthetic `?__react-router-build-client-route`
// (or `?route-chunk=<name>` with `splitRouteModules`) entry per route that isn't a real
// module on disk, so it must be excluded before this scan tries to read it as a source file.
function isReactRouterBuildClientRouteInput(entry: string): boolean {
  return /[?&](?:__react-router-build-client-route(?:[=&]|$)|route-chunk=)/.test(entry);
}

/**
 * Files whose JSX the compiler rewrites to an automatic-runtime import.
 * Vite only applies the JSX transform to these extensions by default.
 */
const JSX_SOURCE_EXTENSIONS = ['.jsx', '.tsx'];

function getAutomaticJsxRuntime(config: ViteConfig): string | undefined {
  const transforms: Array<JsxOptions | false | undefined> = [config.oxc, config.esbuild];
  for (const transform of transforms) {
    if (!transform || typeof transform !== 'object') continue;
    const jsx = transform.jsx;
    const runtime = typeof jsx === 'object' ? jsx.runtime : jsx;
    if (runtime && runtime !== 'automatic') return undefined;
    if (runtime !== 'automatic') continue;
    const importSource =
      (typeof jsx === 'object' ? jsx.importSource : undefined) ??
      transform.jsxImportSource ??
      'react';
    const development =
      (typeof jsx === 'object' ? jsx.development : undefined) ?? transform.jsxDev ?? true;
    return `${importSource}/${development ? 'jsx-dev-runtime' : 'jsx-runtime'}`;
  }
  return undefined;
}

function registerEntryImports(
  options: NormalizedModuleFederationOptions,
  projectRoot: string,
  recordShared = true,
  entryFiles: string[] = [],
  alias: AliasOptions = []
): boolean {
  const root = path.resolve(projectRoot);
  const aliases = getEntryAliases(alias);
  const pending: Array<{ file: string; preloadRemotes: boolean }> = [];
  const visited = new Map<string, boolean>();
  let hasJsxSource = false;
  const enqueue = (
    request: string,
    importer = path.join(root, 'index.html'),
    preloadRemotes = false
  ) => {
    const cleanRequest = request.replace(/[?#].*$/, '');
    // Entry modules reached through `resolve.alias` (`@/app`) belong to the startup graph too (#1599).
    const aliased = resolveEntryAlias(cleanRequest, aliases, root);
    if (
      !aliased &&
      !cleanRequest.startsWith('.') &&
      !cleanRequest.startsWith('/') &&
      !path.isAbsolute(cleanRequest)
    )
      return;
    const base =
      aliased ??
      (cleanRequest.startsWith('/')
        ? path.resolve(root, `.${cleanRequest}`)
        : path.resolve(path.dirname(importer), cleanRequest));
    const relative = path.relative(root, base);
    if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
    const candidates = [
      base,
      ...ENTRY_SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`),
      ...ENTRY_SOURCE_EXTENSIONS.map((extension) => path.join(base, `index${extension}`)),
    ];
    const file = candidates.find(isFile);
    if (file && (!visited.has(file) || (preloadRemotes && !visited.get(file)))) {
      pending.push({ file, preloadRemotes });
    }
  };

  const htmlEntries = entryFiles.filter((file) => file.endsWith('.html'));
  const htmlEntryPaths = htmlEntries.length
    ? htmlEntries
    : entryFiles.length === 0
      ? [path.join(root, 'index.html')]
      : [];
  for (const htmlEntry of htmlEntryPaths) {
    for (const src of getHtmlModuleScripts(htmlEntry)) enqueue(src, htmlEntry, true);
  }
  for (const entry of entryFiles.filter((file) => !file.endsWith('.html'))) {
    const relativeEntry = path.relative(root, entry);
    enqueue(
      relativeEntry.startsWith('.') ? relativeEntry : `./${relativeEntry}`,
      path.join(root, 'index.html'),
      true
    );
  }
  if (recordShared) {
    for (const expose of Object.values(options.exposes)) enqueue(expose.import);
  }

  while (pending.length) {
    const { file, preloadRemotes } = pending.pop()!;
    if (visited.get(file) || (visited.has(file) && !preloadRemotes)) continue;
    visited.set(file, preloadRemotes);
    const code = getScannableModuleSource(file, readFileSync(file, 'utf8'));
    if (JSX_SOURCE_EXTENSIONS.some((extension) => file.endsWith(extension))) hasJsxSource = true;
    for (const { source: request, kind, typeOnly } of findModuleImportDescriptors(code)) {
      const isStatic = kind === 'static' && !typeOnly;
      const remoteKey =
        preloadRemotes && isStatic && request
          ? findRemoteName(request, Object.keys(options.remotes))
          : undefined;
      const sharedKey = !typeOnly && request && findSharedKey(request, options.shared);
      if (remoteKey) {
        registerPreloadedRemote(remoteKey, request, options);
      } else if (sharedKey && recordShared) {
        materializeSharedRequest(options, request);
      } else if (request && !typeOnly && (recordShared || (preloadRemotes && isStatic))) {
        enqueue(request, file, preloadRemotes && isStatic);
      }
    }
  }
  return hasJsxSource;
}

function registerPreloadedRemote(
  remoteKey: string,
  source: string,
  options: NormalizedModuleFederationOptions
) {
  addUsedRemote(remoteKey, source, options);
  markStaticRemote(source, options);
  markPreloadRemote(source, options);
}

function registerScannedImports(
  options: NormalizedModuleFederationOptions,
  { imports, hasJsxSource }: EntryScan
): boolean {
  for (const { source, isPreloaded } of imports) {
    const remoteKey = isPreloaded && findRemoteName(source, Object.keys(options.remotes));

    if (remoteKey) {
      registerPreloadedRemote(remoteKey, source, options);
    } else if (findSharedKey(source, options.shared)) {
      materializeSharedRequest(options, source);
    }
  }
  return hasJsxSource;
}

// A shared subpath (react-dom/client, react/jsx-runtime) is served by its root
// package and requires it synchronously while evaluating, so the root must be
// seeded with it. The optimizer discovers that edge while scanning, but skips
// the scan once node_modules/.vite is warm (#1220, #1384). A `pkg/` share also
// matches the bare `pkg`, so only seed a root shared by its own key (#1645) that
// the package actually exports: eager hosts emit `import * as x from "<root>"`
// for every used share (#1322).
function materializeSharedRequest(options: NormalizedModuleFederationOptions, request: string) {
  addUsedShares(request, options);
  const packageName = getPackageName(request);
  if (
    packageName !== request &&
    findSharedKey(packageName, options.shared) === packageName &&
    isPackageExportAvailable(packageName)
  ) {
    addUsedShares(packageName, options);
  }
}

// The compiler injects this import after the textual entry scan. Materialize
// the resolved runtime and its configured root even when optimizeDeps is warm.
function materializeAutomaticJsxRuntime(
  options: NormalizedModuleFederationOptions,
  runtime: string
): boolean {
  if (!findSharedKey(runtime, options.shared)) return false;
  materializeSharedRequest(options, runtime);
  return true;
}

function getConfiguredEntryFiles(config: UserConfig, root: string): string[] {
  const buildInput = getBuildInput(config);
  const configuredEntryFiles =
    typeof buildInput === 'string'
      ? [buildInput]
      : Array.isArray(buildInput)
        ? buildInput
        : buildInput && typeof buildInput === 'object'
          ? Object.values(buildInput)
          : [];

  return configuredEntryFiles
    .map((entry) => String(entry))
    .filter((entry) => !isReactRouterBuildClientRouteInput(entry))
    .map((entry) => entry.split(/[?#]/)[0])
    .map((entry) => (path.isAbsolute(entry) ? entry : path.resolve(root, entry)));
}

interface NativeEntryScan {
  result?: EntryScan;
}

function createNativeEntryScanPlugin(
  options: NormalizedModuleFederationOptions,
  nativeEntryScan: NativeEntryScan
): VitePlugin {
  return {
    name: 'vite:module-federation-native-entry-scan',
    apply: 'serve',
    enforce: 'pre',
    async config(config) {
      // Vite 5-7 compatibility: only Vite 8 ships Rolldown. Without a result, the JavaScript scan is used.
      if (!getIsRolldown(this)) {
        mfWarn(
          'experiments.rolldownNativeScan requires Vite 8. Using the JavaScript scan instead.'
        );
        return;
      }

      const root = config.root || process.cwd();

      try {
        nativeEntryScan.result = await runEntryScan({
          root,
          entryFiles: getConfiguredEntryFiles(config, root),
          exposes: Object.values(options.exposes).map((expose) => expose.import),
          aliases: getEntryAliases(config.resolve?.alias),
          remotes: Object.keys(options.remotes),
          shared: options.shared,
        });
      } catch (error) {
        mfWarn(
          `experiments.rolldownNativeScan failed. Using the JavaScript scan instead: ${error}`
        );
      }
    },
  };
}

/**
 * Plugin that runs FIRST to register generated virtual modules in the config hook.
 * This prevents 504 "Outdated Optimize Dep" errors by ensuring ids are known
 * before Vite's optimization phase.
 */
function createEarlyVirtualModulesPlugin(
  options: NormalizedModuleFederationOptions,
  nativeEntryScan: NativeEntryScan
): VitePlugin {
  const { shared, remotes } = options;
  const isLitShare = (pkg: string) => pkg === 'lit' || pkg.startsWith('lit/');
  let hasClientJsxSource = false;
  let scanBuildEntryImports: (() => void) | undefined;
  return {
    name: 'vite:module-federation-early-init',
    enforce: 'pre',
    config(config, { command: _command, mode }) {
      if (_command === 'serve') ignoreFederationGeneratedFiles(config, options);

      const root = config.root || process.cwd();
      const resolvedConfiguredEntryFiles = getConfiguredEntryFiles(config, root);
      resetConcreteSharedImportSourceCache();
      setPackageDetectionCwd(root);
      setWorkspaceEntryConditions(
        getSharedExportConditions({
          isProduction: mode === 'production',
          isSsr: false,
          rootConditions: config.resolve?.conditions,
        })
      );
      resolveSharedVersions(shared, root);
      const isVinext = hasPackageDependency('vinext');

      // Configure SSR runtime with the host's remotes so server-side loadRemote
      // knows the entry URL for each remote when ssrEntryLoader intercepts it.
      // Create core virtual modules
      initVirtualModules(_command, getRemoteEntryId(options), false, options);

      const isRolldown = getIsRolldown(this);

      // Eagerly register configured remotes before localSharedImportMap is
      // first written. In build, remoteEntry can be traced before app modules
      // hit the remote alias resolver, which otherwise leaves usedRemotes empty
      // in the emitted localSharedImportMap chunk.
      // Register the remote key only — a configured alias is not an imported
      // root (`.`) expose. Actual modules are recorded when the app imports them.
      if (hasRemotes(options)) {
        for (const key of Object.keys(remotes)) {
          ensureUsedRemote(key, options);
        }
        if (_command === 'serve') {
          config.optimizeDeps = config.optimizeDeps || {};
          config.optimizeDeps.exclude = config.optimizeDeps.exclude || [];
          config.optimizeDeps.include = config.optimizeDeps.include || [];
          // Prebundling bare remote specifiers rewrites imports like
          // `import("remote/x")` to optimized dep files. That bypasses the
          // remote namespace fixup path and can resolve same-named packages.
          config.optimizeDeps.exclude.push(...Object.keys(remotes));
        }
      }

      if (!config.build?.ssr && (hasShared(options) || hasRemotes(options))) {
        // The static remote registry is also needed by the production host
        // bootstrap. Keep share/optimize-deps discovery serve-only, but scan
        // the same client entry graph during build so the bootstrap can wait
        // for only the remotes imported synchronously by that graph.
        // Build waits for buildStart: generated sources (e.g. TanStack Router's
        // routeTree.gen.ts, written in configResolved) may not exist yet.
        if (_command === 'serve') {
          // Vite 5-7 compatibility: the native scan needs Vite 8. Once it is the only dev scan,
          // remove this conditional and its JavaScript branch.
          hasClientJsxSource = nativeEntryScan.result
            ? registerScannedImports(options, nativeEntryScan.result)
            : registerEntryImports(
                options,
                root,
                true,
                resolvedConfiguredEntryFiles,
                config.resolve?.alias
              );
        } else if (hasRemotes(options)) {
          scanBuildEntryImports = () =>
            registerEntryImports(
              options,
              root,
              false,
              resolvedConfiguredEntryFiles,
              config.resolve?.alias
            );
        }
      }

      // Create shared module virtual files EARLY and register shares eagerly
      // so localSharedImportMap has content on first load in both serve/build.
      if (hasShared(options)) {
        if (_command === 'serve') {
          excludeSharedSubDependencies(shared);
          config.optimizeDeps = config.optimizeDeps || {};
          config.optimizeDeps.include = config.optimizeDeps.include || [];
          const { optimizeDeps } = config;
          // Many imports resolve to the same wrapper during one optimization pass.
          // Start fresh on the next pass; load hooks still refresh environment-specific code.
          const preparedShares = new Map<string, ShareItem>();
          const writeSharedModules = bindContainerScope((source: string, shareItem: ShareItem) => {
            if (preparedShares.get(source) === shareItem) return;
            writeLoadShareModule(source, shareItem, _command, options);
            if (shareItem.shareConfig.import !== false) {
              writePreBuildLibPath(source, shareItem, options);
            }
            preparedShares.set(source, shareItem);
          });
          const isSharedDependency = bindContainerScope(isSharedPackageDependency);
          if (isRolldown) {
            optimizeDeps.rolldownOptions ??= {};
            const optimizerPlugins = [optimizeDeps.rolldownOptions.plugins ?? []].flat();
            optimizeDeps.rolldownOptions.plugins = optimizerPlugins;
            optimizerPlugins.push({
              name: 'module-federation:optimize-shared-resolver',
              buildStart() {
                preparedShares.clear();
              },
              load(id) {
                const optimizedRequirePrefix = 'module-federation:optimized-require-';
                if (!id.startsWith(optimizedRequirePrefix)) return;
                const sourcePackage = id.slice(optimizedRequirePrefix.length);
                const loadSharePath = getLoadShareModulePath(sourcePackage, options);
                // Keep the raw virtual id in Rolldown's generated optimized
                // dependency. Vite runs import analysis over the emitted file;
                // an already browser-encoded /@id/__x00__ specifier is treated
                // as an ordinary absolute import there and cannot be resolved.
                // The raw id is external to the optimizer, then resolved by the
                // federation virtual-module plugin when the file is served.
                const source = JSON.stringify(loadSharePath);
                return (
                  'import * as __mfShared from ' +
                  source +
                  ';\n' +
                  'export * from ' +
                  source +
                  ';\n' +
                  'export default __mfShared.default ?? __mfShared;'
                );
              },
              resolveId(source, importer, resolveOptions?: { kind?: string }) {
                if (createViteEncodedIdPrefixRegExp('virtual:mf:').test(source)) {
                  return { id: source, external: true };
                }
                if (isSharedResolverInternalImporter(importer)) return;
                const key = findSharedKey(source, shared);
                if (!key) return;
                const importerPackage = getSharedPackageFromFile(importer, shared, root);
                const reactDomSelfReference = isReactDomSelfReference(source, importer);
                if (
                  !reactDomSelfReference &&
                  ((importerPackage === getPackageName(key) &&
                    keepsOwnPackageEdge(source, importer, key, shared, root)) ||
                    (importerPackage && isSharedDependency(key, importerPackage)))
                )
                  return;
                if (isAssetLikeImport(source)) return;
                const shareItem = shared[key];
                const isReactSingleton =
                  source === 'react' && key === 'react' && shareItem.shareConfig.singleton === true;
                const isReactRequire =
                  resolveOptions?.kind?.startsWith('require') && isReactSingleton;
                const isReactDomRequire =
                  resolveOptions?.kind?.startsWith('require') &&
                  isReactDomSelfReference(source, importer);
                // The package's own CommonJS files must not reach the local copy of an
                // `import: false` share.
                const isConsumeOnlySelfReference =
                  shareItem.shareConfig.import === false && importerPackage === getPackageName(key);
                const isConsumeOnlyRequire =
                  resolveOptions?.kind?.startsWith('require') && isConsumeOnlySelfReference;
                if (
                  resolveOptions?.kind?.startsWith('require') &&
                  !isReactRequire &&
                  !isReactDomRequire &&
                  !isConsumeOnlyRequire
                )
                  return;
                if (
                  isCommonJsImporter(importer) &&
                  !isReactSingleton &&
                  !isReactDomRequire &&
                  !isConsumeOnlySelfReference
                )
                  return;
                if (resolveOptions?.kind !== 'entry-point') addUsedShares(source, options);
                addBundledPackage(importer, options);
                if (isReactRequire || isReactDomRequire || isConsumeOnlyRequire) {
                  writeSharedModules(source, shareItem);
                  return { id: `module-federation:optimized-require-${source}` };
                }
                const loadSharePath = getLoadShareModulePath(source, options);
                writeSharedModules(source, shareItem);
                return { id: loadSharePath, external: true };
              },
            });
          } else {
            optimizeDeps.esbuildOptions ??= {};
            optimizeDeps.esbuildOptions.plugins ??= [];
            optimizeDeps.esbuildOptions.plugins.push({
              name: 'module-federation:optimize-shared-proxy',
              setup(build) {
                build.onStart(() => {
                  preparedShares.clear();
                });
                build.onResolve(
                  { filter: createViteEncodedIdPrefixRegExp('virtual:mf:') },
                  (args) => ({
                    path: args.path,
                    external: true,
                  })
                );
                build.onResolve({ filter: /.*/ }, (args) => {
                  if (args.kind === 'entry-point') return;
                  if (!args.importer || args.namespace === 'mf-shared') return;
                  if (isSharedResolverInternalImporter(args.importer)) return;
                  const key = findSharedKey(args.path, shared);
                  if (!key || isAssetLikeImport(args.path)) return;
                  const importerPackage = getSharedPackageFromFile(args.importer, shared, root);
                  if (
                    importerPackage === getPackageName(args.path) &&
                    !isReactDomSelfReference(args.path, args.importer) &&
                    keepsOwnPackageEdge(args.path, args.importer, key, shared, root)
                  )
                    return;
                  if (importerPackage && isSharedDependency(key, importerPackage)) return;
                  addUsedShares(args.path, options);
                  addBundledPackage(args.importer, options);
                  if (args.kind === 'import-statement' || args.kind === 'dynamic-import') {
                    const shareItem = shared[key];
                    const loadSharePath = getLoadShareModulePath(args.path, options);
                    writeSharedModules(args.path, shareItem);
                    return { path: loadSharePath, external: true };
                  }
                  return { path: args.path, namespace: 'mf-shared' };
                });
                build.onLoad({ filter: /.*/, namespace: 'mf-shared' }, (args) => {
                  const key = findSharedKey(args.path, shared);
                  if (!key) return;
                  const shareItem = shared[key];
                  const loadSharePath = getLoadShareModulePath(args.path, options);
                  writeSharedModules(args.path, shareItem);
                  return {
                    loader: 'js',
                    resolveDir: root,
                    contents: `import * as __mfShared from ${JSON.stringify(loadSharePath)};
export * from ${JSON.stringify(loadSharePath)};
export default __mfShared.default ?? __mfShared;`,
                  };
                });
              },
            });
          }
        }
        for (const key of Object.keys(shared)) {
          const shareItem: ShareItem = shared[key];
          const request = getSharedRequest(key, shareItem);
          const runtimeKey = getSharedRuntimeKey(key, shareItem);
          if (key.endsWith('/') || request.endsWith('/') || runtimeKey.endsWith('/')) {
            if (_command === 'serve' && shareItem.shareConfig.import !== false) {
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
          writeLoadShareModule(runtimeKey, shareItem, _command, options);
          // Skip prebuild for shared deps with import: false — the host must
          // provide them, so no local fallback source is needed.
          if (shareItem.shareConfig.import !== false) {
            writePreBuildLibPath(runtimeKey, shareItem, options);
          }
          addConfiguredShare(runtimeKey, options);
          if (_command === 'serve' && shareItem.shareConfig.import !== false) {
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
              writeLoadShareModule(subpath, shareItem, _command, options);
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
      }
      if (_command === 'serve') {
        const generatedEntries = collectLinkedSharedEntries(shared, root, options.exposes);
        if (generatedEntries.length > 0) {
          config.optimizeDeps ??= {};
          const outDir = config.build?.outDir ?? 'dist';
          const { entries } = config.optimizeDeps;
          // include/exclude are left to Vite: since 5.1 its optimizer config hash
          // dedupes and sorts them itself.
          config.optimizeDeps.entries = [
            ...new Set([
              ...(entries === undefined
                ? [
                    '**/*.html',
                    '!**/node_modules/**',
                    `!**/${outDir.replace(/\\/g, '/')}/**`,
                    '!**/__tests__/**',
                    '!**/coverage/**',
                  ]
                : typeof entries === 'string'
                  ? [entries]
                  : entries),
              ...generatedEntries,
            ]),
          ];
        }
      }
    },

    buildStart(inputOptions) {
      const inputs = getConfiguredInputImports(inputOptions?.input);
      const hasOnlyHtmlInputs =
        inputs.length > 0 && inputs.every((input) => input.endsWith('.html'));
      if (options.hostInitInjectLocation === 'html' && hasOnlyHtmlInputs) return;
      scanBuildEntryImports?.();
    },

    async buildEnd() {
      if (!scanBuildEntryImports) return;

      const remoteNames = Object.keys(remotes);
      const cache: RemoteDependencyCache = new Map();
      const startupModules = Array.from(this.getModuleIds())
        .filter((id) => id.endsWith('.html'))
        .flatMap((id) => this.getModuleInfo(id)?.importedIds ?? []);

      for (const id of startupModules) {
        const requests = await collectRemoteDependencies(
          this,
          id,
          (source) => isRemoteSpecifier(source, remoteNames),
          { followDynamicImports: false, cache, isGraphComplete: true }
        );
        registerScannedImports(options, {
          imports: requests.map((source) => ({ source, isPreloaded: true })),
          hasJsxSource: false,
        });
      }
    },

    configResolved(config) {
      if (hasClientJsxSource) {
        const automaticJsxRuntime = getAutomaticJsxRuntime(config);
        if (automaticJsxRuntime && materializeAutomaticJsxRuntime(options, automaticJsxRuntime)) {
          writeLocalSharedImportMap(options);
        }
      }

      const viteMajor = parseInt(viteVersion, 10);
      const ssrCapabilities = getSsrCapabilities(
        viteMajor,
        config.command,
        hasRemotes(options),
        isSsrConfig(config)
      );
      if (!ssrCapabilities.injectSsrEntryLoader) return;

      const alreadyInjected = options.runtimePlugins.some(
        (p) => getRuntimePluginSpecifier(p) === SSR_ENTRY_LOADER_SPECIFIER
      );
      if (alreadyInjected) return;

      const projectRequire = createRequire(pathToFileURL(path.join(config.root, 'package.json')));
      const sharedKeys = Object.keys(options.shared);
      const commonSharedPkgs = [
        'react',
        'react-dom',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'react/compiler-runtime',
        '@module-federation/runtime',
        '@module-federation/runtime-core',
        '@module-federation/sdk',
      ];
      const resolvedShared: Record<string, string> = {};
      for (const pkg of [...commonSharedPkgs, ...sharedKeys]) {
        // A trailing slash declares a wildcard shared package. Resolve its
        // package root here; concrete subpaths are resolved by the SSR loader
        // when the remote requests them.
        const resolutionSpecifier = removeTrailingSlash(pkg);
        try {
          resolvedShared[pkg] = projectRequire.resolve(resolutionSpecifier);
        } catch {
          try {
            resolvedShared[pkg] = resolveImportPath(resolutionSpecifier);
          } catch {
            // Not installed at either location — ssrEntryLoader falls back to
            // runtime resolution from the host app.
          }
        }
      }

      // Only inject when the built subpath export exists. Integration tests
      // run against src/ before a build, so the lib/ export won't be present.
      // Users can still inject manually via runtimePlugins in that case.
      const ssrEntryLoaderSpecifier = SSR_ENTRY_LOADER_SPECIFIER;
      try {
        resolveImportPath(ssrEntryLoaderSpecifier);
        options.runtimePlugins.push([
          ssrEntryLoaderSpecifier,
          {
            resolvedShared,
            // Build-time paths go stale once the server output moves.
            ...(config.command === 'build' && { rebaseSharedAtRuntime: true }),
            ...options.ssrEntryLoader,
          },
        ]);
      } catch {
        // lib/ not built yet — skip silently
      }
    },
  };
}

type RuntimeDefineContext = {
  target: NonNullable<ModuleFederationOptions['target']>;
  isAstro: boolean;
  defaultDisableSnapshot?: boolean;
};

function getOptimizerDefine(config: UserConfig, isRolldown: boolean): DefineConfig {
  const optimizeDeps = (config.optimizeDeps ??= {});
  if (!isRolldown) return ((optimizeDeps.esbuildOptions ??= {}).define ??= {});
  const rolldownOptions = (optimizeDeps.rolldownOptions ??= {});
  return ((rolldownOptions.transform ??= {}).define ??= {});
}

function applyBuildTimeRuntimeDefines(
  define: DefineConfig,
  options: NormalizedModuleFederationOptions,
  { target, isAstro, defaultDisableSnapshot }: RuntimeDefineContext,
  capabilityDefine = define
): void {
  const envTargetDefineValue = !options.target && isAstro ? 'undefined' : JSON.stringify(target);

  if (!('ENV_TARGET' in define)) {
    define.ENV_TARGET = envTargetDefineValue;
  }
  applyRuntimeCapabilityDefines(capabilityDefine, options, {
    defaultDisableSnapshot,
    onConflict: mfWarn,
    userDefine: define,
  });

  if (options.target && define.ENV_TARGET !== JSON.stringify(options.target)) {
    mfWarn(
      `ENV_TARGET define (${define.ENV_TARGET}) differs from target option ("${options.target}"). ENV_TARGET will not be overridden.`
    );
  }
}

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

const INJECT_EXTERNAL_RUNTIME_CORE_PLUGIN =
  '@module-federation/vite/injectExternalRuntimeCorePlugin';

function isInjectExternalRuntimeCorePlugin(specifier: string): boolean {
  return (
    specifier === INJECT_EXTERNAL_RUNTIME_CORE_PLUGIN ||
    specifier.includes('injectExternalRuntimeCorePlugin') ||
    // Still recognize the official package if a consumer adds it manually.
    specifier.includes('inject-external-runtime-core-plugin')
  );
}

function hasInjectExternalRuntimeCorePlugin(runtimePlugins: RuntimePluginEntry[]): boolean {
  return runtimePlugins.some((plugin) =>
    isInjectExternalRuntimeCorePlugin(getRuntimePluginSpecifier(plugin))
  );
}

function resolveInjectExternalRuntimeCorePlugin(): string {
  try {
    return normalizePathForImport(resolveImportPath(INJECT_EXTERNAL_RUNTIME_CORE_PLUGIN));
  } catch {
    // Dev/test before `lib/` exists: resolve the source/companion file beside this module.
    for (const rel of [
      './utils/injectExternalRuntimeCorePlugin.js',
      './utils/injectExternalRuntimeCorePlugin.ts',
    ]) {
      const candidate = fileURLToPath(new URL(rel, import.meta.url));
      if (existsSync(candidate)) return normalizePathForImport(candidate);
    }
    return INJECT_EXTERNAL_RUNTIME_CORE_PLUGIN;
  }
}

function applyExternalRuntimeExperiments(options: NormalizedModuleFederationOptions): void {
  const { experiments } = options;
  if (experiments.provideExternalRuntime) {
    if (!hasInjectExternalRuntimeCorePlugin(options.runtimePlugins)) {
      options.runtimePlugins = options.runtimePlugins.concat(
        resolveInjectExternalRuntimeCorePlugin()
      );
    }
  }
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

  const isVinext = hasPackageDependency('vinext');
  const { shared, filename, hostInitInjectLocation } = options;
  const hasTreeShakingShared = Object.values(shared).some(
    (share) => !!share.shareConfig.treeShaking
  );

  const remoteEntryId = getRemoteEntryId(options);
  const virtualExposesId = getVirtualExposesId(options);

  // These lead to the share's package. The wrappers of import: false shares wait for the
  // barrier themselves, and those of another instance can wait for a barrier that waits for this one.
  const isLocalShareWrapper = (id: string) => {
    const pkg = getOwnedCachedLoadSharePkg(id, options);
    const key = pkg && findSharedKey(pkg, shared);
    return !!key && shared[key].shareConfig.import !== false;
  };

  const moduleParseController = createModuleParseController();
  const moduleParsePlugins = pluginModuleParseEnd(
    (id: string) => {
      return (
        id.includes(getHostAutoInitPath(options)) ||
        id.includes(PENDING_SHARES_TAG) ||
        id.includes(REMOTE_ENTRY_ID) ||
        id.includes(virtualExposesId) ||
        id.includes(LOCAL_SHARED_IMPORT_MAP_ID) ||
        (id.includes(LOAD_SHARE_TAG) && !isLocalShareWrapper(id)) ||
        id.includes(TREE_SHAKING_PROVIDER_TAG) ||
        id.includes(TREE_SHAKING_GRAPH_QUERY)
      );
    },
    {
      moduleParseTimeout: options.moduleParseTimeout,
      moduleParseIdleTimeout: options.moduleParseIdleTimeout,
      exposedModuleImports: Object.values(options.exposes).map((expose) => expose.import),
    },
    moduleParseController
  );

  let command: MfCommand;
  let desiredRolldownOutput: OutputNameOptions[] | undefined;
  let isSsrBuild = false;
  // Rolldown up to 1.2.5 hands every `name()` call a new chunking context, so
  // the cache lives here and is cleared per output instead of per context.
  const federationReachability = new Map<string, FederationChunkReachability>();
  let isProduction = false;
  let rootResolveConditions: string[] | undefined;
  let ssrResolveConditions: string[] | undefined;
  let ssrTarget: SSRTarget = 'node';
  // ENV_TARGET written by config() when the user did not set one. Vite merges the
  // root define into every environment before configEnvironment runs, so server
  // environments inherit it and must not mistake it for a user value (#1401).
  let inheritedEnvTarget: string | undefined;
  const emittedRuntimeCapabilityWarnings = new Set<string>();

  type LoadHookOptions = { ssr?: boolean };
  type SharedVirtualRefreshStatus = 'refreshed' | 'not-owned' | 'not-applicable';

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

  const getCompleteImportFalseExportUsage = (id: string) => {
    if (command !== 'build') return undefined;
    const pkg = getCachedLoadSharePkg(id);
    if (!pkg) return undefined;
    const key = findSharedKey(pkg, shared);
    if (!key || shared[key].shareConfig.import !== false) return undefined;

    const analyzedUsage = moduleParseController.parsePromise.then((completion) => {
      if (!completion.complete) {
        // The fallback is safe but invisible: without this the build silently
        // pays the barrier's timeout and emits the complete export surface.
        // A failed build has no output to warn about, and reports its own error.
        if (completion.reason !== 'build-failed' && !moduleParseController.discardWarned) {
          moduleParseController.discardWarned = true;
          mfWarn(
            `import: false shared export analysis was discarded (reason: ${completion.reason})` +
              ' — falling back to the complete export surface, so shared consumers keep every' +
              ' detected named export.' +
              (completion.reason === 'idle-timeout' || completion.reason === 'timeout'
                ? ' If the build is simply slow, increasing moduleParseIdleTimeout may let the analysis finish.'
                : '')
          );
        }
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

  // Isolates runtimeInit, loadShare wrappers and the preload helper in their own
  // chunks so no shared init barrier closes a top-level-await cycle. Applied to
  // the build and to the Vite bundledDev client bundle.
  function applyFederationChunking(
    config: UserConfig,
    ctx: HookContext | undefined,
    snapshotOutput: boolean
  ) {
    const runtimeInitId = getRuntimeInitStatusImportId(options);
    config.build = config.build || {};
    let warnedAboutCodeSplitting = false;
    const ensureCodeSplitting = (output: Pick<Vite8OutputOptions, 'codeSplitting'>) => {
      if (output?.codeSplitting !== false) return;
      delete output.codeSplitting;
      if (warnedAboutCodeSplitting) return;
      warnedAboutCodeSplitting = true;
      mfWarn(
        'Ignoring `output.codeSplitting = false` because module federation requires chunk splitting.'
      );
    };

    // Groups installed by applyManualChunks, matched by object identity (not
    // name) so a user group named like a federation group isn't filtered out.
    const isFederationGroup = (group: CodeSplittingGroup): boolean =>
      typeof group === 'object' && group !== null && federationGroups.has(group);

    let warnedAboutGroupPriority = false;
    // Keep user groups, but clamp their priority below the federation groups so
    // they can only claim modules the federation groups didn't.
    const clampUserGroup = (group: CodeSplittingGroup): CodeSplittingGroup => {
      if (typeof group?.priority !== 'number') return group;
      if (group.priority <= USER_GROUP_MAX_PRIORITY) return group;
      if (!warnedAboutGroupPriority) {
        warnedAboutGroupPriority = true;
        mfWarn(
          `Clamping \`output.codeSplitting.groups\` priority to ${USER_GROUP_MAX_PRIORITY} — ` +
            'module federation groups must keep the highest priority so shared dependency init ' +
            'wrappers stay isolated in their own chunks.'
        );
      }
      return { ...group, priority: USER_GROUP_MAX_PRIORITY };
    };

    // Gives the federation `name()` group a label in Rolldown's timing report.
    const federationGroupDebugName = supportsCodeSplittingGroupDebugName(ctx)
      ? { debugName: 'module-federation' }
      : {};

    let warnedAboutManualChunks = false;
    let warnedAboutObjectManualChunks = false;
    // `useCodeSplitting` selects the bundler-appropriate isolation mechanism:
    // Rolldown (Vite 8+) supports `codeSplitting` (and needs it to relocate the
    // injected preload helper), while Rollup (Vite 5–7) only understands
    // `manualChunks` and rejects `codeSplitting` as an unknown output option.
    const applyManualChunks: (
      ...args:
        | [output: Vite8OutputOptions, useCodeSplitting: true]
        // Vite 5-7 compatibility: Rollup chunks with `manualChunks`.
        | [output: Vite7OutputOptions, useCodeSplitting: false]
    ) => void = (output, useCodeSplitting) => {
      ensureCodeSplitting(output);
      const patchedBy =
        typeof output.manualChunks === 'function'
          ? patchedManualChunks.get(output.manualChunks)
          : undefined;
      const instance = { options };
      const mfChunkName = function (id: string): string | null {
        // Keep runtimeInitStatus in its own chunk to break init deadlock
        if (id.includes(runtimeInitId) || id.includes('__mf_v__runtimeInit__mf_v__')) {
          return 'runtimeInit';
        }
        if (isSharedCacheHelpersId(id)) return getSharedChunkName(id);
        if (id.includes(LOAD_SHARE_TAG)) {
          const pkg = getCachedLoadSharePkg(id);
          const key = pkg && findSharedKey(pkg, shared);
          if (key && shared[key].shareConfig.eager === true) {
            return 'loadShare-eager';
          }
          // A consume-only share's wrapper holds no fallback, so nothing in it can close a
          // cycle across wrappers: isolating it only turns each such share into a request
          // of its own. Leave those to the bundler's own chunking.
          if (key && shared[key].shareConfig.import === false) return null;
          // generateBundle finds the CommonJS proxies by file name, so they keep
          // their own chunks. Eligibility is recorded by the instance that owns the
          // wrapper, so it holds even when another instance's callback runs here.
          if (
            pkg &&
            !id.includes('commonjs-proxy') &&
            isCoalescableLoadShareWrapper(pkg, instance.options, id)
          ) {
            return getSharedChunkName(id);
          }
          // Use the virtual module path as the chunk name
          const match = id.match(/([^/\\]+__loadShare__[^/\\]+)/);
          return match ? match[1] : 'loadShare';
        }
        return null;
      };
      patchedManualChunks.set(mfChunkName, instance);

      if (!useCodeSplitting) {
        // Rollup (Vite 5–7): `codeSplitting` is rejected as an unknown output
        // option, so isolate runtimeInit, loadShare, and the preload helper with
        // `manualChunks`. A user-provided manualChunks function is composed in as
        // a fallback: federation modules are claimed first, everything else falls
        // through to the user's function.
        if (patchedBy) {
          // A later build with the same config can reuse the output object, e.g. SSR after client.
          if (getFederationScopeKey(patchedBy.options) === getFederationScopeKey(options)) {
            patchedBy.options = options;
          }
          return;
        }
        const userManualChunks = output.manualChunks;
        if (
          userManualChunks &&
          typeof userManualChunks !== 'function' &&
          !warnedAboutObjectManualChunks
        ) {
          warnedAboutObjectManualChunks = true;
          mfWarn(
            'Ignoring the object form of `output.manualChunks` because module federation cannot ' +
              'safely compose with it. Use the function form instead: federation modules are claimed ' +
              'first and your function runs for everything else.'
          );
        }
        const mfManualChunks = function (id, ...rest) {
          if (PRELOAD_HELPER_TEST.test(id)) return PRELOAD_HELPER_CHUNK;
          const mfChunk = mfChunkName(id);
          if (mfChunk) return mfChunk;
          if (typeof userManualChunks === 'function') {
            if (isFederationBootstrapModule(id, runtimeInitId)) {
              return undefined;
            }
            // Skip modules that are in Rollup's graph only because something called `this.load()`
            // on them. Vite 5–7's CommonJS plugin does that from resolveId for every CommonJS
            // candidate, including the subpaths shared entry lookups probe (react/jsx-runtime,
            // react-dom/profiling, ...) when the app never imports them. Rollup never links such
            // a module but still offers it to manualChunks, and rendering it in a manual chunk
            // crashes.
            const meta = rest[0];
            const info = safeGetChunkModuleInfo(meta, id);
            if (
              info &&
              !info.isEntry &&
              (info.importers?.length ?? 0) === 0 &&
              (info.dynamicImporters?.length ?? 0) === 0 &&
              !info.implicitlyLoadedAfterOneOf?.length
            ) {
              return undefined;
            }
            const federationDepChunk = getFederationDependencyChunkName(
              id,
              meta,
              runtimeInitId,
              federationReachability
            );
            if (federationDepChunk) return federationDepChunk;
            return userManualChunks(id, ...rest) ?? undefined;
          }
          return undefined;
        } satisfies Vite8OutputOptions['manualChunks'];
        patchedManualChunks.set(mfManualChunks, instance);
        output.manualChunks = mfManualChunks;
        return;
      }

      // Rolldown (Vite 8+): `manualChunks` cannot relocate the injected preload
      // helper (Rolldown ignores its placement), so use `codeSplitting` instead:
      // a dynamic `name()` group reproduces the runtimeInit/loadShare isolation,
      // and a higher-priority `test` group pulls the preload helper into its own
      // chunk (the helper is only matched by `test`, never the `name()` fn).
      // User groups are kept, clamped below the federation priorities, so they
      // can only claim modules the federation groups leave behind.
      if (output.manualChunks && !patchedBy && !warnedAboutManualChunks) {
        warnedAboutManualChunks = true;
        mfWarn(
          'Ignoring `output.manualChunks` for the Rolldown build because module federation manages ' +
            'chunking with `output.codeSplitting.groups`. Move your grouping there — user groups are ' +
            'kept below the federation groups.'
        );
      }
      const userCodeSplitting =
        typeof output.codeSplitting === 'object' ? output.codeSplitting : undefined;
      const existingGroups = userCodeSplitting?.groups;
      const userGroups = Array.isArray(existingGroups)
        ? existingGroups.filter((group) => !isFederationGroup(group)).map(clampUserGroup)
        : [];
      // Build only: bundledDev rebuilds never reach the `renderStart` that
      // clears the reachability cache.
      const isolateFederationDeps = snapshotOutput && userGroups.length > 0;
      const mfPreloadGroup = {
        name: PRELOAD_HELPER_CHUNK,
        test: PRELOAD_HELPER_TEST,
        priority: MF_GROUP_PRIORITY + 1,
      };
      // Keep the stock runtime, its helpers and the preload helper in one cacheable
      // chunk. Otherwise Rolldown can emit a separate request for each tiny file.
      const runtimeHelpers = getRuntimeHelpersImplementation(options.implementation);
      const groupRuntime =
        snapshotOutput &&
        options.implementation.endsWith('/@module-federation/runtime/dist/index.js');
      const mfRuntimeGroup = {
        name: 'mf-runtime',
        test: (id: string) =>
          id === options.implementation || id === runtimeHelpers || PRELOAD_HELPER_TEST.test(id),
        priority: MF_GROUP_PRIORITY + 2,
      };
      const mfNameGroup = {
        name: isolateFederationDeps
          ? (id: string, ctx?: ChunkingContext) =>
              mfChunkName(id) ??
              getFederationDependencyChunkName(id, ctx, runtimeInitId, federationReachability)
          : mfChunkName,
        priority: MF_GROUP_PRIORITY,
        ...federationGroupDebugName,
      };
      federationGroups.add(mfPreloadGroup);
      federationGroups.add(mfNameGroup);
      const groups: CodeSplittingGroup[] = [mfPreloadGroup, mfNameGroup];
      if (groupRuntime) {
        federationGroups.add(mfRuntimeGroup);
        groups.push(mfRuntimeGroup);
      }
      if (!snapshotOutput) {
        // bundledDev: framework dev preambles (`/@react-refresh`) are imported by
        // index.html inline scripts and by exposed modules. Left in the html
        // entry chunk, loading an expose from a host would run the app entry.
        const htmlPreambleGroup = {
          name: getBundledDevHtmlPreambleChunk,
          // Above the loadShare group, which would otherwise pull the preamble
          // runtime into a shared chunk as a dependency of its consumers.
          priority: MF_GROUP_PRIORITY + 2,
        };
        federationGroups.add(htmlPreambleGroup);
        groups.push(htmlPreambleGroup);
      }
      groups.push(...userGroups);
      output.codeSplitting = { ...userCodeSplitting, groups };
      delete output.manualChunks;
    };

    config.build.rollupOptions = config.build.rollupOptions || {};
    const rollupOutput = config.build.rollupOptions.output;
    if (Array.isArray(rollupOutput)) {
      rollupOutput.forEach((output) => applyManualChunks(output, false));
    } else {
      applyManualChunks((config.build.rollupOptions.output = rollupOutput || {}), false);
    }

    // Vite 8+ reads build.rolldownOptions instead of rollupOptions. Apply the
    // same runtimeInit/loadShare isolation there, but via `codeSplitting` so the
    // Rolldown-injected preload helper can also be pulled into its own chunk.
    const buildWithRolldown = config.build;
    buildWithRolldown.rolldownOptions = buildWithRolldown.rolldownOptions || {};
    const rolldownOutput = buildWithRolldown.rolldownOptions.output;
    const snapshotRolldownOutput = (output: Vite8OutputOptions): OutputNameOptions => ({
      entryFileNames: output.entryFileNames,
      chunkFileNames: output.chunkFileNames,
      assetFileNames: output.assetFileNames,
    });
    if (Array.isArray(rolldownOutput)) {
      rolldownOutput.forEach((output) => applyManualChunks(output, true));
      if (snapshotOutput)
        desiredRolldownOutput = rolldownOutput.map((output) => snapshotRolldownOutput(output));
    } else {
      const output = (buildWithRolldown.rolldownOptions.output = rolldownOutput || {});
      applyManualChunks(output, true);
      // Vite 8's Rolldown build path overwrites output options like
      // entryFileNames/chunkFileNames/assetFileNames. Keep only those
      // values so we can restore them in buildApp without clobbering other
      // later output mutations from Vite or plugins.
      if (snapshotOutput) desiredRolldownOutput = [snapshotRolldownOutput(output)];
    }
  }

  const nativeEntryScan: NativeEntryScan = {};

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

  return [
    {
      name: 'vite:module-federation-virtual-modules',
      enforce: 'pre',
      configureServer(server) {
        watchFileEvents(server.watcher, invalidateSharedExportInspectionCache);
        // On a warm optimizer cache Vite skips the dependency scan, so shares imported
        // only by pre-bundled deps are never reported. Recover them from the cache before
        // the first request, by which time Vite has validated or discarded it.
        // Without a client optimizer (disabled, or Vite 8 bundled dev) a leftover cache is unused.
        const { noDiscovery, include } = server.config.optimizeDeps ?? {};
        const hasOptimizer = server.environments
          ? Boolean(server.environments.client?.depsOptimizer)
          : !(noDiscovery && !include?.length); // Vite 5
        if (!hasOptimizer || !hasShared(options)) return;
        const recoverOptimizedDepShares = async () => {
          const depsDir = path.join(server.config.cacheDir, 'deps');
          let metadata: Record<
            string,
            Record<string, { file?: unknown; src?: unknown }> | undefined
          >;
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
            Array.from(files, (file) =>
              readFile(path.resolve(depsDir, file), 'utf8').catch(() => '')
            )
          );
          const ids = new Set(sources.flatMap((code) => code.match(/virtual:mf:[^"'`\s]+/g) ?? []));

          for (const id of ids) {
            if (!getOwnedCachedLoadSharePkg(id, options)) continue;
            try {
              materializeLoadShare(id);
            } catch (error) {
              mfWarn(`Could not recover ${id} from the optimized dependency cache: ${error}`);
            }
          }
        };
        let optimizedDepShares: Promise<void> | undefined;
        server.middlewares.use((_req, _res, next) => {
          optimizedDepShares ??= recoverOptimizedDepShares().catch((error) =>
            mfWarn(`Could not recover shares from the optimized dependency cache: ${error}`)
          );
          void optimizedDepShares.then(() => next());
        });
      },
      resolveId: {
        filter: {
          id: [FEDERATION_ID_RE, new RegExp(`^${escapeRegExp(SSR_ENTRY_LOADER_SPECIFIER)}$`)],
        },
        handler(id) {
          if (id === SSR_ENTRY_LOADER_SPECIFIER) return resolveImportPath(id);
          let virtualModule = VirtualModule.findById(id);
          if (!virtualModule) {
            materializeLoadShare(id);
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
          if (
            id.includes(LOAD_REMOTE_TAG) &&
            !refreshLoadRemoteModuleForEnvironment(id, this, loadOptions)
          ) {
            return;
          }
          if (command !== 'build' && id.includes(LOAD_SHARE_TAG)) {
            id =
              findCurrentLoadShareForStaleOwnerId(
                id,
                options.shared,
                findSharedKey,
                options
              )?.getResolvedId() ?? id;
            if (refreshLoadShareModuleForEnvironment(id, this, loadOptions) === 'not-owned') return;
          }
          if (
            id.includes(PREBUILD_TAG) &&
            refreshPreBuildModuleForEnvironment(id, this, loadOptions) === 'not-owned'
          ) {
            return;
          }
          if (id.includes(HOST_AUTO_INIT_TAG) && isOwnedHostAutoInitId(id, options)) {
            refreshHostAutoInit(options, getLoadHookExportConditions(this, loadOptions));
          }
          if (id.includes(PENDING_SHARES_TAG) && isOwnedPendingSharesId(id, options)) return '';
          const virtualModule = findOwnSharedModule(id, options) ?? VirtualModule.findById(id);
          if (!virtualModule) return;
          if (
            command === 'build' &&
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
    },
    ...(options.experiments.externalRuntime ? [pluginExternalRuntimeCore()] : []),
    ...(options.experiments.rolldownNativeScan && (hasShared(options) || hasRemotes(options))
      ? [createNativeEntryScanPlugin(options, nativeEntryScan)]
      : []),
    // This plugin runs FIRST to register virtual modules before optimization
    createEarlyVirtualModulesPlugin(options, nativeEntryScan),
    ...(isVinext
      ? [
          {
            name: 'module-federation-vinext-react-server-build-alias',
            apply: 'build',
            enforce: 'pre',
            resolveId(id) {
              const reactServerEntryMap: Record<string, string> = {
                'react/jsx-runtime': 'react/cjs/react-jsx-runtime.production.js',
                'react/jsx-dev-runtime': 'react/cjs/react-jsx-dev-runtime.production.js',
                'react/compiler-runtime': 'react/cjs/react-compiler-runtime.production.js',
              };
              if (!(id in reactServerEntryMap)) return;
              const environmentName = this.environment?.name;
              if (!environmentName || environmentName === 'client') return;

              const target = reactServerEntryMap[id];
              const projectRequire = createRequire(
                pathToFileURL(path.join(process.cwd(), 'package.json'))
              );
              const reactPackageJson = projectRequire.resolve('react/package.json');
              return path.join(path.dirname(reactPackageJson), target.replace(/^react\//, ''));
            },
          } satisfies VitePlugin,
        ]
      : []),
    {
      name: 'vite:module-federation-config',
      enforce: 'pre',
      config(_config, env) {
        command = env.command;
      },
      configResolved(config) {
        rootResolveConditions = config.resolve?.conditions
          ? [...config.resolve.conditions]
          : undefined;
        ssrResolveConditions = config.ssr?.resolve?.conditions
          ? [...config.ssr.resolve.conditions]
          : undefined;
        ssrTarget = config.ssr?.target ?? 'node';
        isProduction = config.isProduction;
        const ssrCapabilities = getSsrCapabilities(
          parseInt(viteVersion, 10),
          command,
          hasRemotes(options),
          isSsrConfig(config)
        );
        resolveSharedVersions(shared, config.root);
        warnIfReactFamilySharesDiffer(shared);
        initVirtualModules(command, remoteEntryId, ssrCapabilities.enableSsrInitBootstrap, options);
      },
    },
    aliasToArrayPlugin,
    checkAliasConflicts({ shared }),
    {
      name: 'normalizeOptimizeDeps',
      // Later plugins may push into these arrays without creating them first.
      config(config) {
        config.optimizeDeps ||= {};
        config.optimizeDeps.include ||= [];
        config.optimizeDeps.exclude ||= [];
        config.optimizeDeps.needsInterop ||= [];
      },
      configResolved(config) {
        const { include, exclude } = config.optimizeDeps ?? {};
        if (!include?.length) return;
        const included = new Set(include);
        if (exclude) config.optimizeDeps.exclude = exclude.filter((dep) => !included.has(dep));

        // Vite resolves `include` as if index.html imported it: `react` would find `<root>/react.js`.
        // Left out, the installed package is optimized once a module imports it.
        const isProjectFile = (dep: string) =>
          ['', ...config.resolve.extensions].some((ext) =>
            existsSync(path.join(config.root, dep + ext))
          );
        config.optimizeDeps.include = include.filter(
          (dep) => !(findSharedKey(dep, shared) && isProjectFile(dep))
        );
      },
    },
    ...loadPluginDts(options),
    ...pluginLocalRemotes(options, mfUserOptions.experiments?.localRemotes),
    pluginDevRemoteHmr(options),
    {
      // Some frameworks (e.g. TanStack Start) assume the bundle has exactly one
      // isEntry chunk and throw when they see extras. MF emits additional entry
      // chunks (hostInit, remoteEntry) that are not the real app
      // entry. Mark them as non-entry before any framework scanner runs.
      name: 'mf:normalize-entry-chunks',
      enforce: 'pre',
      apply: 'build',
      generateBundle(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (
            typeof chunk !== 'object' ||
            chunk === null ||
            chunk.type !== 'chunk' ||
            !chunk.isEntry
          )
            continue;
          const facadeId = chunk.facadeModuleId ?? '';
          if (
            facadeId.includes('__mf__virtual') ||
            facadeId.startsWith('virtual:mf-') ||
            facadeId.startsWith('virtual:mf:') ||
            facadeId.startsWith('\0virtual:mf-') ||
            facadeId.startsWith('\0virtual:mf:')
          ) {
            chunk.isEntry = false;
          }
        }
      },
    },
    ...addEntry({
      entryName: 'remoteEntry',
      entryPath: remoteEntryId,
      fileName: filename,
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
    pluginSharePreloads(options),
    pluginProxyRemotes(options),
    pluginRemoteNamedExports(options),
    ...moduleParsePlugins,
    ...proxySharedModule({
      shared,
      federationOptions: options,
      getParsePromise: () => moduleParseController.parsePromise,
      onConsumeOnlyRequire: (source) =>
        getSharedRequireSignal(moduleParseController, source).resolve(),
    }),
    pluginLazyConsumeOnlyShares(options),
    {
      // Vite bundledDev bundles the client graph in serve too; without these
      // groups a loadShare wrapper shares a chunk with its consumers, so
      // preloading the share evaluates them before the share is ready.
      name: 'module-federation-bundled-dev-chunks',
      apply: 'serve',
      config(config) {
        if (!config.experimental?.bundledDev) return;
        applyFederationChunking(config, this, false);
      },
    },
    {
      name: 'module-federation-esm-shims',
      enforce: 'pre',
      apply: 'build',
      renderStart() {
        federationReachability.clear();
      },
      config(config) {
        isSsrBuild = Boolean(config.build?.ssr);
        // Force loadShare modules and runtimeInitStatus into separate chunks.
        //
        // For Vite 8+: loadShare chunks need separate async init barriers
        // so the generateBundle hook can patch generated CJS factories.
        //
        // For Rollup (standard vite): runtimeInitStatus MUST be in its own chunk
        // to break init deadlock: loadShare waits for initPromise, remoteEntry
        // resolves initPromise via initResolve. If both are in the same chunk,
        // loadShare blocks remoteEntry from ever executing.
        config.build = config.build || {};

        if (config.build.modulePreload !== false) {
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
        }

        applyFederationChunking(config, this, true);
      },
      async buildApp(builder) {
        const desiredOutput = desiredRolldownOutput;
        if (!desiredOutput) return;

        const applyRolldownOutput = (
          output: Vite8OutputOptions | undefined,
          restoredOutput: OutputNameOptions | undefined
        ) => {
          if (!output || !restoredOutput) return;
          if (restoredOutput.entryFileNames !== undefined) {
            output.entryFileNames = restoredOutput.entryFileNames;
          }
          if (restoredOutput.chunkFileNames !== undefined) {
            output.chunkFileNames = restoredOutput.chunkFileNames;
          }
          if (restoredOutput.assetFileNames !== undefined) {
            output.assetFileNames = restoredOutput.assetFileNames;
          }
        };

        const environments: EnvironmentWithRolldownOptions[] = Object.values(builder.environments);
        for (const environment of environments) {
          const getRolldownOptions = environment.getRolldownOptions;
          if (typeof getRolldownOptions !== 'function') continue;

          environment.getRolldownOptions = async () => {
            const rolldownOptions = await getRolldownOptions.call(environment);
            if (Array.isArray(rolldownOptions.output)) {
              rolldownOptions.output.forEach((output, index) => {
                applyRolldownOutput(output, desiredOutput[index]);
              });
            } else {
              rolldownOptions.output ||= {};
              applyRolldownOutput(rolldownOptions.output, desiredOutput[0]);
            }
            return rolldownOptions;
          };
        }
      },
      load: {
        filter: { id: FEDERATION_ID_RE },
        handler(id, loadOptions) {
          const commonJsProxySuffix = '?commonjs-proxy';
          if (id.includes(LOAD_SHARE_TAG) && id.endsWith(commonJsProxySuffix)) {
            const target = id.slice(id.startsWith('\0') ? 1 : 0, -commonJsProxySuffix.length);
            return `export { __moduleExports as default } from ${JSON.stringify(target)};`;
          }

          const loadVirtualModule = (
            importFalseExportUsage?: ReturnType<typeof getSharedExportUsage>
          ) => {
            if (!id.includes(LOAD_SHARE_TAG) && !id.includes(LOAD_REMOTE_TAG)) return;
            if (
              id.includes(LOAD_REMOTE_TAG) &&
              !refreshLoadRemoteModuleForEnvironment(id, this, loadOptions)
            ) {
              return;
            }
            if (
              id.includes(LOAD_SHARE_TAG) &&
              refreshLoadShareModuleForEnvironment(
                id,
                this,
                loadOptions,
                importFalseExportUsage
              ) === 'not-owned'
            ) {
              return;
            }
            const virtualModule = findOwnSharedModule(id, options) ?? VirtualModule.findById(id);
            if (!virtualModule?.code) return null;
            let code = virtualModule.code;

            // Vite 5 SSR builds have no `this.environment`, so fall back to root
            // build.ssr to ensure SSR-only local fallback imports are still prepended.
            if (isServerContext(this, isSsrBuild)) {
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
      generateBundle(_outputOptions, bundle, _isWrite) {
        inlineDeferredPrebuildNamespaceHelper(bundle, readStableNames(this, bundle));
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
    },
    {
      name: 'module-federation-vite',
      enforce: 'post',
      // used to expose plugin options: https://github.com/rolldown/rolldown/discussions/2577#discussioncomment-11137593
      _options: options,
      config(config, { command: _command }) {
        const isRolldown = getIsRolldown(this);
        isSsrBuild = _command === 'build' && Boolean(config.build?.ssr);
        const needsRuntimeHelpers = hasShared(options);

        if (needsRuntimeHelpers) {
          appendResolveAlias(config, {
            find: /^@module-federation\/runtime\/helpers$/,
            replacement: getRuntimeHelpersImplementation(options.implementation),
          });
        }

        appendResolveAlias(config, {
          find: /^@module-federation\/runtime$/,
          replacement: options.implementation,
        });
        config.build ||= {};
        config.build.commonjsOptions ||= {};
        config.build.commonjsOptions.strictRequires ??= 'auto';
        config.optimizeDeps ||= {};
        config.optimizeDeps.include ||= [];
        config.optimizeDeps.include.push('@module-federation/runtime');
        if (needsRuntimeHelpers) {
          config.optimizeDeps.include.push('@module-federation/runtime/helpers');
        }

        // Add all runtime plugins to optimizeDeps to prevent 504 re-optimization.
        // SSR-only plugins import Node modules — exclude them from browser optimisation.
        options.runtimePlugins.forEach((p) => {
          const pluginPath = getRuntimePluginSpecifier(p);
          if (SSR_ONLY_RUNTIME_PLUGINS.has(pluginPath)) return;
          // Only add bare imports to optimizeDeps
          if (
            pluginPath &&
            !pluginPath.startsWith('.') &&
            !pluginPath.startsWith('/') &&
            !pluginPath.startsWith('\0') &&
            !pluginPath.startsWith('virtual:')
          ) {
            // The type hints plugin is a transitive dependency: the nested form resolves it
            // through this package and still matches the bare runtime import (#1640).
            config.optimizeDeps!.include!.push(
              pluginPath === '@module-federation/dts-plugin/dynamic-remote-type-hints-plugin'
                ? `@module-federation/vite > ${pluginPath}`
                : pluginPath
            );
          }
        });

        // Under `experimental.bundledDev` the host bootstrap reaches the app entry
        // through a dynamic import, so Rolldown lazy-compiles it. Lazy compilation
        // registers every module as a synchronous factory, which turns any
        // top-level await in the entry graph into a SyntaxError (#1386). Bundle the
        // dev graph eagerly instead, as pure Vite does for the entry.
        const isBundledDev = Boolean(config.experimental?.bundledDev);
        if (isRolldown && _command === 'serve' && isBundledDev) {
          config.build.rolldownOptions ??= {};
          config.build.rolldownOptions.experimental ??= {};
          const devMode = config.build.rolldownOptions.experimental.devMode;
          if (typeof devMode === 'object') devMode.lazy ??= false;
          else if (devMode === undefined)
            config.build.rolldownOptions.experimental.devMode = { lazy: false };
        }

        const isAstro = hasPackageDependency('astro');
        // Resolve target: explicit option > SSR detection > 'web'
        // (Environment API server/ssr targets are set in configEnvironment.)
        const resolvedTarget = options.target ?? (config.build?.ssr ? 'node' : 'web');

        if (!config.define) config.define = {};
        const userSetEnvTarget = 'ENV_TARGET' in config.define;
        // The dev client assigns every define to the window, which all federated apps share.
        // Capabilities belong to this app only, so they go into its pre-bundled runtime.
        const capabilityDefine =
          _command === 'serve' && !isBundledDev
            ? getOptimizerDefine(config, isRolldown)
            : undefined;
        applyBuildTimeRuntimeDefines(
          config.define,
          options,
          {
            target: resolvedTarget,
            isAstro,
            defaultDisableSnapshot: resolvedTarget === 'node' ? true : undefined,
          },
          capabilityDefine
        );
        inheritedEnvTarget = userSetEnvTarget ? undefined : config.define.ENV_TARGET;

        for (const warning of getRuntimeCapabilityConfigurationWarnings(options)) {
          if (emittedRuntimeCapabilityWarnings.has(warning)) continue;
          emittedRuntimeCapabilityWarnings.add(warning);
          mfWarn(warning);
        }
      },
      configResolved(config) {
        // TanStack Start/Nitro performs its server build from a deferred
        // closeBundle task. Some example integrations add a build-exit hook
        // that calls process.exit() immediately, which aborts that task after
        // the client build and leaves .output/server/index.mjs missing.
        // Disable only that explicitly named workaround; other exit hooks and
        // non-Nitro projects remain untouched.
        if (!hasPackageDependency('nitro')) return;
        const prematureExit = config.plugins.find(
          (plugin) => plugin.name === 'tanstack-build-exit'
        );
        if (prematureExit) {
          prematureExit.closeBundle = undefined;
        }
      },
      configEnvironment(name, config) {
        // Client graphs keep ENV_TARGET from root config(); only server/ssr envs need node.
        if (!isServerEnvironment(name, config)) return;

        const isAstro = hasPackageDependency('astro');
        // Copy define per environment — Vite may reuse the same object across envs.
        config.define = { ...(config.define ?? {}) };
        if (inheritedEnvTarget !== undefined && config.define.ENV_TARGET === inheritedEnvTarget) {
          delete config.define.ENV_TARGET;
        }
        applyBuildTimeRuntimeDefines(config.define, options, {
          target: options.target ?? 'node',
          isAstro,
          defaultDisableSnapshot: true,
        });
      },
    },
    ...pluginManifest(options),
    ...pluginSSRRemoteEntry(options),
    ...pluginSsrRuntimeInit(options),
    ...pluginVarRemoteEntry(options),
    {
      name: 'module-federation-vinext-fix-rsc-preload-as',
      enforce: 'post',
      configureServer(server) {
        if (!hasPackageDependency('vinext')) return;

        server.middlewares.use((req, res, next) => {
          if (!req.headers.accept?.includes('text/html')) {
            next();
            return;
          }

          const chunks: Buffer[] = [];
          const end = res.end.bind(res);

          res.write = (chunk: any) => {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            return true;
          };

          res.end = (chunk: any, ...args: any[]) => {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            const body = normalizeVinextRscPreloadHints(Buffer.concat(chunks).toString());
            return end(body, ...args);
          };

          next();
        });
      },
      generateBundle(_, bundle, _isWrite) {
        if (!hasPackageDependency('vinext')) return;

        for (const chunk of Object.values(bundle)) {
          if (!isOutputChunk(chunk)) continue;
          if (!chunk.code.includes('case"L"')) continue;

          chunk.code = chunk.code.replace(
            /case"L":(\w+)=(\w+)\[0\],(\w+)=\2\[1\],\2\.length===3\?(\w+)\.L\(\1,\3,\2\[2\]\):\4\.L\(\1,\3\)/g,
            'case"L":$1=$2[0],$3=$2[1],$3==="stylesheet"&&($3="style"),$2.length===3?$4.L($1,$3,$2[2]):$4.L($1,$3)'
          );
        }
      },
    },
    // Fix preload helper for federated remotes: Vite's preload helper resolves
    // asset URLs against the page origin (e.g. host), but remote chunks need
    // to resolve against their own origin. Replace the hardcoded base URL
    // function with import.meta.url-based resolution.
    ...(function () {
      let disablePreload = false;

      return isRemoteContainer(options)
        ? [
            {
              name: 'module-federation-fix-preload',
              enforce: 'post',
              apply: 'build',
              config() {
                // Build-only plugin, so the serve-time default (disable when unset) never applies.
                disablePreload = resolveDisableAssetsAnalyze(options.manifest, false);
              },
              generateBundle(_outputOptions, bundle, _isWrite) {
                if (disablePreload) return;

                for (const chunk of Object.values(bundle)) {
                  if (!isOutputChunk(chunk)) continue;
                  if (!chunk.code.includes('modulepreload')) continue;
                  const chunkDir = path.dirname(chunk.fileName);
                  const prefixToRoot =
                    chunkDir === '.'
                      ? ''
                      : `${normalizePathForImport(path.relative(chunkDir, '.'))}/`;
                  const replacementExpr = prefixToRoot
                    ? `${escapeUnsafeJsSourceChars(JSON.stringify(prefixToRoot))}+$1`
                    : '$1';
                  // Match Vite's preload helper asset URL function across minifiers:
                  //   Vite 8+:  t=function(e){return`/`+e}
                  //   esbuild (Vite 5-7): const o=e=>"/"+e  or  o=function(e){return"/"+e}
                  //   terser:             o=function(e,t){return'/'+e}
                  // Replace with import.meta.url-based resolution so assets
                  // resolve against the module's own origin, not the page origin.
                  const replacement = `=function($1){return new URL(${replacementExpr},import.meta.url).href}`;
                  // Arrow function: e=>"/"+e or (e)=>"/"+e or (e,t)=>"/"+e
                  // The string literal must start with "/" to avoid matching unrelated
                  // functions like Stencil's getScopeId: (e,t)=>"sc-"+e.$tagName$
                  const replaced = chunk.code.replace(
                    /=\s*\(?(\w+)(?:,\w+)?\)?\s*=>\s*[`"'][./][^`"']*[`"']\s*\+\s*\1/,
                    replacement
                  );
                  if (replaced !== chunk.code) {
                    chunk.code = replaced;
                    continue;
                  }
                  // Function expression: function(e){return"/"+e} (1 or 2 params)
                  chunk.code = chunk.code.replace(
                    /=\s*function\((\w+)(?:,\w+)?\)\s*\{\s*return\s*[`"'][./][^`"']*[`"']\s*\+\s*\1;?\s*\}/,
                    replacement
                  );
                  chunk.code = chunk.code.replace(
                    /=function\((\w+)(?:,\w+)?\)\{return new URL\("\.\.\/"\+\1,import\.meta\.url\)\.href\}/,
                    replacement
                  );
                  chunk.code = chunk.code.replace(
                    /new URL\("\.\.\/"\+(\w+),import\.meta\.url\)\.href/g,
                    `new URL(${replacementExpr},import.meta.url).href`
                  );
                }
              },
            } satisfies VitePlugin,
          ]
        : [];
    })(),
    ...pluginChunkImportMap(options),
  ] satisfies Array<
    Promise<VitePlugin[]> | (VitePlugin & { _options?: NormalizedModuleFederationOptions })
  >;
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
