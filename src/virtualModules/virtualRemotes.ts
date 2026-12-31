import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import type { RemoteConsumer } from '../utils/remoteConsumerTarget';
import { toSafeJsLiteral } from '../utils/serializeRuntimeOptions';
import { SERVER_ENV_GUARD } from '../utils/ssrCapabilities';
import { dropLoadedRemote } from '../utils/ssrEntryLoader';
import VirtualModule, { MF_OWNER_INFIX } from '../utils/VirtualModule';
import type { TargetEnvironment } from './targetEnvironment';
import { getHostAutoInitPath } from './virtualRemoteEntry';
import { getLocalOwnerId } from './virtualModuleScope';
import {
  getModuleCacheGlobalKey,
  getRuntimeInitBootstrapCode,
  getRuntimeRemote,
  getRuntimeRemoteCachePrefix,
  getRuntimeInitStatusImportId,
  getRuntimeModuleCacheBootstrapCode,
  getSsrRuntimeRemotes,
  MODULE_CACHE_SHARE_SCOPE_KEY,
} from './virtualRuntimeInitStatus';
import type { DevServer } from '../utils/viteTypes';
import type { ShareStrategy } from '@module-federation/runtime/types';

const cacheRemoteMap = new WeakMap<NormalizedModuleFederationOptions, Map<string, VirtualModule>>();
const remoteModuleMetadata = new WeakMap<
  VirtualModule,
  {
    remote: string;
    enableSsrInit: boolean;
    consumer: RemoteConsumer;
    options: NormalizedModuleFederationOptions;
  }
>();
export const LOAD_REMOTE_TAG = '__loadRemote__';

export function getRemoteVirtualModule(
  remote: string,
  options: NormalizedModuleFederationOptions,
  environment: TargetEnvironment,
  enableSsrInit = false,
  consumer: RemoteConsumer = 'unified'
) {
  let instanceCache = cacheRemoteMap.get(options);
  if (!instanceCache) {
    instanceCache = new Map();
    cacheRemoteMap.set(options, instanceCache);
  }
  const cacheKey = `${remote}__${environment.isBundled}__${options.shareStrategy}__${consumer}__${enableSsrInit ? 'ssr-init' : 'no-ssr-init'}`;
  if (!instanceCache.has(cacheKey)) {
    // Environment API graphs must not share a virtual id. VirtualModule's
    // registry is process-global, so an SSR wrapper registered after a client
    // wrapper would otherwise replace it and make the browser receive server
    // code (notably without the client host-init import). Keep the historical
    // id for legacy/unified graphs.
    const consumerName = consumer === 'unified' ? remote : `${remote}__mf_consumer__${consumer}`;
    const virtualName = `${consumerName}${MF_OWNER_INFIX}${getLocalOwnerId(options)}`;
    const virtual = new VirtualModule(virtualName, LOAD_REMOTE_TAG, '.js', options.internalName);
    virtual.writeSync(generateRemotes(remote, options, environment, enableSsrInit, consumer));
    remoteModuleMetadata.set(virtual, { remote, enableSsrInit, consumer, options });
    instanceCache.set(cacheKey, virtual);
  }
  return instanceCache.get(cacheKey)!;
}

export function invalidateServerRemote(
  server: Pick<DevServer, 'environments'>,
  remoteAlias: string,
  options: NormalizedModuleFederationOptions
) {
  const moduleCaches = [getModuleCacheGlobalKey(), getModuleCacheGlobalKey(['react-server'])].map(
    (key) => Reflect.get(globalThis, key)?.remote ?? {}
  );
  const moduleGraphs = Object.values(server.environments ?? {}).map((env) => env.moduleGraph);

  dropLoadedRemote(options.remotes[remoteAlias].entry);
  for (const virtual of cacheRemoteMap.get(options)?.values() ?? []) {
    const { consumer, remote } = remoteModuleMetadata.get(virtual)!;
    const { registration } = getRuntimeRemote(remote, options);
    if (consumer !== 'server' || registration?.alias !== remoteAlias) continue;

    const cacheKey = getRuntimeRemoteCachePrefix(options) + remote;
    for (const cache of moduleCaches) {
      delete cache[cacheKey];
      delete cache['__mf_pending__' + cacheKey];
    }
    for (const moduleGraph of moduleGraphs) {
      const wrapper = moduleGraph.getModuleById(virtual.getResolvedId());
      if (wrapper) moduleGraph.invalidateModule(wrapper);
    }
  }
}

export function getRemoteRequest(id: string): string | undefined {
  const virtual = VirtualModule.findById(id);

  return virtual && remoteModuleMetadata.get(virtual)?.remote;
}

