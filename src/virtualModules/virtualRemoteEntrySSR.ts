import {
  hasRemotes,
  NormalizedModuleFederationOptions,
  ShareItem,
} from '../utils/normalizeModuleFederationOptions';
import { resolveHashPlaceholderFileName } from '../utils/buildPaths';
import { getSharedCacheDescriptor } from '../utils/packageUtils';
import { getSharedRequest, getSharedRuntimeKey } from '../utils/sharedKeyMatcher';
import { getVirtualExposesSSRId } from './virtualExposesSSR';
import { expandSharedPrefixKey, getUsedShares } from './virtualRemoteEntry';
import { getVirtualModuleScopeKey } from './virtualModuleScope';
import { MODULE_CACHE_SHARE_SCOPE_KEY } from './virtualRuntimeInitStatus';

const REMOTE_ENTRY_SSR_ID = 'virtual:mf-REMOTE_ENTRY_SSR_ID';

export function getRemoteEntrySSRId(
  options: Pick<NormalizedModuleFederationOptions, 'internalName' | 'filename'>
) {
  return `${REMOTE_ENTRY_SSR_ID}:${getVirtualModuleScopeKey(options)}`;
}

const SSR_HOST_INIT_ID = 'virtual:mf-ssr-host-init';

/**
 * The SSR entry's import of the host bootstrap. Keyed by config scope, not by federation()
 * instance: under the Vite builder the entry plugin is shared by every environment, so the
 * instance building each environment resolves it to its own bootstrap.
 */
export function getSsrHostInitId(
  options: Pick<NormalizedModuleFederationOptions, 'internalName' | 'filename'>
) {
  return `${SSR_HOST_INIT_ID}:${getVirtualModuleScopeKey(options)}`;
}

// Trailing extension of a file name, e.g. `.js` in `remoteEntry.ssr.js`.
const FILE_EXTENSION_RE = /\.[^.]+$/;

// SSR companions keep a stable name instead of mirroring the browser content
// hash, so `[hash]` placeholders are stripped rather than substituted. The
// shared helper is used so the SSR name is derived exactly like the browser
// one — see resolveHashPlaceholderFileName.
function getSsrFileNameParts(browserFilename: string): { base: string; ext: string | undefined } {
  const filename = resolveHashPlaceholderFileName(browserFilename);
  const ext = FILE_EXTENSION_RE.exec(filename)?.[0];
  const base = ext ? filename.slice(0, filename.length - ext.length) : filename;
  return { base, ext };
}

export function getSsrRemoteEntryFileName(
  options: Pick<NormalizedModuleFederationOptions, 'filename' | 'ssrFilename'>,
  browserFilename: string = options.filename
): string {
  if (options.ssrFilename) return options.ssrFilename;
  const { base, ext } = getSsrFileNameParts(browserFilename);
  return `${base}.ssr${ext ?? '.js'}`;
}

export function getSsrExposesFileName(browserFilename: string): string {
  const { base } = getSsrFileNameParts(browserFilename);
  return `${base}.exposes.js`;
}

/**
 * Shares that init() takes from the host: singletons, and `import: false` shares, which have no copy
 * of their own. Expands `pkg/` via usedShares; never serializes the prefix.
 */
function getSsrHostShares(options: NormalizedModuleFederationOptions): Record<string, ShareItem> {
  const used = getUsedShares(options);
  const result: Record<string, ShareItem> = {};

  for (const [pkg, share] of Object.entries(options.shared)) {
    if (!share.shareConfig.singleton && share.shareConfig.import !== false) continue;
    const request = getSharedRequest(pkg, share);
    if (request.endsWith('/')) {
      for (const concrete of expandSharedPrefixKey(request, used)) {
        result[getSharedRuntimeKey(concrete, share)] = { ...share, name: concrete };
      }
      continue;
    }
    result[getSharedRuntimeKey(pkg, share)] = share;
  }

  return result;
}

/**
 * Generates the SSR remote entry module.
 *
 * This is intentionally minimal — no HMR shim, no loadShare virtual modules,
 * no browser globals. Shared packages (react, react-dom, etc.) are imported
 * as externals by the SSR build, so Node's require cache provides the singleton.
 *
 * The container API (init / get) mirrors the browser entry so the MF runtime
 * can call it the same way on the server.
 */
