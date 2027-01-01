/**
 * Provides the code of the remote entry and of the module that maps the exposes, together with the
 * CSS that belongs to each expose.
 */
import * as path from 'node:path';
import { fileURLToPath } from 'url';
import { getTargetEnvironment, isGraphBundled } from '../virtualModules/targetEnvironment';
import { normalizePathForImport, resolveExposeImport } from '../utils/buildPaths';
import { readStableNamesByFile } from '../utils/chunkImportMap';
import {
  collectCssAssets,
  collectStaticChunks,
  createEmptyAssetMap,
  createExposeMatcher,
  type PreloadMap,
  processModuleAssets,
} from '../utils/cssModuleHelpers';
import { mfWarn } from '../utils/logger';
import { mapCodeToCodeWithSourcemap } from '../utils/mapCodeToCodeWithSourcemap';
import {
  hasRemotes,
  type NormalizedModuleFederationOptions,
  type CssInjection,
} from '../utils/normalizeModuleFederationOptions';
import { isRemoteSpecifier } from '../utils/hostProvidesAllShared';
import { getReactIslandExposes } from '../utils/reactIsland';
import {
  collectRemoteDependencies,
  type RemoteDependencyCache,
  type ResolveContext,
} from '../utils/remoteDependencies';
import { isDedicatedSsrEnvironment, isServerBuildContext } from '../utils/remoteConsumerTarget';
import { isTanStackStart } from '../utils/tanstackStart';
import { filterId } from '../utils/pathNormalization';
import {
  generateExposes,
  generateRemoteEntry,
  getExposesCssMapPlaceholder,
} from '../virtualModules';
import { FEDERATION_ID_RE } from '../virtualModules/shareTags';
import {
  collectHostProvidedImports,
  isOwnedHostAutoInitId,
} from '../virtualModules/virtualRemoteEntry';
import type { ParseCompletion } from './pluginModuleParseEnd';
import type { HookContext, ViteConfig, VitePlugin } from '../utils/viteTypes';
import type { MfCommand } from '../utils/ssrCapabilities';

interface ProxyRemoteEntryParams {
  options: NormalizedModuleFederationOptions;
  remoteEntryId: string;
  virtualExposesId: string;
  getParsePromise?: () => Promise<ParseCompletion>;
}