export function refreshRemoteModuleForEnvironment(
  id: string,
  options: NormalizedModuleFederationOptions,
  environment: TargetEnvironment
) {
  const virtual = VirtualModule.findById(id);
  const metadata = virtual && remoteModuleMetadata.get(virtual);
  if (!virtual || !metadata || metadata.options !== options) return false;
  virtual.write(
    generateRemotes(
      metadata.remote,
      options,
      environment,
      metadata.enableSsrInit,
      metadata.consumer
    )
  );
  return true;
}
// Per federation instance: { remote1: Set{remote1/App, remote1, remote1/Button} }
const usedRemotesByOptions = new WeakMap<
  NormalizedModuleFederationOptions,
  Record<string, Set<string>>
>();
const dynamicRemotesByOptions = new WeakMap<NormalizedModuleFederationOptions, Set<string>>();
const staticRemotesByOptions = new WeakMap<NormalizedModuleFederationOptions, Set<string>>();
const preloadRemotesByOptions = new WeakMap<NormalizedModuleFederationOptions, Set<string>>();
const EMPTY_STATIC_REMOTES: ReadonlySet<string> = new Set();

function recordUsedRemote(
  map: Record<string, Set<string>>,
  remoteKey: string,
  remoteModule: string
) {
  ensureUsedRemoteKey(map, remoteKey).add(remoteModule);
}

function ensureUsedRemoteKey(map: Record<string, Set<string>>, remoteKey: string) {
  if (!map[remoteKey]) map[remoteKey] = new Set();
  return map[remoteKey];
}

export function ensureUsedRemote(remoteKey: string, options: NormalizedModuleFederationOptions) {
  ensureUsedRemoteKey(getUsedRemotesMap(options), remoteKey);
}

export function addUsedRemote(
  remoteKey: string,
  remoteModule: string,
  options: NormalizedModuleFederationOptions
) {
  recordUsedRemote(getUsedRemotesMap(options), remoteKey, remoteModule);
}
export function getUsedRemotesMap(options: NormalizedModuleFederationOptions) {
  let usedRemotes = usedRemotesByOptions.get(options);
  if (!usedRemotes) {
    usedRemotes = Object.create(null) as Record<string, Set<string>>;
    usedRemotesByOptions.set(options, usedRemotes);
  }
  return usedRemotes;
}

export function markDynamicRemote(remote: string, options: NormalizedModuleFederationOptions) {
  let remotes = dynamicRemotesByOptions.get(options);
  if (!remotes) {
    remotes = new Set();
    dynamicRemotesByOptions.set(options, remotes);
  }
  remotes.add(remote);
}

export function markStaticRemote(remote: string, options: NormalizedModuleFederationOptions) {
  let remotes = staticRemotesByOptions.get(options);
  if (!remotes) {
    remotes = new Set();
    staticRemotesByOptions.set(options, remotes);
  }
  remotes.add(remote);
}

export function markPreloadRemote(remote: string, options: NormalizedModuleFederationOptions) {
  let remotes = preloadRemotesByOptions.get(options);
  if (!remotes) {
    remotes = new Set();
    preloadRemotesByOptions.set(options, remotes);
  }
  remotes.add(remote);
}

export function getPreloadRemotes(options: NormalizedModuleFederationOptions): ReadonlySet<string> {
  return preloadRemotesByOptions.get(options) ?? EMPTY_STATIC_REMOTES;
}

export function isDynamicOnlyRemote(remote: string, options: NormalizedModuleFederationOptions) {
  return (
    (dynamicRemotesByOptions.get(options)?.has(remote) ?? false) &&
    !(staticRemotesByOptions.get(options)?.has(remote) ?? false)
  );
}

/**
 * How a generated remote wrapper loads at module evaluation time.
 *
 * - `eager`: version-first — start `loadRemote` immediately, resolve via promise chain
 * - `loaded-first-ssr`: SSR/client split — real module (proxies are invalid on the server)
 * - `loaded-first-client`: browser split — defer until an export is read
 * - `loaded-first-unified`: single graph — a Node guard picks SSR vs browser behavior
 */
type RemoteInitMode = 'eager' | 'loaded-first-ssr' | 'loaded-first-client' | 'loaded-first-unified';

export function resolveRemoteInitMode(
  shareStrategy: ShareStrategy,
  consumer: RemoteConsumer
): RemoteInitMode {
  if (shareStrategy !== 'loaded-first') return 'eager';
  if (consumer === 'server') return 'loaded-first-ssr';
  if (consumer === 'client') return 'loaded-first-client';
  return 'loaded-first-unified';
}

