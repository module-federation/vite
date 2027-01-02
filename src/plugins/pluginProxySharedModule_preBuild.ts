/**
 * Points imports of a share at the generated wrapper that gets it from the share scope.
 *
 * - `generateLocalSharedImportMap` keeps the list of used shares and their local copies up to date.
 * - `proxyPreBuildShared` writes the wrappers for the resolved config and collects the exports of a
 *   share that are used.
 * - `proxyPreBuildShared:tree-shaking-graph` keeps the tree-shaken copy of a share apart from the
 *   full one.
 * - `proxyPreBuildShared:resolve-shared-loadShare` resolves an import of a share to its wrapper.
 * - `proxyPreBuildShared:resolve-prebuild` resolves the local copy that a wrapper falls back to.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs';
import type { Dirent } from 'fs';
import { isBuiltin } from 'module';
import * as path from 'node:path';
import type { Environment, Rollup } from 'vite';
import {
  bundledOnly,
  getTargetEnvironment,
  isClientBundled,
  isGraphBundled,
} from '../virtualModules/targetEnvironment';
import { normalizePathForImport } from '../utils/buildPaths';
import { addCacheKeyInput, markNotCacheable, restoreCachedModules } from '../utils/persistentCache';
import { findModuleImportDescriptors } from '../utils/htmlEntryUtils';
import { mfWarn } from '../utils/logger';
import { getImportAnalysis } from '../utils/importAnalysis';
import {
  hasRemotes,
  isRemoteContainer,
  type NormalizedModuleFederationOptions,
  type NormalizedShared,
  type ShareItem,
} from '../utils/normalizeModuleFederationOptions';
import {
  getNodeModulesSuffix,
  isNodeModulePath,
  isAssetLikeImport,
} from '../utils/pathNormalization';
import {
  findSharedKey,
  getSharedRequest,
  invalidateSharedKeyMatcher,
  matchesSharedSource,
  getSharedRuntimeKey,
} from '../utils/sharedKeyMatcher';
import {
  findPackageInDependents,
  getInstalledPackageJson,
  type InstalledPackageJson,
  getInstalledPackageEntry,
  getPackageDetectionCwd,
  getPackageExportSpecifiersForFile,
  getPackageName,
  getPackageNameFromNodeModulePath,
  hasPackageDependency,
  isFile,
  isPackageInstalled,
  isPackageNameDecodable,
  resolveModulePath,
  setPackageDetectionCwd,
} from '../utils/packageUtils';
import {
  createSharedSourceResolver,
  getSharedSourceFilter,
  isSharedEntryLookup,
  patchRolldownResolveOptionKeys,
  resolveInternally,
  type ResolveOptions,
} from '../utils/sharedSource';
import {
  addBundledPackage,
  getWorkspacePackageNameFromFile,
  workspacePackageNameCache,
} from '../utils/shareDependents';
import { isServerBuildContext, isServerContext } from '../utils/remoteConsumerTarget';
import VirtualModule, { assertModuleFound, type VirtualModuleTag } from '../utils/VirtualModule';
import {
  collectTreeShakingImports,
  markTreeShakingPackageUnsafe,
  recordTreeShakingExports,
  resetTreeShakingExports,
  setTreeShakingBuildMode,
  shouldAnalyzeSharedExports,
} from '../utils/treeShaking';
import {
  addConfiguredShare,
  addUsedShares,
  addTreeShakingGraphQuery,
  getConcreteSharedImportSource,
  generateLocalSharedImportMap,
  getPreBuildShareItem,
  getLoadShareModulePath,
  getLocalSharedImportMapPath,
  LOAD_SHARE_TAG,
  PREBUILD_TAG,
  refreshHostAutoInit,
  getResolvedLocalSharedImportMapId,
  getTreeShakingSharedProviderImportId,
  getTreeShakingSharedProviderName,
  getTreeShakingGraphToken,
  hasTreeShakingSharedProvider,
  getUsedShares,
  setLocalSharedImportMapInvalidator,
  writeLoadShareModule,
  writeLocalSharedImportMap,
  writePreBuildLibPath,
  refreshTreeShakingModules,
  stripTreeShakingGraphQuery,
} from '../virtualModules';
import { FEDERATION_ID_RE } from '../virtualModules/shareTags';
import { getFederationScopeKey } from '../virtualModules/virtualModuleScope';
import { getOwnedCachedLoadSharePkg } from '../virtualModules/virtualShared_preBuild';
import type { MfCommand } from '../utils/ssrCapabilities';
import type { DevServer, HookContext, ViteConfig, VitePlugin } from '../utils/viteTypes';
import type { ParseCompletion } from './pluginModuleParseEnd';

export { findSharedKey };

const ABSOLUTE_PATH_RE = /^(?:[/\\]|[A-Za-z]:[/\\])/;

function getPrebuildResolutionSource(pkgName: string, shareItem?: ShareItem): string {
  return getConcreteSharedImportSource(pkgName, shareItem) || pkgName;
}

function tryResolveFromProjectRoot(
  source: string,
  exportConditions?: string[]
): string | undefined {
  if (path.isAbsolute(source) || source.startsWith('.') || source.startsWith('/')) return source;
  const installedEntry = getInstalledPackageEntry(source, {
    cwd: getPackageDetectionCwd(),
    conditions: exportConditions,
    resolveSubpathWithRequire: !exportConditions,
  });
  if (installedEntry) return installedEntry;
  try {
    return resolveModulePath(source, path.join(getPackageDetectionCwd(), 'package.json'));
  } catch {
    return undefined;
  }
}

// Avoid recursive loadShare/prebuild/local map resolution loops. A dev worker entry
// (`?worker_file`) keeps its own copy, as in builds, where Vite bundles workers without
// this plugin: federation never initializes there, so a proxy would stay unbound.
const UNPROXIED_IMPORTER_RE =
  /(?:^|[\\/])(?:nuxt|vite|vitest|webpack|rollup|rspack)\.config\.[cm]?[jt]sx?$|localSharedImportMap|hostAutoInit|__H_A_I__|[?&]worker_file(?:&|$)/;

/**
 * Reads the dependencies of an installed package from its package.json.
 */
function getPackageDependencies(pkg: string): string[] {
  const packageName = getPackageName(pkg);
  const installed = getInstalledPackageJson(packageName, { packageName });
  return Object.keys(installed?.packageJson.dependencies || {});
}

