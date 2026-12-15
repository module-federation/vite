/**
 * vm.SourceTextModule strategy for loading remote SSR entries.
 *
 * Unlike the temp-file strategy (which rewrites bare shared imports to
 * host-resolved file:// paths at fetch time), this strategy evaluates the
 * remote's ESM graph with `vm.SourceTextModule` in a fresh context per loaded
 * build (see createIsolatedContext) and resolves bare imports through a linker, in order:
 *
 *  1. The host's federation share scope — `instance.loadShare(name)` on the
 *     global `__FEDERATION__` instances. This restores real share-scope
 *     semantics (version negotiation, loaded-first reuse) on the server.
 *  2. The build-time `resolvedShared` file map (same source as the temp-file
 *     strategy) as a fallback when no instance shares the package.
 *  3. Plain host `import(specifier)` for everything else (node builtins,
 *     packages the remote expects the host to provide).
 *
 * Requires Node with `--experimental-vm-modules`; callers must check
 * `isVmStrategyAvailable()` and fall back to the temp-file strategy when the
 * API is missing.
 */
import { neutralizeBrowserPreloadHelpers, SsrEntryHttpError } from './ssrEntryLoader';
import {
  DEFAULT_SSR_FETCH_MAX_BYTES,
  DEFAULT_SSR_FETCH_TIMEOUT_MS,
  fetchWithTimeout,
  getBodyPreview,
  readResponseTextBounded,
} from './fetchWithTimeout';
import { isAbsoluteUrl, isHttpUrl } from './buildPaths';
import { findSharedKey, type SharedKeyLookup } from './sharedKeyMatcher';
import { resolveSharedPath } from './ssrEntryLoader';

interface VmStrategyOptions {
  resolvedShared: Record<string, string>;
  shareScopeName: string;
  versionKey: string;
  fetchTimeoutMs?: number;
  fetchMaxBytes?: number;
  cacheContext: object;
  federationInstance?: object;
  /**
   * Remote entry URL (the one hosts configure and pass to `revalidate()`) that
   * owns this graph. Scopes cache invalidation to that remote. Defaults to the
   * SSR entry URL being loaded.
   */
  rootEntryUrl?: string;
  /** The entry graph's own `vm.Context` (set by loadViaVmStrategy). */
  context?: object;
}

// Minimal structural typings for the experimental vm module APIs so this file
// compiles without @types/node exposing them (they are flag-gated).
interface VmModule {
  status: 'unlinked' | 'linking' | 'linked' | 'evaluating' | 'evaluated' | 'errored';
  identifier: string;
  namespace: unknown;
  dependencySpecifiers?: readonly string[];
  link(linker: Linker): Promise<void>;
  evaluate(): Promise<void>;
}

type Linker = (specifier: string, referencingModule: VmModule) => VmModule | Promise<VmModule>;

interface VmApi {
  SourceTextModule: new (
    code: string,
    options: {
      identifier?: string;
      context?: object;
      initializeImportMeta?: (meta: { url?: string }) => void;
      importModuleDynamically?: (
        specifier: string,
        referencingModule: VmModule
      ) => VmModule | Promise<VmModule>;
    }
  ) => VmModule;
  SyntheticModule: new (
    exportNames: string[],
    evaluateCallback: () => void,
    options?: { identifier?: string; context?: object }
  ) => VmModule & { setExport(name: string, value: unknown): void };
  createContext(sandbox: object): object;
  runInContext(code: string, context: object): unknown;
}

let vmApiPromise: Promise<VmApi | null> | undefined;
async function getVmApi(): Promise<VmApi | null> {
  if (!vmApiPromise) {
    vmApiPromise = (async () => {
      try {
        const vm = (await import(/* @vite-ignore */ 'vm')) as unknown as Partial<VmApi>;
        if (typeof vm.SourceTextModule !== 'function' || typeof vm.SyntheticModule !== 'function') {
          return null;
        }
        return vm as VmApi;
      } catch {
        return null;
      }
    })();
  }
  return vmApiPromise;
}