function shouldDeferRemoteLoad(initMode: RemoteInitMode) {
  return initMode === 'loaded-first-client' || initMode === 'loaded-first-unified';
}

/** Dev client wrappers can preload remotes while exposing stable proxies. */
function shouldEagerLoadClientRemoteInDev(isBundled: boolean, enableSsrInit: boolean) {
  return enableSsrInit && !isBundled;
}

function getEagerDeferredClientInit() {
  return `__mfRemotePending = __mfStartRemoteLoad().then(__mfAssignRemoteModule);
      exportModule = __mfCreateDeferredRemoteProxy();`;
}

/** Codegen shared by every remote virtual module (no top-level await). */
function getRemoteModuleRuntimeHelpers() {
  return `
    function __mfUnwrapRemoteDefault(mod) {
      let value = mod;
      // A federated expose can pass through more than one ESM/CJS namespace
      // wrapper (notably with React/Preact lazy imports). Keep unwrapping
      // explicit default namespaces until the actual component is reached.
      const seen = new Set();
      while (value != null && typeof value === "object" && !seen.has(value)) {
        seen.add(value);
        if (value.__esModule && value.default != null) {
          value = value.default;
          continue;
        }
        if (!value.__esModule && value.default != null) {
          value = value.default;
          continue;
        }
        break;
      }
      return value;
    }
    let __mfDefaultExport;
    function __mfSyncDefaultExport() {
      __mfDefaultExport = exportModule?.__mf_is_remote_proxy
        ? exportModule
        : __mfUnwrapRemoteDefault(exportModule);
    }
    function __mfAssignRemoteModule(mod) {
      if (mod !== undefined) exportModule = mod;
      __mfSyncDefaultExport();
      return exportModule;
    }`;
}

function getDeferredProxyHelper(remoteCacheKey: string) {
  return `
    function __mfCreateDeferredRemoteProxy() {
      let pendingPromise;
      const ensurePending = () => {
        if (!pendingPromise) {
          pendingPromise = __mfStartRemoteLoad();
          // Property reads can start a load without an awaiter to handle failure.
          pendingPromise.then(undefined, () => { pendingPromise = undefined; });
        }
        return pendingPromise;
      };
      const getModule = () => __mfModuleCache.remote[${JSON.stringify(remoteCacheKey)}];
      const proxyTarget = function (...args) {
        ensurePending();
        const mod = getModule();
        const fn = mod && (mod.default ?? mod);
        if (fn !== undefined && fn !== null) {
          return fn.apply(this, args);
        }
        return null;
      };
      return new Proxy(proxyTarget, {
        get(_target, prop) {
          if (prop === "__mf_is_remote_proxy") return true;
          if (prop === "__esModule") return true;
          if (prop === "then") return undefined;
          if (prop === Symbol.toPrimitive || prop === "toString")
            return () => "[MF remote: pending]";
          const mod = getModule();
          if (mod) {
            return prop in mod ? mod[prop] : mod.default?.[prop];
          }
          ensurePending();
          if (prop === "default") return proxyTarget;
          throw ensurePending();
        },
        has(_target, prop) {
          const mod = getModule();
          if (mod) return prop in mod;
          return (
            prop === "default" ||
            prop === "__esModule" ||
            prop === "__mf_is_remote_proxy"
          );
        },
        ownKeys() {
          const mod = getModule();
          const keys = new Set(mod ? Reflect.ownKeys(mod) : []);
          for (const k of Reflect.ownKeys(proxyTarget)) {
            const d = Object.getOwnPropertyDescriptor(proxyTarget, k);
            if (d && !d.configurable) keys.add(k);
          }
          return Array.from(keys);
        },
        getOwnPropertyDescriptor(_target, prop) {
          const targetDesc = Object.getOwnPropertyDescriptor(proxyTarget, prop);
          if (targetDesc && !targetDesc.configurable) return targetDesc;
          const mod = getModule();
          if (!mod) return undefined;
          return Object.getOwnPropertyDescriptor(mod, prop) || {
            configurable: true,
            enumerable: true,
            value: mod[prop],
          };
        },
        apply(target, thisArg, args) {
          return target.apply(thisArg, args);
        }
      });
    }`;
}