/**
 * In dev mode, detects shared packages that are sub-dependencies of other
 * shared packages and removes them to avoid initialization order issues.
 * For example, `lit` depends on `lit-html`, `lit-element`, and
 * `@lit/reactive-element` — sharing them separately causes the child modules
 * to load before their parent, resulting in `undefined` class extends errors.
 */
export function excludeSharedSubDependencies(shared: NormalizedShared): void {
  const sharedKeys = new Set(Object.keys(shared));
  // Dependencies are looked up by the package a share intercepts, which an
  // aliased share names in `request` rather than in its property name.
  const requestBase = (key: string) => {
    const request = getSharedRequest(key, shared[key]);
    return request.endsWith('/') ? request.slice(0, -1) : request;
  };
  const sharedKeyByBase = new Map(Object.keys(shared).map((key) => [requestBase(key), key]));

  for (const parentKey of sharedKeys) {
    const deps = getPackageDependencies(requestBase(parentKey));
    for (const dep of deps) {
      const depKey = sharedKeyByBase.get(dep);
      if (depKey && depKey !== parentKey) {
        if (
          shared[depKey]?.shareConfig.singleton === true ||
          shared[depKey]?.shareConfig.import === false
        ) {
          continue;
        }

        mfWarn(
          `"${dep}" is a dependency of shared package "${parentKey}" and is also shared separately. ` +
            `This may cause initialization order issues in dev mode. ` +
            `Consider sharing only "${parentKey}".\n` +
            `  Auto-excluding "${dep}" from shared modules for dev mode.`
        );
        delete shared[depKey];
        sharedKeys.delete(depKey);
        sharedKeyByBase.delete(dep);
        // A matcher cached before this deletion would keep resolving the
        // removed key and hand callers an undefined shareItem.
        invalidateSharedKeyMatcher(shared);
      }
    }
  }
}

const sharedDependencyCache = new Map<string, Set<string>>();
const sharedPackageDirectoryCache = new WeakMap<
  NormalizedShared,
  { cwd: string; entries: Map<string, string> }
>();

export function getSharedPackageFromFile(
  importer: string | undefined,
  shared: NormalizedShared,
  cwd = getPackageDetectionCwd()
): string | undefined {
  if (!importer) return;
  const nodeModulePackage = getPackageNameFromNodeModulePath(importer);
  if (nodeModulePackage) return nodeModulePackage;
  let cached = sharedPackageDirectoryCache.get(shared);
  if (!cached || cached.cwd !== cwd) {
    const entries = new Map<string, string>();
    for (const key of Object.keys(shared)) {
      const packageName = getPackageName(key);
      const entry = getInstalledPackageEntry(packageName, { cwd });
      if (entry && !isNodeModulePath(entry)) {
        entries.set(path.dirname(normalizePathForImport(entry)), packageName);
      }
    }
    cached = { cwd, entries };
    sharedPackageDirectoryCache.set(shared, cached);
  }
  const normalizedImporter = normalizePathForImport(importer);
  const sharedPackage = [...cached.entries].find(
    ([dir]) => normalizedImporter === dir || normalizedImporter.startsWith(`${dir}/`)
  )?.[1];
  // A workspace package that is not shared still takes part in package-level cycles: its files get inlined
  // into the fallback of the share that depends on it, so its import of another share must be judged
  // the same way as an import from inside `node_modules` (which resolves to a package name above).
  return sharedPackage ?? getWorkspacePackageNameFromFile(normalizedImporter);
}

function getSubpathInDirectory(file: string, directory: string): string | undefined {
  const normalizedFile = normalizePathForImport(file).split('?')[0];
  const prefix = `${normalizePathForImport(directory)}/`;
  return normalizedFile.startsWith(prefix) ? normalizedFile.slice(prefix.length) : undefined;
}

/**
 * Whether `source`, an import of its own package from `importer`, keeps an ordinary module edge.
 * Internal files and the package root keep all of them. A file published only under a subpath
 * imports the shared root like any consumer (e.g. `solid-js/web`), or it stays bound to the local
 * root when another container's version is selected. If the subpath is shared, it keeps its imports
 * of sibling subpaths, and of an eager root: each container then evaluates its own copy, and an
 * unused one must not attach to the shared root (e.g. `preact/hooks`).
 * No import keeps its edge when `key` is `import: false`: the share has no local fallback to stay
 * coherent with, and an ordinary edge would bundle a second instance next to the host's.
 */
export function keepsOwnPackageEdge(
  source: string,
  importer: string | undefined,
  key: string,
  shared: NormalizedShared,
  cwd = getPackageDetectionCwd()
): boolean {
  const { eager, import: fallback } = shared[key].shareConfig;
  if (fallback === false) return false;

  if (!importer) return true;
  const packageName = getPackageName(key);
  // Without `exports` every file is public at its own path, which never names a share key.
  const installed = getInstalledPackageJson(packageName, { cwd });
  if (installed?.packageJson.exports == null) return true;
  // Files of a workspace package are outside node_modules.
  const packageSubpath = getPackageNameFromNodeModulePath(importer)
    ? getNodeModulesSuffix(importer)?.slice(packageName.length + 1)
    : getSubpathInDirectory(importer, installed.dir);
  if (!packageSubpath) return true;
  const specifiers = getPackageExportSpecifiersForFile(packageName, packageSubpath, { cwd });
  return (
    specifiers.length === 0 ||
    specifiers.includes(packageName) ||
    ((eager || source !== packageName) &&
      specifiers.some((specifier) => findSharedKey(specifier, shared)))
  );
}

const dependencyManifestCache = new Map<string, InstalledPackageJson | undefined>();

/**
 * The manifest of `dep` as seen from `fromDir`: a plain `node_modules` walk-up first, because the
 * cycle walk below visits every package in the tree and `getInstalledPackageJson`'s resolver is
 * far too expensive for that many lookups; it stays the fallback for layouts the walk-up misses.
 */
