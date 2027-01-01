/**
 * Shows edits in a remote in the host during dev (`dev.remoteHmr`).
 *
 * An adapter connects the hot updates of a framework across both dev servers. Without one, the
 * remote tells the host to reload the page.
 */
import type { HtmlTagDescriptor, Plugin } from 'vite';
import {
  hasRemotes,
  isRemoteContainer,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { reactAdapter } from './hmr/react';
import { vueAdapter } from './hmr/vue';
import {
  setupHostRelay,
  setupRemoteBroadcast,
  setupRemoteMetadataEndpoint,
} from './hmr/fullReload';
import type { DevServer, VitePlugin } from '../utils/viteTypes';
import { getVirtualExposesId } from '../virtualModules/virtualExposes';

/**
 * Clears the federation runtime's `moduleCache` on every Vite `vite:beforeUpdate`
 * event. Without this, after a remote SFC change Vite would patch the in-memory
 * component, but `loadRemote()` would still return the cached stale module on
 * the next call (e.g. after route navigation), making the patched version
 * effectively unreachable.
 */
const FEDERATION_MODULE_CACHE_CLEAR_SCRIPT = `
if (import.meta.hot) {
  import.meta.hot.on('vite:beforeUpdate', function () {
    try {
      var f = globalThis.__FEDERATION__ || globalThis.__VMOK__;
      if (!f || !f.__INSTANCES__) return;
      for (var i = 0; i < f.__INSTANCES__.length; i++) {
        if (f.__INSTANCES__[i] && f.__INSTANCES__[i].moduleCache)
          f.__INSTANCES__[i].moduleCache.clear();
      }
    } catch (e) {}
  });
}`;

type HmrStrategy = 'full-reload' | 'native';

type VitePluginLike = Pick<Plugin, 'name'>;

export interface AdapterContext {
  server: DevServer;
  options: NormalizedModuleFederationOptions;
}

/**
 * Framework-specific cross-federation HMR adapter.
 *
 * Each adapter declares which Vite plugin names indicate its framework is
 * present, then groups its hooks under `remote` / `host` namespaces — the
 * plugin only runs the namespace that matches the current process's role.
 * An adapter can ship hooks for one side, the other, or both.
 *
 * Hooks inside each namespace mirror Vite's plugin API but are scoped to
 * that role:
 *   - `remote.configureServer` — middleware on the remote dev server
 *     (e.g. the `/@react-refresh` proxy).
 *   - `remote.transform` — rewrite code served by the remote dev server
 *     (e.g. prefix Vue's `__hmrId` so host/remote SFCs don't collide).
 *   - `host.configureServer` — middleware on the host dev server (rare;
 *     intended for diagnostics or host-side endpoints).
 *   - `host.transformIndexHtml` — HTML tags injected into the host page
 *     (e.g. the `__VUE_HMR_RUNTIME__` guard script).
 *
 * Adapters are stateless; all per-server state belongs in the closures
 * they create inside the hooks. New frameworks plug in by implementing
 * this interface and adding the instance to `HMR_ADAPTERS` below.
 */
export interface HmrAdapter {
  readonly name: string;
  readonly pluginNames: readonly string[];
  remote?: {
    /** Code that must run before any exposed module, also when `remoteHmr` is off. */
    exposesPreamble?(isHmrEnabled: boolean): string;
    configureServer?(ctx: AdapterContext): void;
    /**
     * Use this to rewrite framework-emitted identifiers (e.g. Vue's
     * `__hmrId`) so that host and remote don't collide on the shared HMR
     * runtime. Return `undefined` to leave the code unchanged.
     */
    transform?(code: string, id: string, ctx: Omit<AdapterContext, 'server'>): string | undefined;
    /** Virtual modules the remote's own graph imports (e.g. under bundledDev). */
    resolveId?(id: string): string | undefined;
    load?(id: string, ctx: { root: string; isBundled: boolean }): string | undefined;
  };
  host?: {
    configureServer?(ctx: AdapterContext): void;
    transformIndexHtml?(ctx: AdapterContext): HtmlTagDescriptor[];
  };
}

export const HMR_ADAPTERS = [reactAdapter, vueAdapter] as const satisfies readonly HmrAdapter[];

export function resolveAdapters(plugins: readonly VitePluginLike[]): HmrAdapter[] {
  const pluginNames = new Set(plugins.map((p) => p.name));
  return HMR_ADAPTERS.filter((adapter) =>
    adapter.pluginNames.some((name) => pluginNames.has(name))
  );
}

export function hasCrossFederationHmr(plugins: readonly VitePluginLike[]): boolean {
  return resolveAdapters(plugins).length > 0;
}

function isRemoteHmrEnabled(dev: NormalizedModuleFederationOptions['dev']) {
  return typeof dev === 'object' && dev !== null && !!dev.remoteHmr;
}

/**
 * `'native'` — a matched framework adapter owns HMR through Vite's native
 * channel (e.g. React Fast Refresh via the `/@react-refresh` proxy, Vue's
 * patched `__VUE_HMR_RUNTIME__`). The broadcast/relay path only keeps the
 * server of an SSR host up to date.
 *
 * `'full-reload'` — no adapter matched, or the user explicitly opted in with
 * `remoteHmr: 'full-reload'` to bypass adapters: the plugin's broadcast/relay
 * machinery triggers a page reload on every remote file change.
 */
function resolveHmrStrategy(
  dev: NormalizedModuleFederationOptions['dev'],
  plugins: readonly VitePluginLike[]
): HmrStrategy {
  if (typeof dev === 'object' && dev !== null && dev.remoteHmr === 'full-reload') {
    return 'full-reload';
  }
  return hasCrossFederationHmr(plugins) ? 'native' : 'full-reload';
}

/** Whether remote file changes reload the page instead of going through a framework's HMR. */
export function usesFullReload(
  { dev }: NormalizedModuleFederationOptions,
  plugins: readonly VitePluginLike[]
): boolean {
  return isRemoteHmrEnabled(dev) && resolveHmrStrategy(dev, plugins) === 'full-reload';
}

export function shouldIgnoreFile(file: string, options: NormalizedModuleFederationOptions) {
  return (
    file.includes('/node_modules/') ||
    file.includes('\\node_modules\\') ||
    file.includes(`/${options.virtualModuleDir}/`) ||
    file.includes(`\\${options.virtualModuleDir}\\`) ||
    file.includes('/.vite/') ||
    file.includes('\\.vite\\') ||
    file.includes('/.mf/') ||
    file.includes('\\.mf\\') ||
    file.includes('/mf-manifest.json') ||
    file.includes('\\mf-manifest.json') ||
    file.includes('/mf-stats.json') ||
    file.includes('\\mf-stats.json')
  );
}

function collectHostTags(
  server: DevServer,
  options: NormalizedModuleFederationOptions,
  adapters: readonly HmrAdapter[]
) {
  const ctx = { server, options } satisfies AdapterContext;

  const tags: HtmlTagDescriptor[] = [];
  for (const adapter of adapters) {
    const adapterTags = adapter.host?.transformIndexHtml?.(ctx);
    if (adapterTags) tags.push(...adapterTags);
  }

  // Generic federation cache-clear runs after framework-specific guards so the
  // guards (e.g. Vue's __VUE_HMR_RUNTIME__ trap) are in place before any module
  // evaluates.
  tags.push({
    tag: 'script',
    attrs: { type: 'module' },
    children: FEDERATION_MODULE_CACHE_CLEAR_SCRIPT,
    injectTo: 'head',
  });

  return tags;
}

export default function pluginDevRemoteHmr(options: NormalizedModuleFederationOptions): VitePlugin {
  const isHost = hasRemotes(options);
  const isRemote = isRemoteContainer(options);

  // Resolved once in `configResolved` from `config.plugins`. Vite calls
  // `configResolved` before any other hook below, so these are populated by
  // the time `configureServer` / `transform` / `transformIndexHtml` run.
  let adapters: readonly HmrAdapter[] = [];
  let strategy: HmrStrategy = 'full-reload';
  let root: string | undefined;
  let devServer: DevServer | undefined;

  return {
    name: 'module-federation-dev-remote-hmr',
    apply: 'serve',
    configResolved(config) {
      root = config.root;
      adapters = resolveAdapters(config.plugins);
      strategy = resolveHmrStrategy(options.dev, config.plugins);
    },
    configureServer(server) {
      devServer = server;
      if (!isRemoteHmrEnabled(options.dev)) return;
      const fullReload = strategy === 'full-reload';
      if (isRemote) {
        for (const adapter of adapters) {
          adapter.remote?.configureServer?.({ server, options });
        }
        setupRemoteMetadataEndpoint(server, options);

        setupRemoteBroadcast(server, options, fullReload);
      }

      if (isHost) {
        for (const adapter of adapters) {
          adapter.host?.configureServer?.({ server, options });
        }

        if (fullReload || server.config.appType === 'custom') {
          setupHostRelay(server, options, fullReload);
        }
      }
    },
    resolveId: {
      cache: true,
      handler(id) {
        if (!isRemote || !isRemoteHmrEnabled(options.dev)) return;
        for (const adapter of adapters) {
          const resolved = adapter.remote?.resolveId?.(id);
          if (resolved) return resolved;
        }
      },
    },
    load: {
      // Before the framework plugin's own runtime module (plugin-react).
      order: 'pre',
      cache: true,
      handler(id) {
        if (!isRemote || !isRemoteHmrEnabled(options.dev) || !root) return;
        const isBundled = this.environment?.config?.isBundled === true;
        for (const adapter of adapters) {
          const code = adapter.remote?.load?.(id, { root, isBundled });
          if (code !== undefined) return code;
        }
      },
    },
    transform: {
      order: 'post',
      cache: true,
      handler(code, id) {
        if (!isRemote) return;
        const isHmrEnabled = isRemoteHmrEnabled(options.dev);
        if (id === getVirtualExposesId(options)) {
          const preamble = adapters
            .map((adapter) => adapter.remote?.exposesPreamble?.(isHmrEnabled) ?? '')
            .join('');
          return preamble ? { code: preamble + code, map: null } : undefined;
        }
        if (!isHmrEnabled) return;
        if (!adapters.length) return;
        let result = code;
        const adapterCtx = { options };
        for (const adapter of adapters) {
          const next = adapter.remote?.transform?.(result, id, adapterCtx);
          if (typeof next === 'string') result = next;
        }
        return result === code ? undefined : { code: result, map: null };
      },
    },
    transformIndexHtml: {
      order: 'pre',
      handler(_html, ctx) {
        if (!isRemoteHmrEnabled(options.dev)) return;
        // Under bundledDev the html is bundled, so the hook has no ctx.server.
        const server = ctx.server ?? devServer;
        if (!isHost || !server) return;
        return collectHostTags(server, options, adapters);
      },
    },
  };
}