function getLazyRemotePendingExport() {
  // Keep the export lazy and stable across attempts. Failed loads (including
  // an initial SSR/dev preload) must not pin the wrapper to a rejected promise;
  // awaiting that attempt still rejects, and the next await starts a new load.
  return `function __mfResetFailedRemotePending(pending) {
  pending.then(undefined, () => {
    if (__mfRemotePending === pending) __mfRemotePending = undefined;
  });
}
if (__mfRemotePending) __mfResetFailedRemotePending(__mfRemotePending);
export const __mf_remote_pending = {
  then(onFulfilled, onRejected) {
    if (!__mfRemotePending) {
      __mfRemotePending = __mfStartRemoteLoad().then(__mfAssignRemoteModule);
      __mfResetFailedRemotePending(__mfRemotePending);
    }
    return __mfRemotePending.then(onFulfilled, onRejected);
  },
};`;
}

function getEagerRemotePendingExport() {
  // A wrapper re-evaluated after its remote was cached (SSR revalidation, dev
  // invalidation) starts a fresh load here. Importers that never await the
  // export must not turn a failed load into an unhandled rejection, which
  // exits a Node server; awaiting the export still rejects. After a failure,
  // the next await starts a new load, so a server can recover once the remote
  // is back (#1424).
  return `export let __mf_remote_pending =
  __mfRemotePending ??
  __mfStartRemoteLoad().then(__mfAssignRemoteModule);
__mf_remote_pending.then(undefined, () => {
  let attempt;
  const retry = {
    then(onFulfilled, onRejected) {
      attempt ||= __mfStartRemoteLoad().then(__mfAssignRemoteModule, (error) => {
        attempt = undefined;
        throw error;
      });
      return attempt.then(onFulfilled, onRejected);
    },
  };
  if (__mfRemotePending) __mfRemotePending = retry;
  __mf_remote_pending = retry;
});`;
}

function getServerThenExport() {
  // The module runner caches what `then` settles with for every later import,
  // so a failed load resolves with live bindings that can still recover.
  return `export function then(onFulfilled, onRejected) {
  return (__mfRemotePending ?? Promise.resolve(exportModule))
    .then(__mfAssignRemoteModule)
    .then(() => {
      __mfSyncDefaultExport();
      return {
        ...exportModule,
        default: __mfDefaultExport,
        __moduleExports: exportModule,
        __mf_remote_pending: __mfRemotePending,
      };
    }, () => ({
      get default() {
        return __mfDefaultExport;
      },
      get __moduleExports() {
        return exportModule;
      },
      __mf_remote_pending: { then: (resolve, reject) => __mf_remote_pending.then(resolve, reject) },
    }))
    .then(onFulfilled, onRejected);
}`;
}

function getRemoteExportBlock(
  isBundled: boolean,
  deferRemoteLoad: boolean,
  consumer: RemoteConsumer
) {
  return `__mfSyncDefaultExport();
__mfRemotePending?.then(__mfSyncDefaultExport, () => {});
export { exportModule as __moduleExports };
${deferRemoteLoad ? getLazyRemotePendingExport() : getEagerRemotePendingExport()}
${!isBundled && consumer === 'server' ? getServerThenExport() : ''}
export { __mfDefaultExport as default };`;
}

/** `import(id)` as a call to the loader that host init, already on the page, exports. */
export function getRemoteImportCode(id: string, options: NormalizedModuleFederationOptions) {
  const { id: runtimeRemoteId, registration } = getRuntimeRemote(id, options);
  const args = [
    getRuntimeRemoteCachePrefix(options) + id,
    runtimeRemoteId,
    options.shareStrategy === 'loaded-first' ? registration : undefined,
  ];

  return `import(${toSafeJsLiteral(getHostAutoInitPath(options))}).then((mod) => mod.importRemote(${args
    .map(toSafeJsLiteral)
    .join()}))`;
}