export async function isVmStrategyAvailable(): Promise<boolean> {
  return (await getVmApi()) !== null;
}

// ---------------------------------------------------------------------------
// Share-scope resolution for bare specifiers
// ---------------------------------------------------------------------------

interface FederationInstanceLike {
  options?: {
    shared?: Record<
      string,
      { scope?: string | string[]; shareConfig?: { import?: unknown } } | undefined
    >;
  };
  loadShare?: (name: string) => Promise<false | (() => unknown | undefined) | undefined>;
}

export function findVmSharedKey(
  specifier: string,
  shared: SharedKeyLookup | undefined
): string | undefined {
  return findSharedKey(specifier, shared);
}

function getFederationInstances(): FederationInstanceLike[] {
  const federation = (
    globalThis as { __FEDERATION__?: { __INSTANCES__?: FederationInstanceLike[] } }
  ).__FEDERATION__;
  return federation?.__INSTANCES__ ?? [];
}

/**
 * Resolve a bare specifier to a module namespace: share scope first, then the
 * build-time resolvedShared file map, then plain host import.
 */
async function loadBareModule(specifier: string, options: VmStrategyOptions): Promise<unknown> {
  const owner = options.federationInstance as FederationInstanceLike | undefined;
  const instances = owner ? [owner] : getFederationInstances();
  for (const instance of instances) {
    if (typeof instance?.loadShare !== 'function') continue;
    // Only consult instances that actually declare the package as shared —
    // loadShare on an unknown package can register it as a side effect.
    const shared = instance.options?.shared;
    const sharedKey = findVmSharedKey(specifier, shared);
    const shareConfig = sharedKey ? shared?.[sharedKey] : undefined;
    if (!shareConfig) continue;
    const scopes = Array.isArray(shareConfig.scope)
      ? shareConfig.scope
      : [shareConfig.scope ?? 'default'];
    if (!scopes.includes(options.shareScopeName)) continue;
    try {
      const factory = await instance.loadShare(specifier);
      if (typeof factory === 'function') {
        const shared = factory();
        if (shared) return shared;
      }
    } catch {
      // Try the next instance / fallback chain.
    }
  }

  const resolvedPath = await resolveSharedPath(specifier, options.resolvedShared);
  if (resolvedPath) {
    // `file://${path}` would misread `#`, `?` and `%` in the path as URL syntax.
    let url = resolvedPath;
    if (!isAbsoluteUrl(url)) {
      const { pathToFileURL } = (await import(/* @vite-ignore */ 'url')) as typeof import('url');
      url = pathToFileURL(url).href;
    }
    return import(/* @vite-ignore */ /* webpackIgnore: true */ url);
  }

  const namespace = await import(/* @vite-ignore */ specifier);
  return specifier === 'module' || specifier === 'node:module'
    ? withRemoteCreateRequire(namespace as typeof import('module'), options.resolvedShared)
    : namespace;
}

/**
 * Remote modules keep their http(s) URL as `import.meta.url`, which Node's
 * `createRequire` rejects. Rolldown's runtime for Node-targeted output calls
 * `createRequire(import.meta.url)` as soon as a bundled CommonJS module
 * requires an external, so hand remote modules a `createRequire` that resolves
 * those URLs from the app root — the base the temp-file strategy's temp files
 * resolve from. Its `require` also pins `resolvedShared` specifiers to the
 * same files the linker loads for the matching imports, so a bundled
 * `__require("react")` cannot reach a second copy of a shared package.
 */
async function withRemoteCreateRequire(
  nodeModule: typeof import('module'),
  resolvedShared: Record<string, string>
): Promise<unknown> {
  const { pathToFileURL } = (await import(/* @vite-ignore */ 'url')) as typeof import('url');
  const appRoot = pathToFileURL(`${process.cwd()}/`);
  const pin = (id: string) => resolvedShared[id] ?? id;
  return {
    ...nodeModule,
    createRequire: (filename: string | URL) => {
      const require = nodeModule.createRequire(isHttpUrl(String(filename)) ? appRoot : filename);
      const resolve = ((id, options) =>
        require.resolve(pin(id), options)) as NodeRequire['resolve'];
      resolve.paths = require.resolve.paths;
      return Object.assign((id: string) => require(pin(id)), require, { resolve });
    },
  };
}

