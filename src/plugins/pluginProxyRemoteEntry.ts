import * as path from 'node:path';
import { fileURLToPath } from 'url';
import type { Plugin } from 'vite';
import {
  normalizePathForImport,
  resolveExposeImport,
  resolveHashPlaceholderFileName,
} from '../utils/buildPaths';
import {
  collectCssAssets,
  collectStaticChunks,
  createEmptyAssetMap,
  processModuleAssets,
} from '../utils/cssModuleHelpers';
import { mapCodeToCodeWithSourcemap } from '../utils/mapCodeToCodeWithSourcemap';
import {
  hasRemotes,
  type NormalizedModuleFederationOptions,
} from '../utils/normalizeModuleFederationOptions';
import { isRemoteSpecifier } from '../utils/hostProvidesAllShared';
import { getReactIslandExposes } from '../utils/reactIsland';
import { collectRemoteDependencies, type RemoteDependencyCache } from '../utils/remoteDependencies';
import { isDedicatedSsrEnvironment, isServerBuildContext } from '../utils/remoteConsumerTarget';
import { formatDevServerHostForOrigin } from '../utils/devServerHost';
import { ensureTrailingSlash, filterId, resolvePublicPath } from '../utils/pathNormalization';
import {
  generateExposes,
  generateHostAutoInitCode,
  generateRemoteEntry,
  getExposesCssMapPlaceholder,
} from '../virtualModules';
import { FEDERATION_ID_RE } from '../virtualModules/shareTags';
import { isOwnedHostAutoInitId } from '../virtualModules/virtualRemoteEntry';
import type { ParseCompletion } from './pluginModuleParseEnd';

interface ProxyRemoteEntryParams {
  options: NormalizedModuleFederationOptions;
  remoteEntryId: string;
  virtualExposesId: string;
  getParsePromise?: () => Promise<ParseCompletion>;
}

function resolveAbsoluteDevRemoteEntryUrl(publicPath: string, fileName: string): string {
  const base = new URL(publicPath);
  base.pathname = ensureTrailingSlash(base.pathname);
  return new URL(fileName, base).href;
}

const MAP_DEPS_LOOKUP = ')))=>i.map(i=>d[i])';

/**
 * Stops Vite's `__vitePreload` from appending the CSS of `cssInjection: 'manual'` exposes to
 * `document.head`: drops from every preload deps table the CSS that only those exposes load (not the
 * remote's own app entries, nor `head` exposes).
 */
function dropCssPreloadDeps(
  bundle: Record<string, any>,
  manualExposeChunks: string[],
  headExposeChunks: string[]
) {
  const isRemoteEntry = (file: string) => bundle[file]?.name === 'remoteEntry';
  const reach = (starts: string[], stop = isRemoteEntry) => {
    const seen = new Set<string>();
    const queue = [...starts];
    while (queue.length) {
      const file = queue.pop()!;
      const chunk = bundle[file];
      if (seen.has(file) || chunk?.type !== 'chunk' || stop(file)) continue;
      seen.add(file);
      queue.push(...chunk.imports, ...chunk.dynamicImports);
    }
    return seen;
  };
  const cssOf = (chunks: Set<string>) =>
    new Set(
      [...chunks].flatMap((file) =>
        [...(bundle[file].viteMetadata?.importedCss ?? [])].map((css) => path.posix.basename(css))
      )
    );
  // Expose chunks are entries too; only entries the remote entry does not load are the app's.
  const remoteChunks = reach(Object.keys(bundle).filter(isRemoteEntry), () => false);
  const appEntries = Object.keys(bundle).filter(
    (file) => bundle[file].isEntry && !remoteChunks.has(file)
  );
  const headCss = cssOf(reach([...appEntries, ...headExposeChunks]));
  const manualOnlyCss = [...cssOf(reach(manualExposeChunks))].filter((css) => !headCss.has(css));
  if (!manualOnlyCss.length) return;
  // Basenames are content-hashed, so a suffix match also covers base- or renderBuiltUrl-prefixed deps.
  const filter = `.filter(u=>!${JSON.stringify(manualOnlyCss)}.some(f=>u===f||u.endsWith("/"+f)))`;
  for (const chunk of Object.values(bundle)) {
    if (chunk.type !== 'chunk' || !chunk.code.includes(MAP_DEPS_LOOKUP)) continue;
    if (!manualOnlyCss.some((css) => chunk.code.includes(css))) continue;
    chunk.code = chunk.code.replace(MAP_DEPS_LOOKUP, MAP_DEPS_LOOKUP + filter);
  }
}