export function generateRemoteEntrySSR(options: NormalizedModuleFederationOptions): string {
  const virtualExposesSSRId = getVirtualExposesSSRId(options);
  const hostShares = getSsrHostShares(options);
  const hostShareCacheKeys = Object.fromEntries(
    Object.entries(hostShares).map(([pkg, share]) => {
      const { canonical, aliases = [] } = getSharedCacheDescriptor(pkg, share);
      return [pkg, [canonical, ...aliases]];
    })
  );

  return `
  ${
    hasRemotes(options)
      ? `import { hostInitPromise } from ${JSON.stringify(getSsrHostInitId(options))};`
      : 'import { createInstance } from "@module-federation/runtime";'
  }

  const hostShares = ${JSON.stringify(hostShares)};
  const hostShareCacheKeys = ${JSON.stringify(hostShareCacheKeys)};
  const moduleCacheKey = Symbol.for(${JSON.stringify(MODULE_CACHE_SHARE_SCOPE_KEY)});
  let exposesMapPromise;
  // One identity per container, so a re-entrant init with the same initScope finds it.
  const initToken = { from: ${JSON.stringify(options.name)} };

  function createShareInitError(errors) {
    const details = errors.map(({ scopeName, pkg, error }) => {
      const target = pkg
        ? \`scope "\${scopeName}" package "\${pkg}"\`
        : \`scope "\${scopeName}"\`;
      return \`\${target}: \${error instanceof Error ? error.message : String(error)}\`;
    });
    const message = \`[Module Federation SSR] Shared initialization failed: \${details.join('; ')}\`;
    return new AggregateError(errors.map(({ error }) => error), message);
  }

  ${
    hasRemotes(options)
      ? ''
      : `// Not runtime init(): it would make this instance the one the host's loadRemote() uses
  // when both import the same runtime copy. Reuse by name so a re-evaluated entry does not
  // register another instance.
  function getRemoteRuntime() {
    const options = { name: ${JSON.stringify(options.name)}, remotes: [], shared: {} };
    const existing = globalThis.__FEDERATION__?.__INSTANCES__?.find(
      (instance) => instance.options.name === options.name && !instance.options.version
    );
    if (!existing) return createInstance(options);
    existing.initOptions(options);
    return existing;
  }`
  }

  async function getExposesMap() {
    exposesMapPromise ??= import(${JSON.stringify(virtualExposesSSRId)}).then((mod) => mod.default ?? mod);
    return exposesMapPromise;
  }

  /**
   * Called by the MF runtime on the host to register this remote's share scope.
   * On the server the host has already initialised the runtime, so we just need
   * to set up a minimal runtime instance for the remote container.
   */
  async function init(shared = {}, initScope = []) {
    const initRes = ${hasRemotes(options) ? 'await hostInitPromise' : 'getRemoteRuntime()'};
    if (initScope.indexOf(initToken) >= 0) return;
    initScope.push(initToken);
    const shareScopeNames = Array.isArray(${JSON.stringify(options.shareScope)})
      ? ${JSON.stringify(options.shareScope)}
      : [${JSON.stringify(options.shareScope)}];
    const shareInitErrors = [];
    const cacheEntries = [];
    for (const scopeName of shareScopeNames) {
      let scopeShare;
      try {
        scopeShare = Array.isArray(${JSON.stringify(options.shareScope)})
          ? shared?.[scopeName] || {}
          : shared || {};
        initRes.initShareScopeMap(scopeName, scopeShare);
        await Promise.all(
          await initRes.initializeSharing(scopeName, {
            strategy: ${JSON.stringify(options.shareStrategy)},
            from: 'build',
            initScope,
          })
        );
      } catch (e) {
        shareInitErrors.push({ scopeName, pkg: undefined, error: e });
        continue;
      }

      for (const [pkg, shareInfo] of Object.entries(hostShares)) {
        try {
          if (shareInfo.scope !== scopeName) continue;
          if (!scopeShare[pkg]) continue;
          const factory = await initRes.loadShare(pkg, {
            customShareInfo: { ...shareInfo, scope: [scopeName] },
          });
          if (typeof factory !== 'function') {
            throw new Error('No compatible host provider was selected');
          }
          const module = await factory();
          cacheEntries.push({ pkg, module });
        } catch (e) {
          if (shareInfo.shareConfig.singleton) {
            shareInitErrors.push({ scopeName, pkg, error: e });
          } else {
            console.warn(\`[Module Federation] Shared module "\${pkg}" has "import: false", but no provider was available. Add it to the host's shared config.\`, e);
          }
        }
      }
    }
    if (shareInitErrors.length > 0) {
      throw createShareInitError(shareInitErrors);
    }
    if (cacheEntries.length > 0) {
      const moduleCache = shared?.[moduleCacheKey] ||
        (globalThis.__mf_module_cache__ ||= { share: {}, remote: {} });
      const cache = (moduleCache.share ||= {});
      for (const { pkg, module } of cacheEntries) {
        for (const key of hostShareCacheKeys[pkg]) cache[key] ??= module;
      }
    }
    return initRes;
  }

  async function getExposes(moduleName) {
    const exposesMap = await getExposesMap();
    if (!(moduleName in exposesMap))
      throw new Error(\`[Module Federation] Module \${moduleName} does not exist in container.\`);
    return exposesMap[moduleName]().then((res) => () => res);
  }

  export { init, getExposes as get };
  `;
}