function createSyntheticModule(
  vm: VmApi,
  specifier: string,
  namespace: unknown,
  context?: object
): VmModule {
  const source =
    namespace && typeof namespace === 'object'
      ? (namespace as Record<string, unknown>)
      : { default: namespace };
  const exportNames = new Set(Object.keys(source));
  exportNames.add('default');

  const syntheticModule = new vm.SyntheticModule(
    [...exportNames],
    () => {
      for (const exportName of exportNames) {
        if (exportName === 'default') {
          syntheticModule.setExport(
            'default',
            source.default !== undefined ? source.default : namespace
          );
        } else {
          syntheticModule.setExport(exportName, source[exportName]);
        }
      }
    },
    { identifier: `mf-shared:${specifier}`, context }
  );
  return syntheticModule;
}

// ---------------------------------------------------------------------------
// HTTP module graph
// ---------------------------------------------------------------------------

// `${versionKey}::${url}` → module. Version-keyed so a remote redeploy loads a
// fresh graph instead of the cached one.
const httpModuleCache = new Map<string, Promise<VmModule>>();
// Evaluated entry namespaces, same keying.
const namespaceCache = new Map<string, Promise<unknown>>();
// A module URL can be shared by more than one remote graph. Track graph owners
// separately so scoped invalidation can retire only the owners belonging to a
// revalidated remote while preserving a module still used by another graph.
const httpModuleCacheOwners = new Map<string, Set<string>>();
const namespaceCacheOwners = new Map<string, Set<string>>();
const linkQueues = new WeakMap<object, Promise<void>>();
const moduleDependencies = new WeakMap<VmModule, Promise<Map<string, VmModule>>>();

const contextIds = new WeakMap<object, number>();
let nextContextId = 1;

function getContextId(context: object): number {
  let id = contextIds.get(context);
  if (id === undefined) {
    id = nextContextId++;
    contextIds.set(context, id);
  }
  return id;
}

function getVmCacheContextKey(options: VmStrategyOptions): string {
  return JSON.stringify([
    getContextId(options.cacheContext),
    options.shareScopeName,
    Object.entries(options.resolvedShared).sort(([left], [right]) => left.localeCompare(right)),
  ]);
}

function addVmCacheOwner(
  ownersByCacheKey: Map<string, Set<string>>,
  cacheKey: string,
  rootEntryUrl: string | undefined
): void {
  if (!rootEntryUrl) return;
  const owners = ownersByCacheKey.get(cacheKey) ?? new Set<string>();
  owners.add(rootEntryUrl);
  ownersByCacheKey.set(cacheKey, owners);
}

function clearOwnedVmCache<T>(
  cache: Map<string, T>,
  ownersByCacheKey: Map<string, Set<string>>,
  remoteEntryUrl: string | undefined
): void {
  for (const [cacheKey, owners] of ownersByCacheKey) {
    if (remoteEntryUrl !== undefined && !owners.delete(remoteEntryUrl)) continue;
    if (remoteEntryUrl !== undefined && owners.size > 0) continue;

    cache.delete(cacheKey);
    ownersByCacheKey.delete(cacheKey);
  }
}

/**
 * Drop cached VM module graphs after a remote revalidation. A module graph can
 * contain URLs from another origin, and one origin can serve several remotes,
 * so ownership is tracked by the owning remote entry URL rather than inferred
 * from each module URL. A module shared by several graphs stays cached while
 * another remote still owns it.
 */