// The end of Vite's `__vite__mapDeps` table: `(i,m=…,d=(m.f||(m.f=[…])))=>i.map(i=>d[i])`.
// Vite 8.5 adds the table before minification, so names and spacing vary.
const MAP_DEPS_LOOKUP =
  /\.f\s*\|\|\s*(?:=|\(\s*[\w$]+\.f\s*=)\s*\[[\s\S]*?=>\s*[\w$]+\.map\(\s*\(?([\w$]+)\)?\s*=>\s*[\w$]+\[\1\]\s*\)/;

/**
 * Stops Vite's `__vitePreload` from appending the CSS of `cssInjection: 'manual'` exposes to
 * `document.head`: drops from every preload deps table the CSS that only those exposes load (not the
 * remote's own app entries, nor `head` exposes).
 */
function dropCssPreloadDeps(
  bundle: Record<string, any>,
  manualExposeChunks: string[],
  headExposeChunks: string[],
  stableNamesByFile: ReadonlyMap<string, string>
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
  // The preload deps hold the stable name of a file that has one.
  const cssOf = (chunks: Set<string>) =>
    new Set(
      [...chunks].flatMap((file) =>
        [...(bundle[file].viteMetadata?.importedCss ?? [])].map((css) =>
          path.posix.basename(stableNamesByFile.get(css) ?? css)
        )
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
    if (chunk.type !== 'chunk') continue;
    if (!manualOnlyCss.some((css) => chunk.code.includes(css))) continue;
    chunk.code = chunk.code.replace(MAP_DEPS_LOOKUP, (lookup: string) => lookup + filter);
  }
}

export default function ({
  options,
  remoteEntryId,
  virtualExposesId,
  getParsePromise = () => Promise.resolve({ complete: false, reason: 'initial' }),
}: ProxyRemoteEntryParams): VitePlugin {
  let viteConfig: ViteConfig, _command: MfCommand, root: string;
  let exposeRemoteDependencies: Record<string, string[]> = {};
  let exposeRemoteDependenciesDirty = true;
  let refreshPromise: Promise<void> | undefined;
  let dependencyInvalidationVersion = 0;
  let reactIslandExposes: ReadonlySet<string> = new Set();
  let isStart = false;
  let warnedAboutCssCodeSplit = false;

  const isHostAutoInitId = (id: string) => isOwnedHostAutoInitId(id, options);

  const isSsrBuild = (context: HookContext): boolean => isServerBuildContext(context, viteConfig);

  const loadRemoteEntryCode = (
    context: HookContext & Parameters<typeof collectHostProvidedImports>[0]
  ) =>
    getParsePromise().then((_) => {
      if (isGraphBundled(context, _command)) collectHostProvidedImports(context, options);
      return generateRemoteEntry(
        options,
        getTargetEnvironment(viteConfig, context),
        virtualExposesId,
        isSsrBuild(context)
      );
    });

  const loadExposesCode = async (
    context: HookContext & Parameters<typeof refreshExposeRemoteDependencies>[0]
  ) => {
    await refreshExposeRemoteDependencies(context);
    return generateExposes(
      options,
      getTargetEnvironment(viteConfig, context),
      exposeRemoteDependencies,
      reactIslandExposes
    );
  };

  const resolveExpose = async (ctx: ResolveContext, source: string) =>
    (await ctx.resolve(source)) ?? (await ctx.resolve(resolveExposeImport(source, root)));

  function isRemoteImport(source: string): boolean {
    return isRemoteSpecifier(source, Object.keys(options.remotes));
  }

  async function refreshExposeRemoteDependencies(ctx: ResolveContext & HookContext) {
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
        const isGraphComplete = isGraphBundled(ctx, _command) && (await getParsePromise()).complete;

        for (const [exposeKey, expose] of Object.entries(options.exposes)) {
          const resolved = await resolveExpose(ctx, expose.import);
          next[exposeKey] = resolved?.id
            ? await collectRemoteDependencies(ctx, resolved.id, isRemoteImport, {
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
      isStart = isTanStackStart(config);
      reactIslandExposes = getReactIslandExposes(options, root);
    },
    config(_config, { command }) {
      _command = command;
    },
    buildStart: {
      // Rollup loads emitted chunks right away: wait for other plugins' async buildStart
      // (e.g. Angular compilers), or the exposes are transformed before they are ready.
      order: 'post',
      sequential: true,
      async handler() {
        const isBundled = isGraphBundled(this, _command);
        if (!isBundled) refreshExposeRemoteDependencies(this).catch(() => {});
        else invalidateExposeRemoteDependencies();

        // TanStack Start 1.171.x (react/solid/vue, via the shared
        // start-plugin-core) expects a single client application entry.
        // Its manifest plugin rejects the additional exposed-module entries
        // emitted here. Preserve those entries for other Vite integrations,
        // where they keep exposed modules separated from the host entry.
        if (!isBundled || isStart) return;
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
    resolveId: {
      cache: true,
      async handler(id, importer) {
        if (id === remoteEntryId) {
          return remoteEntryId;
        }
        if (id === virtualExposesId) {
          return virtualExposesId;
        }
        if (importer && FEDERATION_ID_RE.test(importer) && id.startsWith('.')) {
          return this.resolve(resolveExposeImport(id, root), undefined, { skipSelf: true });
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
    },
    load: {
      filter: { id: FEDERATION_ID_RE },
      async handler(id) {
        if (id === remoteEntryId) return loadRemoteEntryCode(this);
        if (id === virtualExposesId) return loadExposesCode(this);
      },
    },

    transform: {
      filter: { id: FEDERATION_ID_RE },
      async handler(_code, id) {
        const transformedCode = await (async () => {
          if (!filterId(id)) return;
          if (id.includes(remoteEntryId)) return loadRemoteEntryCode(this);
          if (id === virtualExposesId) return loadExposesCode(this);
        })();

        return mapCodeToCodeWithSourcemap(transformedCode);
      },
    },
    // Post: dropCssPreloadDeps rewrites the `__vite__mapDeps` table Vite emits in its own generateBundle.
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const { cssCodeSplit } = (this.environment?.config ?? viteConfig).build;
        // A single stylesheet still needs the missing-CSS warning below.
        const exposeEntries = Object.entries(options.exposes);
        const hasManualCss = exposeEntries.some(([, expose]) => expose.cssInjection === 'manual');
        if (cssCodeSplit !== false && !options.bundleAllCSS && !hasManualCss) return;

        const filesMap: PreloadMap = {};
        const allCssAssets = options.bundleAllCSS ? collectCssAssets(bundle) : new Set<string>();

        processModuleAssets(
          bundle,
          filesMap,
          createExposeMatcher(
            exposeEntries.map(([, expose]) => expose.import),
            root
          )
        );

        // Vite links the single stylesheet to no chunk, and it also holds the CSS of the remote's own
        // app, so it is not attached to the exposes without `bundleAllCSS`.
        if (
          cssCodeSplit === false &&
          !options.bundleAllCSS &&
          !warnedAboutCssCodeSplit &&
          !isSsrBuild(this) &&
          // `manual` exposes that import CSS directly still get its URL.
          exposeEntries.some(
            ([, expose]) =>
              expose.cssInjection !== 'manual' || !filesMap[expose.import]?.css.sync.length
          ) &&
          collectCssAssets(bundle).size
        ) {
          warnedAboutCssCodeSplit = true;
          mfWarn(
            `The exposes of "${options.name}" may load without their CSS because \`build.cssCodeSplit\` ` +
              'is false (the default in lib mode). Set `bundleAllCSS: true` in the federation options, ' +
              'or `build.cssCodeSplit: true`.'
          );
        }

        const exposeChunks = (cssInjection: CssInjection) =>
          exposeEntries
            .filter(([, expose]) => (expose.cssInjection ?? 'head') === cssInjection)
            .flatMap(([, expose]) => filesMap[expose.import]?.js.sync ?? []);
        const manualExposeChunks = exposeChunks('manual');
        if (manualExposeChunks.length) {
          dropCssPreloadDeps(
            bundle,
            manualExposeChunks,
            exposeChunks('head'),
            readStableNamesByFile(this, bundle)
          );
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
            // Minifiers can inline the map as an arrow body, where a bare `{` opens a block.
            file.code = file.code.replace(placeholderPattern, `(${JSON.stringify(cssAssetMap)})`);
          }
        }
      },
    },
  };
}
