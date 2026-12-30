/**
 * Renders the current code of a remote on the server in dev.
 *
 * The browser loads a remote again with every page. The server keeps the modules that it has
 * evaluated, and nothing tells it about edits in a remote, which runs in another dev server.
 * Before a page is rendered, this asks the runtime for the remote modules in use and replaces those
 * that have changed. A remote that is stopped or does not compile keeps its last version.
 */
import {
  hasRemotes,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import type { DevServer, VitePlugin } from '../utils/viteTypes';
import { getServerRemoteWrappers } from '../virtualModules/virtualRemotes';
import {
  getModuleCacheGlobalKey,
  getRuntimeInitGlobalKey,
  getRuntimeInitStatusImportId,
  getRuntimeRemote,
  getRuntimeRemoteCachePrefix,
} from '../virtualModules/virtualRuntimeInitStatus';

type RemoteModule = Record<string, unknown>;
type RuntimeInit = {
  ssrInitStarted?: boolean;
  initPromise: Promise<{ loadRemote(id: string): Promise<RemoteModule | undefined> }>;
};

function hasSameExports(a: RemoteModule, b: RemoteModule) {
  const names = Object.keys(a);
  return (
    names.length === Object.keys(b).length && names.every((name) => Object.is(a[name], b[name]))
  );
}

function getRemoteCaches(): Record<string, RemoteModule>[] {
  return [getModuleCacheGlobalKey(), getModuleCacheGlobalKey(['react-server'])].map(
    (key) => Reflect.get(globalThis, key)?.remote ?? {}
  );
}

async function refreshRemotes(server: DevServer, options: NormalizedModuleFederationOptions) {
  const initKey = getRuntimeInitGlobalKey(getRuntimeInitStatusImportId(options));
  const init: RuntimeInit | undefined = Reflect.get(globalThis, initKey);
  if (!init?.ssrInitStarted) return;
  const runtime = await init.initPromise;

  await Promise.all(
    getServerRemoteWrappers(options).map(async ({ id, remote }) => {
      const cacheKey = getRuntimeRemoteCachePrefix(options) + remote;
      const caches = getRemoteCaches().filter((cache) => cache[cacheKey]);
      if (!caches.length) return;

      const current = await runtime
        .loadRemote(getRuntimeRemote(remote, options).id)
        .catch(() => {});
      if (!current || caches.every((cache) => hasSameExports(cache[cacheKey], current))) return;

      for (const cache of caches) cache[cacheKey] = current;
      for (const { moduleGraph } of Object.values(server.environments ?? {})) {
        const wrapper = moduleGraph.getModuleById(id);
        if (wrapper) moduleGraph.invalidateModule(wrapper);
      }
    })
  );
}

export default function pluginSsrRemoteRefresh(
  options: NormalizedModuleFederationOptions
): VitePlugin {
  let refresh: Promise<void> | undefined;

  return {
    name: 'module-federation-ssr-remote-refresh',
    apply: 'serve',
    configureServer(server) {
      if (!hasRemotes(options)) return;

      server.middlewares.use((req, _res, next) => {
        if (!req.headers.accept?.includes('text/html')) return next();
        refresh ??= refreshRemotes(server, options).finally(() => {
          refresh = undefined;
        });
        refresh.then(() => next(), next);
      });
    },
  };
}