export function clearVmStrategyCaches(remoteEntryUrl?: string): void {
  clearOwnedVmCache(httpModuleCache, httpModuleCacheOwners, remoteEntryUrl);
  clearOwnedVmCache(namespaceCache, namespaceCacheOwners, remoteEntryUrl);
}

async function fetchModuleSource(
  url: string,
  fetchTimeoutMs?: number,
  fetchMaxBytes?: number
): Promise<string> {
  const res = await fetchWithTimeout(url, {}, fetchTimeoutMs);
  const text = await readResponseTextBounded(
    res,
    fetchMaxBytes ?? DEFAULT_SSR_FETCH_MAX_BYTES,
    url
  );
  if (!res.ok) {
    throw new SsrEntryHttpError(url, res.status, res.statusText, getBodyPreview(text));
  }
  return neutralizeBrowserPreloadHelpers(text);
}

/** Resolve a specifier against the referencing module's URL; null for bare specifiers. */
function resolveSpecifierUrl(specifier: string, referencerUrl: string): string | null {
  if (isHttpUrl(specifier)) return specifier;
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')) {
    return new URL(specifier, referencerUrl).href;
  }
  return null;
}

function getHttpModule(vm: VmApi, url: string, options: VmStrategyOptions): Promise<VmModule> {
  const cacheKey = JSON.stringify([
    getVmCacheContextKey(options),
    options.fetchTimeoutMs ?? DEFAULT_SSR_FETCH_TIMEOUT_MS,
    options.fetchMaxBytes ?? DEFAULT_SSR_FETCH_MAX_BYTES,
    options.versionKey,
    url,
    options.context && getContextId(options.context),
  ]);
  addVmCacheOwner(httpModuleCacheOwners, cacheKey, options.rootEntryUrl);
  if (!httpModuleCache.has(cacheKey)) {
    httpModuleCache.set(
      cacheKey,
      (async () => {
        const code = await fetchModuleSource(url, options.fetchTimeoutMs, options.fetchMaxBytes);
        return new vm.SourceTextModule(code, {
          identifier: url,
          context: options.context,
          initializeImportMeta(meta) {
            meta.url = url;
          },
          importModuleDynamically: (specifier, referencingModule) =>
            importDynamically(vm, specifier, referencingModule, options),
        });
      })().catch((error) => {
        httpModuleCache.delete(cacheKey);
        httpModuleCacheOwners.delete(cacheKey);
        throw error;
      })
    );
  }
  return httpModuleCache.get(cacheKey)!;
}

async function linkModule(
  vm: VmApi,
  specifier: string,
  referencingModule: VmModule,
  options: VmStrategyOptions
): Promise<VmModule> {
  const url = resolveSpecifierUrl(specifier, referencingModule.identifier);
  if (url) return getHttpModule(vm, url, options);
  return createSyntheticModule(
    vm,
    specifier,
    await loadBareModule(specifier, options),
    options.context
  );
}

async function prepareModuleGraph(
  vm: VmApi,
  module: VmModule,
  options: VmStrategyOptions
): Promise<Linker> {
  const graph = new Map<VmModule, Map<string, VmModule>>();
  const visit = async (module: VmModule): Promise<void> => {
    if (graph.has(module) || module.status !== 'unlinked') return;
    // Mark before following dependencies so ordinary static cycles terminate.
    graph.set(module, new Map());
    let dependencies = moduleDependencies.get(module);
    if (!dependencies) {
      dependencies = Promise.all(
        (module.dependencySpecifiers ?? []).map(async (specifier) => {
          const dependency = await linkModule(vm, specifier, module, options);
          return [specifier, dependency] as const;
        })
      ).then((entries) => new Map(entries));
      moduleDependencies.set(module, dependencies);
      void dependencies.catch(() => moduleDependencies.delete(module));
    }
    const resolved = await dependencies;
    graph.set(module, resolved);
    await Promise.all([...resolved.values()].map(visit));
  };

  // loadShare can initialize another remote in this same cache context. Do
  // that work before taking the native link queue, otherwise the nested entry
  // waits behind the graph whose share resolution is waiting for that entry.
  await visit(module);
  return (specifier, referencingModule) => graph.get(referencingModule)!.get(specifier)!;
}