export default function ({
  options,
  remoteEntryId,
  virtualExposesId,
  getParsePromise = () => Promise.resolve({ complete: false, reason: 'initial' }),
}: ProxyRemoteEntryParams): Plugin {
  let viteConfig: any, _command: string, root: string, originalConfigBase: string | undefined;
  let exposeRemoteDependencies: Record<string, string[]> = {};
  let exposeRemoteDependenciesDirty = true;
  let refreshPromise: Promise<void> | undefined;
  let dependencyInvalidationVersion = 0;
  let reactIslandExposes: ReadonlySet<string> = new Set();
  let isTanStackStart = false;

  const isHostAutoInitId = (id: string) => isOwnedHostAutoInitId(id, options);

  const getEnvironmentConditions = (context: unknown): readonly string[] | undefined =>
    (context as { environment?: { config?: { resolve?: { conditions?: string[] } } } }).environment
      ?.config?.resolve?.conditions;

  const isSsrBuild = (context: unknown): boolean => isServerBuildContext(context, viteConfig);

  const loadRemoteEntryCode = (context: unknown) =>
    getParsePromise().then((_) =>
      generateRemoteEntry(
        options,
        virtualExposesId,
        _command,
        getEnvironmentConditions(context),
        isSsrBuild(context)
      )
    );

  const loadExposesCode = async (
    context: Parameters<typeof refreshExposeRemoteDependencies>[0]
  ) => {
    await refreshExposeRemoteDependencies(context);
    return generateExposes(options, exposeRemoteDependencies, _command, reactIslandExposes);
  };

  const resolveExpose = async (ctx: any, source: string) =>
    (await ctx.resolve(source)) ?? (await ctx.resolve(resolveExposeImport(source, root)));

  function isRemoteImport(source: string): boolean {
    return isRemoteSpecifier(source, Object.keys(options.remotes));
  }

  async function refreshExposeRemoteDependencies(ctx: { resolve: Plugin['resolveId'] }) {
    if (!exposeRemoteDependenciesDirty) return;
    // Without remotes there is no remote import to find, so skip walking each expose's graph.
    if (!hasRemotes(options)) {
      exposeRemoteDependencies = {};
      exposeRemoteDependenciesDirty = false;
      return;
    }
    if (!refreshPromise) {
      const refreshVersion = dependencyInvalidationVersion;
      refreshPromise = (async () => {
        const next: Record<string, string[]> = {};
        const cache: RemoteDependencyCache = new Map();
        // Under loaded-first, pluginRemoteNamedExports loads each local import() only after its
        // own chunk's remotes are ready, so the expose only waits for its static graph.
        const followDynamicImports = options.shareStrategy !== 'loaded-first';
        const isGraphComplete = _command === 'build' && (await getParsePromise()).complete;

        for (const [exposeKey, expose] of Object.entries(options.exposes)) {
          const resolved = await resolveExpose(ctx, expose.import);
          next[exposeKey] = resolved?.id
            ? await collectRemoteDependencies(ctx as any, resolved.id, isRemoteImport, {
                followDynamicImports,
                cache,
                isGraphComplete,
              })
            : [];
        }
        exposeRemoteDependencies = next;
        if (refreshVersion === dependencyInvalidationVersion) {
          exposeRemoteDependenciesDirty = false;
        }
      })().finally(() => {
        refreshPromise = undefined;
      });
    }
    await refreshPromise;
  }

  function invalidateExposeRemoteDependencies() {
    exposeRemoteDependenciesDirty = true;
    dependencyInvalidationVersion += 1;
  }

  return {
    name: 'proxyRemoteEntry',
    enforce: 'post',
    configResolved(config) {
      viteConfig = config;
      root = config.root;
      isTanStackStart =
        config.plugins?.some((plugin) => plugin.name === 'tanstack-start-core:config') ?? false;
      reactIslandExposes = getReactIslandExposes(options, root);
    },
    config(config, { command }) {
      _command = command;
      originalConfigBase = config.base;
    },
    buildStart: {
      // Rollup loads emitted chunks right away: wait for other plugins' async buildStart
      // (e.g. Angular compilers), or the exposes are transformed before they are ready.
      order: 'post',
      sequential: true,
      async handler() {
        if (_command === 'serve') refreshExposeRemoteDependencies(this).catch(() => {});
        else invalidateExposeRemoteDependencies();

        // TanStack Start 1.171.x (react/solid/vue, via the shared
        // start-plugin-core) expects a single client application entry.
        // Its manifest plugin rejects the additional exposed-module entries
        // emitted here. Preserve those entries for other Vite integrations,
        // where they keep exposed modules separated from the host entry.
        if (_command !== 'build' || isTanStackStart) return;
        // The dedicated SSR remote entry build only holds the SSR entry graph.
        if (isDedicatedSsrEnvironment(this, options)) return;
        for (const expose of Object.values(options.exposes)) {
          const resolved = await resolveExpose(this, expose.import);
          if (resolved) {
            this.emitFile({
              type: 'chunk',
              id: resolved.id,
            });
          }
        }
      },
    },
    watchChange() {
      invalidateExposeRemoteDependencies();
    },
    handleHotUpdate() {
      invalidateExposeRemoteDependencies();
    },
    async resolveId(id: string, importer?: string) {
      if (id === remoteEntryId) {
        return remoteEntryId;
      }
      if (id === virtualExposesId) {
        return virtualExposesId;
      }
      if (importer === virtualExposesId && id.startsWith('.')) {
        return this.resolve(resolveExposeImport(id, root), undefined, { skipSelf: true });
      }
      if (_command === 'serve' && isHostAutoInitId(id)) {
        return id;
      }
      // When the virtual remote entry or the host auto-init module (which imports
      // runtime plugins on SSR) imports a bare specifier (e.g. a runtime plugin like
      // "@module-federation/dts-plugin/dynamic-remote-type-hints-plugin"), Vite cannot
      // resolve it from the consumer project root under strict package managers (pnpm)
      // because it is a transitive dependency.  Re-resolve from this package's
      // location so Vite uses the correct ESM entry point.
      if (
        (importer === remoteEntryId || (importer !== undefined && isHostAutoInitId(importer))) &&
        !id.startsWith('.') &&
        !id.startsWith('/') &&
        !id.startsWith('\0') &&
        !id.startsWith('virtual:')
      ) {
        const importPath =
          typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
        const resolved = await this.resolve(id, importPath, { skipSelf: true });
        if (resolved) return resolved;
      }
    },
    load: {
      filter: { id: FEDERATION_ID_RE },
      async handler(id: string) {
        if (id === remoteEntryId) return loadRemoteEntryCode(this);
        if (id === virtualExposesId) return loadExposesCode(this);
        if (_command === 'serve' && isHostAutoInitId(id)) {
          return id;
        }
      },
    },

    transform: {
      filter: { id: FEDERATION_ID_RE },
      async handler(code: string, id: string) {
        const transformedCode = await (async () => {
          if (!filterId(id)) return;
          if (id.includes(remoteEntryId)) return loadRemoteEntryCode(this);
          if (id === virtualExposesId) return loadExposesCode(this);
          if (isHostAutoInitId(id)) {
            if (_command === 'serve') {
              const host = formatDevServerHostForOrigin(viteConfig.server?.host);
              const resolvedPublicPath = resolvePublicPath(
                options,
                viteConfig.base,
                originalConfigBase
              );
              const devPublicPath = resolvedPublicPath === 'auto' ? '/' : resolvedPublicPath;
              const remoteEntryFileName = resolveHashPlaceholderFileName(options.filename);
              const isAbsolutePublicPath = /^https?:\/\//i.test(devPublicPath);
              const remoteEntryUrl = JSON.stringify(
                isAbsolutePublicPath
                  ? resolveAbsoluteDevRemoteEntryUrl(devPublicPath, remoteEntryFileName)
                  : `${ensureTrailingSlash(devPublicPath)}${remoteEntryFileName}`
              );
              const fallbackOrigin = `//${host}:${viteConfig.server?.port}`;
              const ssrRemoteEntry =
                'data:text/javascript,' +
                encodeURIComponent(
                  'export async function init(){return {loadRemote:async()=>({}),loadShare:async()=>({})}}'
                );
              return `
          const origin = typeof window !== 'undefined' && (${!options.ignoreOrigin}) ? window.origin : ${JSON.stringify(fallbackOrigin)};
          const remoteEntryImport = typeof window !== 'undefined' ? ${isAbsolutePublicPath ? remoteEntryUrl : `origin + ${remoteEntryUrl}`} : ${JSON.stringify(ssrRemoteEntry)};
          ${generateHostAutoInitCode('remoteEntryImport', 'serve', options, getEnvironmentConditions(this))}
        `;
            }
            return code;
          }
        })();

        return mapCodeToCodeWithSourcemap(transformedCode);
      },
    },
    // Post: dropCssPreloadDeps rewrites the `__vite__mapDeps` table Vite emits in its own generateBundle.
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        if (_command !== 'build') return;

        const filesMap: Record<
          string,
          {
            js: { sync: string[]; async: string[] };
            css: { sync: string[]; async: string[] };
          }
        > = {};
        const exposeEntries = Object.entries(options.exposes);
        const allCssAssets = options.bundleAllCSS ? collectCssAssets(bundle) : new Set<string>();

        processModuleAssets(
          bundle,
          filesMap,
          (modulePath) => {
            const matchedExpose = exposeEntries.find(([_, exposeOptions]) => {
              const exposePath = path.resolve(root, exposeOptions.import);
              return modulePath === exposePath;
            });

            return matchedExpose?.[1].import;
          },
          { root, stripKnownJsExtensions: true }
        );

        const exposeChunks = (cssInjection: 'head' | 'manual') =>
          exposeEntries
            .filter(([, expose]) => (expose.cssInjection ?? 'head') === cssInjection)
            .flatMap(([, expose]) => filesMap[expose.import]?.js.sync ?? []);
        const manualExposeChunks = exposeChunks('manual');
        if (manualExposeChunks.length) {
          dropCssPreloadDeps(bundle, manualExposeChunks, exposeChunks('head'));
        }

        const ensureRelativeImportPath = (fromFile: string, toFile: string) => {
          let relativePath = normalizePathForImport(path.relative(path.dirname(fromFile), toFile));
          if (!relativePath.startsWith('.')) {
            relativePath = `./${relativePath}`;
          }
          return relativePath;
        };

        const placeholderValue = getExposesCssMapPlaceholder();
        const placeholderPatterns = [
          JSON.stringify(placeholderValue),
          `'${placeholderValue}'`,
          `\`${placeholderValue}\``,
        ];
        for (const file of Object.values(bundle)) {
          if (file.type !== 'chunk' || !file.code.includes(placeholderValue)) continue;

          // virtualExposes can be wrapped into helper chunks, so patch every chunk
          // that still carries the placeholder.
          const cssAssetMap = exposeEntries.reduce<Record<string, string[]>>(
            (acc, [exposeKey, expose]) => {
              const assets = filesMap[expose.import] || createEmptyAssetMap();
              // CSS of every chunk the expose loads, including static deps of its lazy chunks.
              const css = new Set([...assets.css.sync, ...assets.css.async]);
              for (const chunk of collectStaticChunks(bundle, [
                ...assets.js.sync,
                ...assets.js.async,
              ])) {
                for (const cssFile of chunk.viteMetadata?.importedCss ?? []) css.add(cssFile);
              }
              acc[exposeKey] = [...css].map((cssAsset) =>
                ensureRelativeImportPath(file.fileName, cssAsset)
              );
              return acc;
            },
            {}
          );
          // Once for all exposes: per expose, the map grows with their number squared.
          cssAssetMap['*'] = [...allCssAssets].map((cssAsset) =>
            ensureRelativeImportPath(file.fileName, cssAsset)
          );

          for (const placeholderPattern of placeholderPatterns) {
            file.code = file.code.replace(placeholderPattern, JSON.stringify(cssAssetMap));
          }
        }
      },
    },
  };
}