function getDependencyManifest(dep: string, fromDir: string): InstalledPackageJson | undefined {
  const cacheKey = `${fromDir}\0${dep}`;
  if (dependencyManifestCache.has(cacheKey)) return dependencyManifestCache.get(cacheKey);
  let found: InstalledPackageJson | undefined;
  let currentDir = fromDir;
  while (true) {
    const packageJsonPath = path.join(currentDir, 'node_modules', dep, 'package.json');
    if (existsSync(packageJsonPath)) {
      try {
        let dir = path.dirname(packageJsonPath);
        try {
          dir = realpathSync(dir);
        } catch {
          // Keep the symlink path when it cannot be resolved.
        }
        found = {
          path: packageJsonPath,
          dir,
          packageJson: JSON.parse(readFileSync(packageJsonPath, 'utf-8')),
        };
      } catch {
        // Unreadable manifest: fall through to the resolver below.
      }
      break;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }
  // Inside node_modules the walk-up is Node's own lookup, so a miss there is an
  // uninstalled optional dependency, and the resolver's fallbacks would search
  // the whole graph from every such directory (#1565).
  if (!isNodeModulePath(fromDir)) {
    found ??= getInstalledPackageJson(dep, { cwd: fromDir, packageName: dep });
  }
  dependencyManifestCache.set(cacheKey, found);
  return found;
}

/** Whether `dependency` is reachable through the shared package's manifest dependencies. */
export function isSharedPackageDependency(sharedKey: string, dependency: string) {
  const sharedPackage = getPackageName(sharedKey);
  const cacheKey = `${getPackageDetectionCwd()}\0${sharedPackage}`;
  let reachable = sharedDependencyCache.get(cacheKey);
  if (!reachable) {
    reachable = new Set<string>();
    const visited = new Set<string>();
    const queue = [getInstalledPackageJson(sharedPackage, { packageName: sharedPackage })];
    // An unresolvable dependency (an uninstalled optional peer, say) must not end the walk early.
    while (queue.length) {
      const installed = queue.shift();
      if (!installed || visited.has(installed.dir)) continue;
      visited.add(installed.dir);
      const manifest = installed.packageJson;
      for (const dep of Object.keys({
        ...manifest.dependencies,
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
      })) {
        reachable.add(dep);
        queue.push(getDependencyManifest(dep, installed.dir));
      }
    }
    sharedDependencyCache.set(cacheKey, reachable);
  }
  return reachable.has(dependency);
}

function isConfiguredSharedPackage(pkg: string, shared: NormalizedShared): boolean {
  return Object.keys(shared).some((key) => getPackageName(key) === pkg);
}

function shouldKeepSharedImportLocal(
  source: string,
  importer: string | undefined,
  sharedKey: string,
  shared: NormalizedShared,
  importerPackage: string | undefined,
  federationOptions: NormalizedModuleFederationOptions
): boolean {
  if (!importer || shared[sharedKey]?.shareConfig.import === false) return false;
  // A container that consumes remotes must let React dependencies participate
  // in the shared runtime. A container without remotes can keep the local
  // fallback, which keeps its prebuilt wrapper coalescable.
  if (hasRemotes(federationOptions)) return false;

  const prebuildImporter = importer.includes(PREBUILD_TAG)
    ? VirtualModule.findModule(PREBUILD_TAG, importer)
    : undefined;
  const fallbackPackage = prebuildImporter
    ? getPackageName(prebuildImporter.name)
    : importerPackage;
  if (!fallbackPackage || !isConfiguredSharedPackage(fallbackPackage, shared)) return false;

  const sourcePackage = getPackageName(sharedKey);
  // Patch-skew #527 is a react-dom fallback evaluating against a different
  // react instance. Workspace shared packages (UI kits, routers, …) that
  // merely peer-depend on react must stay on loadShare — resolving them to
  // the raw CJS entry makes Vite DEV serve /@fs/.../jsx-runtime.js without
  // named `jsx` exports (gioboa react example).
  if (fallbackPackage !== 'react-dom' || sourcePackage !== 'react') return false;
  if (prebuildImporter && matchesSharedSource(source, prebuildImporter.name)) return false;

  const dependencyRoot = prebuildImporter?.name ?? fallbackPackage;
  if (!isSharedPackageDependency(dependencyRoot, sourcePackage)) return false;
  if (isSharedPackageDependency(sharedKey, fallbackPackage)) return false;

  return true;
}

const sharedRuntimeDependencyCache = new Map<
  string,
  { dependencies: Set<string>; complete: boolean }
>();
const SOURCE_FILE_RE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/;
const NON_RUNTIME_SOURCE_RE = /(?:\.d\.[cm]?ts|\.(?:test|spec|stories)\.[cm]?[jt]sx?)$/;
const NON_RUNTIME_DIRS = new Set(['node_modules', '__tests__', 'dist', 'build']);
/** Keep local runtime walks bounded without skipping the package entry itself. */
const MAX_SCANNED_SOURCE_BYTES = 256 * 1024;

const BARE_PACKAGE_SPECIFIER_RE =
  /^(?:@[^\s'"`()\/]+\/)?[^\s'"`()\/.@][^\s'"`()\/]*(?:\/[^\s'"`()]*)?$/;

/** Module specifiers evaluated by a source file. */
function getRuntimeModuleSpecifiers(code: string): string[] {
  return findModuleImportDescriptors(code)
    .filter(({ typeOnly }) => !typeOnly)
    .map(({ source }) => source);
}

/** Bare specifiers a source file imports at runtime. */
export function getRuntimeImportSpecifiers(code: string): string[] {
  return getRuntimeModuleSpecifiers(code).filter(
    (specifier) => BARE_PACKAGE_SPECIFIER_RE.test(specifier) && !isBuiltin(specifier)
  );
}

function collectAllRuntimeImports(dir: string, into: Set<string>): boolean {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  let complete = true;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (
        !NON_RUNTIME_DIRS.has(entry.name) &&
        !collectAllRuntimeImports(path.join(dir, entry.name), into)
      ) {
        complete = false;
      }
      continue;
    }
    if (!SOURCE_FILE_RE.test(entry.name) || NON_RUNTIME_SOURCE_RE.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    let code: string;
    try {
      if (statSync(file).size > MAX_SCANNED_SOURCE_BYTES) {
        complete = false;
        continue;
      }
      code = readFileSync(file, 'utf-8');
    } catch {
      complete = false;
      continue;
    }
    for (const specifier of getRuntimeImportSpecifiers(code)) into.add(specifier);
  }
  return complete;
}