async function linkModuleGraph(
  vm: VmApi,
  module: VmModule,
  options: VmStrategyOptions
): Promise<void> {
  const linker = await prepareModuleGraph(vm, module, options);
  // Concurrent native links can race on a shared, still-linking descendant.
  // Keep them serialized after share resolution has finished.
  const { cacheContext } = options;
  const previous = linkQueues.get(cacheContext) ?? Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(async () => {
      if (module.status === 'unlinked') await module.link(linker);
    });
  linkQueues.set(cacheContext, current);
  try {
    await current;
  } finally {
    if (linkQueues.get(cacheContext) === current) linkQueues.delete(cacheContext);
  }
}

async function importDynamically(
  vm: VmApi,
  specifier: string,
  referencingModule: VmModule,
  options: VmStrategyOptions
): Promise<VmModule> {
  const module = await linkModule(vm, specifier, referencingModule, options);
  await linkModuleGraph(vm, module, options);
  if (module.status === 'linked') await module.evaluate();
  return module;
}

/**
 * A fresh realm for one entry graph, so globals the remote creates are freed
 * with it instead of accumulating on the host's `globalThis`. It sees the
 * host's Node globals (`process`, `fetch`, timers, ...) and the federation
 * globals, but not other `__`-prefixed host globals: a bundled framework copy
 * would otherwise push into e.g. the host's `__VUE_INSTANCE_SETTERS__`.
 */
function createIsolatedContext(vm: VmApi): object {
  const context = vm.createContext({});
  const builtins = new Set(
    vm.runInContext('Reflect.ownKeys(globalThis)', context) as PropertyKey[]
  );
  for (const key of Reflect.ownKeys(globalThis)) {
    if (builtins.has(key) || key === 'global') continue;
    if (typeof key === 'string' && key.startsWith('__') && !SHARED_GLOBALS.has(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)!;
    // Node's lazy globals (e.g. `crypto`) read `undefined` with the context as receiver.
    if (descriptor.get) descriptor.get = descriptor.get.bind(globalThis);
    if (descriptor.set) descriptor.set = descriptor.set.bind(globalThis);
    Object.defineProperty(context, key, descriptor);
  }
  vm.runInContext('globalThis.global = globalThis', context);
  return context;
}

const SHARED_GLOBALS = new Set([
  '__FEDERATION__',
  '__mf_module_cache__',
  '__mf_module_cache_react_server__',
]);

/**
 * Load and evaluate a remote SSR entry as a `vm.SourceTextModule` graph and
 * return its namespace (the federation container with `init`/`get`).
 * Returns null when the vm module APIs are unavailable.
 */
export async function loadViaVmStrategy(
  entryUrl: string,
  options: VmStrategyOptions
): Promise<unknown | null> {
  const vm = await getVmApi();
  if (!vm) return null;

  const rootEntryUrl = options.rootEntryUrl ?? entryUrl;
  const graphOptions = { ...options, rootEntryUrl };
  const cacheKey = `${getVmCacheContextKey(options)}::${options.versionKey}::${entryUrl}`;
  addVmCacheOwner(namespaceCacheOwners, cacheKey, rootEntryUrl);
  if (!namespaceCache.has(cacheKey)) {
    namespaceCache.set(
      cacheKey,
      (async () => {
        const graph = { ...graphOptions, context: createIsolatedContext(vm) };
        const entryModule = await getHttpModule(vm, entryUrl, graph);
        await linkModuleGraph(vm, entryModule, graph);
        if (entryModule.status === 'linked') await entryModule.evaluate();
        return entryModule.namespace;
      })().catch((error) => {
        namespaceCache.delete(cacheKey);
        namespaceCacheOwners.delete(cacheKey);
        throw error;
      })
    );
  }
  return namespaceCache.get(cacheKey)!;
}