export function generateRemotes(
  id: string,
  options: NormalizedModuleFederationOptions,
  { isBundled, exportConditions }: TargetEnvironment,
  enableSsrInit = false,
  consumer: RemoteConsumer = 'unified'
) {
  const isLoadedFirst = options.shareStrategy === 'loaded-first';
  const initMode = resolveRemoteInitMode(options.shareStrategy, consumer);
  const deferRemoteLoad = shouldDeferRemoteLoad(initMode);
  const { id: runtimeRemoteId, registration: remoteRegistration } = getRuntimeRemote(id, options);
  const registerRemoteCode =
    isLoadedFirst && remoteRegistration
      ? `runtime.registerRemotes([${JSON.stringify(remoteRegistration)}]);`
      : '';
  const hostAutoInitPath = getHostAutoInitPath(options);
  const browserHostInitCode = `import(${JSON.stringify(hostAutoInitPath)})
        .then((mod) => mod.hostInitPromise)
        .then(initResolve, initReject);`;
  const devHostInitLine = !isBundled && consumer !== 'server' ? browserHostInitCode : '';
  // Build reaches hostInitPromise through a dynamic import, like dev. A static
  // import would make hostAutoInit a module shared between the emitted hostInit
  // entry and every wrapper, which Rolldown splits into a shared chunk plus a
  // re-export facade: one extra request on the page (#1292). On the standalone
  // page the bootstrap has already evaluated hostInit before any wrapper runs,
  // so the import resolves from the module map.
  const importLine = isBundled
    ? `${getRuntimeModuleCacheBootstrapCode(exportConditions)}
    const __mfHostInitPromise = () => import(${JSON.stringify(hostAutoInitPath)})
      .then((mod) => mod.hostInitPromise);`
    : `${getRuntimeInitBootstrapCode(
        enableSsrInit,
        getRuntimeInitStatusImportId(options),
        enableSsrInit ? getSsrRuntimeRemotes(options) : undefined,
        hostAutoInitPath,
        exportConditions
      )}
    const { initPromise, initResolve, initReject, moduleCache: __mfModuleCache } = globalThis[globalKey];
    ${devHostInitLine}`;
  const remoteLoadRuntimePromise = isBundled ? '__mfHostInitPromise()' : 'initPromise';
  const remoteCacheKey = `${getRuntimeRemoteCachePrefix(options)}${id}`;
  const startRemoteLoadCode = `
      const remoteCacheKey = ${JSON.stringify(remoteCacheKey)};
      const pendingKey = "__mf_pending__" + remoteCacheKey;
      if (!__mfModuleCache.remote[pendingKey]) {
        const pending = ${remoteLoadRuntimePromise}
          .then((runtime) => {
            ${registerRemoteCode}
            const moduleCacheKey = Symbol.for(${JSON.stringify(MODULE_CACHE_SHARE_SCOPE_KEY)});
            const shareScopes = runtime.shareScopeMap || {};
            for (const scope of Object.values(shareScopes)) {
              if (scope && typeof scope === "object") scope[moduleCacheKey] = __mfModuleCache;
            }
            shareScopes[moduleCacheKey] = __mfModuleCache;
            return runtime.loadRemote(${JSON.stringify(runtimeRemoteId)});
          })
          .then((mod) => Promise.resolve(mod?.__mf_remote_dependency_pending).then(() => mod))
          .then((mod) => {
            // Not after an edit of the remote, which drops the load from before.
            if (__mfModuleCache.remote[pendingKey] === pending) {
              __mfModuleCache.remote[remoteCacheKey] = mod;
              delete __mfModuleCache.remote[pendingKey];
            }
            return mod;
          })
          .catch((error) => {
            if (__mfModuleCache.remote[pendingKey] === pending) {
              delete __mfModuleCache.remote[pendingKey];
            }
            throw error;
          });
        __mfModuleCache.remote[pendingKey] = pending;
      }
      return __mfModuleCache.remote[pendingKey];`;
  const remoteLoadCode = `
    function __mfStartRemoteLoad() {
      ${startRemoteLoadCode}
    }`;

  const realRemoteInit = `__mfRemotePending = __mfStartRemoteLoad().then(__mfAssignRemoteModule);`;
  const deferredClientInit = `exportModule = __mfCreateDeferredRemoteProxy();`;
  const eagerLoadClientRemote =
    id === remoteRegistration?.alias || shouldEagerLoadClientRemoteInDev(isBundled, enableSsrInit);
  const clientInit = eagerLoadClientRemote ? getEagerDeferredClientInit() : deferredClientInit;
  const environmentSplitInit = (clientInit: string, serverInit: string) =>
    consumer === 'client'
      ? clientInit
      : consumer === 'server'
        ? serverInit
        : `if (${SERVER_ENV_GUARD}) {
      ${serverInit}
    } else {
      ${clientInit}
    }`;
  const initExportModule = environmentSplitInit(clientInit, realRemoteInit);
  // Proxies are invalid on the server; every browser-capable consumer may create one.
  const includeProxyHelper = consumer !== 'server';

  const deferredProxyCode = getDeferredProxyHelper(remoteCacheKey);

  return `
    ${importLine}
    ${remoteLoadCode}
    ${includeProxyHelper ? deferredProxyCode : ''}
    ${getRemoteModuleRuntimeHelpers()}
    let __mfRemotePending;
    let exportModule = __mfModuleCache.remote[${JSON.stringify(remoteCacheKey)}]
    if (exportModule === undefined) {
      ${initExportModule}
    }
    ${getRemoteExportBlock(isBundled, deferRemoteLoad, consumer)}
  `;
}