const SOURCE_EXTENSIONS = ['', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'];

function resolveLocalRuntimeImport(importer: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return;
  const resolved = path.resolve(path.dirname(importer), specifier);

  // `./components` names a directory that exists, but only its index file can be scanned.
  for (const extension of SOURCE_EXTENSIONS) {
    const file = `${resolved}${extension}`;
    if (isFile(file)) return file;

    const indexFile = path.join(resolved, `index${extension}`);
    if (isFile(indexFile)) return indexFile;
  }
}

function collectReachableRuntimeImports(entry: string, dir: string, into: Set<string>): boolean {
  // pnpm links a workspace package into node_modules, so `dir` can be the link
  // while the entry was resolved to its real path: compare them as real paths.
  const real = (file: string) => {
    try {
      return realpathSync(file);
    } catch {
      return file;
    }
  };
  dir = real(dir);
  entry = real(entry);
  const visited = new Set<string>();
  const queue = [{ file: entry, isEntry: true }];
  let scanned = false;
  let complete = true;
  while (queue.length) {
    const { file, isEntry } = queue.shift()!;
    const relative = path.relative(dir, file);
    if (relative.startsWith('..') || path.isAbsolute(relative) || visited.has(file)) continue;
    visited.add(file);
    let code: string;
    try {
      // The package entry must be scanned even when it is a large bundled file:
      // its direct imports are the only evidence available for detecting a cycle
      // back into an unshared workspace package. Keep the limit for files reached
      // through local imports so one large bundle cannot make the whole walk expensive.
      if (!isEntry && statSync(file).size > MAX_SCANNED_SOURCE_BYTES) {
        complete = false;
        continue;
      }
      code = readFileSync(file, 'utf-8');
      scanned = true;
    } catch {
      complete = false;
      continue;
    }
    for (const specifier of getRuntimeModuleSpecifiers(code)) {
      if (BARE_PACKAGE_SPECIFIER_RE.test(specifier) && !isBuiltin(specifier)) {
        into.add(specifier);
        continue;
      }
      const local = resolveLocalRuntimeImport(file, specifier);
      if (local) queue.push({ file: local, isEntry: false });
    }
  }
  return scanned && complete;
}

/**
 * Whether `dependency` is reachable from the shared package through the imports its source files
 * (and those of the workspace packages they pull in) actually evaluate. Unlike the manifest walk
 * above this ignores `import type` edges and stops at `node_modules` boundaries, so it approximates
 * the fallback's evaluation graph rather than the package's declared closure — in a monorepo the
 * latter covers far more than the module graph ever does.
 */
export function isSharedPackageRuntimeDependency(
  sharedKey: string,
  dependency: string,
  conditions?: readonly string[]
): boolean {
  const sharedPackage = getPackageName(sharedKey);
  const installed = getInstalledPackageJson(sharedPackage, { packageName: sharedPackage });
  // An installed package imports a workspace package only if a manifest declares it.
  if (
    installed &&
    isNodeModulePath(installed.dir) &&
    !isSharedPackageDependency(sharedKey, dependency)
  )
    return false;
  const result = getSharedPackageRuntimeDependencies(sharedKey, installed, conditions);
  return (
    result.dependencies.has(dependency) ||
    (!result.complete && isSharedPackageDependency(sharedKey, dependency))
  );
}

function getWorkspacePackageJson(sharedKey: string) {
  const packageName = getPackageName(sharedKey);
  const installed = getInstalledPackageJson(packageName, { packageName });
  return installed && !isNodeModulePath(installed.dir) ? installed : undefined;
}

function getSharedPackageRuntimeDependencies(
  sharedKey: string,
  installed: ReturnType<typeof getInstalledPackageJson>,
  conditions?: readonly string[]
) {
  const sharedPackage = getPackageName(sharedKey);
  const cacheKey = `${getPackageDetectionCwd()}\0${sharedKey}\0${JSON.stringify(conditions ?? null)}`;
  let result = sharedRuntimeDependencyCache.get(cacheKey);
  if (!result) {
    const reachable = new Set<string>();
    let complete = true;
    const visited = new Set<string>();
    const queue = [{ request: sharedKey, installed }];
    while (queue.length) {
      const { request, installed } = queue.shift()!;
      if (!installed) {
        complete = false;
        continue;
      }
      const visitKey = `${installed.dir}\0${request}`;
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);
      const specifiers = new Set<string>();
      const entry = getInstalledPackageEntry(request, {
        cwd: installed.dir,
        packageName: getPackageName(request),
        resolveSubpathWithRequire: false,
        ...(conditions !== undefined ? { conditions: [...conditions] } : {}),
      });
      if (!entry) {
        if (!collectAllRuntimeImports(installed.dir, specifiers)) complete = false;
      } else if (!collectReachableRuntimeImports(entry, installed.dir, specifiers)) {
        complete = false;
        collectAllRuntimeImports(installed.dir, specifiers);
      }
      for (const specifier of specifiers) {
        const dep = getPackageName(specifier);
        if (dep === sharedPackage) continue;
        reachable.add(dep);
        const manifest = getDependencyManifest(dep, installed.dir);
        // Only workspace packages get bundled into the fallback; a node_modules package stays a leaf.
        if (manifest && !isNodeModulePath(manifest.dir)) {
          queue.push({ request: specifier, installed: manifest });
        }
      }
    }
    result = { dependencies: reachable, complete };
    sharedRuntimeDependencyCache.set(cacheKey, result);
  }
  return result;
}

interface SharedExportUsage {
  sharedKey: string;
  request: string;
  exports: string[] | null;
}

// Only the first federation instance of a build resolves a shared import, so it hands the share to
// the remote containers built next to it: they materialize what is imported, as it does (#1586).
type SharedImportObserver = (shareSource: string, aliasedImport: string | undefined) => void;
const sharedImportObservers = new WeakMap<ViteConfig, Set<SharedImportObserver>>();

export function proxySharedModule(options: {
  shared?: NormalizedShared;
  federationOptions: NormalizedModuleFederationOptions;
  getParsePromise?: () => Promise<ParseCompletion | undefined>;
  onConsumeOnlyRequire?: (source: string) => void;
}): VitePlugin[] {
  const {
    shared = {},
    federationOptions,
    getParsePromise = () => Promise.resolve(undefined),
    onConsumeOnlyRequire,
  } = options;
  let _config: ViteConfig;
  // Vite 5 has no environment object; its instances share the resolved config.
  const getBuildImportAnalysis = (environment?: Environment) =>
    getImportAnalysis(environment ?? _config ?? options);
  let _command: MfCommand = 'serve';
  let isBundled = false;
  // Shares the map held when a parse timeout forced it out early (#1610).
  let sharesInForcedMap: Set<string> | undefined;
  let useDirectReactImport = false;
  let devServer: DevServer | undefined;
  // resolveId fires once per importing module. The loadShare virtual module,
  // prebuild path, import map, and host-auto-init are a pure function of the
  // shared source, so regenerating them on every resolution is redundant — a
  // singleton imported by N modules would rewrite all of it N times. Track which
  // sources have been materialized so the heavy writes happen at most once each.
  const materializedLoadShareSources = new Set<string>();
  const aliasedShareSources = new Set<string>();
  const usageMetaKey = `module-federation:shared-exports:${getFederationScopeKey(federationOptions)}`;
  const emittedTreeShakingProviders = new Set<string>();
  // Concrete share source -> share, rebuilt only when the used shares change, so the
  // dev resolve below doesn't scan every share for each absolute import.
  const concreteShareSources = new Map<string, string>();
  let concreteShareSourcesSize = -1;
  const hasTreeShakingShares = Object.values(shared).some(
    (share) => !!share.shareConfig.treeShaking
  );
  const hasAnalyzableShares = Object.values(shared).some((share) =>
    shouldAnalyzeSharedExports(share)
  );
  const getEnvironment = (context: HookContext, resolveOptions?: Pick<ResolveOptions, 'ssr'>) =>
    getTargetEnvironment(_config, context, resolveOptions);
  const sharedSourceResolver = createSharedSourceResolver(shared, (context, resolveOptions) => ({
    root: getPackageDetectionCwd(),
    conditions: getEnvironment(context, resolveOptions).exportConditions,
  }));
  const materializeLoadShare = (shareSource: string, key: string) => {
    materializedLoadShareSources.add(shareSource);
    writeLoadShareModule(shareSource, shared[key], federationOptions, { isBundled });
    if (shared[key].shareConfig.import !== false) {
      writePreBuildLibPath(shareSource, shared[key], federationOptions);
    }
    addUsedShares(shareSource, federationOptions);
    writeLocalSharedImportMap(federationOptions);
  };
  const recordSharedExports = (usages: SharedExportUsage[] = []) => {
    for (const { sharedKey, request, exports } of usages) {
      if (exports) recordTreeShakingExports(sharedKey, exports, request, federationOptions);
      else markTreeShakingPackageUnsafe(sharedKey, request, federationOptions);
    }
  };
  const observeSharedImport: SharedImportObserver = (shareSource, aliasedImport) => {
    const key = findSharedKey(shareSource, shared);
    if (!key || materializedLoadShareSources.has(shareSource)) return;
    if (aliasedImport && shared[key].shareConfig.import === undefined) {
      shared[key].shareConfig.import = aliasedImport;
    }
    materializeLoadShare(shareSource, key);
  };
  const refreshTreeShakingForEnvironment = (context: HookContext) =>
    refreshTreeShakingModules(federationOptions, getEnvironment(context));

  const normalizeTreeShakingOutputPath = (value: string) => {
    const normalized = normalizePathForImport(value);
    if (
      path.posix.isAbsolute(normalized) ||
      /^[A-Za-z]:\//.test(normalized) ||
      normalized.split('/').includes('..')
    ) {
      throw new Error(
        `Invalid treeShakingDir "${value}": absolute paths and parent segments are not allowed.`
      );
    }
    let start = normalized.startsWith('./') ? 2 : 0;
    let end = normalized.length;
    while (start < end && normalized.charCodeAt(start) === 47) start++;
    while (end > start && normalized.charCodeAt(end - 1) === 47) end--;
    return normalized.slice(start, end);
  };

  const getTreeShakingProviderFileName = (pkg: string, shareItem: ShareItem) => {
    const treeShaking = shareItem.shareConfig.treeShaking;
    if (!treeShaking) return undefined;

    const outputDir = federationOptions.treeShakingDir
      ? normalizeTreeShakingOutputPath(federationOptions.treeShakingDir)
      : undefined;

    const fileName = outputDir
      ? path.posix.join(outputDir, `${getTreeShakingSharedProviderName(pkg, federationOptions)}.js`)
      : undefined;

    if (!fileName) return undefined;
    return fileName;
  };

  const emitTreeShakingProvider = (
    context: Pick<Rollup.PluginContext, 'emitFile'> & HookContext,
    pkg: string,
    shareItem: ShareItem
  ) => {
    if (!isGraphBundled(context, _command) || emittedTreeShakingProviders.has(pkg)) return;
    if (!hasTreeShakingSharedProvider(pkg, shareItem, federationOptions)) return;

    const fileName = getTreeShakingProviderFileName(pkg, shareItem);
    context.emitFile({
      type: 'chunk',
      id: getTreeShakingSharedProviderImportId(pkg, federationOptions),
      name: getTreeShakingSharedProviderName(pkg, federationOptions),
      ...(fileName ? { fileName } : {}),
    });
    emittedTreeShakingProviders.add(pkg);
  };

  return [
    {
      name: 'generateLocalSharedImportMap',
      enforce: 'post',
      configureServer(server) {
        devServer = server;
        setLocalSharedImportMapInvalidator(() => {
          // Vite 6+ exposes `server.moduleGraph` as a mixed client+SSR graph.
          // Invalidating through it marks the SSR module stale, and an in-flight
          // SSR ModuleRunner then re-enters the map before `usedShared` exists.
          const graph: {
            getModuleById(id: string): object | undefined;
            invalidateModule(module: object): void;
          } = server.environments?.client?.moduleGraph ?? server.moduleGraph;
          const module = graph.getModuleById(getResolvedLocalSharedImportMapId(federationOptions));
          if (module) graph.invalidateModule(module);
        }, federationOptions);
      },
      resolveId: {
        filter: { id: FEDERATION_ID_RE },
        handler(source) {
          // Vite's bundled dev mode (Rolldown lazy compilation) re-resolves the
          // already-resolved "\0" id from the lazy wrapper; match it as well so the
          // module is bundled instead of being left as an unfetchable external.
          const resolvedId = getResolvedLocalSharedImportMapId(federationOptions);
          if (source === getLocalSharedImportMapPath(federationOptions) || source === resolvedId) {
            return resolvedId;
          }
        },
      },

      load: {
        filter: { id: FEDERATION_ID_RE },
        handler(id) {
          if (id === getResolvedLocalSharedImportMapId(federationOptions)) {
            return getParsePromise().then((completion) => {
              const reason = completion?.reason;
              if (reason === 'timeout' || reason === 'idle-timeout') {
                sharesInForcedMap = new Set(getUsedShares(federationOptions));
              }
              // Export analysis is additive across the module graph. Materialize
              // and emit optimized providers only when the shared map itself is
              // finalized, immediately before Rollup discovers their imports.
              refreshTreeShakingForEnvironment(this);
              const providerPackages = new Set([
                ...Object.keys(shared).filter(
                  (pkg) => !getSharedRequest(pkg, shared[pkg]).endsWith('/')
                ),
                ...getUsedShares(federationOptions),
              ]);
              for (const pkg of providerPackages) {
                const sharedKey = findSharedKey(pkg, shared);
                const shareItem = shared[pkg] || (sharedKey ? shared[sharedKey] : undefined);
                if (shareItem) emitTreeShakingProvider(this, pkg, shareItem);
              }
              return generateLocalSharedImportMap(
                federationOptions,
                getEnvironment(this).exportConditions
              );
            });
          }
        },
      },
      buildEnd(error) {
        const written = sharesInForcedMap;
        sharesInForcedMap = undefined;
        if (error || !written) return;
        const missing = [...getUsedShares(federationOptions)].filter((pkg) => !written.has(pkg));
        if (missing.length > 0) {
          this.error(
            `[Module Federation] the shared map was written before the module graph finished parsing and misses: ${missing.join(', ')}. Increase moduleParseIdleTimeout (or moduleParseTimeout).`
          );
        }
      },
      closeBundle() {
        if (devServer) return;
        setLocalSharedImportMapInvalidator(undefined, federationOptions);
      },
    },
    {
      name: 'proxyPreBuildShared',
      enforce: 'post',
      config(config, { command }) {
        _command = command;
        isBundled = isClientBundled(config, command);
        setPackageDetectionCwd(path.resolve(config.root ?? ''));
        setTreeShakingBuildMode(isBundled, federationOptions);
        resetTreeShakingExports(federationOptions);
        emittedTreeShakingProviders.clear();
        sharedSourceResolver.clear();
        sharedDependencyCache.clear();
        dependencyManifestCache.clear();
        sharedRuntimeDependencyCache.clear();
        workspacePackageNameCache.clear();
        const isVinext = hasPackageDependency('vinext');
        const isAstro = hasPackageDependency('astro');
        useDirectReactImport = isVinext || isAstro;
        if (!isBundled) {
          excludeSharedSubDependencies(shared);
        }
      },
      configResolved(config) {
        _config = config;
        if (isBundled && isRemoteContainer(federationOptions)) {
          let observers = sharedImportObservers.get(config);
          if (!observers) sharedImportObservers.set(config, (observers = new Set()));
          observers.add(observeSharedImport);
        }

        // Write virtual module files and register provider metadata eagerly.
        // Materialization stays tied to imports observed by resolveId below.
        // The deadlock that previously occurred here (localSharedImportMap
        // referencing prebuild modules → Vite re-optimization → deadlock)
        // is now prevented by adding prebuild IDs to optimizeDeps.include
        // in the config hook (pluginConfiguredShares), so Vite
        // pre-bundles them upfront without triggering re-optimization.
        Object.keys(shared).forEach((key) => {
          if (key.endsWith('/') || getSharedRequest(key, shared[key]).endsWith('/')) return;
          const runtimeKey = getSharedRuntimeKey(key, shared[key]);
          if (useDirectReactImport && runtimeKey === 'react') {
            addConfiguredShare(runtimeKey, federationOptions);
            return;
          }
          writeLoadShareModule(runtimeKey, shared[key], federationOptions, { isBundled });
          // Skip prebuild for shared deps with import: false — the host must
          // provide them, so no local fallback source is needed.
          if (shared[key].shareConfig.import !== false) {
            writePreBuildLibPath(runtimeKey, shared[key], federationOptions);
          }
          addConfiguredShare(runtimeKey, federationOptions);
        });
        writeLocalSharedImportMap(federationOptions);
        refreshHostAutoInit(federationOptions, { isBundled });
      },
      watchChange() {
        sharedSourceResolver.clear();
      },
      options(inputOptions) {
        return addCacheKeyInput(inputOptions, () => {
          const conditions = getEnvironment(this).exportConditions;
          return Object.entries(shared).map(([key, share]) => {
            const request = getSharedRequest(key, share);
            const installed = getWorkspacePackageJson(request);
            if (!installed) return;
            const { dependencies, complete } = getSharedPackageRuntimeDependencies(
              request,
              installed,
              conditions
            );
            return [request, installed.packageJson.exports, [...dependencies].sort(), complete];
          });
        });
      },
      buildStart() {
        sharedSourceResolver.clear();
        patchRolldownResolveOptionKeys(this);
        if (!isGraphBundled(this, _command)) return;
        if (hasAnalyzableShares) getBuildImportAnalysis(this.environment).clear();
        resetTreeShakingExports(federationOptions);
        emittedTreeShakingProviders.clear();
        refreshTreeShakingForEnvironment(this);
      },
      buildEnd() {
        if (isGraphBundled(this, _command) && hasAnalyzableShares) {
          getBuildImportAnalysis(this.environment).clear();
        }
      },
      shouldTransformCachedModule() {
        // Watch builds must revisit cached importers after the per-build usage
        // map is reset, otherwise only changed files contribute usedExports.
        return isBundled && hasAnalyzableShares;
      },
      transform: {
        cache: true,
        filter: hasAnalyzableShares ? undefined : { id: { exclude: /.*/ } },
        async handler(code, id, transformOptions) {
          if (!isGraphBundled(this, _command) || !hasAnalyzableShares) {
            return;
          }
          const usage: SharedExportUsage[] = [];
          await collectTreeShakingImports(
            code,
            id,
            shared,
            async (source, shares) => {
              const request = await sharedSourceResolver.resolve(this, source, transformOptions);
              return request ? findSharedKey(request, shares) : undefined;
            },
            (sharedKey, exports, request = sharedKey) =>
              usage.push({ sharedKey, request, exports: [...exports] }),
            (sharedKey, request = sharedKey) => usage.push({ sharedKey, request, exports: null }),
            getBuildImportAnalysis(this.environment)
          );
          recordSharedExports(usage);
          if (usage.length > 0) return { meta: { [usageMetaKey]: usage } };
        },
      },
    },
    {
      name: 'proxyPreBuildShared:tree-shaking-graph',
      enforce: 'pre',
      ...bundledOnly,
      apply: (config, env) => hasTreeShakingShares && bundledOnly.apply(config, env),
      resolveId: {
        cache: true,
        async handler(source, importer, resolveOptions) {
          if (isSharedEntryLookup(source, importer, resolveOptions)) return;
          const sourceToken = getTreeShakingGraphToken(source);
          const importerToken = getTreeShakingGraphToken(importer);
          const token = sourceToken || importerToken;
          if (!token) return;

          const cleanSource = normalizePathForImport(stripTreeShakingGraphQuery(source));
          const cleanImporter = importer
            ? normalizePathForImport(stripTreeShakingGraphQuery(importer))
            : undefined;

          // Dependencies that are independently configured as shared keep using
          // their ordinary federation wrapper. Everything else inherits the
          // graph token so the optimized provider cannot be merged with the full
          // fallback's dependency graph.
          if (!sourceToken && importerToken) {
            const request = await sharedSourceResolver.resolve(this, cleanSource, resolveOptions);
            const nestedSharedKey = request ? findSharedKey(request, shared) : undefined;
            if (
              nestedSharedKey &&
              getPackageName(nestedSharedKey) !== getPackageName(importerToken)
            ) {
              return this.resolve(cleanSource, cleanImporter, {
                ...resolveOptions,
                skipSelf: true,
              });
            }
          }

          const projectResolvedSource = sourceToken
            ? tryResolveFromProjectRoot(
                cleanSource,
                getEnvironment(this, resolveOptions).exportConditions
              ) || cleanSource
            : cleanSource;
          const resolved = await this.resolve(projectResolvedSource, cleanImporter, {
            ...resolveOptions,
            custom: {
              ...resolveOptions.custom,
              __mfTreeShakingGraph: true,
            },
            skipSelf: true,
          });
          if (!resolved || resolved.external) return resolved;
          // Bundler/plugin virtual modules generally require an exact id in their
          // load hook (for example Vite's preload helper). Appending an unknown
          // query would make them unloadable; their own implementation is build
          // infrastructure rather than part of the shared package graph.
          if (resolved.id.startsWith('\0')) return resolved;

          return {
            ...resolved,
            id: addTreeShakingGraphQuery(normalizePathForImport(resolved.id), token),
          };
        },
      },
    },
    {
      name: 'proxyPreBuildShared:resolve-shared-loadShare',
      enforce: 'pre',
      resolveId: {
        // Run ahead of other pre plugins (e.g. vite-tsconfig-paths), as the resolve.alias this
        // replaced did, so a share they would resolve to its source is still proxied.
        order: 'pre',
        cache: true,
        filter: { id: getSharedSourceFilter(shared) },
        async handler(source, importer, resolveOptions) {
          if (
            isSharedEntryLookup(source, importer, resolveOptions) ||
            resolveOptions.custom?.__mfTreeShakingGraph ||
            isAssetLikeImport(source) ||
            (importer && UNPROXIED_IMPORTER_RE.test(importer))
          ) {
            return;
          }
          const sharedSource = await sharedSourceResolver.resolve(this, source, resolveOptions);
          if (!sharedSource) return;
          const key = findSharedKey(sharedSource, shared);
          if (!key) return;

          // Hard-stop proxying bare React in dev. Vite's RSC pipeline expects
          // the native server React entry.
          if (useDirectReactImport && (key === 'react' || source === 'react')) return;

          const shouldSkipTaggedImporterProxy = (
            sharedKey: string,
            tag: VirtualModuleTag
          ): boolean => {
            if (!importer?.includes(tag)) return false;

            const taggedModule = VirtualModule.findModule(tag, importer);
            if (!taggedModule) return true;

            // Only skip a wrapper's own fallback import. Cross-wrapper shared imports
            // still need proxying, e.g. @fortawesome/vue-fontawesome -> vue.
            return (
              taggedModule.name === sharedKey ||
              matchesSharedSource(sharedSource, taggedModule.name)
            );
          };

          // A shared package's own files must keep ordinary internal module edges.
          // Compare package roots because `key` may be an explicit subpath or a
          // trailing-slash wildcard share key.
          const importerPackage = getSharedPackageFromFile(importer, shared);
          if (
            importerPackage === getPackageName(key) &&
            keepsOwnPackageEdge(sharedSource, importer, key, shared)
          )
            return;
          // A dependency of the shared package that imports it back (a package-level
          // cycle) keeps its ordinary edge too. Proxying it would place the loadShare
          // glue inside the package's own evaluation cycle, where the glue's eager
          // export reads run before the fallback body has initialized.
          // An unshared workspace importer is judged by the imports the shared package
          // evaluates, not by its manifest closure: in a monorepo that closure reaches
          // most of the workspace through type-only dependencies, and an ordinary edge
          // there binds the importer to the local fallback even when a host provides
          // the singleton.
          // A consume-only share (`import: false`) has no local fallback for an ordinary edge to stay
          // coherent with: keeping the edge would inline the share's source into this container, a
          // second instance next to the one the host provides. Such a share is always proxied.
          if (importerPackage && shared[key].shareConfig.import !== false) {
            const importerIsUnsharedWorkspacePackage =
              !isNodeModulePath(importer!) && !isConfiguredSharedPackage(importerPackage, shared);
            const request = getSharedRequest(key, shared[key]);
            if (request.endsWith('/') && getWorkspacePackageJson(request)) markNotCacheable(this);
            const runtimeDependencyRequest =
              request.endsWith('/') && matchesSharedSource(sharedSource, key, shared[key])
                ? sharedSource
                : request;
            const keepsOrdinaryEdge = importerIsUnsharedWorkspacePackage
              ? isSharedPackageRuntimeDependency(
                  runtimeDependencyRequest,
                  importerPackage,
                  getEnvironment(this, resolveOptions).exportConditions
                )
              : isSharedPackageDependency(request, importerPackage);
            if (keepsOrdinaryEdge) return;
          }
          if (
            shouldSkipTaggedImporterProxy(key, LOAD_SHARE_TAG) ||
            shouldSkipTaggedImporterProxy(key, PREBUILD_TAG)
          ) {
            // A plugin that resolves the import again from another importer (Nuxt pins `vue`) gets
            // the wrapper, which would make the wrapper or its fallback import itself (#1638).
            const resolved = await this.resolve(source, importer, {
              ...resolveOptions,
              skipSelf: true,
            });
            if (!resolved?.id.includes(LOAD_SHARE_TAG)) return resolved;
            const localEntry = tryResolveFromProjectRoot(
              getPrebuildResolutionSource(sharedSource, shared[key])
            );
            // On a server, `localEntry` alone can bundle a second copy of the share: Vite
            // externalizes package names, never file paths, so `vue/server-renderer` would keep
            // loading the external `vue` while the app renders with the bundled one.
            // A marker in `custom` can't stop the other plugin from sending the lookup back,
            // because it may answer from a cache with one result per package name, as Nuxt's
            // `nuxt:vue-packages` does. It leaves imports from inside the package alone, though, so
            // look the name up from there to learn whether Vite keeps the package external.
            const ownResolved = localEntry
              ? await this.resolve(source, localEntry, { ...resolveOptions, skipSelf: true })
              : undefined;
            return ownResolved?.external ? ownResolved : localEntry;
          }
          const shareSource =
            key === 'vue' && sharedSource.startsWith('vue/dist/') ? key : sharedSource;
          if (
            shouldKeepSharedImportLocal(
              shareSource,
              importer,
              key,
              shared,
              importerPackage,
              federationOptions
            )
          ) {
            const localSource = getPrebuildResolutionSource(shareSource, shared[key]);
            // A sibling prebuild would re-enter Vite's CommonJS proxy on Vite 5–7.
            return tryResolveFromProjectRoot(localSource) || localSource;
          }
          if (!isServerContext(this, Boolean(resolveOptions.ssr))) {
            addBundledPackage(importer, federationOptions);
          }
          const loadSharePath = getLoadShareModulePath(shareSource, federationOptions);
          // A share that only an alias or tsconfig `paths` resolves has no package for the
          // virtual fallback modules to import by name, and they have no location on disk for an
          // importer-relative resolver. Import the file this importer resolves it to (#1587).
          // Every overlapping call awaits its own lookup, so none returns the stale wrapper.
          let aliasedImport: string | undefined;
          if (
            shareSource === key &&
            shared[key].shareConfig.import === undefined &&
            !isPackageInstalled(key)
          ) {
            const resolved = await resolveInternally(this, source, importer, resolveOptions);
            if (resolved && !resolved.external && path.isAbsolute(resolved.id)) {
              aliasedImport = shared[key].shareConfig.import = resolved.id;
              aliasedShareSources.add(shareSource);
            }
          }
          if (aliasedShareSources.has(shareSource) || !isPackageNameDecodable(shareSource)) {
            markNotCacheable(this);
          }
          if (!materializedLoadShareSources.has(shareSource)) {
            materializeLoadShare(shareSource, key);
            for (const observe of (_config && sharedImportObservers.get(_config)) || []) {
              if (observe !== observeSharedImport) observe(shareSource, aliasedImport);
            }
          }
          if (
            shared[key].shareConfig.import === false &&
            resolveOptions.custom?.['node-resolve']?.isRequire
          ) {
            onConsumeOnlyRequire?.(shareSource);
          }
          // The id that the virtual module resolver returns, without another run of every resolver.
          return { id: `\0${loadSharePath}` };
        },
      },
      options(inputOptions) {
        return restoreCachedModules(inputOptions, (module) => {
          for (const importedId of [...module.importedIds, ...module.dynamicallyImportedIds]) {
            const shareSource = getOwnedCachedLoadSharePkg(importedId, federationOptions);
            if (!shareSource) continue;
            if (!isServerBuildContext(this, _config))
              addBundledPackage(module.id, federationOptions);
            observeSharedImport(shareSource, undefined);
            for (const observe of (_config && sharedImportObservers.get(_config)) || [])
              observe(shareSource, undefined);
          }
          recordSharedExports(module.meta[usageMetaKey]);
        });
      },
    },
    {
      name: 'proxyPreBuildShared:resolve-prebuild',
      enforce: 'pre',
      resolveId: {
        cache: true,
        filter: { id: [FEDERATION_ID_RE, ABSOLUTE_PATH_RE] },
        async handler(source, importer) {
          // Vite serves a file path as is. Resolving the share by name from the dependency
          // that installs it gets the pre-bundled copy instead (#1524).
          if (!isGraphBundled(this, _command) && path.isAbsolute(source)) {
            if (isNodeModulePath(source)) markNotCacheable(this);
            // Vite ids use forward slashes; concrete sources are native paths on Windows.
            const usedShares = getUsedShares(federationOptions);
            if (concreteShareSourcesSize !== usedShares.size) {
              concreteShareSourcesSize = usedShares.size;
              concreteShareSources.clear();
              for (const used of usedShares) {
                const concrete = getConcreteSharedImportSource(used);
                if (concrete) concreteShareSources.set(concrete.replaceAll('\\', '/'), used);
              }
            }
            const share = concreteShareSources.get(source.replaceAll('\\', '/'));
            if (!share) return;
            const packageName = getPackageName(share);
            const dependent = findPackageInDependents(packageName, getPackageDetectionCwd());
            if (!dependent) return;
            const dependentPackageJson = path.join(dependent.dependentDir, 'package.json');
            return resolveInternally(this, share, dependentPackageJson);
          }
          if (!source.includes(PREBUILD_TAG)) return;
          if (source.startsWith('.')) return;

          const module = assertModuleFound(PREBUILD_TAG, source);
          const pkgName = module.name;
          const importSource = getPrebuildResolutionSource(
            pkgName,
            getPreBuildShareItem(pkgName, federationOptions)
          );

          if (isGraphBundled(this, _command)) {
            return this.resolve(importSource, importer, { skipSelf: true });
          }

          const direct = tryResolveFromProjectRoot(importSource);
          const directSource = direct && !isNodeModulePath(direct) ? direct : undefined;
          const resolved = await this.resolve(directSource || importSource, importer, {
            skipSelf: true,
          });
          if (!resolved?.id) return;
          const result = resolved.id;
          if (!_config || result.includes(_config.cacheDir)) {
            if (directSource) {
              return (
                (await this.resolve(directSource, importer, { skipSelf: true })) || {
                  id: directSource,
                }
              );
            }
            return resolved;
          }
          // Fix localSharedImportMap import id
          return await this.resolve(result, importer, { skipSelf: true });
        },
      },
    },
  ];
}
